import type { Comic, JsonValue, SourceFile } from '../bindings.ts'

/** 漫画源(extractor脚本 + 用户填写的设置) */
export interface Source {
  id: string
  name: string
  enabled: boolean
  /** 用户填写的设置项，有哪些设置项由extractor的`settingsSchema`决定 */
  settings: Record<string, unknown>
  /** extractor脚本 */
  script: string
  createdAt: number
  updatedAt: number
  /** 是否为随app提供的内置漫画源(对它的修改保存在覆盖文件里) */
  builtin?: boolean
  /** 内置漫画源对应的模板ID */
  templateId?: string
  /** 内置漫画源是否有用户的修改(存在覆盖文件) */
  modified?: boolean
}

export type SettingType = 'text' | 'password' | 'number' | 'switch' | 'select'

export interface SettingOption {
  label: string
  value: string
}

/** extractor通过`settingsSchema`声明的一项设置 */
export interface SettingSchemaItem {
  key: string
  label: string
  type: SettingType
  default?: string | number | boolean
  options?: SettingOption[]
  placeholder?: string
  description?: string
}

/** extractor通过`defineExtractor`声明的元信息 */
export interface ExtractorMeta {
  name: string
  description: string
  settingsSchema: SettingSchemaItem[]
  /** 脚本实现了哪些函数 */
  functions: string[]
}

/** 搜索结果中的一本漫画 */
export interface SourceComicSummary {
  id: string
  title: string
  cover?: string
  /** 请求封面时需要携带的请求头 */
  coverHeaders?: Record<string, string>
  author?: string
  status?: string
  /** 标签(题材)，写进本地库存的元数据里 */
  tags?: string[]
  intro?: string
}

export interface SourceSearchResult {
  comics: SourceComicSummary[]
  /** 是否还有下一页 */
  hasMore: boolean
}

/** 清单里的一项筛选(界面上是一个下拉框) */
export interface SourceListFilterDef {
  key: string
  label: string
  options: { label: string; value: string }[]
  /** 默认选中的值 */
  default?: string
}

/** extractor声明的一个清单(最新、分类、排行榜等) */
export interface SourceListDef {
  id: string
  title: string
  /** 该清单支持的筛选项，选定后会传给`list()` */
  filters?: SourceListFilterDef[]
}

/** 一个章节的图片列表 */

export interface SourceChapter {
  id: string
  title: string
  order: number
}

/** 漫画详情 */
export interface SourceComicDetail extends SourceComicSummary {
  chapters: SourceChapter[]
}

/** extractor解析出来的一页图片 */
export interface SourcePage {
  url: string
  headers: Record<string, string>
  /** 重排图片分块的数量，`0`表示图片不需要重排 */
  blockNum: number
}

/** 一个章节的图片列表 */
export interface SourcePagesResult {
  pages: SourcePage[]
  /** 请求这些图片(及封面)时需要携带的默认请求头，例如防盗链需要的Referer */
  headers: Record<string, string>
}

/**
 * extractor可以实现的函数名
 * `searchAuthor`是可选的作者搜索，参数与返回值和`search`一样(`keyword`传作者名)，
 * 元信息的`functions`里有它时界面上才会显示`作者`搜索模式
 * `comicUrl`是可选的网页地址，返回漫画在来源站点上的网页地址，
 * 元信息的`functions`里有它时`修正元数据`的对话框里才会显示来源链接
 */
export type ExtractorFnName =
  | 'search'
  | 'searchAuthor'
  | 'latest'
  | 'comic'
  | 'chapters'
  | 'pages'
  | 'lists'
  | 'list'
  | 'comicUrl'

/** 补上用户没有填写的设置项的默认值 */
export function mergeSettings(schema: SettingSchemaItem[], settings: Record<string, unknown>): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...settings }
  for (const item of schema) {
    const value = merged[item.key]
    const isMissing = value === undefined || value === null || (typeof value === 'string' && value.trim() === '')
    if (isMissing && item.default !== undefined) {
      merged[item.key] = item.default
    }
  }
  return merged
}

/** 把后端的`SourceFile`转换成字段完整的`Source` */
export function normalizeSource(file: SourceFile): Source {
  const settings = file.settings
  return {
    id: file.id ?? '',
    name: file.name ?? '',
    enabled: file.enabled ?? true,
    settings: isPlainObject(settings) ? settings : {},
    script: file.script ?? '',
    createdAt: file.createdAt ?? 0,
    updatedAt: file.updatedAt ?? 0,
  }
}

/** 构造一个来自自定义漫画源的`Comic`草稿，数字ID由后端的`sync_source_comic`填充 */
export function makeSourceComicDraft(source: Source, detail: SourceComicDetail): Comic {
  return {
    id: 0,
    name: detail.title,
    addtime: '',
    description: detail.intro ?? '',
    total_views: '',
    likes: '',
    chapterInfos: detail.chapters.map((chapter) => ({
      chapterId: 0,
      chapterTitle: chapter.title,
      order: chapter.order,
      isPdfExported: false,
      isCbzExported: false,
      sourceChapterId: chapter.id,
    })),
    series_id: '',
    comment_total: '',
    author: detail.author === undefined || detail.author === '' ? [] : [detail.author],
    tags: detail.tags ?? [],
    works: [],
    actors: [],
    related_list: [],
    liked: false,
    is_favorite: false,
    is_aids: false,
    source: {
      sourceId: source.id,
      sourceName: source.name,
      comicId: detail.id,
      cover: detail.cover === undefined ? null : { url: detail.cover, headers: detail.coverHeaders ?? {} },
    },
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** `JsonValue`与普通对象之间的类型转换 */
export function asJsonObject(value: JsonValue | undefined): Record<string, JsonValue> {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value
  }
  return {}
}
