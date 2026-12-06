// 禁漫天堂(JS版) —— 与app内置的禁漫天堂功能等价的extractor，并支持多线路自动切换
//
// 内置的禁漫天堂是写死在app里的，改不了；这份脚本把它用extractor重新实现了一遍，
// 线路域名、APP版本号都做成了设置项(在`漫画源管理`里改)，以后线路再失效不用等app更新。
// `API域名`可以填多个，某条线路出问题时会自动换下一条(失败过的线路10分钟内不再使用)。
//
// 这个文件也是一个完整的例子: 带token的加密接口、AES解密、单章本子、图片重排(blockNum)都有。

// 以下常量来自禁漫天堂的APP协议
const APP_TOKEN_SECRET = '18comicAPP'
// 请求/chapter_view_template时用的密钥与其它接口不同
const APP_TOKEN_SECRET_2 = '18comicAPPContent'
const APP_DATA_SECRET = '185Hcomic3PAPP7R'
const DEFAULT_APP_VERSION = '2.0.13'
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36'
// 取不到scramble_id时使用JM旧算法的默认值
const FALLBACK_SCRAMBLE_ID = 220980
// 线路失败后多久之内不再使用它
const LINE_COOLDOWN_MS = 10 * 60 * 1000

/** 各条线路最近一次失败的时间(只在内存里，app重启后清空) */
const lineFailedAt = new Map()

defineExtractor({
  name: '禁漫天堂(JS版)',
  description: '内置禁漫天堂的可修改版本，支持多个线路自动切换，线路失效时改设置即可，不用等app更新',

  // 设置表单，用户在`漫画源管理`里填写，脚本里通过`ctx.settings.xxx`读取
  settingsSchema: [
    {
      key: 'apiDomain',
      label: 'API域名',
      type: 'text',
      default: 'www.cdngwc.net, www.cdnhth.net, www.cdnbea.net, www.cdngwc.club, www.cdnutc.cc',
      description:
        '线路失效(提示将body解析为JmResp失败)就换一个。可以填多个，用逗号隔开，前面的线路出问题时自动换下一个',
    },
    {
      key: 'imageDomain',
      label: '图片域名',
      type: 'text',
      default: 'cdn-msp2.jmapiproxy2.cc',
    },
    {
      key: 'coverDomain',
      label: '封面域名',
      type: 'text',
      default: 'cdn-msp3.18comic.vip',
    },
    {
      key: 'webDomain',
      label: '网页域名',
      type: 'text',
      default: '18comic.vip',
      description: '漫画的网页地址(漫画页是/album/漫画ID)，`修正元数据`对话框里的来源链接用',
    },
    {
      key: 'appVersion',
      label: 'APP版本号',
      type: 'text',
      default: DEFAULT_APP_VERSION,
    },
  ],

  // 搜索。args.keyword为关键词，args.page为页码(从1开始)
  async search(args, ctx) {
    return searchByMainTag(ctx, 0, args.keyword, args.page, '搜索')
  },

  /** 按作者搜索，与关键词搜索是同一个接口，main_tag=2表示按作者(1是标签) */
  async searchAuthor(args, ctx) {
    return searchByMainTag(ctx, 2, args.keyword, args.page, '按作者搜索')
  },

  /** 清单是`每周必看`分页的内容来源(与app内置的每周必看一致) */
  async lists(args, ctx) {
    const info = await getJson(ctx, '/week', undefined, '获取每周必看分类')
    // 个别分类的标题是空的，跳过这些选项
    const options = (items, labelOf) =>
      (items || [])
        .map((item) => ({ label: String(labelOf(item) ?? '').trim(), value: String(item.id ?? '') }))
        .filter((option) => option.label !== '' && option.value !== '')
    const categories = options(info.categories, (category) => category.time)
    const types = options(info.type, (type) => type.title)

    return {
      lists: [
        {
          id: 'weekly',
          title: '每周必看',
          filters: [
            { key: 'category', label: '期数', options: categories, default: categories[0]?.value },
            // 与app内置的行为一致: 默认选最后一个类型
            { key: 'type', label: '类型', options: types, default: types[types.length - 1]?.value },
          ],
        },
      ],
    }
  },

  /** 每周必看的内容: 选定期数和类型后一次性返回，没有分页 */
  async list(args, ctx) {
    const data = await getJson(
      ctx,
      '/week/filter',
      { id: String(args.filters?.category ?? ''), type: String(args.filters?.type ?? '') },
      '获取每周必看',
    )
    const comics = (data.list || []).map((item) => toSummary(ctx, item.id, item.name, item.author))
    return { comics, hasMore: false }
  },

  // 漫画详情(章节列表)。args.comicId为`search`返回的漫画id
  async comic(args, ctx) {
    const album = await getJson(ctx, '/album', { id: args.comicId }, '获取漫画')

    const chapters = (album.series || []).map((series, index) => ({
      id: String(series.id),
      title: series.name ? `第${index + 1}话 ${series.name}` : `第${index + 1}话`,
      order: index + 1,
    }))
    // 单章本子没有章节列表，章节ID就是本子ID
    if (chapters.length === 0) {
      chapters.push({ id: String(album.id), title: '第1话', order: 1 })
    }

    return {
      id: String(album.id),
      title: album.name,
      cover: coverUrl(ctx, album.id),
      author: (album.author || []).join(', '),
      tags: toTags(album.tags),
      intro: album.description,
      chapters,
    }
  },

  // 漫画在网站上的网页地址(`修正元数据`的对话框里会显示这个链接)
  async comicUrl(args, ctx) {
    return `https://${domain(ctx.settings.webDomain)}/album/${args.comicId}`
  },

  // 章节的图片列表。args.chapterId为`comic`返回的章节id
  async pages(args, ctx) {
    const chapterId = args.chapterId
    const [scrambleId, chapter] = await Promise.all([
      getScrambleId(ctx, chapterId),
      getJson(ctx, '/chapter', { id: chapterId }, '获取章节'),
    ])

    const pages = []
    for (const filename of chapter.images || []) {
      const dot = filename.lastIndexOf('.')
      const ext = dot === -1 ? '' : filename.slice(dot + 1).toLowerCase()
      const url = `https://${domain(ctx.settings.imageDomain)}/media/photos/${chapterId}/${filename}`
      if (ext === 'gif') {
        // gif不参与重排
        pages.push({ url, blockNum: 0 })
      } else if (ext === 'webp') {
        pages.push({ url, blockNum: blockNum(ctx, scrambleId, Number(chapterId), filename.slice(0, dot)) })
      }
      // 其它格式的图片与内置的行为保持一致，不下载
    }

    return { pages, headers: { 'user-agent': USER_AGENT } }
  },
})

/** 关键词搜索与作者搜索共用: main_tag为0时按关键词，为2时按作者 */
async function searchByMainTag(ctx, mainTag, keyword, page, what) {
  const data = await getJson(
    ctx,
    '/search',
    { main_tag: mainTag, search_query: keyword, page, o: 'mr' },
    what,
  )

  // 搜索JM号这类精确关键词时，接口不返回列表，而是直接重定向到对应的本子
  if (data.redirect_aid) {
    const album = await getJson(ctx, '/album', { id: data.redirect_aid }, '获取漫画')
    return {
      comics: [toSummary(ctx, album.id, album.name, (album.author || []).join(', '), album.tags)],
      hasMore: false,
    }
  }

  const comics = (data.content || []).map((item) => toSummary(ctx, item.id, item.name, item.author))
  // 每页固定80条，不满80条就是最后一页
  return { comics, hasMore: comics.length >= 80 }
}

/** 标签统一转成去空白的字符串数组 */
function toTags(tags) {
  return (tags || []).map((tag) => String(tag).trim()).filter((tag) => tag !== '')
}

/** 去掉域名前后的协议和斜杠 */
function domain(value) {
  return String(value || '')
    .trim()
    .replace(/^https?:\/\//, '')
    .replace(/\/+$/, '')
}

/** 线路与接口路径拼成完整的网址，线路没有写协议时默认为https */
function lineUrl(line, path) {
  return /^https?:\/\//i.test(line) ? `${line}${path}` : `https://${line}${path}`
}

/** 用户填写的所有API线路，按填写顺序排列 */
function apiLines(ctx) {
  return String(ctx.settings.apiDomain || '')
    .split(/[\s,，]+/)
    .map((line) => line.trim().replace(/\/+$/, ''))
    .filter(Boolean)
}

function appVersion(ctx) {
  return String(ctx.settings.appVersion || '').trim() || DEFAULT_APP_VERSION
}

function coverUrl(ctx, id) {
  return `https://${domain(ctx.settings.coverDomain)}/media/albums/${id}_3x4.jpg`
}

function toSummary(ctx, id, title, author, tags) {
  return { id: String(id), title, cover: coverUrl(ctx, id), author, tags: toTags(tags) }
}

/** 标记这个异常是线路本身的问题(请求发不出去、状态码不对、返回的不是JSON)，遇到时应该换一条线路 */
function lineError(message) {
  const error = new Error(message)
  error.isLineError = true
  return error
}

/**
 * 依次尝试各条线路执行`request(line)`
 * `request`抛出`isLineError`的异常时换下一条线路，其它异常直接抛出
 */
async function withLines(ctx, request) {
  const lines = apiLines(ctx)
  if (lines.length === 0) {
    throw new Error('请在`漫画源管理`里填写`API域名`')
  }

  const now = Date.now()
  const healthy = lines.filter((line) => now - (lineFailedAt.get(line) ?? 0) > LINE_COOLDOWN_MS)
  // 所有线路最近都失败过时，还是全部再试一遍
  const candidates = healthy.length > 0 ? healthy : lines

  let lastError
  for (const line of candidates) {
    try {
      return await request(line)
    } catch (error) {
      if (!error.isLineError) {
        throw error
      }
      lastError = error
      lineFailedAt.set(line, Date.now())
      ctx.log(`线路${line}不可用: ${error.message}`)
    }
  }
  throw new Error(`${lastError.message}。已尝试${candidates.length}条线路，请到\`漫画源管理\`里检查\`API域名\``)
}

/** 发送需要解密的GET请求，返回解密后的JSON */
async function getJson(ctx, path, query, what) {
  const { ts, body } = await withLines(ctx, async (line) => {
    const ts = Math.floor(Date.now() / 1000)
    let resp
    try {
      resp = await ctx.http.get(lineUrl(line, path), {
        query,
        headers: {
          token: ctx.crypto.md5(`${ts}${APP_TOKEN_SECRET}`),
          tokenparam: `${ts},${appVersion(ctx)}`,
          'user-agent': USER_AGENT,
        },
        responseType: 'json',
      })
    } catch (error) {
      throw lineError(`${what}失败(${line}): ${error.message}`)
    }
    if (resp.status !== 200) {
      throw lineError(`${what}失败(${line})，预料之外的状态码(${resp.status})${bodySnippet(resp)}`)
    }

    let body
    try {
      body = resp.json()
    } catch (error) {
      // 线路失效时常见的表现: 域名被停放或被重定向到别的网站，返回的是一个html网页
      throw lineError(`${what}失败(${line})，${error.message}`)
    }
    return { ts, body }
  })

  if (body.code !== 200) {
    throw new Error(`${what}失败，预料之外的code: ${JSON.stringify(body).slice(0, 200)}`)
  }
  if (typeof body.data !== 'string') {
    throw new Error(`${what}失败，data字段不是字符串: ${JSON.stringify(body).slice(0, 200)}`)
  }

  return decrypt(ctx, ts, body.data)
}

function bodySnippet(resp) {
  const text = resp.text().trim().slice(0, 200)
  return text === '' ? '' : `: ${text}`
}

/** data字段是base64编码的AES-256-ECB加密数据，密钥是md5(ts + APP_DATA_SECRET)的hex字符串当作字节用 */
function decrypt(ctx, ts, data) {
  const key = ctx.crypto.utf8Encode(ctx.crypto.md5(`${ts}${APP_DATA_SECRET}`))
  const decrypted = ctx.crypto.aesDecrypt(ctx.crypto.base64Decode(data), key)
  return JSON.parse(ctx.crypto.utf8Decode(decrypted))
}

/** 图片的重排规则由/chapter_view_template返回的网页里的js变量给出 */
async function getScrambleId(ctx, chapterId) {
  const html = await withLines(ctx, async (line) => {
    const ts = Math.floor(Date.now() / 1000)
    let resp
    try {
      resp = await ctx.http.get(lineUrl(line, '/chapter_view_template'), {
        query: { id: chapterId, v: ts, mode: 'vertical', page: 0, app_img_shunt: 1, express: 'off' },
        headers: {
          // 这个接口使用的密钥与其它接口不同
          token: ctx.crypto.md5(`${ts}${APP_TOKEN_SECRET_2}`),
          tokenparam: `${ts},${appVersion(ctx)}`,
          'user-agent': USER_AGENT,
        },
      })
    } catch (error) {
      throw lineError(`获取scramble_id失败(${line}): ${error.message}`)
    }
    if (resp.status !== 200) {
      throw lineError(`获取scramble_id失败(${line})，预料之外的状态码(${resp.status})`)
    }
    return resp.text()
  })

  const match = /var scramble_id = ([^;]*);/.exec(html)
  const scrambleId = match === null ? NaN : Number(match[1].trim())
  return Number.isFinite(scrambleId) ? scrambleId : FALLBACK_SCRAMBLE_ID
}

/** 计算一张图片被切成几块(重排用)，算法与app内置的`calculate_block_num`一致 */
function blockNum(ctx, scrambleId, chapterId, filenameWithoutExt) {
  if (chapterId < scrambleId) {
    return 0
  }
  if (chapterId < 268850) {
    return 10
  }
  const x = chapterId < 421926 ? 10 : 8
  // 与内置的实现保持一致: 取md5最后一个字符的字符码(不是它表示的十六进制值)取余
  const lastChar = ctx.crypto.md5(`${chapterId}${filenameWithoutExt}`).slice(-1)
  return (lastChar.charCodeAt(0) % x) * 2 + 2
}
