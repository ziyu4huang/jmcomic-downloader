/** `漫画源管理`里`API说明`标签页显示的内容 */
export interface ApiDocSection {
  title: string
  /** 每一项是一条说明 */
  lines: string[]
}

export const API_DOC: ApiDocSection[] = [
  {
    title: 'extractor是什么',
    lines: [
      '一个调用 defineExtractor({...}) 的JS脚本，只负责把网站的数据转换成app认识的结构。',
      '脚本运行在沙箱里，拿不到文件系统和app的其它能力；所有网络请求都通过 ctx.http 发出，由app代发(不受跨域限制，会使用设置里的代理)。',
    ],
  },
  {
    title: '定义',
    lines: [
      'defineExtractor({',
      "  name: '显示名称',",
      "  description: '说明',",
      '  // 设置表单，用户在`设置`标签页里填写，脚本里用ctx.settings读取',
      '  settingsSchema: [',
      "    { key: 'baseUrl', label: '网站地址', type: 'text', default: 'https://', description: '不要以/结尾' },",
      "    // type还可以是: 'password' | 'number' | 'switch' | 'select'(需要options: [{ label, value }])",
      '  ],',
      '  async search(args, ctx) {}, // 必需',
      '  async comic(args, ctx) {}, // 必需',
      '  async pages(args, ctx) {}, // 必需',
      '  async searchAuthor(args, ctx) {}, // 可选: 实现后搜索栏支持`作者`模式(参数与返回值和search一样，keyword传作者名)',
      '  async latest(args, ctx) {}, // 可选: 实现后搜索栏旁会多一个`最新`按钮',
      '  async chapters(args, ctx) {}, // 可选: 只刷新章节列表(刷新按钮会优先用它)',
      '  async lists(args, ctx) {}, // 可选: 声明清单(最新/分类/排行榜等)，`每周必看`分页会展示',
      '  async list(args, ctx) {}, // 可选: 与lists成对出现，获取清单内容',
      '  async comicUrl(args, ctx) {}, // 可选: 返回漫画在网站上的网页地址(字符串)，`修正元数据`的对话框里会显示这个链接',
      '})',
    ],
  },
  {
    title: '每个函数的参数(args)与返回值',
    lines: [
      'search   参数 { keyword, page }       返回 { comics: [{ id, title, cover?, coverHeaders?, author?, status?, tags?, intro? }], hasMore }',
      'searchAuthor 参数 { keyword, page }   返回值与search相同(keyword是作者名，只有实现了它界面才显示`作者`搜索模式)',
      'latest   参数 { page }                返回值与search相同',
      'lists    参数 {}                      返回 { lists: [{ id, title, filters?: [{ key, label, options: [{ label, value }], default? }] }] }',
      'list     参数 { listId, page, filters }  返回值与search相同(filters是各筛选项当前选中的值)',
      'comic    参数 { comicId }             返回 { id, title, cover?, coverHeaders?, author?, status?, tags?, intro?, chapters: [{ id, title, order? }] }',
      'chapters 参数 { comicId }             返回 { chapters: [{ id, title, order? }] }',
      'comicUrl 参数 { comicId }             返回网页地址字符串(必须以http://或https://开头)',
      'pages    参数 { comicId, chapterId }  返回 { pages: [{ url, blockNum?, headers? }], headers? }  (pages里也可以直接写字符串形式的图片地址)',
      '',
      'id可以是任意字符串，只要之后能用它找到对应的数据；建议用简短的数字或slug，它会出现在下载目录名里。',
      '图片和封面地址必须是绝对地址(http://或https://开头)，相对地址用 new URL(地址, 网页地址).href 补全。',
      '图片被切成n×n块打乱时填写blockNum(块数，app内置JM的重排算法)，普通图片不填。',
      'headers: 请求这些图片(或封面)时要带的请求头，例如防盗链需要的 { referer: 网页地址 }。',
      'tags: 标签(题材)数组，会写进本地库存的元数据(标题/作者/标签都可以在`章节详情`里修正)。',
      'hasMore: 是否还有下一页。',
    ],
  },
  {
    title: 'ctx.http  发送请求',
    lines: [
      'ctx.http.get(url, options) / ctx.http.post(url, options) / ctx.http.request(url, options)',
      '  options: { method, headers, query, json | form | text | bytes (请求体，四选一), responseType, timeoutSec }',
      "  responseType: 'text'(默认) | 'json' | 'bytes'",
      '  返回: { status, ok, headers, url, text(), json(), bytes() }',
      '',
      '连接失败、超时会抛出异常；4xx、5xx不会抛出异常，需要自己检查status。',
      "responseType为'json'但响应内容不是JSON时(接口出错时常见)，请求不算失败，text()得到响应原文，json()会抛出异常。",
      '同一个漫画源同时最多4个请求，多出的会排队；每个漫画源有独立的cookie，会自动保存。',
    ],
  },
  {
    title: 'ctx.html  解析网页',
    lines: [
      'const page = ctx.html.parse(html)',
      'page.select(css) / page.selectAll(css)  用CSS选择器查找节点，返回 null 或节点数组',
      '节点的属性: text()  attr(name)  html()  outerHtml()',
    ],
  },
  {
    title: 'ctx.crypto  摘要与加解密(都是同步函数)',
    lines: [
      'md5 / sha1 / sha256 / sha512 (input) → hex字符串；hmacSha1 / hmacSha256 / hmacSha512 (key, data) → hex字符串',
      "aesEncrypt / aesDecrypt (data, key, 'ECB'|'CBC', iv)  自动处理PKCS#7填充",
      'base64Encode / base64Decode  hexEncode / hexDecode  utf8Encode / utf8Decode  randomBytes(length)',
      '字符串参数会按UTF-8编码，也可以直接传 Uint8Array；返回二进制的函数都返回 Uint8Array。',
    ],
  },
  {
    title: '其它',
    lines: [
      'ctx.settings: 用户在`设置`标签页里填写的值。',
      'ctx.state: 这个漫画源独有的持久化存储(重启app后还在)，适合放登录token之类的数据。',
      'ctx.log(...): 输出日志，在`测试`标签页和app的`日志`对话框里可以看到。',
      'await ctx.sleep(毫秒)',
      '',
      "出错时 throw new Error('说明')，说明会原样显示给用户，尽量写清楚原因和解决办法。",
      '单次调用超过60秒会被终止并重启extractor，脚本报错不会影响app的其它功能。',
    ],
  },
]
