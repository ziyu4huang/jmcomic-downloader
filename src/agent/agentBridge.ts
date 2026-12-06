/**
 * 本地API的前端桥：执行后端转发来的UI控制请求(切分页/开关对话框/读状态)
 * 请求通过`AgentUiRequest`事件到达，执行结果用`agentUiResponse`命令回传
 * 各动作的说明见docs/agent-api.md
 */
import { commands, events } from '../bindings.ts'
import type { JsonValue } from '../bindings.ts'
import { nextTick } from 'vue'
import type { CurrentTabName, ProgressesPaneTabName } from '../types.ts'
import { useStore } from '../store.ts'
import { useSourceStore } from '../source/sourceStore.ts'
import { openDialogs, setDialogShowing } from './dialogRegistry.ts'

/** agentBridge执行成功时回传的结果(type alias才能赋给`JsonValue`) */
type OkResult = {
  ok: true
  data: JsonValue
}
/** agentBridge执行失败时回传的结果 */
type ErrResult = {
  ok: false
  message: string
}
type ExecResult = OkResult | ErrResult

/** 全部分页的名字(与`CurrentTabName`一致) */
const TAB_NAMES: readonly CurrentTabName[] = ['search', 'favorite', 'weekly', 'downloaded', 'source', 'chapter']
/** 进度分页的名字(与`ProgressesPaneTabName`一致) */
const PROGRESSES_PANE_TAB_NAMES: readonly ProgressesPaneTabName[] = ['uncompleted', 'completed', 'export']

/** 在AppContent挂载时调用一次，开始监听后端转发来的UI请求 */
export function setupAgentBridge(): void {
  void events.agentUiRequest.listen(({ payload }) => exec(payload))
  // 经由sourceLog进日志管线，自动化工具用日志就能确认bridge真的启动了
  void commands.sourceLog('agent-bridge', 'info', 'agentBridge已启动，开始监听agent-ui-request')
}

async function exec(payload: { requestId: number; action: string; args: unknown }): Promise<void> {
  // 每个UI请求的到达与结果都进日志管线，自动化工具排查问题时不用猜
  void commands.sourceLog('agent-bridge', 'info', `收到UI请求: ${payload.action} requestId=${payload.requestId}`)
  let result: ExecResult
  try {
    result = { ok: true, data: await handleAction(payload.action, payload.args) }
  } catch (error) {
    console.error(`本地API的UI请求执行失败: ${payload.action}`, error)
    result = { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
  await commands.agentUiResponse(payload.requestId, result)
}

async function handleAction(action: string, args: unknown): Promise<JsonValue> {
  const parsed = (args ?? {}) as Record<string, unknown>
  switch (action) {
    case 'getUiState': {
      const store = useStore()
      const pickedComic = store.pickedComic
      return {
        currentTabName: store.currentTabName,
        progressesPaneTabName: store.progressesPaneTabName,
        openDialogs: openDialogs(),
        pickedComic:
          pickedComic === undefined
            ? null
            : {
                id: pickedComic.id,
                name: pickedComic.name,
                isDownloaded: pickedComic.isDownloaded ?? false,
              },
      }
    }
    case 'switchTab': {
      const name = requireString(parsed, 'name')
      if (!TAB_NAMES.includes(name as CurrentTabName)) {
        throw new Error(`未知的分页: ${name}(可选: ${TAB_NAMES.join('/')})`)
      }
      useStore().currentTabName = name as CurrentTabName
      return { currentTabName: name }
    }
    case 'setProgressesPaneTab': {
      const name = requireString(parsed, 'name')
      if (!PROGRESSES_PANE_TAB_NAMES.includes(name as ProgressesPaneTabName)) {
        throw new Error(`未知的进度分页: ${name}(可选: ${PROGRESSES_PANE_TAB_NAMES.join('/')})`)
      }
      useStore().progressesPaneTabName = name as ProgressesPaneTabName
      return { progressesPaneTabName: name }
    }
    case 'openDialog':
    case 'closeDialog': {
      const name = requireString(parsed, 'name')
      if (!setDialogShowing(name, action === 'openDialog')) {
        throw new Error(`对话框\`${name}\`当前未挂载，无法开关`)
      }
      // defineModel的值要等父组件重渲染才同步回来，等一个tick再回报对话框状态
      await nextTick()
      return { openDialogs: openDialogs() }
    }
    case 'getSourceSnapshot': {
      const sourceStore = useSourceStore()
      return {
        sources: sourceStore.sources.map((source) => ({
          id: source.id,
          name: source.name,
          enabled: source.enabled,
        })),
        currentSourceId: sourceStore.currentSourceId ?? null,
        comics: sourceStore.comics.slice(0, 50).map((comic) => ({ id: comic.id, title: comic.title })),
        searching: sourceStore.searching,
      }
    }
    default:
      throw new Error(`未知的action: ${action}`)
  }
}

function requireString(args: Record<string, unknown>, field: string): string {
  const value = args[field]
  if (typeof value !== 'string') {
    throw new Error(`缺少字符串参数\`${field}\``)
  }
  return value
}
