<script setup lang="ts">
/**
 * 本地库存的漫画卡片: 左边是勾选框(导出用)，封面与标题点开章节详情，
 * 右下是单本的阅读/打开目录/导出/删除
 */
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { Comic, commands } from '../../../bindings.ts'
import { useStore } from '../../../store.ts'
import { PhBookOpen, PhFilePdf, PhFileZip, PhFolderOpen, PhTrash } from '@phosphor-icons/vue'
import { NCheckbox, useMessage } from 'naive-ui'
import IconButton from '../../../components/IconButton.vue'
import { useSourceCover } from '../../../source/useSourceCover.ts'
import { useReaderStore } from '../../../reader/readerStore.ts'

const { t } = useI18n()

const store = useStore()

const readerStore = useReaderStore()

const message = useMessage()

const props = defineProps<{
  comic: Comic
  checked: boolean
  toggle: (comic: Comic) => void
}>()

/** 来自自定义漫画源的漫画，封面由后端代为下载 */
const isSourceComic = computed(() => props.comic.source != null)
const sourceCover = useSourceCover(computed(() => props.comic))
const coverSrc = computed(() =>
  isSourceComic.value ? sourceCover.value : `https://cdn-msp3.18comic.vip/media/albums/${props.comic.id}_3x4.jpg`,
)

/** 在阅读器里阅读这本漫画(所有已下载章节连续阅读) */
async function readComic() {
  // 0个完整章节时直接轻提示，不打后端命令(避免后端ERROR日志被放大成技术细节通知)
  if (!props.comic.chapterInfos.some((chapter) => chapter.isDownloaded === true)) {
    message.warning(t('reader.noReadableChapters'))
    return
  }
  const error = await readerStore.openComic(props.comic)
  if (error !== undefined) {
    message.error(error)
  }
}

function pickComic() {
  store.openChapterDetail(props.comic)
}

/** 这本漫画的章节下载进度: 已下载/总章节数 */
const chapterProgress = computed(() => {
  const total = props.comic.chapterInfos.length
  const downloaded = props.comic.chapterInfos.filter((chapter) => chapter.isDownloaded === true).length
  return { total, downloaded }
})

async function exportCbz() {
  store.progressesPaneTabName = 'export'
  const result = await commands.exportCbz(props.comic)
  if (result.status === 'error') {
    console.error(result.error)
  }
}

async function exportPdf() {
  store.progressesPaneTabName = 'export'
  const result = await commands.exportPdf(props.comic)
  if (result.status === 'error') {
    console.error(result.error)
  }
}

async function showComicDownloadDirInFileManager() {
  const comicDownloadDir = props.comic.comicDownloadDir

  if (comicDownloadDir === undefined || comicDownloadDir === null) {
    console.error('comicDownloadDir的值为undefined或null')
    return
  }

  const result = await commands.showPathInFileManager(comicDownloadDir)
  if (result.status === 'error') {
    console.error(result.error)
  }
}

/** 请求删除这本漫画: 暂存到store并打开删除确认框 */
function requestDelete() {
  store.comicPendingDelete = props.comic
  store.comicDeleteConfirmShowing = true
}
</script>

<template>
  <div
    class="flex gap-2 items-start border border-solid rounded-md p-2 transition-colors"
    :class="checked ? 'bg-blue-1 border-primary/50' : 'border-gray-2 hover:bg-gray-1'">
    <!-- 勾选框独占一列，不压在封面上(高度对齐封面中部) -->
    <n-checkbox
      size="large"
      class="mt-10 flex-shrink-0"
      :checked="checked"
      :aria-label="t('downloaded.checkComic', { title: comic.name })"
      @update:checked="toggle(comic)" />
    <div v-if="coverSrc === undefined" class="w-24 mr-3 flex-shrink-0" />
    <img
      v-else
      class="w-24 aspect-3/4 object-cover mr-3 flex-shrink-0 rounded cursor-pointer transition-transform duration-200 hover:scale-106"
      :src="coverSrc"
      alt=""
      :draggable="false"
      referrerpolicy="no-referrer"
      @click="pickComic" />
    <div class="flex flex-col w-full min-w-0">
      <button
        type="button"
        class="comic-card-title"
        :aria-label="t('comicCard.openComic', { title: comic.name })"
        :title="comic.name"
        @click="pickComic">
        {{ comic.name }}
      </button>
      <span class="text-red text-sm truncate" :title="comic.author.join(', ')">
        {{ t('common.author', { author: comic.author.join(', ') }) }}
      </span>
      <span class="text-sm" :class="chapterProgress.downloaded < chapterProgress.total ? 'text-orange' : 'text-green'">
        {{ t('downloaded.chapterProgress', { done: chapterProgress.downloaded, total: chapterProgress.total }) }}
      </span>
      <div class="flex mt-auto gap-col-2">
        <IconButton :title="t('reader.read')" @click="readComic">
          <PhBookOpen :size="24" />
        </IconButton>
        <IconButton :title="t('common.openDownloadDir')" @click="showComicDownloadDirInFileManager">
          <PhFolderOpen :size="24" />
        </IconButton>
        <IconButton class="ml-auto" :title="t('downloaded.exportedCbz')" @click="exportCbz">
          <PhFileZip :size="24" />
        </IconButton>
        <IconButton :title="t('downloaded.exportedPdf')" @click="exportPdf">
          <PhFilePdf :size="24" />
        </IconButton>
        <IconButton :title="t('downloaded.deleteComic')" class="text-red-5!" @click="requestDelete">
          <PhTrash :size="24" />
        </IconButton>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* 卡片标题看起来像文字，实际是可聚焦的按钮 */
.comic-card-title {
  @apply font-bold text-lg leading-tight line-clamp-2 cursor-pointer transition-colors duration-200 hover:text-blue-5;
  @apply bg-transparent border-0 p-0 text-left text-inherit font-inherit;
}
</style>
