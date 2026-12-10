/** 下载队列快照恢复逻辑的测试(实现在`src/panes/ProgressesPane/queueSnapshot.ts`) */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { queueSnapshotToProgresses } from '../src/panes/ProgressesPane/queueSnapshot.ts'
import type { Comic, DownloadTaskState, DownloadTasksSnapshot } from '../src/bindings.ts'

/** 与TaskUpdate事件一致的indicator构造(测试里用简化版验证快照走的是同一逻辑) */
const buildIndicator = (state: DownloadTaskState, done: number, total: number): string => {
  const names: Record<DownloadTaskState, string> = {
    Pending: '排队中',
    Downloading: '下载中',
    Paused: '已暂停',
    Completed: '下载完成',
    Failed: '下载失败',
  }
  return total !== 0 ? `${names[state]} ${done}/${total}` : names[state]
}

/** 测试只用到这几个字段，其余字段与本逻辑无关 */
function comic(id: number, chapterIds: number[]): Comic {
  return {
    id,
    name: `漫画${id}`,
    chapterInfos: chapterIds.map((chapterId) => ({
      chapterId,
      chapterTitle: `第${chapterId}话`,
    })),
  } as unknown as Comic
}

function snapshot(
  comics: Comic[],
  tasks: { chapterId: number; comicId: number; state: DownloadTaskState; done: number; total: number }[],
): DownloadTasksSnapshot {
  return {
    comics,
    tasks: tasks.map((task) => ({
      chapterId: task.chapterId,
      comicId: task.comicId,
      state: task.state,
      downloadedImgCount: task.done,
      totalImgCount: task.total,
    })),
  }
}

test('同一本漫画只带一份，多个任务共享同一个comic对象', () => {
  const oneComic = comic(100, [1, 2])
  const result = queueSnapshotToProgresses(
    snapshot([oneComic], [
      { chapterId: 1, comicId: 100, state: 'Paused', done: 5, total: 10 },
      { chapterId: 2, comicId: 100, state: 'Failed', done: 0, total: 10 },
    ]),
    buildIndicator,
  )

  assert.equal(result.size, 2)
  const task1 = result.get(1)
  const task2 = result.get(2)
  assert.ok(task1 && task2)
  // 同一本漫画：两个任务引用的是同一个对象，改一个另一个也变
  assert.equal(task1.comic, task2.comic)
  assert.equal(task1.comic.id, 100)
})

test('按chapterId建键，chapterInfo取自漫画章节列表', () => {
  const result = queueSnapshotToProgresses(
    snapshot([comic(1, [11, 12])], [
      { chapterId: 12, comicId: 1, state: 'Downloading', done: 3, total: 20 },
    ]),
    buildIndicator,
  )

  const progress = result.get(12)
  assert.ok(progress)
  assert.equal(progress.chapterInfo.chapterId, 12)
  assert.equal(progress.chapterInfo.chapterTitle, '第12话')
  assert.equal(progress.state, 'Downloading')
  assert.equal(progress.downloadedImgCount, 3)
  assert.equal(progress.totalImgCount, 20)
})

test('找不到章节的任务被跳过，不产生悬空进度', () => {
  const result = queueSnapshotToProgresses(
    snapshot(
      [comic(1, [11])],
      [
        { chapterId: 11, comicId: 1, state: 'Paused', done: 1, total: 2 },
        { chapterId: 99, comicId: 1, state: 'Pending', done: 0, total: 0 }, // 章节表里没有
        { chapterId: 50, comicId: 404, state: 'Paused', done: 0, total: 0 }, // 漫画不存在
      ],
    ),
    buildIndicator,
  )

  assert.equal(result.size, 1)
  assert.ok(result.has(11))
})

test('总数为0时percentage不产生NaN，indicator退化为纯文字', () => {
  const result = queueSnapshotToProgresses(
    snapshot([comic(1, [11])], [
      { chapterId: 11, comicId: 1, state: 'Pending', done: 0, total: 0 },
    ]),
    buildIndicator,
  )

  const progress = result.get(11)
  assert.ok(progress)
  assert.equal(progress.percentage, 0)
  assert.equal(Number.isNaN(progress.percentage), false)
  assert.equal(progress.indicator, '排队中')
})

test('indicator与实时事件(TaskUpdate)的文案一致', () => {
  const cases: { state: DownloadTaskState; done: number; total: number }[] = [
    { state: 'Paused', done: 7, total: 30 },
    { state: 'Failed', done: 0, total: 5 },
    { state: 'Downloading', done: 1, total: 2 },
  ]
  const tasks = cases.map((c, i) => ({ chapterId: i + 1, comicId: 1, ...c }))
  const result = queueSnapshotToProgresses(snapshot([comic(1, tasks.map((t) => t.chapterId))], tasks), buildIndicator)

  cases.forEach((c, i) => {
    const progress = result.get(i + 1)
    assert.ok(progress)
    assert.equal(progress.indicator, buildIndicator(c.state, c.done, c.total))
  })
})

test('percentage与TaskUpdate的算法一致(带进度)', () => {
  const result = queueSnapshotToProgresses(
    snapshot([comic(1, [11])], [
      { chapterId: 11, comicId: 1, state: 'Paused', done: 5, total: 20 },
    ]),
    buildIndicator,
  )

  const progress = result.get(11)
  assert.ok(progress)
  // TaskUpdate: (downloadedImgCount / totalImgCount) * 100
  assert.equal(progress.percentage, (5 / 20) * 100)
})
