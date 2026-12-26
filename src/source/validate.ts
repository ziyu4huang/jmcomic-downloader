/** 校验extractor的返回值，出错时给出能直接定位问题的中文提示 */
import type {
  ExtractorMeta,
  SettingSchemaItem,
  SettingType,
  SourceChapter,
  SourceComicDetail,
  SourceComicSummary,
  SourceListDef,
  SourcePagesResult,
  SourceSearchResult,
} from './types.ts'

export class ExtractorOutputError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ExtractorOutputError'
  }
}

const SETTING_TYPES: SettingType[] = ['text', 'password', 'number', 'switch', 'select']

function typeOf(value: unknown): string {
  if (value === null) {
    return 'null'
  }
  if (Array.isArray(value)) {
    return '数组'
  }
  if (typeof value === 'object') {
    return '对象'
  }
  return TYPE_NAMES[typeof value] ?? typeof value
}

/** `typeof`的结果对应的中文 */
const TYPE_NAMES: Record<string, string> = {
  string: '字符串',
  number: '数字',
  boolean: '布尔值',
  undefined: 'undefined',
  function: '函数',
}

function requireObject(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ExtractorOutputError(`${where}应该是对象，实际是${typeOf(value)}`)
  }
  return value as Record<string, unknown>
}

function requireString(value: unknown, where: string): string {
  const result = coerceString(value)
  if (result === undefined) {
    throw new ExtractorOutputError(`${where}应该是字符串，实际是${typeOf(value)}`)
  }
  return result
}

function coerceString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value.trim() === '' ? undefined : value.trim()
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value)
  }
  return undefined
}

function coerceHeaders(value: unknown, where: string): Record<string, string> {
  if (value === undefined || value === null) {
    return {}
  }
  const headers = requireObject(value, where)
  const result: Record<string, string> = {}
  for (const [key, headerValue] of Object.entries(headers)) {
    if (typeof headerValue !== 'string') {
      throw new ExtractorOutputError(`${where}中的\`${key}\`应该是字符串`)
    }
    result[key] = headerValue
  }
  return result
}

/** 检查图片地址是否为绝对地址 */
function absolutize(url: string): string {
  // 以`//`开头的协议相对地址默认补上https
  if (url.startsWith('//')) {
    return `https:${url}`
  }
  if (!/^https?:\/\//i.test(url)) {
    throw new ExtractorOutputError(
      `图片或封面地址\`${url}\`不是以http://或https://开头的绝对地址，请在extractor中用\`new URL(地址, 网页地址)\`补全`,
    )
  }
  return url
}

export function validateMeta(value: unknown): ExtractorMeta {
  const meta = requireObject(value, '`__describe`的返回值')
  const rawSchema = Array.isArray(meta.settingsSchema) ? meta.settingsSchema : []
  const settingsSchema: SettingSchemaItem[] = []
  for (const item of rawSchema) {
    const schemaItem = requireObject(item, '`settingsSchema`中的每一项')
    const type = schemaItem.type as SettingType
    settingsSchema.push({
      key: requireString(schemaItem.key, '`settingsSchema`中的`key`'),
      label: requireString(schemaItem.label, `\`settingsSchema\`中\`${String(schemaItem.key)}\`的\`label\``),
      type: SETTING_TYPES.includes(type) ? type : 'text',
      default: schemaItem.default as SettingSchemaItem['default'],
      options: Array.isArray(schemaItem.options)
        ? schemaItem.options.map((option) => {
            const optionObject = requireObject(option, '`settingsSchema`中的`options`')
            return {
              label: requireString(optionObject.label, '`options`中的`label`'),
              value: requireString(optionObject.value, '`options`中的`value`'),
            }
          })
        : undefined,
      placeholder: coerceString(schemaItem.placeholder),
      description: coerceString(schemaItem.description),
    })
  }
  const functions = Array.isArray(meta.functions)
    ? meta.functions.filter((fn): fn is string => typeof fn === 'string')
    : []

  return {
    name: coerceString(meta.name) ?? '未命名漫画源',
    description: typeof meta.description === 'string' ? meta.description : '',
    settingsSchema,
    functions,
  }
}

function validateComicSummary(value: unknown, where: string): SourceComicSummary {
  const comic = requireObject(value, where)
  const id = coerceString(comic.id)
  if (id === undefined) {
    throw new ExtractorOutputError(`${where}缺少\`id\`(字符串或数字)`)
  }
  const title = coerceString(comic.title)
  if (title === undefined) {
    throw new ExtractorOutputError(`${where}(id为\`${id}\`)缺少\`title\``)
  }

  const cover = coerceString(comic.cover)

  return {
    id,
    title,
    cover: cover === undefined ? undefined : absolutize(cover),
    coverHeaders:
      comic.coverHeaders === undefined || comic.coverHeaders === null
        ? undefined
        : coerceHeaders(comic.coverHeaders, `${where}(id为\`${id}\`)的\`coverHeaders\``),
    author: coerceAuthor(comic.author),
    status: coerceString(comic.status),
    tags: coerceTags(comic.tags),
    intro: coerceString(comic.intro ?? comic.description),
  }
}

/** 标签允许字符串数组或单个字符串，空的项丢弃 */
function coerceTags(value: unknown): string[] | undefined {
  if (value === undefined || value === null) {
    return undefined
  }
  const items = Array.isArray(value) ? value : [value]
  const tags = items
    .map((item) => (typeof item === 'string' || typeof item === 'number' ? String(item).trim() : ''))
    .filter((tag) => tag !== '')
  return tags.length === 0 ? undefined : tags
}

function coerceAuthor(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    const author = value
      .filter((item): item is string => typeof item === 'string')
      .join(', ')
      .trim()
    return author === '' ? undefined : author
  }
  return coerceString(value)
}

/** 校验`search`/`searchAuthor`/`latest`/`list`的返回值 */
export function validateSearchResult(
  value: unknown,
  fnName: 'search' | 'searchAuthor' | 'latest' | 'list',
): SourceSearchResult {
  const result = requireObject(value, `\`${fnName}()\`的返回值`)
  if (!Array.isArray(result.comics)) {
    throw new ExtractorOutputError(`\`${fnName}()\`的返回值缺少\`comics\`数组，实际是${typeOf(result.comics)}`)
  }

  return {
    comics: result.comics.map((comic, index) =>
      validateComicSummary(comic, `\`${fnName}()\`返回的\`comics[${index}]\``),
    ),
    hasMore: result.hasMore === undefined ? result.comics.length > 0 : result.hasMore === true,
  }
}

/** 校验`lists`的返回值 */
export function validateListDefs(value: unknown): SourceListDef[] {
  const result = requireObject(value, '`lists()`的返回值')
  if (!Array.isArray(result.lists)) {
    throw new ExtractorOutputError(`\`lists()\`的返回值缺少\`lists\`数组，实际是${typeOf(result.lists)}`)
  }

  return result.lists.map((list, index) => {
    const where = `\`lists()\`返回的\`lists[${index}]\``
    const listObject = requireObject(list, where)
    const id = requireString(listObject.id, `${where}的\`id\``)
    const title = requireString(listObject.title, `${where}(id为\`${id}\`)的\`title\``)

    const filters = (Array.isArray(listObject.filters) ? listObject.filters : []).map((filter, filterIndex) => {
      const filterWhere = `${where}的\`filters[${filterIndex}]\``
      const filterObject = requireObject(filter, filterWhere)
      const key = requireString(filterObject.key, `${filterWhere}的\`key\``)
      const label = requireString(filterObject.label, `${filterWhere}(key为\`${key}\`)的\`label\``)
      if (!Array.isArray(filterObject.options)) {
        throw new ExtractorOutputError(`${filterWhere}(key为\`${key}\`)缺少\`options\`数组`)
      }
      const options = filterObject.options.map((option, optionIndex) => {
        const optionObject = requireObject(option, `${filterWhere}的\`options[${optionIndex}]\``)
        const optionLabel = requireString(optionObject.label, `${filterWhere}的\`options[${optionIndex}]\`的\`label\``)
        // 筛选值允许空字符串(常用来表示`全部`)
        const optionValue = optionObject.value
        if (typeof optionValue !== 'string' && typeof optionValue !== 'number') {
          throw new ExtractorOutputError(
            `${filterWhere}的\`options[${optionIndex}]\`的\`value\`应该是字符串，实际是${typeOf(optionValue)}`,
          )
        }
        return {
          label: optionLabel,
          value: String(optionValue),
        }
      })
      const filterDefault = coerceString(filterObject.default)
      return {
        key,
        label,
        options,
        default: filterDefault ?? options[0]?.value,
      }
    })

    return {
      id,
      title,
      filters: filters.length > 0 ? filters : undefined,
    }
  })
}

function validateChapters(value: unknown, where: string): SourceChapter[] {
  if (!Array.isArray(value)) {
    throw new ExtractorOutputError(`${where}应该是数组，实际是${typeOf(value)}`)
  }
  return value.map((chapter, index) => {
    const chapterObject = requireObject(chapter, `${where}[${index}]`)
    const id = coerceString(chapterObject.id)
    const title = coerceString(chapterObject.title)
    if (id === undefined || title === undefined) {
      throw new ExtractorOutputError(`${where}[${index}]缺少\`id\`或\`title\``)
    }
    const order = chapterObject.order
    return {
      id,
      title,
      order: typeof order === 'number' && Number.isFinite(order) ? order : index + 1,
    }
  })
}

/** 校验`comic`的返回值 */
export function validateComicDetail(value: unknown): SourceComicDetail {
  const comic = requireObject(value, '`comic()`的返回值')
  const summary = validateComicSummary({ ...comic, id: comic.id ?? comic.comicId }, '`comic()`的返回值')

  return {
    ...summary,
    chapters: validateChapters(comic.chapters, '`comic()`返回的章节列表'),
  }
}

/** 校验`chapters`的返回值 */
export function validateChaptersResult(value: unknown): SourceChapter[] {
  const result = requireObject(value, '`chapters()`的返回值')
  return validateChapters(result.chapters, '`chapters()`返回的章节列表')
}

/** 校验`comicUrl`的返回值(必须是能直接在浏览器里打开的绝对地址) */
export function validateComicUrl(value: unknown): string {
  const url = requireString(value, '`comicUrl()`的返回值')
  if (!/^https?:\/\//i.test(url)) {
    throw new ExtractorOutputError(`\`comicUrl()\`的返回值\`${url}\`不是以http://或https://开头的绝对地址`)
  }
  return url
}

/** 校验`pages`的返回值 */
export function validatePages(value: unknown): SourcePagesResult {
  // 允许直接返回图片数组
  const result: Record<string, unknown> = Array.isArray(value) ? {} : requireObject(value, '`pages()`的返回值')
  const rawPages = Array.isArray(value) ? value : result.pages
  if (!Array.isArray(rawPages)) {
    throw new ExtractorOutputError(
      `\`pages()\`的返回值应该是\`{ pages: [...] }\`或数组，实际缺少\`pages\`数组(${typeOf(result.pages)})`,
    )
  }

  const pages = rawPages.map((page, index) => {
    const where = `\`pages()\`返回的\`pages[${index}]\``
    if (typeof page === 'string') {
      return { url: absolutize(page), headers: {}, blockNum: 0 }
    }
    const pageObject = requireObject(page, where)
    const url = coerceString(pageObject.url)
    if (url === undefined) {
      throw new ExtractorOutputError(`${where}缺少\`url\``)
    }
    const blockNum = pageObject.blockNum
    // NaN/Infinity/负数/超出u32范围在这里拦下并说清楚(小数照旧取整):
    // 以前NaN与Infinity能通过校验，要到后端反序列化时才以一句"创建下载任务失败"报出来
    if (
      blockNum !== undefined &&
      (typeof blockNum !== 'number' || !Number.isFinite(blockNum) || blockNum < 0 || blockNum > 0xffffffff)
    ) {
      throw new ExtractorOutputError(`${where}的\`blockNum\`应该是非负数字(0~4294967295)`)
    }

    return {
      url: absolutize(url),
      headers: coerceHeaders(pageObject.headers, `${where}的\`headers\``),
      blockNum: typeof blockNum === 'number' ? Math.floor(blockNum) : 0,
    }
  })

  if (pages.length === 0) {
    throw new ExtractorOutputError('`pages()`返回的图片列表为空')
  }

  return { pages, headers: coerceHeaders(result.headers, '`pages()`返回的`headers`') }
}

/** 把值转换成可读的JSON文本 */
export function toDisplayJson(value: unknown): string {
  const json = JSON.stringify(value ?? null, null, 2)
  return json === undefined ? String(value) : json
}
