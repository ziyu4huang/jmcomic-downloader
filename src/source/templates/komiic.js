// Komiic —— GraphQL接口的示例
//
// Komiic只有一个GraphQL入口(POST /api/query)，查询和参数都放在JSON请求体里，
// 这个脚本演示了如何用ctx.http.post调用GraphQL接口。

/** GraphQL里反复出现的漫画字段 */
const COMIC_BODY = '{ id title status imageUrl description authors { id name } categories { id name } warnings }'

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36'

defineExtractor({
  name: 'Komiic',
  description: 'Komiic(繁体中文漫画)，GraphQL接口',

  settingsSchema: [
    {
      key: 'domain',
      label: '域名',
      type: 'text',
      default: 'komiic.com',
      description: '有镜像域名时可以换',
    },
    {
      key: 'email',
      label: '邮箱',
      type: 'text',
      default: '',
      placeholder: '可选',
      description: 'Komiic账号邮箱。匿名每天只有300张图片配额，登录后配额高很多',
    },
    {
      key: 'password',
      label: '密码',
      type: 'password',
      default: '',
      placeholder: '可选',
      description: 'Komiic账号密码，与邮箱一起填才会登录',
    },
  ],

  async search(args, ctx) {
    const body = graphql(
      `query searchComicsAndAuthors($keyword: String!) {
         searchComicsAndAuthors(keyword: $keyword) { comics ${COMIC_BODY} }
       }`,
      'searchComicsAndAuthors',
      { keyword: args.keyword },
    )
    const data = await request(ctx, body)
    // 搜索结果一次性返回，没有分页
    return { comics: (data.searchComicsAndAuthors?.comics ?? []).map(toSummary), hasMore: false }
  },

  /** 按作者搜索: 先搜作者名，再取这位作者的全部作品(接口一次给出，没有分页) */
  async searchAuthor(args, ctx) {
    const body = graphql(
      `query searchAuthors($keyword: String!) {
         searchComicsAndAuthors(keyword: $keyword) { authors { id name } }
       }`,
      'searchAuthors',
      { keyword: args.keyword },
    )
    const data = await request(ctx, body)
    const author = (data.searchComicsAndAuthors?.authors ?? [])[0]
    if (author === undefined) {
      return { comics: [], hasMore: false }
    }
    ctx.log(`匹配到作者: ${author.name}`)
    const worksBody = graphql(
      `query comicsByAuthor($authorId: ID!) {
         getComicsByAuthor(authorId: $authorId) ${COMIC_BODY}
       }`,
      'comicsByAuthor',
      { authorId: String(author.id) },
    )
    const worksData = await request(ctx, worksBody)
    return { comics: (worksData.getComicsByAuthor ?? []).map(toSummary), hasMore: false }
  },

  async latest(args, ctx) {
    const body = graphql(
      `query commonQuery($pagination: Pagination!) {
         comics: recentUpdate(pagination: $pagination) ${COMIC_BODY}
       }`,
      'commonQuery',
      {
        pagination: { limit: 30, offset: (args.page - 1) * 30, orderBy: 'DATE_UPDATED', status: '', asc: false },
      },
    )
    const data = await request(ctx, body)
    const comics = data.comics ?? []
    return { comics: comics.map(toSummary), hasMore: comics.length >= 30 }
  },

  /** 清单是`每周必看`分页的内容来源 */
  async lists(args, ctx) {
    const lists = [
      { id: 'hot', title: '热门' },
      {
        id: 'recommend',
        title: '推荐',
        filters: [
          {
            key: 'period',
            label: '时间',
            options: [
              { label: '本周', value: 'WEEK' },
              { label: '本月', value: 'MONTH' },
              { label: '今年', value: 'YEAR' },
            ],
          },
        ],
      },
    ]

    // 分类清单的选项来自接口，拿不到就不提供分类清单，不影响其它清单
    try {
      const body = graphql(`query allCategory { allCategory { id name } }`, 'allCategory')
      const data = await request(ctx, body)
      const categories = data.allCategory ?? []
      if (categories.length > 0) {
        lists.push({
          id: 'category',
          title: '分类',
          filters: [
            {
              key: 'category',
              label: '题材',
              options: categories.map((category) => ({ label: category.name, value: String(category.id) })),
            },
          ],
        })
      }
    } catch (error) {
      ctx.log(`获取分类失败，跳过分类清单: ${error.message.split('\n')[0]}`)
    }

    return { lists }
  },

  /** 获取清单内容: `args.filters`是各筛选项选中的值 */
  async list(args, ctx) {
    const limit = 30
    const pagination = {
      limit,
      offset: (args.page - 1) * limit,
      orderBy: 'DATE_UPDATED',
      asc: false,
    }

    let operation
    let query
    let variables
    if (args.listId === 'recommend') {
      operation = 'topRecommendedComics'
      query = `query ${operation}($period: RecommendationPeriod!, $pagination: Pagination!) {
        comics: topRecommendedComics(period: $period, pagination: $pagination) ${COMIC_BODY}
      }`
      variables = { period: String(args.filters?.period ?? 'WEEK'), pagination }
    } else if (args.listId === 'category') {
      operation = 'comicByCategories'
      query = `query ${operation}($categoryId: [ID!]!, $pagination: Pagination!) {
        comics: comicByCategories(categoryId: $categoryId, pagination: $pagination) ${COMIC_BODY}
      }`
      variables = { categoryId: [String(args.filters?.category ?? '1')], pagination }
    } else {
      operation = 'hotComics'
      query = `query ${operation}($pagination: Pagination!) {
        comics: hotComics(pagination: $pagination) ${COMIC_BODY}
      }`
      variables = { pagination }
    }

    const data = await request(ctx, graphql(query, operation, variables))
    const comics = data.comics ?? []
    return { comics: comics.map(toSummary), hasMore: comics.length >= limit }
  },

  async comic(args, ctx) {
    const body = graphql(
      `query mangaQuery($comicId: ID!) {
         comicById(comicId: $comicId) ${COMIC_BODY}
         chaptersByComicId(comicId: $comicId) { id serial type }
       }`,
      'mangaQuery',
      { comicId: args.comicId },
    )
    const data = await request(ctx, body)
    const comic = data.comicById
    if (comic === null || comic === undefined) {
      throw new Error(`没有找到ID为${args.comicId}的漫画`)
    }

    // 卷在前、话在后，各自按序号升序
    const chapters = (data.chaptersByComicId ?? [])
      .slice()
      .sort((a, b) => {
        if (a.type !== b.type) {
          return a.type === 'book' ? -1 : 1
        }
        return Number.parseFloat(a.serial) - Number.parseFloat(b.serial)
      })
      .map((chapter, index) => ({
        id: String(chapter.id),
        title: chapter.type === 'book' ? `第 ${chapter.serial} 卷` : `第 ${chapter.serial} 話`,
        order: index + 1,
      }))

    return {
      id: String(comic.id),
      title: comic.title,
      cover: comic.imageUrl,
      author: (comic.authors ?? []).map((author) => author.name).join(', '),
      status: comic.status === 'ONGOING' ? '連載中' : comic.status === 'END' ? '完結' : undefined,
      tags: (comic.categories ?? []).map((category) => category.name),
      intro: comic.description,
      chapters,
    }
  },

  /** 漫画在网站上的网页地址(`修正元数据`的对话框里会显示这个链接) */
  async comicUrl(args, ctx) {
    return `https://${domain(ctx.settings.domain)}/comic/${args.comicId}`
  },

  async pages(args, ctx) {
    const body = graphql(
      `
        query imagesByChapterId($chapterId: ID!) {
          imagesByChapterId(chapterId: $chapterId) {
            kid
          }
        }
      `,
      'imagesByChapterId',
      { chapterId: args.chapterId },
    )
    const data = await request(ctx, body)
    const images = data.imagesByChapterId ?? []
    if (images.length === 0) {
      throw new Error('章节的图片列表为空')
    }

    const cookie = await loginCookie(ctx)
    return {
      pages: images.map((image) => ({
        url: `https://${domain(ctx.settings.domain)}/api/image/${image.kid}`,
        blockNum: 0,
      })),
      // 图片有防盗链，请求时要带章节页的Referer；登录后的会话cookie也在这一起带给下载端
      headers: {
        referer: `https://${domain(ctx.settings.domain)}/comic/${args.comicId}/chapter/${args.chapterId}/images/all`,
        accept: '*/*',
        ...(cookie ? { cookie } : {}),
      },
    }
  },
})

/** 去掉域名前后的协议和斜杠 */
function domain(value) {
  return String(value || '')
    .trim()
    .replace(/^https?:\/\//, '')
    .replace(/\/+$/, '')
}

/** 组装GraphQL请求体 */
function graphql(query, operationName, variables) {
  return { query: query.replace(/\s+/g, ' ').trim(), operationName, variables }
}

/** 登录会话的默认有效期(接口的cookie不带过期时间时按它算) */
const SESSION_TTL_MS = 12 * 60 * 60 * 1000
/** 登录失败后隔这么久才再试，免得每解析一章都白打一次登录接口 */
const LOGIN_RETRY_INTERVAL_MS = 10 * 60 * 1000

/** 有账号时登录拿会话cookie(图片配额比匿名高得多)；失败只警告不阻断，退回匿名配额继续。
 * 会话缓存在`ctx.state`里: 每解析一章都要带cookie，不能每章都登录一次(整本下载=几百次登录，站点会当异常登录处理) */
async function loginCookie(ctx) {
  const email = String(ctx.settings.email || '').trim()
  const password = String(ctx.settings.password || '')
  if (!email || !password) {
    return ''
  }
  const session = ctx.state.loginSession
  const forThisAccount = session?.forAccount === email
  if (forThisAccount && typeof session?.cookie === 'string' && session.cookie !== '' && Date.now() < (session.expiresAt ?? 0)) {
    return session.cookie
  }
  // 刚刚登录失败过: 这段时间直接用匿名配额，不反复登录
  if (forThisAccount && Date.now() < (session?.retryAt ?? 0)) {
    return ''
  }
  const saveSession = (next) => {
    ctx.state.loginSession = { forAccount: email, ...next }
  }
  try {
    const resp = await ctx.http.post(`https://${domain(ctx.settings.domain)}/api/login`, {
      json: { email, password },
      headers: {
        'user-agent': USER_AGENT,
        accept: 'application/json',
        referer: `https://${domain(ctx.settings.domain)}/login`,
        origin: `https://${domain(ctx.settings.domain)}`,
      },
      responseType: 'json',
    })
    if (resp.status !== 200) {
      ctx.log(`Komiic: 登录失败(状态码${resp.status})，继续用匿名配额: ${String(resp.text()).slice(0, 120)}`)
      saveSession({ cookie: '', expiresAt: 0, retryAt: Date.now() + LOGIN_RETRY_INTERVAL_MS })
      return ''
    }
    // 宿主把多条Set-Cookie用换行合并在一起；cookie header里多条用"; "连接，去掉各条的属性部分
    const setCookies = String(resp.headers['set-cookie'] || '')
    const cookie = setCookies
      .split('\n')
      .map((line) => line.split(';')[0].trim())
      .filter(Boolean)
      .join('; ')
    if (!cookie) {
      ctx.log('Komiic: 登录响应没有返回cookie，继续用匿名配额')
      saveSession({ cookie: '', expiresAt: 0, retryAt: Date.now() + LOGIN_RETRY_INTERVAL_MS })
      return ''
    }
    // cookie带了Max-Age/Expires就用它(提前一分钟作废)，没带按默认有效期
    let expiresAt = Date.now() + SESSION_TTL_MS
    const maxAge = /max-age=(\d+)/i.exec(setCookies)?.[1]
    if (maxAge !== undefined) {
      expiresAt = Date.now() + Number(maxAge) * 1000 - 60 * 1000
    } else {
      const expires = /expires=([^;\n]+)/i.exec(setCookies)?.[1]
      const parsed = expires === undefined ? Number.NaN : Date.parse(expires.trim())
      if (!Number.isNaN(parsed)) {
        expiresAt = parsed - 60 * 1000
      }
    }
    saveSession({ cookie, expiresAt, retryAt: 0 })
    ctx.log('Komiic: 登录成功，之后的图片请求都使用账号配额')
    return cookie
  } catch (error) {
    ctx.log(`Komiic: 登录异常，继续用匿名配额: ${String(error.message || error).slice(0, 120)}`)
    saveSession({ cookie: '', expiresAt: 0, retryAt: Date.now() + LOGIN_RETRY_INTERVAL_MS })
    return ''
  }
}

async function request(ctx, body) {
  const resp = await ctx.http.post(`https://${domain(ctx.settings.domain)}/api/query`, {
    json: body,
    headers: {
      'user-agent': USER_AGENT,
      accept: 'application/json',
      referer: `https://${domain(ctx.settings.domain)}/`,
      origin: `https://${domain(ctx.settings.domain)}`,
    },
    responseType: 'json',
  })
  if (resp.status !== 200) {
    throw new Error(`接口请求失败，状态码(${resp.status}): ${resp.text().slice(0, 200)}`)
  }
  // GraphQL的错误放在errors字段里，出错时data为null
  const json = resp.json()
  if (json.data === null || json.data === undefined) {
    throw new Error(`接口返回错误: ${JSON.stringify(json.errors ?? json).slice(0, 200)}`)
  }
  return json.data
}

function toSummary(comic) {
  return {
    id: String(comic.id),
    title: comic.title,
    cover: comic.imageUrl,
    author: (comic.authors ?? []).map((author) => author.name).join(', '),
    status: comic.status === 'ONGOING' ? '連載中' : comic.status === 'END' ? '完結' : undefined,
    tags: (comic.categories ?? []).map((category) => category.name),
  }
}
