// HTML网页爬取示例 —— 适合没有JSON接口、只能解析网页的网站
//
// 标有【改】的地方按目标网站的页面结构修改。这个示例对应的网站是这样的:
//   搜索页  {baseUrl}/search?q=关键词&page=页码
//           <ul class="comic-list">
//             <li><a href="/comic/1"><img src="/covers/1.jpg"><em class="title">标题</em></a></li>
//           </ul>
//           <a class="next" href="/search?page=2">下一页</a>
//   漫画页  {baseUrl}/comic/1
//           <h1 class="title">、<span class="author">、<p class="intro">、<ul class="chapters"><li><a href="/chapter/1-1">
//   章节页  {baseUrl}/chapter/1-1
//           图片地址不在<img>标签里，而是藏在网页的脚本变量中:
//           <script>var image_list = ["/images/1-1/00001.png", ...];</script>

defineExtractor({
  name: 'HTML网页爬取示例',
  description: '适合没有JSON接口的网站，用CSS选择器从网页中提取数据',

  settingsSchema: [
    {
      key: 'baseUrl',
      label: '网站地址',
      type: 'text',
      default: 'https://example.com',
      description: '不要以/结尾',
    },
  ],

  // 【改】搜索。args.keyword为关键词，args.page为页码(从1开始)
  async search(args, ctx) {
    const pageUrl = `${ctx.settings.baseUrl}/search`
    const page = await getHtml(ctx, pageUrl, { q: args.keyword, page: args.page }, '搜索')

    // `ctx.html.parse`解析网页，`select`取第一个匹配的节点，`selectAll`取所有匹配的节点
    const comics = page.selectAll('.comic-list > li > a').map((link) => {
      // 【改】漫画ID可以自己定义，只要能用它拼出漫画页的地址。建议用简短的数字或slug，它会出现在下载目录名里
      const id = /\/comic\/(\d+)/.exec(link.attr('href'))[1]
      const title = link.select('.title')
      const img = link.select('img')
      return {
        id,
        title: title.text().trim(),
        // 网页里的图片地址常常是相对地址，用`new URL`补全成绝对地址
        cover: new URL(img.attr('src'), pageUrl).href,
        // 封面有防盗链时，用coverHeaders指定请求封面时要带的请求头
        coverHeaders: { referer: pageUrl },
      }
    })

    return {
      comics,
      // 【改】是否还有下一页，这里以页面上有没有`下一页`按钮为准
      hasMore: page.select('a.next') !== null,
    }
  },

  // 【改】漫画详情(章节列表)。args.comicId为`search`返回的漫画id
  async comic(args, ctx) {
    const pageUrl = `${ctx.settings.baseUrl}/comic/${args.comicId}`
    const page = await getHtml(ctx, pageUrl, undefined, '获取漫画')
    const text = (css) => page.select(css)?.text().trim() ?? ''

    const cover = page.select('.cover img')
    return {
      id: args.comicId,
      title: text('h1.title'),
      cover: cover === null ? undefined : new URL(cover.attr('src'), pageUrl).href,
      coverHeaders: { referer: pageUrl },
      author: text('.author'),
      intro: text('.intro'),
      // 【改】章节列表。id用来告诉`pages`要下载哪一章，title会出现在下载目录名里，order为章节序号(不填则为数组下标+1)
      chapters: page.selectAll('.chapters a').map((link, index) => ({
        // 章节ID同样可以自己定义，只要能用它拼出章节页的地址
        id: /\/chapter\/\d+-(\d+)/.exec(link.attr('href'))[1],
        title: link.text().trim(),
        order: index + 1,
      })),
    }
  },

  // 【改】章节的图片列表。args.chapterId为`comic`返回的章节id
  async pages(args, ctx) {
    const pageUrl = `${ctx.settings.baseUrl}/chapter/${args.comicId}-${args.chapterId}`
    const html = await getText(ctx, pageUrl, '获取章节')

    // 图片地址藏在网页的脚本变量里，用正则把它取出来
    const match = /var image_list = (\[[\s\S]*?\]);/.exec(html)
    if (match === null) {
      throw new Error(`在章节页中没有找到图片列表: ${pageUrl}`)
    }
    const images = JSON.parse(match[1])

    return {
      // 图片地址必须是绝对地址，相对地址用`new URL(地址, 网页地址).href`补全
      pages: images.map((src) => ({ url: new URL(src, pageUrl).href })),
      // 请求这些图片(以及封面)时要带的请求头
      headers: { referer: pageUrl },
    }
  },
})

/** 发送GET请求并返回解析好的网页 */
async function getHtml(ctx, pageUrl, query, what) {
  return ctx.html.parse(await getText(ctx, pageUrl, query, what))
}

/** 发送GET请求并返回响应文本，状态码不是200时抛出带说明的异常 */
async function getText(ctx, pageUrl, query, what) {
  // 4xx、5xx不会抛出异常，需要自己检查status
  const resp = await ctx.http.get(pageUrl, query === undefined ? undefined : { query })
  if (resp.status !== 200) {
    throw new Error(`${what}失败，预料之外的状态码(${resp.status}): ${resp.text().slice(0, 200)}`)
  }
  return resp.text()
}
