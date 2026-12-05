// 签名与加密接口示例
//
// 很多APP、小程序的接口都有下面这几样东西，这个示例把它们串了起来:
//   1. 签名:      每个请求带时间戳t和签名sign(本例为md5(密钥 + t + 请求体的JSON文本))
//   2. 登录token: 请求头里要带token，token保存在`ctx.state`里(每个漫画源独立、重启app后还在)，过期后自动重新登录
//   3. 加密:      响应的data字段是AES加密后再base64编码的，需要解密
//
// 接口约定(标有【改】的地方按目标网站的接口文档修改):
//   POST {baseUrl}/api/login    { username, password }              -> { code: 0, data: 加密的{ token, expiresIn } }
//   POST {baseUrl}/api/search   { keyword, page }                    -> { code: 0, data: 加密的{ list: [...], hasMore } }
//   POST {baseUrl}/api/comic    { id }                               -> { code: 0, data: 加密的漫画详情 }
//   POST {baseUrl}/api/chapter  { id }                               -> { code: 0, data: 加密的{ images: [...] } }
//   token失效时接口返回code为401

defineExtractor({
  name: '签名与加密接口示例',
  description: '接口需要签名、登录token或响应解密时参考这个',

  settingsSchema: [
    {
      key: 'baseUrl',
      label: '接口地址',
      type: 'text',
      default: 'https://api.example.com',
      description: '不要以/结尾',
    },
    {
      key: 'apiKey',
      label: '签名密钥',
      type: 'password',
      default: '',
    },
    {
      key: 'aesKey',
      label: '响应解密密钥',
      type: 'password',
      default: '',
      description: '16、24或32个字符，对应AES-128、192、256',
    },
    {
      key: 'username',
      label: '账号',
      type: 'text',
      default: '',
    },
    {
      key: 'password',
      label: '密码',
      type: 'password',
      default: '',
    },
  ],

  // 【改】搜索
  async search(args, ctx) {
    const data = await request(ctx, '/api/search', { keyword: args.keyword, page: args.page })

    return {
      // 【改】把接口返回的每一项转换成app认识的结构，id和title必须有，其余可选: cover、author、status、intro
      comics: data.list.map((item) => ({
        id: String(item.id),
        title: item.title,
        cover: item.cover,
        author: item.author,
      })),
      hasMore: data.hasMore,
    }
  },

  // 【改】漫画详情(章节列表)
  async comic(args, ctx) {
    const data = await request(ctx, '/api/comic', { id: args.comicId })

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

  // 【改】章节的图片列表
  async pages(args, ctx) {
    const data = await request(ctx, '/api/chapter', { id: args.chapterId })

    return {
      // 图片地址必须是绝对地址，相对地址用`new URL(地址, 网页地址).href`补全
      // 图片被切成n×n块打乱时填写blockNum(块数)，普通图片不填
      pages: data.images.map((url) => ({ url })),
    }
  },
})

/** 发送带签名的请求，自动处理登录token和响应解密 */
async function request(ctx, path, body) {
  const url = `${ctx.settings.baseUrl}${path}`

  // token不存在或已过期时先登录。`ctx.state`是每个漫画源独立的持久化存储，重启app后数据还在
  const tokenIsValid = typeof ctx.state.token === 'string' && Date.now() < ctx.state.tokenExpiresAt
  if (!tokenIsValid) {
    await login(ctx)
  }

  let result = await post(ctx, url, body)
  // token失效(比如在别处登录后被顶掉)时重新登录后重试一次
  if (result.code === 401) {
    await login(ctx)
    result = await post(ctx, url, body)
  }
  if (result.code !== 0) {
    throw new Error(`请求${path}失败，code=${result.code}: ${result.message}`)
  }

  return decrypt(ctx, result.data)
}

/** 登录并把token和过期时间保存到`ctx.state` */
async function login(ctx) {
  const result = await post(ctx, `${ctx.settings.baseUrl}/api/login`, {
    username: ctx.settings.username,
    password: ctx.settings.password,
  })
  if (result.code !== 0) {
    throw new Error(`登录失败，code=${result.code}: ${result.message}`)
  }

  const data = decrypt(ctx, result.data)
  ctx.state.token = data.token
  ctx.state.tokenExpiresAt = Date.now() + data.expiresIn * 1000
}

/** 【改】发送带签名的POST请求，返回响应的JSON */
async function post(ctx, url, body) {
  const t = Math.floor(Date.now() / 1000)
  const headers = {
    t: String(t),
    // 签名算法每个网站都不一样，常见的是把参数按固定顺序拼接后做md5，可以在`ctx.crypto`里找到常用的摘要和加密函数
    sign: ctx.crypto.md5(`${ctx.settings.apiKey}${t}${JSON.stringify(body)}`),
  }
  if (typeof ctx.state.token === 'string') {
    headers.authorization = `Bearer ${ctx.state.token}`
  }

  const resp = await ctx.http.post(url, { json: body, headers, responseType: 'json' })
  if (resp.status !== 200) {
    throw new Error(`请求${new URL(url).pathname}失败，预料之外的状态码(${resp.status}): ${resp.text().slice(0, 200)}`)
  }
  return resp.json()
}

/** 【改】解密响应的data字段: base64解码后是AES-ECB加密的数据 */
function decrypt(ctx, data) {
  const key = ctx.crypto.utf8Encode(ctx.settings.aesKey)
  const decrypted = ctx.crypto.aesDecrypt(ctx.crypto.base64Decode(data), key)
  return JSON.parse(ctx.crypto.utf8Decode(decrypted))
}
