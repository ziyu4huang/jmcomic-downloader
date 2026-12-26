<script setup lang="tsx">
/**
 * 章节面板的导出页: 勾选已下载的章节导出成PDF/CBZ。
 * 排序/过滤/面板切换在父级的ChapterToolbar里，这里只有选择栏、章节列表与吸底的导出栏
 */
import { PartialSelectionOptions, SelectionArea } from '@viselect/vue'
import { computed, defineComponent, PropType, ref, watch, watchEffect } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChapterInfo, commands, DownloadTaskState } from '../../../bindings.ts'
import { NButton, NCheckbox, NEmpty, NIcon, NDropdown, NPopover, useMessage } from 'naive-ui'
import { PhCaretLeft, PhCaretRight, PhPalette } from '@phosphor-icons/vue'
import { useStore } from '../../../store.ts'
import { isNormalChapterTitle, useChapterOrdering } from '../chapterOrdering.ts'
import { useChapterSelection } from '../useChapterSelection.ts'
import SelectionBar from './SelectionBar.vue'

type State = DownloadTaskState | 'Idle'

const { t } = useI18n()

const store = useStore()

const message = useMessage()

const selectionOptions: PartialSelectionOptions = {
  selectables: '.selectable',
  features: { deselectOnBlur: true },
  boundaries: '.chapter-export-pane-selection-container',
}

const chapterInfos = computed<ChapterInfo[]>(() => store.pickedComic?.chapterInfos ?? [])
// 当前列表(排序/过滤后)，导出顺序与它一致；设置本体在ChapterToolbar，这里是同一份单例状态
const { visibleChapters } = useChapterOrdering(chapterInfos)

/** 正在导出的章节 */
const exportingChapterIds = ref<Set<number>>(new Set())

/** 能导出的章节: 已下载、不在下载队列里、也没在导出 */
function isChapterSelectable(chapter: ChapterInfo) {
  return isDownloadedChapter(chapter) && !isDownloadingChapter(chapter) && !exportingChapterIds.value.has(chapter.chapterId)
}

const {
  checkedIds,
  selectionAreaRef,
  clear,
  onStart,
  onMove,
  onStop,
  isChecked,
  setChecked,
  checkAll,
  invertAll,
  dropdownX,
  dropdownY,
  dropdownShowing,
  dropdownOptions,
  showDropdown,
} = useChapterSelection({ isSelectable: isChapterSelectable, target: visibleChapters })

/**
 * 章节很多时一次性渲染所有勾选框会拖慢界面，所以分页渲染(勾选状态不随翻页丢失)
 */
const CHAPTER_PAGE_SIZE = 90
const chapterPage = ref<number>(1)
const chapterPageCount = computed(() => Math.max(1, Math.ceil(visibleChapters.value.length / CHAPTER_PAGE_SIZE)))
const pagedChapters = computed(() => {
  const start = (chapterPage.value - 1) * CHAPTER_PAGE_SIZE
  return visibleChapters.value.slice(start, start + CHAPTER_PAGE_SIZE)
})

watch(
  () => store.pickedComic,
  () => {
    clear()
    exportingChapterIds.value.clear()
    chapterPage.value = 1
  },
)

watchEffect(() => {
  if (chapterPage.value > chapterPageCount.value) {
    chapterPage.value = chapterPageCount.value
  }
})

/** 勾选的章节(按列表显示顺序) */
function checkedChapterIds(): number[] {
  return visibleChapters.value
    .filter((chapter) => isChapterSelectable(chapter) && checkedIds.value.has(chapter.chapterId))
    .map((chapter) => chapter.chapterId)
}

async function exportPdf() {
  if (store.pickedComic === undefined) {
    return
  }
  const chapterIds = checkedChapterIds()
  if (chapterIds.length === 0) {
    return
  }

  store.progressesPaneTabName = 'export'
  chapterIds.forEach((id) => exportingChapterIds.value.add(id))
  clear()

  const result = await commands.exportPdfChapters(store.pickedComic, chapterIds)
  if (result.status === 'error') {
    console.error(result.error)
    message.error(`${result.error.err_title}: ${result.error.message}`)
  }
  exportingChapterIds.value.clear()
}

async function exportCbz() {
  if (store.pickedComic === undefined) {
    return
  }
  const chapterIds = checkedChapterIds()
  if (chapterIds.length === 0) {
    return
  }

  store.progressesPaneTabName = 'export'
  chapterIds.forEach((id) => exportingChapterIds.value.add(id))
  clear()

  const result = await commands.exportCbzChapters(store.pickedComic, chapterIds)
  if (result.status === 'error') {
    console.error(result.error)
    message.error(`${result.error.err_title}: ${result.error.message}`)
  }
  exportingChapterIds.value.clear()
}

function getChapterState(chapter: ChapterInfo): State {
  return store.progresses.get(chapter.chapterId)?.state ?? 'Idle'
}

function isDownloadingChapter(chapter: ChapterInfo) {
  const state = getChapterState(chapter)
  return state === 'Pending' || state === 'Downloading' || state === 'Paused'
}

function isDownloadedChapter(chapter: ChapterInfo) {
  return chapter.isDownloaded === true
}

const ChapterCheckbox = defineComponent({
  name: 'ChapterCheckbox',
  props: {
    chapter: {
      type: Object as PropType<ChapterInfo>,
      required: true,
    },
  },
  setup(props) {
    return () => (
      <NCheckbox
        data-key={props.chapter.chapterId}
        class={[
          'chapter-row',
          {
            selectable: isChapterSelectable(props.chapter),
            selected: isChecked(props.chapter),
            downloading: isDownloadingChapter(props.chapter),
            pdfExported: props.chapter.isPdfExported && !props.chapter.isCbzExported,
            cbzExported: props.chapter.isCbzExported && !props.chapter.isPdfExported,
            exportedBoth: props.chapter.isPdfExported && props.chapter.isCbzExported,
            abnormal: !isNormalChapterTitle(props.chapter.chapterTitle),
          },
        ]}
        checked={isChecked(props.chapter)}
        onUpdate:checked={(checked: boolean) => setChecked(props.chapter, checked)}
        label={props.chapter.chapterTitle}
        disabled={!isChapterSelectable(props.chapter)}
      />
    )
  },
})
</script>

<template>
  <div v-if="store.pickedComic !== undefined" class="flex-1 min-h-0 flex flex-col">
    <SelectionBar :count="checkedIds.size" :total="visibleChapters.length" @select-all="checkAll" @invert="invertAll" @clear="clear">
      <!-- 底色含义: 导出过的章节按格式上色 -->
      <n-popover placement="bottom-end" trigger="hover" raw>
        <template #trigger>
          <n-button quaternary circle size="tiny" :aria-label="t('chapter.export.legend')">
            <template #icon>
              <n-icon size="18">
                <PhPalette />
              </n-icon>
            </template>
          </n-button>
        </template>
        <div class="flex flex-col gap-1 text-xs leading-5 bg-white p-2 rounded-lg">
          <div class="flex items-center gap-2">
            <span class="h-3.5 w-3.5 shrink-0 rounded border border-solid border-orange bg-orange-1" />
            <span>{{ t('chapter.export.legendPdfOnly') }}</span>
          </div>
          <div class="flex items-center gap-2">
            <span class="h-3.5 w-3.5 shrink-0 rounded border border-solid border-fuchsia bg-fuchsia-1" />
            <span>{{ t('chapter.export.legendCbzOnly') }}</span>
          </div>
          <div class="flex items-center gap-2">
            <span class="h-3.5 w-3.5 shrink-0 rounded border border-solid border-indigo bg-indigo-2" />
            <span>{{ t('chapter.export.legendBoth') }}</span>
          </div>
        </div>
      </n-popover>
      <template v-if="chapterPageCount > 1">
        <n-button quaternary circle size="tiny" :disabled="chapterPage <= 1" :aria-label="t('common.prevPage')" @click="chapterPage -= 1">
          <template #icon>
            <n-icon size="16">
              <PhCaretLeft />
            </n-icon>
          </template>
        </n-button>
        <span class="text-sm text-gray whitespace-nowrap select-none">{{ chapterPage }} / {{ chapterPageCount }}</span>
        <n-button
          quaternary
          circle
          size="tiny"
          :disabled="chapterPage >= chapterPageCount"
          :aria-label="t('common.nextPage')"
          @click="chapterPage += 1">
          <template #icon>
            <n-icon size="16">
              <PhCaretRight />
            </n-icon>
          </template>
        </n-button>
      </template>
    </SelectionBar>

    <SelectionArea
      ref="selectionAreaRef"
      :options="selectionOptions"
      @start="onStart"
      @move="onMove"
      @stop="onStop" />

    <div
      class="chapter-export-pane-selection-container flex-1 min-h-0 overflow-auto box-border px-2 py-2 select-none"
      @contextmenu="showDropdown">
      <!-- 类型过滤后没有章节时给个说明，避免看起来像加载失败 -->
      <n-empty v-if="pagedChapters.length === 0" class="mt-8" :description="t('chapter.typeEmpty')" />
      <div v-else class="grid grid-cols-1 min-[768px]:grid-cols-2 min-[1500px]:grid-cols-3 gap-2 w-full">
        <ChapterCheckbox v-for="chapter in pagedChapters" :key="chapter.chapterId" :chapter="chapter" />
      </div>
    </div>

    <!-- 吸底导出栏: 一直显示(没勾选时按钮不可点) -->
    <div class="pane-actionbar">
      <span class="text-sm whitespace-nowrap select-none">{{ t('chapter.selectedCount', { count: checkedIds.size }) }}</span>
      <n-button class="flex-1" type="primary" :disabled="checkedIds.size === 0" @click="exportCbz">
        {{ t('downloaded.exportCbz') }}
      </n-button>
      <n-button class="flex-1" type="primary" :disabled="checkedIds.size === 0" @click="exportPdf">
        {{ t('downloaded.exportPdf') }}
      </n-button>
    </div>

    <n-dropdown
      placement="bottom-start"
      trigger="manual"
      :x="dropdownX"
      :y="dropdownY"
      :options="dropdownOptions"
      :show="dropdownShowing"
      :on-clickoutside="() => (dropdownShowing = false)" />
  </div>
</template>

<style scoped>
:deep(.n-checkbox__label) {
  @apply overflow-hidden whitespace-nowrap text-ellipsis;
}

:deep(.chapter-row.n-checkbox) {
  @apply w-full;
}

.chapter-export-pane-selection-container .pdfExported {
  @apply bg-orange-1;
}

.chapter-export-pane-selection-container .cbzExported {
  @apply bg-fuchsia-1;
}

.chapter-export-pane-selection-container .exportedBoth {
  @apply bg-indigo-2;
}

/* 非正常章节(番外/公告等，抓不到编号或命中关键词)，全显调试时用来区分 */
.chapter-export-pane-selection-container .abnormal {
  @apply opacity-55;
}

/* 框选经过的行: 勾上并高亮 */
.chapter-export-pane-selection-container .selected {
  @apply bg-[rgb(204,232,255)] !important;
}

.chapter-export-pane-selection-container .downloading {
  @apply bg-[rgba(114,46,209,0.16)];
}

:global(.selection-area) {
  @apply bg-[rgba(46,115,252,0.5)];
}
</style>
