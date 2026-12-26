/**
 * 本地API的前端桥：执行后端转发来的UI控制请求(切分页/开关对话框/读状态/搜索/选漫画/建下载任务)
 * 请求通过`AgentUiRequest`事件到达，执行结果用`agentUiResponse`命令回传
 * 各动作的说明见docs/agent-api.md
 *
 * 约定: 一个动作带多个参数时先把参数全部校验完再生效(校验失败不会改掉一半状态)；
 * 需要已打开会话/已选中漫画的动作，前置条件不满足时直接报错，不假装成功
 */
import { commands, events } from '../bindings.ts'
import type { ChapterInfo, Comic, JsonValue } from '../bindings.ts'
import { nextTick } from 'vue'
import type { CurrentTabName, ProgressesPaneTabName } from '../types.ts'
import { useStore } from '../store.ts'
import { JM_NATIVE_SOURCE_ID, useSourceStore } from '../source/sourceStore.ts'
import {
  ZOOM_MAX,
  ZOOM_MIN,
  useReaderStore,
  type ReaderDirection,
  type ReaderSpreadMode,
  type ReaderViewMode,
} from '../reader/readerStore.ts'
import { openDialogs, setDialogShowing } from './dialogRegistry.ts'
import {
  CHAPTER_SORT_MODES,
  CHAPTER_TYPE_FILTERS,
  chapterOrderingState,
  isChapterDownloadable,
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
} from '../panes/DownloadedPane/downloadedOrdering.ts'
import { pauseAllDownloadTasks, resumeAllDownloadTasks } from '../panes/ProgressesPane/batchOps.ts'
import { runBrowseSearch, searchState, type SearchMode } from '../panes/searchState.ts'
import { loadWeeklyInfo, refreshWeekly, weeklyState } from '../panes/weeklyState.ts'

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
const TAB_NAMES: readonly CurrentTabName[] = ['search', 'favorite', 'weekly', 'downloaded', 'chapter']
/** 旧分页名的兼容映射: `漫画源`分页已并入`搜索` */
const TAB_ALIASES: Readonly<Record<string, CurrentTabName>> = { source: 'search' }
/** 进度分页的名字(与`ProgressesPaneTabName`一致) */
const PROGRESSES_PANE_TAB_NAMES: readonly ProgressesPaneTabName[] = ['uncompleted', 'completed', 'export']
/** 快照里最多带多少条漫画/章节 */
const SNAPSHOT_LIMIT = 50
/** 快照里最多带多少个可下载的章节ID */
const DOWNLOADABLE_IDS_LIMIT = 20

// region 参数校验(全部是"校验失败就抛错"，调用方按顺序取值即自然做到先校验后生效)

function requireString(args: Record<string, unknown>, field: string): string {
  const value = args[field]
  if (typeof value !== 'string') {
    throw new Error(`缺少字符串参数\`${field}\``)
  }
  return value
}

function optionalString(args: Record<string, unknown>, field: string): string | undefined {
  const value = args[field]
  if (value === undefined || value === null) {
    return undefined
  }
  if (typeof value !== 'string') {
    throw new Error(`参数\`${field}\`必须是字符串`)
  }
  return value
}

function optionalBoolean(args: Record<string, unknown>, field: string): boolean | undefined {
  const value = args[field]
  if (value === undefined || value === null) {
    return undefined
  }
  if (typeof value !== 'boolean') {
    throw new Error(`参数\`${field}\`必须是布尔值`)
  }
  return value
}

function optionalInt(args: Record<string, unknown>, field: string, min: number): number | undefined {
  const value = args[field]
  if (value === undefined || value === null) {
    return undefined
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
    throw new Error(`参数\`${field}\`必须是不少于${min}的整数`)
  }
  return value
}

function optionalOneOf<T extends string>(args: Record<string, unknown>, field: string, allowed: readonly T[]): T | undefined {
  const value = args[field]
  if (value === undefined || value === null) {
    return undefined
  }
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new Error(`参数\`${field}\`必须是: ${allowed.join('/')}`)
  }
  return value as T
}

/** 参数是"数字数组"(章节ID列表) */
function optionalIdArray(args: Record<string, unknown>, field: string): number[] | undefined {
  const value = args[field]
  if (value === undefined || value === null) {
    return undefined
  }
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'number' && Number.isInteger(item))) {
    throw new Error(`参数\`${field}\`必须是整数数组`)
  }
  return value as number[]
}

/** 参数是"漫画ID"(字符串或数字)，省略时为undefined */
function optionalComicId(args: Record<string, unknown>, field: string): string | number | undefined {
  const value = args[field]
  if (value === undefined || value === null) {
    return undefined
  }
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new Error(`参数\`${field}\`必须是字符串或数字`)
  }
  return value
}

// endregion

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
      const sourceStore = useSourceStore()
      const search = searchState()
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
                sourceId: pickedComic.source?.sourceId ?? null,
              },
        chapterOrdering: chapterOrderingSnapshot(pickedComic?.chapterInfos ?? []),
        downloaded: await downloadedSnapshot(),
        progresses: progressesSnapshot(),
        reader: useReaderStore().snapshot(),
        browse: {
          sourceId: sourceStore.browseSourceId ?? null,
          searchKeyword: search.searchInput.value,
          searchPage: search.searchPage.value,
          searchResultCount: sourceStore.browseSourceIsJm ? (store.searchResult?.content.length ?? 0) : sourceStore.browseComics.length,
          weeklyList: sourceStore.browseSnapshot(),
        },
      }
    }
    case 'switchTab': {
      const rawName = requireString(parsed, 'name')
      const name = TAB_ALIASES[rawName] ?? rawName
      if (!TAB_NAMES.includes(name as CurrentTabName)) {
        throw new Error(`未知的分页: ${rawName}(可选: ${TAB_NAMES.join('/')})`)
      }
      useStore().currentTabName = name as CurrentTabName
      return { currentTabName: name }
    }
    case 'setProgressesPaneTab': {
      const name = optionalOneOf(parsed, 'name', PROGRESSES_PANE_TAB_NAMES)
      if (name === undefined) {
        throw new Error(`缺少参数\`name\`(可选: ${PROGRESSES_PANE_TAB_NAMES.join('/')})`)
      }
      useStore().progressesPaneTabName = name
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
      const search = searchState()
      return {
        sources: sourceStore.sources.map((source) => ({
          id: source.id,
          name: source.name,
          enabled: source.enabled,
          builtin: source.builtin ?? false,
          /** 内置漫画源有没有被用户改过(有覆盖文件) */
          modified: source.modified ?? false,
        })),
        // `currentSourceId`/`comics`/`searching`是旧字段名，现在指向搜索分页(漫画源分页已并入搜索)的状态
        currentSourceId: sourceStore.browseSourceId ?? null,
        comics: browseComicsSnapshot().slice(0, SNAPSHOT_LIMIT),
        searching: sourceStore.browseSearching,
        browse: {
          ...sourceStore.browseSnapshot(),
          searchKeyword: search.searchInput.value,
          searchPage: search.searchPage.value,
          searchResultCount: sourceStore.browseSourceIsJm
            ? (useStore().searchResult?.content.length ?? 0)
            : sourceStore.browseComics.length,
          searchResult: browseComicsSnapshot().slice(0, SNAPSHOT_LIMIT),
        },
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
    case 'browseSearch': {
      // 在搜索分页当前的漫画源里搜索(等价于在搜索框里输入关键词回车):
      // `{keyword}`必填，`{page}`默认1，`{mode}`=keyword/author，`{sort}`仅内置JM有效
      const keyword = requireString(parsed, 'keyword')
      const page = optionalInt(parsed, 'page', 1) ?? 1
      const mode = optionalOneOf<SearchMode>(parsed, 'mode', ['keyword', 'author']) ?? 'keyword'
      const sort = optionalOneOf(parsed, 'sort', ['Latest', 'View', 'Picture', 'Like']) ?? 'Latest'
      const result = await runBrowseSearch(keyword, page, mode, sort)
      if (!result.ok) {
        throw new Error(result.error ?? '搜索失败')
      }
      // 等一个tick让搜索分页的输入框/页码同步过来
      await nextTick()
      return {
        sourceId: result.sourceId,
        keyword: keyword.trim(),
        mode,
        page,
        total: result.total,
        hasMore: result.hasMore,
        count: result.comics.length,
        comics: result.comics.slice(0, SNAPSHOT_LIMIT),
        // 内置JM搜到一本漫画的ID/链接时会直接打开它
        pickedComicId: result.picked === undefined ? null : result.picked.id,
      }
    }
    case 'browseWeekly': {
      // 内置JM的每周必看: `{categoryId}`=期数，`{typeId}`=标签，都省略即按当前选中的刷新
      const sourceStore = useSourceStore()
      if (!sourceStore.browseSourceIsJm) {
        throw new Error(`每周必看的分类只有内置JM才有(当前浏览的漫画源是${sourceStore.browseSourceId ?? '未选择'})`)
      }
      const categoryId = optionalString(parsed, 'categoryId')
      const typeId = optionalString(parsed, 'typeId')
      await loadWeeklyInfo()
      const { weeklyInfo, weeklyError, selectedCategoryId, currentWeeklyTypeId } = weeklyState()
      const info = weeklyInfo.value
      if (info === undefined) {
        throw new Error(`取每周必看的分类失败: ${weeklyError.value ?? '未知原因'}`)
      }
      if (categoryId !== undefined && !info.categories.some((category) => category.id === categoryId)) {
        throw new Error(`未知的分类\`${categoryId}\`(可选: ${info.categories.map((category) => category.id).join('/')})`)
      }
      if (typeId !== undefined && !info.type.some((type) => type.id === typeId)) {
        throw new Error(`未知的标签\`${typeId}\`(可选: ${info.type.map((type) => type.id).join('/')})`)
      }
      if (categoryId !== undefined) {
        selectedCategoryId.value = categoryId
      }
      if (typeId !== undefined) {
        currentWeeklyTypeId.value = typeId
      }
      const result = await refreshWeekly()
      if (!result.ok) {
        throw new Error(result.error ?? '取每周必看失败')
      }
      const list = useStore().getWeeklyResult?.list ?? []
      return {
        categories: info.categories.map((category) => ({ id: category.id, time: category.time })),
        types: info.type.map((type) => ({ id: type.id, title: type.title })),
        categoryId: selectedCategoryId.value,
        typeId: currentWeeklyTypeId.value,
        count: list.length,
        comics: list.slice(0, SNAPSHOT_LIMIT).map((comic) => ({ id: String(comic.id), title: comic.name })),
      }
    }
    case 'browseList': {
      // 自定义漫画源的清单(每周必看分页): `{listId}`切清单，`{filters: {键: 值}}`改筛选，
      // `{page}`翻页。都不给即按当前清单刷新第一页
      const sourceStore = useSourceStore()
      const source = sourceStore.browseSource
      if (sourceStore.browseSourceIsJm || source === undefined) {
        throw new Error(`清单只有自定义漫画源才有(当前浏览的漫画源是${sourceStore.browseSourceId ?? '未选择'})`)
      }
      const listId = optionalString(parsed, 'listId')
      const page = optionalInt(parsed, 'page', 1) ?? 1
      const filtersValue = parsed['filters']
      if (filtersValue !== undefined && filtersValue !== null && typeof filtersValue !== 'object') {
        throw new Error('参数`filters`必须是{键: 值}的对象')
      }
      const filterChanges: Record<string, string> = {}
      for (const [key, value] of Object.entries((filtersValue ?? {}) as Record<string, unknown>)) {
        if (typeof value !== 'string') {
          throw new Error(`参数\`filters.${key}\`必须是字符串`)
        }
        filterChanges[key] = value
      }
      // 清单定义可能还没载入(每周必看分页没打开过)
      if (!sourceStore.browseListsLoaded) {
        await sourceStore.loadBrowseLists()
      }
      const lists = sourceStore.browseLists
      if (listId !== undefined && !lists.some((list) => list.id === listId)) {
        throw new Error(`未知的清单\`${listId}\`(可选: ${lists.map((list) => list.id).join('/')})`)
      }
      if (sourceStore.browseSourceId !== source.id) {
        throw new Error('载入清单期间漫画源被切换了，请重试')
      }
      const outcome =
        listId !== undefined && listId !== sourceStore.browseListId
          ? await sourceStore.selectBrowseList(listId, page)
          : await applyListFilters(filterChanges, page)
      if (outcome !== undefined && !outcome.ok) {
        throw new Error(outcome.error)
      }
      return {
        ...sourceStore.browseSnapshot(),
        count: sourceStore.browseListComics.length,
        comics: sourceStore.browseListComics.slice(0, SNAPSHOT_LIMIT).map((comic) => ({ id: comic.id, title: comic.title })),
      }
    }
    case 'pickBrowseComic': {
      // 从浏览结果(搜索/清单/每周必看)里打开一本漫画到章节详情(等价于点卡片): `{comicId}`省略取结果里的第一本
      const store = useStore()
      const sourceStore = useSourceStore()
      const comicIdValue = optionalComicId(parsed, 'comicId')
      const comicId = comicIdValue === undefined ? undefined : String(comicIdValue)

      if (sourceStore.browseSourceIsJm) {
        const candidates = [...(store.searchResult?.content ?? []), ...(store.getWeeklyResult?.list ?? [])]
        const hit = candidates.find((comic) => comicId === undefined || String(comic.id) === comicId)
        if (hit === undefined) {
          throw new Error(comicId === undefined ? '内置JM的浏览结果为空，先browseSearch或browseWeekly' : `浏览结果中找不到ID为${comicId}的漫画`)
        }
        const result = await commands.getComic(hit.id)
        if (result.status === 'error') {
          throw new Error(`${result.error.err_title}: ${result.error.message}`)
        }
        store.openChapterDetail(result.data)
        return pickedComicSnapshot(result.data)
      }

      const source = sourceStore.browseSource
      if (source === undefined) {
        throw new Error(`当前没有选中自定义漫画源(${sourceStore.browseSourceId ?? '未选择'})`)
      }
      const hit = browseComicsSnapshot().find((comic) => comicId === undefined || comic.id === comicId)
      if (hit === undefined) {
        throw new Error(comicId === undefined ? '浏览结果为空，先browseSearch或browseList' : `浏览结果中找不到ID为${comicId}的漫画`)
      }
      const summary = findBrowseSummary(source.id, hit.id)
      if (summary === undefined) {
        throw new Error(`漫画\`${hit.title}\`的条目已不在浏览结果里，请重新搜索`)
      }
      const outcome = await sourceStore.pickComic(source, summary)
      if (!outcome.ok) {
        throw new Error(outcome.error)
      }
      await nextTick()
      return pickedComicSnapshot(outcome.data)
    }
    case 'setChapterOrdering': {
      // 改章节列表的排序/过滤，下载与导出面板共用这份设置
      const sortMode = optionalOneOf(parsed, 'sortMode', CHAPTER_SORT_MODES)
      const filterAbnormal = optionalBoolean(parsed, 'filterAbnormal')
      const chapterType = optionalOneOf(parsed, 'chapterType', CHAPTER_TYPE_FILTERS)
      const ordering = chapterOrderingState()
      if (sortMode !== undefined) {
        ordering.sortMode.value = sortMode
      }
      if (filterAbnormal !== undefined) {
        ordering.filterAbnormal.value = filterAbnormal
      }
      if (chapterType !== undefined) {
        ordering.chapterType.value = chapterType
      }
      return chapterOrderingSnapshot(useStore().pickedComic?.chapterInfos ?? [])
    }
    case 'setDownloadedOrdering': {
      // 改本地库存的搜索/排序，DownloadedPane的搜索框与排序下拉是同一份状态
      const search = optionalString(parsed, 'search')
      const sortMode = optionalOneOf(parsed, 'sortMode', DOWNLOADED_SORT_MODES)
      const ordering = downloadedOrderingState()
      if (search !== undefined) {
        ordering.search.value = search
      }
      if (sortMode !== undefined) {
        ordering.sortMode.value = sortMode
      }
      return await downloadedSnapshot()
    }
    case 'pickDownloadedComic': {
      // 从本地库存打开一本漫画到章节详情(等价于点击库存卡片)，comicId省略时取第一本
      const comic = await findDownloadedComic(optionalComicId(parsed, 'comicId'))
      useStore().openChapterDetail(comic)
      return pickedComicSnapshot(comic)
    }
    case 'requestDeleteComic': {
      // 打开「删除漫画」确认框(等价于点库存卡片的删除按钮)，comicId省略时取第一本
      const comic = await findDownloadedComic(optionalComicId(parsed, 'comicId'))
      const store = useStore()
      store.comicPendingDelete = comic
      store.comicDeleteConfirmShowing = true
      // defineModel的值要等父组件重渲染才同步回来，等一个tick再回报对话框状态
      await nextTick()
      return { ...pickedComicSnapshot(comic), openDialogs: openDialogs() }
    }
    case 'downloadPickedChapters': {
      // 给章节详情里当前漫画创建下载任务(等价于勾选章节后点下载):
      // `{chapterIds}`省略=当前列表里所有还能下载的章节(已下载/已在队列里的自动跳过)
      const comic = useStore().pickedComic
      if (comic === undefined) {
        throw new Error('没有打开的漫画，先pickDownloadedComic或pickBrowseComic')
      }
      const requested = optionalIdArray(parsed, 'chapterIds')
      if (requested !== undefined) {
        const known = new Set(comic.chapterInfos.map((chapter) => chapter.chapterId))
        const unknown = requested.filter((chapterId) => !known.has(chapterId))
        if (unknown.length > 0) {
          throw new Error(`这本漫画里没有这些章节ID: ${unknown.join(',')}`)
        }
      }
      const chapterIds = requested ?? downloadableChapterIds()
      if (chapterIds.length === 0) {
        throw new Error('没有需要下载的章节(都已下载或已在队列里)')
      }

      // 自定义漫画源的章节要先用extractor解析出图片链接，JM直接批量建任务
      let created = chapterIds.length
      let failed = 0
      if (comic.source != null) {
        const result = await useSourceStore().downloadChapters(comic, chapterIds, (text) => void commands.sourceLog('agent-bridge', 'error', text))
        created = result.succeeded
        failed = result.failed
      } else {
        try {
          await commands.createDownloadTasks(comic, chapterIds)
        } catch (error) {
          throw new Error(`创建下载任务失败: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      return {
        ...pickedComicSnapshot(comic),
        chapterIds,
        created,
        failed,
        progresses: progressesSnapshot(),
      }
    }
    case 'openReader': {
      // 打开阅读器：`{comicId}`读本地库存的整本漫画(省略取第一本)，`{path}`读文件夹/CBZ/PDF
      // `newestFirst`=true时章节按新到旧排(只影响漫画会话)
      const newestFirst = optionalBoolean(parsed, 'newestFirst')
      const path = optionalString(parsed, 'path')
      const comicIdValue = optionalComicId(parsed, 'comicId')
      const readerStore = useReaderStore()
      if (newestFirst !== undefined) {
        readerStore.settings.newestFirst = newestFirst
      }
      if (path !== undefined && path !== '') {
        const error = await readerStore.openPath(path)
        if (error !== undefined) {
          throw new Error(error)
        }
        await nextTick()
        return readerStore.snapshot()
      }
      const comic = await findDownloadedComic(comicIdValue)
      const error = await readerStore.openComic(comic)
      if (error !== undefined) {
        throw new Error(error)
      }
      await nextTick()
      return readerStore.snapshot()
    }
    case 'closeReader': {
      useReaderStore().close()
      await nextTick()
      return { openDialogs: openDialogs() }
    }
    case 'readerGoto': {
      // 跳页(不做翻页动画)：`{page}`是0基页面下标，`{chapterIndex}`跳章节开头
      const page = optionalInt(parsed, 'page', 0)
      const chapterIndex = optionalInt(parsed, 'chapterIndex', 0)
      const readerStore = requireReaderSession()
      if (page !== undefined) {
        readerStore.goToPage(page)
      }
      if (chapterIndex !== undefined) {
        readerStore.goToChapter(chapterIndex)
      }
      return readerStore.snapshot()
    }
    case 'readerSet': {
      // 改阅读设置：direction ∈ rtl/ltr，spread ∈ auto/single/double，mode ∈ paged/continuous，
      // animation/newestFirst/autoHide是布尔值，zoom是缩放倍率(1=适配窗口，范围见ZOOM_MIN~ZOOM_MAX)。
      // newestFirst只对漫画会话生效，切换时会重开会话并保留当前章节
      const direction = optionalOneOf<ReaderDirection>(parsed, 'direction', ['rtl', 'ltr'])
      const spread = optionalOneOf<ReaderSpreadMode>(parsed, 'spread', ['auto', 'single', 'double'])
      const mode = optionalOneOf<ReaderViewMode>(parsed, 'mode', ['paged', 'continuous'])
      const animation = optionalBoolean(parsed, 'animation')
      const newestFirst = optionalBoolean(parsed, 'newestFirst')
      const autoHide = optionalBoolean(parsed, 'autoHide')
      const zoomValue = parsed['zoom']
      if (zoomValue !== undefined && zoomValue !== null) {
        if (typeof zoomValue !== 'number' || !Number.isFinite(zoomValue) || zoomValue < ZOOM_MIN || zoomValue > ZOOM_MAX) {
          throw new Error(`参数\`zoom\`必须是${ZOOM_MIN}~${ZOOM_MAX}的数字(1=适配窗口)`)
        }
      }
      const readerStore = useReaderStore()
      if (direction !== undefined) {
        readerStore.settings.direction = direction
      }
      if (spread !== undefined) {
        readerStore.settings.spread = spread
      }
      if (mode !== undefined) {
        readerStore.settings.mode = mode
      }
      if (animation !== undefined) {
        readerStore.settings.animation = animation
      }
      if (autoHide !== undefined) {
        readerStore.settings.autoHide = autoHide
      }
      if (newestFirst !== undefined) {
        await readerStore.setChapterSort(newestFirst)
      }
      if (typeof zoomValue === 'number') {
        readerStore.setZoom(zoomValue)
      }
      return readerStore.snapshot()
    }
    case 'pauseAllDownloads': {
      // 一键暂停队列里全部可暂停的任务(Pending/Downloading)，返回成功数
      const count = await pauseAllDownloadTasks(useStore().progresses)
      return { paused: count, progresses: progressesSnapshot() }
    }
    case 'resumeAllDownloads': {
      // 一键恢复队列里全部已暂停的任务，返回成功数
      const count = await resumeAllDownloadTasks(useStore().progresses)
      return { resumed: count, progresses: progressesSnapshot() }
    }
    default:
      throw new Error(`未知的action: ${action}`)
  }
}

/** 阅读器当前打开的会话(没打开就报错: 跳页对没有会话的阅读器没有意义) */
function requireReaderSession() {
  const readerStore = useReaderStore()
  if (readerStore.session === undefined) {
    throw new Error('阅读器没有打开的会话，先openReader')
  }
  return readerStore
}

/** 队列里未完成的章节ID(已下载/已排队的章节不该再建任务) */
function activeChapterIds(): Set<number> {
  return new Set(
    [...useStore().progresses.entries()].filter(([, progress]) => progress.state !== 'Completed').map(([chapterId]) => chapterId),
  )
}

function currentOrdering(): [ChapterSortMode, boolean, ChapterTypeFilter] {
  const ordering = chapterOrderingState()
  return [ordering.sortMode.value, ordering.filterAbnormal.value, ordering.chapterType.value]
}

/** 当前打开的漫画还能下载的章节ID(已下载/已在队列里的不算)，按列表顺序 */
function downloadableChapterIds(): number[] {
  const comic = useStore().pickedComic
  if (comic === undefined) {
    return []
  }
  const queue = activeChapterIds()
  return orderChapters(comic.chapterInfos, ...currentOrdering())
    .filter((chapter) => isChapterDownloadable(chapter, queue))
    .map((chapter) => chapter.chapterId)
}

/** 改清单的筛选并载入某一页 */
async function applyListFilters(filterChanges: Record<string, string>, page: number) {
  const sourceStore = useSourceStore()
  const list = sourceStore.browseList
  if (list !== undefined) {
    const keys = new Set((list.filters ?? []).map((filter) => filter.key))
    for (const key of Object.keys(filterChanges)) {
      if (!keys.has(key)) {
        throw new Error(`清单\`${list.id}\`没有筛选项\`${key}\`(可选: ${[...keys].join('/') || '无'})`)
      }
    }
  }
  // 多个筛选一起改时只重新载入一次
  sourceStore.browseListFilters = { ...sourceStore.browseListFilters, ...filterChanges }
  return sourceStore.fetchBrowseListPage(page)
}

/** 打开的漫画的摘要(type alias才能赋给`JsonValue`) */
type PickedComicSnapshot = {
  pickedComicId: number
  name: string
  sourceId: string | null
  totalChapters: number
  downloadedChapters: number
  /** 还能下载的章节ID(按列表顺序，最多20个)，自动化工具挑章节用 */
  downloadableChapterIds: number[]
}

function pickedComicSnapshot(comic: Comic): PickedComicSnapshot {
  return {
    pickedComicId: comic.id,
    name: comic.name,
    sourceId: comic.source?.sourceId ?? null,
    totalChapters: comic.chapterInfos.length,
    downloadedChapters: comic.chapterInfos.filter((chapter) => chapter.isDownloaded === true).length,
    downloadableChapterIds: downloadableChapterIds().slice(0, DOWNLOADABLE_IDS_LIMIT),
  }
}

/** 自定义漫画源当前的浏览结果(搜索结果+清单内容)，去重 */
function browseComicsSnapshot(): Array<{ id: string; title: string }> {
  const sourceStore = useSourceStore()
  const seen = new Set<string>()
  const result: Array<{ id: string; title: string }> = []
  for (const comic of [...sourceStore.browseComics, ...sourceStore.browseListComics]) {
    if (!seen.has(comic.id)) {
      seen.add(comic.id)
      result.push({ id: comic.id, title: comic.title })
    }
  }
  return result
}

/** 按ID找回浏览结果里的漫画条目(搜索结果、清单内容、本地收藏) */
function findBrowseSummary(sourceId: string, comicId: string) {
  const sourceStore = useSourceStore()
  const inResults = [...sourceStore.browseComics, ...sourceStore.browseListComics].find((comic) => comic.id === comicId)
  if (inResults !== undefined) {
    return inResults
  }
  const favorite = sourceStore.favorites.find((item) => item.sourceId === sourceId && item.comicId === comicId)
  return favorite === undefined ? undefined : { id: favorite.comicId, title: favorite.title, author: favorite.author ?? undefined }
}

/** 本地库存里的一本漫画(comicId省略时取第一本)，找不到就报错 */
async function findDownloadedComic(comicIdValue: string | number | undefined): Promise<Comic> {
  const store = useStore()
  // 库存清单是打开库存分页时才加载的；自动化工具可能没开过这个分页，为空就先拉一次
  if (store.downloadedComics.length === 0) {
    store.downloadedComics = await commands.getDownloadedComics()
  }
  const comic = store.downloadedComics.find((candidate) => comicIdValue === undefined || candidate.id === comicIdValue)
  if (comic === undefined) {
    throw new Error(comicIdValue === undefined ? '本地库存为空，没有可用的漫画' : `本地库存中找不到ID为${String(comicIdValue)}的漫画`)
  }
  return comic
}

/** 下载队列的当前快照(未完成任务优先，最多50条；自动化工具断言任务状态用) */
function progressesSnapshot(): JsonValue {
  const store = useStore()
  const entries = Array.from(store.progresses.entries())
  const uncompleted = entries.filter(([, progress]) => progress.state !== 'Completed')
  const picked = (uncompleted.length > 0 ? uncompleted : entries).slice(0, SNAPSHOT_LIMIT)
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
    visibleComics: visible.slice(0, SNAPSHOT_LIMIT).map((comic) => ({ id: comic.id, name: comic.name })),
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
