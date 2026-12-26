/**
 * extractor worker的核心逻辑
 *
 * 不依赖真正的worker环境，消息的收发方式由调用方决定，
 * 所以在app里由web worker驱动，在测试里可以直接在Node中运行
 */
import type {
  HostHttpRequest,
  HostHttpResponse,
  HostToWorkerMessage,
  InvokeMessage,
  WorkerFnName,
  WorkerToHostMessage,
} from '../protocol.ts'
import type { JsonValue } from '../../bindings.ts'
import { createContext } from './hostApi.ts'
import type { ExtractorContext, HttpTransport } from './hostApi.ts'
import type { ExtractorMeta, SettingSchemaItem } from '../types.ts'

type ExtractorDef = Record<string, unknown>

interface PendingHttp {
  resolve: (response: HostHttpResponse) => void
  reject: (error: Error) => void
}

export interface WorkerRuntime {
  /** 处理宿主发来的消息 */
  handle(message: HostToWorkerMessage): void
  /** worker被终止时调用，让还在等待的http请求失败 */
  terminate(): void
}

/** extractor脚本最多缓存多少份编译结果 */
const MAX_CACHED_EXTRACTORS = 8
const REQUIRED_FUNCTIONS: WorkerFnName[] = ['search', 'comic', 'pages']
const OPTIONAL_FUNCTIONS: WorkerFnName[] = ['searchAuthor', 'latest', 'chapters', 'lists', 'list', 'comicUrl']

export function createWorkerRuntime(send: (message: WorkerToHostMessage) => void): WorkerRuntime {
  const pendingHttp = new Map<number, PendingHttp>()
  const extractorCache = new Map<string, ExtractorDef>()
  let token = 0
  let nextHttpId = 1

  const sendHttp = (sourceId: string, request: HostHttpRequest): Promise<HostHttpResponse> => {
    const id = nextHttpId++
    return new Promise((resolve, reject) => {
      pendingHttp.set(id, { resolve, reject })
      send({ type: 'http', token, id, sourceId, request })
    })
  }

  const handleInvoke = async (message: InvokeMessage) => {
    const logs: string[] = []
    // 复制一份state，extractor改动后的结果会随响应交还给宿主
    const state: Record<string, JsonValue> = { ...message.state }
    const transport: HttpTransport = (request) => sendHttp(message.sourceId, request)
    const ctx = createContext(transport, {
      settings: message.settings,
      state,
      log: (logMessage) => {
        logs.push(logMessage)
      },
    })

    // 任何一步出问题都要给宿主一个回应: 没回应的话宿主只能等到60秒超时，
    // 还会连累所有漫画源重启worker
    const respond = (body: { ok: true; result: JsonValue } | { ok: false; error: string }) => {
      let safeState: Record<string, JsonValue> = {}
      try {
        safeState = (serializeState(state, new Set()) as Record<string, JsonValue> | undefined) ?? {}
      } catch (error) {
        body = {
          ok: false,
          error: `extractor的\`ctx.state\`无法保存(请只放普通的数据对象): ${errorMessage(error)}`,
        }
      }
      try {
        send({ type: 'invoke-response', token, id: message.id, logs, state: safeState, ...body })
      } catch (error) {
        try {
          send({
            type: 'invoke-response',
            token,
            id: message.id,
            ok: false,
            error: `extractor的返回值无法传回宿主(请只返回普通的数据对象): ${errorMessage(error)}`,
            logs,
            state: safeState,
          })
        } catch {
          // 通道已经断了，宿主会按超时处理
        }
      }
    }

    try {
      const extractor = loadExtractor(message.script, extractorCache)
      const result =
        message.fn === '__describe'
          ? describeExtractor(extractor)
          : await invokeExtractor(extractor, message.fn, message.args, ctx)
      respond({ ok: true, result: result as JsonValue })
    } catch (error) {
      respond({ ok: false, error: errorMessage(error) })
    }
  }

  const handleHttpResponse = (message: Extract<HostToWorkerMessage, { type: 'http-response' }>) => {
    const pending = pendingHttp.get(message.id)
    if (pending === undefined) {
      return
    }
    pendingHttp.delete(message.id)

    if (message.ok) {
      pending.resolve(message.response as HostHttpResponse)
    } else {
      pending.reject(new Error(message.error ?? 'http请求失败'))
    }
  }

  return {
    handle(message) {
      if (message.type === 'init') {
        token = message.token
      } else if (message.type === 'invoke') {
        void handleInvoke(message)
      } else if (message.type === 'http-response') {
        handleHttpResponse(message)
      }
    },
    terminate() {
      for (const pending of pendingHttp.values()) {
        pending.reject(new Error('extractor worker已终止'))
      }
      pendingHttp.clear()
    },
  }
}

/** 把state转换成可以直接保存成JSON的内容，函数、循环引用这些无法保存的值会被丢弃 */
function serializeState(value: unknown, ancestors: Set<object>): JsonValue | undefined {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null
  }
  if (typeof value !== 'object' || ancestors.has(value)) {
    return undefined
  }

  ancestors.add(value)
  let result: JsonValue | undefined
  if (Array.isArray(value)) {
    result = value.map((item) => serializeState(item, ancestors) ?? null)
  } else {
    const object: Record<string, JsonValue> = {}
    for (const [key, item] of Object.entries(value)) {
      const safeItem = serializeState(item, ancestors)
      if (safeItem !== undefined) {
        object[key] = safeItem
      }
    }
    result = object
  }
  ancestors.delete(value)

  return result
}

async function invokeExtractor(
  extractor: ExtractorDef,
  fn: WorkerFnName,
  args: Record<string, unknown>,
  ctx: ExtractorContext,
): Promise<unknown> {
  const extractorFn = extractor[fn]
  if (typeof extractorFn !== 'function') {
    throw new Error(`extractor没有实现\`${fn}()\``)
  }
  return await extractorFn(args, ctx)
}

function describeExtractor(extractor: ExtractorDef): ExtractorMeta {
  const settingsSchema: SettingSchemaItem[] = Array.isArray(extractor.settingsSchema)
    ? extractor.settingsSchema.filter(isSettingSchemaItem)
    : []
  const functions = [...REQUIRED_FUNCTIONS, ...OPTIONAL_FUNCTIONS].filter((fn) => typeof extractor[fn] === 'function')

  return {
    name: typeof extractor.name === 'string' ? extractor.name : '未命名漫画源',
    description: typeof extractor.description === 'string' ? extractor.description : '',
    settingsSchema,
    functions,
  }
}

function isSettingSchemaItem(value: unknown): value is SettingSchemaItem {
  return typeof value === 'object' && value !== null && typeof (value as SettingSchemaItem).key === 'string'
}

/** 编译extractor脚本，并按脚本内容缓存编译结果 */
function loadExtractor(script: string, extractorCache: Map<string, ExtractorDef>): ExtractorDef {
  const cached = extractorCache.get(script)
  if (cached !== undefined) {
    return cached
  }

  let extractor: ExtractorDef | undefined
  const defineExtractor = (definition: unknown) => {
    extractor = definition as ExtractorDef
  }

  try {
    // extractor脚本的约定是调用`defineExtractor({...})`
    new Function('defineExtractor', script)(defineExtractor)
  } catch (error) {
    throw new Error(`加载extractor失败: ${errorMessage(error)}`)
  }

  if (typeof extractor !== 'object' || extractor === null || Array.isArray(extractor)) {
    throw new Error('extractor脚本没有调用`defineExtractor({...})`')
  }

  if (extractorCache.size >= MAX_CACHED_EXTRACTORS) {
    const oldestKey = extractorCache.keys().next().value
    if (oldestKey !== undefined) {
      extractorCache.delete(oldestKey)
    }
  }
  extractorCache.set(script, extractor)

  return extractor
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    // JavaScriptCore的error.stack不含错误消息，要自己拼上；V8的stack首行已带消息，避免重复
    const head = `${error.name}: ${error.message}`
    if (error.stack === undefined || error.stack === null) {
      return head
    }
    return error.stack.startsWith(head) ? error.stack : `${head}\n${error.stack}`
  }
  return String(error)
}
