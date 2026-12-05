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
    const data = await rawApi(
      ctx,
      `/search/index?source=0&size=20&keyword=${encodeURIComponent(args.keyword)}&page=${args.page}`,
    )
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

    const tags = (list) => (list ?? []).map((tag) => tag.tag_name).join(', ')
    return {
      id: String(info.id),
      title: info.title,
      cover: info.cover,
      author: tags(info.authors),
      status: info.status?.[0]?.tag_name,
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
  const token = resp.json()?.data?.userInfo?.token
  if (typeof token !== 'string' || token === '') {
    throw new Error('登录失败，请检查设置里的账号密码')
  }
  // 从JWT里取过期时间
  const payloadPart = token.split('.')[1]
  const payload = JSON.parse(
    ctx.crypto.utf8Decode(ctx.crypto.base64Decode(payloadPart.replace(/-/g, '+').replace(/_/g, '/'))),
  )
  ctx.state.token = token
  ctx.state.tokenExpiresAt = (payload.exp ?? 0) * 1000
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
