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

/** 首页的一个板块(热门漫画、推荐国漫等)，结构与真实站点的`.index-recommend-items`一致 */
function homeSection(title: string, cards: string[], isRank = false): string {
  return `
    <div class="${isRank ? 'index-rank ' : ''}index-recommend-items">
      <div class="catalog-head"><h2 class="catalog-title">${title}</h2></div>
      <div class="pure-g">${cards.join('')}</div>
    </div>`
}

/** 首页: 排行与推荐板块各给两三本 */
function homepage(): string {
  return `<!DOCTYPE html><html><body><div class="mt-5 index"><div class="l-content">
    ${homeSection('熱門漫畫', [card('hot-1', '热门漫画1'), card('hot-2', '热门漫画2')], true)}
    ${homeSection('推薦國漫', [card('cn-rec-1', '推荐国漫1'), card('cn-rec-2', '推荐国漫2')])}
    ${homeSection('推薦韓漫', [card('kr-rec-1', '推荐韩漫1')])}
  </div></div></body></html>`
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
      if (url.pathname === '/') {
        response.end(homepage())
      } else if (url.pathname === '/list/new') {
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

test('包子漫画: lists声明热门/推荐/最新/分类，分类带四个筛选项', async () => {
  const { host, input } = createInput()
  const outcome = await host.listDefs(input())

  assert.equal(outcome.ok, true, outcome.error)
  assert.deepEqual(
    outcome.data.map((list) => list.id),
    ['hot', 'recommend', 'new', 'classify'],
  )
  const classify = outcome.data.find((list) => list.id === 'classify')
  assert.ok(classify !== undefined)
  assert.deepEqual(
    classify.filters?.map((filter) => filter.key),
    ['region', 'state', 'type', 'filter'],
  )
  // 每个筛选的默认值是第一个选项(全部)
  for (const filter of classify.filters ?? []) {
    assert.equal(filter.default, '')
    assert.equal(filter.options[0]?.label, '全部')
  }
  // 推荐清单的板块选项是首页的几个推荐区
  const recommend = outcome.data.find((list) => list.id === 'recommend')
  assert.deepEqual(
    recommend?.filters?.[0]?.options.map((option) => option.value),
    ['推薦國漫', '推薦韓漫', '推薦日漫', '熱血漫畫'],
  )
})

test('包子漫画: 热门漫画取自首页的排行榜板块，推荐按板块取内容，都没有分页', async () => {
  const { host, input } = createInput()

  const hot = await host.list(input(), 'hot', 1, {})
  assert.equal(hot.ok, true, hot.error)
  assert.deepEqual(
    hot.data.comics.map((comic) => comic.title),
    ['热门漫画1', '热门漫画2'],
  )
  assert.equal(hot.data.hasMore, false)

  const recommend = await host.list(input(), 'recommend', 1, { section: '推薦韓漫' })
  assert.equal(recommend.ok, true, recommend.error)
  assert.deepEqual(
    recommend.data.comics.map((comic) => comic.title),
    ['推荐韩漫1'],
  )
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

  const outcome = await host.list(input(), 'classify', 1, { region: 'cn', state: 'serial', type: '', filter: 'ABCD' })
  assert.equal(outcome.ok, true, outcome.error)
  assert.equal(lastClassifyQuery, 'region=cn&state=serial&filter=ABCD')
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
