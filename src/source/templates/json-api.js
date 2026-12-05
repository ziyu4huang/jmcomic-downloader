// JSON接口示例 —— 适合提供JSON接口的网站
//
// 标有【改】的地方按目标网站的接口文档修改即可。这个示例对应的网站是这样的:
//   GET {baseUrl}/api/search?keyword=关键词&page=页码
//        -> { results: [{ id, title, cover, author }], page, pages }
//   GET {baseUrl}/api/comic?id=漫画ID
//        -> { id, title, cover, author, intro, chapters: [{ id, title }] }
//   GET {baseUrl}/api/chapter?id=章节ID
//        -> { id, images: [图片文件名, ...] }
//   GET {baseUrl}/images/{章节ID}/{文件名}    -> 图片内容(有防盗链，需要带Referer)

defineExtractor({
  name: 'JSON接口示例',
  description: '适合提供JSON接口的网站，改一下网址和字段名就能用',

  settingsSchema: [
    {
      key: 'baseUrl',
      label: '网站地址',
      type: 'text',
      default: 'https://example.com',
      description: '不要以/结尾',
    },
    {
      key: 'referer',
      label: '图片Referer',
      type: 'text',
      default: 'https://example.com/',
      description: '图片有防盗链时填网页的地址，没有就留空',
    },
  ],

  // 【改】搜索。args.keyword为关键词，args.page为页码(从1开始)
  async search(args, ctx) {
    const data = await getJson(ctx, '/api/search', { keyword: args.keyword, page: args.page }, '搜索')

    return {
      // 【改】把接口返回的每一项转换成app认识的结构，id和title必须有，其余可选: cover、author、status、intro
      comics: data.results.map((item) => ({
        id: String(item.id),
        title: item.title,
        cover: item.cover,
        author: item.author,
      })),
      // 【改】是否还有下一页
      hasMore: data.page < data.pages,
    }
  },

  // 【改】漫画详情(章节列表)。args.comicId为`search`返回的漫画id
  async comic(args, ctx) {
    const data = await getJson(ctx, '/api/comic', { id: args.comicId }, '获取漫画')

    return {
      id: String(data.id),
      title: data.title,
      cover: data.cover,
      author: data.author,
      intro: data.intro,
      // 【改】章节列表。id用来告诉`pages`要下载哪一章，title会出现在下载目录名里，order为章节序号(不填则为数组下标+1)
      chapters: data.chapters.map((chapter) => ({
        id: String(chapter.id),
        title: chapter.title,
      })),
    }
  },

  // 【改】章节的图片列表。args.chapterId为`comic`返回的章节id
  async pages(args, ctx) {
    const data = await getJson(ctx, '/api/chapter', { id: args.chapterId }, '获取章节')

    const referer = String(ctx.settings.referer || '').trim()
    return {
      // 图片地址必须是绝对地址，相对地址用`new URL(地址, 网页地址).href`补全
      pages: data.images.map((filename) => ({
        url: `${ctx.settings.baseUrl}/images/${data.id}/${filename}`,
        // 图片被切成n×n块打乱时填写块数，普通图片填0或不填
        blockNum: 0,
      })),
      // 【改】请求这些图片(以及封面)时要带的请求头。某一页需要特别的请求头时，可以写在那一页的headers上
      headers: referer === '' ? {} : { referer },
    }
  },
})

/** 发送GET请求并把响应解析为JSON，状态码不是200时抛出带说明的异常 */
async function getJson(ctx, path, query, what) {
  // 4xx、5xx不会抛出异常，需要自己检查status
  const resp = await ctx.http.get(`${ctx.settings.baseUrl}${path}`, { query, responseType: 'json' })
  if (resp.status !== 200) {
    throw new Error(`${what}失败，预料之外的状态码(${resp.status}): ${resp.text().slice(0, 200)}`)
  }
  return resp.json()
}
