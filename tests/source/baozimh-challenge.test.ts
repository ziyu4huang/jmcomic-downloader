/**
 * baozimh模板反爬挑战(gatekeeper)的测试
 *
 * mock站点按真实站点的规则实现(2026-12-08对着www.baozimh.com抓包确认):
 *   ① 未持通行cookie的GET → 403，种会话cookie(`__Host-gk_browser_*`)并给出PoW挑战
 *   ② 同一会话每次403都会换发新的挑战，旧挑战随即失效
 *   ③ verify必须带着发挑战时的会话cookie(否则`binding_mismatch`)、解会话当前的挑战(否则challenge_busy)
 *   ④ 通过后种通行cookie(`__Host-gk_clearance_*`)，之后带着它的GET全站放行
 *
 * cookie全部由app的cookie jar收发，模板自己不动cookie。所以测试里的http代发必须是
 * 与reqwest行为一致的jar(见createJarBridge)，否则测不出app里的真实问题。
 */
import { createHash, randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createJarBridge, createHarness, loadTemplate } from '../extractor/harness.ts'
import type { HttpBridge } from '../../src/source/hostCore.ts'
import type { HostHttpRequest } from '../../src/source/protocol.ts'

// mock站点用自签证书: 关掉本测试进程对TLS证书的校验(只影响测试里的fetch，不影响真实app)
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'

const HOST = '127.0.0.1'
/** 难度压到8比特让测试跑得快(真实站点是16)， PoW算法不变 */
const DIFFICULTY = 8
const BROWSER_COOKIE = '__Host-gk_browser_test'
const CLEARANCE_COOKIE = '__Host-gk_clearance_test'

/** 用openssl生成一次性自签证书(证书/私钥写临时目录，测试结束删掉) */
function generateSelfSignedCert(dir: string): { cert: string; key: string } {
  const certPath = join(dir, 'cert.pem')
  const keyPath = join(dir, 'key.pem')
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyPath, '-out', certPath,
    '-days', '1', '-subj', '/CN=localhost',
  ])
  return { cert: readFileSync(certPath, 'utf8'), key: readFileSync(keyPath, 'utf8') }
}

/** 十六进制哈希值的前导零比特数(与模板里的实现一致) */
function leadingZeroBits(digestHex: string): number {
  let bits = 0
  for (const digit of digestHex) {
    if (digit === '0') {
      bits += 4
      continue
    }
    bits += Math.clz32(Number.parseInt(digit, 16)) - 28
    break
  }
  return bits
}

function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {}
  for (const part of (header ?? '').split(';')) {
    const index = part.indexOf('=')
    if (index > 0) {
      cookies[part.slice(0, index).trim()] = part.slice(index + 1).trim()
    }
  }
  return cookies
}

/** 模拟站点上的漫画卡片 */
const CARD = (id: string, title: string) =>
  `<div class="comics-card"><div class="comics-card__title"><a>${title}</a></div><div class="comics-card__poster" href="${id}"><amp-img data-src="/cover/${id}.jpg"></amp-img></div></div>`

interface Session {
  /** 会话当前的挑战(同一会话每次403都会换一个新的，旧的随即失效) */
  currentChallenge: { id: string; path: string } | null
}

describe('baozimh模板的反爬挑战', () => {
  let server: Server
  let port = 0
  let tempDir = ''
  let origin = ''
  /** 会话cookie的值 → 会话 */
  const sessions = new Map<string, Session>()
  /** 已签发的通行cookie */
  const clearances = new Set<string>()
  /** 测试开关: 下一次verify通过PoW后仍回绝一次(模拟挑战被别的请求替换/过期) */
  let rejectNextVerify = false
  const stats = {
    challengesIssued: 0,
    verifyCalls: 0,
    solved: 0,
    /** verify没带会话cookie(或带了别的会话的cookie)的次数，真实站点回binding_mismatch */
    mismatch: 0,
    /** verify解的不是会话当前挑战的次数(并发403互相替换挑战的现场) */
    stale: 0,
    /** 持通行cookie被放行的请求数 */
    passedGets: 0,
  }
  const snapshot = () => ({ ...stats })

  const sendJson = (status: number, body: unknown, setCookie?: string) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (setCookie !== undefined) {
      headers['set-cookie'] = setCookie
    }
    return { status, headers, body: JSON.stringify(body) }
  }
  const challengeHtml = (id: string) => `<html><body><script>
    challengeId:"${id}"
    ticket:"ticket-${id}"
    verifyUrl:"/__gk_test/verify"
    difficultyBits:${DIFFICULTY}
  </script></body></html>`
  const sessionCookie = (value: string) => `${BROWSER_COOKIE}=${value}; Path=/; Max-Age=3600; HttpOnly; Secure; SameSite=Lax`

  /** 未持通行cookie的请求: 换发新挑战(复用请求带来的会话，没有会话时新建) */
  const issueChallenge = (cookies: Record<string, string>, path: string, accept: string) => {
    let browser = cookies[BROWSER_COOKIE]
    let session = browser === undefined ? undefined : sessions.get(browser)
    if (session === undefined) {
      browser = randomBytes(16).toString('hex')
      session = { currentChallenge: null }
      sessions.set(browser, session)
    }
    const id = randomBytes(16).toString('hex')
    session.currentChallenge = { id, path }
    stats.challengesIssued += 1
    const setCookie = sessionCookie(browser)
    // 真实站点: 请求头声明接受HTML时回挑战页，否则回JSON指针(挑战页在另一个网址)。
    // 这里的/json-pointer路径无视accept一律回JSON指针，用来覆盖模板的指针分支
    const asPointer = !accept.includes('text/html') || path.startsWith('/json-pointer/')
    if (asPointer) {
      return sendJson(403, { error: 'challenge_required', challenge_url: `${origin}/__gk_test/challenge/${id}` }, setCookie)
    }
    return {
      status: 403,
      headers: { 'content-type': 'text/html; charset=utf-8', 'set-cookie': setCookie, 'x-gatekeeper-challenge': 'required' },
      body: challengeHtml(id),
    }
  }

  /** 持通行cookie的请求: 按路径回内容 */
  const content = (path: string) => {
    stats.passedGets += 1
    if (path === '/list/new') {
      return { status: 200, headers: { 'content-type': 'text/html' }, body: `<html><body>${CARD('/comic/a', '列表漫画甲')}${CARD('/comic/b', '列表漫画乙')}</body></html>` }
    }
    if (path === '/') {
      return { status: 200, headers: { 'content-type': 'text/html' }, body: `<html><body><div class="index-recommend-items"><div class="catalog-title">熱門漫畫</div>${CARD('/comic/hot', '热门漫画')}</div></body></html>` }
    }
    if (path.startsWith('/classify')) {
      return { status: 200, headers: { 'content-type': 'text/html' }, body: `<html><body>${CARD('/comic/c', '分类漫画')}</body></html>` }
    }
    if (path.startsWith('/search')) {
      return { status: 200, headers: { 'content-type': 'text/html' }, body: `<html><body>${CARD('/comic/s', '搜索漫画')}</body></html>` }
    }
    if (path.startsWith('/json-pointer/')) {
      return { status: 200, headers: { 'content-type': 'text/html' }, body: '<html><body><h1 class="comics-detail__title">指针漫画</h1></body></html>' }
    }
    return { status: 404, headers: {}, body: 'not found' }
  }

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'baozimh-test-'))
    const { cert, key } = generateSelfSignedCert(tempDir)
    server = createServer({ cert, key }, (req, res) => {
      const cookies = parseCookies(req.headers.cookie)
      const reply = (out: { status: number; headers: Record<string, string>; body: string }) => {
        res.writeHead(out.status, out.headers)
        res.end(out.body)
      }
      const path = (req.url ?? '/').split('?')[0] ?? '/'

      // 测试开关
      if (req.method === 'POST' && path === '/__gk_test/control') {
        let body = ''
        req.on('data', (chunk: Buffer) => {
          body += chunk.toString()
        })
        req.on('end', () => {
          const command = JSON.parse(body) as { clearClearances?: boolean; rejectNextVerify?: boolean }
          if (command.clearClearances === true) {
            clearances.clear()
          }
          rejectNextVerify = command.rejectNextVerify === true
          reply(sendJson(200, { ok: true }))
        })
        return
      }

      // 验证挑战: 会话cookie必须与发挑战时的一致，且解的是会话当前的挑战
      if (req.method === 'POST' && path === '/__gk_test/verify') {
        stats.verifyCalls += 1
        let body = ''
        req.on('data', (chunk: Buffer) => {
          body += chunk.toString()
        })
        req.on('end', () => {
          const parsed = JSON.parse(body) as { challenge_id: string; ticket: string; nonce: string }
          const browser = cookies[BROWSER_COOKIE]
          const session = browser === undefined ? undefined : sessions.get(browser)
          if (session === undefined) {
            stats.mismatch += 1
            reply(sendJson(200, { error: 'binding_mismatch' }))
            return
          }
          const current = session.currentChallenge
          if (current === null || current.id !== parsed.challenge_id || parsed.ticket !== `ticket-${current.id}`) {
            stats.stale += 1
            reply(sendJson(409, { error: 'challenge_busy' }))
            return
          }
          const digest = createHash('sha256').update(`gatekeeper-pow-v1:${current.id}:${parsed.nonce}`).digest('hex')
          if (leadingZeroBits(digest) < DIFFICULTY) {
            reply(sendJson(200, { error: 'invalid_pow' }))
            return
          }
          session.currentChallenge = null
          if (rejectNextVerify) {
            rejectNextVerify = false
            reply(sendJson(409, { error: 'challenge_expired' }))
            return
          }
          const clearance = randomBytes(16).toString('hex')
          clearances.add(clearance)
          stats.solved += 1
          reply(sendJson(200, { status: 'passed', mode: 'navigate', return: current.path }, `${CLEARANCE_COOKIE}=${clearance}; Path=/; Max-Age=3599; HttpOnly; Secure; SameSite=Lax`))
        })
        return
      }

      // 持有效通行cookie: 放行
      const clearance = cookies[CLEARANCE_COOKIE]
      if (clearance !== undefined && clearances.has(clearance)) {
        reply(content(path))
        return
      }

      // 不是反爬挑战的403(例如Cloudflare的拦截): 没有挑战也没有放行路径
      if (path.startsWith('/cf-blocked/')) {
        reply({ status: 403, headers: { 'content-type': 'text/html' }, body: '<html><body>Just a moment...</body></html>' })
        return
      }

      // JSON指针形式指向的挑战页
      if (path.startsWith('/__gk_test/challenge/')) {
        const id = path.slice('/__gk_test/challenge/'.length)
        const browser = cookies[BROWSER_COOKIE]
        const session = browser === undefined ? undefined : sessions.get(browser)
        if (session?.currentChallenge?.id === id) {
          reply({ status: 200, headers: { 'content-type': 'text/html' }, body: challengeHtml(id) })
        } else {
          reply({ status: 404, headers: {}, body: 'challenge not found' })
        }
        return
      }

      reply(issueChallenge(cookies, path, String(req.headers.accept ?? '')))
    })
    await new Promise<void>((resolve) => {
      server.listen(0, HOST, () => resolve())
    })
    port = (server.address() as { port: number }).port
    origin = `https://${HOST}:${port}`
  })

  after(() => {
    server.close()
    rmSync(tempDir, { recursive: true, force: true })
  })

  /** 每个用例一套全新的jar(相当于一次全新的会话)，并记录模板自己发出的请求(没经过jar补cookie的原始请求) */
  function freshHarness() {
    const rawRequests: HostHttpRequest[] = []
    const jar = createJarBridge()
    const recordingJar: HttpBridge = async (sourceId, request) => {
      rawRequests.push(request)
      return jar(sourceId, request)
    }
    const harness = createHarness(
      loadTemplate('baozimh'),
      { webDomain: `${HOST}:${port}`, appDomain: `${HOST}:${port}` },
      undefined,
      recordingJar,
    )
    return { ...harness, rawRequests }
  }

  it('单请求: 403 → 解PoW → verify → 放行，cookie全部由jar收发', async () => {
    const { host, input, rawRequests } = freshHarness()
    const before = snapshot()
    const outcome = await host.latest(input(), 1)
    assert.ok(outcome.ok, `latest应通过挑战，实际: ${outcome.ok ? '' : outcome.error}`)
    assert.deepEqual(outcome.data.comics.map((comic) => comic.title), ['列表漫画甲', '列表漫画乙'])
    // 模板一旦手动带cookie头，jar里的通行cookie就送不出去(verify通过但后续一直403)
    assert.equal(stats.solved - before.solved, 1, '只应解开一次挑战')
    assert.equal(stats.passedGets - before.passedGets, 1)
    assert.equal(stats.mismatch - before.mismatch, 0, '不应出现binding_mismatch')
    assert.equal(stats.stale - before.stale, 0, '不应解到被替换的挑战')
    assert.ok(
      rawRequests.every((request) => request.headers?.cookie === undefined),
      '模板不应手动写cookie请求头(会让jar的通行cookie失效)',
    )
  })

  it('并发四个请求同时到达: 串行解挑战，只解一次，零binding_mismatch', async () => {
    const { host, input } = freshHarness()
    const before = snapshot()
    // 四个请求同时发出。没有串行时各自的403会在jar上交错: 会话cookie被后到的覆盖、
    // 挑战被替换，verify要么binding_mismatch要么解到失效的挑战
    const results = await Promise.all([
      host.latest(input(), 1),
      host.latest(input(), 2),
      host.list(input(), 'hot', 1, {}),
      host.search(input(), '斗罗', 1),
    ])
    for (const outcome of results) {
      assert.ok(outcome.ok, `并发请求应全部通过，实际: ${outcome.ok ? '' : outcome.error}`)
    }
    assert.equal(results[2]?.ok && results[2].data.comics[0]?.title, '热门漫画')
    assert.equal(stats.solved - before.solved, 1, `只应解开一次挑战，实际解开${stats.solved - before.solved}次`)
    assert.equal(stats.mismatch - before.mismatch, 0, `不应出现binding_mismatch(实际${stats.mismatch - before.mismatch}次)`)
    assert.equal(stats.stale - before.stale, 0, `不应解到被替换的挑战(实际${stats.stale - before.stale}次)`)
    assert.equal(stats.passedGets - before.passedGets, 4)
  })

  it('通行cookie失效(过期)后自动重新解挑战', async () => {
    const { host, input } = freshHarness()
    const first = await host.latest(input(), 1)
    assert.ok(first.ok)
    // 真实站点的通行cookie约1小时过期，这里直接清空模拟过期
    const control = await fetch(`${origin}/__gk_test/control`, { method: 'POST', body: JSON.stringify({ clearClearances: true }) })
    assert.equal(control.status, 200)
    const before = snapshot()
    const second = await host.latest(input(), 1)
    assert.ok(second.ok, `通行cookie失效后应重新通过挑战，实际: ${second.ok ? '' : second.error}`)
    assert.equal(stats.solved - before.solved, 1)
  })

  it('verify因挑战被替换/过期被拒时，重新取挑战再解，不直接报错', async () => {
    const { host, input } = freshHarness()
    await fetch(`${origin}/__gk_test/control`, { method: 'POST', body: JSON.stringify({ rejectNextVerify: true }) })
    const before = snapshot()
    const outcome = await host.latest(input(), 1)
    assert.ok(outcome.ok, `verify被拒一次后应重新解开挑战，实际: ${outcome.ok ? '' : outcome.error}`)
    assert.equal(stats.verifyCalls - before.verifyCalls, 2, '应verify两次(被拒一次+成功一次)')
    assert.equal(stats.passedGets - before.passedGets, 1)
  })

  it('403是JSON指针形式(挑战页在另一个网址)时也能解开', async () => {
    const { host, input } = freshHarness()
    const before = snapshot()
    const outcome = await host.comic(input(), '/json-pointer/some-comic')
    assert.ok(outcome.ok, `JSON指针形式的挑战应能解开，实际: ${outcome.ok ? '' : outcome.error}`)
    assert.equal(outcome.data.title, '指针漫画')
    assert.equal(stats.solved - before.solved, 1)
  })

  it('不是反爬挑战的403(例如Cloudflare拦截)不去解挑战，直接报状态码', async () => {
    const { host, input } = freshHarness()
    const before = snapshot()
    const outcome = await host.comic(input(), '/cf-blocked/some-comic')
    assert.equal(outcome.ok, false)
    assert.match(outcome.error, /状态码\(403\)/)
    assert.equal(stats.verifyCalls - before.verifyCalls, 0, '不应去verify一个不存在的挑战')
  })
})
