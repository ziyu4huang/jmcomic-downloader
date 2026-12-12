<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { commands } from '../../bindings.ts'
import { useStore } from '../../store.ts'
import { PhBookOpen, PhFolderOpen, PhPencilSimpleLine } from '@phosphor-icons/vue'
import IconButton from '../../components/IconButton.vue'
import ChapterDownloadPanel from './components/ChapterDownloadPanel.vue'
import ChapterExportPanel from './components/ChapterExportPanel.vue'
import ComicMetaFixDialog from '../../dialogs/ComicMetaFixDialog.vue'
import { useReaderStore } from '../../reader/readerStore.ts'
import { useSourceCover } from '../../source/useSourceCover.ts'
import { useSourceStore } from '../../source/sourceStore.ts'
import { NEmpty, NTag, useMessage } from 'naive-ui'

export type ChapterPaneMode = 'download' | 'export'

const { t } = useI18n()

const store = useStore()

const sourceStore = useSourceStore()

const readerStore = useReaderStore()

const message = useMessage()

const chapterPaneMode = ref<ChapterPaneMode>('download')

/** 修正元数据对话框 */
const metaFixShowing = ref<boolean>(false)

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

/** 在阅读器里阅读这本漫画(所有已下载章节连续阅读) */
async function readComic() {
  if (store.pickedComic === undefined) {
    return
  }
  // 0个完整章节时直接轻提示，不打后端命令(避免后端ERROR日志被放大成技术细节通知)
  if (!store.pickedComic.chapterInfos.some((chapter) => chapter.isDownloaded === true)) {
    message.warning(t('reader.noReadableChapters'))
    return
  }
  const error = await readerStore.openComic(store.pickedComic)
  if (error !== undefined) {
    message.error(error)
  }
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
    <n-empty v-if="store.pickedComic === undefined" :description="t('chapter.empty')" />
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
            {{ t('chapter.sourceTag', { name: store.pickedComic.source.sourceName }) }}
          </n-tag>
          <span class="text-red">{{ t('common.author', { author: store.pickedComic.author.join(', ') }) }}</span>
          <span class="text-gray">{{ t('common.tags', { tags: store.pickedComic.tags.join('、') }) }}</span>
          <div v-if="store.pickedComic.isDownloaded" class="mt-auto mr-auto flex gap-1">
            <IconButton :title="t('reader.read')" @click="readComic">
              <PhBookOpen :size="24" />
            </IconButton>
            <IconButton :title="t('chapter.metaFix.buttonTitle')" @click="metaFixShowing = true">
              <PhPencilSimpleLine :size="24" />
            </IconButton>
            <IconButton :title="t('common.openDownloadDir')" @click="showComicDownloadDirInFileManager">
              <PhFolderOpen :size="24" />
            </IconButton>
          </div>
        </div>
      </div>
    </template>

    <ComicMetaFixDialog
      v-if="store.pickedComic !== undefined && store.pickedComic.isDownloaded"
      v-model:showing="metaFixShowing"
      :comic="store.pickedComic" />
  </div>
</template>
