/**
 * 包子漫画模板的清单(lists/list)对着本地模拟站点跑:
 * 把设置里的`网页域名`指向模拟站点，验证清单声明、分页与筛选项的传参
 */
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { readFileSync } from 'node:fs'
import { countingBridge, createHarness } from '../extractor/harness.ts'
import type { HttpBridge } from '../../src/source/hostCore.ts'

/** 模拟站点最近一次收到的/classify查询参数，用例里断言extractor传对了筛选 */
let lastClassifyQuery = ''
/** 模拟站点最近一次收到的/list/new查询参数 */
let lastListNewQuery = ''

function card(slug: string, title: string): string {
  return `
    <div class="comics-card">
      <a class="comics-card__poster" href="/comic/${slug}">
        <amp-img data-src="https://i.example/cover/https://real.example/covers/${slug}.jpg" layout="responsive" width="240" height="320"></amp-img>
      </a>
      <div class="comics-card__title">
        <a href="/comic/${slug}">${title}</a>
      </div>
    </div>`
}

function pageOf(cards: string[]): string {
  return `<!DOCTYPE html><html><body><div class="comics-card-list">${cards.join('')}</div></body></html>`
}

function handleListNew(query: URLSearchParams): string {
  lastListNewQuery = query.toString()
  // 第1页3本，第2页空，模拟翻页到底
  const page = Number(query.get('page') ?? '1')
  const cards =
    page <= 1
      ? [card('test-1', '测试漫画1'), card('test-2', '测试漫画2'), card('test-3', '测试漫画3')]
      : []
  return pageOf(cards)
}

function handleClassify(query: URLSearchParams): string {
  lastClassifyQuery = query.toString()
  const cards: string[] = []
  const region = query.get('region') ?? ''
  const state = query.get('state') ?? ''
  const type = query.get('type') ?? ''
  if (region !== '') {
    cards.push(card(`${region}-1`, `${region}漫画1`))
  }
  if (state !== '') {
    cards.push(card(`${state}-1`, `${state}漫画1`))
  }
  if (type !== '') {
    cards.push(card(`${type}-1`, `${type}漫画1`))
  }
  // 全部筛选都是空时给4本，否则只给命中的筛选
  if (region === '' && state === '' && type === '') {
    cards.push(card('all-1', '全部1'), card('all-2', '全部2'), card('all-3', '全部3'), card('all-4', '全部4'))
  }
  return pageOf(cards)
}

let server: Server
let baseUrl: string

before(async () => {
  server = createServer((request: IncomingMessage, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost')
    void Promise.resolve().then(() => {
      if (url.pathname === '/list/new') {
        response.end(handleListNew(url.searchParams))
      } else if (url.pathname === '/classify') {
        response.end(handleClassify(url.searchParams))
      } else {
        response.statusCode = 404
        response.end('not found')
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  baseUrl = `127.0.0.1:${address.port}`
})

after(async () => {
  await server.close()
})

const script = readFileSync(new URL('../../src/source/templates/baozimh.js', import.meta.url), 'utf8')

/** 模板把网页域名拼进https地址，对127.0.0.1的请求改走http再交给代发 */
const loopbackBridge: HttpBridge = (sourceId, request) => {
  const url = new URL(request.url)
  if (url.protocol === 'https:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost')) {
    url.protocol = 'http:'
    return countingBridge(sourceId, { ...request, url: url.href })
  }
  return countingBridge(sourceId, request)
}

/** 用模拟站点作为`网页域名`创建harness */
function createInput() {
  const { host, input } = createHarness(script, {}, undefined, loopbackBridge)
  return { host, input: () => ({ ...input(), settings: { ...input().settings, webDomain: baseUrl } }) }
}

test('包子漫画: describe能看到lists和list', async () => {
  const { host, input } = createInput()
  const meta = await host.describe(script)

  assert.equal(meta.ok, true, meta.error)
  assert.ok(meta.data.functions.includes('lists'), '缺少lists')
  assert.ok(meta.data.functions.includes('list'), '缺少list')
  assert.ok(input() !== undefined)
})

test('包子漫画: lists声明最新与分类，分类带三个筛选项', async () => {
  const { host, input } = createInput()
  const outcome = await host.listDefs(input())

  assert.equal(outcome.ok, true, outcome.error)
  assert.deepEqual(
    outcome.data.map((list) => list.id),
    ['new', 'classify'],
  )
  const classify = outcome.data.find((list) => list.id === 'classify')
  assert.ok(classify !== undefined)
  assert.deepEqual(
    classify.filters?.map((filter) => filter.key),
    ['region', 'state', 'type'],
  )
  // 每个筛选的默认值是第一个选项(全部)
  for (const filter of classify.filters ?? []) {
    assert.equal(filter.default, '')
    assert.equal(filter.options[0]?.label, '全部')
  }
})

test('包子漫画: 最新清单能翻页，翻到底后hasMore为false', async () => {
  const { host, input } = await createInput()

  const page1 = await host.list(input(), 'new', 1, {})
  assert.equal(page1.ok, true, page1.error)
  assert.equal(page1.data.comics.length, 3)
  assert.equal(page1.data.hasMore, true)
  assert.equal(page1.data.comics[0].id, '/comic/test-1')
  // 封面被unwrapCover还原成原始地址
  assert.equal(page1.data.comics[0].cover, 'https://real.example/covers/test-1.jpg')

  const page2 = await host.list(input(), 'new', 2, {})
  assert.equal(page2.ok, true, page2.error)
  assert.equal(page2.data.comics.length, 0)
  assert.equal(page2.data.hasMore, false)
})

test('包子漫画: 分类清单把筛选项带进请求', async () => {
  const { host, input } = createInput()

  const outcome = await host.list(input(), 'classify', 1, { region: 'cn', state: 'serial', type: '' })
  assert.equal(outcome.ok, true, outcome.error)
  assert.equal(lastClassifyQuery, 'region=cn&state=serial')
  // 命中的筛选各给一本
  assert.deepEqual(
    outcome.data.comics.map((comic) => comic.title),
    ['cn漫画1', 'serial漫画1'],
  )

  // 不带筛选时给全部4本
  const all = await host.list(input(), 'classify', 1, {})
  assert.equal(all.ok, true, all.error)
  assert.equal(all.data.comics.length, 4)
  // 空值的筛选参数会让站点返回404，page=1会让站点301跳转，所以都不要带上
  assert.equal(lastClassifyQuery, '')
})

test('包子漫画: 翻页时才带page参数', async () => {
  const { host, input } = createInput()

  const first = await host.list(input(), 'new', 1, {})
  assert.equal(first.ok, true, first.error)
  assert.equal(lastListNewQuery, '')

  await host.list(input(), 'new', 2, {})
  assert.equal(lastListNewQuery, 'page=2')

  await host.list(input(), 'classify', 2, { region: 'jp' })
  assert.equal(lastClassifyQuery, 'region=jp&page=2')
})
