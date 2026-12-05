// 包子漫画 —— HTML网页爬取 + 反爬工作量证明(PoW)的完整示例
//
// 网站版的章节页只有占位图(引导下载app)，真正的章节内容页在镜像域名上:
// twmanga.com的/comic/chapter路径对非浏览器客户端开放；appcn.baozimh.com的
// /baozimhapp路径会被Cloudflare按TLS指纹拦下(只放行真实浏览器和部分客户端)。
// 主站首次访问会被403的反爬挑战拦住: 需要算出一个nonce让sha256哈希的前导零比特数
// 达到难度，提交通过后才能继续访问。这个脚本演示了完整的挑战应对流程。
//
// 域名会变，失效时在`漫画源管理`的设置里换即可。

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36'

defineExtractor({
  name: '包子漫画',
  description: '包子漫画(baozimh)，国漫韩漫为主，域名失效时改设置里的域名即可',

  settingsSchema: [
    {
      key: 'webDomain',
      label: '网页域名',
      type: 'text',
      default: 'www.baozimh.com',
      description: '搜索、详情、章节列表用。可换: tw.webmota.com、www.twmanga.com、kukuc.co 等',
    },
    {
      key: 'appDomain',
      label: '章节内容域名',
      type: 'text',
      default: 'www.twmanga.com',
      description: '章节的图片页面用(会依次尝试/comic/chapter、/baozimhapp/comic/chapter两个路径)。备用: appcn.baozimh.com',
    },
  ],

  async search(args, ctx) {
    const resp = await gkFetch(
      ctx,
      `https://${domain(ctx.settings.webDomain)}/search?q=${encodeURIComponent(args.keyword)}`,
    )
    const page = ctx.html.parse(resp.text())
    const comics = []
    for (const card of page.selectAll('div.comics-card')) {
      const titleNode = card.select('.comics-card__title')
      const poster = card.select('.comics-card__poster')
      if (titleNode === null || poster === null) {
        continue
      }
      const title = titleNode.text().trim()
      // 网站会先输出模板占位符再由浏览器填充，跳过占位符
      if (title === '' || title.includes('{{')) {
        continue
      }
      const href = poster.attr('href')
      if (href === undefined || href === null || href === '') {
        continue
      }
      const img = poster.select('amp-img') ?? poster.select('img')
      const rawCover = img?.attr('data-src') ?? img?.attr('src')
      comics.push({
        id: href,
        title,
        cover: unwrapCover(new URL(rawCover, 'https://x').href),
      })
    }
    // 搜索结果一次性返回，没有分页
    return { comics, hasMore: false }
  },

  async latest(args, ctx) {
    const resp = await gkFetch(ctx, `https://${domain(ctx.settings.webDomain)}/list/new`)
    const page = ctx.html.parse(resp.text())
    return { comics: parseCards(page), hasMore: false }
  },

  async comic(args, ctx) {
    const resp = await gkFetch(ctx, `https://${domain(ctx.settings.webDomain)}${args.comicId}`)
    const page = ctx.html.parse(resp.text())

    const title = page.select('h1.comics-detail__title')?.text().trim()
    if (title === undefined || title === '') {
      throw new Error('没有找到漫画详情，可能已被下架')
    }
    const cover = page.select('meta[name=og:image]')?.attr('content')
    const tags = page.selectAll('div.tag-list > span.tag').map((tag) => tag.text().trim())

    // 章节列表在两个容器里(普通章节和其它/番外)，接口从最新往回排，反转让第1话排在前面
    const nodes = [
      ...page.selectAll('#chapter-items .comics-chapters'),
      ...page.selectAll('#chapters_other_list .comics-chapters'),
    ]
    const elements = nodes.length > 0 ? nodes : page.selectAll('.comics-chapters')
    const chapters = elements
      .slice()
      .reverse()
      .map((element, index) => {
        const href = element.select('a[href]')?.attr('href')
        if (href === undefined || href === null) {
          return null
        }
        return {
          id: href,
          title: element.text().trim(),
          order: index + 1,
        }
      })
      .filter((chapter) => chapter !== null)

    return {
      id: args.comicId,
      title,
      cover: unwrapCover(cover ?? undefined),
      author: page.select('h2.comics-detail__author')?.text().trim().split(',').join(', '),
      status:
        tags[0] === '連載中' || tags[0] === '连载中'
          ? '連載中'
          : tags[0] === '已完結' || tags[0] === '已完结'
            ? '已完結'
            : undefined,
      intro: page.select('p.comics-detail__desc')?.text().trim(),
      chapters,
    }
  },

  async pages(args, ctx) {
    const failures = []
    for (const pageUrl of chapterPageUrls(ctx, args.chapterId)) {
      let resp
      try {
        resp = await gkFetch(ctx, pageUrl)
      } catch (error) {
        failures.push(`${new URL(pageUrl).host}: ${error.message.split('\n')[0]}`)
        continue
      }
      const page = ctx.html.parse(resp.text())
      // twmanga镜像的章节页是AMP格式(amp-img)，appcn的是img，用属性选择器两者通吃
      const images = page.selectAll('.comic-contain [data-src]')
      if (images.length === 0) {
        failures.push(`${new URL(pageUrl).host}: 页面里没有图片`)
        continue
      }

      const webDomain = domain(ctx.settings.webDomain)
      return {
        // 图片CDN会按地区跳转，有的节点不通，换成主站的域名
        pages: images.map((img) => ({
          url: new URL(img.attr('data-src'), pageUrl).href.replace('.baozicdn.com', '.baozimh.com'),
          blockNum: 0,
        })),
        headers: { referer: `https://${webDomain}/` },
      }
    }
    throw new Error(`所有章节内容地址都拿不到图片，可能需要更新设置里的\`章节内容域名\`。${failures.join(' | ')}`)
  },
})

/** 去掉域名前后的协议和斜杠 */
function domain(value) {
  return String(value || '')
    .trim()
    .replace(/^https?:\/\//, '')
    .replace(/\/+$/, '')
}

function parseCards(page) {
  const comics = []
  for (const card of page.selectAll('div.comics-card')) {
    const titleNode = card.select('.comics-card__title')
    const poster = card.select('.comics-card__poster')
    const href = poster?.attr('href')
    const title = titleNode?.text().trim()
    if (titleNode === null || poster === null || href === undefined || title === '' || title.includes('{{')) {
      continue
    }
    const img = poster.select('amp-img') ?? poster.select('img')
    const rawCover = img?.attr('data-src') ?? img?.attr('src')
    comics.push({ id: href, title, cover: unwrapCover(new URL(rawCover, 'https://x').href) })
  }
  return comics
}

/** 别的站的封面被包在网站的缩放器里，会返回500，把原始地址取出来 */
function unwrapCover(url) {
  if (url === undefined || url === null) {
    return undefined
  }
  return /\/cover\/(https?:\/\/[^?]+)/.exec(url)?.[1] ?? url
}

/** 章节页的全部候选地址: 镜像域名的两个路径优先，web域名的跳转链接兜底 */
function chapterPageUrls(ctx, chapterId) {
  const url = new URL(chapterId, 'https://x')
  const segments = url.pathname.split('/').filter(Boolean)
  const index = segments.indexOf('chapter')
  // 新一点的章节链接是/user/page_direct?comic_id=...&section_slot=...&chapter_slot=...，只有查询参数
  const comicId = url.searchParams.get('comic_id')
  let slug
  let slot
  if (comicId !== null && comicId !== '') {
    slug = comicId
    slot = `${url.searchParams.get('section_slot')}_${url.searchParams.get('chapter_slot')}.html`
  } else {
    slug = segments[index + 1]
    slot = segments[index + 2]
  }

  const appDomain = domain(ctx.settings.appDomain)
  const webDomain = domain(ctx.settings.webDomain)
  const candidates = []
  if (slug !== undefined && slot !== undefined) {
    // appcn的/baozimhapp路径会被Cloudflare按TLS指纹拦下非浏览器客户端，twmanga的/comic/chapter路径不拦
    candidates.push(`https://${appDomain}/comic/chapter/${slug}/${slot}`)
    candidates.push(`https://${appDomain}/baozimhapp/comic/chapter/${slug}/${slot}`)
  }
  if (comicId !== null && comicId !== '') {
    // 网页版的跳转链接会302到有完整章节内容的镜像(客户端自动跟随跳转)
    candidates.push(
      `https://${webDomain}/user/page_direct?comic_id=${encodeURIComponent(comicId)}&section_slot=${encodeURIComponent(url.searchParams.get('section_slot') ?? '')}&chapter_slot=${encodeURIComponent(url.searchParams.get('chapter_slot') ?? '')}`,
    )
  } else if (chapterId.startsWith('/')) {
    candidates.push(`https://${webDomain}${chapterId}`)
  }
  return candidates
}

/**
 * 带反爬挑战的GET: 403时解开工作量证明(PoW)挑战后重试一次
 * (每个漫画源有独立的cookie，通过挑战的凭证会自动保存)
 */
async function gkFetch(ctx, url) {
  let resp = await ctx.http.get(url, {
    headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml' },
  })
  if (resp.status !== 403) {
    checkStatus(resp, url)
    return resp
  }

  await solveChallenge(ctx, resp)
  resp = await ctx.http.get(url, {
    headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml' },
  })
  checkStatus(resp, url)
  return resp
}

function checkStatus(resp, url) {
  if (resp.status !== 200) {
    throw new Error(`请求失败，状态码(${resp.status}): ${url}`)
  }
}

/** 解开403的反爬挑战 */
async function solveChallenge(ctx, failedResp) {
  let html = failedResp.text().trim()
  // 有的403直接返回挑战页面，有的返回JSON，里面带挑战页面的地址
  if (html.startsWith('{')) {
    const pointer = JSON.parse(html)
    if (pointer.error !== 'challenge_required' || pointer.challenge_url === undefined) {
      throw new Error(`访问被拒绝(403): ${JSON.stringify(pointer).slice(0, 200)}`)
    }
    ctx.log('403返回JSON指针形式，获取挑战页面')
    const page = await ctx.http.get(new URL(pointer.challenge_url, failedResp.url).href, {
      headers: { 'user-agent': USER_AGENT, accept: 'text/html' },
    })
    if (page.status !== 200) {
      throw new Error(`获取反爬挑战页面失败，状态码(${page.status}): ${page.text().slice(0, 200)}`)
    }
    html = page.text()
  }

  const field = (regex) => {
    const match = regex.exec(html)?.[1]
    if (match === undefined) {
      // 带上实际内容片段，方便诊断反爬方案的变动
      throw new Error(`反爬挑战的格式变了，请更新漫画源(收到的内容: ${html.slice(0, 300)})`)
    }
    return match
  }
  const challengeId = field(/challengeId:"(\w+)"/)
  const ticket = field(/ticket:"([^"]+)"/)
  const verifyUrl = field(/verifyUrl:"([^"]+)"/)
  const difficultyBits = Number(field(/difficultyBits:(\d+)/))

  // 算出一个nonce，让sha256("gatekeeper-pow-v1:<id>:<nonce>")的前导零比特数达到难度
  const prefix = `gatekeeper-pow-v1:${challengeId}:`
  let nonce = 0
  for (; ; nonce++) {
    const digest = ctx.crypto.sha256(`${prefix}${nonce}`)
    if (leadingZeroBits(digest) >= difficultyBits) {
      break
    }
  }
  ctx.log(`反爬挑战已解开(nonce=${nonce}, 难度=${difficultyBits}比特)`)

  const verify = await ctx.http.post(new URL(verifyUrl, failedResp.url).href, {
    json: { challenge_id: challengeId, ticket, nonce: String(nonce) },
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      origin: new URL(failedResp.url).origin,
    },
    responseType: 'json',
  })
  const result = verify.json()
  if (verify.status !== 200 || result.status !== 'passed') {
    throw new Error(`反爬挑战验证没有通过: ${JSON.stringify(result).slice(0, 200)}`)
  }
}

/** 十六进制哈希值的前导零比特数 */
function leadingZeroBits(digest) {
  let bits = 0
  for (const digit of digest) {
    if (digit === '0') {
      bits += 4
      continue
    }
    const value = Number.parseInt(digit, 16)
    bits += Math.clz32(value) - 28
    break
  }
  return bits
}
