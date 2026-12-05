/** 内置模板(JSON接口、HTML网页爬取、签名与加密接口)对着模拟网站跑 search → comic → pages */
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { mergeSettings } from '../../src/source/types.ts'
import {
  IMAGES_PER_CHAPTER,
  SEARCH_PAGE_SIZE,
  SIGN_AES_KEY,
  SIGN_API_KEY,
  createHarness,
  loadTemplate,
  revokeTokens,
  startMockSite,
} from './harness.ts'
import type { MockSite } from './harness.ts'

/** 模拟网站里标题包含`测试漫画1`的有: 测试漫画1、10、11、12 */
const KEYWORD = '测试漫画1'
const KEYWORD_MATCH_COUNT = 4

let site: MockSite

before(async () => {
  site = await startMockSite()
})

after(async () => {
  await site.close()
})

interface TemplateCase {
  id: string
  /** 除`baseUrl`外的设置项，`baseUrl`在模拟网站启动后才知道 */
  settings: () => Record<string, unknown>
  /** 请求图片时必须带对Referer(用来确认模板给的请求头确实生效) */
  imagesNeedReferer: boolean
}

const cases: TemplateCase[] = [
  {
    id: 'json-api',
    settings: () => ({ referer: `${site.baseUrl}/` }),
    imagesNeedReferer: true,
  },
  { id: 'html-site', settings: () => ({}), imagesNeedReferer: true },
  {
    id: 'signed-api',
    settings: () => ({ apiKey: SIGN_API_KEY, aesKey: SIGN_AES_KEY, username: 'user', password: 'pass' }),
    imagesNeedReferer: false,
  },
]

function createInvoker(id: string) {
  const item = cases.find((candidate) => candidate.id === id)
  assert.ok(item !== undefined)
  const script = loadTemplate(id)
  const { host } = createHarness(script)
  // 模拟网站的签名接口挂在/v2前缀下，避免与JSON接口的路径冲突
  const baseUrl = id === 'signed-api' ? `${site.baseUrl}/v2` : site.baseUrl
  const settings = { baseUrl, ...item.settings() }
  return {
    host,
    script,
    settings,
    invoke: (state: Record<string, unknown> = {}) => ({ sourceId: id, script, settings, state }),
  }
}

function escapeRegExp(text: string) {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)
}

for (const item of cases) {
  test(`${item.id}: describe`, async () => {
    const { host, script } = createInvoker(item.id)
    const meta = await host.describe(script)

    assert.equal(meta.ok, true, meta.error)
    assert.ok(meta.data.settingsSchema.some((setting) => setting.key === 'baseUrl'))
    for (const name of ['search', 'comic', 'pages']) {
      assert.ok(meta.data.functions.includes(name), `${item.id}缺少${name}`)
    }
  })

  test(`${item.id}: search → comic → pages`, async () => {
    const { host, invoke } = createInvoker(item.id)

    // 搜索: 关键词、分页
    const matched = await host.search(invoke(), KEYWORD, 1)
    assert.equal(matched.ok, true, matched.error)
    assert.equal(matched.data.comics.length, KEYWORD_MATCH_COUNT)
    assert.equal(matched.data.hasMore, false)
    const first = matched.data.comics[0]
    assert.equal(first.id, '1')
    assert.equal(first.title, '测试漫画1')
    // 模拟网站的搜索页不显示作者，所以HTML模板的搜索结果里没有作者
    assert.equal(first.author, item.id === 'html-site' ? undefined : '作者1')
    // 封面地址必须已经补全成绝对地址
    assert.match(first.cover ?? '', new RegExp(`^${escapeRegExp(site.baseUrl)}/covers/1`))
    if (item.id === 'html-site') {
      assert.deepEqual(first.coverHeaders, { referer: `${site.baseUrl}/search` })
    }

    const page1 = await host.search(invoke(), '', 1)
    assert.equal(page1.ok, true, page1.error)
    assert.equal(page1.data.comics.length, SEARCH_PAGE_SIZE)
    assert.equal(page1.data.hasMore, true)
    const lastPage = await host.search(invoke(), '', 3)
    assert.equal(lastPage.ok, true, lastPage.error)
    assert.equal(lastPage.data.hasMore, false)

    // 漫画详情: 章节列表
    const detail = await host.comic(invoke(), '1')
    assert.equal(detail.ok, true, detail.error)
    assert.equal(detail.data.title, '测试漫画1')
    assert.equal(detail.data.author, '作者1')
    assert.equal(detail.data.intro, '这是漫画1的简介')
    // 接口直接给出章节ID(`漫画ID-序号`)；HTML模板的章节ID是自己从链接里取的序号
    const chapterIds = item.id === 'html-site' ? ['1', '2', '3'] : ['1-1', '1-2', '1-3']
    assert.deepEqual(detail.data.chapters, [
      { id: chapterIds[0], title: '第1话', order: 1 },
      { id: chapterIds[1], title: '第2话', order: 2 },
      { id: chapterIds[2], title: '第3话', order: 3 },
    ])

    // 章节的图片列表
    const pages = await host.pages(invoke(), '1', chapterIds[1])
    assert.equal(pages.ok, true, pages.error)
    assert.equal(pages.data.pages.length, IMAGES_PER_CHAPTER)
    // 签名接口的图片挂在/v2/images下，其余模板的图片挂在/images下
    const imagePrefix = item.id === 'signed-api' ? `${site.baseUrl}/v2/images/1-2/` : `${site.baseUrl}/images/1-2/`
    assert.equal(pages.data.pages[0].url, `${imagePrefix}00001.png`)
    assert.ok(pages.data.pages.every((page) => page.url.startsWith(imagePrefix)))

    // 带上模板给的请求头能真的下载到图片
    for (const page of pages.data.pages) {
      const response = await fetch(page.url, { headers: { ...pages.data.headers, ...page.headers } })
      assert.equal(response.status, 200, page.url)
      assert.equal(response.headers.get('content-type'), 'image/png')
      assert.ok((await response.arrayBuffer()).byteLength > 0)
    }
    // 不带请求头时: 图片需要Referer的网站会拒绝
    const withoutHeaders = await fetch(pages.data.pages[0].url)
    assert.equal(withoutHeaders.status, item.imagesNeedReferer ? 403 : 200)
  })

  test(`${item.id}: 搜不到结果时返回空列表`, async () => {
    const { host, invoke } = createInvoker(item.id)
    const outcome = await host.search(invoke(), '不存在的漫画', 1)

    assert.equal(outcome.ok, true, outcome.error)
    assert.deepEqual(outcome.data, { comics: [], hasMore: false })
  })
}

test('json-api: 没有填写的设置项使用模板的默认值', async () => {
  const { host, script } = createInvoker('json-api')
  const meta = await host.describe(script)
  assert.equal(meta.ok, true)

  // 只填了baseUrl，referer用模板的默认值
  const settings = mergeSettings(meta.data.settingsSchema, { baseUrl: 'https://comic.example' })
  assert.deepEqual(settings, { baseUrl: 'https://comic.example', referer: 'https://example.com/' })

  // 填了值(哪怕是空字符串... 空字符串也算没有填写)时以用户为准
  assert.deepEqual(mergeSettings(meta.data.settingsSchema, { referer: 'https://other.example/' }), {
    baseUrl: 'https://example.com',
    referer: 'https://other.example/',
  })
})

test('json-api: 接口返回错误状态码时提示里带上状态码', async () => {
  const { host, script } = createInvoker('json-api')
  const outcome = await host.search(
    { sourceId: 'json-api', script, settings: { baseUrl: `${site.baseUrl}/not-exist`, referer: `${site.baseUrl}/` } },
    'a',
    1,
  )

  assert.equal(outcome.ok, false)
  assert.match(outcome.error, /搜索失败，预料之外的状态码\(404\)/)
})

test('signed-api: token保存在ctx.state里，过期或失效后自动重新登录', async () => {
  const { host, invoke } = createInvoker('signed-api')

  // 第一次调用: 没有token，先登录
  const first = await host.search(invoke(), '', 1)
  assert.equal(first.ok, true, first.error)
  assert.match(String(first.state.token), /^token-/)
  assert.equal(typeof first.state.tokenExpiresAt, 'number')

  // 把state传回去: token还在有效期内，直接沿用
  const second = await host.search(invoke(first.state), '', 2)
  assert.equal(second.ok, true, second.error)
  assert.equal(second.state.token, first.state.token)

  // token过期(state里记录的过期时间已过): 重新登录，得到新的token
  const expired = await host.search(invoke({ ...first.state, tokenExpiresAt: 0 }), '', 1)
  assert.equal(expired.ok, true, expired.error)
  assert.notEqual(expired.state.token, first.state.token)

  // token在服务端失效(比如在别处登录后被顶掉): 接口返回401，重新登录后重试
  const stillValid = await host.search(invoke(expired.state), '', 1)
  assert.equal(stillValid.ok, true, stillValid.error)
  revokeTokens()
  const revoked = await host.search(invoke(stillValid.state), '', 1)
  assert.equal(revoked.ok, true, revoked.error)
  assert.notEqual(revoked.state.token, stillValid.state.token)

  // 账号密码错误时给出提示
  const wrong = createInvoker('signed-api')
  const outcome = await wrong.host.search(
    { ...wrong.invoke(), settings: { ...wrong.settings, password: 'wrong' } },
    '',
    1,
  )
  assert.equal(outcome.ok, false)
  assert.match(outcome.error, /登录失败，code=1: 账号或密码错误/)
})

test('signed-api: 签名密钥不对时接口拒绝，提示里带上接口返回的说明', async () => {
  const { host, invoke, settings } = createInvoker('signed-api')
  const outcome = await host.search({ ...invoke(), settings: { ...settings, apiKey: 'wrong' } }, '', 1)

  assert.equal(outcome.ok, false)
  assert.match(outcome.error, /请求\/v2\/api\/login失败，预料之外的状态码\(403\).*签名错误/)
})

test('html-site: 页面结构与预期不符时报错并指出在哪个页面', async () => {
  const { host, script } = createInvoker('html-site')
  // 让章节页的地址落到一个没有图片列表的网页上
  const missing = await host.pages(
    { sourceId: 'html-site', script, settings: { baseUrl: `${site.baseUrl}/search?q=` } },
    '1',
    '1',
  )

  assert.equal(missing.ok, false)
  assert.match(missing.error, /在章节页中没有找到图片列表/)
})
