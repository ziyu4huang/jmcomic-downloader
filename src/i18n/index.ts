/**
 * 界面的多语言支持
 *
 * 三个语言: 繁體中文(默认)、简体中文、English。
 * 语言保存在localStorage里，`设置`的`通用`标签页里可以切换，切换后立即生效。
 * extractor返回的内容(清单标题、筛选项、来源站点的漫画信息)与Rust端的错误消息
 * 是来源站点/后端给出的，不参与翻译。
 */
import { createI18n } from 'vue-i18n'
import en from './locales/en.ts'
import zhCN from './locales/zh-CN.ts'
import zhTW from './locales/zh-TW.ts'

export type AppLocale = 'zh-TW' | 'zh-CN' | 'en'

const STORAGE_KEY = 'locale'

/** 繁体中文是默认语言 */
export const DEFAULT_LOCALE: AppLocale = 'zh-TW'

/** `设置`里语言下拉框的选项，每个语言用它自己的名字显示 */
export const LOCALE_OPTIONS: { label: string; value: AppLocale }[] = [
  { label: '繁體中文', value: 'zh-TW' },
  { label: '简体中文', value: 'zh-CN' },
  { label: 'English', value: 'en' },
]

export const i18n = createI18n({
  legacy: false,
  locale: loadStoredLocale(),
  fallbackLocale: DEFAULT_LOCALE,
  messages: {
    'zh-TW': zhTW,
    'zh-CN': zhCN,
    en,
  },
})

/** 从localStorage读取上一次选择的语言，没有或不在支持列表里时用默认值 */
function loadStoredLocale(): AppLocale {
  const stored = localStorage.getItem(STORAGE_KEY)
  if (stored === 'zh-TW' || stored === 'zh-CN' || stored === 'en') {
    return stored
  }
  return DEFAULT_LOCALE
}

/** 切换语言并保存(界面立即生效) */
export function setLocale(locale: AppLocale): void {
  i18n.global.locale.value = locale
  localStorage.setItem(STORAGE_KEY, locale)
}

export function currentLocale(): AppLocale {
  return i18n.global.locale.value
}

/** 给非组件模块(如store)用的翻译函数 */
export function t(key: string, params?: Record<string, unknown>): string {
  return i18n.global.t(key, params ?? {})
}
