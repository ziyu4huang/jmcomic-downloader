/** 后端自动重解析的握手接线：收到`ResolveChapterRequest`事件后交给sourceStore驱动
 * extractor重新解析，解析结果由store直接回传。与agentBridge(本地API的UI控制)同构——
 * 监听必须在恢复下载队列之前注册好，否则后端干等90秒超时 */
import { events } from '../bindings.ts'
import { useSourceStore } from './sourceStore.ts'

export function setupResolveBridge(): Promise<() => void> {
  const sourceStore = useSourceStore()
  return events.resolveChapterRequest.listen(async ({ payload: request }) => {
    void sourceStore.resolveChapter(request)
  })
}
