import { defineStore } from 'pinia'
import { CurrentTabName, ProgressData, ProgressesPaneTabName } from './types.ts'
import { Comic, Config, GetFavoriteResult, GetUserProfileRespData, GetWeeklyResult, SearchResult } from './bindings.ts'
import { ref, watch } from 'vue'

const PROGRESSES_COLLAPSED_KEY = 'progresses.collapsed.v1'
const UI_SCALE_KEY = 'ui.scale.v1'
/** 介面縮放的合法值，与设置页的选项保持一致 */
export const UI_SCALES = [0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2]

function loadProgressesCollapsed(): boolean {
  try {
    return localStorage.getItem(PROGRESSES_COLLAPSED_KEY) === 'true'
  } catch {
    return false
  }
}

function loadUiScale(): number {
  try {
    const value = Number(localStorage.getItem(UI_SCALE_KEY))
    return UI_SCALES.includes(value) ? value : 1
  } catch {
    return 1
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
  /** 章节详情是从哪个分页打开的(返回按钮回到那里) */
  const pickedFromTab = ref<CurrentTabName>('search')
  // 登录对话框的开关(收藏夹未登录的空状态也要能打开它，所以放在store里)
  const loginDialogShowing = ref<boolean>(false)
  // 界面整体缩放(CSS zoom)，e-ink大屏上放大字号与控件用(记住用户的选择)
  const uiScale = ref<number>(loadUiScale())

  /** 打开一本漫画的章节详情，并记住是从哪个分页进来的 */
  function openChapterDetail(comic: Comic) {
    if (currentTabName.value !== 'chapter') {
      pickedFromTab.value = currentTabName.value
    }
    pickedComic.value = comic
    currentTabName.value = 'chapter'
  }

  /** 章节详情的返回按钮: 回到打开它之前的分页 */
  function backFromChapter() {
    currentTabName.value = pickedFromTab.value
  }

  watch(progressesCollapsed, () => {
    try {
      localStorage.setItem(PROGRESSES_COLLAPSED_KEY, String(progressesCollapsed.value))
    } catch {
      // localStorage不可用就放弃持久化，不影响使用
    }
  })

  watch(uiScale, (scale) => {
    try {
      localStorage.setItem(UI_SCALE_KEY, String(scale))
    } catch {
      // localStorage不可用就放弃持久化，不影响使用
    }
    // 挂在html根上，teleport到body的naive-ui弹窗也一并缩放
    document.documentElement.style.zoom = scale === 1 ? '' : String(scale)
  })
  // 启动时应用一次已保存的缩放(watch只在变化时触发)
  document.documentElement.style.zoom = uiScale.value === 1 ? '' : String(uiScale.value)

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
    uiScale,
    pickedFromTab,
    loginDialogShowing,
    openChapterDetail,
    backFromChapter,
  }
})
