/**
 * 每源解析队列: 同源并发上限 + 连续失败熔断
 * 站点系统性故障(被限流/宕机)时，连着失败就停止剩余队列并只报告一次，
 * 避免几百章一个个失败、每章弹一条错误把站点越打越死
 * 不依赖任何外部模块，方便单元测试(tests/source/resolveQueue.test.ts)
 */

export interface ResolveQueueResult {
  succeeded: number
  failed: number
  /** 因连续失败而提前停止了剩余队列 */
  stoppedEarly: boolean
}

/** 连续失败多少次就停止剩余队列 */
export const MAX_CONSECUTIVE_FAILURES = 3

/**
 * 依次跑完`items`，最多`concurrency`个并发
 * `run`返回`true`算成功；连续`MAX_CONSECUTIVE_FAILURES`次失败后停止剩余项，
 * 停止时调用一次`onStopped`(只报告一次)
 */
export async function runResolveQueue<T>(
  items: T[],
  concurrency: number,
  run: (item: T) => Promise<boolean>,
  onStopped: () => void,
): Promise<ResolveQueueResult> {
  let next = 0
  let succeeded = 0
  let failed = 0
  let stoppedEarly = false
  let consecutiveFailures = 0

  const worker = async () => {
    while (next < items.length) {
      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        stoppedEarly = true
        return
      }
      const item = items[next++]
      const ok = await run(item)
      if (ok) {
        succeeded += 1
        consecutiveFailures = 0
      } else {
        failed += 1
        consecutiveFailures += 1
        if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          stoppedEarly = true
          return
        }
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, worker))

  if (stoppedEarly) {
    onStopped()
  }
  return { succeeded, failed, stoppedEarly }
}
