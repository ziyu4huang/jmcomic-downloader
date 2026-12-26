<script setup lang="ts">
/**
 * 章节详情分页: 顶部是漫画信息与常用动作(阅读/修正元数据/打开目录)，
 * 下面依次是两个面板共用的工具栏、当前面板(下载/导出)
 */
import { computed, ref, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { NButton, NEmpty, NIcon, NTag, useMessage } from 'naive-ui'
import { commands } from '../../bindings.ts'
import { PhArrowLeft, PhBookOpen, PhFolderOpen, PhMagnifyingGlass, PhPencilSimpleLine } from '@phosphor-icons/vue'
import IconButton from '../../components/IconButton.vue'
import ChapterToolbar from './components/ChapterToolbar.vue'
import ChapterDownloadPanel from './components/ChapterDownloadPanel.vue'
import ChapterExportPanel from './components/ChapterExportPanel.vue'
import ComicMetaFixDialog from '../../dialogs/ComicMetaFixDialog.vue'
import { useReaderStore } from '../../reader/readerStore.ts'
import { useSourceCover } from '../../source/useSourceCover.ts'
import { useSourceStore } from '../../source/sourceStore.ts'
import { useStore } from '../../store.ts'
import type { ChapterPaneMode } from './chapterOrdering.ts'

const { t } = useI18n()

const store = useStore()

const sourceStore = useSourceStore()

const readerStore = useReaderStore()

const message = useMessage()

const chapterPaneMode = ref<ChapterPaneMode>('download')

/** 修正元数据对话框 */
const metaFixShowing = ref<boolean>(false)

/** 下载面板的「检查章节完整性」进行中 */
const downloadChecking = ref<boolean>(false)
/** 下载面板(工具栏上的「检查」按钮要调它的方法) */
const downloadPanel = useTemplateRef<InstanceType<typeof ChapterDownloadPanel>>('downloadPanel')

async function checkChapters() {
  await downloadPanel.value?.checkChapters()
}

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

/** 有已下载的章节才能阅读 */
const canRead = computed(() => store.pickedComic?.chapterInfos.some((chapter) => chapter.isDownloaded === true) ?? false)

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
  if (!canRead.value) {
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
    <n-empty v-if="store.pickedComic === undefined" class="pane-empty" :description="t('chapter.empty')" />
    <template v-else>
      <!-- 头部: 返回 + 漫画信息 + 常用动作 -->
      <div class="pane-toolbar gap-3">
        <IconButton class="self-start flex-shrink-0" :title="t('common.back')" @click="store.backFromChapter()">
          <PhArrowLeft :size="24" />
        </IconButton>
        <div v-if="coverSrc === undefined" class="w-16 h-24 rounded bg-gray-2 flex-shrink-0" />
        <img
          v-else
          class="w-16 h-24 object-cover rounded flex-shrink-0"
          :src="coverSrc"
          alt=""
          referrerpolicy="no-referrer" />
        <div class="flex flex-col min-w-0 flex-1 gap-y-0.5">
          <span class="font-bold text-lg leading-tight line-clamp-2" :title="store.pickedComic.name">
            {{ store.pickedComic.name }}
          </span>
          <n-tag v-if="store.pickedComic.source != null" size="small" :bordered="false" class="mr-auto">
            {{ t('chapter.sourceTag', { name: store.pickedComic.source.sourceName }) }}
          </n-tag>
          <span class="text-red text-sm truncate" :title="store.pickedComic.author.join(', ')">
            {{ t('common.author', { author: store.pickedComic.author.join(', ') }) }}
          </span>
          <span
            v-if="store.pickedComic.tags.length > 0"
            class="text-gray text-sm line-clamp-2"
            :title="store.pickedComic.tags.join('、')">
            {{ t('common.tags', { tags: store.pickedComic.tags.join('、') }) }}
          </span>
        </div>
        <div class="flex items-center gap-1 flex-shrink-0 self-start">
          <n-button size="small" type="primary" secondary :disabled="!canRead" @click="readComic">
            <template #icon>
              <n-icon size="18">
                <PhBookOpen />
              </n-icon>
            </template>
            {{ t('reader.read') }}
          </n-button>
          <IconButton
            v-if="store.pickedComic.isDownloaded"
            :title="t('chapter.metaFix.buttonTitle')"
            @click="metaFixShowing = true">
            <PhPencilSimpleLine :size="24" />
          </IconButton>
          <IconButton
            v-if="store.pickedComic.isDownloaded"
            :title="t('common.openDownloadDir')"
            @click="showComicDownloadDirInFileManager">
            <PhFolderOpen :size="24" />
          </IconButton>
        </div>
      </div>

      <!-- 两个面板共用的工具栏；「检查」只在下载面板有意义 -->
      <ChapterToolbar v-model:mode="chapterPaneMode" :reload="reloadPickedComic">
        <template #actions>
          <n-button v-if="chapterPaneMode === 'download'" size="small" :loading="downloadChecking" @click="checkChapters">
            <template #icon>
              <n-icon size="16">
                <PhMagnifyingGlass />
              </n-icon>
            </template>
            {{ t('chapter.check') }}
          </n-button>
        </template>
      </ChapterToolbar>

      <ChapterDownloadPanel
        v-if="chapterPaneMode === 'download'"
        ref="downloadPanel"
        v-model:checking="downloadChecking" />
      <ChapterExportPanel v-else />

      <ComicMetaFixDialog
        v-if="store.pickedComic.isDownloaded"
        v-model:showing="metaFixShowing"
        :comic="store.pickedComic" />
    </template>
  </div>
</template>
