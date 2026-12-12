<script setup lang="tsx">
import { PartialSelectionOptions, SelectionArea, SelectionEvent } from '@viselect/vue'
import { computed, defineComponent, nextTick, PropType, ref, watch, watchEffect, useTemplateRef } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChapterInfo, commands, ComicCheckReport, DownloadTaskState } from '../../../bindings.ts'
import type { Comic } from '../../../bindings.ts'
import { useStore } from '../../../store.ts'
import { DropdownOption, NButton, NCheckbox, NDropdown, NEmpty, NIcon, NRadioButton, NRadioGroup, NSelect, useMessage } from 'naive-ui'
import type { SelectOption } from 'naive-ui'
import { PhAsterisk, PhBookOpen, PhBroom, PhCheckCircle, PhDownloadSimple, PhMagnifyingGlass, PhWrench } from '@phosphor-icons/vue'
import { ChapterPaneMode } from '../ChapterPane.vue'
import { useSourceStore } from '../../../source/sourceStore.ts'
import { useReaderStore } from '../../../reader/readerStore.ts'
import { CHAPTER_SORT_MODES, isNormalChapterTitle, useChapterOrdering } from '../chapterOrdering.ts'

type State = DownloadTaskState | 'Idle'

const { t } = useI18n()

const store = useStore()

const sourceStore = useSourceStore()

const readerStore = useReaderStore()

const message = useMessage()

const props = defineProps<{
  reload: () => void
}>()

const chapterPaneMode = defineModel<ChapterPaneMode>('chapterPaneMode', { required: true })

const selectionOptions: PartialSelectionOptions = {
  selectables: '.selectable',
  features: { deselectOnBlur: true },
  boundaries: '.chapter-download-pane-selection-container',
}

const chapterInfos = computed<ChapterInfo[]>(() => store.pickedComic?.chapterInfos ?? [])
// 章节排序/过滤(下载与导出面板共用同一份设置)，下载顺序与列表显示顺序一致
const { sortMode, filterAbnormal, chapterType, visibleChapters, abnormalCount, episodeCount, volumeCount, filterReliable } =
  useChapterOrdering(chapterInfos)
const sortOptions = computed<SelectOption[]>(() =>
  CHAPTER_SORT_MODES.map((mode) => ({ label: t(`chapter.sort.${mode}`), value: mode })),
)
const checkedIds = ref<Set<number>>(new Set())
const selectedIds = ref<Set<number>>(new Set())
/** 是否正在解析自定义漫画源的图片链接 */
const resolving = ref<boolean>(false)
/** 是否正在检查章节下载完整性 */
const checking = ref<boolean>(false)
/** 最近一次检查的结果，`null`表示还没有检查过 */
const checkReport = ref<ComicCheckReport | undefined>(undefined)
/** 清理临时目录进行中 */
const cleaning = ref<boolean>(false)
const selectionAreaRef = useTemplateRef('selectionAreaRef')

/**
 * 章节很多时(有的漫画有近千话)一次性渲染所有勾选框会拖慢界面，
 * 也会让读屏和自动化工具无法读取页面，所以分页渲染
 * 勾选状态不随翻页丢失，`全选`仍然作用于全部章节
 */
const CHAPTER_PAGE_SIZE = 90
const chapterPage = ref<number>(1)
const chapterPageCount = computed(() => Math.max(1, Math.ceil(visibleChapters.value.length / CHAPTER_PAGE_SIZE)))
const pagedChapters = computed(() => {
  const start = (chapterPage.value - 1) * CHAPTER_PAGE_SIZE
  return visibleChapters.value.slice(start, start + CHAPTER_PAGE_SIZE)
})

// 排序/过滤改变后章节顺序变了，回到第一页避免看错位置
watch([sortMode, filterAbnormal, chapterType], () => {
  chapterPage.value = 1
})

/** 检查结果里有问题的章节 */
const problemChapters = computed(() => checkReport.value?.chapters.filter((chapter) => chapter.problems.length > 0) ?? [])

function clearCheckedAndSelected() {
  checkedIds.value.clear()
  selectedIds.value.clear()
  selectionAreaRef.value?.selection?.clearSelection()
}

watch(
  () => store.pickedComic,
  () => {
    clearCheckedAndSelected()
    checkReport.value = undefined
    chapterPage.value = 1
  },
)

// 章节列表变短(刷新后章节减少)时把页码收回到最后一页
watchEffect(() => {
  if (chapterPage.value > chapterPageCount.value) {
    chapterPage.value = chapterPageCount.value
  }
})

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

async function downloadCheckedChapters() {
  if (store.pickedComic === undefined) {
    return
  }

  // 下载顺序与列表显示顺序一致(排序成新到旧就先下最新的)
  const chapterIdsToDownload = visibleChapters.value
    .filter((chapter) => isChapterSelectable(chapter) && checkedIds.value.has(chapter.chapterId))
    .map((chapter) => chapter.chapterId)
  if (chapterIdsToDownload.length === 0) {
    return
  }

  await downloadChapterIds(chapterIdsToDownload)
}

/** 用与本漫画匹配的方式给一组章节创建下载任务(JM直接建任务，漫画源先解析图片链接) */
async function downloadChapterIds(chapterIds: number[]) {
  const comic = store.pickedComic
  if (comic === undefined) {
    return
  }

  // 自定义漫画源的章节要先用extractor解析出图片链接
  if (comic.source != null) {
    if (resolving.value) {
      message.warning(t('chapter.resolveInProgress'))
      return
    }
    resolving.value = true
    try {
      await sourceStore.downloadChapters(comic, chapterIds, (text) => message.error(text))
    } finally {
      resolving.value = false
    }
    return
  }

  await commands.createDownloadTasks(comic, chapterIds)
}

// region 检查章节下载完整性
/** 检查结果是否一切正常(没有问题章节，也没有遗留的临时目录) */
const checkIsAllOk = computed(
  () => checkReport.value !== undefined && problemChapters.value.length === 0 && (checkReport.value.tempDirs?.length ?? 0) === 0,
)

/** 检查已下载章节的完整性: 本地核对文件，缺应有图片数的章节再联网核对图片数量 */
async function checkChapters() {
  const comic = store.pickedComic
  if (comic === undefined) {
    return
  }
  if (checking.value) {
    return
  }

  checking.value = true
  try {
    const result = await commands.checkDownloadedChapters(comic)
    if (result.status === 'error') {
      message.error(`${result.error.err_title}: ${result.error.message}`)
      return
    }
    const report = result.data

    // 元数据里没有记录应有图片数的章节(旧版本下载的)，联网核对图片数量
    const chapterWithoutExpected = report.chapters.filter(
      (chapter) => chapter.dirExists && chapter.expectedImgCount === null && chapter.actualImgCount !== null,
    )
    if (chapterWithoutExpected.length > 0) {
      if (comic.source != null) {
        await fillExpectedCountsFromSource(comic, chapterWithoutExpected)
      } else {
        await fillExpectedCountsFromJm(chapterWithoutExpected)
      }
    }

    checkReport.value = report
    if (problemChapters.value.length === 0 && report.tempDirs.length === 0) {
      message.success(t('chapter.checkAllOk', { count: report.chapters.length }))
    } else {
      message.warning(
        t('chapter.checkProblems', {
          ok: report.chapters.length - problemChapters.value.length,
          bad: problemChapters.value.length,
        }),
      )
    }
  } finally {
    checking.value = false
  }
}

/** 用JM接口核对章节的应有图片数，结果直接写进检查报告 */
async function fillExpectedCountsFromJm(chapters: ComicCheckReport['chapters']) {
  const chapterIds = chapters.map((chapter) => chapter.chapterId)
  const result = await commands.getChapterImgCounts(chapterIds)
  if (result.status === 'error') {
    message.warning(t('chapter.problem.imgCountFailed', { message: result.error.message }))
    return
  }
  for (const chapter of chapters) {
    const expected = result.data[chapter.chapterId]
    if (expected === undefined) {
      continue
    }
    chapter.expectedImgCount = expected
    if (chapter.actualImgCount !== expected) {
      chapter.problems.push(imgCountMismatch(expected, chapter.actualImgCount))
    }
  }
}

/** 图片数量不符的问题描述 */
function imgCountMismatch(expected: number | null, actual: number | null): string {
  return t('chapter.problem.imgCountMismatch', { expected, actual })
}

/** 用extractor核对章节的应有图片数(限并发，守同源上限)，结果直接写进检查报告 */
async function fillExpectedCountsFromSource(comic: Comic, chapters: ComicCheckReport['chapters']) {
  const concurrency = Math.max(1, store.config?.sourceChapterConcurrency ?? 1)
  let next = 0
  const workers = Array.from({ length: Math.min(concurrency, chapters.length) }, async () => {
    while (next < chapters.length) {
      const chapter = chapters[next++]
      const sourceChapterId = comic.chapterInfos.find((info) => info.chapterId === chapter.chapterId)?.sourceChapterId
      if (sourceChapterId === undefined || sourceChapterId === null) {
        chapter.problems.push(t('chapter.problem.missingSourceChapterId'))
        continue
      }
      const pageCount = await sourceStore.pageCountOf(comic, sourceChapterId)
      if (pageCount === undefined) {
        // 获取失败不算章节有问题，只是没有核对上
        continue
      }
      chapter.expectedImgCount = pageCount
      if (chapter.actualImgCount !== pageCount) {
        chapter.problems.push(imgCountMismatch(pageCount, chapter.actualImgCount))
      }
    }
  })
  await Promise.all(workers)
}

/** 重新下载检查出问题的章节 */
async function repairProblemChapters() {
  const comic = store.pickedComic
  if (comic === undefined || problemChapters.value.length === 0) {
    return
  }

  const chapterIds = problemChapters.value.map((chapter) => chapter.chapterId)
  await downloadChapterIds(chapterIds)
  message.success(t('chapter.repairDone', { count: chapterIds.length }))
  // 修复的结果要重新检查才能看到，先清掉旧报告
  checkReport.value = undefined
}

/** 清理中断下载遗留的临时目录 */
async function cleanTempDirs() {
  const comic = store.pickedComic
  if (comic === undefined || checkReport.value === undefined || checkReport.value.tempDirs.length === 0) {
    return
  }

  cleaning.value = true
  try {
    const result = await commands.cleanupChapterTempDirs(comic)
    if (result.status === 'error') {
      message.error(`${result.error.err_title}: ${result.error.message}`)
      return
    }
    checkReport.value.tempDirs = []
    message.success(t('chapter.cleanDone', { count: result.data }))
  } finally {
    cleaning.value = false
  }
}
// endregion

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

function isChapterSelectable(chapter: ChapterInfo) {
  return !isDownloadingChapter(chapter) && !isDownloadedChapter(chapter)
}

/** 在阅读器里直接读这一话(只有已下载的章节行会渲染成阅读按钮) */
async function readChapter(chapter: ChapterInfo) {
  if (store.pickedComic === undefined) {
    return
  }
  const error = await readerStore.openComicAtChapter(store.pickedComic, chapter.chapterId)
  if (error !== undefined) {
    message.error(error)
  }
}

/** 下载中行的进度文案(排队/百分比)，没有任务记录时留空 */
function downloadIndicator(chapter: ChapterInfo): string {
  return store.progresses.get(chapter.chapterId)?.indicator ?? ''
}

/**
 * 章节行按状态分三种形态，状态只用图标+文字表达，不靠置灰(电子纸上灰阶难以分辨):
 * - 未下载: 放大的勾选框，整行可勾选
 * - 已下载: 阅读按钮(整行点击直接读这一话)，行首绿色实心圆勾
 * - 下载中: 不可交互，行首下载图标+实时进度文案
 */
const ChapterRow = defineComponent({
  name: 'ChapterRow',
  props: {
    chapter: {
      type: Object as PropType<ChapterInfo>,
      required: true,
    },
  },
  setup(props) {
    const abnormal = !isNormalChapterTitle(props.chapter.chapterTitle)

    return () => {
      const abnormalIcon = abnormal ? (
        <span title={t('chapter.abnormalMark')} class="flex-shrink-0 flex">
          <NIcon size={16} class="text-orange">
            <PhAsterisk weight="bold" />
          </NIcon>
        </span>
      ) : null

      if (isDownloadedChapter(props.chapter)) {
        return (
          <button
            type="button"
            data-key={props.chapter.chapterId}
            class="chapter-row chapter-read-btn downloaded"
            aria-label={`${t('chapter.readChapter')}: ${props.chapter.chapterTitle}`}
            onClick={() => readChapter(props.chapter)}
          >
            <NIcon size={20} class="text-green flex-shrink-0">
              <PhCheckCircle weight="fill" />
            </NIcon>
            <span class="truncate">{props.chapter.chapterTitle}</span>
            {abnormalIcon}
            <NIcon size={18} class="text-green flex-shrink-0 ml-auto">
              <PhBookOpen weight="regular" />
            </NIcon>
          </button>
        )
      }

      if (isDownloadingChapter(props.chapter)) {
        return (
          <div data-key={props.chapter.chapterId} class="chapter-row downloading">
            <NIcon size={20} class="text-blue flex-shrink-0">
              <PhDownloadSimple weight="bold" />
            </NIcon>
            <span class="truncate">{props.chapter.chapterTitle}</span>
            {abnormalIcon}
            <span class="text-xs text-blue whitespace-nowrap flex-shrink-0 ml-auto">
              {downloadIndicator(props.chapter)}
            </span>
          </div>
        )
      }

      return (
        <NCheckbox
          data-key={props.chapter.chapterId}
          class={[
            'chapter-row chapter-check',
            {
              selectable: true,
              selected: selectedIds.value.has(props.chapter.chapterId),
              abnormal,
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
        />
      )
    }
  },
})
</script>

<template>
  <div v-if="store.pickedComic !== undefined" class="flex-1 flex flex-col overflow-auto">
    <!-- 第一行: 面板切换与常用动作 -->
    <div class="flex items-center flex-wrap select-none pt-2 gap-2 gap-y-1 px-2">
      <n-radio-group v-model:value="chapterPaneMode" size="small">
        <n-radio-button value="download">{{ t('chapter.mode.download') }}</n-radio-button>
        <n-radio-button value="export">{{ t('chapter.mode.export') }}</n-radio-button>
      </n-radio-group>
      <n-button size="small" :loading="checking" @click="checkChapters">
        <template #icon>
          <n-icon size="18">
            <PhMagnifyingGlass />
          </n-icon>
        </template>
        {{ t('chapter.check') }}
      </n-button>
      <span v-if="chapterPageCount > 1" class="text-sm text-gray select-none ml-auto">
        {{ t('chapter.pageOf', { page: chapterPage, total: chapterPageCount }) }}
      </span>
      <n-button class="ml-auto" size="small" @click="props.reload">{{ t('chapter.refresh') }}</n-button>
    </div>
    <!-- 第二行: 排序与过滤(下载顺序跟列表一致)，分行避免窄屏挤在一起 -->
    <div class="flex items-center flex-wrap select-none pt-1 gap-1 px-2">
      <n-select
        v-model:value="sortMode"
        class="w-32!"
        size="small"
        :options="sortOptions"
        :aria-label="t('chapter.sort.label')" />
      <n-checkbox v-model:checked="filterAbnormal" size="small" class="select-none">
        {{ t('chapter.filterNormal') }}
      </n-checkbox>
      <!-- 类型切换: 单行本(第N卷)与连载话(第N話)混排的漫画才显示 -->
      <n-radio-group
        v-if="volumeCount > 0"
        v-model:value="chapterType"
        size="small"
        :aria-label="t('chapter.type.label')">
        <n-radio-button value="all">{{ t('chapter.type.all') }}({{ chapterInfos.length }})</n-radio-button>
        <n-radio-button value="episode">{{ t('chapter.type.episode') }}({{ episodeCount }})</n-radio-button>
        <n-radio-button value="volume">{{ t('chapter.type.volume') }}({{ volumeCount }})</n-radio-button>
      </n-radio-group>
      <span v-if="abnormalCount > 0" class="text-xs text-gray select-none">
        {{
          filterAbnormal && filterReliable
            ? t('chapter.abnormalHidden', { count: abnormalCount })
            : t('chapter.abnormalShown', { count: abnormalCount })
        }}
      </span>
      <span v-if="!filterReliable" class="text-xs text-gray select-none">{{ t('chapter.sortRuleUnclear') }}</span>
    </div>

    <!-- 检查结果 -->
    <div v-if="checkReport !== undefined" class="mx-2 mt-2 border border-solid rounded-md p-2 flex flex-col gap-1"
      :class="checkIsAllOk ? 'border-green/50 bg-green/5' : 'border-orange/60 bg-orange/5'">
      <div class="flex items-center gap-2 select-none">
        <span v-if="checkIsAllOk" class="text-green">{{ t('chapter.checkAllOk', { count: checkReport.chapters.length }) }}</span>
        <span v-else class="text-orange">
          {{ t('chapter.checkProblems', { ok: checkReport.chapters.length - problemChapters.length, bad: problemChapters.length }) }}
        </span>
        <span v-if="!checkReport.comicDirExists" class="text-red">{{ t('chapter.comicDirMissing') }}</span>
        <n-button
          v-if="checkReport.tempDirs.length > 0"
          size="tiny"
          type="warning"
          secondary
          :loading="cleaning"
          @click="cleanTempDirs">
          <template #icon>
            <n-icon size="16">
              <PhBroom />
            </n-icon>
          </template>
          {{ t('chapter.cleanTempDirs', { count: checkReport.tempDirs.length }) }}
        </n-button>
        <n-button
          v-if="problemChapters.length > 0"
          class="ml-auto"
          size="tiny"
          type="primary"
          :loading="resolving"
          @click="repairProblemChapters">
          <template #icon>
            <n-icon size="16">
              <PhWrench />
            </n-icon>
          </template>
          {{ t('chapter.repairChapters', { count: problemChapters.length }) }}
        </n-button>
      </div>
      <div v-if="problemChapters.length > 0" class="flex flex-col gap-row-1 select-none">
        <div v-for="chapter in problemChapters" :key="chapter.chapterId" class="text-sm">
          <span class="text-red">{{ chapter.chapterTitle }}</span>
          <span class="text-gray">　{{ chapter.problems.join('；') }}</span>
        </div>
      </div>
    </div>

    <SelectionArea ref="selectionAreaRef" :options="selectionOptions" @move="updateSelectedIds" @start="unselectAll" />

    <div
      class="chapter-download-pane-selection-container box-border p-2 overflow-auto h-full"
      @contextmenu="showDropdown">
      <!-- 类型过滤后没有章节时给个说明，避免看起来像加载失败 -->
      <n-empty v-if="pagedChapters.length === 0" class="mt-8" :description="t('chapter.typeEmpty')" />
      <div v-else class="grid grid-cols-1 min-[768px]:grid-cols-2 min-[1500px]:grid-cols-3 gap-2 w-full">
        <ChapterRow v-for="chapter in pagedChapters" :key="chapter.chapterId" :chapter="chapter" />
      </div>
    </div>

    <!-- 章节多时的翻页，勾选状态跨页保留 -->
    <div v-if="chapterPageCount > 1" class="flex items-center justify-center gap-2 box-border p-2 pt-0">
      <n-button size="small" :disabled="chapterPage <= 1" @click="chapterPage -= 1">{{ t('common.prevPage') }}</n-button>
      <span class="text-sm text-gray select-none">{{ chapterPage }} / {{ chapterPageCount }}</span>
      <n-button size="small" :disabled="chapterPage >= chapterPageCount" @click="chapterPage += 1">{{ t('common.nextPage') }}</n-button>
    </div>

    <!-- 底部固定下载栏: 选了章节才出现，触屏上是大目标不跟工具栏挤在一起 -->
    <div v-if="checkedIds.size > 0" class="sticky bottom-0 box-border flex items-center gap-3 px-3 py-2 bg-white border-t border-solid border-gray-2 select-none">
      <span class="text-sm whitespace-nowrap">{{ t('chapter.selectedCount', { count: checkedIds.size }) }}</span>
      <n-button class="flex-1" type="primary" :loading="resolving" @click="downloadCheckedChapters">
        {{ t('chapter.downloadChecked') }}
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
.chapter-download-pane-selection-container {
  @apply select-none overflow-auto;
}

:deep(.n-checkbox__label) {
  @apply overflow-hidden whitespace-nowrap text-ellipsis;
}

/* 勾选型章节行: label撑满整行，点文字即可勾选 */
:deep(.chapter-check.n-checkbox) {
  @apply w-full;
}

:global(.selection-area) {
  @apply bg-[rgba(46,115,252,0.5)];
}
</style>

<!-- 章节行由JSX渲染函数创建，拿不到scoped属性，样式用容器class限定范围 -->
<style>
.chapter-download-pane-selection-container .selected {
  background-color: rgb(204, 232, 255) !important;
}

/* 章节行: 触屏(e-ink)上加大到44px保证好点，桌面紧凑 */
.chapter-download-pane-selection-container .chapter-row {
  display: flex;
  align-items: center;
  column-gap: 0.5rem;
  min-height: 2rem;
  width: 100%;
  box-sizing: border-box;
  border-radius: 0.25rem;
  padding: 0 0.5rem;
}

@media (pointer: coarse) {
  .chapter-download-pane-selection-container .chapter-row {
    min-height: 2.75rem;
  }
}

/* 框选选中的高亮 */
.chapter-download-pane-selection-container .chapter-row.selected {
  background-color: rgb(204, 232, 255) !important;
}

/* 已下载行是阅读按钮: 绿色圆勾指示，不用置灰 */
.chapter-download-pane-selection-container .chapter-read-btn {
  background: transparent;
  border: 0;
  padding: 0 0.5rem;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
  background-color: rgba(24, 160, 88, 0.12);
}

.chapter-download-pane-selection-container .chapter-read-btn:active {
  background-color: rgba(24, 160, 88, 0.28);
}

/* 下载中行: 蓝色下载图标+实时进度文案，不可交互 */
.chapter-download-pane-selection-container .chapter-row.downloading {
  background-color: rgba(46, 115, 252, 0.12);
}
</style>
