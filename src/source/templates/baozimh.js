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

  /** 清单是`每周必看`分页的内容来源: 一个清单对应站内一个列表页或首页的一个区块 */
  async lists(args, ctx) {
    return {
      lists: [
        // 站内唯一的排行: 首页的`热门漫画`区块(带名次，没有周榜/月榜)
        { id: 'hot', title: '热门漫画' },
        {
          id: 'recommend',
          title: '推荐',
          filters: [
            {
              key: 'section',
              label: '板块',
              options: [
                { label: '推薦國漫', value: '推薦國漫' },
                { label: '推薦韓漫', value: '推薦韓漫' },
                { label: '推薦日漫', value: '推薦日漫' },
                { label: '熱血漫畫', value: '熱血漫畫' },
              ],
            },
          ],
        },
        { id: 'new', title: '最新' },
        {
          id: 'classify',
          title: '分类',
          filters: [
            {
              key: 'region',
              label: '地区',
              options: [
                { label: '全部', value: '' },
                { label: '國漫', value: 'cn' },
                { label: '日本', value: 'jp' },
                { label: '韓國', value: 'kr' },
                { label: '歐美', value: 'en' },
              ],
            },
            {
              key: 'state',
              label: '进度',
              options: [
                { label: '全部', value: '' },
                { label: '連載中', value: 'serial' },
                { label: '已完結', value: 'pub' },
              ],
            },
            {
              key: 'type',
              label: '题材',
              options: [
                { label: '全部', value: '' },
                ...[
                  '戀愛|lianai', '純愛|chunai', '古風|gufeng', '異能|yineng', '懸疑|xuanyi',
                  '劇情|juqing', '科幻|kehuan', '奇幻|qihuan', '玄幻|xuanhuan', '穿越|chuanyue',
                  '冒險|mouxian', '推理|tuili', '武俠|wuxia', '格鬥|gedou', '戰爭|zhanzheng',
                  '熱血|rexie', '搞笑|gaoxiao', '大女主|danuzhu', '都市|dushi', '總裁|zongcai',
                  '後宮|hougong', '日常|richang', '韓漫|hanman', '少年|shaonian', '其它|qita',
                ].map((item) => {
                  const [label, value] = item.split('|')
                  return { label, value }
                }),
              ],
            },
            {
              // 分类的第4个筛选: 按标题首字母(站点的filter参数)
              key: 'filter',
              label: '首字母',
              options: [
                { label: '全部', value: '' },
                { label: 'ABCD', value: 'ABCD' },
                { label: 'EFGH', value: 'EFGH' },
                { label: 'IJKL', value: 'IJKL' },
                { label: 'MNOP', value: 'MNOP' },
                { label: 'QRST', value: 'QRST' },
                { label: 'UVW', value: 'UVW' },
                { label: 'XYZ', value: 'XYZ' },
                { label: '0-9', value: '0-9' },
              ],
            },
          ],
        },
      ],
    }
  },

  /** 获取清单内容: `args.filters`是各筛选项选中的值(空字符串表示全部) */
  async list(args, ctx) {
    const webDomain = domain(ctx.settings.webDomain)
    if (args.listId === 'hot' || args.listId === 'recommend') {
      // 首页的排行和推荐区块一次性给出，没有分页
      const resp = await gkFetch(ctx, `https://${webDomain}/`)
      const page = ctx.html.parse(resp.text())
      const title = args.listId === 'hot' ? '熱門漫畫' : String(args.filters?.section ?? '推薦國漫')
      return { comics: parseHomeSection(page, title), hasMore: false }
    }

    let pageUrl
    if (args.listId === 'classify') {
      // 站点的分类页不接受空值的筛选参数(会返回404)，也不会保留page=1(会301跳转)，
      // 所以只带上真正选中的筛选，页码大于1时才带page
      const query = new URLSearchParams()
      for (const key of ['region', 'state', 'type', 'filter']) {
        const value = String(args.filters?.[key] ?? '')
        if (value !== '') {
          query.set(key, value)
        }
      }
      if (args.page > 1) {
        query.set('page', String(args.page))
      }
      const queryString = query.toString()
      pageUrl = `https://${webDomain}/classify${queryString === '' ? '' : `?${queryString}`}`
    } else {
      pageUrl = `https://${webDomain}/list/new${args.page > 1 ? `?page=${args.page}` : ''}`
    }

    const resp = await gkFetch(ctx, pageUrl)
    const page = ctx.html.parse(resp.text())
    const comics = parseCards(page)
    return { comics, hasMore: comics.length > 0 }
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
      // 第一个标签是连载状态，其余的才是题材
      tags: tags.slice(tags[0] === '連載中' || tags[0] === '已完結' || tags[0] === '连载中' || tags[0] === '已完结' ? 1 : 0),
      intro: page.select('p.comics-detail__desc')?.text().trim(),
      chapters,
    }
  },

  /** 漫画在网站上的网页地址(`修正元数据`的对话框里会显示这个链接) */
  async comicUrl(args, ctx) {
    return `https://${domain(ctx.settings.webDomain)}${args.comicId}`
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

/** 按区块标题解析首页的一个板块(热门漫画、推荐国漫等)，板块一次性给出全部内容 */
function parseHomeSection(page, title) {
  for (const section of page.selectAll('.index-recommend-items')) {
    const sectionTitle = section.select('.catalog-title')?.text().trim()
    if (sectionTitle === title) {
      return parseCards(section)
    }
  }
  throw new Error(`首页里没有找到名为\`${title}\`的板块，网站可能改版了`)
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
 * 带反爬挑战的GET。流程与浏览器完全一致，cookie全部交给app的cookie jar收发:
 *   ① GET → 403，响应种下会话cookie(`__Host-gk_browser_*`)并给出工作量证明(PoW)挑战
 *   ② 算出nonce，带着会话cookie去verify → 通过后响应再种下通行cookie(`__Host-gk_clearance_*`，全站有效约1小时)
 *   ③ 重新GET，jar里的两颗cookie一起带上 → 放行；之后一小时内的请求都直接通过
 *
 * 注意不能手动写cookie请求头: 模板手动带了cookie头时，app的http客户端(reqwest)就不会再从jar里补cookie，
 * 通行cookie送不出去，表现为verify通过了但后续请求仍然403。
 *
 * 整个流程排成一条队列串行执行。同一个会话每次403都会换发新的挑战，而verify必须带着
 * 发挑战时的那颗会话cookie、解当前的挑战，所以并发请求各自403时会在jar上交错
 * (会话cookie被后到的覆盖、挑战被替换)而得到`binding_mismatch`。串行之后jar的状态机
 * 像浏览器一样逐步演进: 第一个请求解开挑战，排在后面的请求带着通行cookie直接通过。
 */
let gateQueue = Promise.resolve()

/** 把任务排到队尾执行(前一个无论成败都放行下一个)，返回任务自己的结果 */
function enqueue(task) {
  const run = gateQueue.then(task, task)
  gateQueue = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

async function gkFetch(ctx, url) {
  return enqueue(() => gkFetchSerial(ctx, url))
}

async function gkFetchSerial(ctx, url) {
  let resp = await gatedGet(ctx, url)
  // 最多解3轮: verify被拒多半是挑战过期或被替换，重新取一个再解
  for (let attempt = 0; isChallenge(resp) && attempt < 3; attempt++) {
    await solveChallenge(ctx, resp)
    resp = await gatedGet(ctx, url)
  }
  checkStatus(resp, url)
  return resp
}

async function gatedGet(ctx, url) {
  return ctx.http.get(url, { headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml' } })
}

/** 403且确实是gatekeeper的反爬挑战(别的403例如Cloudflare的拦截不算，原样交给调用方报错) */
function isChallenge(resp) {
  if (resp.status !== 403) {
    return false
  }
  if (resp.headers['x-gatekeeper-challenge'] !== undefined) {
    return true
  }
  const body = resp.text()
  return body.includes('challengeId:') || body.includes('"challenge_required"')
}

function checkStatus(resp, url) {
  if (resp.status !== 200) {
    throw new Error(`请求失败，状态码(${resp.status}): ${url}`)
  }
}

/** 解开403的反爬挑战；挑战过期/被替换这类临时失败不抛错，由调用方重新取挑战再解 */
async function solveChallenge(ctx, failedResp) {
  let html = failedResp.text().trim()
  // 有的403直接返回挑战页面，有的返回JSON，里面带挑战页面的地址
  if (html.startsWith('{')) {
    const pointer = JSON.parse(html)
    if (pointer.error !== 'challenge_required' || pointer.challenge_url === undefined) {
      throw new Error(`访问被拒绝(403): ${JSON.stringify(pointer).slice(0, 200)}`)
    }
    ctx.log('403返回JSON指针形式，获取挑战页面')
    const page = await gatedGet(ctx, new URL(pointer.challenge_url, failedResp.url).href)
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

  // 算出一个nonce，让sha256("gatekeeper-pow-v1:<id>:<nonce>")的前导零比特数达到难度。
  // 难度与时间都要设上限: 这是所有漫画源共用的worker里的同步循环，
  // 站点一旦给出异常的难度值(或有人伪造挑战页)，不设上限就会把别的漫画源一起卡死
  if (!Number.isInteger(difficultyBits) || difficultyBits < 1 || difficultyBits > MAX_POW_DIFFICULTY) {
    throw new Error(`反爬挑战的难度异常(${difficultyBits}比特)，已放弃求解`)
  }
  const prefix = `gatekeeper-pow-v1:${challengeId}:`
  const deadline = Date.now() + POW_TIME_BUDGET_MS
  let nonce = 0
  for (; ; nonce++) {
    const digest = ctx.crypto.sha256(`${prefix}${nonce}`)
    if (leadingZeroBits(digest) >= difficultyBits) {
      break
    }
    if ((nonce & 0xfff) === 0 && Date.now() > deadline) {
      throw new Error(`反爬挑战在${POW_TIME_BUDGET_MS / 1000}秒内没有算出来(难度${difficultyBits}比特)，已放弃`)
    }
  }
  ctx.log(`反爬挑战已解开(nonce=${nonce}, 难度=${difficultyBits}比特)`)

  // 会话cookie由jar自动带上(它必须与发挑战时的一致，否则服务器回binding_mismatch)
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
  if (verify.status === 200 && result?.status === 'passed') {
    return
  }
  const code = result?.error
  if (verify.status === 409 || code === 'challenge_expired' || code === 'challenge_missing' || code === 'challenge_busy') {
    ctx.log(`反爬挑战已失效(${code ?? `状态码${verify.status}`})，重新获取挑战`)
    return
  }
  throw new Error(`反爬挑战验证没有通过: ${JSON.stringify(result).slice(0, 200)}`)
}

/** 十六进制哈希值的前导零比特数 */
/** 能接受的最大PoW难度(真实站点是16比特)与最长求解时间 */
const MAX_POW_DIFFICULTY = 24
const POW_TIME_BUDGET_MS = 15_000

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
