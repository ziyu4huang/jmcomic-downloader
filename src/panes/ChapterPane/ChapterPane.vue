<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { commands } from '../../bindings.ts'
import { useStore } from '../../store.ts'
import { PhFolderOpen } from '@phosphor-icons/vue'
import IconButton from '../../components/IconButton.vue'
import ChapterDownloadPanel from './components/ChapterDownloadPanel.vue'
import ChapterExportPanel from './components/ChapterExportPanel.vue'
import { useSourceCover } from '../../source/useSourceCover.ts'
import { useSourceStore } from '../../source/sourceStore.ts'
import { NEmpty, NTag, useMessage } from 'naive-ui'

export type ChapterPaneMode = 'download' | 'export'

const store = useStore()

const sourceStore = useSourceStore()

const message = useMessage()

const chapterPaneMode = ref<ChapterPaneMode>('download')

/** 选中的漫画是否来自自定义漫画源 */
const isSourceComic = computed(() => (store.pickedComic?.source ?? undefined) !== undefined)
const sourceCover = useSourceCover(computed(() => store.pickedComic))
const coverSrc = computed(() => {
  const comic = store.pickedComic
  if (comic === undefined) {
    return undefined
  }
  // 自定义漫画源的封面由后端代为下载
  return isSourceComic.value ? sourceCover.value : `https://cdn-msp3.18comic.vip/media/albums/${comic.id}_3x4.jpg`
})

watch(
  () => store.pickedComic,
  () => {
    chapterPaneMode.value = 'download'
  },
)

async function reloadPickedComic() {
  if (store.pickedComic === undefined) {
    return
  }

  // 自定义漫画源的章节列表要重新运行extractor获取
  if (isSourceComic.value) {
    const outcome = await sourceStore.reloadPickedComic()
    if (!outcome.ok) {
      message.error(outcome.error)
    }
    return
  }

  const result = await commands.getComic(store.pickedComic.id)
  if (result.status === 'error') {
    console.error(result.error)
    return
  }

  store.pickedComic = result.data
}

async function showComicDownloadDirInFileManager() {
  if (store.pickedComic === undefined) {
    return
  }

  const comicDownloadDir = store.pickedComic.comicDownloadDir
  if (comicDownloadDir === undefined || comicDownloadDir === null) {
    console.error('comicDownloadDir的值为undefined或null')
    return
  }

  const result = await commands.showPathInFileManager(comicDownloadDir)
  if (result.status === 'error') {
    console.error(result.error)
  }
}
</script>

<template>
  <div class="h-full flex flex-col box-border">
    <n-empty
      v-if="store.pickedComic === undefined"
      description="请先选择漫画(搜索、收藏夹、每周必看、本地库存、漫画源)" />
    <template v-else>
      <ChapterDownloadPanel
        v-if="chapterPaneMode === 'download'"
        v-model:chapter-pane-mode="chapterPaneMode"
        :reload="reloadPickedComic" />
      <ChapterExportPanel v-else v-model:chapter-pane-mode="chapterPaneMode" :reload="reloadPickedComic" />

      <div class="flex p-2 pt-0">
        <div v-if="coverSrc === undefined" class="w-24 mr-4 flex-shrink-0" />
        <img v-else class="w-24 mr-4 object-cover flex-shrink-0" :src="coverSrc" alt="" referrerpolicy="no-referrer" />
        <div class="flex flex-col w-full">
          <span class="font-bold text-lg line-clamp-2">{{ store.pickedComic.name }}</span>
          <n-tag v-if="store.pickedComic.source != null" size="small" :bordered="false" class="mr-auto">
            漫画源：{{ store.pickedComic.source.sourceName }}
          </n-tag>
          <span class="text-red">作者：{{ store.pickedComic.author }}</span>
          <span class="text-gray">标签：{{ store.pickedComic.tags }}</span>
          <IconButton
            v-if="store.pickedComic.isDownloaded"
            class="mt-auto mr-auto"
            title="打开下载目录"
            @click="showComicDownloadDirInFileManager">
            <PhFolderOpen :size="24" />
          </IconButton>
        </div>
      </div>
    </template>
  </div>
</template>
