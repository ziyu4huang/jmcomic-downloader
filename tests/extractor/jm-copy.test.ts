/** 禁漫天堂(JS版)模板对着模拟的JM协议接口的测试: 协议实现、多线路自动切换、图片重排 */
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { createHash } from 'node:crypto'
import { mergeSettings } from '../../src/source/types.ts'
import { bridgeStats, createHarness, loadTemplate, resetBridgeStats, startMockSite } from './harness.ts'
import type { MockSite } from './harness.ts'

let site: MockSite

before(async () => {
  site = await startMockSite()
})

after(async () => {
  await site.close()
})

/** 模拟网站里的一条线路，`kind`为`good`(正常)、`500`(总是返回500)、`parked`(域名被停放，返回html)、`code401`(接口返回code为401) */
function line(kind: 'good' | '500' | 'parked' | 'code401') {
  const prefix = { good: 'jm-good', 500: 'jm-500', parked: 'jm-parked', code401: 'jm-code401' }[kind]
  return `http://127.0.0.1:${new URL(site.baseUrl).port}/${prefix}`
}

async function createJm(apiDomain: string, extraSettings: Record<string, unknown> = {}) {
  const script = loadTemplate('jm-copy')
  const { host } = createHarness(script)
  // 与app里一样，没有填写的设置项使用模板的默认值
  const meta = await host.describe(script)
  const settings = mergeSettings(meta.ok ? meta.data.settingsSchema : [], { apiDomain, ...extraSettings })
  const invoke = (state: Record<string, unknown> = {}) => ({ sourceId: 'jm', script, settings, state })
  return { host, script, settings, invoke }
}

/** 这次调用请求了哪些线路 */
function requestedLines() {
  return bridgeStats().seenRequests.map((request) => new URL(request.url).pathname.split('/').slice(0, 2).join('/'))
}

test('jm-copy: describe', async () => {
  const script = loadTemplate('jm-copy')
  const { host } = createHarness(script)
  const meta = await host.describe(script)

  assert.equal(meta.ok, true, meta.error)
  assert.equal(meta.data.name, '禁漫天堂(JS版)')
  assert.deepEqual(meta.data.functions, ['search', 'comic', 'pages', 'searchAuthor', 'lists', 'list', 'comicUrl'])
  assert.deepEqual(
    meta.data.settingsSchema.map((setting) => setting.key),
    ['apiDomain', 'imageDomain', 'coverDomain', 'webDomain', 'appVersion'],
  )
  // 默认的API域名有多条线路
  assert.ok(String(meta.data.settingsSchema[0].default).split(',').length >= 3)
})

test('jm-copy: 前面的线路失效(500、域名被停放)时自动换下一条，之后不再使用失效的线路', async () => {
  const { host, invoke } = await createJm([line('500'), line('parked'), line('good')].join(', '))
  resetBridgeStats()

  const outcome = await host.search(invoke(), '测试', 1)
  assert.equal(outcome.ok, true, outcome.error)
  assert.equal(outcome.data.comics.length, 2)
  assert.deepEqual(requestedLines(), ['/jm-500', '/jm-parked', '/jm-good'])
  // 失败的线路会记录在日志里
  assert.ok(outcome.logs.some((log) => log.includes('不可用') && log.includes('jm-500')))
  assert.ok(outcome.logs.some((log) => log.includes('不可用') && log.includes('jm-parked')))

  // 失败过的线路在冷却时间内直接跳过
  resetBridgeStats()
  const second = await host.search(invoke(), '测试', 1)
  assert.equal(second.ok, true, second.error)
  assert.deepEqual(requestedLines(), ['/jm-good'])
})

test('jm-copy: 所有线路都失效时报错，并说明试过几条线路', async () => {
  const { host, invoke } = await createJm([line('500'), line('parked')].join('，'))

  const outcome = await host.search(invoke(), '测试', 1)
  assert.equal(outcome.ok, false)
  assert.match(outcome.error, /已尝试2条线路.*漫画源管理.*API域名/)
})

test('jm-copy: 接口返回的code不是200时不切换线路(这不是线路的问题)', async () => {
  const { host, invoke } = await createJm([line('code401'), line('good')].join(', '))
  resetBridgeStats()

  const outcome = await host.search(invoke(), '测试', 1)
  assert.equal(outcome.ok, false)
  assert.match(outcome.error, /搜索失败，预料之外的code.*"code":401/)
  assert.deepEqual(requestedLines(), ['/jm-code401'])
})

test('jm-copy: token不对时接口会拒绝，说明签名实现是必须的', async () => {
  const script = loadTemplate('jm-copy')
  // 把签名用的密钥改错
  const broken = script.replace("const APP_TOKEN_SECRET = '18comicAPP'", "const APP_TOKEN_SECRET = 'wrong'")
  assert.notEqual(broken, script)
  const { host } = createHarness(broken)
  const outcome = await host.search(
    { sourceId: 'jm', script: broken, settings: { apiDomain: line('good') } },
    '测试',
    1,
  )

  assert.equal(outcome.ok, false)
  assert.match(outcome.error, /预料之外的状态码\(401\)/)
})

test('jm-copy: 搜索JM号时接口直接重定向到对应的本子', async () => {
  const { host, invoke } = await createJm(line('good'))

  const outcome = await host.search(invoke(), '100', 1)
  assert.equal(outcome.ok, true, outcome.error)
  assert.deepEqual(outcome.data, {
    comics: [
      {
        id: '100',
        title: 'JM本子100',
        cover: 'https://cdn-msp3.18comic.vip/media/albums/100_3x4.jpg',
        coverHeaders: undefined,
        author: '作者甲, 作者乙',
        status: undefined,
        tags: ['標籤甲', '中文', '後宮'],
        intro: undefined,
      },
    ],
    hasMore: false,
  })
})

test('jm-copy: 漫画详情与章节标题的格式与内置的一致，单章本子的章节ID就是本子ID', async () => {
  const { host, invoke } = await createJm(line('good'), { coverDomain: 'https://cover.example/' })

  const detail = await host.comic(invoke(), '100')
  assert.equal(detail.ok, true, detail.error)
  assert.equal(detail.data.title, 'JM本子100')
  assert.equal(detail.data.author, '作者甲, 作者乙')
  assert.equal(detail.data.intro, '本子100的简介')
  // 设置里的域名带了协议和斜杠也能用
  assert.equal(detail.data.cover, 'https://cover.example/media/albums/100_3x4.jpg')
  assert.deepEqual(detail.data.chapters, [
    { id: '100101', title: '第1话 第一话', order: 1 },
    { id: '100102', title: '第2话', order: 2 },
  ])

  const single = await host.comic(invoke(), '500000')
  assert.equal(single.ok, true, single.error)
  assert.deepEqual(single.data.chapters, [{ id: '500000', title: '第1话', order: 1 }])
})

test('jm-copy: 图片列表只保留webp和gif，并按与内置一致的算法计算重排的块数', async () => {
  const { host, invoke } = await createJm(line('good'), { imageDomain: 'https://img.example' })

  // 章节ID(100101)小于scramble_id(220980): 不需要重排
  const noScramble = await host.pages(invoke(), '100', '100101')
  assert.equal(noScramble.ok, true, noScramble.error)
  assert.deepEqual(noScramble.data, {
    pages: [
      { url: 'https://img.example/media/photos/100101/00001.webp', headers: {}, blockNum: 0 },
      { url: 'https://img.example/media/photos/100101/00002.webp', headers: {}, blockNum: 0 },
      // gif不需要重排
      { url: 'https://img.example/media/photos/100101/00003.gif', headers: {}, blockNum: 0 },
    ],
    // 00004.jpg与内置的行为一致，不下载
    headers: {
      'user-agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
    },
  })

  // 章节ID(500000)不小于scramble_id: 块数由md5(章节ID + 文件名)最后一个字符决定
  // 与Rust的`calculate_block_num`一致: 取最后一个字符的字符码(不是十六进制值)，章节ID不小于421926时模8
  const expectedBlockNum = (filename: string) => {
    const lastChar = createHash('md5').update(`500000${filename}`).digest('hex').slice(-1)
    return (lastChar.charCodeAt(0) % 8) * 2 + 2
  }
  const scrambled = await host.pages(invoke(), '500000', '500000')
  assert.equal(scrambled.ok, true, scrambled.error)
  assert.deepEqual(
    scrambled.data.pages.map((page) => page.blockNum),
    [expectedBlockNum('00001'), expectedBlockNum('00002'), 0],
  )
  for (const blockNum of scrambled.data.pages.map((page) => page.blockNum)) {
    assert.ok(blockNum === 0 || (blockNum >= 2 && blockNum <= 16 && blockNum % 2 === 0), `blockNum=${blockNum}`)
  }
})

test('jm-copy: 获取图片列表时线路失效同样会切换线路', async () => {
  const { host, invoke } = await createJm([line('parked'), line('good')].join(', '))

  const outcome = await host.pages(invoke(), '100', '100101')
  assert.equal(outcome.ok, true, outcome.error)
  assert.equal(outcome.data.pages.length, 3)
})

test('jm-copy: 按作者搜索与关键词搜索是同一接口(main_tag=2)，详情带标签', async () => {
  const { host, invoke } = await createJm(line('good'))

  // 按作者搜索只返回该作者的本子
  const byAuthor = await host.searchAuthor(invoke(), '作者甲', 1)
  assert.equal(byAuthor.ok, true, byAuthor.error)
  assert.deepEqual(
    byAuthor.data.comics.map((comic) => comic.id),
    ['100'],
  )

  // 详情的标签来自接口的tags字段
  const detail = await host.comic(invoke(), '100')
  assert.equal(detail.ok, true, detail.error)
  assert.deepEqual(detail.data.tags, ['標籤甲', '中文', '後宮'])
})

test('jm-copy: 每周必看的清单声明与内容，默认期数取第一期、类型取最后一个', async () => {
  const { host, invoke } = await createJm(line('good'))

  const defs = await host.listDefs(invoke())
  assert.equal(defs.ok, true, defs.error)
  assert.deepEqual(
    defs.data.map((list) => list.id),
    ['weekly'],
  )
  const weekly = defs.data[0]
  assert.deepEqual(
    weekly.filters?.map((filter) => filter.key),
    ['category', 'type'],
  )
  assert.deepEqual(
    weekly.filters?.[0]?.options.map((option) => option.value),
    ['1', '2'],
  )
  assert.equal(weekly.filters?.[0]?.default, '1')
  assert.equal(weekly.filters?.[1]?.default, '20')

  const filters: Record<string, string> = {}
  for (const filter of weekly.filters ?? []) {
    filters[filter.key] = filter.default ?? filter.options[0].value
  }
  const outcome = await host.list(invoke(), 'weekly', 1, filters)
  assert.equal(outcome.ok, true, outcome.error)
  assert.deepEqual(
    outcome.data.comics.map((comic) => comic.id),
    ['100', '500000'],
  )
  assert.equal(outcome.data.comics[0].title, 'JM本子100')
  assert.equal(outcome.data.hasMore, false)
})
