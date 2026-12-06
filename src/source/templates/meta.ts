/**
 * 内置漫画源的元数据(不含脚本内容)
 * 独立成一个不依赖Vite特性的文件，Node的测试可以直接import
 */
import { builtinId } from '../builtinSources.ts'
import type { BuiltinTemplate } from '../builtinSources.ts'

/** 内置漫画源的元数据，脚本内容在`templates/index.ts`里用Vite的`?raw`导入 */
export interface TemplateMeta {
  id: string
  builtinId: string
  defaultName: string
  description: string
  /** 不用修改就能直接用来下载(否则只是示例模板，需要自己改成目标网站) */
  usable: boolean
}

export const templateMetas: TemplateMeta[] = [
  // 包子漫画(全年龄内容)排在第一位，也是默认使用的漫画源
  {
    id: 'baozimh',
    builtinId: builtinId('baozimh'),
    defaultName: '包子漫画',
    description: '包子漫画(baozimh)，国漫韩漫为主，域名失效时改设置里的域名即可',
    usable: true,
  },
  {
    id: 'jm-copy',
    builtinId: builtinId('jm-copy'),
    defaultName: '禁漫天堂(JS版)',
    description: '内置禁漫天堂的可修改版本，支持多个线路自动切换，线路失效时改设置即可，不用等app更新',
    usable: true,
  },
  {
    id: 'copymanga',
    builtinId: builtinId('copymanga'),
    defaultName: '拷贝漫画',
    description: '拷贝漫画(copymanga)，线路失效时改设置里的域名即可',
    usable: true,
  },
  {
    id: 'komiic',
    builtinId: builtinId('komiic'),
    defaultName: 'Komiic',
    description: 'Komiic(繁体中文漫画)，GraphQL接口',
    usable: true,
  },
  {
    id: 'zaimanhua',
    builtinId: builtinId('zaimanhua'),
    defaultName: '再漫画',
    description: '再漫画(zaimanhua)，汉化日漫；付费章节在设置里填账号密码',
    usable: true,
  },
  {
    id: 'json-api',
    builtinId: builtinId('json-api'),
    defaultName: 'JSON接口示例',
    description: '网站提供JSON接口时用这个，改一下网址和字段名就能用(默认禁用，改好后再启用)',
    usable: false,
  },
  {
    id: 'html-site',
    builtinId: builtinId('html-site'),
    defaultName: 'HTML网页爬取示例',
    description: '网站没有JSON接口、只能解析网页时用这个，用CSS选择器提取数据(默认禁用，改好后再启用)',
    usable: false,
  },
  {
    id: 'signed-api',
    builtinId: builtinId('signed-api'),
    defaultName: '签名与加密接口示例',
    description: '接口需要签名、登录token或响应解密时参考这个(默认禁用，改好后再启用)',
    usable: false,
  },
]

/** `BuiltinTemplate`就是元数据加上脚本内容 */
export type BuiltinTemplateWithScript = BuiltinTemplate
