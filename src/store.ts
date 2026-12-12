import { defineStore } from 'pinia'
import { CurrentTabName, ProgressData, ProgressesPaneTabName } from './types.ts'
import { Comic, Config, GetFavoriteResult, GetUserProfileRespData, GetWeeklyResult, SearchResult } from './bindings.ts'
import { ref, watch } from 'vue'

const PROGRESSES_COLLAPSED_KEY = 'progresses.collapsed.v1'

function loadProgressesCollapsed(): boolean {
  try {
    return localStorage.getItem(PROGRESSES_COLLAPSED_KEY) === 'true'
  } catch {
    return false
  }
}

export const useStore = defineStore('store', () => {
  const config = ref<Config>()
  const userProfile = ref<GetUserProfileRespData>()
  const pickedComic = ref<Comic>()
  const currentTabName = ref<CurrentTabName>('search')
  const progresses = ref<Map<number, ProgressData>>(new Map())
  const getFavoriteResult = ref<GetFavoriteResult>()
  const searchResult = ref<SearchResult>()
  const progressesPaneTabName = ref<ProgressesPaneTabName>('uncompleted')
  const getWeeklyResult = ref<GetWeeklyResult>()
  const downloadedComics = ref<Comic[]>([])
  // 待删除的漫画(点卡片上的删除按钮后暂存，删除确认框用)
  const comicPendingDelete = ref<Comic>()
  // 删除确认框的开关(store里放一份，卡片/自动化工具都能开它)
  const comicDeleteConfirmShowing = ref<boolean>(false)
  // 底部进度区的下载速度(ProgressesPane监听Speed事件写入，折叠摘要列读取)
  const downloadSpeed = ref<string>('')
  // 触屏窄屏时底部进度区可折叠成单行摘要(记住用户的选择)
  const progressesCollapsed = ref<boolean>(loadProgressesCollapsed())

  watch(progressesCollapsed, () => {
    try {
      localStorage.setItem(PROGRESSES_COLLAPSED_KEY, String(progressesCollapsed.value))
    } catch {
      // localStorage不可用就放弃持久化，不影响使用
    }
  })

  return {
    config,
    userProfile,
    pickedComic,
    currentTabName,
    progresses,
    getFavoriteResult,
    searchResult,
    progressesPaneTabName,
    getWeeklyResult,
    downloadedComics,
    comicPendingDelete,
    comicDeleteConfirmShowing,
    downloadSpeed,
    progressesCollapsed,
  }
})
