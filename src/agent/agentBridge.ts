/**
 * 本地API的前端桥：执行后端转发来的UI控制请求(切分页/开关对话框/读状态)
 * 请求通过`AgentUiRequest`事件到达，执行结果用`agentUiResponse`命令回传
 * 各动作的说明见docs/agent-api.md
 */
import { commands, events } from '../bindings.ts'
import type { JsonValue } from '../bindings.ts'
import { nextTick } from 'vue'
import type { CurrentTabName, ProgressesPaneTabName } from '../types.ts'
import type { ChapterInfo } from '../bindings.ts'
import { useStore } from '../store.ts'
import { JM_NATIVE_SOURCE_ID, useSourceStore } from '../source/sourceStore.ts'
import { useReaderStore, type ReaderDirection, type ReaderSpreadMode, type ReaderViewMode } from '../reader/readerStore.ts'
import { openDialogs, setDialogShowing } from './dialogRegistry.ts'
import {
  CHAPTER_SORT_MODES,
  CHAPTER_TYPE_FILTERS,
  chapterOrderingState,
  isNormalChapterTitle,
  isVolumeChapterTitle,
  orderChapters,
  type ChapterSortMode,
  type ChapterTypeFilter,
} from '../panes/ChapterPane/chapterOrdering.ts'
import {
  DOWNLOADED_SORT_MODES,
  downloadedOrderingState,
  visibleDownloadedComics,
  type DownloadedSortMode,
} from '../panes/DownloadedPane/downloadedOrdering.ts'
import { pauseAllDownloadTasks, resumeAllDownloadTasks } from '../panes/ProgressesPane/batchOps.ts'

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
        chapterOrdering: chapterOrderingSnapshot(pickedComic?.chapterInfos ?? []),
        downloaded: await downloadedSnapshot(),
        progresses: progressesSnapshot(),
        reader: useReaderStore().snapshot(),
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
        browse: sourceStore.browseSnapshot(),
      }
    }
    case 'setBrowseSource': {
      // 切换浏览分页(搜索/每周必看/收藏夹)的漫画源: `jm`=内置JM，其余为漫画源ID。
      // 与当前相同时不会重新加载，需要重载时先切到别的漫画源再切回来
      const sourceStore = useSourceStore()
      const sourceId = requireString(parsed, 'sourceId')
      const isKnown =
        sourceId === JM_NATIVE_SOURCE_ID ||
        sourceStore.sources.some((source) => source.id === sourceId && source.enabled)
      if (!isKnown) {
        throw new Error(`未知的漫画源: ${sourceId}(可选见getSourceSnapshot的sources，或jm)`)
      }
      const changed = sourceStore.browseSourceId !== sourceId
      sourceStore.browseSourceId = sourceId
      if (changed) {
        // 与界面上的漫画源切换器行为一致: 换源后清空上一个漫画源的搜索/清单结果，
        // 否则快照里会残留上一个漫画源的漫画，自动化工具读到误导性内容
        sourceStore.clearBrowseResults()
      }
      return sourceStore.browseSnapshot()
    }
    case 'setChapterOrdering': {
      // 改章节列表的排序/过滤，下载与导出面板共用这份设置
      const ordering = chapterOrderingState()
      const sortModeValue = parsed['sortMode']
      if (sortModeValue !== undefined) {
        if (typeof sortModeValue !== 'string' || !CHAPTER_SORT_MODES.includes(sortModeValue as ChapterSortMode)) {
          throw new Error(`未知的章节排序方式: ${String(sortModeValue)}(可选: ${CHAPTER_SORT_MODES.join('/')})`)
        }
        ordering.sortMode.value = sortModeValue as ChapterSortMode
      }
      const filterValue = parsed['filterAbnormal']
      if (filterValue !== undefined) {
        if (typeof filterValue !== 'boolean') {
          throw new Error('参数`filterAbnormal`必须是布尔值')
        }
        ordering.filterAbnormal.value = filterValue
      }
      const typeValue = parsed['chapterType']
      if (typeValue !== undefined) {
        if (typeof typeValue !== 'string' || !CHAPTER_TYPE_FILTERS.includes(typeValue as ChapterTypeFilter)) {
          throw new Error(`未知的章节类型: ${String(typeValue)}(可选: ${CHAPTER_TYPE_FILTERS.join('/')})`)
        }
        ordering.chapterType.value = typeValue as ChapterTypeFilter
      }
      const store = useStore()
      return chapterOrderingSnapshot(store.pickedComic?.chapterInfos ?? [])
    }
    case 'setDownloadedOrdering': {
      // 改本地库存的搜索/排序，DownloadedPane的搜索框与排序下拉是同一份状态
      const ordering = downloadedOrderingState()
      const searchValue = parsed['search']
      if (searchValue !== undefined) {
        if (typeof searchValue !== 'string') {
          throw new Error('参数`search`必须是字符串')
        }
        ordering.search.value = searchValue
      }
      const sortModeValue = parsed['sortMode']
      if (sortModeValue !== undefined) {
        if (typeof sortModeValue !== 'string' || !DOWNLOADED_SORT_MODES.includes(sortModeValue as DownloadedSortMode)) {
          throw new Error(`未知的库存排序方式: ${String(sortModeValue)}(可选: ${DOWNLOADED_SORT_MODES.join('/')})`)
        }
        ordering.sortMode.value = sortModeValue as DownloadedSortMode
      }
      return await downloadedSnapshot()
    }
    case 'pickDownloadedComic': {
      // 从本地库存打开一本漫画到章节详情(等价于点击库存卡片)，comicId省略时取第一本
      const store = useStore()
      // 库存清单是打开库存分页时才加载的；自动化工具可能没开过这个分页，为空就先拉一次
      if (store.downloadedComics.length === 0) {
        store.downloadedComics = await commands.getDownloadedComics()
      }
      const comicId = parsed['comicId']
      const comic = store.downloadedComics.find(
        (candidate) => comicId === undefined || candidate.id === comicId,
      )
      if (comic === undefined) {
        throw new Error(
          comicId === undefined ? '本地库存为空，没有可打开的漫画' : `本地库存中找不到ID为${String(comicId)}的漫画`,
        )
      }
      store.pickedComic = comic
      store.currentTabName = 'chapter'
      return {
        pickedComicId: comic.id,
        name: comic.name,
        totalChapters: comic.chapterInfos.length,
      }
    }
    case 'requestDeleteComic': {
      // 打开「删除漫画」确认框(等价于点库存卡片的删除按钮)，comicId省略时取第一本
      const store = useStore()
      // 库存清单是打开库存分页时才加载的；自动化工具可能没开过这个分页，为空就先拉一次
      if (store.downloadedComics.length === 0) {
        store.downloadedComics = await commands.getDownloadedComics()
      }
      const comicId = parsed['comicId']
      const comic = store.downloadedComics.find(
        (candidate) => comicId === undefined || candidate.id === comicId,
      )
      if (comic === undefined) {
        throw new Error(
          comicId === undefined ? '本地库存为空，没有可删除的漫画' : `本地库存中找不到ID为${String(comicId)}的漫画`,
        )
      }
      store.comicPendingDelete = comic
      store.comicDeleteConfirmShowing = true
      // defineModel的值要等父组件重渲染才同步回来，等一个tick再回报对话框状态
      await nextTick()
      return {
        comicId: comic.id,
        name: comic.name,
        totalChapters: comic.chapterInfos.length,
        openDialogs: openDialogs(),
      }
    }
    case 'openReader': {
      // 打开阅读器：`{comicId}`读本地库存的整本漫画(省略取第一本)，`{path}`读文件夹/CBZ/PDF
      // `newestFirst`=true时章节按新到旧排(只影响漫画会话)
      const readerStore = useReaderStore()
      const newestFirst = parsed['newestFirst']
      if (newestFirst !== undefined) {
        if (typeof newestFirst !== 'boolean') {
          throw new Error('参数`newestFirst`必须是布尔值')
        }
        readerStore.settings.newestFirst = newestFirst
      }
      const path = parsed['path']
      if (typeof path === 'string' && path !== '') {
        const error = await readerStore.openPath(path)
        if (error !== undefined) {
          throw new Error(error)
        }
        await nextTick()
        return readerStore.snapshot()
      }
      const store = useStore()
      // 库存清单是打开库存分页时才加载的；自动化工具可能没开过这个分页，为空就先拉一次
      if (store.downloadedComics.length === 0) {
        store.downloadedComics = await commands.getDownloadedComics()
      }
      const comicId = parsed['comicId']
      const comic = store.downloadedComics.find(
        (candidate) => comicId === undefined || candidate.id === comicId,
      )
      if (comic === undefined) {
        throw new Error(
          comicId === undefined ? '本地库存为空，没有可阅读的漫画' : `本地库存中找不到ID为${String(comicId)}的漫画`,
        )
      }
      const error = await readerStore.openComic(comic)
      if (error !== undefined) {
        throw new Error(error)
      }
      await nextTick()
      return readerStore.snapshot()
    }
    case 'closeReader': {
      const readerStore = useReaderStore()
      readerStore.close()
      await nextTick()
      return { openDialogs: openDialogs() }
    }
    case 'readerGoto': {
      // 跳页(不做翻页动画)：`{page}`是0基页面下标，`{chapterIndex}`跳章节开头，都省略即只读当前状态
      const readerStore = useReaderStore()
      const page = parsed['page']
      const chapterIndex = parsed['chapterIndex']
      if (page !== undefined) {
        if (typeof page !== 'number' || !Number.isInteger(page)) {
          throw new Error('参数`page`必须是整数')
        }
        readerStore.goToPage(page)
      }
      if (chapterIndex !== undefined) {
        if (typeof chapterIndex !== 'number' || !Number.isInteger(chapterIndex)) {
          throw new Error('参数`chapterIndex`必须是整数')
        }
        readerStore.goToChapter(chapterIndex)
      }
      return readerStore.snapshot()
    }
    case 'readerSet': {
      // 改阅读设置：direction ∈ rtl/ltr，spread ∈ auto/single/double，animation/newestFirst/autoHide是布尔值
      // newestFirst只对漫画会话生效，切换时会重开会话并保留当前章节；zoom是0.5~4的缩放倍率(1=适配窗口)
      const readerStore = useReaderStore()
      const directionValue = parsed['direction']
      if (directionValue !== undefined) {
        if (directionValue !== 'rtl' && directionValue !== 'ltr') {
          throw new Error(`未知的翻页方向: ${String(directionValue)}(可选: rtl/ltr)`)
        }
        readerStore.settings.direction = directionValue as ReaderDirection
      }
      const spreadValue = parsed['spread']
      if (spreadValue !== undefined) {
        if (spreadValue !== 'auto' && spreadValue !== 'single' && spreadValue !== 'double') {
          throw new Error(`未知的页面模式: ${String(spreadValue)}(可选: auto/single/double)`)
        }
        readerStore.settings.spread = spreadValue as ReaderSpreadMode
      }
      const modeValue = parsed['mode']
      if (modeValue !== undefined) {
        if (modeValue !== 'paged' && modeValue !== 'continuous') {
          throw new Error(`未知的阅读模式: ${String(modeValue)}(可选: paged/continuous)`)
        }
        readerStore.settings.mode = modeValue as ReaderViewMode
      }
      const animationValue = parsed['animation']
      if (animationValue !== undefined) {
        if (typeof animationValue !== 'boolean') {
          throw new Error('参数`animation`必须是布尔值')
        }
        readerStore.settings.animation = animationValue
      }
      const newestFirstValue = parsed['newestFirst']
      if (newestFirstValue !== undefined) {
        if (typeof newestFirstValue !== 'boolean') {
          throw new Error('参数`newestFirst`必须是布尔值')
        }
        await readerStore.setChapterSort(newestFirstValue)
      }
      const autoHideValue = parsed['autoHide']
      if (autoHideValue !== undefined) {
        if (typeof autoHideValue !== 'boolean') {
          throw new Error('参数`autoHide`必须是布尔值')
        }
        readerStore.settings.autoHide = autoHideValue
      }
      const zoomValue = parsed['zoom']
      if (zoomValue !== undefined) {
        if (typeof zoomValue !== 'number' || !Number.isFinite(zoomValue) || zoomValue < 0.5 || zoomValue > 4) {
          throw new Error('参数`zoom`必须是0.5~4的数字(1=适配窗口)')
        }
        readerStore.setZoom(zoomValue)
      }
      return readerStore.snapshot()
    }
    case 'pauseAllDownloads': {
      // 一键暂停队列里全部可暂停的任务(Pending/Downloading)，返回成功数
      const store = useStore()
      const count = await pauseAllDownloadTasks(store.progresses)
      return { paused: count, progresses: progressesSnapshot() }
    }
    case 'resumeAllDownloads': {
      // 一键恢复队列里全部已暂停的任务，返回成功数
      const store = useStore()
      const count = await resumeAllDownloadTasks(store.progresses)
      return { resumed: count, progresses: progressesSnapshot() }
    }
    default:
      throw new Error(`未知的action: ${action}`)
  }
}

/** 下载队列的当前快照(未完成任务优先，最多50条；自动化工具断言任务状态用) */
function progressesSnapshot(): JsonValue {
  const store = useStore()
  const entries = Array.from(store.progresses.entries())
  const uncompleted = entries.filter(([, progress]) => progress.state !== 'Completed')
  const picked = (uncompleted.length > 0 ? uncompleted : entries).slice(0, 50)
  return {
    uncompletedCount: uncompleted.length,
    pausedCount: Array.from(store.progresses.values()).filter((progress) => progress.state === 'Paused').length,
    failedCount: Array.from(store.progresses.values()).filter((progress) => progress.state === 'Failed').length,
    tasks: picked.map(([chapterId, progress]) => ({
      chapterId,
      state: progress.state,
      comicName: progress.comic.name,
      chapterTitle: progress.chapterInfo.chapterTitle,
      downloadedImgCount: progress.downloadedImgCount,
      totalImgCount: progress.totalImgCount,
    })),
  }
}

/** 本地库存搜索/排序的当前快照(getUiState与setDownloadedOrdering的返回都用它) */
async function downloadedSnapshot(): Promise<JsonValue> {
  const store = useStore()
  // 库存清单是打开库存分页时才加载的；自动化工具可能没开过这个分页，为空就先拉一次
  if (store.downloadedComics.length === 0) {
    store.downloadedComics = await commands.getDownloadedComics()
  }
  const ordering = downloadedOrderingState()
  const visible = visibleDownloadedComics(store.downloadedComics, ordering.search.value, ordering.sortMode.value)
  return {
    search: ordering.search.value,
    sortMode: ordering.sortMode.value,
    totalCount: store.downloadedComics.length,
    visibleCount: visible.length,
    visibleComics: visible.slice(0, 50).map((comic) => ({ id: comic.id, name: comic.name })),
  }
}

/** 章节排序/过滤的当前状态快照(getUiState与setChapterOrdering的返回都用它) */
function chapterOrderingSnapshot(chapterInfos: { chapterTitle: string }[]): JsonValue {
  const ordering = chapterOrderingState()
  const visible = orderChapters(
    chapterInfos as ChapterInfo[],
    ordering.sortMode.value,
    ordering.filterAbnormal.value,
    ordering.chapterType.value,
  )
  return {
    sortMode: ordering.sortMode.value,
    filterAbnormal: ordering.filterAbnormal.value,
    chapterType: ordering.chapterType.value,
    totalCount: chapterInfos.length,
    episodeCount: chapterInfos.filter((chapter) => !isVolumeChapterTitle(chapter.chapterTitle)).length,
    volumeCount: chapterInfos.filter((chapter) => isVolumeChapterTitle(chapter.chapterTitle)).length,
    visibleCount: visible.length,
    abnormalCount: chapterInfos.filter((chapter) => !isNormalChapterTitle(chapter.chapterTitle)).length,
  }
}

function requireString(args: Record<string, unknown>, field: string): string {
  const value = args[field]
  if (typeof value !== 'string') {
    throw new Error(`缺少字符串参数\`${field}\``)
  }
  return value
}
