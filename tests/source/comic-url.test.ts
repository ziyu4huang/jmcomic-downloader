/**
 * `comicUrl`(漫画在来源站点上的网页地址)对着内置模板跑:
 * 链接显示在`修正元数据`的对话框里，点击后用系统浏览器打开
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHarness, loadTemplate } from '../extractor/harness.ts'
import { mergeSettings } from '../../src/source/types.ts'

/** 用默认设置建好harness(设置项的默认值来自模板的settingsSchema) */
async function createWithTemplate(id: string) {
  const script = loadTemplate(id)
  const { host } = createHarness(script)
  const meta = await host.describe(script)
  assert.equal(meta.ok, true, `${id}: ${meta.error ?? ''}`)
  const input = () => ({ sourceId: id, script, settings: mergeSettings(meta.data.settingsSchema, {}) })
  return { host, input }
}

test('jm-copy: comicUrl由网页域名和/album/漫画ID拼出', async () => {
  const { host, input } = await createWithTemplate('jm-copy')
  const outcome = await host.comicUrl(input(), '310489')
  assert.equal(outcome.ok, true, outcome.error)
  assert.equal(outcome.data, 'https://18comic.vip/album/310489')
})

test('baozimh: comicId本身就是路径，直接拼在网页域名后面', async () => {
  const { host, input } = await createWithTemplate('baozimh')
  const outcome = await host.comicUrl(input(), '/comic/gongyutonghua')
  assert.equal(outcome.ok, true, outcome.error)
  assert.equal(outcome.data, 'https://www.baozimh.com/comic/gongyutonghua')
})

test('komiic: comicUrl是/comic/漫画ID', async () => {
  const { host, input } = await createWithTemplate('komiic')
  const outcome = await host.comicUrl(input(), '12345')
  assert.equal(outcome.ok, true, outcome.error)
  assert.equal(outcome.data, 'https://komiic.com/comic/12345')
})

test('copymanga: comicId是path_word，拼在网页域名后面', async () => {
  const { host, input } = await createWithTemplate('copymanga')
  const outcome = await host.comicUrl(input(), 'guiman-wojia')
  assert.equal(outcome.ok, true, outcome.error)
  assert.equal(outcome.data, 'https://www.copy4000.com/comic/guiman-wojia')
})

test('comicUrl的返回值必须是http(s)开头的绝对地址', async () => {
  const script = `defineExtractor({
    name: '测试源',
    description: '',
    settingsSchema: [],
    async search() { return { comics: [], hasMore: false } },
    async comic() { throw new Error('未实现') },
    async pages() { throw new Error('未实现') },
    async comicUrl() { return '/comic/123' },
  })`
  const { host, input } = createHarness(script)
  const outcome = await host.comicUrl(input(), '123')
  assert.equal(outcome.ok, false)
  assert.match(outcome.error, /不是以http:\/\/或https:\/\/开头的绝对地址/)
})
