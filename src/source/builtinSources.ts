/**
 * 内置漫画源
 *
 * 随app提供，始终存在、可以直接使用:
 * - 用户对内置漫画源的修改(设置、启用状态、脚本)保存在ID为`builtin-模板ID`的覆盖文件里
 * - 覆盖文件不存在时显示内置的原始内容
 * - `回复默认`就是删除覆盖文件
 * - `复制`会用内置的当前内容创建一个独立的自定义漫画源，随便怎么改都不影响内置的
 */
import type { Source } from './types.ts'

/** 随app提供的内置模板 */
export interface BuiltinTemplate {
  /** 模板ID */
  id: string
  /** 内置漫画源的ID(`builtin-`前缀 + 模板ID)，同时也是覆盖文件的文件名 */
  builtinId: string
  /** 显示名称 */
  defaultName: string
  description: string
  /** extractor脚本 */
  script: string
  /** 不用修改就能直接用来下载(否则只是示例模板，需要自己改成目标网站) */
  usable: boolean
}

/** 后端保存的漫画源文件，字段都是可选的 */
export interface StoredSource {
  id?: string
  name?: string
  enabled?: boolean
  settings?: unknown
  script?: string
  createdAt?: number
  updatedAt?: number
}

/** `builtin-`前缀 */
export const BUILTIN_ID_PREFIX = 'builtin-'

/** 内置漫画源的ID */
export function builtinId(templateId: string): string {
  return `${BUILTIN_ID_PREFIX}${templateId}`
}

/**
 * 把后端的漫画源文件与内置模板合并成完整的漫画源列表:
 * - 内置漫画源始终存在(按模板的顺序排在前面)，有覆盖文件时用覆盖文件的内容
 * - 其余的是用户自己创建的自定义漫画源
 */
export function mergeSources(files: StoredSource[], templates: BuiltinTemplate[]): Source[] {
  const overrides = new Map<string, StoredSource>()
  const customs: Source[] = []
  for (const file of files) {
    if (file.id?.startsWith(BUILTIN_ID_PREFIX) === true) {
      overrides.set(file.id, file)
    } else {
      customs.push(toSource(file))
    }
  }

  const builtins = templates.map((template) => {
    const override = overrides.get(template.builtinId)
    return {
      id: template.builtinId,
      name: override?.name?.trim() || template.defaultName,
      enabled: override?.enabled ?? template.usable,
      settings: isPlainObject(override?.settings) ? override.settings : {},
      // 覆盖文件里的脚本为空(损坏的文件)时回退到内置的脚本
      script: override?.script?.trim() || template.script,
      createdAt: override?.createdAt ?? 0,
      updatedAt: override?.updatedAt ?? 0,
      builtin: true,
      templateId: template.id,
      modified: override !== undefined,
    }
  })

  return [...builtins, ...customs]
}

function toSource(file: StoredSource): Source {
  return {
    id: file.id ?? '',
    name: file.name ?? '',
    enabled: file.enabled ?? true,
    settings: isPlainObject(file.settings) ? file.settings : {},
    script: file.script ?? '',
    createdAt: file.createdAt ?? 0,
    updatedAt: file.updatedAt ?? 0,
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
