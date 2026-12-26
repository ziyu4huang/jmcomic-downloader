/**
 * 阅读进度的读写与换算(纯函数部分node --test可测)
 * 进度按漫画ID/文件路径记在localStorage里；全局页码会随会话章节集合变化而平移，所以同时记下章节与章内页码
 */
import type { ReaderChapterInfo } from '../bindings.ts'

const PROGRESS_KEY = 'reader.progress.v1'

/** 某本漫画/某个文件的阅读进度(上次看到的页) */
export interface ReaderProgress {
  pageIndex: number
  /** 记录时的章节下标(仅展示用，恢复靠pageIndex) */
  chapterIndex: number
  updatedAt: number
  /** 记录时所在章节的标题与章内页码: 之后又下载了新章节、全局页码整体平移时靠它们跳回原来的位置 */
  chapterTitle?: string
  pageInChapter?: number
}

/** 把存下来的进度换算成这次会话里的页码。
    会话里的章节集合会变(又下载了新章节)，全局页码随之整体平移，所以优先按"章节标题+章内页码"找回原位；
    那一章这次不在会话里(被删了)才退回全局页码。返回undefined=从头开始 */
export function resolveProgressPage(progress: ReaderProgress, chapters: ReaderChapterInfo[], limit: number): number | undefined {
  let page = progress.pageIndex
  if (progress.chapterTitle !== undefined) {
    const chapter = chapters.find((item) => item.title === progress.chapterTitle)
    if (chapter !== undefined) {
      const offset = Math.min(Math.max(progress.pageInChapter ?? 0, 0), Math.max(chapter.pageCount - 1, 0))
      page = chapter.pageStart + offset
    }
  }
  if (!Number.isFinite(page) || page <= 0) {
    return undefined
  }
  return Math.min(page, limit)
}

function loadProgressMap(): Map<string, ReaderProgress> {
  const map = new Map<string, ReaderProgress>()
  try {
    const raw = localStorage.getItem(PROGRESS_KEY)
    if (raw !== null) {
      const parsed = JSON.parse(raw) as Record<string, ReaderProgress>
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value?.pageIndex === 'number' && value.pageIndex >= 0) {
          map.set(key, value)
        }
      }
    }
  } catch {
    // 进度读不出来就当没有，不影响打开
  }
  return map
}

export function saveProgressValue(key: string, progress: ReaderProgress): void {
  try {
    const map = loadProgressMap()
    map.set(key, progress)
    const plain: Record<string, ReaderProgress> = {}
    for (const [entryKey, entryValue] of map) {
      plain[entryKey] = entryValue
    }
    localStorage.setItem(PROGRESS_KEY, JSON.stringify(plain))
  } catch {
    // localStorage不可用就放弃持久化，不影响使用
  }
}

/** 查某本漫画/文件的已存进度 */
export function loadProgress(key: string): ReaderProgress | undefined {
  return loadProgressMap().get(key)
}
