// 拷贝漫画 —— JSON接口 + 加密章节页的完整示例
//
// 搜索/详情/章节是普通的JSON接口；图片地址藏在网页版的章节页里，
// 用AES-CBC加密(密钥和密文都嵌在页面的js变量中)，这个脚本演示了完整的解密流程。
//
// 线路域名经常变，失效时在`漫画源管理`的设置里换即可。

// 搜索/详情接口
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36'

defineExtractor({
  name: '拷贝漫画',
  description: '拷贝漫画(copymanga)，线路失效时改设置里的域名即可',

  settingsSchema: [
    {
      key: 'apiDomain',
      label: 'API域名',
      type: 'text',
      default: 'api.copy4000.com',
      description: '搜索、详情、章节列表用。可换: api.mangacopy.com、api.copymanga.tv 等',
    },
    {
      key: 'webDomain',
      label: '网页域名',
      type: 'text',
      default: 'www.copy4000.com',
      description: '章节图片页面用。可换: www.mangacopy.com、www.copy20.com 等',
    },
    {
      key: 'version',
      label: '版本号',
      type: 'text',
      default: '2026.10.16',
      description: '请求头里的version，接口校验不通过时改新',
    },
  ],

  // 搜索。args.keyword为关键词，args.page为页码(从1开始)
  async search(args, ctx) {
    const data = await api(ctx, 'search/comic', {
      platform: '1',
      q: args.keyword,
      q_type: '',
      limit: '30',
      offset: String((args.page - 1) * 30),
    })
    const { list, total, offset } = data
    return {
      comics: list.map(toSummary),
      hasMore: offset + list.length < total,
    }
  },

  // 最新(按更新时间排序)
  async latest(args, ctx) {
    const data = await api(ctx, 'comics', {
      ordering: '-datetime_updated',
      limit: '30',
      offset: String((args.page - 1) * 30),
    })
    const { list, total, offset } = data
    return {
      comics: list.map(toSummary),
      hasMore: offset + list.length < total,
    }
  },

  /** 清单是`每周必看`分页的内容来源 */
  async lists() {
    return {
      lists: [
        { id: 'new', title: '最近更新' },
        { id: 'hot', title: '人气最高' },
        {
          id: 'rank',
          title: '排行榜',
          filters: [
            {
              key: 'period',
              label: '时间',
              options: [
                { label: '周榜', value: 'week' },
                { label: '月榜', value: 'month' },
                { label: '总榜', value: 'total' },
                { label: '日榜', value: 'day' },
              ],
            },
          ],
        },
      ],
    }
  },

  /** 获取清单内容: `args.filters`是各筛选项选中的值 */
  async list(args, ctx) {
    const limit = 30
    const offset = (args.page - 1) * limit

    if (args.listId === 'rank') {
      const period = String(args.filters?.period ?? 'week')
      const data = await api(ctx, 'ranks', {
        date_type: period,
        limit: String(limit),
        offset: String(offset),
      })
      // 个别条目没有comic对象(下架/受限)时跳过它，别让整个排行榜打不开
      const list = (data.list ?? []).filter((item) => item?.comic != null)
      const comics = list.map((item) => toSummary(item.comic))
      return {
        comics,
        hasMore: offset + (data.list?.length ?? 0) < (data.total ?? 0),
      }
    }

    const data = await api(ctx, 'comics', {
      // 人气最高按点击数排序，其余的按更新时间
      ordering: args.listId === 'hot' ? '-popular' : '-datetime_updated',
      limit: String(limit),
      offset: String(offset),
    })
    const { list = [], total = 0 } = data
    return {
      comics: list.map(toSummary),
      hasMore: offset + list.length < total,
    }
  },

  // 漫画详情(章节列表)
  async comic(args, ctx) {
    const data = await api(ctx, `comic2/${args.comicId}`, { platform: '1' })
    const { comic, groups } = data

    // 章节按分组(连载/番外等)分别拉取，接口每次最多500条
    const chapters = []
    for (const group of Object.values(groups)) {
      const list = []
      for (;;) {
        const page = await api(ctx, `comic/${args.comicId}/group/${group.path_word}/chapters`, {
          limit: '500',
          offset: String(list.length),
        })
        list.push(...page.list)
        if (list.length >= page.total || page.list.length === 0) {
          break
        }
      }
      // 接口从最新往回排，反转让第1话排在前面
      for (const chapter of [...list].reverse()) {
        const title = group.path_word === 'default' ? chapter.name : `${group.name}：${chapter.name}`
        chapters.push({ id: chapter.uuid, title, order: chapters.length + 1 })
      }
    }

    return {
      id: String(comic.path_word),
      title: comic.name,
      cover: coverUrl(comic.cover),
      author: (comic.author ?? []).map((tag) => tag.name).join(', '),
      status: comic.status?.value === 0 ? '连载中' : comic.status?.value === 1 ? '已完结' : undefined,
      // 接口只有一个题材字段(theme)
      tags: comic.theme?.name ? [String(comic.theme.name)] : undefined,
      intro: [comic.region?.display, comic.brief].filter(Boolean).join('\n'),
      chapters,
    }
  },

  // 漫画在网站上的网页地址(`修正元数据`的对话框里会显示这个链接)
  async comicUrl(args, ctx) {
    return `https://${domain(ctx.settings.webDomain)}/comic/${args.comicId}`
  },

  // 章节的图片列表
  async pages(args, ctx) {
    const chapterUrl = `https://${domain(ctx.settings.webDomain)}/comic/${args.comicId}/chapter/${args.chapterId}`
    const page = await ctx.http.get(chapterUrl, { headers: { accept: 'text/html' } })
    if (page.status !== 200) {
      throw new Error(`获取章节页面失败，状态码(${page.status})`)
    }
    const html = page.text()

    // 页面里的js变量: var cct = '<密钥>'; var contentKey = '<16字符IV的原文><AES密文的hex>'
    const cct = /var cct = '([^']*)'/.exec(html)?.[1]
    const contentKey = /var contentKey = '([^']*)'/.exec(html)?.[1]
    if (!cct || !contentKey || contentKey.length <= 16) {
      throw new Error('在章节页面中没有找到加密的图片数据，请更新`网页域名`或`版本号`设置')
    }

    const key = paddedKey(cct)
    const iv = ctx.crypto.utf8Encode(contentKey.slice(0, 16))
    const cipherText = ctx.crypto.hexDecode(contentKey.slice(16))
    const plain = ctx.crypto.utf8Decode(ctx.crypto.aesDecrypt(cipherText, key, 'CBC', iv))
    const images = JSON.parse(plain)

    return {
      pages: images.map((image) => ({ url: image.url, blockNum: 0 })),
      headers: { referer: `https://${domain(ctx.settings.webDomain)}/` },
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

/** AES密钥为cct字符串的UTF-8字节，补零到16/24/32字节 */
function paddedKey(cct) {
  const bytes = ctx_crypto_utf8(cct)
  const size = bytes.length <= 16 ? 16 : bytes.length <= 24 ? 24 : 32
  const padded = new Uint8Array(size)
  padded.set(bytes)
  return padded
}

// settings在defineExtractor之后才能用到ctx，这里放一个独立的编码函数
function ctx_crypto_utf8(text) {
  return new TextEncoder().encode(text)
}

/** 调用拷贝的JSON接口，返回results字段 */
async function api(ctx, path, query) {
  const url = `https://${domain(ctx.settings.apiDomain)}/api/v3/${path}`
  const resp = await ctx.http.get(url, {
    query,
    headers: {
      'user-agent': USER_AGENT,
      platform: '1',
      version: String(ctx.settings.version || '').trim() || '2026.10.16',
      accept: 'application/json',
    },
    responseType: 'json',
  })
  if (resp.status !== 200) {
    throw new Error(`接口请求失败，状态码(${resp.status}): ${resp.text().slice(0, 200)}`)
  }
  const body = resp.json()
  if (body.code !== 200) {
    throw new Error(`接口返回错误(${body.code}): ${body.message}`)
  }
  return body.results
}

/** 封面地址带上尺寸后缀时去掉，拿到原图 */
function coverUrl(url) {
  return url === undefined || url === null ? undefined : url.replace(/\.\d+x\d+\.\w+$/, '')
}

function toSummary(comic) {
  return {
    id: String(comic.path_word),
    title: comic.name,
    cover: coverUrl(comic.cover),
    author: (comic.author ?? []).map((tag) => tag.name).join(', '),
    status: comic.status?.value === 0 ? '连载中' : comic.status?.value === 1 ? '已完结' : undefined,
    tags: comic.theme?.name ? [String(comic.theme.name)] : undefined,
  }
}
