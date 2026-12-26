// 再漫画 —— 带平台头的JSON接口
//
// 接口本身是开放的，但部分接口要求特定的请求头(Platform: h5/pc)，
// 付费章节还需要登录(在设置里填账号密码，脚本会自动登录并把token存在ctx.state里)。

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36'

defineExtractor({
  name: '再漫画',
  description: '再漫画(zaimanhua)，汉化日漫',

  settingsSchema: [
    {
      key: 'apiDomain',
      label: 'API域名',
      type: 'text',
      default: 'v4api.zaimanhua.com',
    },
    {
      key: 'webDomain',
      label: '网页域名',
      type: 'text',
      default: 'www.zaimanhua.com',
      description: '个别漫画的章节列表被隐藏时，用网页版的接口补充',
    },
    {
      key: 'username',
      label: '账号(可选)',
      type: 'text',
      default: '',
      description: '付费章节需要登录后才能读',
    },
    {
      key: 'password',
      label: '密码(可选)',
      type: 'password',
      default: '',
    },
  ],

  async search(args, ctx) {
    let data
    try {
      data = await rawApi(
        ctx,
        `/search/index?source=0&size=20&keyword=${encodeURIComponent(args.keyword)}&page=${args.page}`,
      )
    } catch (error) {
      // 站点的搜索接口会整站故障(2026-12实测所有线路都回errno=2「系统错误」)，
      // 要说清楚不是关键词的问题，并指路还能用的清单浏览
      const reason = String(error?.message || error).split('\n')[0]
      throw new Error(`再漫画的搜索接口暂时不可用(${reason})。不是关键词的问题，可以改到「每周必看」用最近更新/分类清单浏览`)
    }
    return {
      comics: (data.list ?? []).map(toSummary),
      hasMore: args.page * 20 < data.total,
    }
  },

  async latest(args, ctx) {
    const data = await rawApi(ctx, `/comic/update/list/0/${args.page}`)
    const list = data ?? []
    return { comics: list.map(toSummary), hasMore: list.length > 0 }
  },

  /** 清单是`每周必看`分页的内容来源 */
  async lists(args, ctx) {
    const lists = [{ id: 'update', title: '最近更新' }]

    // 筛选项来自网页版的接口，拿不到就只给一个不带筛选的分类清单
    let types
    try {
      types = await webApi(ctx, 'filter_type')
    } catch (error) {
      ctx.log(`获取筛选项失败: ${error.message.split('\n')[0]}`)
    }
    const toOptions = (items) =>
      (items ?? []).map((item) => ({ label: item.name, value: String(item.id ?? item.val ?? '') }))

    const filters = []
    if ((types?.theme?.length ?? 0) > 0) {
      filters.push({ key: 'theme', label: '题材', options: toOptions(types.theme) })
    }
    if ((types?.audience?.length ?? 0) > 0) {
      filters.push({ key: 'audience', label: '读者群', options: toOptions(types.audience) })
    }
    if ((types?.status?.length ?? 0) > 0) {
      filters.push({ key: 'status', label: '进度', options: toOptions(types.status) })
    }
    lists.push({ id: 'filter', title: '分类', filters })

    return { lists }
  },

  /** 获取清单内容: `args.filters`是各筛选项选中的值 */
  async list(args, ctx) {
    const size = 30
    if (args.listId === 'filter') {
      const query = new URLSearchParams()
      query.set('page', String(args.page))
      query.set('size', String(size))
      for (const key of ['theme', 'audience', 'status']) {
        const value = String(args.filters?.[key] ?? '')
        if (value !== '') {
          query.set(key, value)
        }
      }
      const data = await webApi(ctx, `filter?${query.toString()}`)
      const comics = (data.comicList ?? []).map(toWebSummary)
      return { comics, hasMore: (args.page - 1) * size + comics.length < data.totalNum }
    }

    const data = await webApi(ctx, `update_list?page=${args.page}&size=${size}`)
    const comics = (data.list ?? []).map(toWebSummary)
    return { comics, hasMore: (args.page - 1) * size + comics.length < data.totalNum }
  },

  async comic(args, ctx) {
    let info = await detail(ctx, args.comicId)
    // 章节列表被隐藏且已登录时，改用网页版的接口拿完整列表
    if (info.isHideChapter === 1 && info.canRead === true) {
      info = await pcDetail(ctx, args.comicId)
    }
    const groups = info.chapters ?? info.chapterList ?? []

    const chapters = []
    for (const group of groups) {
      for (const chapter of group.data ?? []) {
        const prefix = group.title && groups.length > 1 ? `${group.title}：` : ''
        chapters.push({
          id: String(chapter.chapter_id),
          title: `${prefix}${chapter.chapter_title}`,
          order: chapters.length + 1,
        })
      }
    }

    const tagNames = (list) => (list ?? []).map((tag) => String(tag.tag_name ?? '').trim()).filter((tag) => tag !== '')
    const authorNames = tagNames(info.authors)
    return {
      id: String(info.id),
      title: info.title,
      cover: info.cover,
      author: authorNames.join(', '),
      status: info.status?.[0]?.tag_name,
      // 题材标签(接口的字段叫themes)，写进本地库存的元数据里
      tags: tagNames(info.themes),
      intro: info.description,
      chapters,
    }
  },

  async pages(args, ctx) {
    const data = await api(ctx, `/comic/chapter/${args.comicId}/${args.chapterId}?_v=2.2.5`, { Platform: 'h5' })
    if (data.canRead !== true) {
      throw new Error('这个章节需要登录且用户等级不足，请在`漫画源管理`的设置里填写账号密码')
    }
    const images = data.page_url_hd ?? []
    if (images.length === 0) {
      throw new Error('章节的图片列表为空')
    }
    return { pages: images.map((url) => ({ url, blockNum: 0 })), headers: {} }
  },
})

/** 去掉域名前后的协议和斜杠 */
function domain(value) {
  return String(value || '')
    .trim()
    .replace(/^https?:\/\//, '')
    .replace(/\/+$/, '')
}

/** 网页版的接口(域名是`网页域名`)，返回data字段 */
async function webApi(ctx, path) {
  const resp = await ctx.http.get(`https://${domain(ctx.settings.webDomain)}/api/v1/comic1/${path}`, {
    headers: { 'user-agent': USER_AGENT, accept: 'application/json' },
    responseType: 'json',
  })
  if (resp.status !== 200) {
    throw new Error(`接口请求失败，状态码(${resp.status}): ${resp.text().slice(0, 200)}`)
  }
  const body = resp.json()
  if (body.errno !== 0) {
    throw new Error(`接口返回错误(${body.errno}): ${body.errmsg}`)
  }
  return body.data
}

/** 调用接口，返回data字段(各端点的包装方式不同，由调用方自己解) */
async function rawApi(ctx, path, extraHeaders) {
  await ensureToken(ctx)
  const headers = { 'user-agent': USER_AGENT, accept: 'application/json', ...authHeaders(ctx), ...extraHeaders }
  const resp = await ctx.http.get(`https://${domain(ctx.settings.apiDomain)}/app/v1${path}`, {
    headers,
    responseType: 'json',
  })
  if (resp.status !== 200) {
    throw new Error(`接口请求失败，状态码(${resp.status}): ${resp.text().slice(0, 200)}`)
  }
  const body = resp.json()
  // 有的端点没有errno字段
  if (body.errno !== undefined && body.errno !== 0) {
    throw new Error(`接口返回错误(${body.errno}): ${body.errmsg}`)
  }
  return body.data
}

/** 漫画详情和章节图片的data里还包着一层(键名为comicInfo或data) */
function unwrap(data) {
  const wrapped = data?.comicInfo ?? data?.data
  if (wrapped === null || wrapped === undefined) {
    throw new Error(`接口返回的内容不符合预期: ${JSON.stringify(data).slice(0, 200)}`)
  }
  return wrapped
}

/** 详情和章节图片的data里还包着一层，用这个函数取最里层 */
async function api(ctx, path, extraHeaders) {
  return unwrap(await rawApi(ctx, path, extraHeaders))
}

async function detail(ctx, mangaId) {
  return unwrap(await rawApi(ctx, `/comic/detail/${mangaId}?_v=2.2.5`))
}

/** 网页版接口，能拿到被隐藏的章节列表 */
async function pcDetail(ctx, mangaId) {
  const headers = { ...authHeaders(ctx), Platform: 'pc', accept: 'application/json' }
  const resp = await ctx.http.get(
    `https://${domain(ctx.settings.webDomain)}/api/v1/comic2/comic/detail?id=${mangaId}`,
    {
      headers,
      responseType: 'json',
    },
  )
  if (resp.status !== 200) {
    throw new Error(`获取章节列表失败，状态码(${resp.status})`)
  }
  const body = resp.json()
  if (body.errno !== 0) {
    throw new Error(`接口返回错误(${body.errno}): ${body.errmsg}`)
  }
  return unwrap(body.data)
}

/** 登录令牌存在ctx.state里(每个漫画源独立、重启app后还在)，过期后自动重新登录 */
function authHeaders(ctx) {
  const token = ctx.state.token
  return typeof token === 'string' && token !== '' && Date.now() < (ctx.state.tokenExpiresAt ?? 0)
    ? { authorization: `Bearer ${token}` }
    : {}
}

async function ensureToken(ctx) {
  const username = String(ctx.settings.username ?? '').trim()
  const password = String(ctx.settings.password ?? '')
  const tokenIsValid =
    typeof ctx.state.token === 'string' && ctx.state.token !== '' && Date.now() < (ctx.state.tokenExpiresAt ?? 0)
  if (username === '' || password === '' || tokenIsValid) {
    return
  }

  // 密码先做md5再提交
  const resp = await ctx.http.post(`https://account-api.zaimanhua.com/v1/login/passwd`, {
    form: { username, passwd: ctx.crypto.md5(password) },
    headers: { accept: 'application/json' },
    responseType: 'json',
  })
  const loginBody = resp.json()
  const token = loginBody?.data?.userInfo?.token
  if (typeof token !== 'string' || token === '') {
    // 带上服务端的原话(账号密码错/账号不存在等)，别只说一句笼统的登录失败
    const reason = loginBody?.errmsg ?? loginBody?.errno ?? `状态码(${resp.status})`
    throw new Error(`再漫画登录失败: ${reason}。请检查漫画源设置里的账号密码`)
  }
  // 从JWT里取过期时间(令牌格式变了就按「很快过期」处理，下次调用自动重新登录，不要在这里抛出看不懂的错误)
  let expiresAt = 0
  try {
    const payloadPart = token.split('.')[1]
    const payload = JSON.parse(
      ctx.crypto.utf8Decode(ctx.crypto.base64Decode(payloadPart.replace(/-/g, '+').replace(/_/g, '/'))),
    )
    expiresAt = (payload.exp ?? 0) * 1000
  } catch {
    ctx.log('登录令牌不是预期的JWT格式，按短期有效处理')
  }
  ctx.state.token = token
  ctx.state.tokenExpiresAt = expiresAt > Date.now() ? expiresAt : Date.now() + 5 * 60 * 1000
  ctx.log('登录成功')
}

function toSummary(item) {
  return {
    id: String(item.comic_id || item.id),
    title: item.title,
    cover: item.cover,
    author: item.authors,
    status: item.status,
  }
}

/** 网页版接口的漫画字段(app版接口用comic_id/title，网页版用id/name) */
function toWebSummary(item) {
  return {
    id: String(item.comicId ?? item.id),
    title: item.title ?? item.name,
    cover: item.cover,
    author: item.authors,
    status: item.status,
  }
}
