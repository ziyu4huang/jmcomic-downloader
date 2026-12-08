/**
 * 测试用的工具
 *
 * extractor直接在本进程里执行(用与web worker相同的runtime，但不经过真正的worker)，
 * http请求用Node的fetch发送，代替Rust的代发
 */
import { createCipheriv, createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { ExtractorHost } from '../../src/source/hostCore.ts'
import type { HostWorker, HttpBridge } from '../../src/source/hostCore.ts'
import type { HostToWorkerMessage, WorkerToHostMessage } from '../../src/source/protocol.ts'
import { createWorkerRuntime } from '../../src/source/worker/runtime.ts'

/** 在本进程里模拟web worker: 消息的传递放到下一个宏任务里，与真正的worker一样是异步的 */
export class FakeWorker implements HostWorker {
  onmessage: ((event: MessageEvent<unknown>) => unknown) | null = null
  onerror: ((event: ErrorEvent) => unknown) | null = null
  onmessageerror: ((event: MessageEvent<unknown>) => unknown) | null = null
  terminated = false
  /** 收到过多少条来自宿主的消息 */
  received: HostToWorkerMessage[] = []
  // 与真正的worker一样，消息要经过结构化克隆(函数等内容会克隆失败)
  private runtime = createWorkerRuntime((message) => {
    if (this.terminated) {
      return
    }
    const cloned = structuredClone(message)
    setTimeout(() => this.onmessage?.({ data: cloned } as MessageEvent), 0)
  })

  postMessage(message: unknown): void {
    if (this.terminated) {
      return
    }
    const data = message as HostToWorkerMessage
    this.received.push(data)
    setTimeout(() => this.runtime.handle(data), 0)
  }

  terminate(): void {
    this.terminated = true
    this.runtime.terminate()
  }
}

export const SOURCE_ID = 'test-source'

/** 读取内置的extractor模板 */
export function loadTemplate(id: string): string {
  return readFileSync(new URL(`../../src/source/templates/${id}.js`, import.meta.url), 'utf8')
}

export function createHarness(
  script: string,
  settings: Record<string, unknown> = {},
  invokeTimeoutMs?: number,
  bridge: HttpBridge = countingBridge,
) {
  const workers: FakeWorker[] = []
  const host = new ExtractorHost(
    () => {
      const worker = new FakeWorker()
      workers.push(worker)
      return worker
    },
    bridge,
    invokeTimeoutMs,
  )
  const input = () => ({ sourceId: SOURCE_ID, script, settings })
  return { host, workers, input }
}

/** 带并发统计的http代发 */
let inFlight = 0
let maxInFlight = 0
let requestCount = 0
const maxInFlightBySource = new Map<string, number>()
const inFlightBySource = new Map<string, number>()
const seenRequests: Array<{ sourceId: string; url: string; headers?: Record<string, string> }> = []

export function resetBridgeStats() {
  inFlight = 0
  maxInFlight = 0
  requestCount = 0
  maxInFlightBySource.clear()
  inFlightBySource.clear()
  seenRequests.length = 0
}

export function bridgeStats() {
  return { maxInFlight, maxInFlightBySource, requestCount, seenRequests }
}

export const countingBridge: HttpBridge = async (sourceId, request) => {
  seenRequests.push({ sourceId, url: request.url, headers: request.headers })
  requestCount += 1
  const sourceInFlight = (inFlightBySource.get(sourceId) ?? 0) + 1
  inFlightBySource.set(sourceId, sourceInFlight)
  inFlight += 1
  maxInFlight = Math.max(maxInFlight, inFlight)
  maxInFlightBySource.set(sourceId, Math.max(maxInFlightBySource.get(sourceId) ?? 0, sourceInFlight))
  try {
    return await fetchBridge(sourceId, request)
  } finally {
    inFlightBySource.set(sourceId, sourceInFlight - 1)
    inFlight -= 1
  }
}

/** 把请求转成fetch发出去，行为与Rust那边的代发一致 */
export const fetchBridge: HttpBridge = async (_sourceId, request) => {
  const url = new URL(request.url)
  for (const [key, value] of Object.entries(request.query ?? {})) {
    url.searchParams.set(key, value === null ? '' : typeof value === 'string' ? value : JSON.stringify(value))
  }

  const headers = new Headers()
  for (const [key, value] of Object.entries(request.headers ?? {})) {
    headers.set(key, value)
  }
  let body: BodyInit | undefined
  if (request.body) {
    if ('json' in request.body) {
      body = JSON.stringify(request.body.json)
      headers.set('content-type', 'application/json')
    } else if ('form' in request.body) {
      body = new URLSearchParams(request.body.form).toString()
      headers.set('content-type', 'application/x-www-form-urlencoded')
    } else if ('text' in request.body) {
      body = request.body.text
      headers.set('content-type', 'text/plain')
    } else {
      body = Buffer.from(request.body.bytes, 'base64')
      headers.set('content-type', 'application/octet-stream')
    }
  }

  try {
    const response = await fetch(url, {
      method: (request.method ?? '').trim() || 'GET',
      headers,
      body,
      redirect: 'follow',
      signal: AbortSignal.timeout((request.timeoutSec ?? 30) * 1000),
    })
    const responseHeaders: Record<string, string> = {}
    response.headers.forEach((value, key) => {
      responseHeaders[key] = value
    })
    // undici的forEach不包含set-cookie，测试里的cookie jar需要它
    const setCookies = response.headers.getSetCookie()
    if (setCookies.length > 0) {
      responseHeaders['set-cookie'] = setCookies.join('\n')
    }

    const text = await response.text()
    let data: unknown = text
    let isJson = false
    if (request.responseType === 'json') {
      // 与Rust一致: 响应内容不是JSON时不当作错误，`data`为响应原文
      try {
        data = JSON.parse(text)
        isJson = true
      } catch {
        data = text
      }
    } else if (request.responseType === 'bytes') {
      data = Buffer.from(text, 'latin1').toString('base64')
    }
    return {
      ok: true,
      response: {
        status: response.status,
        headers: responseHeaders,
        url: response.url,
        responseType: request.responseType ?? 'text',
        data,
        isJson,
      },
    }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * 模拟Rust端reqwest的cookie jar: 每个漫画源一个jar，响应的set-cookie存进去，发请求时自动带上。
 * 与reqwest一致——请求已经手动带了cookie头时jar不再插值(手动值就是最终值)。
 * 依赖cookie的站点(例如带反爬挑战的)必须经过它，否则测试行为与app不一致
 */
export function createJarBridge(inner: HttpBridge = countingBridge): HttpBridge {
  const jars = new Map<string, Map<string, string>>()
  return async (sourceId, request) => {
    const jar = jars.get(sourceId) ?? new Map<string, string>()
    jars.set(sourceId, jar)
    const headers = { ...request.headers }
    if (headers.cookie === undefined && jar.size > 0) {
      headers.cookie = [...jar].map(([key, value]) => `${key}=${value}`).join('; ')
    }
    const result = await inner(sourceId, { ...request, headers })
    if (result.ok) {
      for (const cookie of (result.response.headers['set-cookie'] ?? '').split('\n')) {
        // Max-Age=0是删除cookie
        const [pair, ...attributes] = cookie.split(';')
        const index = pair.indexOf('=')
        if (index <= 0) {
          continue
        }
        const name = pair.slice(0, index).trim()
        if (attributes.some((attribute) => attribute.trim() === 'Max-Age=0')) {
          jar.delete(name)
        } else {
          jar.set(name, pair.slice(index + 1).trim())
        }
      }
    }
    return result
  }
}

// region 模拟网站

export const SIGN_API_KEY = 'test-api-key'
export const SIGN_AES_KEY = '0123456789abcdef'
export const LOGIN_USERNAME = 'user'
export const LOGIN_PASSWORD = 'pass'
/** 模拟网站每次搜索返回的结果数 */
export const SEARCH_PAGE_SIZE = 5
/** 模拟网站的漫画数量 */
export const COMIC_COUNT = 12
export const CHAPTERS_PER_COMIC = 3
export const IMAGES_PER_CHAPTER = 2

/** 模拟禁漫天堂协议用的常量 */
const JM_TOKEN_SECRET = '18comicAPP'
const JM_TOKEN_SECRET_2 = '18comicAPPContent'
const JM_DATA_SECRET = '185Hcomic3PAPP7R'
const JM_SERIES = [
  { id: '100101', name: '第一话', sort: '1' },
  { id: '100102', name: '', sort: '2' },
]
const JM_CONTENT = [
  {
    id: '100',
    author: '作者甲',
    name: 'JM本子100',
    image: '',
    category: {},
    category_sub: {},
    liked: false,
    is_favorite: false,
    update_at: 0,
  },
  {
    id: '500000',
    author: '作者乙',
    name: 'JM本子500000',
    image: '',
    category: {},
    category_sub: {},
    liked: false,
    is_favorite: false,
    update_at: 0,
  },
]
/** 模拟禁漫天堂的各种线路 */
const JM_LINES: Array<{ prefix: string; mode: 'ok' | 'http500' | 'parked' | 'code401' }> = [
  { prefix: '/jm-good', mode: 'ok' },
  { prefix: '/jm-500', mode: 'http500' },
  { prefix: '/jm-parked', mode: 'parked' },
  { prefix: '/jm-code401', mode: 'code401' },
]

/** 与禁漫天堂接口一致的加密方式: AES-256-ECB，密钥为md5(ts + 密钥)的hex字符串当作字节 */
function jmEncrypt(ts: string, value: unknown) {
  const key = createHash('md5').update(`${ts}${JM_DATA_SECRET}`).digest('hex')
  const cipher = createCipheriv('aes-256-ecb', Buffer.from(key, 'latin1'), null)
  return Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]).toString('base64')
}

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)

/** 签名接口当前有效的token，测试里可以清空它来模拟token失效 */
const validTokens = new Set<string>()

export function revokeTokens() {
  validTokens.clear()
}

export interface MockSite {
  baseUrl: string
  close(): Promise<void>
}

/**
 * 启动一个同时提供三种接口的模拟网站:
 * - JSON接口: `/api/search`、`/api/comic`、`/api/chapter`，图片在`/images/章节ID/文件名`(需要Referer)
 * - HTML网页: `/search`、`/comic/ID`、`/chapter/漫画ID-章节ID`
 * - 签名加密接口: 前缀`/v2`下的`/api/login`、`/api/search`、`/api/comic`、`/api/chapter`
 */
export async function startMockSite(port = 0): Promise<MockSite> {
  const comics = Array.from({ length: COMIC_COUNT }, (_, index) => {
    const id = index + 1
    return { id, title: `测试漫画${id}`, author: `作者${(index % 3) + 1}` }
  })

  const server: Server = createServer((req, res) => {
    void handle(req, res).catch((error: unknown) => {
      res.writeHead(500)
      res.end(String(error))
    })
  })

  async function handle(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://mock')
    const path = url.pathname
    const origin = `http://${req.headers.host}`
    const rawBody = await readBody(req)

    const sendJson = (status: number, value: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(value))
    }
    const sendHtml = (status: number, html: string) => {
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' })
      res.end(html)
    }
    const sendImage = (needReferer: boolean) => {
      const referer = req.headers.referer
      if (needReferer && (referer === undefined || !referer.startsWith(origin))) {
        res.writeHead(403)
        res.end('hotlink forbidden')
        return
      }
      res.writeHead(200, { 'content-type': 'image/png' })
      res.end(PNG)
    }

    // 模拟禁漫天堂协议的接口，用于测试JM模板的多线路切换
    const jmLine = JM_LINES.find((line) => path.startsWith(`${line.prefix}/`))
    if (jmLine !== undefined) {
      const api = path.slice(jmLine.prefix.length)
      if (jmLine.mode === 'http500') {
        res.writeHead(500)
        res.end()
        return
      }
      if (jmLine.mode === 'parked') {
        sendHtml(200, '<html><body>This domain is for sale</body></html>')
        return
      }
      const ts = String(req.headers.tokenparam ?? '').split(',')[0]
      const expectedToken = createHash('md5')
        .update(`${ts}${api === '/chapter_view_template' ? JM_TOKEN_SECRET_2 : JM_TOKEN_SECRET}`)
        .digest('hex')
      if (req.headers.token !== expectedToken) {
        sendJson(401, { code: 401, data: '', error_msg: 'token无效' })
        return
      }
      const ok = (value: unknown) => sendJson(200, { code: 200, data: jmEncrypt(ts, value) })
      if (jmLine.mode === 'code401') {
        // 接口层面的错误(响应是正常的JSON，但code不是200)，不属于线路问题
        sendJson(200, { code: 401, data: '', error_msg: '請先登入' })
        return
      }
      if (api === '/chapter_view_template') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end('<html><script>var scramble_id = 220980;</script></html>')
        return
      }
      const query = Object.fromEntries(url.searchParams)
      switch (api) {
        case '/search':
          // main_tag=2是按作者搜索，返回作者命中的那些本子
          if (query.main_tag === '2') {
            const author = query.search_query ?? ''
            const matched = JM_CONTENT.filter((item) => item.author.includes(author))
            ok({ search_query: author, total: matched.length, content: matched })
            return
          }
          if (/^\d+$/.test(query.search_query ?? '')) {
            ok({ search_query: query.search_query, total: 1, redirect_aid: Number(query.search_query) })
            return
          }
          ok({ search_query: query.search_query, total: 2, content: JM_CONTENT })
          return
        case '/album': {
          const id = Number(query.id)
          // ID为500000的是单章本子(没有章节列表)
          const series = id === 500000 ? [] : JM_SERIES
          ok({
            id,
            name: `JM本子${id}`,
            author: ['作者甲', '作者乙'],
            tags: ['標籤甲', '中文', '後宮'],
            description: `本子${id}的简介`,
            series,
          })
          return
        }
        case '/week':
          ok({
            categories: [
              { id: '1', time: '2026第1期' },
              { id: '2', time: '2026第2期' },
            ],
            type: [
              { id: '10', title: '类型甲' },
              { id: '20', title: '类型乙' },
            ],
          })
          return
        case '/week/filter':
          ok({ total: JM_CONTENT.length, list: JM_CONTENT })
          return
        case '/chapter':
          ok({ id: Number(query.id), series: [], images: ['00001.webp', '00002.webp', '00003.gif', '00004.jpg'] })
          return
        default:
          sendJson(404, { code: 404, data: '' })
          return
      }
    }

    // 签名加密接口
    if (path.startsWith('/v2/api/')) {
      const t = String(req.headers.t ?? '')
      const expected = createHash('md5').update(`${SIGN_API_KEY}${t}${rawBody}`).digest('hex')
      if (req.headers.sign !== expected) {
        sendJson(403, { code: 403, message: '签名错误' })
        return
      }
      const body = rawBody === '' ? {} : JSON.parse(rawBody)
      const ok = (value: unknown) => sendJson(200, { code: 0, data: encrypt(value) })
      const page = Number(body.page ?? 1)
      switch (path.slice('/v2/api/'.length)) {
        case 'login': {
          if (body.username !== LOGIN_USERNAME || body.password !== LOGIN_PASSWORD) {
            sendJson(200, { code: 1, message: '账号或密码错误' })
            return
          }
          const token = `token-${Date.now()}-${Math.random()}`
          validTokens.add(token)
          ok({ token, expiresIn: 3600 })
          return
        }
        default: {
          const authorization = String(req.headers.authorization ?? '')
          if (!validTokens.has(authorization.replace(/^Bearer /, ''))) {
            sendJson(200, { code: 401, message: 'token无效' })
            return
          }
          if (path.endsWith('/search')) {
            const matched = matchComics(comics, String(body.keyword ?? ''))
            const pages = Math.max(1, Math.ceil(matched.length / SEARCH_PAGE_SIZE))
            ok({
              list: slicePage(matched, page).map((comic) => ({ ...comic, cover: `${origin}/covers/${comic.id}.jpg` })),
              hasMore: page < pages,
            })
            return
          }
          if (path.endsWith('/comic')) {
            const comicId = Number(body.id)
            ok({
              ...comics[comicId - 1],
              cover: `${origin}/covers/${comicId}.jpg`,
              intro: `这是漫画${comicId}的简介`,
              chapters: chapterIds(comicId).map((chapterId, index) => ({ id: chapterId, title: `第${index + 1}话` })),
            })
            return
          }
          if (path.endsWith('/chapter')) {
            ok({ images: imageNames(String(body.id)).map((name) => `${origin}/v2/images/${body.id}/${name}`) })
            return
          }
          sendJson(404, { code: 404, message: 'not found' })
          return
        }
      }
    }

    // JSON接口
    if (path === '/api/search') {
      const page = Number(url.searchParams.get('page') ?? '1')
      const matched = matchComics(comics, url.searchParams.get('keyword') ?? '')
      const pages = Math.max(1, Math.ceil(matched.length / SEARCH_PAGE_SIZE))
      sendJson(200, {
        results: slicePage(matched, page).map((comic) => ({
          ...comic,
          cover: `${origin}/covers/${comic.id}.jpg`,
        })),
        page,
        pages,
      })
      return
    }
    if (path === '/api/comic') {
      const comicId = Number(url.searchParams.get('id'))
      sendJson(200, {
        ...comics[comicId - 1],
        cover: `${origin}/covers/${comicId}.jpg`,
        intro: `这是漫画${comicId}的简介`,
        chapters: chapterIds(comicId).map((chapterId, index) => ({ id: chapterId, title: `第${index + 1}话` })),
      })
      return
    }
    if (path === '/api/chapter') {
      const chapterId = url.searchParams.get('id') ?? ''
      sendJson(200, { id: chapterId, images: imageNames(chapterId) })
      return
    }

    // 延迟40毫秒才响应，用于测试并发控制
    if (path.startsWith('/slow')) {
      setTimeout(() => sendJson(200, { slow: true }), 40)
      return
    }

    // 图片与封面
    // 签名接口给出的图片地址不检查Referer
    if (path.startsWith('/v2/images/')) {
      sendImage(false)
      return
    }
    if (path.startsWith('/images/')) {
      sendImage(true)
      return
    }
    if (path.startsWith('/covers/')) {
      // 网页版(/html路径下看到的封面)需要Referer，JSON接口的封面不需要
      sendImage(path.includes('-html'))
      return
    }

    // HTML网页
    if (path === '/search') {
      const page = Number(url.searchParams.get('page') ?? '1')
      const matched = matchComics(comics, url.searchParams.get('q') ?? '')
      const pages = Math.max(1, Math.ceil(matched.length / SEARCH_PAGE_SIZE))
      const items = slicePage(matched, page)
        .map(
          (comic) =>
            `<li><a href="/comic/${comic.id}"><img src="/covers/${comic.id}-html.jpg"><em class="title">${comic.title}</em></a></li>`,
        )
        .join('')
      const next = page < pages ? `<a class="next" href="/search?page=${page + 1}">下一页</a>` : ''
      sendHtml(200, `<html><body><ul class="comic-list">${items}</ul>${next}</body></html>`)
      return
    }
    const comicMatch = /^\/comic\/(\d+)$/.exec(path)
    if (comicMatch !== null) {
      const comicId = Number(comicMatch[1])
      const comic = comics[comicId - 1]
      const chapters = chapterIds(comicId)
        .map((chapterId, index) => `<li><a href="/chapter/${chapterId}">第${index + 1}话</a></li>`)
        .join('')
      sendHtml(
        200,
        `<html><body>
          <div class="cover"><img src="/covers/${comicId}-html.jpg"></div>
          <h1 class="title">${comic.title}</h1>
          <span class="author">${comic.author}</span>
          <p class="intro">这是漫画${comicId}的简介</p>
          <ul class="chapters">${chapters}</ul>
        </body></html>`,
      )
      return
    }
    const chapterMatch = /^\/chapter\/(\d+-\d+)$/.exec(path)
    if (chapterMatch !== null) {
      const chapterId = chapterMatch[1]
      const list = imageNames(chapterId).map((name) => `/images/${chapterId}/${name}`)
      sendHtml(
        200,
        `<html><body><div class="viewer"></div>
          <script>var image_list = ${JSON.stringify(list, null, 2)};</script>
        </body></html>`,
      )
      return
    }

    res.writeHead(404)
    res.end('not found')
  }

  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  }
}

function matchComics(comics: Array<{ id: number; title: string; author: string }>, keyword: string) {
  return keyword === '' ? comics : comics.filter((comic) => comic.title.includes(keyword))
}

function slicePage<T>(items: T[], page: number) {
  const start = (Math.max(1, page) - 1) * SEARCH_PAGE_SIZE
  return items.slice(start, start + SEARCH_PAGE_SIZE)
}

/** 漫画的章节ID: `漫画ID-序号` */
function chapterIds(comicId: number) {
  return Array.from({ length: CHAPTERS_PER_COMIC }, (_, index) => `${comicId}-${index + 1}`)
}

function imageNames(_chapterId: string) {
  return Array.from({ length: IMAGES_PER_CHAPTER }, (_, index) => `${String(index + 1).padStart(5, '0')}.png`)
}

function encrypt(value: unknown) {
  const cipher = createCipheriv('aes-128-ecb', Buffer.from(SIGN_AES_KEY), null)
  return Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]).toString('base64')
}

function readBody(req: import('node:http').IncomingMessage) {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

// endregion
