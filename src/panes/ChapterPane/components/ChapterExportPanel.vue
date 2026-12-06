<script setup lang="tsx">
import { PartialSelectionOptions, SelectionArea, SelectionEvent } from '@viselect/vue'
import { computed, defineComponent, nextTick, PropType, ref, watch, watchEffect, useTemplateRef } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChapterInfo, commands, DownloadTaskState } from '../../../bindings.ts'
import { useStore } from '../../../store.ts'
import { DropdownOption, NButton, NCheckbox, NDropdown, NEmpty, NIcon, NPopover, NRadioButton, NRadioGroup, NSelect } from 'naive-ui'
import type { SelectOption } from 'naive-ui'
import { ChapterPaneMode } from '../ChapterPane.vue'
import { PhPalette } from '@phosphor-icons/vue'
import { CHAPTER_SORT_MODES, isNormalChapterTitle, useChapterOrdering } from '../chapterOrdering.ts'

type State = DownloadTaskState | 'Idle'

const { t } = useI18n()

const store = useStore()

const props = defineProps<{
  reload: () => void
}>()

const chapterPaneMode = defineModel<ChapterPaneMode>('chapterPaneMode', { required: true })

const selectionOptions: PartialSelectionOptions = {
  selectables: '.selectable',
  features: { deselectOnBlur: true },
  boundaries: '.chapter-export-pane-selection-container',
}

const chapterInfos = computed<ChapterInfo[]>(() => store.pickedComic?.chapterInfos ?? [])
// 章节排序/过滤(与下载面板共用同一份设置)，导出顺序与列表显示顺序一致
const { sortMode, filterAbnormal, chapterType, visibleChapters, abnormalCount, episodeCount, volumeCount, filterReliable } =
  useChapterOrdering(chapterInfos)
const sortOptions = computed<SelectOption[]>(() =>
  CHAPTER_SORT_MODES.map((mode) => ({ label: t(`chapter.sort.${mode}`), value: mode })),
)
const checkedIds = ref<Set<number>>(new Set())
const selectedIds = ref<Set<number>>(new Set())
const exportingChapterIds = ref<Set<number>>(new Set())
const selectionAreaRef = useTemplateRef('selectionAreaRef')

function clearCheckedAndSelected() {
  checkedIds.value.clear()
  selectedIds.value.clear()
  selectionAreaRef.value?.selection?.clearSelection()
}

watch(
  () => store.pickedComic,
  () => {
    clearCheckedAndSelected()
    exportingChapterIds.value.clear()
  },
)

watchEffect(() => {
  if (store.pickedComic === undefined) {
    return
  }

  const selectableChapterIds = new Set(
    chapterInfos.value.filter((chapter) => isChapterSelectable(chapter)).map((chapter) => chapter.chapterId),
  )

  for (const id of checkedIds.value) {
    if (!selectableChapterIds.has(id)) {
      checkedIds.value.delete(id)
    }
  }

  for (const id of selectedIds.value) {
    if (!selectableChapterIds.has(id)) {
      selectedIds.value.delete(id)
    }
  }
})

function extractIds(elements: Element[]): number[] {
  return elements
    .map((element) => element.getAttribute('data-key'))
    .filter(Boolean)
    .map(Number)
    .filter((id) => chapterInfos.value.find((chapter) => chapter.chapterId === id) !== undefined)
}

function unselectAll({ event, selection }: SelectionEvent) {
  if (!event?.ctrlKey && !event?.metaKey) {
    selection.clearSelection()
    selectedIds.value.clear()
  }
}

function updateSelectedIds({
  store: {
    changed: { added, removed },
  },
}: SelectionEvent) {
  extractIds(added).forEach((id) => selectedIds.value.add(id))
  extractIds(removed).forEach((id) => selectedIds.value.delete(id))
}

const dropdownX = ref<number>(0)
const dropdownY = ref<number>(0)
const dropdownShowing = ref<boolean>(false)
const dropdownOptions = computed<DropdownOption[]>(() => [
  {
    label: t('checkboxMenu.check'),
    key: 'check',
    props: {
      onClick: () => {
        selectedIds.value.forEach((id) => checkedIds.value.add(id))
        dropdownShowing.value = false
      },
    },
  },
  {
    label: t('checkboxMenu.uncheck'),
    key: 'uncheck',
    props: {
      onClick: () => {
        selectedIds.value.forEach((id) => checkedIds.value.delete(id))
        dropdownShowing.value = false
      },
    },
  },
  {
    label: t('checkboxMenu.selectAll'),
    key: 'check-all',
    props: {
      onClick: () => {
        // 全选只作用于当前显示的章节(排序/过滤后的列表)
        visibleChapters.value
          .filter((chapter) => isChapterSelectable(chapter))
          .forEach((chapter) => checkedIds.value.add(chapter.chapterId))
        dropdownShowing.value = false
      },
    },
  },
  {
    label: t('checkboxMenu.uncheckAll'),
    key: 'uncheck-all',
    props: {
      onClick: () => {
        checkedIds.value.clear()
        dropdownShowing.value = false
      },
    },
  },
])

async function showDropdown(e: MouseEvent) {
  dropdownShowing.value = false
  await nextTick()
  dropdownShowing.value = true
  dropdownX.value = e.clientX
  dropdownY.value = e.clientY
}

async function exportPdf() {
  if (store.pickedComic === undefined) {
    return
  }

  // 导出顺序与列表显示顺序一致
  const chapterIds = visibleChapters.value
    .filter((chapter) => isChapterSelectable(chapter) && checkedIds.value.has(chapter.chapterId))
    .map((chapter) => chapter.chapterId)
  if (chapterIds.length === 0) {
    return
  }

  store.progressesPaneTabName = 'export'
  chapterIds.forEach((id) => exportingChapterIds.value.add(id))

  const result = await commands.exportPdfChapters(store.pickedComic, chapterIds)
  if (result.status === 'error') {
    console.error(result.error)
    chapterIds.forEach((id) => exportingChapterIds.value.delete(id))
    return
  }

  clearCheckedAndSelected()
  exportingChapterIds.value.clear()
}

async function exportCbz() {
  if (store.pickedComic === undefined) {
    return
  }

  // 导出顺序与列表显示顺序一致
  const chapterIds = visibleChapters.value
    .filter((chapter) => isChapterSelectable(chapter) && checkedIds.value.has(chapter.chapterId))
    .map((chapter) => chapter.chapterId)
  if (chapterIds.length === 0) {
    return
  }

  store.progressesPaneTabName = 'export'
  chapterIds.forEach((id) => exportingChapterIds.value.add(id))

  const result = await commands.exportCbzChapters(store.pickedComic, chapterIds)
  if (result.status === 'error') {
    console.error(result.error)
    chapterIds.forEach((id) => exportingChapterIds.value.delete(id))
    return
  }

  clearCheckedAndSelected()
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

function isExportingChapter(chapter: ChapterInfo) {
  return exportingChapterIds.value.has(chapter.chapterId)
}

function isChapterSelectable(chapter: ChapterInfo) {
  return !isDownloadingChapter(chapter) && isDownloadedChapter(chapter) && !isExportingChapter(chapter)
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
          'hover:bg-gray-200!',
          {
            selectable: isChapterSelectable(props.chapter),
            selected: selectedIds.value.has(props.chapter.chapterId),
            downloading: isDownloadingChapter(props.chapter),
            pdfExported: props.chapter.isPdfExported && !props.chapter.isCbzExported,
            cbzExported: props.chapter.isCbzExported && !props.chapter.isPdfExported,
            exportedBoth: props.chapter.isPdfExported && props.chapter.isCbzExported,
            abnormal: !isNormalChapterTitle(props.chapter.chapterTitle),
          },
        ]}
        checked={checkedIds.value.has(props.chapter.chapterId)}
        onUpdate:checked={(checked: boolean) => {
          if (checked) {
            checkedIds.value.add(props.chapter.chapterId)
          } else {
            checkedIds.value.delete(props.chapter.chapterId)
          }
        }}
        label={props.chapter.chapterTitle}
        disabled={!isChapterSelectable(props.chapter)}
      />
    )
  },
})
</script>

<template>
  <div v-if="store.pickedComic !== undefined" class="flex-1 flex flex-col overflow-auto">
    <div class="flex items-center flex-wrap select-none pt-2 gap-1 px-2">
      <n-radio-group v-model:value="chapterPaneMode" size="small">
        <n-radio-button value="download">{{ t('chapter.mode.download') }}</n-radio-button>
        <n-radio-button value="export">{{ t('chapter.mode.export') }}</n-radio-button>
      </n-radio-group>
      <!-- 排序与过滤(与下载面板共用设置) -->
      <n-select
        v-model:value="sortMode"
        class="w-32!"
        size="small"
        :options="sortOptions"
        :aria-label="t('chapter.sort.label')" />
      <n-checkbox v-model:checked="filterAbnormal" size="small" class="select-none">
        {{ t('chapter.filterNormal') }}
      </n-checkbox>
      <span v-if="abnormalCount > 0" class="text-xs text-gray select-none">
        {{
          filterAbnormal && filterReliable
            ? t('chapter.abnormalHidden', { count: abnormalCount })
            : t('chapter.abnormalShown', { count: abnormalCount })
        }}
      </span>
      <span v-if="!filterReliable" class="text-xs text-gray select-none">{{ t('chapter.sortRuleUnclear') }}</span>
      <!-- 类型切换(与下载面板共用设置): 单行本(第N卷)与连载话(第N話)混排的漫画才显示 -->
      <n-radio-group
        v-if="volumeCount > 0"
        v-model:value="chapterType"
        size="small"
        :aria-label="t('chapter.type.label')">
        <n-radio-button value="all">{{ t('chapter.type.all') }}({{ chapterInfos.length }})</n-radio-button>
        <n-radio-button value="episode">{{ t('chapter.type.episode') }}({{ episodeCount }})</n-radio-button>
        <n-radio-button value="volume">{{ t('chapter.type.volume') }}({{ volumeCount }})</n-radio-button>
      </n-radio-group>
      <n-popover placement="bottom" trigger="hover" raw>
        <template #trigger>
          <n-icon class="ml-1 cursor-help" size="22"><PhPalette /></n-icon>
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
      <n-button class="ml-auto" size="small" @click="props.reload">{{ t('chapter.refresh') }}</n-button>
      <n-button size="small" type="primary" @click="exportCbz">{{ t('downloaded.exportCbz') }}</n-button>
      <n-button size="small" type="primary" @click="exportPdf">{{ t('downloaded.exportPdf') }}</n-button>
    </div>

    <SelectionArea ref="selectionAreaRef" :options="selectionOptions" @move="updateSelectedIds" @start="unselectAll" />

    <div
      class="chapter-export-pane-selection-container box-border p-2 overflow-auto h-full"
      @contextmenu="showDropdown">
      <!-- 类型过滤后没有章节时给个说明，避免看起来像加载失败 -->
      <n-empty v-if="visibleChapters.length === 0" class="mt-8" :description="t('chapter.typeEmpty')" />
      <div v-else class="grid grid-cols-3 gap-1.5 w-full">
        <ChapterCheckbox v-for="chapter in visibleChapters" :key="chapter.chapterId" :chapter="chapter" />
      </div>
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
.chapter-export-pane-selection-container {
  @apply select-none overflow-auto;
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

.chapter-export-pane-selection-container .selected {
  @apply bg-[rgb(204,232,255)] !important;
}

.chapter-export-pane-selection-container .downloading {
  @apply bg-[rgba(114,46,209,0.16)];
}

:deep(.n-checkbox__label) {
  @apply overflow-hidden whitespace-nowrap text-ellipsis;
}

:global(.selection-area) {
  @apply bg-[rgba(46,115,252,0.5)];
}
</style>
