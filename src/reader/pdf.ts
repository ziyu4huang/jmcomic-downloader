/**
 * PDF页面渲染：pdf.js在webview里把每页画到canvas，再转成blob URL给<img>用
 * 会话关闭时销毁文档并回收blob URL
 */
import * as pdfjs from 'pdfjs-dist'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { commands } from '../bindings.ts'
import type { PageDim } from './spread.ts'

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl

/** 渲染时的目标高度上限(像素)，太高会吃内存 */
const RENDER_MAX_HEIGHT = 2200

export interface PdfPageView {
  url: string
  dim: PageDim
}

interface PdfDoc {
  doc: PDFDocumentProxy
  /** 已渲染的页面: 页码 -> blob URL与尺寸 */
  rendered: Map<number, PdfPageView>
  /** 渲染中的页码，避免同一页并发渲染 */
  rendering: Map<number, Promise<PdfPageView>>
  /** 会话关闭后为false: 还在途中的渲染结果不再入缓存 */
  alive: boolean
}

/** 会话token -> 文档(可能是还在解析中的promise)。先登记再去解析，关闭会话时才能等到在途的文档并销毁它 */
const docs = new Map<string, Promise<PdfDoc>>()

/** 每个会话最多缓存多少页的blob(翻页会复用，LRU由Map插入顺序近似) */
const MAX_RENDERED_PER_DOC = 24

/** 缓存满时被挤掉的页面会通知到这里(store里记着的blob URL要跟着删，否则拿着已作废的URL去显示) */
const evictListeners = new Set<(pageIndex: number) => void>()

export function onPdfPageEvicted(listener: (pageIndex: number) => void): () => void {
  evictListeners.add(listener)
  return () => evictListeners.delete(listener)
}

/** 获取会话的PDF文档，还没加载过就取整档并交给pdf.js解析 */
function getDoc(token: string, fileUrl: string): Promise<PdfDoc> {
  let pending = docs.get(token)
  if (pending === undefined) {
    pending = loadDoc(token, fileUrl)
    docs.set(token, pending)
    // 解析失败(文件损坏等)不留占位，关掉重开时可以重新尝试
    void pending.catch(() => {
      if (docs.get(token) === pending) {
        docs.delete(token)
      }
    })
  }
  return pending
}

async function loadDoc(token: string, fileUrl: string): Promise<PdfDoc> {
  const data = await loadPdfBytes(token, fileUrl)
  const doc = await pdfjs.getDocument({ data, isEvalSupported: false }).promise
  return { doc, rendered: new Map(), rendering: new Map(), alive: true }
}

/** 取PDF整档字节：先试协议fetch，被webview拒绝时走IPC命令(base64)兜底 */
async function loadPdfBytes(token: string, fileUrl: string): Promise<Uint8Array> {
  try {
    const response = await fetch(fileUrl)
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`)
    }
    return new Uint8Array(await response.arrayBuffer())
  } catch {
    const result = await commands.readerReadPdf(token)
    if (result.status === 'error') {
      throw new Error(`${result.error.err_title}：${result.error.message}`)
    }
    const binary = atob(result.data)
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index)
    }
    return bytes
  }
}

/** PDF总页数(打开会话后由前端回填，后端不知道) */
export async function loadPdfInfo(token: string, fileUrl: string): Promise<{ pageCount: number }> {
  const entry = await getDoc(token, fileUrl)
  return { pageCount: entry.doc.numPages }
}

/** 渲染某一页(带缓存)，返回blob URL与页面原始尺寸 */
export async function renderPdfPage(token: string, fileUrl: string, pageIndex: number): Promise<PdfPageView> {
  const entry = await getDoc(token, fileUrl)
  const cached = entry.rendered.get(pageIndex)
  if (cached !== undefined) {
    // LRU：命中后挪到最新
    entry.rendered.delete(pageIndex)
    entry.rendered.set(pageIndex, cached)
    return cached
  }
  const inFlight = entry.rendering.get(pageIndex)
  if (inFlight !== undefined) {
    return inFlight
  }
  const promise = renderPage(entry, pageIndex).finally(() => {
    entry.rendering.delete(pageIndex)
  })
  entry.rendering.set(pageIndex, promise)
  return promise
}

async function renderPage(entry: PdfDoc, pageIndex: number): Promise<PdfPageView> {
  // pdf.js的页码从1开始，阅读器的页面下标从0开始
  const page = await entry.doc.getPage(pageIndex + 1)
  const viewport1 = page.getViewport({ scale: 1 })
  const scale = Math.min(RENDER_MAX_HEIGHT / viewport1.height, 2)
  const viewport = page.getViewport({ scale })
  const canvas = document.createElement('canvas')
  canvas.width = Math.floor(viewport.width)
  canvas.height = Math.floor(viewport.height)
  const context = canvas.getContext('2d')
  if (context === null) {
    throw new Error('创建canvas失败')
  }
  // 先铺白底再渲染，避免透明背景在深色界面里发黑
  context.fillStyle = '#ffffff'
  context.fillRect(0, 0, canvas.width, canvas.height)
  await page.render({ canvasContext: context, viewport }).promise
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85))
  canvas.width = 0
  canvas.height = 0
  if (blob === null) {
    throw new Error(`第${pageIndex + 1}页转图片失败`)
  }
  if (!entry.alive) {
    // 渲染期间会话被关了: 这页没人要了，不创建blob
    throw new Error('阅读器会话已关闭')
  }
  const view: PdfPageView = {
    url: URL.createObjectURL(blob),
    dim: { width: viewport1.width, height: viewport1.height },
  }
  entry.rendered.set(pageIndex, view)
  while (entry.rendered.size > MAX_RENDERED_PER_DOC) {
    // Map保持插入顺序，删掉最旧的一页
    const oldest = entry.rendered.keys().next()
    if (oldest.done === true) {
      break
    }
    const stale = entry.rendered.get(oldest.value)
    if (stale !== undefined) {
      URL.revokeObjectURL(stale.url)
      for (const listener of evictListeners) {
        listener(oldest.value)
      }
    }
    entry.rendered.delete(oldest.value)
  }
  return view
}

/** 会话关闭时销毁PDF文档与全部blob URL(文档还在解析中就等它解析完再销毁) */
export function disposePdf(token: string): void {
  const pending = docs.get(token)
  if (pending === undefined) {
    return
  }
  docs.delete(token)
  void pending.then(
    (entry) => {
      entry.alive = false
      for (const view of entry.rendered.values()) {
        URL.revokeObjectURL(view.url)
      }
      entry.rendered.clear()
      void entry.doc.destroy()
    },
    () => {
      // 文档本来就解析失败，没有东西要回收
    },
  )
}
