/**
 * 本地库存的搜索与排序规则(DownloadedPane与agentBridge共用):
 * - 搜索按标题与作者做不分大小写的子串匹配(作者任一命中即可)
 * - 排序: default=下载管理器的原始顺序 / titleAsc|titleDesc=标题 / recent=按加入时间新到旧
 * 纯函数由 tests/downloadedOrdering.test.ts 覆盖
 */
import { ref } from 'vue'
import type { Ref } from 'vue'
import type { Comic } from '../../bindings.ts'

/** 库存的排序方式 */
export type DownloadedSortMode =
  /** 原始顺序 */
  | 'default'
  /** 标题升序 */
  | 'titleAsc'
  /** 标题降序 */
  | 'titleDesc'
  /** 最近加入在前(按addtime新到旧) */
  | 'recent'

export const DOWNLOADED_SORT_MODES: readonly DownloadedSortMode[] = ['default', 'titleAsc', 'titleDesc', 'recent']

// 模块级单例: 面板与自动化工具共用同一份，切换分页不重置
const search = ref<string>('')
const sortMode = ref<DownloadedSortMode>('default')

/** 读取共用的搜索/排序设置(面板与agentBridge都用这个) */
export function downloadedOrderingState(): { search: Ref<string>, sortMode: Ref<DownloadedSortMode> } {
  return { search, sortMode }
}

/** 搜索过滤: 标题或任一作者含关键词(不分大小写)即命中 */
export function filterComics(comics: Comic[], keyword: string): Comic[] {
  const trimmed = keyword.trim().toLowerCase()
  if (trimmed === '') {
    return comics
  }
  return comics.filter(
    (comic) =>
      comic.name.toLowerCase().includes(trimmed) ||
      comic.author.some((author) => author.toLowerCase().includes(trimmed)),
  )
}

/** WebKit对"YYYY-MM-DD HH:mm:ss"的解析不稳定，补成ISO再parse，失败当最早 */
function parseAddtime(text: string): number {
  const value = Date.parse(text.trim().replace(' ', 'T'))
  return Number.isNaN(value) ? 0 : value
}

/** 按选定方式排序，不改变原数组 */
export function sortComics(comics: Comic[], mode: DownloadedSortMode): Comic[] {
  switch (mode) {
    case 'default':
      return comics
    case 'titleAsc':
      return [...comics].sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'))
    case 'titleDesc':
      return [...comics].sort((a, b) => b.name.localeCompare(a.name, 'zh-Hans-CN'))
    case 'recent':
      return [...comics].sort((a, b) => parseAddtime(b.addtime) - parseAddtime(a.addtime))
  }
}

/** 搜索+排序后的可见清单 */
export function visibleDownloadedComics(comics: Comic[], keyword: string, mode: DownloadedSortMode): Comic[] {
  return sortComics(filterComics(comics, keyword), mode)
}
