/**
 * 阅读器的全局状态：会话信息、当前页、页面尺寸、翻页设置(持久化到localStorage)
 * 翻页动画与布局在`ReaderOverlay.vue`里，这里只管数据
 */
import { computed, reactive, ref, watch } from 'vue'
import { defineStore } from 'pinia'
import { commands } from '../bindings.ts'
import type { ReaderSessionInfo } from '../bindings.ts'
import { computeSpreads, spreadIndexForPage, type PageDim } from './spread.ts'
import { orderChapters } from '../panes/ChapterPane/chapterOrdering.ts'
import { disposePdf, loadPdfInfo, renderPdfPage } from './pdf.ts'

export type ReaderDirection = 'rtl' | 'ltr'
export type ReaderSpreadMode = 'auto' | 'single' | 'double'
/** 阅读模式: paged=翻页，continuous=条漫垂直连续滚动 */
export type ReaderViewMode = 'paged' | 'continuous'

export interface ReaderSettings {
  /** 日漫=rtl(往左翻)，欧美=ltr(往右翻) */
  direction: ReaderDirection
  /** auto=窗口横向时用双页，single=单页，double=双页 */
  spread: ReaderSpreadMode
  /** 翻页时播放3D书页动画 */
  animation: boolean
  /** 章节排序：true=新到旧(最新章节先读)，false=旧到新 */
  newestFirst: boolean
  /** 几秒没有操作就自动隐藏工具栏(动一下鼠标就回来)，关闭按钮始终可见 */
  autoHide: boolean
  /** paged=翻页(默认)，continuous=条漫垂直连续滚动 */
  mode: ReaderViewMode
}

const SETTINGS_KEY = 'reader.settings.v1'

function loadSettings(): ReaderSettings {
  const fallback: ReaderSettings = {
    direction: 'rtl',
    spread: 'auto',
    animation: true,
    newestFirst: false,
    autoHide: true,
    mode: 'paged',
  }
  try {
    const raw = localStorage.getItem(SETTINGS_KEY)
    if (raw === null) {
      return fallback
    }
    const parsed = JSON.parse(raw) as Partial<ReaderSettings>
    return {
      direction: parsed.direction === 'ltr' ? 'ltr' : 'rtl',
      spread: parsed.spread === 'single' || parsed.spread === 'double' ? parsed.spread : 'auto',
      animation: parsed.animation !== false,
      newestFirst: parsed.newestFirst === true,
      autoHide: parsed.autoHide !== false,
      mode: parsed.mode === 'continuous' ? 'continuous' : 'paged',
    }
  } catch {
    return fallback
  }
}

/** `reader://`协议URL。macOS的WKWebView走`reader://localhost/...`，其余平台走`http://reader.localhost/...` */
export function readerSchemeUrl(token: string, suffix: string): string {
  const isMac = navigator.userAgent.includes('Macintosh')
  const origin = isMac ? 'reader://localhost' : 'http://reader.localhost'
  return `${origin}/${token}${suffix}`
}

/** 缩放范围与单步倍率(快捷键每次×ZOOM_STEP) */
export const ZOOM_MIN = 0.5
export const ZOOM_MAX = 4
export const ZOOM_STEP = 1.25

const PROGRESS_KEY = 'reader.progress.v1'

/** 某本漫画/某个文件的阅读进度(上次看到的页) */
interface ReaderProgress {
  pageIndex: number
  /** 记录时的章节下标(仅展示用，恢复靠pageIndex) */
  chapterIndex: number
  updatedAt: number
}

function loadProgressMap(): Map<string, ReaderProgress> {
  const map = new Map<string, ReaderProgress>()
  try {
    const raw = localStorage.getItem(PROGRESS_KEY)
    if (raw !== null) {
      const parsed = JSON.parse(raw) as Record<string, ReaderProgress>
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value?.pageIndex === 'number' && value.pageIndex >= 0) {
          map.set(key, value)
        }
      }
    }
  } catch {
    // 进度读不出来就当没有，不影响打开
  }
  return map
}

function saveProgressValue(key: string, progress: ReaderProgress): void {
  try {
    const map = loadProgressMap()
    map.set(key, progress)
    const plain: Record<string, ReaderProgress> = {}
    for (const [entryKey, entryValue] of map) {
      plain[entryKey] = entryValue
    }
    localStorage.setItem(PROGRESS_KEY, JSON.stringify(plain))
  } catch {
    // localStorage不可用就放弃持久化，不影响使用
  }
}

export const useReaderStore = defineStore('reader', () => {
  const showing = ref<boolean>(false)
  const session = ref<ReaderSessionInfo>()
  /** 当前显示的页面下标(跨页里最小的那页) */
  const pageIndex = ref<number>(0)
  /** 章节排序的来源漫画(只有通过`openComic`打开的会话才有，切章节排序时用它重开会话) */
  const currentComic = ref<import('../bindings.ts').Comic>()
  /** 已量到的页面尺寸(图片加载后/PDF渲染后回填) */
  const dims = reactive(new Map<number, PageDim>())
  /** PDF页面渲染后的blob URL */
  const pdfUrls = reactive(new Map<number, string>())
  /** 打开失败/页面渲染失败的提示 */
  const errorMessage = ref<string>()
  /** 打开中(PDF解析整档时的等待) */
  const loading = ref<boolean>(false)
  /** 窗口宽高比，由overlay的ResizeObserver回填，auto双页模式靠它判断 */
  const viewportAspect = ref<number>(1.6)
  /** 缩放倍率(1=适配窗口)，`+`/`-`/`0`快捷键与ctrl+滚轮调它；会话内记住，不持久化 */
  const zoom = ref<number>(1)
  /** 阅读进度的key：漫画会话是`comic:{id}`，文件夹/CBZ/PDF是`path:{绝对路径}`(见openComic/openPath) */
  const progressKey = ref<string>()
  /** 本次会话恢复自哪一页(null=从头开始)，snapshot给自动化工具断言用 */
  const resumedPageIndex = ref<number>()
  const settings = reactive<ReaderSettings>(loadSettings())

  watch(
    settings,
    () => {
      try {
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings))
      } catch {
        // localStorage不可用就放弃持久化，不影响使用
      }
    },
    { deep: true },
  )

  // 翻页/跳页时实时记住阅读进度，下次打开自动跳回
  watch(pageIndex, () => {
    saveProgress()
  })

  /** PDF的页数后端不知道，由前端pdf.js解析后回填 */
  const pdfPageCount = ref<number>(0)

  const pageCount = computed<number>(() => {
    if (session.value === undefined) {
      return 0
    }
    return session.value.kind === 'pdf' ? pdfPageCount.value : session.value.pageCount
  })

  /** 实际生效的双页开关(auto时看窗口形状) */
  const doubleEffective = computed<boolean>(() => {
    if (settings.spread === 'single') {
      return false
    }
    if (settings.spread === 'double') {
      return true
    }
    return viewportAspect.value >= 1.05
  })

  const spreads = computed(() =>
    computeSpreads(pageCount.value, dims, { double: doubleEffective.value, coverAlone: true }),
  )
  const spreadIndex = computed<number>(() => spreadIndexForPage(spreads.value, pageIndex.value))
  const currentSpread = computed(() => spreads.value[spreadIndex.value])

  /** 当前页落在第几个章节(文件夹/单档案会话只有一个章节) */
  const chapterIndex = computed<number>(() => {
    const chapters = session.value?.chapters ?? []
    let found = 0
    for (let index = 0; index < chapters.length; index += 1) {
      if (chapters[index].pageStart <= pageIndex.value) {
        found = index
      } else {
        break
      }
    }
    return found
  })

  /** 是否还有上一章/下一章(章节銜接按钮与章末提示的可用性) */
  const hasPrevChapter = computed<boolean>(() => chapterIndex.value > 0)
  const hasNextChapter = computed<boolean>(() => {
    const chapters = session.value?.chapters ?? []
    return chapterIndex.value < chapters.length - 1
  })
  /** 下一章标题(章末提示条显示用)，没有下一章为null */
  const nextChapterTitle = computed<string | null>(() => {
    const chapter = session.value?.chapters[chapterIndex.value + 1]
    return chapter?.title ?? null
  })

  /** 页面图片的协议URL(文件夹与CBZ会话)；PDF页面用渲染后的blob URL */
  function pageUrl(pageIdx: number): string | undefined {
    if (session.value === undefined) {
      return undefined
    }
    if (session.value.kind === 'pdf') {
      return pdfUrls.get(pageIdx)
    }
    return readerSchemeUrl(session.value.token, `/${pageIdx}`)
  }

  function pageDim(pageIdx: number): PageDim | undefined {
    return dims.get(pageIdx)
  }

  /** PDF整档走`/{token}/file` */
  function pdfFileUrl(): string {
    return readerSchemeUrl(session.value?.token ?? '', '/file')
  }

  /** 关掉旧会话(zip句柄/PDF文档/blob都要回收) */
  function disposeSession(token: string): void {
    disposePdf(token)
    void commands.readerClose(token)
  }

  /** 设置缩放倍率(1=适配窗口)，夹在[ZOOM_MIN, ZOOM_MAX]内 */
  function setZoom(value: number): void {
    zoom.value = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, value))
  }

  /** 把当前页记到localStorage(记住上次看到哪)，key没定(会话还没开)就不记 */
  function saveProgress(): void {
    const key = progressKey.value
    if (key === undefined || session.value === undefined) {
      return
    }
    saveProgressValue(key, { pageIndex: pageIndex.value, chapterIndex: chapterIndex.value, updatedAt: Date.now() })
  }

  /** 查某本漫画/文件的已存进度页码 */
  function loadProgressPage(key: string): number | undefined {
    return loadProgressMap().get(key)?.pageIndex
  }

  function clearPageState(): void {
    dims.clear()
    pdfUrls.clear()
    pendingImages.clear()
    errorMessage.value = undefined
    pdfPageCount.value = 0
  }

  /** 开会话；`resume`=true(默认)时自动跳回上次看到的页(记住阅读进度) */
  async function startSession(info: ReaderSessionInfo, resume = true): Promise<void> {
    if (session.value !== undefined) {
      disposeSession(session.value.token)
    }
    session.value = info
    showing.value = true
    pageIndex.value = 0
    zoom.value = 1
    resumedPageIndex.value = undefined
    clearPageState()
    let savedPage: number | undefined
    if (resume && progressKey.value !== undefined) {
      const key = progressKey.value
      // PDF的页数要等pdf.js解析完才知道，先把进度页记住，解析后再跳
      const limit = info.kind === 'pdf' ? Number.POSITIVE_INFINITY : pageCount.value - 1
      const saved = loadProgressPage(key)
      if (saved !== undefined && saved > 0) {
        savedPage = Math.min(saved, limit)
      }
    }
    if (info.kind === 'pdf') {
      // PDF要先把整档交给pdf.js解析，拿到页数才能显示
      loading.value = true
      try {
        const { pageCount: count } = await loadPdfInfo(info.token, pdfFileUrl())
        pdfPageCount.value = count
        if (savedPage !== undefined) {
          savedPage = Math.min(savedPage, count - 1)
        }
      } catch (error) {
        errorMessage.value = error instanceof Error ? error.message : String(error)
      } finally {
        loading.value = false
      }
    }
    if (savedPage !== undefined && savedPage > 0) {
      pageIndex.value = savedPage
      resumedPageIndex.value = savedPage
    }
    void ensurePage(pageIndex.value)
    preloadAround(pageIndex.value)
  }

  /** 前瞻预载窗口: 当前页之后的页提前预热缓存，翻页不用等网络(Mihon/Kavita的标准做法) */
  const PRELOAD_AHEAD = 4

  function preloadAround(pageIdx: number): void {
    for (let offset = 1; offset <= PRELOAD_AHEAD; offset++) {
      void ensurePage(pageIdx + offset)
    }
  }

  /** 打开一本已下载的漫画(所有已下载章节连续阅读)，返回失败时的提示文案 */
  async function openComic(comic: import('../bindings.ts').Comic, opts?: { resume?: boolean }): Promise<string | undefined> {
    // 进度按漫画ID记(重命名/换下载目录也能接上)
    progressKey.value = `comic:${comic.id}`
    // 章节顺序复用章节详情面板的编号排序规则(旧到新=编号升序，新到旧=编号降序)，
    // 不借用过滤(阅读器要全部已下载章节，包括番外)
    const sortMode = settings.newestFirst ? 'numberDesc' : 'numberAsc'
    const ordered = orderChapters(comic.chapterInfos, sortMode, false, 'all')
    const chapterIds = ordered.map((chapter) => chapter.chapterId)
    const result = await commands.readerOpenComic(comic, chapterIds)
    if (result.status === 'error') {
      return `${result.error.err_title}：${result.error.message}`
    }
    currentComic.value = comic
    await startSession(result.data, opts?.resume !== false)
    return undefined
  }

  /** 打开漫画并直接跳到指定章节(须已下载)，章节列表里点已下载话直接读 */
  async function openComicAtChapter(
    comic: import('../bindings.ts').Comic,
    chapterId: number,
  ): Promise<string | undefined> {
    // 排序规则要与openComic内部一致，否则跳错章节
    const sortMode = settings.newestFirst ? 'numberDesc' : 'numberAsc'
    const ordered = orderChapters(comic.chapterInfos, sortMode, false, 'all')
    const error = await openComic(comic)
    if (error !== undefined) {
      return error
    }
    const index = ordered.findIndex((chapter) => chapter.chapterId === chapterId)
    if (index >= 0) {
      goToChapter(index)
    }
    return undefined
  }

  /** 打开文件夹/CBZ/PDF，返回失败时的提示文案 */
  async function openPath(path: string): Promise<string | undefined> {
    currentComic.value = undefined
    progressKey.value = `path:${path}`
    const result = await commands.readerOpenPath(path)
    if (result.status === 'error') {
      return `${result.error.err_title}：${result.error.message}`
    }
    await startSession(result.data)
    return undefined
  }

  function close(): void {
    showing.value = false
    // 关之前把最后位置记下来(平时翻页时已实时记，这是兜底)
    saveProgress()
    if (session.value !== undefined) {
      disposeSession(session.value.token)
      session.value = undefined
    }
    currentComic.value = undefined
    progressKey.value = undefined
    clearPageState()
  }

  /** 直接跳页(不做翻页动画) */
  function goToPage(pageIdx: number): void {
    const clamped = Math.max(0, Math.min(pageIdx, pageCount.value - 1))
    if (clamped < 0) {
      return
    }
    pageIndex.value = clamped
    void ensurePage(clamped)
    // 预载是fire-and-forget且去重(pendingImages)，快速连续翻页不会取消也不会重复加载
    preloadAround(clamped)
  }

  /** 跳到某个跨页(显示该跨页的第一页) */
  function goToSpread(targetSpreadIndex: number): void {
    const spread = spreads.value[targetSpreadIndex]
    if (spread !== undefined) {
      goToPage(spread.pages[0])
    }
  }

  /** 跳到某个章节的开头 */
  function goToChapter(targetChapterIndex: number): void {
    const chapter = session.value?.chapters[targetChapterIndex]
    if (chapter !== undefined) {
      goToPage(chapter.pageStart)
    }
  }

  /**
   * 切章节排序(旧到新/新到旧)，重开漫画会话并保留当前章节
   * 只对通过`openComic`打开的多章节会话生效；文件夹/CBZ/PDF只有一个章节，切了也没差
   */
  async function setChapterSort(newestFirst: boolean): Promise<void> {
    settings.newestFirst = newestFirst
    const sessionInfo = session.value
    if (sessionInfo === undefined || currentComic.value === undefined || sessionInfo.chapters.length <= 1) {
      return
    }
    const currentChapterTitle = sessionInfo.chapters[chapterIndex.value]?.title
    // 重开时不恢复上次进度页(那是旧顺序下的页码)，下面用goToChapter把位置导到同章节
    await openComic(currentComic.value, { resume: false })
    if (currentChapterTitle !== undefined) {
      const index = session.value?.chapters.findIndex((chapter) => chapter.title === currentChapterTitle) ?? -1
      if (index >= 0) {
        goToChapter(index)
      }
    }
  }

  function setPageDim(pageIdx: number, dim: PageDim): void {
    if (!dims.has(pageIdx)) {
      dims.set(pageIdx, dim)
    }
  }

  /** 图片页面的加载去重 */
  const pendingImages = new Map<number, Promise<PageDim | undefined>>()

  function ensureImagePage(pageIdx: number): Promise<PageDim | undefined> {
    const inflight = pendingImages.get(pageIdx)
    if (inflight !== undefined) {
      return inflight
    }
    const promise = new Promise<PageDim | undefined>((resolve) => {
      const url = pageUrl(pageIdx)
      if (url === undefined) {
        resolve(undefined)
        return
      }
      const image = new Image()
      image.onload = () => {
        setPageDim(pageIdx, { width: image.naturalWidth, height: image.naturalHeight })
        pendingImages.delete(pageIdx)
        resolve({ width: image.naturalWidth, height: image.naturalHeight })
      }
      image.onerror = () => {
        pendingImages.delete(pageIdx)
        resolve(undefined)
      }
      image.src = url
    })
    pendingImages.set(pageIdx, promise)
    return promise
  }

  /** 确保某页可显示(图片预热缓存，PDF渲染出blob)，返回尺寸 */
  async function ensurePage(pageIdx: number): Promise<PageDim | undefined> {
    if (session.value === undefined || pageIdx < 0 || pageIdx >= pageCount.value) {
      return undefined
    }
    if (session.value.kind === 'pdf') {
      if (pdfUrls.has(pageIdx)) {
        return dims.get(pageIdx)
      }
      try {
        const view = await renderPdfPage(session.value.token, pdfFileUrl(), pageIdx)
        pdfUrls.set(pageIdx, view.url)
        setPageDim(pageIdx, view.dim)
        return view.dim
      } catch (error) {
        errorMessage.value = error instanceof Error ? error.message : String(error)
        return undefined
      }
    }
    return ensureImagePage(pageIdx)
  }

  /** 本地API(自动化工具)用的状态快照 */
  function snapshot() {
    const chapters = session.value?.chapters
    return {
      showing: showing.value,
      kind: session.value?.kind ?? null,
      title: session.value?.title ?? null,
      pageCount: pageCount.value,
      pageIndex: pageIndex.value,
      spreadMode: settings.spread,
      spreadIndex: spreadIndex.value,
      spreadCount: spreads.value.length,
      direction: settings.direction,
      /** 阅读模式: paged=翻页，continuous=条漫垂直连续滚动 */
      mode: settings.mode,
      animation: settings.animation,
      newestFirst: settings.newestFirst,
      autoHide: settings.autoHide,
      /** 当前缩放倍率(1=适配窗口) */
      zoom: zoom.value,
      /** 本次会话恢复自哪一页(0基；null=从头开始看) */
      resumedPageIndex: resumedPageIndex.value ?? null,
      chapterIndex: chapters === undefined ? null : chapterIndex.value,
      chapterCount: chapters?.length ?? 0,
      chapterTitle: chapters !== undefined && chapters.length > 0 ? chapters[chapterIndex.value]?.title ?? null : null,
      // 章节銜接: 有没有上一章/下一章与下一章标题(自动化测试的断言点)
      hasPrevChapter: hasPrevChapter.value,
      hasNextChapter: hasNextChapter.value,
      nextChapterTitle: nextChapterTitle.value,
      // 已量到尺寸的页数：大于0说明页面图片真的载入成功了(自动化测试的断言点)
      measuredPageCount: dims.size,
      // 打开/渲染失败的提示(PDF解析失败等)，null=没有错误
      errorMessage: errorMessage.value ?? null,
    }
  }

  return {
    showing,
    session,
    pageIndex,
    dims,
    errorMessage,
    loading,
    viewportAspect,
    settings,
    zoom,
    pageCount,
    doubleEffective,
    spreads,
    spreadIndex,
    currentSpread,
    chapterIndex,
    hasPrevChapter,
    hasNextChapter,
    nextChapterTitle,
    pageUrl,
    pageDim,
    setPageDim,
    setZoom,
    startSession,
    openComic,
    openComicAtChapter,
    openPath,
    close,
    goToPage,
    goToSpread,
    goToChapter,
    setChapterSort,
    ensurePage,
    snapshot,
  }
})
