/**
 * 内置JM每周必看的状态与读取(界面与本机API共用):
 * 选中的分类/标签放在模块级单例里，自动化工具用`browseWeekly`切换时界面才会跟着变
 */
import { ref } from 'vue'
import type { Ref } from 'vue'
import type { GetWeeklyInfoRespData } from '../bindings.ts'
import { commands } from '../bindings.ts'
import { useStore } from '../store.ts'

const weeklyInfo = ref<GetWeeklyInfoRespData>()
/** 获取每周必看的分类失败时的原因 */
const weeklyError = ref<string>()
const selectedCategoryId = ref<string>('')
const currentWeeklyTypeId = ref<string>('')

/** 每周必看的请求序号: 快速切换分类/标签时旧请求的结果作废，避免旧内容盖掉新内容 */
let weeklySeq = 0

/** 读取每周必看的选中的分类/标签(WeeklyPane与agentBridge共用) */
export function weeklyState(): {
  weeklyInfo: Ref<GetWeeklyInfoRespData | undefined>
  weeklyError: Ref<string | undefined>
  selectedCategoryId: Ref<string>
  currentWeeklyTypeId: Ref<string>
} {
  return { weeklyInfo, weeklyError, selectedCategoryId, currentWeeklyTypeId }
}

/** 取每周必看的分类信息，只在第一次切到内置JM时取一次 */
export async function loadWeeklyInfo(): Promise<void> {
  if (weeklyInfo.value !== undefined) {
    return
  }
  weeklyError.value = undefined
  const result = await commands.getWeeklyInfo()
  if (result.status === 'error') {
    console.error(result.error)
    weeklyError.value = result.error.message
    return
  }
  weeklyInfo.value = result.data
  selectedCategoryId.value = result.data.categories[0]?.id ?? ''
  currentWeeklyTypeId.value = result.data.type[result.data.type.length - 1]?.id ?? ''
}

/** 按当前选中的分类/标签取每周必看的内容 */
export async function refreshWeekly(): Promise<{ ok: boolean; error?: string }> {
  const seq = ++weeklySeq
  const store = useStore()
  store.getWeeklyResult = undefined
  const result = await commands.getWeekly(selectedCategoryId.value, currentWeeklyTypeId.value)
  if (seq !== weeklySeq) {
    // 用户已经切到别的分类，这次的结果作废
    return { ok: true }
  }
  if (result.status === 'error') {
    console.error(result.error)
    return { ok: false, error: `${result.error.err_title}: ${result.error.message}` }
  }
  store.getWeeklyResult = result.data
  return { ok: true }
}
