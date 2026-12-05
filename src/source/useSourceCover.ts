/**
 * 自定义漫画源的漫画封面
 * 已下载的读本地的cover.jpg，否则由后端代为下载(来源站点多有防盗链，不能让webview直接请求)
 */
import { ref, watch } from 'vue'
import type { Ref } from 'vue'
import { commands } from '../bindings.ts'
import type { Comic } from '../bindings.ts'
import { useSourceStore } from './sourceStore.ts'

export function useSourceCover(comic: Ref<Comic | undefined>) {
  const sourceStore = useSourceStore()
  const cover = ref<string>()
  // 快速切换漫画时只保留最后一次的结果
  let latest = 0

  watch(
    () => comic.value,
    async (value) => {
      const current = ++latest
      cover.value = undefined
      const sourceInfo = value?.source ?? undefined
      if (value === undefined || sourceInfo === undefined) {
        return
      }

      let dataUrl: string | null | undefined
      const downloadDir = value.comicDownloadDir
      if (downloadDir !== undefined && downloadDir !== null) {
        const result = await commands.getCoverDataUrl(downloadDir)
        if (result.status === 'error') {
          console.error(result.error)
        } else {
          dataUrl = result.data
        }
      }

      if (dataUrl == null && sourceInfo.cover != null) {
        const source = sourceStore.findSource(sourceInfo.sourceId)
        if (source !== undefined) {
          dataUrl = await sourceStore.coverDataUrl(source, sourceInfo.cover)
        }
      }

      if (current === latest) {
        cover.value = dataUrl ?? undefined
      }
    },
    { immediate: true },
  )

  return cover
}
