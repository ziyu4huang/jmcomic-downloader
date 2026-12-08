/**
 * 内置中文漫画源(拷贝漫画、包子漫画、Komiic、再漫画)对着线上接口的完整验证
 * 默认不运行，设置环境变量LIVE_TEST=1后才会访问线上接口: LIVE_TEST=1 pnpm test
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { templateMetas } from '../../src/source/templates/meta.ts'
import { mergeSettings } from '../../src/source/types.ts'
import { countingBridge, createHarness } from '../extractor/harness.ts'
import type { HttpBridge } from '../../src/source/hostCore.ts'

/** 简易cookie jar: 记录每个漫画源收到的set-cookie，请求时带上 */
function cookieBridge(): HttpBridge {
  const jars = new Map<string, Map<string, string>>()
  return async (sourceId, request) => {
    const jar = jars.get(sourceId) ?? new Map()
    jars.set(sourceId, jar)
    const headers = { ...request.headers }
    const host = new URL(request.url).host
    const existing = jar.get(host)
    // 与Rust端reqwest的语义一致: 请求已手动带cookie头时jar不再插值
    // (baozimh模板解挑战时手动带挑战会话cookie，被jar覆盖会binding_mismatch)
    if (existing !== undefined && existing.size > 0 && headers.cookie === undefined) {
      headers.cookie = [...existing].map(([key, value]) => `${key}=${value}`).join('; ')
    }
    const result = await countingBridge(sourceId, { ...request, headers })
    if (result.ok) {
      let perHost = jar.get(host)
      if (perHost === undefined) {
        perHost = new Map()
        jar.set(host, perHost)
      }
      for (const cookie of (result.response.headers['set-cookie'] ?? '').split('\n')) {
        if (cookie === '') {
          continue
        }
        const [pair] = cookie.split(';')
        const index = pair.indexOf('=')
        perHost.set(pair.slice(0, index), pair.slice(index + 1))
      }
    }
    return result
  }
}

const isLive = process.env.LIVE_TEST === '1'
const skip = isLive ? false : '设置环境变量LIVE_TEST=1后才会访问线上接口'

/** 每个来源用的搜索关键词 */
const KEYWORDS: Record<string, string> = {
  copymanga: '葬送',
  komiic: '葬送',
  zaimanhua: '斗破',
  baozimh: '斗罗大陆',
}

/** 每个来源按作者搜索用的关键词(只实现了searchAuthor的来源才需要) */
const AUTHOR_KEYWORDS: Record<string, string> = {
  komiic: '奥',
}

for (const template of templateMetas) {
  if (!['copymanga', 'komiic', 'zaimanhua', 'baozimh'].includes(template.id)) {
    continue
  }
  const script = readFileSync(new URL(`../../src/source/templates/${template.id}.js`, import.meta.url), 'utf8')

  // 包子漫画的反爬挑战依赖cookie，Node的fetch不会自动存cookie，这里按来源加一个简易cookie jar
  // (真实app里由Rust端每个漫画源独立的cookie jar负责)
  const { host } = createHarness(script, {}, undefined, cookieBridge())

  test(`${template.defaultName}: search → comic → pages → 图片`, { skip }, async () => {
    const meta = await host.describe(script)
    assert.equal(meta.ok, true, `describe失败: ${meta.error}`)
    const settings = mergeSettings(meta.data.settingsSchema, {})
    const input = () => ({ sourceId: `live-${template.id}`, script, settings })

    // 搜索
    const keyword = KEYWORDS[template.id]
    const search = await host.search(input(), keyword, 1)
    assert.equal(search.ok, true, `搜索失败: ${search.error}`)
    assert.ok(search.data.comics.length > 0, '搜索结果为空')
    const first = search.data.comics[0]
    assert.ok(first.title !== '', '漫画标题为空')
    console.log(
      `[${template.id}] search: ${search.data.comics.length}条, 第一条: ${first.title} (id=${first.id}) ${Math.round(search.elapsedMs)}ms`,
    )

    // 详情(挑一本有章节的，搜索结果里可能有作品集/画集)
    let detail = await host.comic(input(), first.id)
    assert.equal(detail.ok, true, `详情失败: ${detail.error}`)
    if (detail.data.chapters.length === 0) {
      let replaced = false
      for (const candidate of search.data.comics.slice(1, 5)) {
        const outcome = await host.comic(input(), candidate.id)
        if (outcome.ok && outcome.data.chapters.length > 0) {
          detail = outcome
          replaced = true
          break
        }
      }
      assert.ok(replaced, '前几条搜索结果都没有章节')
    }
    assert.ok(detail.data.chapters.length > 0, `《${detail.data.title}》没有章节`)
    console.log(
      `[${template.id}] comic: ${detail.data.title}, ${detail.data.chapters.length}话 ${Math.round(detail.elapsedMs)}ms`,
    )

    // 章节的图片列表: 挑一本有章节的，首话不通就换末话、再换下一本
    // (有的源第一话可能已被下架，有的源部分章节要登录后才能读)
    const pagesFailed: string[] = []
    let pages: ReturnType<typeof host.pages> extends Promise<infer T> ? T : never | undefined
    let pickedComic: string | undefined
    let pickedChapter: string | undefined
    const candidates = [first, ...search.data.comics.slice(1, 6)]
    for (const candidate of candidates) {
      const detail = await host.comic(input(), candidate.id)
      if (!detail.ok || detail.data.chapters.length === 0) {
        pagesFailed.push(`${candidate.title}: ${detail.ok ? '没有章节' : detail.error.split('\n')[0]}`)
        continue
      }
      pickedComic = candidate.id
      console.log(
        `[${template.id}] comic: ${detail.data.title}, ${detail.data.chapters.length}话 ${Math.round(detail.elapsedMs)}ms`,
      )
      const attempts = [...new Set([0, detail.data.chapters.length - 1])]
      for (const index of attempts) {
        const chapter = detail.data.chapters[index]
        const outcome = await host.pages(input(), detail.data.id, chapter.id)
        if (outcome.ok) {
          pages = outcome
          pickedChapter = chapter.id
          break
        }
        pagesFailed.push(`${chapter.title}: ${outcome.error.split('\n')[0]}`)
      }
      if (pages !== undefined && pages.ok) {
        break
      }
    }
    assert.ok(pages !== undefined && pages.ok, `图片列表失败: ${pagesFailed.join(' | ')}`)
    assert.ok(pages.data.pages.length > 0, '图片列表为空')
    console.log(
      `[${template.id}] pages(${pickedComic}/${pickedChapter}): ${pages.data.pages.length}张图 ${Math.round(pages.elapsedMs)}ms, 第一张: ${pages.data.pages[0].url.slice(0, 80)}`,
    )

    // 真的下载一张图片(带模板给的请求头)
    const page = pages.data.pages[0]
    const response = await fetch(page.url, { headers: { ...pages.data.headers, ...page.headers } })
    assert.equal(response.status, 200, `图片下载失败(${response.status}): ${page.url}`)
    const contentType = response.headers.get('content-type') ?? ''
    assert.match(contentType, /^image\//, `content-type不是图片: ${contentType}`)
    const bytes = (await response.arrayBuffer()).byteLength
    assert.ok(bytes > 10_000, `图片太小(${bytes}字节)，可能不是真正的图片`)
    console.log(`[${template.id}] image: ${response.status} ${contentType} ${bytes}字节`)

    // 最新(实现了就验证一次)
    const meta2 = meta.data
    if (meta2.functions.includes('latest')) {
      const latest = await host.latest(input(), 1)
      assert.equal(latest.ok, true, `最新失败: ${latest.error}`)
      console.log(`[${template.id}] latest: ${latest.data.comics.length}条 ${Math.round(latest.elapsedMs)}ms`)
    }
  })

  test(`${template.defaultName}: lists → list`, { skip }, async () => {
    const meta = await host.describe(script)
    assert.equal(meta.ok, true, `describe失败: ${meta.error}`)
    if (!meta.data.functions.includes('lists')) {
      console.log(`[${template.id}] 没有实现lists，跳过`)
      return
    }
    const settings = mergeSettings(meta.data.settingsSchema, {})
    const input = () => ({ sourceId: `live-${template.id}`, script, settings })

    const defs = await host.listDefs(input())
    assert.equal(defs.ok, true, `获取清单失败: ${defs.error}`)
    assert.ok(defs.data.length > 0, '清单列表为空')
    console.log(`[${template.id}] lists: ${defs.data.map((list) => list.title).join('、')}`)

    // 用默认筛选取第一个清单的第1页
    const first = defs.data[0]
    const filters: Record<string, string> = {}
    for (const filter of first.filters ?? []) {
      filters[filter.key] = filter.default ?? filter.options[0]?.value ?? ''
    }
    const outcome = await host.list(input(), first.id, 1, filters)
    assert.equal(outcome.ok, true, `获取清单内容失败: ${outcome.error}`)
    assert.ok(outcome.data.comics.length > 0, `清单${first.title}的内容为空`)
    console.log(
      `[${template.id}] list(${first.id}): ${outcome.data.comics.length}条, hasMore=${outcome.data.hasMore}, 第一条: ${outcome.data.comics[0].title}`,
    )

    // 带筛选项的清单(如分类)用默认值也要能取到内容
    const withFilters = defs.data.find((list) => (list.filters?.length ?? 0) > 0)
    if (withFilters !== undefined) {
      const filterDefaults: Record<string, string> = {}
      for (const filter of withFilters.filters ?? []) {
        filterDefaults[filter.key] = filter.default ?? filter.options[0]?.value ?? ''
      }
      const filtered = await host.list(input(), withFilters.id, 1, filterDefaults)
      assert.equal(filtered.ok, true, `获取带筛选的清单失败: ${filtered.error}`)
      assert.ok(filtered.data.comics.length > 0, `清单${withFilters.title}的内容为空`)
      const filteredPage2 = await host.list(input(), withFilters.id, 2, filterDefaults)
      assert.equal(filteredPage2.ok, true, `清单${withFilters.title}翻页失败: ${filteredPage2.error}`)
      console.log(
        `[${template.id}] list(${withFilters.id}): 第1页${filtered.data.comics.length}条, 第2页${filteredPage2.data.comics.length}条`,
      )
    }
  })

  test(`${template.defaultName}: searchAuthor(作者搜索)`, { skip }, async () => {
    const meta = await host.describe(script)
    assert.equal(meta.ok, true, `describe失败: ${meta.error}`)
    if (!meta.data.functions.includes('searchAuthor')) {
      console.log(`[${template.id}] 没有实现searchAuthor，跳过`)
      return
    }
    const settings = mergeSettings(meta.data.settingsSchema, {})
    const input = () => ({ sourceId: `live-${template.id}`, script, settings })

    const outcome = await host.searchAuthor(input(), AUTHOR_KEYWORDS[template.id] ?? '作者', 1)
    assert.equal(outcome.ok, true, `按作者搜索失败: ${outcome.error}`)
    assert.ok(outcome.data.comics.length > 0, '按作者搜索的结果为空')
    console.log(
      `[${template.id}] searchAuthor: ${outcome.data.comics.length}条, 第一条: ${outcome.data.comics[0].title}`,
    )
  })
}
