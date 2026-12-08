/**
 * baozimh模板反爬挑战(PoW)的测试，重点验证并发下的cookie绑定：
 *
 * 站点的挑战ticket与403响应种下的会话cookie绑定，verify不带(或带错)cookie会被
 * `binding_mismatch`拒绝。app里同一源的cookie jar只有一份，多个请求同时撞上403时
 * 必须串行解挑战(模板里的互斥锁)，否则互相覆盖jar里的挑战cookie、verify必然失败。
 *
 * mock站点用自签证书起https(fetch在NODE_TLS_REJECT_UNAUTHORIZED=0下接受)，
 * 完整模拟gatekeeper的状态机: 发挑战种cookie → verify校验cookie+PoW → 通过后放行
 */
import { createHash, randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import https from 'node:https'
import { loadTemplate, createHarness } from '../extractor/harness.ts'

// mock站点用自签证书: 关掉本测试进程对TLS证书的校验(只影响测试里的fetch，不影响真实app)
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'

const HOST = '127.0.0.1'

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

describe('baozimh模板的反爬挑战', () => {
  let server: https.Server
  let port = 0
  let tempDir = ''
  /** 发出的挑战: challengeId → 种下的cookie值 */
  const issuedChallenges = new Map<string, string>()
  /** 已通过验证的挑战cookie(通行凭证) */
  const passedCookies = new Set<string>()
  /** 服务器拒绝过多少次verify(正常应为0，>0说明cookie被并发覆盖了) */
  let mismatchCount = 0
  /** verify被调用的总次数 */
  let verifyCount = 0
  /** 解开的挑战数(应≤并发请求数，锁的作用是让它远小于请求数) */
  let solvedCount = 0

  const DIFFICULTY = 12

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'baozimh-test-'))
    const { cert, key } = generateSelfSignedCert(tempDir)
    server = https.createServer({ cert, key }, (req, res) => {
      const cookies = parseCookies(req.headers.cookie)
      const gkCookie = cookies['__Host-gk_test']

      // verify端点: 校验challenge存在、cookie绑定、PoW
      if (req.method === 'POST' && req.url === '/__gk_test/verify') {
        verifyCount += 1
        let body = ''
        req.on('data', (chunk: Buffer) => {
          body += chunk.toString()
        })
        req.on('end', () => {
          const parsed = JSON.parse(body) as { challenge_id: string; ticket: string; nonce: string }
          const issuedCookie = issuedChallenges.get(parsed.challenge_id)
          // cookie缺失或与发挑战时不一致=绑定校验失败(app里并发互踩的现场)
          if (gkCookie === undefined || issuedCookie === undefined || gkCookie !== issuedCookie) {
            mismatchCount += 1
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: 'binding_mismatch' }))
            return
          }
          const prefix = `gatekeeper-pow-v1:${parsed.challenge_id}:`
          if (leadingZeroBits(createHash('sha256').update(`${prefix}${parsed.nonce}`).digest('hex')) < DIFFICULTY) {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: 'invalid_pow' }))
            return
          }
          passedCookies.add(gkCookie)
          solvedCount += 1
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ mode: 'navigate', return: '/list/new', status: 'passed' }))
        })
        return
      }

      // 带着已通过的通行cookie来读页面: 放行
      if (gkCookie !== undefined && passedCookies.has(gkCookie)) {
        res.writeHead(200, { 'content-type': 'text/html' })
        res.end('<div class="comics-card"><div class="comics-card__title"><a>漫画甲</a></div><div class="comics-card__poster" href="/comic/a"><amp-img src="/a.jpg"></amp-img></div></div>')
        return
      }

      // 其余一律403+挑战页: 发新挑战并种新的会话cookie
      const challengeId = randomBytes(16).toString('hex')
      const cookieValue = randomBytes(16).toString('hex')
      issuedChallenges.set(challengeId, cookieValue)
      res.writeHead(403, {
        'content-type': 'text/html',
        'set-cookie': `__Host-gk_test=${cookieValue}; Path=/; HttpOnly; Secure; SameSite=Lax`,
      })
      res.end(`<html><body><script>
        challengeId:"${challengeId}"
        ticket:"ticket-${challengeId}"
        verifyUrl:"/__gk_test/verify"
        difficultyBits:${DIFFICULTY}
      </script></body></html>`)
    })
    await new Promise<void>((resolve) => {
      server.listen(0, HOST, () => resolve())
    })
    port = (server.address() as { port: number }).port
  })

  after(() => {
    server.close()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('单请求能穿过挑战拿到列表，服务器零拒绝', async () => {
    const harness = createHarness(loadTemplate('baozimh'), {
      webDomain: `${HOST}:${port}`,
      appDomain: `${HOST}:${port}`,
    })
    const outcome = await harness.host.latest(harness.input(), 1)
    assert.ok(outcome.ok, `latest应通过挑战，实际: ${outcome.ok ? '' : outcome.error}`)
    assert.equal(outcome.data.comics.length, 1)
    assert.equal(mismatchCount, 0)
    assert.equal(verifyCount, 1)
    assert.equal(solvedCount, 1)
  })

  it('并发三个请求同时撞上403，串行解挑战零拒绝且全部成功', async () => {
    const harness = createHarness(loadTemplate('baozimh'), {
      webDomain: `${HOST}:${port}`,
      appDomain: `${HOST}:${port}`,
    })
    // 三个请求同时发，各自的403几乎同时到达、各自种了新cookie。
    // 没有互斥锁+手动带cookie时，除一个外全都会binding_mismatch
    const results = await Promise.all([
      harness.host.latest(harness.input(), 1),
      harness.host.latest(harness.input(), 1),
      harness.host.latest(harness.input(), 1),
    ])
    for (const outcome of results) {
      assert.ok(outcome.ok, `并发latest应全部通过，实际: ${outcome.ok ? '' : outcome.error}`)
      assert.equal(outcome.data.comics.length, 1)
    }
    assert.equal(mismatchCount, 0, `不应出现binding_mismatch(实际${mismatchCount}次)`)
    assert.ok(solvedCount >= 1 && solvedCount <= 3, `解挑战次数应在1~3之间，实际${solvedCount}`)
    assert.ok(verifyCount >= solvedCount)
  })
})

function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {}
  if (header === undefined) {
    return cookies
  }
  for (const part of header.split(';')) {
    const index = part.indexOf('=')
    if (index > 0) {
      cookies[part.slice(0, index).trim()] = part.slice(index + 1).trim()
    }
  }
  return cookies
}
