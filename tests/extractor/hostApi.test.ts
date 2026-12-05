/** host API(`ctx.crypto`、`ctx.html`、`ctx.http`)的测试，计算结果以Node的`crypto`为准 */
import assert from 'node:assert/strict'
import { createCipheriv, createHash, createHmac, randomBytes } from 'node:crypto'
import { test } from 'node:test'
import { createContext, crypto, html } from '../../src/source/worker/hostApi.ts'
import type { HostHttpRequest, HostHttpResponse } from '../../src/source/protocol.ts'
import type { HttpTransport } from '../../src/source/worker/hostApi.ts'

const noHttp: HttpTransport = async () => {
  throw new Error('这个测试不应该发送http请求')
}

const makeCtx = () => createContext(noHttp, { settings: {}, state: {}, log: () => {} })

test('md5、sha1、sha256、sha512、hmac与Node的计算结果一致', () => {
  const text = '禁漫天堂abc中文'
  const nodeDigest = (algorithm: string, data: string) => createHash(algorithm).update(data, 'utf8').digest('hex')

  assert.equal(crypto.md5('abc'), '900150983cd24fb0d6963f7d28e17f72')
  assert.equal(crypto.md5(text), nodeDigest('md5', text))
  assert.equal(crypto.sha1(text), nodeDigest('sha1', text))
  assert.equal(crypto.sha256(text), nodeDigest('sha256', text))
  assert.equal(crypto.sha512(text), nodeDigest('sha512', text))
  // 传入二进制时的结果应该与传入对应的字符串一致
  assert.equal(crypto.sha256(crypto.utf8Encode(text)), nodeDigest('sha256', text))

  const key = '签名密钥'
  const nodeHmac = (algorithm: string) => createHmac(algorithm, key).update(text).digest('hex')
  assert.equal(crypto.hmacSha1(key, text), nodeHmac('sha1'))
  assert.equal(crypto.hmacSha256(key, text), nodeHmac('sha256'))
  assert.equal(crypto.hmacSha512(key, text), nodeHmac('sha512'))
})

test('AES加解密与Node的结果一致(ECB、CBC，密钥长度16/24/32)', () => {
  const plain = crypto.utf8Encode('需要加密的内容abc'.repeat(7))

  for (const keyLength of [16, 24, 32]) {
    const bits = keyLength * 8
    const key = randomBytes(keyLength)
    const iv = randomBytes(16)

    const nodeEcb = createCipheriv(`aes-${bits}-ecb`, key, null)
    const expectedEcb = Buffer.concat([nodeEcb.update(plain), nodeEcb.final()])
    const encryptedEcb = crypto.aesEncrypt(plain, key)
    assert.deepEqual(Buffer.from(encryptedEcb), expectedEcb)
    assert.deepEqual(Buffer.from(crypto.aesDecrypt(encryptedEcb, key)), Buffer.from(plain))

    const nodeCbc = createCipheriv(`aes-${bits}-cbc`, key, iv)
    const expectedCbc = Buffer.concat([nodeCbc.update(plain), nodeCbc.final()])
    const encryptedCbc = crypto.aesEncrypt(plain, key, 'CBC', iv)
    assert.deepEqual(Buffer.from(encryptedCbc), expectedCbc)
    assert.deepEqual(Buffer.from(crypto.aesDecrypt(encryptedCbc, key, 'CBC', iv)), Buffer.from(plain))
  }
})

test('base64、hex、utf8的编解码', () => {
  const text = 'base64测试🎉'
  const bytes = crypto.utf8Encode(text)

  assert.deepEqual(Buffer.from(bytes), Buffer.from(text, 'utf8'))
  assert.equal(crypto.utf8Decode(bytes), text)
  assert.equal(crypto.base64Encode(text), Buffer.from(text).toString('base64'))
  assert.equal(crypto.base64Encode(bytes), Buffer.from(text).toString('base64'))
  assert.deepEqual(Buffer.from(crypto.base64Decode(Buffer.from(text).toString('base64'))), Buffer.from(text))
  assert.equal(crypto.hexEncode(bytes), Buffer.from(text).toString('hex'))
  assert.deepEqual(Buffer.from(crypto.hexDecode(crypto.hexEncode(bytes))), Buffer.from(text))
  // 二进制数据(每种的字节都出现)的base64不能受字符编码影响
  const binary = Uint8Array.from(Array.from({ length: 256 }, (_, index) => index))
  assert.deepEqual(Buffer.from(crypto.base64Decode(crypto.base64Encode(binary))), Buffer.from(binary))
  assert.equal(crypto.randomBytes(32).length, 32)
})

test('AES解密时密钥不对或数据不是整数个块会给出提示', () => {
  const key = crypto.utf8Encode('0123456789abcdef')
  const encrypted = crypto.aesEncrypt(crypto.utf8Encode('hello'), key)

  assert.throws(() => crypto.aesDecrypt(encrypted, crypto.utf8Encode('0000000000000000')), /AES解密失败/)
  assert.throws(() => crypto.aesDecrypt(encrypted.subarray(0, 10), key), /整数倍/)
})

test('html: 用CSS选择器查找节点并读取文本和属性', () => {
  const document = html.parse(
    '<div class="a"><b class="x">Hello &amp; 世界</b><a href="/x">link</a><b class="x">2</b></div>',
  )

  assert.equal(document.select('.a > b')?.text(), 'Hello & 世界')
  assert.equal(document.select('a')?.attr('href'), '/x')
  assert.equal(document.select('a')?.attr('data-none'), undefined)
  assert.deepEqual(
    document.selectAll('b.x').map((node) => node.text()),
    ['Hello & 世界', '2'],
  )
  assert.equal(document.select('.missing'), null)
  assert.deepEqual(document.selectAll('.missing'), [])
  assert.equal(document.select('a')?.outerHtml(), '<a href="/x">link</a>')
  assert.equal(
    document.select('.a')?.html(),
    '<b class="x">Hello &amp; 世界</b><a href="/x">link</a><b class="x">2</b>',
  )
  assert.equal(html.select('<p id="i">t</p>', '#i')?.text(), 't')
  assert.equal(html.selectAll('<p>a</p><p>b</p>', 'p').length, 2)
})

test('http: query、请求体与响应的text/json/bytes', async () => {
  const requests: HostHttpRequest[] = []
  let nextData: HostHttpResponse['data'] = ''
  const transport: HttpTransport = async (request) => {
    requests.push(request)
    return {
      status: 200,
      headers: { 'content-type': 'application/json' },
      url: request.url,
      responseType: request.responseType ?? 'text',
      data: nextData,
      isJson: false,
    }
  }
  const ctx = createContext(transport, { settings: {}, state: {}, log: () => {} })

  nextData = '{"ok": true, "标题": "值"}'
  const search = await ctx.http.get('http://example.com/api', { query: { a: 1, b: undefined, c: '中', d: null } })
  assert.equal(search.status, 200)
  assert.equal(search.ok, true)
  assert.equal(search.url, 'http://example.com/api')
  assert.deepEqual(search.json(), { ok: true, 标题: '值' })
  assert.equal(search.text(), nextData)
  assert.deepEqual(Buffer.from(search.bytes()), Buffer.from(nextData))
  assert.deepEqual(requests[0], {
    url: 'http://example.com/api',
    method: 'GET',
    headers: undefined,
    query: { a: 1, c: '中' },
    body: undefined,
    responseType: 'text',
    timeoutSec: undefined,
  })

  await ctx.http.post('http://example.com/api', { json: { a: 1 }, responseType: 'json' })
  assert.deepEqual(requests[1].body, { json: { a: 1 } })
  assert.equal(requests[1].method, 'POST')

  await ctx.http.post('http://example.com/api', { form: { a: '1' } })
  assert.deepEqual(requests[2].body, { form: { a: '1' } })

  await ctx.http.request('http://example.com/api', { method: 'put', text: 'hello' })
  assert.deepEqual(requests[3].body, { text: 'hello' })
  assert.equal(requests[3].method, 'put')

  await ctx.http.post('http://example.com/api', { bytes: new Uint8Array([1, 2, 255]) })
  assert.deepEqual(requests[4].body, { bytes: Buffer.from([1, 2, 255]).toString('base64') })

  // responseType为bytes时，data是base64字符串
  nextData = Buffer.from([1, 2, 3]).toString('base64')
  const bytes = await ctx.http.get('http://example.com/api', { responseType: 'bytes' })
  assert.deepEqual(Buffer.from(bytes.bytes()), Buffer.from([1, 2, 3]))

  // 响应不是JSON时，json()的报错要带上状态码和网址
  nextData = '<html></html>'
  const page = await ctx.http.get('http://example.com/not-json')
  assert.throws(() => page.json(), /不是合法的JSON\(status=200，url=http:\/\/example.com\/not-json\)/)

  await assert.rejects(() => ctx.http.get(''), /url不能为空/)
})

test('http: 代发失败与4xx响应', async () => {
  const transport: HttpTransport = async (request) => {
    if (request.url.endsWith('/fail')) {
      throw new Error('连接超时')
    }
    return { status: 404, headers: {}, url: request.url, responseType: 'text', data: 'Not Found', isJson: false }
  }
  const ctx = createContext(transport, { settings: {}, state: {}, log: () => {} })

  await assert.rejects(() => ctx.http.get('http://example.com/fail'), /连接超时/)
  const notFound = await ctx.http.get('http://example.com/missing')
  assert.equal(notFound.ok, false)
  assert.equal(notFound.status, 404)
  assert.equal(notFound.text(), 'Not Found')
})

test('log: 非字符串的参数会被格式化成一行', async () => {
  const lines: string[] = []
  const ctx = createContext(noHttp, { settings: {}, state: {}, log: (line) => lines.push(line) })
  ctx.log('搜索', { keyword: 'a', page: 1 }, new Uint8Array([1, 2]))
  assert.deepEqual(lines, ['搜索 {"keyword":"a","page":1} Uint8Array(2字节)'])
  await ctx.sleep(1)
})

test('http: responseType为json但响应不是JSON时，text()得到原文，json()给出带状态码和响应内容的提示', async () => {
  const errorPage: HttpTransport = async (request) => ({
    status: 502,
    headers: {},
    url: request.url,
    responseType: 'json',
    data: '<html>Bad Gateway</html>',
    isJson: false,
  })
  const ctx = createContext(errorPage, { settings: {}, state: {}, log: () => {} })

  // 接口出错时常常返回html，这时请求本身不算失败，由extractor检查状态码
  const resp = await ctx.http.get('http://example.com/api', { responseType: 'json' })
  assert.equal(resp.status, 502)
  assert.equal(resp.ok, false)
  assert.equal(resp.text(), '<html>Bad Gateway</html>')
  assert.throws(
    () => resp.json(),
    /响应内容不是合法的JSON\(status=502，url=http:\/\/example\.com\/api\)，响应的前100个字符: <html>Bad Gateway<\/html>/,
  )

  // 响应本身就是一个JSON字符串(接口直接返回JSON编码的字符串)时不能被当成解析失败
  const stringJson: HttpTransport = async (request) => ({
    status: 200,
    headers: {},
    url: request.url,
    responseType: 'json',
    data: 'plain text',
    isJson: true,
  })
  const stringCtx = createContext(stringJson, { settings: {}, state: {}, log: () => {} })
  const stringResp = await stringCtx.http.get('http://example.com/api', { responseType: 'json' })
  assert.equal(stringResp.json(), 'plain text')
  assert.equal(stringResp.text(), 'plain text')
})
