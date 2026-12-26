/**
 * 搜索分页的输入与执行(界面与本机API共用):
 * - 输入状态是模块级单例，自动化工具用`browseSearch`搜索时，界面上的关键词/页码才会跟着变
 * - 内置JM与自定义漫画源的搜索都走`runBrowseSearch`，两边的行为(关键词校验、结果落点)保持一致
 */
import { ref } from 'vue'
import type { Ref } from 'vue'
import type { Comic, SearchSort } from '../bindings.ts'
import { commands } from '../bindings.ts'
import { useStore } from '../store.ts'
import { useSourceStore } from '../source/sourceStore.ts'
import { t } from '../i18n/index.ts'

/** 搜索模式: 按关键词或按作者 */
export type SearchMode = 'keyword' | 'author'

const searchInput = ref('')
const searchMode = ref<SearchMode>('keyword')
/** 内置JM的搜索支持排序，自定义漫画源只有关键词 */
const sortSelected = ref<SearchSort>('Latest')
const searchPage = ref(1)
/** 自定义漫画源是否已经搜过，用来区分`还没有搜索`与`搜索结果为空` */
const sourceSearched = ref(false)
/** 当前显示的是漫画源的`最新`列表(翻页要走latest而不是搜索) */
const latestMode = ref(false)
/** 当前结果对应的关键词(翻页时用) */
const lastKeyword = ref('')

/** 读取搜索分页的输入状态(SearchPane与agentBridge共用) */
export function searchState(): {
  searchInput: Ref<string>
  searchMode: Ref<SearchMode>
  sortSelected: Ref<SearchSort>
  searchPage: Ref<number>
  sourceSearched: Ref<boolean>
  latestMode: Ref<boolean>
} {
  return { searchInput, searchMode, sortSelected, searchPage, sourceSearched, latestMode }
}

/** 内置JM每页的条数(后端固定) */
const JM_PAGE_SIZE = 80

export interface BrowseSearchResult {
  /** 成功时为true；失败看`error` */
  ok: boolean
  error?: string
  /** 内置JM搜到的是一本漫画的ID/链接时，直接打开了这本漫画(结果列表为空) */
  picked?: Comic
  /** 结果列表(最多带前100条的ID与标题) */
  comics: Array<{ id: string; title: string }>
  total: number
  hasMore: boolean
  page: number
  /** 使用的漫画源: `jm`或漫画源ID */
  sourceId: string
}

/**
 * 在搜索分页当前的漫画源里搜索。关键词为空、漫画源没选好等前置问题都作为`ok: false`返回，不抛异常
 */
export async function runBrowseSearch(
  keyword: string,
  page: number,
  mode: SearchMode,
  sort: SearchSort = 'Latest',
): Promise<BrowseSearchResult> {
  const trimmed = keyword.trim()
  const store = useStore()
  const sourceStore = useSourceStore()
  const sourceId = sourceStore.browseSourceId
  if (sourceId === undefined) {
    return { ok: false, error: t('sourceStore.pickSource'), comics: [], total: 0, hasMore: false, page, sourceId: '' }
  }
  if (trimmed === '') {
    return {
      ok: false,
      error: mode === 'author' ? t('search.warn.enterAuthor') : t('search.warn.enterKeyword'),
      comics: [],
      total: 0,
      hasMore: false,
      page,
      sourceId,
    }
  }

  searchInput.value = keyword
  lastKeyword.value = trimmed
  searchMode.value = mode
  sortSelected.value = sort
  searchPage.value = page
  latestMode.value = false

  if (sourceStore.browseSourceIsJm) {
    const result = await commands.search(trimmed, page, sort, mode === 'author' ? 'Author' : 'Keyword')
    if (result.status === 'error') {
      return { ok: false, error: `${result.error.err_title}: ${result.error.message}`, comics: [], total: 0, hasMore: false, page, sourceId }
    }
    const variant = result.data
    if ('Comic' in variant) {
      store.searchResult = undefined
      store.openChapterDetail(variant.Comic)
      return { ok: true, picked: variant.Comic, comics: [], total: 0, hasMore: false, page, sourceId }
    }
    const respData = variant.SearchResult
    store.searchResult = respData
    const pageCount = Math.ceil(respData.total / JM_PAGE_SIZE)
    return {
      ok: true,
      comics: respData.content.map((comic) => ({ id: String(comic.id), title: comic.name })),
      total: respData.total,
      hasMore: page < pageCount,
      page,
      sourceId,
    }
  }

  const source = sourceStore.browseSource
  if (source === undefined) {
    return { ok: false, error: t('search.warn.pickSource'), comics: [], total: 0, hasMore: false, page, sourceId }
  }
  if (mode === 'author' && !sourceStore.getMeta(source).functions.includes('searchAuthor')) {
    return {
      ok: false,
      error: t('search.warn.authorNotSupported', { name: source.name }),
      comics: [],
      total: 0,
      hasMore: false,
      page,
      sourceId,
    }
  }
  const outcome = mode === 'author' ? await sourceStore.searchAuthorOn(source, trimmed, page) : await sourceStore.searchOn(source, trimmed, page)
  if (!outcome.ok) {
    return { ok: false, error: outcome.error, comics: [], total: 0, hasMore: false, page, sourceId }
  }
  sourceSearched.value = true
  return {
    ok: true,
    comics: outcome.data.comics.map((comic) => ({ id: comic.id, title: comic.title })),
    total: outcome.data.comics.length,
    hasMore: outcome.data.hasMore,
    page,
    sourceId,
  }
}

/** 取自定义漫画源的最新更新(实现了`latest`的漫画源才有)，结果与搜索结果共用一份列表 */
export async function browseLatest(page: number): Promise<BrowseSearchResult> {
  const sourceStore = useSourceStore()
  const source = sourceStore.browseSource
  const sourceId = sourceStore.browseSourceId ?? ''
  if (source === undefined) {
    return { ok: false, error: t('search.warn.pickSource'), comics: [], total: 0, hasMore: false, page, sourceId }
  }
  searchPage.value = page
  latestMode.value = true
  const outcome = await sourceStore.latestOn(source, page)
  if (!outcome.ok) {
    return { ok: false, error: outcome.error, comics: [], total: 0, hasMore: false, page, sourceId }
  }
  sourceSearched.value = true
  return {
    ok: true,
    comics: outcome.data.comics.map((comic) => ({ id: comic.id, title: comic.title })),
    total: outcome.data.comics.length,
    hasMore: outcome.data.hasMore,
    page,
    sourceId,
  }
}

/** 重新载入当前结果的某一页(搜索结果或`最新`列表) */
export async function reloadBrowsePage(page: number): Promise<BrowseSearchResult> {
  return latestMode.value ? browseLatest(page) : runBrowseSearch(lastKeyword.value, page, searchMode.value, sortSelected.value)
}
