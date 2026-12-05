/** 内置漫画源的合并逻辑: 覆盖文件不存在时用内置的原始内容 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BUILTIN_ID_PREFIX, builtinId, mergeSources } from '../../src/source/builtinSources.ts'
import type { BuiltinTemplate, StoredSource } from '../../src/source/builtinSources.ts'

const templates: BuiltinTemplate[] = [
  {
    id: 'jm-copy',
    builtinId: builtinId('jm-copy'),
    defaultName: '禁漫天堂(JS版)',
    description: '可修改的JM',
    script: 'defineExtractor({ name: "jm" })',
    usable: true,
  },
  {
    id: 'json-api',
    builtinId: builtinId('json-api'),
    defaultName: 'JSON接口示例',
    description: '示例',
    script: 'defineExtractor({ name: "json" })',
    usable: false,
  },
]

test('没有覆盖文件时，内置漫画源使用原始内容，可用的默认启用', () => {
  const sources = mergeSources([], templates)

  assert.deepEqual(sources, [
    {
      id: 'builtin-jm-copy',
      name: '禁漫天堂(JS版)',
      enabled: true,
      settings: {},
      script: 'defineExtractor({ name: "jm" })',
      createdAt: 0,
      updatedAt: 0,
      builtin: true,
      templateId: 'jm-copy',
      modified: false,
    },
    {
      id: 'builtin-json-api',
      name: 'JSON接口示例',
      // 示例模板默认停用
      enabled: false,
      settings: {},
      script: 'defineExtractor({ name: "json" })',
      createdAt: 0,
      updatedAt: 0,
      builtin: true,
      templateId: 'json-api',
      modified: false,
    },
  ])
})

test('有覆盖文件时用覆盖的内容，并标记为已修改', () => {
  const files: StoredSource[] = [
    {
      id: builtinId('jm-copy'),
      name: '我的JM',
      enabled: false,
      settings: { apiDomain: 'example.com' },
      script: 'defineExtractor({ name: "改过的" })',
      createdAt: 111,
      updatedAt: 222,
    },
  ]
  const sources = mergeSources(files, templates)

  assert.equal(sources[0].name, '我的JM')
  assert.equal(sources[0].enabled, false)
  assert.deepEqual(sources[0].settings, { apiDomain: 'example.com' })
  assert.equal(sources[0].script, 'defineExtractor({ name: "改过的" })')
  assert.equal(sources[0].createdAt, 111)
  assert.equal(sources[0].modified, true)
  // 没有覆盖文件的内置漫画源不受影响
  assert.equal(sources[1].modified, false)
  assert.equal(sources[1].script, 'defineExtractor({ name: "json" })')
})

test('覆盖文件缺字段时逐字段回退到内置的默认值', () => {
  const files: StoredSource[] = [{ id: builtinId('jm-copy'), enabled: true, script: '', settings: null }]
  const sources = mergeSources(files, templates)

  assert.equal(sources[0].name, '禁漫天堂(JS版)')
  // 空脚本(损坏的覆盖文件)回退到内置的脚本
  assert.equal(sources[0].script, 'defineExtractor({ name: "jm" })')
  assert.deepEqual(sources[0].settings, {})
  assert.equal(sources[0].modified, true)
})

test('不是builtin-开头的文件是自定义漫画源，原样排在内置的后面', () => {
  const files: StoredSource[] = [
    { id: 'abc123', name: '我的源', enabled: true, settings: {}, script: 'x', createdAt: 1, updatedAt: 2 },
    { id: undefined, name: '没有ID的坏文件' },
  ]
  const sources = mergeSources(files, templates)

  // 2个内置 + 2个自定义(没有ID的文件按自定义处理，字段回退为默认值)
  assert.equal(sources.length, 4)
  assert.deepEqual(
    sources.map((source) => source.builtin),
    [true, true, undefined, undefined],
  )
  const custom = sources[2]
  assert.equal(custom.id, 'abc123')
  assert.equal(custom.name, '我的源')
  assert.equal(custom.builtin, undefined)
  const bad = sources[3]
  assert.equal(bad.id, '')
  assert.equal(bad.name, '没有ID的坏文件')
  assert.equal(bad.script, '')
})

test('内置ID的前缀与格式', () => {
  assert.equal(BUILTIN_ID_PREFIX, 'builtin-')
  assert.equal(builtinId('jm-copy'), 'builtin-jm-copy')
})
