/** 下载任务快照(`getDownloadTasks`)→ 进度表(`store.progresses`)的恢复逻辑。
 *
 * 后端启动时恢复的队列不发`TaskCreate`事件(启动阶段前端收不到)，
 * 前端就绪后靠拉快照把恢复的任务补进进度表。
 * 只用`import type`引用类型，纯逻辑可在node测试里直接跑(`node --test tests/`) */
import type { Comic, DownloadTaskState, DownloadTasksSnapshot } from '../../bindings.ts'
import type { ProgressData } from '../../types.ts'

/** indicator的构造方式由调用方注入(文案需要vue-i18n，纯逻辑拿不到) */
export type IndicatorBuilder = (state: DownloadTaskState, done: number, total: number) => string

export function queueSnapshotToProgresses(
  snapshot: DownloadTasksSnapshot,
  buildIndicator: IndicatorBuilder,
): Map<number, ProgressData> {
  const progresses = new Map<number, ProgressData>()

  // 同一本漫画只存一份，它的所有任务共享同一个comic对象
  // (界面里对comic的同步修改——比如章节下完标记isDownloaded——对所有任务一起生效)
  const comicsById = new Map<number, Comic>()
  for (const comic of snapshot.comics) {
    comicsById.set(comic.id, comic)
  }

  for (const task of snapshot.tasks) {
    const comic = comicsById.get(task.comicId)
    if (comic === undefined) {
      continue
    }
    const chapterInfo = comic.chapterInfos.find((chapter) => chapter.chapterId === task.chapterId)
    // 引用不到章节的任务(漫画章节表对不上)跳过，界面不该出现悬空进度
    if (chapterInfo === undefined) {
      continue
    }

    progresses.set(task.chapterId, {
      state: task.state,
      comic,
      chapterInfo,
      downloadedImgCount: task.downloadedImgCount,
      totalImgCount: task.totalImgCount,
      // 总数为0(还没取到过图片数)时没有可显示的百分比，界面退化为只显示文字
      percentage: task.totalImgCount > 0 ? (task.downloadedImgCount / task.totalImgCount) * 100 : 0,
      indicator: buildIndicator(task.state, task.downloadedImgCount, task.totalImgCount),
    })
  }

  return progresses
}
