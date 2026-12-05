/**
 * app中使用的extractor宿主: 用内联的web worker运行extractor，http请求交给Rust代发
 */
import ExtractorWorker from './worker/extractorWorker.ts?worker&inline'
import { commands } from '../bindings.ts'
import { ExtractorHost, HOST_SOURCE_ID } from './hostCore.ts'
import type { HostWorker, HttpBridge } from './hostCore.ts'

export { HOST_SOURCE_ID }
export type { InvokeFailure, InvokeInput, InvokeOutcome, InvokeSuccess } from './hostCore.ts'

const createWorker = (): HostWorker => new ExtractorWorker()

const httpBridge: HttpBridge = async (sourceId, request) => {
  const result = await commands.sourceHttpRequest(sourceId, request)
  if (result.status === 'ok') {
    return { ok: true, response: result.data }
  }
  return { ok: false, error: `${result.error.err_title}: ${result.error.message}` }
}

export const extractorHost = new ExtractorHost(createWorker, httpBridge)

// region 自检脚本
// 确认worker能创建、脚本能在worker中执行、http请求能经Rust代发、state能传回
const SELF_TEST_SCRIPT = `defineExtractor({
  name: 'worker自检',
  async search(args, ctx) {
    if (ctx.crypto.md5('abc') !== '900150983cd24fb0d6963f7d28e17f72') {
      throw new Error('crypto.md5的计算结果不正确')
    }
    const bold = ctx.html.parse('<div class="a"><b>x</b></div>').select('.a > b')
    if (bold === null || bold.text() !== 'x') {
      throw new Error('html解析结果不正确')
    }
    // 这个网址由后端直接应答，不会发起网络请求
    const resp = await ctx.http.post('http://extractor.selftest/', {
      json: { keyword: '测试' },
      responseType: 'json',
    })
    if (resp.status !== 200 || resp.json().ok !== true) {
      throw new Error(\`http请求没有经Rust正常代发(status=\${resp.status})\`)
    }
    ctx.state.selfTestAt = Date.now()
    return { comics: [] }
  },
})`
// endregion

/** 启动时的自检，结果写入日志 */
export async function runSelfTest(): Promise<void> {
  const outcome = await extractorHost.search(
    { sourceId: HOST_SOURCE_ID, script: SELF_TEST_SCRIPT, settings: {} },
    '',
    1,
  )
  if (outcome.ok && typeof outcome.state.selfTestAt === 'number') {
    await commands.sourceLog(HOST_SOURCE_ID, 'info', `extractor worker自检通过(${outcome.elapsedMs}毫秒)`)
    return
  }
  const reason = outcome.ok ? 'extractor修改的state没有传回宿主' : outcome.error
  await commands.sourceLog(HOST_SOURCE_ID, 'error', `extractor worker自检失败，自定义漫画源将无法使用: ${reason}`)
}
