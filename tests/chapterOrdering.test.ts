/** 章节编号解析规则与排序/过滤的测试(规则实现在`src/panes/ChapterPane/chapterOrdering.ts`) */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  isAbnormalChapterTitle,
  isFilterReliable,
  isNormalChapterTitle,
  isVolumeChapterTitle,
  orderChapters,
  parseChapterNumber,
} from '../src/panes/ChapterPane/chapterOrdering.ts'
import type { ChapterInfo } from '../src/bindings.ts'

/** 用标题快速构造章节对象 */
function chapter(title: string, id = 0): ChapterInfo {
  return { chapterId: id, chapterTitle: title, order: 0, isPdfExported: false, isCbzExported: false }
}

test('抓编号: 第N話/范围/小数/前导零', () => {
  assert.equal(parseChapterNumber('第1話'), 1)
  assert.equal(parseChapterNumber('第012话'), 12)
  assert.equal(parseChapterNumber('第12-14話'), 12)
  assert.equal(parseChapterNumber('第 1.5 话'), 1.5)
  assert.equal(parseChapterNumber('第2彈'), 2)
  assert.equal(parseChapterNumber('第12回 标题'), 12)
})

test('抓编号: 中文数字', () => {
  assert.equal(parseChapterNumber('第一百二十三話'), 123)
  assert.equal(parseChapterNumber('第十二话'), 12)
  assert.equal(parseChapterNumber('第二十話'), 20)
  assert.equal(parseChapterNumber('第一零零話'), 100)
  assert.equal(parseChapterNumber('两百年后的第9話'), 9)
})

test('抓编号: Ch./Chapter/#/开头数字样式', () => {
  assert.equal(parseChapterNumber('Ch.5'), 5)
  assert.equal(parseChapterNumber('chapter 10'), 10)
  assert.equal(parseChapterNumber('EP3'), 3)
  assert.equal(parseChapterNumber('#7 特別版'), 7)
  assert.equal(parseChapterNumber('001'), 1)
  assert.equal(parseChapterNumber('003-006'), 3)
  assert.equal(parseChapterNumber('[12] 標題'), 12)
  assert.equal(parseChapterNumber('(12) 標題'), 12)
  assert.equal(parseChapterNumber('012.标题'), 12)
})

test('抓编号: 抓不到的返回null', () => {
  assert.equal(parseChapterNumber('番外篇'), null)
  assert.equal(parseChapterNumber('完結感言'), null)
  assert.equal(parseChapterNumber('公告：休刊一周'), null)
  assert.equal(parseChapterNumber(''), null)
})

test('抓编号: 词边界不误命中单词内部', () => {
  assert.equal(parseChapterNumber('Peach'), null)
  assert.equal(parseChapterNumber('Shopping 2'), null)
})

test('抓编号: 单行本样式(第N卷/Vol.N/卷N/单行本N)', () => {
  assert.equal(parseChapterNumber('第01卷'), 1)
  assert.equal(parseChapterNumber('第十二卷'), 12)
  assert.equal(parseChapterNumber('第 1.5 卷'), 1.5)
  assert.equal(parseChapterNumber('05卷'), 5)
  assert.equal(parseChapterNumber('卷4'), 4)
  assert.equal(parseChapterNumber('Vol.2'), 2)
  assert.equal(parseChapterNumber('Volume 3'), 3)
  assert.equal(parseChapterNumber('单行本5'), 5)
  assert.equal(parseChapterNumber('第1捲'), 1)
  assert.equal(parseChapterNumber('第2巻'), 2)
})

test('单行本分类: 卷/Vol/单行本 算单行本，话不算', () => {
  assert.equal(isVolumeChapterTitle('第01卷'), true)
  assert.equal(isVolumeChapterTitle('第十二卷'), true)
  assert.equal(isVolumeChapterTitle('05卷'), true)
  assert.equal(isVolumeChapterTitle('卷4'), true)
  assert.equal(isVolumeChapterTitle('Vol.2'), true)
  assert.equal(isVolumeChapterTitle('Volume 3'), true)
  assert.equal(isVolumeChapterTitle('單行本'), true)
  assert.equal(isVolumeChapterTitle('单行本5'), true)
  assert.equal(isVolumeChapterTitle('第10話'), false)
  assert.equal(isVolumeChapterTitle('Ch.5'), false)
  assert.equal(isVolumeChapterTitle('[001] 开端'), false)
  // 话标题里带"卷/捲"字但不带编号的不误判成单行本
  assert.equal(isVolumeChapterTitle('第5話 捲土重來'), false)
})

test('非正常章节关键词', () => {
  assert.equal(isAbnormalChapterTitle('番外1'), true)
  assert.equal(isAbnormalChapterTitle('第5話 番外'), true)
  assert.equal(isAbnormalChapterTitle('新年賀圖'), true)
  assert.equal(isAbnormalChapterTitle('第5話'), false)
  assert.equal(isNormalChapterTitle('第5話'), true)
  assert.equal(isNormalChapterTitle('番外1'), false)
  // 有编号但命中关键词也不算正常章节
  assert.equal(isNormalChapterTitle('特別篇 第3話'), false)
  assert.equal(isNormalChapterTitle('第17卷番外'), false)
  // 完结之类的状态词常挂在正式章节标题末尾，有编号的就是正常章节(最终话不能被过滤掉)
  assert.equal(isNormalChapterTitle('第120話 完結'), true)
  assert.equal(isAbnormalChapterTitle('第120話 完結'), false)
  assert.equal(isNormalChapterTitle('完結'), false)
  assert.equal(isAbnormalChapterTitle('完結'), true)
})

test('过滤规则可靠性: 一半以上抓得到编号才算可靠', () => {
  const good = ['第1話', '第2話', '第3話'].map((title) => chapter(title))
  assert.equal(isFilterReliable(good), true)
  const bad = ['第1話', '番外篇', '公告'].map((title) => chapter(title))
  assert.equal(isFilterReliable(bad), false)
  assert.equal(isFilterReliable([]), false)
})

test('排序: 顺向/逆向保持原顺序或反转', () => {
  const chapters = [chapter('第3話', 3), chapter('第1話', 1), chapter('第2話', 2)]
  assert.deepEqual(
    orderChapters(chapters, 'site', false).map((c) => c.chapterId),
    [3, 1, 2],
  )
  assert.deepEqual(
    orderChapters(chapters, 'siteReversed', false).map((c) => c.chapterId),
    [2, 1, 3],
  )
  // 不改变原数组
  assert.equal(chapters[0].chapterId, 3)
})

test('排序: 编号升序/降序，抓不到编号的排最后', () => {
  const chapters = [chapter('第10話', 10), chapter('第2話', 2), chapter('公告', 99), chapter('第1話', 1)]
  assert.deepEqual(
    orderChapters(chapters, 'numberAsc', false).map((c) => c.chapterId),
    [1, 2, 10, 99],
  )
  assert.deepEqual(
    orderChapters(chapters, 'numberDesc', false).map((c) => c.chapterId),
    [10, 2, 1, 99],
  )
})

test('过滤: 隐藏非正常章节，规则不可靠时不过滤', () => {
  const chapters = [chapter('第2話', 2), chapter('番外1', 91), chapter('第1話', 1), chapter('公告', 92)]
  // 规则可靠(一半以上有编号)，过滤生效
  assert.deepEqual(
    orderChapters(chapters, 'site', true).map((c) => c.chapterId),
    [2, 1],
  )
  // 关闭过滤(全显调试)时全部显示
  assert.deepEqual(
    orderChapters(chapters, 'site', false).map((c) => c.chapterId),
    [2, 91, 1, 92],
  )
  // 规则不可靠的漫画不过滤
  const unreliable = [chapter('第1話', 1), chapter('番外篇', 92), chapter('公告', 93)]
  assert.deepEqual(
    orderChapters(unreliable, 'site', true).map((c) => c.chapterId),
    [1, 92, 93],
  )
})

test('排序+过滤组合: 新到旧且隐藏杂篇', () => {
  const chapters = [
    chapter('第1話', 1),
    chapter('番外5', 95),
    chapter('第3話', 3),
    chapter('第2話', 2),
    chapter('公告', 96),
  ]
  assert.deepEqual(
    orderChapters(chapters, 'numberDesc', true).map((c) => c.chapterId),
    [3, 2, 1],
  )
})

test('类型过滤: 全部/只看话/只看单行本', () => {
  const chapters = [
    chapter('第1話', 1),
    chapter('第1卷', 51),
    chapter('第2話', 2),
    chapter('第2卷', 52),
    chapter('公告', 99),
  ]
  // 类型过滤与「只看正常章节」叠加
  assert.deepEqual(
    orderChapters(chapters, 'site', true, 'episode').map((c) => c.chapterId),
    [1, 2],
  )
  assert.deepEqual(
    orderChapters(chapters, 'site', true, 'volume').map((c) => c.chapterId),
    [51, 52],
  )
  // all 保持原顺序(与默认行为一致)
  assert.deepEqual(
    orderChapters(chapters, 'site', true, 'all').map((c) => c.chapterId),
    [1, 51, 2, 52],
  )
  // 类型+编号排序组合: 单行本从新到旧
  assert.deepEqual(
    orderChapters(chapters, 'numberDesc', true, 'volume').map((c) => c.chapterId),
    [52, 51],
  )
  // 关闭正常过滤时只按类型过滤(公告也是话类型，会留下)
  assert.deepEqual(
    orderChapters(chapters, 'site', false, 'episode').map((c) => c.chapterId),
    [1, 2, 99],
  )
})
