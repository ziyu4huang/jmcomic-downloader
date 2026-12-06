/** 解析队列的测试(并发上限与连续失败熔断)，实现在`src/source/resolveQueue.ts` */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runResolveQueue } from '../../src/source/resolveQueue.ts'

test('并发为1时按顺序串行执行', async () => {
  const order: number[] = []
  let running = 0
  let maxRunning = 0
  const result = await runResolveQueue(
    [1, 2, 3, 4],
    1,
    async (item) => {
      running += 1
      maxRunning = Math.max(maxRunning, running)
      await new Promise((resolve) => setTimeout(resolve, 5))
      order.push(item)
      running -= 1
      return true
    },
    () => {},
  )
  assert.deepEqual(order, [1, 2, 3, 4])
  assert.equal(maxRunning, 1)
  assert.equal(result.succeeded, 4)
  assert.equal(result.failed, 0)
  assert.equal(result.stoppedEarly, false)
})

test('连续三次失败就停止剩余队列并只报告一次', async () => {
  let ran = 0
  let stoppedReports = 0
  const result = await runResolveQueue(
    [1, 2, 3, 4, 5, 6],
    1,
    async () => {
      ran += 1
      return false
    },
    () => {
      stoppedReports += 1
    },
  )
  // 连续失败3次后停止，剩下的项不再跑
  assert.equal(ran, 3)
  assert.equal(stoppedReports, 1)
  assert.equal(result.stoppedEarly, true)
  assert.equal(result.failed, 3)
})

test('夹着成功就不会触发熔断', async () => {
  let ran = 0
  let stoppedReports = 0
  const result = await runResolveQueue(
    [1, 2, 3, 4, 5],
    1,
    async () => {
      ran += 1
      // 失败-成功-失败-成功-失败: 连续失败最多1次
      return ran % 2 === 0
    },
    () => {
      stoppedReports += 1
    },
  )
  assert.equal(ran, 5)
  assert.equal(stoppedReports, 0)
  assert.equal(result.stoppedEarly, false)
})

test('并发上限不会超过给定值', async () => {
  let running = 0
  let maxRunning = 0
  await runResolveQueue(
    Array.from({ length: 12 }, (_, i) => i),
    3,
    async () => {
      running += 1
      maxRunning = Math.max(maxRunning, running)
      await new Promise((resolve) => setTimeout(resolve, 10))
      running -= 1
      return true
    },
    () => {},
  )
  assert.equal(maxRunning, 3)
})
