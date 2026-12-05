/**
 * 禁漫天堂(JS版)模板对着线上接口的验证
 * 只验证返回数据的形状(search → comic → pages)，不下载图片
 * 默认不运行，设置环境变量JM_LIVE_TEST=1后才会访问线上接口: JM_LIVE_TEST=1 node --test tests/extractor/jm-copy.test.ts
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mergeSettings } from '../../src/source/types.ts'
import { createHarness, loadTemplate } from './harness.ts'

const isLive = process.env.JM_LIVE_TEST === '1'

test(
  'JM(JS版): search → comic → pages',
  { skip: isLive ? false : '设置环境变量JM_LIVE_TEST=1后才会访问线上接口' },
  async () => {
    const script = loadTemplate('jm-copy')
    const { host } = createHarness(script)
    const meta = await host.describe(script)
    assert.equal(meta.ok, true, meta.error)
    // 与app里一样，没有填写的设置项使用模板的默认值
    const settings = mergeSettings(meta.ok ? meta.data.settingsSchema : [], {})
    const input = () => ({ sourceId: 'jm-copy', script, settings })

    // 用JM号搜索: 接口不返回列表，而是直接重定向到对应的本子
    const byId = await host.search(input(), '468984', 1)
    assert.equal(byId.ok, true, byId.error)
    assert.equal(byId.data.comics.length, 1)
    assert.equal(byId.data.hasMore, false)
    assert.equal(byId.data.comics[0].id, '468984')
    assert.match(byId.data.comics[0].cover ?? '', /^https:\/\/[^/]+\/media\/albums\/468984_3x4\.jpg$/)

    // 用关键词搜索
    const byKeyword = await host.search(input(), '漫画', 1)
    assert.equal(byKeyword.ok, true, byKeyword.error)
    assert.ok(byKeyword.data.comics.length > 0)
    assert.ok(byKeyword.data.comics.every((comic) => /^\d+$/.test(comic.id) && comic.title !== ''))

    // 第一本漫画的详情与第一章的图片列表
    const comicId = byKeyword.data.comics[0].id
    const detail = await host.comic(input(), comicId)
    assert.equal(detail.ok, true, detail.error)
    assert.equal(detail.data.id, comicId)
    assert.equal(detail.data.title, byKeyword.data.comics[0].title)
    assert.ok(detail.data.chapters.length > 0)
    assert.deepEqual(
      detail.data.chapters.map((chapter) => chapter.order),
      detail.data.chapters.map((_, index) => index + 1),
    )

    const chapter = detail.data.chapters[0]
    const pages = await host.pages(input(), comicId, chapter.id)
    assert.equal(pages.ok, true, pages.error)
    assert.ok(pages.data.pages.length > 0)
    assert.deepEqual(pages.data.headers['user-agent']?.slice(0, 7), 'Mozilla')
    for (const page of pages.data.pages) {
      assert.ok(page.url.startsWith(`https://${String(settings.imageDomain)}/media/photos/${chapter.id}/`), page.url)
      // 0(不重排)、10(旧算法)、或2到16之间的偶数
      const blockNum = page.blockNum
      assert.ok(
        blockNum === 0 || blockNum === 10 || (blockNum >= 2 && blockNum <= 16 && blockNum % 2 === 0),
        `${page.url}的blockNum(${blockNum})不在可能的范围内`,
      )
    }

    // 用模板给的请求头真的下载一张图片，确认图片域名与请求头是对的
    const firstPage = pages.data.pages[0]
    const response = await fetch(firstPage.url, {
      headers: { ...pages.data.headers, ...firstPage.headers },
    })
    assert.equal(response.status, 200, `${firstPage.url}无法下载: ${response.status}`)
    const contentType = response.headers.get('content-type') ?? ''
    assert.match(contentType, /^image\//, `content-type不是图片: ${contentType}`)
    const body = Buffer.from(await response.arrayBuffer())
    assert.ok(body.length > 1000, `图片内容太小(${body.length}字节)，可能不是真正的图片`)
  },
)
