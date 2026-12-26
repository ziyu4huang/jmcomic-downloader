/** 阅读进度换算的测试: 会话的章节集合变化后仍能跳回原来那一章的那一页 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { resolveProgressPage } from '../src/reader/progress.ts'

const chapters = [
  { title: '第1话', pageStart: 0, pageCount: 20 },
  { title: '第2话', pageStart: 20, pageCount: 20 },
  { title: '第3话', pageStart: 40, pageCount: 20 },
]

describe('resolveProgressPage', () => {
  it('记录时有章节信息: 按章节标题+章内页码找回，前面插入了新章节也不会漂移', () => {
    // 上次读的时候第2话是第0章(新到旧)，页码3；之后又下载了第3话排在它前面
    const progress = { pageIndex: 3, chapterIndex: 0, updatedAt: 0, chapterTitle: '第2话', pageInChapter: 3 }
    assert.equal(resolveProgressPage(progress, chapters, 1000), 23)
  })

  it('记录的那一章这次不在会话里: 退回全局页码', () => {
    const progress = { pageIndex: 7, chapterIndex: 0, updatedAt: 0, chapterTitle: '被删掉的话', pageInChapter: 7 }
    assert.equal(resolveProgressPage(progress, chapters, 1000), 7)
  })

  it('旧版本只存了页码(没有章节信息): 照旧按页码恢复', () => {
    assert.equal(resolveProgressPage({ pageIndex: 25, chapterIndex: 1, updatedAt: 0 }, chapters, 1000), 25)
  })

  it('章内页码超出这一章现在的页数(章节被重新下载变短)时落在该章最后一页', () => {
    const progress = { pageIndex: 39, chapterIndex: 1, updatedAt: 0, chapterTitle: '第2话', pageInChapter: 19 }
    assert.equal(resolveProgressPage(progress, chapters, 1000), 39)
  })

  it('从头开始(第0页)或页码无效时不恢复；超出会话总页数时夹到最后一页', () => {
    assert.equal(resolveProgressPage({ pageIndex: 0, chapterIndex: 0, updatedAt: 0 }, chapters, 1000), undefined)
    assert.equal(resolveProgressPage({ pageIndex: Number.NaN, chapterIndex: 0, updatedAt: 0 }, chapters, 1000), undefined)
    assert.equal(resolveProgressPage({ pageIndex: 500, chapterIndex: 0, updatedAt: 0 }, chapters, 59), 59)
  })

  it('PDF等单章会话: 章内页码就是全局页码', () => {
    const single = [{ title: 'book.pdf', pageStart: 0, pageCount: 300 }]
    const progress = { pageIndex: 120, chapterIndex: 0, updatedAt: 0, chapterTitle: 'book.pdf', pageInChapter: 120 }
    assert.equal(resolveProgressPage(progress, single, Number.POSITIVE_INFINITY), 120)
  })
})
