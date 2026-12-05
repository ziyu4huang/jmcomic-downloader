/**
 * extractor worker的入口
 *
 * extractor脚本在这个worker里执行，拿不到Tauri IPC和文件系统，
 * 需要发http请求时通过postMessage交给宿主代发
 */
import type { HostToWorkerMessage } from '../protocol.ts'
import { createWorkerRuntime } from './runtime.ts'

interface WorkerScope {
  postMessage(message: unknown): void
  onmessage: ((event: MessageEvent<unknown>) => void) | null
}

const scope = self as unknown as WorkerScope
const runtime = createWorkerRuntime((message) => scope.postMessage(message))

scope.onmessage = (event) => {
  runtime.handle(event.data as HostToWorkerMessage)
}
