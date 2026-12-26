/**
 * extractor宿主的核心逻辑
 *
 * 负责worker的生命周期、与worker之间的消息往来、http并发控制、调用超时，
 * 以及校验extractor的返回值。
 * 这里不直接依赖Tauri和web worker，创建worker和代发http请求的方式由调用方提供，
 * 所以在测试里可以不启动app直接运行
 */
import type { JsonValue, SourceHttpRequest, SourceHttpResponse } from '../bindings.ts'
import type {
  HostHttpResponse,
  HttpMessage,
  InvokeMessage,
  InvokeResponseMessage,
  HttpResponseMessage,
  WorkerFnName,
  WorkerToHostMessage,
} from './protocol.ts'
import type {
  ExtractorMeta,
  SourceChapter,
  SourceComicDetail,
  SourceListDef,
  SourcePagesResult,
  SourceSearchResult,
} from './types.ts'
import {
  ExtractorOutputError,
  validateChaptersResult,
  validateComicDetail,
  validateComicUrl,
  validateListDefs,
  validateMeta,
  validatePages,
  validateSearchResult,
} from './validate.ts'

/** 单次extractor调用的超时时间(毫秒) */
export const INVOKE_TIMEOUT_MS = 60_000
/** 每个漫画源同时进行的http请求上限 */
export const MAX_HTTP_CONCURRENCY = 4
/** 宿主自身(如自检)使用的sourceId */
export const HOST_SOURCE_ID = '__host__'

/** 宿主会用到的web worker接口 */
export interface HostWorker {
  postMessage(message: unknown): void
  onmessage: ((event: MessageEvent<unknown>) => unknown) | null
  onerror: ((event: ErrorEvent) => unknown) | null
  onmessageerror: ((event: MessageEvent<unknown>) => unknown) | null
  terminate(): void
}

export type WorkerFactory = () => HostWorker

/** 代发http请求的结果 */
export type HttpBridgeResult = { ok: true; response: SourceHttpResponse } | { ok: false; error: string }

/** 把extractor的http请求交给后端代发 */
export type HttpBridge = (sourceId: string, request: SourceHttpRequest) => Promise<HttpBridgeResult>

/** 调用extractor所需的输入 */
export interface InvokeInput {
  /** 用于隔离cookie jar与http并发 */
  sourceId: string
  script: string
  settings: Record<string, unknown>
  state?: Record<string, JsonValue>
}

/** 调用成功 */
export interface InvokeSuccess<T> {
  ok: true
  data: T
  logs: string[]
  /** 调用结束后extractor的`ctx.state` */
  state: Record<string, JsonValue>
  elapsedMs: number
}

/** 调用失败 */
export interface InvokeFailure {
  ok: false
  error: string
  logs: string[]
  elapsedMs: number
}

export type InvokeOutcome<T> = InvokeSuccess<T> | InvokeFailure

interface PendingInvoke {
  resolve: (message: InvokeResponseMessage) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

/** 每个漫画源的http并发控制 */
interface HttpLimiter {
  /** 正在进行的请求数 */
  inFlight: number
  /** 等待名额的请求 */
  queue: QueuedHttp[]
  /** 名额的代数: worker重启后加一，旧代请求迟到的归还不再扣减名额 */
  generation: number
}

interface QueuedHttp {
  resolve: () => void
  reject: (error: Error) => void
}

export class ExtractorHost {
  private worker: HostWorker | undefined
  /** 每创建一个worker就递增，旧worker迟到的消息靠它识别并丢弃 */
  private workerToken = 0
  private pendingInvokes = new Map<number, PendingInvoke>()
  private limiters = new Map<string, HttpLimiter>()
  private nextId = 1
  private readonly createWorker: WorkerFactory
  private readonly httpBridge: HttpBridge
  private readonly invokeTimeoutMs: number

  constructor(createWorker: WorkerFactory, httpBridge: HttpBridge, invokeTimeoutMs: number = INVOKE_TIMEOUT_MS) {
    this.createWorker = createWorker
    this.httpBridge = httpBridge
    this.invokeTimeoutMs = invokeTimeoutMs
  }

  /** 获取extractor的元信息(名称、设置表单、实现了哪些函数) */
  async describe(script: string): Promise<InvokeOutcome<ExtractorMeta>> {
    const outcome = await this.invoke({ sourceId: HOST_SOURCE_ID, script, settings: {} }, '__describe')
    return check(outcome, validateMeta)
  }

  async search(input: InvokeInput, keyword: string, page: number): Promise<InvokeOutcome<SourceSearchResult>> {
    const outcome = await this.invoke(input, 'search', { keyword, page })
    return check(outcome, (data) => validateSearchResult(data, 'search'))
  }

  /** 按作者搜索，参数与返回值和`search`一样，只有实现了`searchAuthor()`的漫画源才有 */
  async searchAuthor(input: InvokeInput, keyword: string, page: number): Promise<InvokeOutcome<SourceSearchResult>> {
    const outcome = await this.invoke(input, 'searchAuthor', { keyword, page })
    return check(outcome, (data) => validateSearchResult(data, 'searchAuthor'))
  }

  async latest(input: InvokeInput, page: number): Promise<InvokeOutcome<SourceSearchResult>> {
    const outcome = await this.invoke(input, 'latest', { page })
    return check(outcome, (data) => validateSearchResult(data, 'latest'))
  }

  /** 获取extractor声明的清单(最新、分类、排行榜等)，只有实现了`lists()`的漫画源才有 */
  async listDefs(input: InvokeInput): Promise<InvokeOutcome<SourceListDef[]>> {
    const outcome = await this.invoke(input, 'lists')
    return check(outcome, validateListDefs)
  }

  /** 获取一个清单的内容，`filters`是用户在清单的筛选项里选中的值 */
  async list(
    input: InvokeInput,
    listId: string,
    page: number,
    filters: Record<string, string>,
  ): Promise<InvokeOutcome<SourceSearchResult>> {
    const outcome = await this.invoke(input, 'list', { listId, page, filters })
    return check(outcome, (data) => validateSearchResult(data, 'list'))
  }

  async comic(input: InvokeInput, comicId: string): Promise<InvokeOutcome<SourceComicDetail>> {
    const outcome = await this.invoke(input, 'comic', { comicId })
    return check(outcome, validateComicDetail)
  }

  async chapters(input: InvokeInput, comicId: string): Promise<InvokeOutcome<SourceChapter[]>> {
    const outcome = await this.invoke(input, 'chapters', { comicId })
    return check(outcome, validateChaptersResult)
  }

  /** 获取漫画在来源站点上的网页地址，只有实现了`comicUrl()`的漫画源才有 */
  async comicUrl(input: InvokeInput, comicId: string): Promise<InvokeOutcome<string>> {
    const outcome = await this.invoke(input, 'comicUrl', { comicId })
    return check(outcome, validateComicUrl)
  }

  async pages(input: InvokeInput, comicId: string, chapterId: string): Promise<InvokeOutcome<SourcePagesResult>> {
    const outcome = await this.invoke(input, 'pages', { comicId, chapterId })
    return check(outcome, validatePages)
  }

  /** 调用worker并把结果整理成成功/失败两种形式 */
  private async invoke(
    input: InvokeInput,
    fn: WorkerFnName,
    args: Record<string, unknown> = {},
  ): Promise<InvokeOutcome<unknown>> {
    const startAt = Date.now()
    let response: InvokeResponseMessage
    try {
      response = await this.send(input, fn, args)
    } catch (error) {
      return { ok: false, error: errorMessage(error), logs: [], elapsedMs: Date.now() - startAt }
    }

    const elapsedMs = Date.now() - startAt
    if (!response.ok) {
      return { ok: false, error: response.error ?? `调用\`${fn}\`失败`, logs: response.logs, elapsedMs }
    }
    return { ok: true, data: response.result, logs: response.logs, state: response.state, elapsedMs }
  }

  private send(input: InvokeInput, fn: WorkerFnName, args: Record<string, unknown>): Promise<InvokeResponseMessage> {
    const worker = this.ensureWorker()
    const id = this.nextId++
    const message: InvokeMessage = {
      type: 'invoke',
      id,
      sourceId: input.sourceId,
      script: input.script,
      fn,
      args,
      settings: input.settings as Record<string, JsonValue>,
      state: input.state ?? {},
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingInvokes.delete(id)
        this.restartWorker(`调用\`${fn}\`超时`)
        reject(new Error(`调用extractor的\`${fn}()\`超时(${this.invokeTimeoutMs / 1000}秒)`))
      }, this.invokeTimeoutMs)
      this.pendingInvokes.set(id, { resolve, reject, timer })
      try {
        worker.postMessage(message)
      } catch (error) {
        clearTimeout(timer)
        this.pendingInvokes.delete(id)
        reject(new Error(`发送给extractor worker的消息失败: ${errorMessage(error)}`))
      }
    })
  }

  private ensureWorker(): HostWorker {
    if (this.worker !== undefined) {
      return this.worker
    }

    let worker: HostWorker
    try {
      worker = this.createWorker()
    } catch (error) {
      throw new Error(`创建extractor worker失败: ${errorMessage(error)}`)
    }

    const token = ++this.workerToken
    worker.onmessage = (event) => {
      this.handleWorkerMessage(token, event.data as WorkerToHostMessage)
    }
    worker.onerror = (event) => {
      if (token === this.workerToken) {
        this.restartWorker(`worker发生错误: ${event.message}`)
      }
    }
    worker.onmessageerror = () => {
      if (token === this.workerToken) {
        this.restartWorker('worker收到无法解析的消息')
      }
    }
    this.worker = worker
    worker.postMessage({ type: 'init', token })

    return worker
  }

  private handleWorkerMessage(token: number, message: WorkerToHostMessage): void {
    // 旧worker迟到的消息直接丢弃
    if (token !== this.workerToken) {
      return
    }

    if (message.type === 'invoke-response') {
      const pending = this.pendingInvokes.get(message.id)
      if (pending === undefined) {
        return
      }
      clearTimeout(pending.timer)
      this.pendingInvokes.delete(message.id)
      pending.resolve(message)
    } else if (message.type === 'http') {
      void this.handleHttp(token, message)
    }
  }

  /** 终止并丢弃当前worker，所有进行中的调用都会失败 */
  private restartWorker(reason: string) {
    const worker = this.worker
    this.worker = undefined
    // 让旧worker的回调失效
    this.workerToken += 1
    worker?.terminate()

    for (const pending of this.pendingInvokes.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error(`extractor worker已重启(${reason})，请重试`))
    }
    this.pendingInvokes.clear()

    // 排队中的请求所属的调用已经失败，不必再发；进行中的名额整体清零重算:
    // 那些请求的归还不会再传回来(消息带旧token会被丢弃)，不清的话之后的请求要排在幽灵名额后面
    for (const limiter of this.limiters.values()) {
      for (const waiting of limiter.queue.splice(0)) {
        waiting.reject(new Error(`extractor worker已重启(${reason})`))
      }
      limiter.inFlight = 0
      limiter.generation += 1
    }
  }

  /** 代发extractor请求的http请求，每个漫画源同时进行的请求数不超过上限 */
  private async handleHttp(token: number, message: HttpMessage): Promise<void> {
    const limiter = this.getLimiter(message.sourceId)
    // 名额属于哪一代: worker重启后旧代的归还会被忽略
    let generation = limiter.generation
    if (limiter.inFlight >= MAX_HTTP_CONCURRENCY) {
      const handedOver = new Promise<void>((resolve, reject) => {
        limiter.queue.push({ resolve, reject })
      })
      try {
        await handedOver
      } catch {
        return
      }
      // 名额由上一个请求直接交出，`inFlight`不变
      // 排队期间可能重启过worker，按拿到名额时的代数算
      generation = limiter.generation
    } else {
      limiter.inFlight += 1
    }

    let response: HttpResponseMessage
    try {
      const result = await this.httpBridge(message.sourceId, message.request)
      if (result.ok) {
        response = {
          type: 'http-response',
          id: message.id,
          ok: true,
          response: toHostResponse(result.response, message.request),
        }
      } else {
        response = { type: 'http-response', id: message.id, ok: false, error: result.error }
      }
    } catch (error) {
      response = { type: 'http-response', id: message.id, ok: false, error: errorMessage(error) }
    }

    // worker可能刚好被重启，这时消息没有接收方，对应的调用已经失败
    if (token === this.workerToken) {
      this.worker?.postMessage(response)
    }
    this.releaseHttpSlot(limiter, generation)
  }

  private getLimiter(sourceId: string): HttpLimiter {
    let limiter = this.limiters.get(sourceId)
    if (limiter === undefined) {
      limiter = { inFlight: 0, queue: [], generation: 0 }
      this.limiters.set(sourceId, limiter)
    }
    return limiter
  }

  private releaseHttpSlot(limiter: HttpLimiter, generation: number) {
    // worker重启时名额已经整体清零重算过了，旧代请求迟到的那一次归还不能再扣
    if (generation !== limiter.generation) {
      return
    }
    // 有排队的请求时把名额直接交给它，避免被新来的请求插队
    const next = limiter.queue.shift()
    if (next === undefined) {
      limiter.inFlight -= 1
    } else {
      next.resolve()
    }
  }
}

function toHostResponse(response: SourceHttpResponse, request: SourceHttpRequest): HostHttpResponse {
  return { ...response, responseType: request.responseType ?? 'text' }
}

function check<T>(outcome: InvokeOutcome<unknown>, validate: (data: unknown) => T): InvokeOutcome<T> {
  if (!outcome.ok) {
    return outcome
  }
  try {
    return { ...outcome, data: validate(outcome.data) }
  } catch (error) {
    const reason =
      error instanceof ExtractorOutputError ? `extractor返回的数据不符合要求: ${error.message}` : errorMessage(error)
    return { ok: false, error: reason, logs: outcome.logs, elapsedMs: outcome.elapsedMs }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
