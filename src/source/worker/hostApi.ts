/**
 * extractor的宿主API(`ctx`)
 *
 * 这个文件不依赖Tauri和浏览器环境，http请求的发送方式由调用方注入，
 * 所以在app里由Rust代发请求，在测试里可以直接用fetch
 */
import { sha1 } from '@noble/hashes/legacy.js'
import { hmac } from '@noble/hashes/hmac.js'
import { sha256, sha512 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import aesJs from 'aes-js'
import { parse } from 'node-html-parser'
import type { HTMLElement } from 'node-html-parser'
import SparkMD5 from 'spark-md5'
import type { HostHttpRequest, HostHttpResponse } from '../protocol.ts'
import type { JsonValue } from '../../bindings.ts'

/** http请求的发送方式 */
export type HttpTransport = (request: HostHttpRequest) => Promise<HostHttpResponse>

export interface HttpOptions {
  /** http方法，默认为`GET` */
  method?: string
  headers?: Record<string, string>
  /** 查询参数，值为`undefined`或`null`的项会被忽略 */
  query?: Record<string, string | number | boolean | undefined | null>
  /** 请求体，以下四个只能用一个 */
  json?: unknown
  form?: Record<string, string>
  text?: string
  bytes?: Uint8Array
  /** 响应内容的解析方式，默认为`text`；为`json`但响应内容不是JSON时不会报错，`text()`得到响应原文 */
  responseType?: 'text' | 'json' | 'bytes'
  /** 超时时间(秒)，默认30秒 */
  timeoutSec?: number
}

/** http响应 */
export interface HttpResponse {
  status: number
  /** 状态码是否为2xx */
  ok: boolean
  /** 响应头，key为小写 */
  headers: Record<string, string>
  /** 重定向后的最终url */
  url: string
  /** 响应内容作为文本 */
  text(): string
  /** 响应内容作为JSON，解析失败会抛出异常(状态码不是2xx时先检查`status`，再调用这个) */
  json<T = unknown>(): T
  /** 响应内容作为二进制 */
  bytes(): Uint8Array
}

export type CryptoInput = string | Uint8Array

export interface CryptoApi {
  /** md5摘要，返回小写hex */
  md5(input: CryptoInput): string
  /** sha1摘要，返回小写hex */
  sha1(input: CryptoInput): string
  /** sha256摘要，返回小写hex */
  sha256(input: CryptoInput): string
  /** sha512摘要，返回小写hex */
  sha512(input: CryptoInput): string
  hmacSha1(key: CryptoInput, data: CryptoInput): string
  hmacSha256(key: CryptoInput, data: CryptoInput): string
  hmacSha512(key: CryptoInput, data: CryptoInput): string
  /** AES解密，自动去掉PKCS#7填充 */
  aesDecrypt(data: Uint8Array, key: Uint8Array, mode?: 'ECB' | 'CBC', iv?: Uint8Array): Uint8Array
  /** AES加密，自动添加PKCS#7填充 */
  aesEncrypt(data: Uint8Array, key: Uint8Array, mode?: 'ECB' | 'CBC', iv?: Uint8Array): Uint8Array
  base64Encode(input: CryptoInput): string
  base64Decode(input: string): Uint8Array
  hexEncode(input: Uint8Array): string
  hexDecode(input: string): Uint8Array
  utf8Encode(input: string): Uint8Array
  utf8Decode(input: Uint8Array): string
  randomBytes(length: number): Uint8Array
}

/** HTML节点，用CSS选择器查找节点 */
export class HtmlNode {
  private element: HTMLElement

  constructor(element: HTMLElement) {
    this.element = element
  }

  /** 返回第一个匹配的节点 */
  select(css: string): HtmlNode | null {
    const element = this.element.querySelector(css)
    return element === null ? null : new HtmlNode(element)
  }

  /** 返回所有匹配的节点 */
  selectAll(css: string): HtmlNode[] {
    return this.element.querySelectorAll(css).map((element) => new HtmlNode(element))
  }

  /** 节点内的文本 */
  text(): string {
    return this.element.text
  }

  /** 节点的属性值 */
  attr(name: string): string | undefined {
    return this.element.getAttribute(name) ?? undefined
  }

  /** 节点的内部HTML */
  html(): string {
    return this.element.innerHTML
  }

  /** 节点自身的HTML(包含内部) */
  outerHtml(): string {
    return this.element.outerHTML
  }
}

export interface HtmlApi {
  /** 解析HTML文档 */
  parse(html: string): HtmlNode
  /** 在HTML文档中查找第一个匹配的节点 */
  select(html: string, css: string): HtmlNode | null
  /** 在HTML文档中查找所有匹配的节点 */
  selectAll(html: string, css: string): HtmlNode[]
}

export interface HttpApi {
  /** 发送http请求 */
  request(url: string, options?: HttpOptions): Promise<HttpResponse>
  /** 发送GET请求 */
  get(url: string, options?: Omit<HttpOptions, 'method'>): Promise<HttpResponse>
  /** 发送POST请求 */
  post(url: string, options?: Omit<HttpOptions, 'method'>): Promise<HttpResponse>
}

/** 传给extractor函数的第二个参数 */
export interface ExtractorContext {
  http: HttpApi
  html: HtmlApi
  crypto: CryptoApi
  /** 用户在漫画源管理里填写的设置项 */
  settings: Record<string, unknown>
  /** 每个漫画源独立的持久化存储，可以用来保存token等数据 */
  state: Record<string, JsonValue>
  /** 输出日志 */
  log(...args: unknown[]): void
  sleep(ms: number): Promise<void>
}

export interface ContextOptions {
  settings: Record<string, unknown>
  state: Record<string, JsonValue>
  log: (message: string) => void
}

export const crypto: CryptoApi = {
  md5(input) {
    return SparkMD5.hashBinary(toBinaryString(toBytes(input)))
  },
  sha1(input) {
    return bytesToHex(sha1(toBytes(input)))
  },
  sha256(input) {
    return bytesToHex(sha256(toBytes(input)))
  },
  sha512(input) {
    return bytesToHex(sha512(toBytes(input)))
  },
  hmacSha1(key, data) {
    return bytesToHex(hmac(sha1, toBytes(key), toBytes(data)))
  },
  hmacSha256(key, data) {
    return bytesToHex(hmac(sha256, toBytes(key), toBytes(data)))
  },
  hmacSha512(key, data) {
    return bytesToHex(hmac(sha512, toBytes(key), toBytes(data)))
  },
  aesDecrypt(data, key, mode = 'ECB', iv = new Uint8Array(0)) {
    if (data.length === 0 || data.length % 16 !== 0) {
      throw new Error('AES解密失败，数据的长度不是16字节的整数倍，请检查数据是否已正确进行base64解码')
    }
    const cipher = mode === 'CBC' ? new aesJs.ModeOfOperation.cbc(key, iv) : new aesJs.ModeOfOperation.ecb(key)
    const decrypted = cipher.decrypt(data)
    const paddingLength = decrypted[decrypted.length - 1]
    const isPaddingValid = paddingLength >= 1 && paddingLength <= 16 && paddingLength <= decrypted.length
    if (!isPaddingValid) {
      throw new Error('AES解密失败，填充不合法，请检查密钥、模式或iv是否正确')
    }
    return decrypted.subarray(0, decrypted.length - paddingLength)
  },
  aesEncrypt(data, key, mode = 'ECB', iv = new Uint8Array(0)) {
    const cipher = mode === 'CBC' ? new aesJs.ModeOfOperation.cbc(key, iv) : new aesJs.ModeOfOperation.ecb(key)
    return cipher.encrypt(aesJs.padding.pkcs7.pad(data))
  },
  base64Encode(input) {
    return btoa(toBinaryString(toBytes(input)))
  },
  base64Decode(input) {
    const binary = atob(input)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i)
    }
    return bytes
  },
  hexEncode(input) {
    return bytesToHex(input)
  },
  hexDecode(input) {
    const bytes = new Uint8Array(input.length / 2)
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Number.parseInt(input.slice(i * 2, i * 2 + 2), 16)
    }
    return bytes
  },
  utf8Encode(input) {
    return new TextEncoder().encode(input)
  },
  utf8Decode(input) {
    return new TextDecoder('utf-8', { fatal: true }).decode(input)
  },
  randomBytes(length) {
    return globalThis.crypto.getRandomValues(new Uint8Array(length))
  },
}

export const html: HtmlApi = {
  parse(document) {
    return new HtmlNode(parse(document))
  },
  select(document, css) {
    return html.parse(document).select(css)
  },
  selectAll(document, css) {
    return html.parse(document).selectAll(css)
  },
}

function toBytes(input: CryptoInput): Uint8Array {
  return typeof input === 'string' ? new TextEncoder().encode(input) : input
}

function toBinaryString(bytes: Uint8Array): string {
  let result = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    result += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return result
}

/** 创建传给extractor函数的`ctx` */
export function createContext(transport: HttpTransport, options: ContextOptions): ExtractorContext {
  const request = async (url: string, requestOptions: HttpOptions = {}): Promise<HttpResponse> => {
    if (typeof url !== 'string' || url === '') {
      throw new Error('http请求的url不能为空')
    }

    const query: Record<string, JsonValue> = {}
    for (const [key, value] of Object.entries(requestOptions.query ?? {})) {
      if (value !== undefined && value !== null) {
        query[key] = value
      }
    }

    let body: HostHttpRequest['body']
    if (requestOptions.json !== undefined) {
      body = { json: requestOptions.json as JsonValue }
    } else if (requestOptions.form !== undefined) {
      body = { form: requestOptions.form }
    } else if (requestOptions.text !== undefined) {
      body = { text: requestOptions.text }
    } else if (requestOptions.bytes !== undefined) {
      body = { bytes: crypto.base64Encode(requestOptions.bytes) }
    }

    const responseType = requestOptions.responseType ?? 'text'
    const response = await transport({
      url,
      method: requestOptions.method ?? 'GET',
      headers: requestOptions.headers,
      query,
      body,
      responseType,
      timeoutSec: requestOptions.timeoutSec,
    })

    return makeResponse(response)
  }

  return {
    http: {
      request,
      get: (url, requestOptions) => request(url, { ...requestOptions, method: 'GET' }),
      post: (url, requestOptions) => request(url, { ...requestOptions, method: 'POST' }),
    },
    html,
    crypto,
    settings: options.settings,
    state: options.state,
    log: (...args: unknown[]) => {
      options.log(args.map(formatLogArg).join(' '))
    },
    sleep: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
  }
}

function makeResponse(response: HostHttpResponse): HttpResponse {
  let text: string | undefined
  const getText = () => {
    if (text === undefined) {
      if (typeof response.data === 'string') {
        text = response.responseType === 'bytes' ? crypto.utf8Decode(crypto.base64Decode(response.data)) : response.data
      } else {
        text = JSON.stringify(response.data)
      }
    }
    return text
  }

  return {
    status: response.status,
    ok: response.status >= 200 && response.status < 300,
    headers: response.headers,
    url: response.url,
    text: getText,
    json<T>() {
      if (response.responseType === 'json' && response.isJson) {
        return response.data as T
      }
      // `responseType`为`json`但响应内容不是JSON时(多半是接口出错返回了html或纯文本)，`data`就是响应的原文
      try {
        return JSON.parse(getText()) as T
      } catch {
        const prefix = getText().slice(0, 100)
        throw new Error(
          `响应内容不是合法的JSON(status=${response.status}，url=${response.url})，响应的前100个字符: ${prefix}`,
        )
      }
    },
    bytes() {
      if (response.responseType === 'bytes') {
        return crypto.base64Decode(response.data as string)
      }
      return crypto.utf8Encode(getText())
    },
  }
}

function formatLogArg(arg: unknown): string {
  if (typeof arg === 'string') {
    return arg
  }
  if (arg instanceof Uint8Array) {
    return `Uint8Array(${arg.length}字节)`
  }
  try {
    return JSON.stringify(arg)
  } catch {
    return String(arg)
  }
}
