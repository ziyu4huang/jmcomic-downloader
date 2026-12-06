/**
 * 内置漫画源(拷贝漫画、Komiic、再漫画)的清单(lists/list)对着桩接口跑:
 * 验证清单声明、筛选项的传参、分页参数与字段映射
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadTemplate, createHarness } from '../extractor/harness.ts'
import type { HttpBridge, HttpBridgeResult } from '../../src/source/hostCore.ts'
import { mergeSettings } from '../../src/source/types.ts'

/** 桩接口收到的请求 */
interface Call {
  url: URL
  query: Record<string, unknown>
  body: { json?: unknown; form?: Record<string, string>; text?: string } | undefined
  headers: Record<string, string>
}

/** 按请求返回固定数据的桥接 */
function stubBridge(handler: (call: Call) => unknown) {
  const calls: Call[] = []
  const bridge: HttpBridge = async (_sourceId, request): Promise<HttpBridgeResult> => {
    const url = new URL(request.url)
    for (const [key, value] of Object.entries(request.query ?? {})) {
      url.searchParams.set(key, String(value))
    }
    const call: Call = {
      url,
      query: { ...(request.query ?? {}) },
      body: request.body ?? undefined,
      headers: request.headers ?? {},
    }
    calls.push(call)

    const data = handler(call) as never
    return {
      ok: true,
      response: { status: 200, headers: {}, url: url.href, data, isJson: true },
    }
  }
  return { bridge, calls }
}

/** 用桩接口加载模板，并取默认设置 */
async function setup(id: string, handler: (call: Call) => unknown) {
  const script = loadTemplate(id)
  const { bridge, calls } = stubBridge(handler)
  const { host } = createHarness(script, {}, undefined, bridge)
  const meta = await host.describe(script)
  assert.equal(meta.ok, true, meta.error)
  assert.ok(meta.data.functions.includes('lists'), `${id}缺少lists`)
  assert.ok(meta.data.functions.includes('list'), `${id}缺少list`)
  const settings = mergeSettings(meta.data.settingsSchema, {})
  return { host, calls, input: () => ({ sourceId: id, script, settings }) }
}

/** 拷贝漫画接口的漫画字段 */
function copyComic(pathWord: string, name: string) {
  return {
    path_word: pathWord,
    name,
    cover: `https://example.com/${pathWord}.jpg.328x422.jpg`,
    author: [{ name: '作者' }],
    status: { value: 0 },
  }
}

test('拷贝漫画: 清单声明与传参', async () => {
  const { host, calls, input } = await setup('copymanga', (call) => {
    if (call.url.pathname.endsWith('/ranks')) {
      return {
        code: 200,
        results: {
          total: 200,
          limit: 30,
          offset: Number(call.query.offset ?? 0),
          list: [{ comic: copyComic('ranked', '排行漫画') }],
        },
      }
    }
    return {
      code: 200,
      results: {
        total: 100,
        limit: 30,
        offset: Number(call.query.offset ?? 0),
        list: [copyComic('newest', '最新漫画')],
      },
    }
  })

  const defs = await host.listDefs(input())
  assert.equal(defs.ok, true, defs.error)
  assert.deepEqual(
    defs.data.map((list) => list.id),
    ['new', 'hot', 'rank'],
  )
  assert.deepEqual(
    defs.data.find((list) => list.id === 'rank')?.filters?.[0]?.options.map((option) => option.value),
    ['week', 'month', 'total', 'day'],
  )

  // 第2页按更新时间排序
  const page = await host.list(input(), 'new', 2, {})
  assert.equal(page.ok, true, page.error)
  assert.equal(calls.at(-1)?.url.hostname, 'api.copy4000.com')
  assert.equal(calls.at(-1)?.query.ordering, '-datetime_updated')
  assert.equal(calls.at(-1)?.query.offset, '30')
  // 封面去掉尺寸后缀
  assert.equal(page.data.comics[0].cover, 'https://example.com/newest.jpg')
  assert.equal(page.data.hasMore, true)

  // 人气最高
  const hot = await host.list(input(), 'hot', 1, {})
  assert.equal(hot.ok, true, hot.error)
  assert.equal(calls.at(-1)?.query.ordering, '-popular')

  // 排行榜: 筛选项传进date_type，返回的comic字段被拍平
  const rank = await host.list(input(), 'rank', 1, { period: 'month' })
  assert.equal(rank.ok, true, rank.error)
  assert.equal(calls.at(-1)?.url.pathname, '/api/v3/ranks')
  assert.equal(calls.at(-1)?.query.date_type, 'month')
  assert.deepEqual(
    rank.data.comics.map((comic) => comic.id),
    ['ranked'],
  )
})

/** Komiic的漫画字段 */
function komiicComic(id: string, title: string) {
  return {
    id,
    title,
    status: 'ONGOING',
    imageUrl: `https://example.com/${id}.jpg`,
    authors: [{ id: 'a', name: '作者' }],
    categories: [{ id: '1', name: '愛情' }],
  }
}

test('Komiic: 清单声明与GraphQL传参', async () => {
  const { host, calls, input } = await setup('komiic', (call) => {
    const body = (call.body?.json ?? {}) as { query?: string }
    if (body.query?.includes('allCategory')) {
      return { data: { allCategory: [{ id: '1', name: '愛情' }, { id: '97', name: '劇情' }] } }
    }
    if (body.query?.includes('topRecommendedComics')) {
      return { data: { comics: [komiicComic('2', '推荐漫画')] } }
    }
    if (body.query?.includes('comicByCategories')) {
      return { data: { comics: [komiicComic('3', '分类漫画')] } }
    }
    return { data: { comics: [komiicComic('1', '热门漫画')] } }
  })

  const defs = await host.listDefs(input())
  assert.equal(defs.ok, true, defs.error)
  assert.deepEqual(
    defs.data.map((list) => list.id),
    ['hot', 'recommend', 'category'],
  )
  assert.deepEqual(
    defs.data.find((list) => list.id === 'category')?.filters?.[0]?.options.map((option) => option.value),
    ['1', '97'],
  )

  const hot = await host.list(input(), 'hot', 1, {})
  assert.equal(hot.ok, true, hot.error)
  assert.equal(hot.data.comics[0].id, '1')
  const hotBody = calls.at(-1)?.body?.json as { variables?: { pagination?: { offset?: number } } }
  assert.equal(hotBody.variables?.pagination?.offset, 0)

  // 推荐: 时间筛选与翻页
  const recommend = await host.list(input(), 'recommend', 2, { period: 'MONTH' })
  assert.equal(recommend.ok, true, recommend.error)
  const recommendBody = calls.at(-1)?.body?.json as {
    query?: string
    variables?: { period?: string; pagination?: { offset?: number } }
  }
  assert.match(recommendBody.query ?? '', /topRecommendedComics/)
  assert.equal(recommendBody.variables?.period, 'MONTH')
  assert.equal(recommendBody.variables?.pagination?.offset, 30)

  // 分类: 选中的题材ID放进categoryId列表
  const category = await host.list(input(), 'category', 1, { category: '97' })
  assert.equal(category.ok, true, category.error)
  const categoryBody = calls.at(-1)?.body?.json as { variables?: { categoryId?: string[] } }
  assert.deepEqual(categoryBody.variables?.categoryId, ['97'])
})

test('Komiic: 按作者搜索先搜作者再取其全部作品，摘要带标签', async () => {
  const { host, calls, input } = await setup('komiic', (call) => {
    const body = (call.body?.json ?? {}) as { query?: string }
    if (body.query?.includes('searchComicsAndAuthors')) {
      return { data: { searchComicsAndAuthors: { authors: [{ id: '183', name: '奧浩哉' }] } } }
    }
    if (body.query?.includes('getComicsByAuthor')) {
      return { data: { getComicsByAuthor: [komiicComic('156', 'GANTZ')] } }
    }
    return { data: {} }
  })

  const outcome = await host.searchAuthor(input(), '奧浩', 1)
  assert.equal(outcome.ok, true, outcome.error)
  // 第一个请求用关键词搜作者，第二个请求用作者的ID取作品
  const authorBody = calls[0]?.body?.json as { variables?: { keyword?: string } }
  assert.equal(authorBody.variables?.keyword, '奧浩')
  const worksBody = calls[1]?.body?.json as { variables?: { authorId?: string } }
  assert.equal(worksBody.variables?.authorId, '183')
  assert.deepEqual(
    outcome.data.comics.map((comic) => comic.id),
    ['156'],
  )
  // 摘要与详情的标签都来自categories
  assert.deepEqual(outcome.data.comics[0].tags, ['愛情'])
  assert.equal(outcome.data.hasMore, false)
})

test('再漫画: 清单声明与网页版接口传参', async () => {
  const { host, calls, input } = await setup('zaimanhua', (call) => {
    if (call.url.pathname.endsWith('/filter_type')) {
      return {
        errno: 0,
        data: {
          theme: [{ id: 0, name: '全部' }, { id: 1, name: '冒险' }],
          audience: [{ id: 0, name: '全部' }],
          status: [{ id: 0, name: '全部' }, { id: 1, name: '连载' }],
        },
      }
    }
    if (call.url.pathname.endsWith('/update_list')) {
      return {
        errno: 0,
        data: {
          totalNum: 100,
          list: [{ comicId: 1, title: '新漫画', cover: 'https://example.com/1.jpg', authors: '甲', status: '连载中' }],
        },
      }
    }
    return {
      errno: 0,
      data: {
        totalNum: 100,
        comicList: [{ id: 2, name: '分类漫画', cover: 'https://example.com/2.jpg', authors: '乙', status: '连载中' }],
      },
    }
  })

  const defs = await host.listDefs(input())
  assert.equal(defs.ok, true, defs.error)
  assert.deepEqual(
    defs.data.map((list) => list.id),
    ['update', 'filter'],
  )
  const filter = defs.data.find((item) => item.id === 'filter')
  assert.deepEqual(
    filter?.filters?.map((item) => item.key),
    ['theme', 'audience', 'status'],
  )
  assert.deepEqual(
    filter?.filters?.find((item) => item.key === 'theme')?.options.map((option) => option.value),
    ['0', '1'],
  )

  // 最近更新: 翻页参数与字段映射
  const update = await host.list(input(), 'update', 2, {})
  assert.equal(update.ok, true, update.error)
  assert.equal(calls.at(-1)?.url.pathname, '/api/v1/comic1/update_list')
  assert.equal(calls.at(-1)?.url.searchParams.get('page'), '2')
  assert.equal(calls.at(-1)?.url.searchParams.get('size'), '30')
  assert.equal(update.data.comics[0].id, '1')
  assert.equal(update.data.comics[0].title, '新漫画')
  assert.equal(update.data.hasMore, true)

  // 分类: 空筛选不带上，选中的筛选带上
  const filtered = await host.list(input(), 'filter', 1, { theme: '1', audience: '', status: '1' })
  assert.equal(filtered.ok, true, filtered.error)
  const params = calls.at(-1)?.url.searchParams
  assert.equal(params?.get('theme'), '1')
  assert.equal(params?.get('status'), '1')
  assert.equal(params?.has('audience'), false)
  assert.equal(filtered.data.comics[0].id, '2')
  assert.equal(filtered.data.comics[0].title, '分类漫画')
})
