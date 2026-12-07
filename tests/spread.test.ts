/** 阅读器跨页配对与显示顺序的测试(规则实现在`src/reader/spread.ts`) */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  computeSpreads,
  spreadDisplay,
  spreadIndexForPage,
  type PageDim,
} from '../src/reader/spread.ts'

/** 快速构造尺寸表：竖页portrait/横页landscape按名字标记 */
function dims(entries: Record<number, 'p' | 'l'>): Map<number, PageDim> {
  const map = new Map<number, PageDim>()
  for (const [index, kind] of Object.entries(entries)) {
    map.set(
      Number(index),
      kind === 'l' ? { width: 1600, height: 900 } : { width: 1000, height: 1500 },
    )
  }
  return map
}

function pageNumbers(spreads: { pages: number[] }[]): string {
  return spreads.map((spread) => spread.pages.join(',')).join('|')
}

test('单页模式：每页一个跨页', () => {
  const spreads = computeSpreads(5, new Map(), { double: false, coverAlone: true })
  assert.equal(pageNumbers(spreads), '0|1|2|3|4')
})

test('双页模式：封面单独显示，其余两两拼合', () => {
  const spreads = computeSpreads(8, new Map(), { double: true, coverAlone: true })
  assert.equal(pageNumbers(spreads), '0|1,2|3,4|5,6|7')
})

test('双页模式：不单独显示封面时从头拼合', () => {
  const spreads = computeSpreads(6, new Map(), { double: true, coverAlone: false })
  assert.equal(pageNumbers(spreads), '0,1|2,3|4,5')
})

test('双页模式：横页与相邻竖页都单独显示', () => {
  // 第2页(0基)与第4页是跨页大图：封面单独、1和3没有可拼的竖页也单独、5+6拼合
  const spreads = computeSpreads(7, dims({ 2: 'l', 4: 'l' }), { double: true, coverAlone: true })
  assert.equal(pageNumbers(spreads), '0|1|2|3|4|5,6')
})

test('尺寸未知的页面按竖页拼合', () => {
  const spreads = computeSpreads(5, dims({}), { double: true, coverAlone: true })
  assert.equal(pageNumbers(spreads), '0|1,2|3,4')
})

test('只有一页时单独显示', () => {
  const spreads = computeSpreads(1, new Map(), { double: true, coverAlone: true })
  assert.equal(pageNumbers(spreads), '0')
})

test('spreadIndexForPage：二分找到页面所在的跨页', () => {
  const spreads = computeSpreads(8, new Map(), { double: true, coverAlone: true })
  assert.equal(spreadIndexForPage(spreads, 0), 0)
  assert.equal(spreadIndexForPage(spreads, 1), 1)
  assert.equal(spreadIndexForPage(spreads, 2), 1)
  assert.equal(spreadIndexForPage(spreads, 3), 2)
  assert.equal(spreadIndexForPage(spreads, 7), 4)
})

test('spreadDisplay：ltr先读页在左，rtl先读页在右', () => {
  const spread = { start: 1, pages: [1, 2] }
  assert.deepEqual(spreadDisplay(spread, 'ltr'), { left: 1, right: 2 })
  assert.deepEqual(spreadDisplay(spread, 'rtl'), { left: 2, right: 1 })
})

test('spreadDisplay：单页跨页落在翻页侧(ltr右半/rtl左半)，另一半空白', () => {
  const cover = { start: 0, pages: [0] }
  assert.deepEqual(spreadDisplay(cover, 'ltr'), { left: undefined, right: 0 })
  assert.deepEqual(spreadDisplay(cover, 'rtl'), { left: 0, right: undefined })
})
