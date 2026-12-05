/** 宿主与extractor worker之间的消息协议 */
import type { JsonValue } from '../bindings.ts'
import type { ExtractorFnName } from './types.ts'

/** 宿主发往worker的http请求，与Rust的`SourceHttpRequest`结构一致 */
export interface HostHttpRequest {
  url: string
  method?: string
  headers?: Record<string, string>
  query?: Record<string, JsonValue>
  body?: { json: JsonValue } | { form: Record<string, string> } | { text: string } | { bytes: string }
  responseType?: 'text' | 'json' | 'bytes'
  timeoutSec?: number
}

/** http响应，`data`的类型由`responseType`决定 */
export interface HostHttpResponse {
  status: number
  /** 响应头，key为小写 */
  headers: Record<string, string>
  /** 重定向后的最终url */
  url: string
  responseType: 'text' | 'json' | 'bytes'
  /** `text`时为字符串，`json`时为JSON值(解析失败时为响应原文)，`bytes`时为base64字符串 */
  data: JsonValue
  /** `responseType`为`json`时，响应内容是否为成功解析的JSON */
  isJson: boolean
}

/** `__describe`用于获取extractor的元信息，其余为extractor实现的函数名 */
export type WorkerFnName = ExtractorFnName | '__describe'

/** 宿主 → worker: worker启动后收到的第一条消息，之后worker发出的消息都带上这个标识 */
export interface InitMessage {
  type: 'init'
  token: number
}

/** 宿主 → worker: 调用extractor */
export interface InvokeMessage {
  type: 'invoke'
  id: number
  /** 用于隔离cookie jar */
  sourceId: string
  script: string
  fn: WorkerFnName
  args: Record<string, unknown>
  settings: Record<string, JsonValue>
  state: Record<string, JsonValue>
}

/** worker → 宿主: 调用结果 */
export interface InvokeResponseMessage {
  type: 'invoke-response'
  token: number
  id: number
  ok: boolean
  result?: JsonValue
  error?: string
  logs: string[]
  /** 调用结束后extractor的`ctx.state` */
  state: Record<string, JsonValue>
}

/** worker → 宿主: extractor请求宿主代发http请求 */
export interface HttpMessage {
  type: 'http'
  token: number
  id: number
  sourceId: string
  request: HostHttpRequest
}

/** 宿主 → worker: http请求的结果 */
export interface HttpResponseMessage {
  type: 'http-response'
  id: number
  ok: boolean
  response?: HostHttpResponse
  error?: string
}

export type HostToWorkerMessage = InitMessage | InvokeMessage | HttpResponseMessage
export type WorkerToHostMessage = InvokeResponseMessage | HttpMessage
