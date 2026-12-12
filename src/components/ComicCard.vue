<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { NCard, NIcon } from 'naive-ui'
import { CategoryRespData, CategorySubRespData, commands } from '../bindings.ts'
import { useStore } from '../store.ts'
import IconButton from './IconButton.vue'
import { PhCheckCircle, PhDownloadSimple, PhFolderOpen } from '@phosphor-icons/vue'

const { t } = useI18n()

const store = useStore()

const props = defineProps<{
  comicId: number
  comicTitle: string
  comicAuthor: string
  comicCategory: CategoryRespData
  comicCategorySub: CategorySubRespData
  comicDownloaded: boolean
  comicDownloadDir: string
}>()

async function pickComic() {
  const result = await commands.getComic(props.comicId)
  if (result.status === 'error') {
    console.error(result.error)
    return
  }
  store.pickedComic = result.data
  store.currentTabName = 'chapter'
}

async function downloadComic() {
  const result = await commands.downloadComic(props.comicId)
  if (result.status === 'error') {
    console.error(result.error)
    return
  }
}

async function showComicDownloadDirInFileManager() {
  if (store.config === undefined) {
    return
  }
  const result = await commands.showPathInFileManager(props.comicDownloadDir)
  if (result.status === 'error') {
    console.error(result.error)
  }
}
</script>

<template>
  <n-card content-style="padding: 0.25rem;" hoverable>
    <div class="flex">
      <img
        class="w-24 object-cover mr-4 cursor-pointer transition-transform duration-200 hover:scale-106"
        :src="`https://cdn-msp3.18comic.vip/media/albums/${comicId}_3x4.jpg`"
        alt=""
        referrerpolicy="no-referrer"
        @click="pickComic" />
      <div class="flex flex-col w-full justify-between">
        <div class="flex flex-col">
          <!-- 用真正的button而不是带点击的span: 键盘可以聚焦，读屏和自动化工具也能识别成按钮 -->
          <button
            type="button"
            class="comic-card-title"
            :aria-label="t('comicCard.openComic', { title: comicTitle })"
            @click="pickComic">
            {{ comicTitle }}
          </button>
          <span class="text-red">{{ t('common.author', { author: comicAuthor }) }}</span>
          <span class="text-gray">
            {{ t('comicCard.category', { category: comicCategory.title, categorySub: comicCategorySub.title }) }}
          </span>
        </div>
        <div class="flex">
          <!-- 已下载指示: 绿色实心圆勾，不靠置灰，电子纸上也一眼可辨 -->
          <n-icon
            v-if="comicDownloaded"
            size="22"
            class="text-green flex-shrink-0 self-center mr-1"
            :title="t('comicCard.downloaded')">
            <PhCheckCircle weight="fill" />
          </n-icon>
          <IconButton v-if="comicDownloaded" :title="t('common.openDownloadDir')" @click="showComicDownloadDirInFileManager">
            <PhFolderOpen :size="24" />
          </IconButton>
          <IconButton class="ml-auto" :title="t('comicCard.downloadAll')" @click="downloadComic">
            <PhDownloadSimple :size="24" />
          </IconButton>
        </div>
      </div>
    </div>
  </n-card>
</template>

<style scoped>
/* 卡片标题看起来像文字，实际是可聚焦的按钮 */
.comic-card-title {
  @apply font-bold text-lg line-clamp-2 cursor-pointer transition-colors duration-200 hover:text-blue-5;
  @apply bg-transparent border-0 p-0 text-left text-inherit font-inherit;
}
</style>
