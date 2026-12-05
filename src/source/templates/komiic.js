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
      intro: comic.description,
      chapters,
    }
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

    return {
      pages: images.map((image) => ({
        url: `https://${domain(ctx.settings.domain)}/api/image/${image.kid}`,
        blockNum: 0,
      })),
      // 图片有防盗链，请求时要带章节页的Referer
      headers: {
        referer: `https://${domain(ctx.settings.domain)}/comic/${args.comicId}/chapter/${args.chapterId}/images/all`,
        accept: '*/*',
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
  }
}
