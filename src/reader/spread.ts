/**
 * 阅读器的跨页划分与显示顺序(纯函数，node --test可测)
 * 配对规则：竖页两两拼合、横页(原书跨页扫描图)单独显示、封面可选单独显示
 */

/** 页面的原始宽高(像素)。图片来自naturalWidth/Height，PDF页面来自pdf.js的viewport */
export interface PageDim {
  width: number
  height: number
}

/** 一个跨页：一起显示的页面下标(长度1或2)，`start`是其中最小的下标 */
export interface Spread {
  start: number
  pages: number[]
}

/** 双页模式下，一个跨页的左右两个位置(下标为`undefined`表示空白的半页) */
export interface SpreadDisplay {
  left: number | undefined
  right: number | undefined
}

/** 宽超过高的1.05倍视为横页，单独占一屏显示 */
const LANDSCAPE_RATIO = 1.05

function isLandscape(pageIndex: number, dims: Map<number, PageDim>): boolean {
  const dim = dims.get(pageIndex)
  if (dim === undefined) {
    // 尺寸未知的页面按竖页处理(与相邻页拼合)
    return false
  }
  return dim.width > dim.height * LANDSCAPE_RATIO
}

/** 计算整份页面列表的跨页划分 */
export function computeSpreads(
  pageCount: number,
  dims: Map<number, PageDim>,
  options: { double: boolean; coverAlone: boolean },
): Spread[] {
  if (!options.double) {
    return Array.from({ length: pageCount }, (_, index) => ({ start: index, pages: [index] }))
  }
  const spreads: Spread[] = []
  let index = 0
  if (options.coverAlone && pageCount > 0) {
    // 封面(第一页)单独显示，不与第二页拼在一起
    spreads.push({ start: 0, pages: [0] })
    index = 1
  }
  while (index < pageCount) {
    if (isLandscape(index, dims)) {
      spreads.push({ start: index, pages: [index] })
      index += 1
      continue
    }
    const next = index + 1
    if (next < pageCount && !isLandscape(next, dims)) {
      spreads.push({ start: index, pages: [index, next] })
      index += 2
    } else {
      // 没有可拼的下一页，或下一页是横页，单独显示
      spreads.push({ start: index, pages: [index] })
      index += 1
    }
  }
  return spreads
}

/** 页面下标所在的跨页序号(spreads按`start`升序，二分查找) */
export function spreadIndexForPage(spreads: Spread[], pageIndex: number): number {
  let low = 0
  let high = spreads.length - 1
  let found = 0
  while (low <= high) {
    const mid = (low + high) >> 1
    if (spreads[mid].start <= pageIndex) {
      found = mid
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  return found
}

/**
 * 跨页在画面上的左右排布：日漫(rtl)先读的页在右边，欧美(ltr)先读的页在左边
 * 单页跨页：ltr落在右半(左半空白)，rtl落在左半(右半空白)，与真实书本一致
 */
export function spreadDisplay(spread: Spread, direction: 'rtl' | 'ltr'): SpreadDisplay {
  if (spread.pages.length === 1) {
    return direction === 'ltr' ? { left: undefined, right: spread.pages[0] } : { left: spread.pages[0], right: undefined }
  }
  const [first, second] = spread.pages
  return direction === 'ltr' ? { left: first, right: second } : { left: second, right: first }
}
