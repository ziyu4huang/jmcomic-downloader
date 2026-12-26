/** 宿主(`ExtractorHost`)的测试: 调用、校验、state、worker重启、http并发、超时 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ExtractorHost, MAX_HTTP_CONCURRENCY } from '../../src/source/hostCore.ts'
import type { HttpBridge, InvokeOutcome } from '../../src/source/hostCore.ts'
import {
  SOURCE_ID,
  FakeWorker,
  bridgeStats,
  createHarness,
  loadTemplate,
  resetBridgeStats,
  startMockSite,
} from './harness.ts'

const META_SCRIPT = `
defineExtractor({
  name: '测试漫画源',
  description: '用于测试',
  settingsSchema: [
    { key: 'baseUrl', label: '网站地址', type: 'text', default: 'https://default.example' },
    { key: 'line', label: '线路', type: 'select', options: [{ label: '一', value: '1' }] },
  ],
  async search(args, ctx) { return { comics: [] } },
  async comic(args, ctx) { return { id: '1', title: 't', chapters: [] } },
  async pages(args, ctx) { return [] },
})`

/** 只实现了search，search的行为由传入的函数体决定 */
const searchOnly = (body: string) =>
  `defineExtractor({ async search(args, ctx) { ${body} }, async comic() {}, async pages() {} })`

test('describe: 返回extractor的名称、设置表单和已实现的函数', async () => {
  const { host } = createHarness(META_SCRIPT)
  const outcome = await host.describe(META_SCRIPT)

  assert.equal(outcome.ok, true)
  assert.deepEqual(outcome.data, {
    name: '测试漫画源',
    description: '用于测试',
    settingsSchema: [
      {
        key: 'baseUrl',
        label: '网站地址',
        type: 'text',
        default: 'https://default.example',
        options: undefined,
        placeholder: undefined,
        description: undefined,
      },
      {
        key: 'line',
        label: '线路',
        type: 'select',
        default: undefined,
        options: [{ label: '一', value: '1' }],
        placeholder: undefined,
        description: undefined,
      },
    ],
    functions: ['search', 'comic', 'pages'],
  })
})

test('describe: 脚本有语法错误或没有调用defineExtractor时给出明确的提示', async () => {
  const { host } = createHarness('')

  const syntax = await host.describe('defineExtractor({ name: ')
  assert.equal(syntax.ok, false)
  assert.match(syntax.error, /加载extractor失败/)

  const missing = await host.describe('const a = 1')
  assert.equal(missing.ok, false)
  assert.match(missing.error, /没有调用`defineExtractor/)

  // 出错之后worker仍然可以用
  const ok = await host.describe(META_SCRIPT)
  assert.equal(ok.ok, true)
})

test('调用extractor: 参数、settings、日志、state都能正确传递', async () => {
  const script = `
    defineExtractor({
      name: 'state',
      async search(args, ctx) {
        ctx.log('搜索', args.keyword)
        ctx.state.count = (ctx.state.count ?? 0) + 1
        ctx.state.keyword = args.keyword
        if (ctx.settings.token !== 'abc') throw new Error('settings没有传进来')
        return { comics: [{ id: '1', title: args.keyword }] }
      },
      async comic() {},
      async pages() {},
    })`
  const { host, input } = createHarness(script, { token: 'abc' })

  const first = await host.search({ ...input(), state: {} }, '关键词', 2)
  assert.equal(first.ok, true)
  assert.deepEqual(first.logs, ['搜索 关键词'])
  assert.deepEqual(first.state, { count: 1, keyword: '关键词' })

  // 把上一次返回的state传回去，extractor可以看到之前的值
  const second = await host.search({ ...input(), state: first.state }, '第二个', 1)
  assert.equal(second.ok, true)
  assert.deepEqual(second.state, { count: 2, keyword: '第二个' })
})

test('state: extractor在state里放了无法保存成JSON的内容时，调用仍然成功', async () => {
  const { host, input } = createHarness(
    searchOnly(`ctx.state.self = ctx.state; ctx.state.fn = () => 1; ctx.state.keep = '保留'; return { comics: [] }`),
  )
  const outcome = await host.search(input(), 'a', 1)

  assert.equal(outcome.ok, true)
  assert.equal(outcome.state.keep, '保留')
  assert.equal(outcome.state.self, undefined)
})

test('校验: 返回值不符合要求时，提示里要指出是哪个函数的哪个字段', async () => {
  const cases: Array<{
    script: string
    call: (host: ExtractorHost, input: () => object) => Promise<InvokeOutcome<unknown>>
    pattern: RegExp
  }> = [
    {
      script: searchOnly(`return { comics: "x" }`),
      call: (host, input) => host.search(input(), 'a', 1),
      pattern: /extractor返回的数据不符合要求: `search\(\)`的返回值缺少`comics`数组，实际是字符串/,
    },
    {
      script: searchOnly(`return { comics: [{ title: "没有id" }] }`),
      call: (host, input) => host.search(input(), 'a', 1),
      pattern: /`search\(\)`返回的`comics\[0\]`缺少`id`/,
    },
    {
      script: `defineExtractor({ async search() {}, async comic() { return { id: 1, title: "t" } }, async pages() {} })`,
      call: (host, input) => host.comic(input(), '1'),
      pattern: /`comic\(\)`返回的章节列表应该是数组，实际是undefined/,
    },
    {
      // 图片地址是相对地址时提示用new URL补全
      script: `defineExtractor({ async search() {}, async comic() {}, async pages() { return { pages: ["/images/1.png"] } } })`,
      call: (host, input) => host.pages(input(), '1', '1'),
      pattern: /不是以http:\/\/或https:\/\/开头的绝对地址.*new URL/,
    },
    {
      script: `defineExtractor({ async search() {}, async comic() {}, async pages() { return { pages: [] } } })`,
      call: (host, input) => host.pages(input(), '1', '1'),
      pattern: /`pages\(\)`返回的图片列表为空/,
    },
    {
      script: `defineExtractor({ async search() {}, async comic() {}, async pages() { return { pages: [{ url: "https://x/a.png", blockNum: -1 }] } } })`,
      call: (host, input) => host.pages(input(), '1', '1'),
      pattern: /`pages\(\)`返回的`pages\[0\]`的`blockNum`应该是非负数字/,
    },
    {
      script: `defineExtractor({ async search() {}, async comic() {}, async pages() {}, async lists() { return { lists: "x" } } })`,
      call: (host, input) => host.listDefs(input()),
      pattern: /`lists\(\)`的返回值缺少`lists`数组，实际是字符串/,
    },
    {
      script: `defineExtractor({ async search() {}, async comic() {}, async pages() {}, async lists() { return { lists: [{ id: "a" }] } } })`,
      call: (host, input) => host.listDefs(input()),
      pattern: /`lists\(\)`返回的`lists\[0\]`\(id为`a`\)的`title`/,
    },
    {
      script: `defineExtractor({ async search() {}, async comic() {}, async pages() {}, async lists() { return { lists: [{ id: "a", title: "A", filters: [{ key: "k", label: "K" }] }] } } })`,
      call: (host, input) => host.listDefs(input()),
      pattern: /`filters\[0\]`\(key为`k`\)缺少`options`数组/,
    },
    {
      script: `defineExtractor({ async search() {}, async comic() {}, async pages() {}, async list() { return { comics: "x" } } })`,
      call: (host, input) => host.list(input(), 'a', 1, {}),
      pattern: /`list\(\)`的返回值缺少`comics`数组，实际是字符串/,
    },
  ]

  for (const item of cases) {
    const { host, input } = createHarness(item.script)
    const outcome = await item.call(host, input)
    assert.equal(outcome.ok, false, item.script)
    assert.match(outcome.error, item.pattern)
  }
})

test('校验: lists的返回值会补全筛选项的默认值，list的返回值与search一致', async () => {
  const script = `
    defineExtractor({
      async search() {},
      async comic() {},
      async pages() {},
      async lists() {
        return {
          lists: [
            { id: 'new', title: '最新' },
            {
              id: 'classify',
              title: '分类',
              filters: [
                {
                  key: 'type',
                  label: '题材',
                  options: [
                    { label: '全部', value: '' },
                    { label: '恋爱', value: 'love' },
                  ],
                },
              ],
            },
          ],
        }
      },
      async list() {
        return { comics: [{ id: '1', title: 'T', cover: '//c.example/a.jpg' }] }
      },
    })`
  const { host, input } = createHarness(script)

  const defs = await host.listDefs(input())
  assert.equal(defs.ok, true, defs.error)
  assert.deepEqual(defs.data[0], { id: 'new', title: '最新', filters: undefined })
  assert.deepEqual(defs.data[1].filters, [
    {
      key: 'type',
      label: '题材',
      options: [
        { label: '全部', value: '' },
        { label: '恋爱', value: 'love' },
      ],
      // 没有写default时用第一个选项
      default: '',
    },
  ])

  const result = await host.list(input(), 'new', 1, {})
  assert.equal(result.ok, true, result.error)
  assert.equal(result.data.hasMore, true)
  assert.equal(result.data.comics[0].cover, 'https://c.example/a.jpg')
})

test('校验: 图片地址可以写成字符串，//开头的地址会补成https，blockNum取整', async () => {
  const script = `
    defineExtractor({
      async search() {},
      async comic() {},
      async pages() {
        return {
          pages: [
            '//cdn.example.com/a.png',
            { url: 'https://cdn.example.com/b.png', blockNum: 2.7, headers: { Referer: 'x' } },
          ],
          headers: { cookie: 'a=b' },
        }
      },
    })`
  const { host, input } = createHarness(script)
  const outcome = await host.pages(input(), '1', '1')

  assert.equal(outcome.ok, true)
  assert.deepEqual(outcome.data, {
    pages: [
      { url: 'https://cdn.example.com/a.png', headers: {}, blockNum: 0 },
      { url: 'https://cdn.example.com/b.png', headers: { Referer: 'x' }, blockNum: 2 },
    ],
    headers: { cookie: 'a=b' },
  })
})

test('校验: comic的返回值会补全成完整的详情结构', async () => {
  const script = `defineExtractor({
    async search() {},
    async comic() {
      return {
        comicId: 123,
        title: ' 标题 ',
        description: '简介',
        author: ['甲', '乙', 3],
        chapters: [{ id: 'a', title: '第一话' }, { title: '第二话', id: 'b', order: 9 }],
      }
    },
    async pages() {},
  })`
  const { host, input } = createHarness(script)
  const outcome = await host.comic(input(), '123')

  assert.equal(outcome.ok, true)
  assert.deepEqual(outcome.data, {
    id: '123',
    title: '标题',
    cover: undefined,
    coverHeaders: undefined,
    author: '甲, 乙',
    status: undefined,
    tags: undefined,
    intro: '简介',
    chapters: [
      { id: 'a', title: '第一话', order: 1 },
      { id: 'b', title: '第二话', order: 9 },
    ],
  })
})

test('校验: 章节缺少id或title时报错并指出是第几项', async () => {
  const script = `defineExtractor({ async search() {}, async comic() { return { id: '1', title: 't', chapters: [{ id: 'a' }] } }, async pages() {} })`
  const { host, input } = createHarness(script)
  const outcome = await host.comic(input(), '1')

  assert.equal(outcome.ok, false)
  assert.match(outcome.error, /`comic\(\)`返回的章节列表\[0\]缺少`id`或`title`/)
})

test('调用没有实现的函数、extractor抛出异常、返回值无法传回时返回失败与原因', async () => {
  const { host, input } = createHarness(META_SCRIPT)

  const latest = await host.latest(input(), 1)
  assert.equal(latest.ok, false)
  assert.match(latest.error, /extractor没有实现`latest\(\)`/)

  const throwing = createHarness(searchOnly(`throw new Error("接口返回了奇怪的东西")`))
  const outcome = await throwing.host.search(throwing.input(), 'a', 1)
  assert.equal(outcome.ok, false)
  assert.match(outcome.error, /接口返回了奇怪的东西/)

  const uncloneable = createHarness(searchOnly(`return { comics: [], extra: () => 1 }`))
  const cloneOutcome = await uncloneable.host.search(uncloneable.input(), 'a', 1)
  assert.equal(cloneOutcome.ok, false)
  assert.match(cloneOutcome.error, /无法传回宿主/)
})

test('http: extractor通过宿主代发请求，代发失败时extractor会收到异常', async () => {
  const script = searchOnly(`
    const resp = await ctx.http.get(ctx.settings.baseUrl + '/api/search', {
      query: { keyword: args.keyword, page: args.page },
      responseType: 'json',
    })
    return { comics: resp.json().results.map((item) => ({ id: String(item.id), title: item.title })) }
  `)

  const site = await startMockSite()
  try {
    const { host, input } = createHarness(script, { baseUrl: site.baseUrl })
    const outcome = await host.search(input(), '测试漫画1', 1)
    assert.equal(outcome.ok, true)
    // 测试漫画1、10、11、12
    assert.deepEqual(
      outcome.data.comics.map((comic) => comic.title),
      ['测试漫画1', '测试漫画10', '测试漫画11', '测试漫画12'],
    )
  } finally {
    await site.close()
  }

  const failing: HttpBridge = async () => ({ ok: false, error: '漫画源http请求失败: 连接被拒绝' })
  const host = new ExtractorHost(() => new FakeWorker(), failing)
  const failure = await host.search({ sourceId: SOURCE_ID, script, settings: { baseUrl: 'http://x' } }, 'a', 1)
  assert.equal(failure.ok, false)
  assert.match(failure.error, /漫画源http请求失败: 连接被拒绝/)
})

test('http: 同一个漫画源同时进行的请求不超过上限，不同漫画源互不影响', async () => {
  const script = searchOnly(`
    await Promise.all(Array.from({ length: 3 }, () => ctx.http.get(ctx.settings.baseUrl + '/slow')))
    return { comics: [] }
  `)
  const site = await startMockSite()
  try {
    resetBridgeStats()
    const { host } = createHarness(script, { baseUrl: site.baseUrl })
    const settings = { baseUrl: site.baseUrl }

    // 两个漫画源同时各有6个调用，每个调用里并发3个请求
    const outcomes = await Promise.all([
      ...Array.from({ length: 6 }, () => host.search({ sourceId: SOURCE_ID, script, settings }, 'a', 1)),
      ...Array.from({ length: 6 }, () => host.search({ sourceId: 'other', script, settings }, 'a', 1)),
    ])

    assert.ok(outcomes.every((outcome) => outcome.ok))
    const stats = bridgeStats()
    assert.equal(stats.requestCount, 36)
    assert.equal(stats.maxInFlightBySource.get(SOURCE_ID), MAX_HTTP_CONCURRENCY)
    assert.equal(stats.maxInFlightBySource.get('other'), MAX_HTTP_CONCURRENCY)
    assert.equal(stats.maxInFlight, MAX_HTTP_CONCURRENCY * 2)
  } finally {
    await site.close()
  }
})

test('worker重启: 进行中的调用失败，旧worker迟到的消息被丢弃，新worker可以继续用', async () => {
  const script = searchOnly(`
    await ctx.http.get(ctx.settings.baseUrl + '/slow')
    return { comics: [] }
  `)
  const site = await startMockSite()
  try {
    const { host, workers, input } = createHarness(script, { baseUrl: site.baseUrl })
    const first = host.search(input(), 'a', 1)
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(workers.length, 1)
    const oldWorker = workers[0]
    const onOldWorkerMessage = oldWorker.onmessage as (event: { data: unknown }) => unknown
    // 宿主创建worker时发给它的init消息里带着token
    const oldToken = (oldWorker.received[0] as { token: number }).token

    // worker自身出错，宿主要重启它并让进行中的调用失败
    oldWorker.onerror?.({ message: '脚本占用内存过多' } as ErrorEvent)
    const firstOutcome = await first
    assert.equal(firstOutcome.ok, false)
    assert.match(firstOutcome.error, /extractor worker已重启\(worker发生错误: 脚本占用内存过多\)/)
    assert.equal(oldWorker.terminated, true)

    // 新调用使用新的worker
    const second = host.search(input(), 'a', 1)
    assert.equal(workers.length, 2)
    assert.equal((await second).ok, true)
    const newWorker = workers[1]
    const onNewWorkerMessage = newWorker.onmessage as (event: { data: unknown }) => unknown
    const newToken = (newWorker.received[0] as { token: number }).token
    assert.notEqual(newToken, oldToken)

    // 旧worker迟到的http请求不会被执行(对照: 新worker的请求会)
    const lateHttp = { type: 'http', id: 9000, sourceId: SOURCE_ID, request: { url: `${site.baseUrl}/covers/1.jpg` } }
    resetBridgeStats()
    onOldWorkerMessage({ data: { ...lateHttp, token: oldToken } })
    onNewWorkerMessage({ data: { ...lateHttp, token: newToken } })
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(statsByUrlCount('/covers/1.jpg'), 1)

    // 旧worker迟到的调用结果也不会被当真
    const third = host.search(input(), 'a', 1)
    await new Promise((resolve) => setTimeout(resolve, 20))
    onOldWorkerMessage({
      data: {
        type: 'invoke-response',
        token: oldToken,
        id: 999,
        ok: true,
        result: { comics: [{ id: 'fake', title: '伪造的结果' }] },
        logs: [],
        state: {},
      },
    })
    assert.equal((await third).ok, true)
  } finally {
    await site.close()
  }
})

test('worker重启: 重启前进行中的http请求迟到的归还，不占新worker的名额也不交给排队的请求', async () => {
  const script = searchOnly(`
    await ctx.http.get(ctx.settings.baseUrl + '/' + args.keyword)
    return { comics: [] }
  `)
  // 由测试决定何时返回的代发: 每个请求挂起，等测试放行
  const held: Array<{ keyword: string; release: () => void }> = []
  const bridge: HttpBridge = (_sourceId, request) =>
    new Promise((resolve) => {
      held.push({
        keyword: new URL(request.url).pathname.slice(1),
        release: () =>
          resolve({ ok: true, response: { status: 200, headers: {}, url: request.url, responseType: 'text', data: '', isJson: false } }),
      })
    })
  const { host, workers, input } = createHarness(script, { baseUrl: 'http://x' }, undefined, bridge)
  /** 等到代发收到第`count`个请求 */
  const untilHeld = async (count: number) => {
    for (let i = 0; i < 200 && held.length < count; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    assert.equal(held.length, count)
  }
  const release = (keywords: string[]) => {
    for (const item of held.filter((item) => keywords.includes(item.keyword))) {
      item.release()
    }
  }

  // 旧worker: 名额占满，还有一个请求在排队
  const oldNames = Array.from({ length: MAX_HTTP_CONCURRENCY }, (_, i) => `old${i}`)
  const oldInvokes = [...oldNames, 'old-queued'].map((keyword) => host.search(input(), keyword, 1))
  await untilHeld(MAX_HTTP_CONCURRENCY)
  workers[0].onerror?.({ message: '脚本占用内存过多' } as ErrorEvent)
  assert.ok((await Promise.all(oldInvokes)).every((outcome) => !outcome.ok))

  // 新worker: 名额同样占满，也有一个在排队(重启前占的名额必须已经清掉)
  const newNames = Array.from({ length: MAX_HTTP_CONCURRENCY }, (_, i) => `new${i}`)
  const newInvokes = [...newNames, 'new-queued'].map((keyword) => host.search(input(), keyword, 1))
  await untilHeld(MAX_HTTP_CONCURRENCY * 2)

  // 旧worker那批请求这时才结束: 迟到的归还不能让新worker里排队的请求插进来
  release(oldNames)
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(held.length, MAX_HTTP_CONCURRENCY * 2)

  // 新worker自己的请求结束时，排队的请求照常拿到名额
  release([newNames[0]])
  await untilHeld(MAX_HTTP_CONCURRENCY * 2 + 1)
  release([...newNames, 'new-queued'])
  for (const outcome of await Promise.all(newInvokes)) {
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.error)
  }
})

function statsByUrlCount(urlPart: string) {
  return bridgeStats().seenRequests.filter((request) => request.url.includes(urlPart)).length
}

test('超时: extractor长时间不返回时重启worker，之后的调用照常进行', async () => {
  const script = searchOnly(`
    if (args.keyword === 'hang') { await new Promise(() => {}) }
    return { comics: [] }
  `)
  const { host, workers, input } = createHarness(script, {}, 80)

  const timedOut = await host.search(input(), 'hang', 1)
  assert.equal(timedOut.ok, false)
  assert.match(timedOut.error, /调用extractor的`search\(\)`超时\(0\.08秒\)/)
  assert.equal(workers[0].terminated, true)

  const ok = await host.search(input(), 'ok', 1)
  assert.equal(ok.ok, true)
  assert.equal(workers.length, 2)
})

test('创建worker失败时返回失败与原因', async () => {
  const host = new ExtractorHost(
    () => {
      throw new Error('SecurityError: the operation is insecure')
    },
    async () => ({ ok: false, error: '' }),
  )
  const outcome = await host.describe(META_SCRIPT)
  assert.equal(outcome.ok, false)
  assert.match(outcome.error, /创建extractor worker失败: SecurityError/)
})

test('内置模板: 每个模板都能被describe，并且实现了必需的函数', async () => {
  const { host } = createHarness('')
  for (const id of ['jm-copy', 'copymanga', 'baozimh', 'komiic', 'zaimanhua', 'json-api', 'html-site', 'signed-api']) {
    const outcome = await host.describe(loadTemplate(id))
    assert.equal(outcome.ok, true, `${id}: ${outcome.error ?? ''}`)
    for (const name of ['search', 'comic', 'pages']) {
      assert.ok(outcome.data.functions.includes(name), `${id}缺少${name}`)
    }
    // 能从ID直接拼出网址的模板都实现了comicUrl；zaimanhua的漫画页是拼音slug，不实现
    const comicUrlExpected = id !== 'zaimanhua' && id !== 'json-api' && id !== 'html-site' && id !== 'signed-api'
    assert.equal(outcome.data.functions.includes('comicUrl'), comicUrlExpected, `${id}的comicUrl实现情况不对`)
    assert.notEqual(outcome.data.name, '未命名漫画源')
  }
})
