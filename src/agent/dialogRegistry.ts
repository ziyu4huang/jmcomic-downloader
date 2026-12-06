/**
 * 对话框注册表：各对话框把自己的`showing` ref登记进来
 * `本地API`据此读取/开关对话框(见`agentBridge.ts`)
 */
import { onBeforeUnmount, type Ref } from 'vue'

/** key为对话框名字(如`log`/`settings`)，value为其`showing` ref */
const registry = new Map<string, Ref<boolean>>()

/**
 * 对话框在`defineModel('showing')`之后调用这个，注册后本地API才能读它的开关状态并开关它
 * 组件卸载时自动从注册表移除
 */
export function registerAgentDialog(name: string, showing: Ref<boolean>): void {
  registry.set(name, showing)
  onBeforeUnmount(() => {
    if (registry.get(name) === showing) {
      registry.delete(name)
    }
  })
}

/** 当前已挂载且打开着的对话框名字 */
export function openDialogs(): string[] {
  return [...registry.entries()].filter(([, showing]) => showing.value).map(([name]) => name)
}

/** 开关对话框，返回`false`表示该对话框未挂载(它依赖的前提条件不满足，比如没选中漫画) */
export function setDialogShowing(name: string, showing: boolean): boolean {
  const showingRef = registry.get(name)
  if (showingRef === undefined) {
    return false
  }
  showingRef.value = showing
  return true
}
