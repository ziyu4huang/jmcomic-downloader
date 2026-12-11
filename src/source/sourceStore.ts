/**
 * 自定义漫画源的状态: 漫画源列表、extractor的元信息、每个漫画源持久化的state，
 * 以及自定义漫画源的下载控制
 */
import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import type { Ref } from 'vue'
import { commands } from '../bindings.ts'
import type { ChapterInfo, Comic, JsonValue, ResolveChapterRequest, SourceFavoriteItem, SourceImage } from '../bindings.ts'
import { extractorHost } from './extractorHost.ts'
import { runResolveQueue } from './resolveQueue.ts'
import { builtinTemplates } from './templates/index.ts'
import { builtinId, mergeSources } from './builtinSources.ts'
import type { InvokeFailure, InvokeInput, InvokeOutcome } from './extractorHost.ts'
import { asJsonObject, makeSourceComicDraft, mergeSettings } from './types.ts'
import type {
  ExtractorFnName,
  ExtractorMeta,
  Source,
  SourceComicDetail,
  SourceComicSummary,
  SourceListDef,
  SourceSearchResult,
} from './types.ts'
import { useStore } from '../store.ts'
import { t } from '../i18n/index.ts'

/** 漫画源的extractor脚本还没有元信息时使用的替代值 */
const EMPTY_META: ExtractorMeta = {
  name: '未命名漫画源',
  description: '',
  settingsSchema: [],
  functions: [],
}

/** 浏览分页(搜索/每周必看/收藏夹)里代表内置JM的虚拟漫画源ID */
export const JM_NATIVE_SOURCE_ID = 'jm'

/** 封面的data url缓存，key为漫画源ID加封面地址 */
const coverCache = new Map<string, Promise<string | undefined>>()

/** 漫画所属的漫画源，以及这本漫画在来源站点上的ID */
interface ComicOrigin {
  source: Source
  comicId: string
}

/** 界面上显示用的错误信息: 只取第一行(后面的堆栈在app的日志里) */
function shortError(error: string): string {
  const firstLine = error
    .split('\n')[0]
    .replace(/^Error: /, '')
    .trim()
  return firstLine === '' ? error.slice(0, 300) : firstLine.slice(0, 500)
}

/** 写进app日志，方便在`日志`对话框里看到漫画源发生过的成功与失败 */
function logSource(sourceId: string, level: 'info' | 'error', message: string): void {
  void commands.sourceLog(sourceId, level, message)
}

function failure(error: unknown): InvokeFailure {
  return { ok: false, error: error instanceof Error ? error.message : String(error), logs: [], elapsedMs: 0 }
}

/** 逗号分隔的文本拆成去掉空白项的数组 */
function splitByComma(text: string): string[] {
  return text
    .split(/[,，、]/)
    .map((item) => item.trim())
    .filter((item) => item !== '')
}

export const useSourceStore = defineStore('sourceStore', () => {
  const store = useStore()

  const sources = ref<Source[]>([])
  const currentSourceId = ref<string>()
  /** key为extractor脚本内容，value为脚本的元信息 */
  const metas = ref<Map<string, ExtractorMeta>>(new Map())
  /** key为extractor脚本内容，value为元信息获取失败的原因 */
  const metaErrors = ref<Map<string, string>>(new Map())
  /** 每个漫画源持久化的state */
  const states = ref<Map<string, Record<string, JsonValue>>>(new Map())
  /** 当前漫画源的搜索结果 */
  const comics = ref<SourceComicSummary[]>([])
  const hasMore = ref(false)
  const searchPage = ref(1)
  const searching = ref(false)
  /** 搜索结果的序号: 切源/换关键词后旧请求的结果作废，只有最新一次的写入生效 */
  let searchSeq = 0
  /** 正在进行的搜索个数(`search`/`searchAuthor`/`latest`共用一个spinner) */
  const searchInFlight = { value: 0 }
  /** `章节详情`分页中选中的漫画在来源站点上的详情(封面地址等) */
  const pickedDetail = ref<SourceComicDetail>()

  // region 浏览分页(搜索/每周必看/收藏夹)使用的漫画源与结果
  /** 浏览分页当前选中的漫画源: `jm`代表内置JM，其余为自定义漫画源的ID */
  const browseSourceId = ref<string>()
  /** 搜索分页的结果 */
  const browseComics = ref<SourceComicSummary[]>([])
  const browseHasMore = ref(false)
  const browsePage = ref(1)
  const browseSearching = ref(false)
  /** 浏览分页搜索结果的序号: 搜索与作者搜索写同一份结果，换关键词/换源后旧结果作废 */
  let browseSearchSeq = 0
  /** 浏览分页清单内容的序号: 切源/换清单后旧请求的结果作废 */
  let browseListSeq = 0
  /** 浏览分页正在进行的加载个数(搜索与清单共用一个spinner) */
  const browseInFlight = { value: 0 }
  /** 每周必看分页的清单内容 */
  const browseListComics = ref<SourceComicSummary[]>([])
  const browseListHasMore = ref(false)
  const browseListPage = ref(1)
  /** 每周必看分页当前显示的清单ID(由WeeklyPane回填，本机API的状态快照用) */
  const browseListId = ref<string>()
  /** 每个漫画源声明的清单，key为漫画源ID */
  const listDefs = ref<Map<string, SourceListDef[]>>(new Map())
  /** 本地收藏的漫画 */
  const favorites = ref<SourceFavoriteItem[]>([])
  // endregion

  /** 浏览分页当前漫画源的状态快照(本机API用): 选中的漫画源、它的清单、每周必看正在显示的内容 */
  function browseSnapshot() {
    const defs = browseSource.value === undefined ? [] : (listDefs.value.get(browseSource.value.script) ?? [])
    return {
      sourceId: browseSourceId.value ?? null,
      listId: browseListId.value ?? null,
      lists: defs.map((def) => ({ id: def.id, title: def.title })),
      comics: browseListComics.value.slice(0, 20).map((comic) => ({ id: comic.id, title: comic.title })),
      hasMore: browseListHasMore.value,
      page: browseListPage.value,
      searching: browseSearching.value,
    }
  }

  const enabledSources = computed(() => sources.value.filter((source) => source.enabled))
  const currentSource = computed(() => enabledSources.value.find((source) => source.id === currentSourceId.value))

  /** 浏览分页当前选中的漫画源，`jm`代表内置JM */
  const browseSource = computed<Source | undefined>(() =>
    browseSourceId.value === JM_NATIVE_SOURCE_ID
      ? undefined
      : enabledSources.value.find((source) => source.id === browseSourceId.value),
  )
  const browseSourceIsJm = computed(() => browseSourceId.value === JM_NATIVE_SOURCE_ID)

  /** 从后端加载漫画源列表、state和extractor的元信息 */
  async function loadSources(): Promise<void> {
    const result = await commands.listSources()
    if (result.status === 'error') {
      console.error(result.error)
      return
    }
    // 内置漫画源始终存在(有覆盖文件时用覆盖文件的内容)，其余是自定义漫画源
    sources.value = mergeSources(result.data, builtinTemplates)
    if (currentSource.value === undefined) {
      // 默认用包子漫画(全年龄内容)，不存在或被停用时退回第一个启用的漫画源
      currentSourceId.value =
        enabledSources.value.find((source) => source.id === builtinId('baozimh'))?.id ?? enabledSources.value[0]?.id
    }
    if (browseSourceId.value === undefined) {
      // 浏览分页同样默认用包子漫画；没有启用的漫画源时退回内置JM
      browseSourceId.value =
        enabledSources.value.find((source) => source.id === builtinId('baozimh'))?.id ??
        enabledSources.value[0]?.id ??
        JM_NATIVE_SOURCE_ID
    }

    const statesResult = await commands.loadSourceStates()
    if (statesResult.status === 'error') {
      console.error(statesResult.error)
    } else {
      states.value = new Map(
        Object.entries(statesResult.data).map(([sourceId, state]) => [sourceId, { ...asJsonObject(state) }]),
      )
    }

    await Promise.all(sources.value.map((source) => describe(source.script)))

    await loadFavorites()
  }

  /** 内置漫画源回复默认: 删除覆盖文件，回到app内置的内容 */
  async function restoreBuiltin(source: Source): Promise<void> {
    const result = await commands.deleteSource(source.id)
    if (result.status === 'error') {
      console.error(result.error)
      return
    }
    await loadSources()
  }

  /** 获取extractor的元信息并缓存 */
  async function describe(script: string): Promise<ExtractorMeta | undefined> {
    const cached = metas.value.get(script)
    if (cached !== undefined) {
      return cached
    }
    if (metaErrors.value.has(script)) {
      return undefined
    }

    const outcome = await extractorHost.describe(script)
    if (!outcome.ok) {
      metaErrors.value.set(script, outcome.error)
      console.error(`获取extractor元信息失败: ${outcome.error}`)
      return undefined
    }
    metaErrors.value.delete(script)
    // 编辑脚本时每改一次都是一个新key，避免缓存无限增长
    if (metas.value.size >= 100) {
      const oldestKey = metas.value.keys().next().value
      if (oldestKey !== undefined) {
        metas.value.delete(oldestKey)
      }
    }
    metas.value.set(script, outcome.data)

    return outcome.data
  }

  function getMeta(source: Source): ExtractorMeta {
    return metas.value.get(source.script) ?? EMPTY_META
  }

  function getMetaError(source: Source): string | undefined {
    return metaErrors.value.get(source.script)
  }

  function findSource(sourceId: string): Source | undefined {
    return sources.value.find((source) => source.id === sourceId)
  }

  function inputFor(source: Source): InvokeInput {
    return {
      sourceId: source.id,
      script: source.script,
      // 用户没有填写的设置项使用extractor声明的默认值
      settings: mergeSettings(getMeta(source).settingsSchema, source.settings),
      state: { ...states.value.get(source.id) },
    }
  }

  /** 调用extractor，成功时把extractor改动过的`ctx.state`保存下来 */
  async function run<T>(
    source: Source,
    call: (input: InvokeInput) => Promise<InvokeOutcome<T>>,
  ): Promise<InvokeOutcome<T>> {
    // 设置项的默认值来自extractor的`settingsSchema`，元信息还没加载完时会漏掉默认值
    // (app刚启动、各分页同时发请求时会出现)，所以调用前确保元信息已经就绪
    await describe(source.script)

    const outcome = await call(inputFor(source))
    if (!outcome.ok) {
      // 完整的错误(带堆栈)写进app的日志，界面上只显示第一行
      console.error(outcome.error)
      void commands.sourceLog(source.id, 'error', outcome.error)
      return { ...outcome, error: shortError(outcome.error) }
    }

    const oldState = states.value.get(source.id)
    if (oldState === undefined || JSON.stringify(oldState) !== JSON.stringify(outcome.state)) {
      states.value.set(source.id, outcome.state)
      const result = await commands.saveSourceState(source.id, outcome.state)
      if (result.status === 'error') {
        console.error(result.error)
      }
    }

    // extractor的日志写进app的日志，方便排查问题
    for (const line of outcome.logs) {
      void commands.sourceLog(source.id, 'info', line)
    }

    return outcome
  }

  /** 在`漫画源管理`里测试运行extractor的某个函数 */
  async function invoke(
    source: Source,
    fn: ExtractorFnName,
    args: Record<string, unknown>,
  ): Promise<InvokeOutcome<unknown>> {
    const keyword = String(args.keyword ?? '')
    const page = Number(args.page ?? 1)
    const comicId = String(args.comicId ?? '')
    const chapterId = String(args.chapterId ?? '')
    return run<unknown>(source, (input) => {
      switch (fn) {
        case 'search':
          return extractorHost.search(input, keyword, page)
        case 'latest':
          return extractorHost.latest(input, page)
        case 'comic':
          return extractorHost.comic(input, comicId)
        case 'chapters':
          return extractorHost.chapters(input, comicId)
        case 'comicUrl':
          return extractorHost.comicUrl(input, comicId)
        case 'lists':
          return extractorHost.listDefs(input)
        case 'list': {
          const listId = String(args.listId ?? '')
          const filters = asJsonObject(args.filters as JsonValue | undefined)
          return extractorHost.list(input, listId, page, filters as Record<string, string>)
        }
        default:
          return extractorHost.pages(input, comicId, chapterId)
      }
    })
  }

  /** 正在进行的加载个数: 同一区域的请求并发时，全部结束才熄灭spinner */
  function beginLoad(flag: Ref<boolean>, counter: { value: number }) {
    counter.value++
    flag.value = true
  }

  function endLoad(flag: Ref<boolean>, counter: { value: number }) {
    counter.value--
    if (counter.value <= 0) {
      counter.value = 0
      flag.value = false
    }
  }

  async function search(keyword: string, page: number): Promise<InvokeOutcome<SourceSearchResult>> {
    const source = currentSource.value
    if (source === undefined) {
      return failure(new Error(t('sourceStore.pickSource')))
    }

    // 换源/换关键词后旧请求的结果作废，只有最新一次的写入生效(latest-wins)
    const seq = ++searchSeq
    beginLoad(searching, searchInFlight)
    try {
      const outcome = await run(source, (input) => extractorHost.search(input, keyword, page))
      if (outcome.ok && seq === searchSeq) {
        applySearchResult(outcome.data, page)
        logSource(source.id, 'info', t('sourceStore.searchSuccess', { count: outcome.data.comics.length, ms: outcome.elapsedMs }))
      }
      return outcome
    } finally {
      endLoad(searching, searchInFlight)
    }
  }

  /** 在当前漫画源里按作者搜索(漫画源分页的搜索用) */
  async function searchAuthor(keyword: string, page: number): Promise<InvokeOutcome<SourceSearchResult>> {
    const source = currentSource.value
    if (source === undefined) {
      return failure(new Error(t('sourceStore.pickSource')))
    }

    const seq = ++searchSeq
    beginLoad(searching, searchInFlight)
    try {
      const outcome = await run(source, (input) => extractorHost.searchAuthor(input, keyword, page))
      if (outcome.ok && seq === searchSeq) {
        applySearchResult(outcome.data, page)
        logSource(source.id, 'info', t('sourceStore.authorSearchSuccess', { count: outcome.data.comics.length, ms: outcome.elapsedMs }))
      }
      return outcome
    } finally {
      endLoad(searching, searchInFlight)
    }
  }

  async function latest(page: number): Promise<InvokeOutcome<SourceSearchResult>> {
    const source = currentSource.value
    if (source === undefined) {
      return failure(new Error(t('sourceStore.pickSource')))
    }

    const seq = ++searchSeq
    beginLoad(searching, searchInFlight)
    try {
      const outcome = await run(source, (input) => extractorHost.latest(input, page))
      if (outcome.ok && seq === searchSeq) {
        applySearchResult(outcome.data, page)
      }
      return outcome
    } finally {
      endLoad(searching, searchInFlight)
    }
  }

  function applySearchResult(result: SourceSearchResult, page: number) {
    comics.value = result.comics
    hasMore.value = result.hasMore
    searchPage.value = page
  }

  // region 浏览分页(搜索/每周必看/收藏夹)用的搜索、清单与收藏
  function applyBrowseResult(result: SourceSearchResult, page: number) {
    browseComics.value = result.comics
    browseHasMore.value = result.hasMore
    browsePage.value = page
  }

  /** 在指定的漫画源里搜索(浏览分页的搜索用)，结果不会和`漫画源`分页的互相干扰 */
  async function searchOn(
    source: Source,
    keyword: string,
    page: number,
  ): Promise<InvokeOutcome<SourceSearchResult>> {
    const seq = ++browseSearchSeq
    beginLoad(browseSearching, browseInFlight)
    try {
      const outcome = await run(source, (input) => extractorHost.search(input, keyword, page))
      if (outcome.ok && seq === browseSearchSeq) {
        applyBrowseResult(outcome.data, page)
        logSource(source.id, 'info', t('sourceStore.searchSuccess', { count: outcome.data.comics.length, ms: outcome.elapsedMs }))
      }
      return outcome
    } finally {
      endLoad(browseSearching, browseInFlight)
    }
  }

  /** 在指定的漫画源里按作者搜索(浏览分页的搜索用) */
  async function searchAuthorOn(
    source: Source,
    keyword: string,
    page: number,
  ): Promise<InvokeOutcome<SourceSearchResult>> {
    const seq = ++browseSearchSeq
    beginLoad(browseSearching, browseInFlight)
    try {
      const outcome = await run(source, (input) => extractorHost.searchAuthor(input, keyword, page))
      if (outcome.ok && seq === browseSearchSeq) {
        applyBrowseResult(outcome.data, page)
        logSource(source.id, 'info', t('sourceStore.authorSearchSuccess', { count: outcome.data.comics.length, ms: outcome.elapsedMs }))
      }
      return outcome
    } finally {
      endLoad(browseSearching, browseInFlight)
    }
  }

  /** 获取指定漫画源声明的清单列表(按脚本内容缓存，编辑脚本后自动失效) */
  async function loadListDefs(source: Source): Promise<SourceListDef[]> {
    const cached = listDefs.value.get(source.script)
    if (cached !== undefined) {
      // 缓存命中也留痕：自动化(冒烟测试)靠这条日志确定「清单定义已就绪」，
      // 慢源的网络载入晚到完成时同样有`清单定义载入成功`一条，两条都带源ID便于过滤
      logSource(source.id, 'info', t('sourceStore.listDefsCached', { id: source.id, count: cached.length }))
      return cached
    }
    const outcome = await run(source, (input) => extractorHost.listDefs(input))
    if (!outcome.ok) {
      console.error(`获取漫画源清单失败: ${outcome.error}`)
      return []
    }
    listDefs.value.set(source.script, outcome.data)
    logSource(source.id, 'info', t('sourceStore.listDefsLoaded', { id: source.id, count: outcome.data.length, ms: outcome.elapsedMs }))
    return outcome.data
  }

  /** 获取指定漫画源的一个清单内容，`filters`是各筛选项当前选中的值 */
  async function fetchList(
    source: Source,
    listId: string,
    page: number,
    filters: Record<string, string>,
  ): Promise<InvokeOutcome<SourceSearchResult>> {
    // 载入中切源/换清单时不再拒绝新请求，而是让旧请求的结果作废(latest-wins)，
    // 否则旧清单的内容会写进新清单的列表里，界面卡在错误的漫画上
    const seq = ++browseListSeq
    beginLoad(browseSearching, browseInFlight)
    try {
      const outcome = await run(source, (input) => extractorHost.list(input, listId, page, filters))
      if (outcome.ok && seq === browseListSeq) {
        browseListComics.value = outcome.data.comics
        browseListHasMore.value = outcome.data.hasMore
        browseListPage.value = page
      }
      return outcome
    } finally {
      endLoad(browseSearching, browseInFlight)
    }
  }

  function clearBrowseResults() {
    browseComics.value = []
    browseHasMore.value = false
    browsePage.value = 1
    browseListComics.value = []
    browseListHasMore.value = false
    browseListPage.value = 1
  }

  function isFavorite(sourceId: string, comicId: string): boolean {
    return favorites.value.some((favorite) => favorite.sourceId === sourceId && favorite.comicId === comicId)
  }

  /** 收藏一本漫画(保存在本地)，返回更新后的收藏列表 */
  async function addFavorite(source: Source, summary: SourceComicSummary): Promise<SourceFavoriteItem[]> {
    const result = await commands.addSourceFavorite({
      sourceId: source.id,
      sourceName: source.name,
      comicId: summary.id,
      title: summary.title,
      author: summary.author ?? null,
      cover:
        summary.cover === undefined
          ? null
          : { url: summary.cover, headers: summary.coverHeaders ?? {} },
      addedAt: 0,
    })
    if (result.status === 'error') {
      console.error(result.error)
      return favorites.value
    }
    favorites.value = result.data
    return result.data
  }

  /** 取消收藏，返回更新后的收藏列表 */
  async function removeFavorite(sourceId: string, comicId: string): Promise<SourceFavoriteItem[]> {
    const result = await commands.removeSourceFavorite(sourceId, comicId)
    if (result.status === 'error') {
      console.error(result.error)
      return favorites.value
    }
    favorites.value = result.data
    return result.data
  }

  async function loadFavorites(): Promise<void> {
    const result = await commands.listSourceFavorites()
    if (result.status === 'error') {
      console.error(result.error)
      return
    }
    favorites.value = result.data
  }
  // endregion

  function loadComic(source: Source, comicId: string): Promise<InvokeOutcome<SourceComicDetail>> {
    return run(source, (input) => extractorHost.comic(input, comicId))
  }

  /** 获取漫画在来源站点上的网页地址，没有实现`comicUrl()`的漫画源或调用失败时返回`undefined` */
  async function comicUrlOn(source: Source, comicId: string): Promise<string | undefined> {
    const outcome = await run(source, (input) => extractorHost.comicUrl(input, comicId))
    return outcome.ok ? outcome.data : undefined
  }

  async function syncComic(source: Source, detail: SourceComicDetail): Promise<Comic> {
    const result = await commands.syncSourceComic(makeSourceComicDraft(source, detail))
    if (result.status === 'error') {
      throw new Error(`${result.error.err_title}: ${result.error.message}`)
    }
    return result.data
  }

  /** 获取漫画详情，然后在`章节详情`分页中打开 */
  async function pickComic(source: Source, summary: SourceComicSummary): Promise<InvokeOutcome<Comic>> {
    const outcome = await loadComic(source, summary.id)
    if (!outcome.ok) {
      return outcome
    }

    try {
      const comic = await syncComic(source, outcome.data)
      pickedDetail.value = outcome.data
      store.pickedComic = comic
      store.currentTabName = 'chapter'
      logSource(source.id, 'info', `打开漫画《${outcome.data.title}》成功(共${outcome.data.chapters.length}话)`)
      return { ...outcome, data: comic }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      logSource(source.id, 'error', `打开漫画失败: ${reason}`)
      return failure(error)
    }
  }

  /**
   * 修正`章节详情`分页中已下载漫画的本地元数据(标题/作者/标签/简介)
   * `cover`不为null时用来源站点的新封面替换本地的cover.jpg
   */
  async function fixPickedComicMeta(
    updates: Pick<SourceComicDetail, 'title' | 'author' | 'tags' | 'intro'> & {
      cover?: SourceImage | null
    },
  ): Promise<InvokeOutcome<Comic>> {
    const comic = store.pickedComic
    if (comic?.comicDownloadDir === undefined || comic.comicDownloadDir === null) {
      return failure(new Error(t('chapter.metaFix.onlyDownloaded')))
    }

    const result = await commands.fixComicMetadata(
      comic,
      updates.title ?? null,
      // 作者在来源详情里是逗号分隔的字符串，本地元数据里是数组
      updates.author === undefined ? null : splitByComma(updates.author),
      updates.tags ?? null,
      updates.intro ?? null,
      updates.cover ?? null,
    )
    if (result.status === 'error') {
      const reason = `${result.error.err_title}: ${result.error.message}`
      console.error(reason)
      return failure(new Error(reason))
    }

    const fixed = result.data
    store.pickedComic = fixed
    // 本地库存里的同一本也同步更新，避免界面两边显示不一致
    const index = store.downloadedComics.findIndex((item) => item.id === fixed.id)
    if (index !== -1) {
      store.downloadedComics.splice(index, 1, fixed)
    }
    return { ok: true, data: fixed, logs: [], state: {}, elapsedMs: 0 }
  }

  /** 重新获取`章节详情`分页中漫画的章节列表，并同步本地库存中的下载状态 */
  async function reloadPickedComic(): Promise<InvokeOutcome<Comic>> {
    const comic = store.pickedComic
    const origin = originOf(comic)
    if (comic === undefined || origin === undefined) {
      return failure(new Error(t('sourceStore.reloadPick')))
    }

    let detail: SourceComicDetail
    const picked = pickedDetail.value
    // 实现了`chapters`时只刷新章节列表，不必重新获取整个详情
    const useChapters = getMeta(origin.source).functions.includes('chapters') && picked?.id === origin.comicId
    if (useChapters) {
      const outcome = await run(origin.source, (input) => extractorHost.chapters(input, origin.comicId))
      if (!outcome.ok) {
        return outcome
      }
      detail = { ...picked, chapters: outcome.data }
    } else {
      const outcome = await loadComic(origin.source, origin.comicId)
      if (!outcome.ok) {
        return outcome
      }
      detail = outcome.data
    }

    try {
      const synced = await syncComic(origin.source, detail)
      pickedDetail.value = detail
      store.pickedComic = synced
      return { ok: true, data: synced, logs: [], state: {}, elapsedMs: 0 }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      logSource(origin.source.id, 'error', `刷新漫画失败: ${reason}`)
      return failure(error)
    }
  }

  /** 下载勾选的章节: 先用extractor解析出每章的图片链接，再交给后端创建下载任务 */
  async function downloadChapters(comic: Comic, chapterIds: number[], report: (message: string) => void) {
    const origin = originOf(comic)
    if (origin === undefined) {
      report(t('sourceStore.sourceMissing'))
      logSource('', 'error', `下载《${comic.name}》失败: 所属漫画源不存在或已停用`)
      return
    }
    // 失败信息同时写进app日志，界面上弹一次就行
    const fail = (text: string) => {
      logSource(origin.source.id, 'error', text)
      report(text)
    }

    const queue = comic.chapterInfos.filter((chapter) => chapterIds.includes(chapter.chapterId))
    // 解析请求也要守同源并发上限，避免站点把我们当机器人；连续失败就停(站点可能故障或被限流)
    const concurrency = Math.max(1, store.config?.sourceChapterConcurrency ?? 1)
    let chapterFailed = false
    await runResolveQueue(
      queue,
      concurrency,
      async (chapter) => {
        chapterFailed = false
        await downloadChapter(comic, origin, chapter, () => {
          chapterFailed = true
        })
        return !chapterFailed
      },
      () => {
        fail(t('sourceStore.resolveStoppedEarly'))
      },
    )
  }

  /** 解析一个章节的图片数量(`检查`功能用来核对图片数)，失败时返回`undefined` */
  async function pageCountOf(comic: Comic, sourceChapterId: string): Promise<number | undefined> {
    const origin = originOf(comic)
    if (origin === undefined) {
      return undefined
    }
    const outcome = await run(origin.source, (input) => extractorHost.pages(input, origin.comicId, sourceChapterId))
    if (!outcome.ok) {
      return undefined
    }
    return outcome.data.pages.length
  }

  /** 重新下载一个章节(下载进度列表里双击失败的任务时调用) */
  async function recreateTask(comic: Comic, chapterId: number, report: (message: string) => void) {
    const origin = originOf(comic)
    const chapter = comic.chapterInfos.find((chapter) => chapter.chapterId === chapterId)
    if (origin === undefined) {
      report(t('sourceStore.sourceMissing'))
      logSource('', 'error', `重新下载《${comic.name}》失败: 所属漫画源不存在或已停用`)
      return
    }
    if (chapter === undefined) {
      report(t('sourceStore.chapterMissing', { name: comic.name, chapterId }))
      return
    }
    await downloadChapter(comic, origin, chapter, (text) => {
      logSource(origin.source.id, 'error', text)
      report(text)
    })
  }

  /** 后端请求的重解析：漫画源任务图片链接失效后，用extractor重新解析该章节并回传给后端。
   * 成功回传新链接(pages非空)，失败回传错误文案；任何路径都必须回传，否则后端会干等90秒超时 */
  async function resolveChapter(request: ResolveChapterRequest) {
    const { requestId, sourceId, comicId, sourceChapterId, comicTitle, chapterTitle } = request
    try {
      // 启动初期源列表可能还没加载完，先补一次，避免误报"源不存在"白白烧掉后端的重解析预算
      let source = enabledSources.value.find((source) => source.id === sourceId)
      if (source === undefined) {
        await loadSources()
        source = enabledSources.value.find((source) => source.id === sourceId)
      }
      if (source === undefined) {
        throw new Error(`漫画源${sourceId}不存在或已停用`)
      }

      const outcome = await run(source, (input) => extractorHost.pages(input, comicId, sourceChapterId))
      if (!outcome.ok) {
        throw new Error(shortError(outcome.error))
      }
      logSource(sourceId, 'info', `重解析《${comicTitle}》 ${chapterTitle} 成功: ${outcome.data.pages.length}张图`)
      // 重解析不回传封面(封面在磁盘上已存在时后端本来就会跳过)，按空传
      await commands.resolveChapterResponse(
        requestId,
        { pages: outcome.data.pages, imgHeaders: outcome.data.headers, cover: null },
        null,
      )
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      logSource(sourceId, 'error', `重解析《${comicTitle}》 ${chapterTitle} 失败: ${reason}`)
      await commands.resolveChapterResponse(requestId, null, reason)
    }
  }

  async function downloadChapter(
    comic: Comic,
    origin: ComicOrigin,
    chapter: ChapterInfo,
    report: (message: string) => void,
  ) {
    const sourceChapterId = chapter.sourceChapterId
    if (sourceChapterId === undefined || sourceChapterId === null) {
      report(t('sourceStore.missingSourceChapterId', { name: comic.name, chapter: chapter.chapterTitle }))
      return
    }

    const outcome = await run(origin.source, (input) => extractorHost.pages(input, origin.comicId, sourceChapterId))
    if (!outcome.ok) {
      report(t('sourceStore.pagesFailed', { name: comic.name, chapter: chapter.chapterTitle, reason: outcome.error }))
      return
    }
    logSource(
      origin.source.id,
      'info',
      `获取《${comic.name}》 ${chapter.chapterTitle} 的图片链接成功: ${outcome.data.pages.length}张图，耗时${outcome.elapsedMs}毫秒`,
    )

    const result = await commands.createSourceDownloadTask(
      comic,
      chapter.chapterId,
      outcome.data.pages,
      outcome.data.headers,
      // 封面地址保存在漫画的来源信息里，拿不到就不下载封面，不影响章节
      comic.source?.cover ?? null,
    )
    if (result.status === 'error') {
      report(t('sourceStore.taskFailed', { name: comic.name, chapter: chapter.chapterTitle, reason: result.error.message }))
    } else {
      logSource(origin.source.id, 'info', `已创建《${comic.name}》 ${chapter.chapterTitle} 的下载任务`)
    }
  }

  /** 漫画所属的、处于启用状态的漫画源，以及这本漫画在来源站点上的ID */
  function originOf(comic: Comic | undefined): ComicOrigin | undefined {
    const sourceInfo = comic?.source ?? undefined
    if (sourceInfo === undefined) {
      return undefined
    }
    const source = enabledSources.value.find((source) => source.id === sourceInfo.sourceId)
    if (source === undefined) {
      return undefined
    }
    return { source, comicId: sourceInfo.comicId }
  }

  /** 获取封面的data url，封面由后端代为下载(来源站点多有防盗链)，结果会缓存 */
  function coverDataUrl(source: Source, cover: SourceImage): Promise<string | undefined> {
    const key = JSON.stringify([source.id, cover])
    const cached = coverCache.get(key)
    if (cached !== undefined) {
      return cached
    }

    const promise = commands.sourceCoverDataUrl(source.id, cover).then((result) => {
      if (result.status === 'error') {
        console.error(result.error)
        return undefined
      }
      return result.data ?? undefined
    })
    coverCache.set(key, promise)

    return promise
  }

  return {
    sources,
    currentSourceId,
    enabledSources,
    currentSource,
    comics,
    hasMore,
    searchPage,
    searching,
    pickedDetail,
    browseSourceId,
    browseSource,
    browseSourceIsJm,
    browseComics,
    browseHasMore,
    browsePage,
    browseSearching,
    browseListComics,
    browseListHasMore,
    browseListPage,
    browseListId,
    browseSnapshot,
    favorites,
    loadSources,
    describe,
    getMeta,
    getMetaError,
    findSource,
    search,
    searchAuthor,
    latest,
    searchOn,
    searchAuthorOn,
    loadListDefs,
    fetchList,
    clearBrowseResults,
    isFavorite,
    addFavorite,
    removeFavorite,
    loadFavorites,
    loadComic,
    syncComic,
    pickComic,
    reloadPickedComic,
    fixPickedComicMeta,
    comicUrlOn,
    invoke,
    restoreBuiltin,
    downloadChapters,
    recreateTask,
    resolveChapter,
    pageCountOf,
    coverDataUrl,
  }
})
