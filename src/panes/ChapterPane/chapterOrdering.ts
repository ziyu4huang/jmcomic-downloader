/**
 * 章节列表的排序与过滤规则(下载/导出两个面板共用):
 * - 用规则从章节标题里抓章节编号(支持阿拉伯数字与中文数字)，抓得到编号才算「正常章节」
 * - 标题带番外/公告等关键词的也算「非正常章节」，可以过滤掉
 * - 「只看正常章节」默认开启，关掉就能全显(除错用)，非正常章节会以半透明样式区分
 * - 编号排序的抓取规则在全漫画大部分章节都抓不到编号时自动失效(规则不可靠时不过滤，避免整本被隐藏)
 * - 单行本(第N卷/Vol.N)与连载话(第N話)混在一起的漫画可按类型切换显示: 全部/只看话/只看单行本
 * 纯函数与本模块导出的规则都由 tests/chapterOrdering.test.ts 覆盖
 */
import { computed, ref } from 'vue'
import type { Ref } from 'vue'
import type { ChapterInfo } from '../../bindings.ts'

/** 章节面板的模式: 下载(勾选未下载的章节) / 导出(勾选已下载的章节) */
export type ChapterPaneMode = 'download' | 'export'

/** 章节的排序方式 */
export type ChapterSortMode =
  /** 顺向: 来源站点的原始顺序 */
  | 'site'
  /** 逆向: 原始顺序反过来 */
  | 'siteReversed'
  /** 旧到新: 按抓到的章节编号升序 */
  | 'numberAsc'
  /** 新到旧: 按抓到的章节编号降序 */
  | 'numberDesc'

export const CHAPTER_SORT_MODES: readonly ChapterSortMode[] = ['site', 'siteReversed', 'numberAsc', 'numberDesc']

/** 章节类型过滤: 全部 / 只看连载话(第N話) / 只看单行本(第N卷) */
export type ChapterTypeFilter =
  /** 全部显示 */
  | 'all'
  /** 只看连载话(第N話型) */
  | 'episode'
  /** 只看单行本(第N卷/Vol.N型) */
  | 'volume'

export const CHAPTER_TYPE_FILTERS: readonly ChapterTypeFilter[] = ['all', 'episode', 'volume']

// 排序与过滤设置是模块级单例: 下载/导出面板共用同一份，切换分页不打架
const sortMode = ref<ChapterSortMode>('site')
const filterAbnormal = ref<boolean>(true)
const chapterType = ref<ChapterTypeFilter>('all')

/** 读取共用的排序设置(下载/导出面板与agentBridge都用这个) */
export function chapterOrderingState(): {
  sortMode: Ref<ChapterSortMode>
  filterAbnormal: Ref<boolean>
  chapterType: Ref<ChapterTypeFilter>
} {
  return { sortMode, filterAbnormal, chapterType }
}

// region 章节编号解析规则

/** 中文数字 → 数值(支持零〇一二三四五六七八九十百千两) */
function cnNumeralToNumber(text: string): number | null {
  const digits: Record<string, number> = {
    零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 兩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
  }
  const units: Record<string, number> = { 十: 10, 百: 100, 千: 1000 }
  let total = 0
  let section = 0
  let digit = -1
  for (const char of text) {
    if (char in digits) {
      digit = digit < 0 ? digits[char] : digit * 10 + digits[char]
    } else if (char in units) {
      section += (Math.max(digit, 0) || 1) * units[char]
      digit = -1
    } else {
      return null
    }
  }
  return total + section + Math.max(digit, 0)
}

/**
 * 从章节标题里抓章节编号，抓不到返回`null`
 * 规则按优先级依次尝试: 第N話/卷(含范围) → 第N話/卷(中文数字) → Ch./Chapter/Ep.# → Vol.# → #N → 单行本# → 卷# → N話/卷 → 开头的编号(含[001]/(12)/001-005样式)
 */
export function parseChapterNumber(title: string): number | null {
  const patterns: RegExp[] = [
    /第\s*(\d+(?:\.\d+)?)(?:\s*[-—–~至到]\s*\d+(?:\.\d+)?)?\s*[話话回卷捲巻集弹彈]/,
    /第\s*([零〇一二三四五六七八九十百千两兩]+)\s*[話话回卷捲巻集弹彈]/,
    /\b(?:chapter|ch|ep)\.?\s*(\d+(?:\.\d+)?)/i,
    /\bvol(?:ume)?\.?\s*(\d+(?:\.\d+)?)/i,
    /#\s*(\d+(?:\.\d+)?)/,
    /(?:单行本|單行本)\s*(\d+(?:\.\d+)?)/,
    /[卷捲巻]\s*(\d+(?:\.\d+)?)/,
    /(\d+(?:\.\d+)?)\s*[話话回卷捲巻集弹彈]/,
    /^[[(（【]\s*(\d+(?:\.\d+)?)/,
    /^\s*(\d+(?:\.\d+)?)(?:\s*[-—–~]\s*\d+(?:\.\d+)*)?/,
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(title)
    if (match === null) {
      continue
    }
    const raw = match[1]
    const number = Number(raw)
    // 中文数字要走转换
    if (Number.isNaN(number)) {
      const converted = cnNumeralToNumber(raw)
      if (converted !== null) {
        return converted
      }
      continue
    }
    return number
  }
  return null
}

// region 单行本/连载话分类

/** 「单行本」类标题的特征(第01卷/第十二卷/05卷/卷4/Vol.2/Volume 3/单行本5) */
const VOLUME_TITLE_PATTERN =
  /第\s*(?:\d+(?:\.\d+)?|[零〇一二三四五六七八九十百千两兩]+)\s*[卷捲巻]|[卷捲巻]\s*\d|\d\s*[卷捲巻]|(?:单行本|單行本)|\bvol(?:ume)?\.?\s*\d/i

/** 标题是否属于「单行本」(第N卷/Vol.N型)；否则视为连载话(第N話型) */
export function isVolumeChapterTitle(title: string): boolean {
  return VOLUME_TITLE_PATTERN.test(title)
}

// endregion

/** 杂篇关键词(番外/公告/贺图之类)，命中即视为非正常章节(即使抓得到编号，如`第17卷番外`) */
const ABNORMAL_KEYWORDS =
  /番外|外傳|外传|特別|特别|特典|短篇|公告|感言|花絮|雜圖|杂图|賀圖|贺图|封面|封底|插圖|插图|彩頁|彩页|活動|活动|通知|預告|预告|作者的话|作者的話|問卷|问卷|紀念|纪念/

/** 完结之类的状态词常出现在正式章节的标题末尾(`第120話 完結`)，只在抓不到编号时才算非正常章节 */
const STATUS_KEYWORDS = /完結|完结/

/** 标题是否「不像正常章节」(抓不到编号，或命中番外/公告等关键词) */
export function isAbnormalChapterTitle(title: string): boolean {
  return ABNORMAL_KEYWORDS.test(title) || (STATUS_KEYWORDS.test(title) && parseChapterNumber(title) === null)
}

/** 标题是否像正常章节(抓得到编号且不含杂篇关键词) */
export function isNormalChapterTitle(title: string): boolean {
  return parseChapterNumber(title) !== null && !isAbnormalChapterTitle(title)
}

/** 章节现在能不能加入下载: 已下载的、已经在队列里(未完成)的不用再下 */
export function isChapterDownloadable(chapter: ChapterInfo, queuedChapterIds: ReadonlySet<number>): boolean {
  return chapter.isDownloaded !== true && !queuedChapterIds.has(chapter.chapterId)
}

/**
 * 编号过滤规则对本漫画是否可靠: 至少一半章节抓得到编号才启用过滤，
 * 避免整个来源的标题格式都不匹配时把整本漫画隐藏
 */
export function isFilterReliable(chapters: ChapterInfo[]): boolean {
  if (chapters.length === 0) {
    return false
  }
  const parsed = chapters.filter((chapter) => parseChapterNumber(chapter.chapterTitle) !== null).length
  return parsed * 2 >= chapters.length
}

// endregion

/** 按编号排序，抓不到编号的章节排最后(两个方向一致)；同号的保持原始顺序(sort是稳定的) */
function sortByIdNumber(chapters: ChapterInfo[], direction: 1 | -1): ChapterInfo[] {
  return [...chapters].sort((a, b) => {
    const numberA = parseChapterNumber(a.chapterTitle)
    const numberB = parseChapterNumber(b.chapterTitle)
    if (numberA === null && numberB === null) {
      return 0
    }
    if (numberA === null) {
      return 1
    }
    if (numberB === null) {
      return -1
    }
    return (numberA - numberB) * direction
  })
}

/**
 * 对章节列表应用排序与过滤:
 * - `filterAbnormal`为`true`时隐藏非正常章节(规则不可靠的漫画不过滤)
 * - `chapterType`为`episode`/`volume`时只显示对应类型(连载话/单行本)
 * - 排序不改变原数组，返回新数组
 */
export function orderChapters(
  chapters: ChapterInfo[],
  mode: ChapterSortMode,
  filterAbnormal: boolean,
  chapterType: ChapterTypeFilter = 'all',
): ChapterInfo[] {
  const effectiveFilter = filterAbnormal && isFilterReliable(chapters)
  let filtered = effectiveFilter ? chapters.filter((chapter) => isNormalChapterTitle(chapter.chapterTitle)) : chapters
  if (chapterType !== 'all') {
    filtered = filtered.filter((chapter) => (chapterType === 'volume') === isVolumeChapterTitle(chapter.chapterTitle))
  }
  switch (mode) {
    case 'site':
      return filtered
    case 'siteReversed':
      return [...filtered].reverse()
    case 'numberAsc':
      return sortByIdNumber(filtered, 1)
    case 'numberDesc':
      return sortByIdNumber(filtered, -1)
  }
}

/**
 * 下载/导出面板共用的章节排序状态:
 * 传入面板的章节列表，返回列表的展示顺序与排序设置的响应式引用
 */
export function useChapterOrdering(chapterInfos: Ref<ChapterInfo[]>) {
  const visibleChapters = computed(() =>
    orderChapters(chapterInfos.value, sortMode.value, filterAbnormal.value, chapterType.value),
  )
  /** 非正常章节数(规则可靠才算，否则全部视为正常) */
  const abnormalCount = computed(() =>
    isFilterReliable(chapterInfos.value)
      ? chapterInfos.value.filter((chapter) => !isNormalChapterTitle(chapter.chapterTitle)).length
      : 0,
  )
  /** 单行本(第N卷/Vol.N)数量，大于0时界面上才显示类型切换 */
  const volumeCount = computed(() => chapterInfos.value.filter((chapter) => isVolumeChapterTitle(chapter.chapterTitle)).length)
  return {
    sortMode,
    filterAbnormal,
    chapterType,
    visibleChapters,
    abnormalCount,
    volumeCount,
    /** 连载话(第N話)数量，= 总数-单行本数 */
    episodeCount: computed(() => chapterInfos.value.length - volumeCount.value),
    /** 编号规则是否可靠(不可靠时过滤不生效，界面上要提示) */
    filterReliable: computed(() => isFilterReliable(chapterInfos.value)),
  }
}
