/**
 * 下载队列的批量操作(面板按钮与agentBridge共用):
 * - 全部暂停: 对所有Pending/Downloading任务逐个发暂停指令
 * - 全部恢复: 对所有Paused任务逐个发恢复指令
 * 逐个走现有的单任务指令，避免后端再加批量接口；返回成功影响的任务数
 */
import { commands } from '../../bindings.ts'
import type { ProgressData } from '../../types.ts'

/** 逐个下发指令并数成功数(单个指令抛异常不影响其它指令的结果统计) */
async function runAll(jobs: Array<Promise<{ status: 'ok' | 'error' }>>): Promise<number> {
  const settled = await Promise.allSettled(jobs)
  return settled.filter((result) => result.status === 'fulfilled' && result.value.status === 'ok').length
}

/** 全部暂停(Pending/Downloading才算可暂停)，返回成功数 */
export async function pauseAllDownloadTasks(progresses: Map<number, ProgressData>): Promise<number> {
  const jobs: Array<Promise<{ status: 'ok' | 'error' }>> = []
  for (const [chapterId, { state }] of progresses) {
    if (state === 'Pending' || state === 'Downloading') {
      jobs.push(commands.pauseDownloadTask(chapterId))
    }
  }
  return runAll(jobs)
}

/** 全部恢复(Paused才算可恢复)，返回成功数 */
export async function resumeAllDownloadTasks(progresses: Map<number, ProgressData>): Promise<number> {
  const jobs: Array<Promise<{ status: 'ok' | 'error' }>> = []
  for (const [chapterId, { state }] of progresses) {
    if (state === 'Paused') {
      jobs.push(commands.resumeDownloadTask(chapterId))
    }
  }
  return runAll(jobs)
}
