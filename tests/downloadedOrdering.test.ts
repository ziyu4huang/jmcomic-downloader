/** 本地库存搜索/排序规则的测试(规则实现在`src/panes/DownloadedPane/downloadedOrdering.ts`) */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DOWNLOADED_SORT_MODES,
  filterComics,
  sortComics,
  visibleDownloadedComics,
} from '../src/panes/DownloadedPane/downloadedOrdering.ts'
import type { Comic } from '../src/bindings.ts'

/** 测试只用到这几个字段，其余字段与本规则无关 */
function comic(id: number, name: string, authors: string[] = [], addtime = '2026-01-01 00:00:00'): Comic {
  return { id, name, author: authors, addtime } as unknown as Comic
}

test('排序方式清单包含全部模式', () => {
  assert.deepEqual(DOWNLOADED_SORT_MODES, ['default', 'titleAsc', 'titleDesc', 'recent'])
})

test('搜索: 标题不分大小写命中', () => {
  const comics = [comic(1, 'Alice in Wonderland'), comic(2, '明日之丈')]
  assert.deepEqual(filterComics(comics, 'alice').map((c) => c.id), [1])
  assert.deepEqual(filterComics(comics, 'WONDER').map((c) => c.id), [1])
  assert.deepEqual(filterComics(comics, '明日').map((c) => c.id), [2])
})

test('搜索: 作者任一命中即可，关键词先trim', () => {
  const comics = [comic(1, 'A', ['田中太郎', 'Yamada']), comic(2, 'B', ['鈴木'])]
  assert.deepEqual(filterComics(comics, '田中').map((c) => c.id), [1])
  assert.deepEqual(filterComics(comics, 'yamada').map((c) => c.id), [1])
  assert.deepEqual(filterComics(comics, '  鈴木  ').map((c) => c.id), [2])
  assert.deepEqual(filterComics(comics, '佐藤').length, 0)
})

test('搜索: 空关键词返回全部(原数组)', () => {
  const comics = [comic(1, 'A'), comic(2, 'B')]
  assert.deepEqual(filterComics(comics, ''), comics)
  assert.deepEqual(filterComics(comics, '   '), comics)
})

test('排序: 标题升序/降序，default不重排，都不改原数组', () => {
  const comics = [comic(1, 'coco'), comic(2, 'Alpha'), comic(3, 'beta')]
  const asc = sortComics(comics, 'titleAsc')
  assert.deepEqual(asc.map((c) => c.id), [2, 3, 1])
  const desc = sortComics(comics, 'titleDesc')
  assert.deepEqual(desc.map((c) => c.id), [1, 3, 2])
  assert.deepEqual(sortComics(comics, 'default').map((c) => c.id), [1, 2, 3])
  // 原数组顺序不受影响
  assert.deepEqual(comics.map((c) => c.id), [1, 2, 3])
})

test('排序: recent按addtime新到旧，无效时间当最早', () => {
  const comics = [
    comic(1, '旧', [], '2026-01-01 08:00:00'),
    comic(2, '新', [], '2026-12-01 10:00:00'),
    comic(3, '坏', [], 'not-a-date'),
  ]
  assert.deepEqual(sortComics(comics, 'recent').map((c) => c.id), [2, 1, 3])
})

test('组合: 搜索过滤后排序', () => {
  const comics = [
    comic(1, 'Attack beta', ['taro'], '2026-01-01 00:00:00'),
    comic(2, 'attack alpha', ['hanako'], '2026-06-01 00:00:00'),
    comic(3, '无关系', ['taro'], '2026-12-01 00:00:00'),
  ]
  const visible = visibleDownloadedComics(comics, 'attack', 'recent')
  assert.deepEqual(visible.map((c) => c.id), [2, 1])
  // 作者也能搜到
  assert.deepEqual(visibleDownloadedComics(comics, 'hanako', 'default').map((c) => c.id), [2])
})
