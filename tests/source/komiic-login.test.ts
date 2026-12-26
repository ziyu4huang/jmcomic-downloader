/**
 * Komiic登录会话缓存的测试
 *
 * 每解析一章都要带登录cookie，但登录接口只能打一次: 整本下载=几百次登录，站点会当异常登录处理。
 * 会话存在extractor的`ctx.state`里(宿主每次调用结束时返回state，下一次调用再传进去)，
 * 所以测试要把上一次返回的state喂给下一次调用，与app里的做法一致。
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createHarness, loadTemplate } from '../extractor/harness.ts'
import type { HttpBridge, HttpBridgeResult } from '../../src/source/hostCore.ts'
import type { JsonValue, SourceHttpRequest } from '../../src/source/bindings.ts'

const SOURCE_ID = 'komiic-test'
const SETTINGS = { domain: 'komiic.test', email: 'me@example.com', password: 'pw' }

/** 只认登录接口和GraphQL接口的http代发，其余路径一律报错 */
function scriptedBridge(onLogin: () => HttpBridgeResult): { bridge: HttpBridge; loginCalls: () => number } {
  let loginCalls = 0
  const json = (request: SourceHttpRequest, data: JsonValue, headers: Record<string, string> = {}): HttpBridgeResult => ({
    ok: true,
    response: {
      status: 200,
      headers,
      url: request.url,
      responseType: 'json',
      data,
      isJson: true,
    },
  })
  const bridge: HttpBridge = async (_sourceId, request) => {
    const pathname = new URL(request.url).pathname
    if (pathname === '/api/login') {
      loginCalls += 1
      return onLogin()
    }
    if (pathname === '/api/query') {
      return json(request, { data: { imagesByChapterId: [{ kid: 'k1' }, { kid: 'k2' }] } })
    }
    return { ok: false, error: `测试没有准备这个路径: ${pathname}` }
  }
  return { bridge, loginCalls: () => loginCalls }
}

const loginOk: HttpBridgeResult = {
  ok: true,
  response: {
    status: 200,
    headers: { 'set-cookie': 'komiic-token=tok1; Path=/; HttpOnly' },
    url: 'https://komiic.test/api/login',
    responseType: 'json',
    data: { token: 'tok1' },
    isJson: true,
  },
}

/** 依次解析几章，每次都把上一章返回的state传下去，返回每章结果的headers */
async function resolveChapters(bridge: HttpBridge, count: number) {
  const script = loadTemplate('komiic')
  const { host, workers } = createHarness(script, SETTINGS, undefined, bridge)
  let state: Record<string, JsonValue> | undefined
  const results: Array<{ ok: boolean; error?: string; headers?: Record<string, string> }> = []
  try {
    for (let i = 0; i < count; i += 1) {
      const outcome = await host.pages({ sourceId: SOURCE_ID, script, settings: SETTINGS, state }, 'comic-1', `chapter-${i + 1}`)
      if (!outcome.ok) {
        results.push({ ok: false, error: outcome.error })
        continue
      }
      state = outcome.state
      results.push({ ok: true, headers: outcome.data.headers })
    }
  } finally {
    for (const worker of workers) {
      worker.terminate()
    }
  }
  return results
}

describe('Komiic登录会话', () => {
  it('配置了账号时只登录一次，会话cookie随之后每一章的图片请求头带出', async () => {
    const { bridge, loginCalls } = scriptedBridge(() => loginOk)
    const results = await resolveChapters(bridge, 3)
    assert.deepEqual(results.map((result) => result.ok), [true, true, true])
    assert.equal(loginCalls(), 1)
    for (const result of results) {
      const headers = (result as { headers: Record<string, string> }).headers
      assert.equal(headers.cookie, 'komiic-token=tok1')
    }
  })

  it('登录失败时退回匿名配额不阻断解析，冷却期内不再反复登录', async () => {
    const { bridge, loginCalls } = scriptedBridge(() => ({
      ok: true,
      response: {
        status: 500,
        headers: {},
        url: 'https://komiic.test/api/login',
        responseType: 'json',
        data: 'boom',
        isJson: false,
      },
    }))
    const results = await resolveChapters(bridge, 3)
    assert.deepEqual(results.map((result) => result.ok), [true, true, true])
    assert.equal(loginCalls(), 1)
    for (const result of results) {
      const headers = (result as { headers: Record<string, string> }).headers
      assert.equal(headers.cookie, undefined)
    }
  })

  it('没配置账号时不登录', async () => {
    const { bridge, loginCalls } = scriptedBridge(() => loginOk)
    const script = loadTemplate('komiic')
    const settings = { domain: 'komiic.test' }
    const { host, workers } = createHarness(script, settings, undefined, bridge)
    try {
      const outcome = await host.pages({ sourceId: SOURCE_ID, script, settings }, 'comic-1', 'chapter-1')
      assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.error)
      assert.equal(loginCalls(), 0)
    } finally {
      for (const worker of workers) {
        worker.terminate()
      }
    }
  })

  it('换了账号后不用旧账号的会话，重新登录', async () => {
    let currentLogin = loginOk
    const { bridge, loginCalls } = scriptedBridge(() => currentLogin)
    const script = loadTemplate('komiic')
    const { host, workers } = createHarness(script, SETTINGS, undefined, bridge)
    try {
      const first = await host.pages({ sourceId: SOURCE_ID, script, settings: SETTINGS }, 'comic-1', 'chapter-1')
      assert.equal(first.ok, true, first.ok ? '' : first.error)
      assert.equal(loginCalls(), 1)

      currentLogin = {
        ...loginOk,
        response: {
          ...loginOk.response,
          headers: { 'set-cookie': 'komiic-token=tok2; Path=/; HttpOnly' },
        },
      }
      const otherAccount = { ...SETTINGS, email: 'other@example.com' }
      const second = await host.pages(
        { sourceId: SOURCE_ID, script, settings: otherAccount, state: first.ok ? first.state : undefined },
        'comic-1',
        'chapter-2',
      )
      assert.equal(second.ok, true, second.ok ? '' : second.error)
      assert.equal(loginCalls(), 2)
      assert.equal(second.ok ? second.data.headers.cookie : '', 'komiic-token=tok2')
    } finally {
      for (const worker of workers) {
        worker.terminate()
      }
    }
  })
})
