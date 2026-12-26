<script setup lang="tsx">
/**
 * 章节面板的下载页: 勾选还没下载的章节建下载任务。
 * 排序/过滤/面板切换在父级的ChapterToolbar里，这里只有选择栏、章节列表、检查结果与吸底的下载栏
 */
import { PartialSelectionOptions, SelectionArea } from '@viselect/vue'
import { computed, defineComponent, PropType, ref, watch, watchEffect } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChapterInfo, commands, ComicCheckReport, DownloadTaskState } from '../../../bindings.ts'
import { useStore } from '../../../store.ts'
import { NButton, NCheckbox, NEmpty, NIcon, NDropdown, useMessage } from 'naive-ui'
import {
  PhAsterisk,
  PhBookOpen,
  PhBroom,
  PhCaretLeft,
  PhCaretRight,
  PhCheckCircle,
  PhDownloadSimple,
  PhWrench,
  PhX,
} from '@phosphor-icons/vue'
import { useSourceStore } from '../../../source/sourceStore.ts'
import { useReaderStore } from '../../../reader/readerStore.ts'
import { isChapterDownloadable, isNormalChapterTitle, useChapterOrdering } from '../chapterOrdering.ts'
import { useChapterSelection } from '../useChapterSelection.ts'
import SelectionBar from './SelectionBar.vue'

type State = DownloadTaskState | 'Idle'

const { t } = useI18n()

const store = useStore()

const sourceStore = useSourceStore()

const readerStore = useReaderStore()

const message = useMessage()

/** 「检查章节完整性」进行中(父级工具栏的按钮跟着转圈) */
const checking = defineModel<boolean>('checking', { default: false })

const selectionOptions: PartialSelectionOptions = {
  selectables: '.selectable',
  features: { deselectOnBlur: true },
  boundaries: '.chapter-download-pane-selection-container',
}

const chapterInfos = computed<ChapterInfo[]>(() => store.pickedComic?.chapterInfos ?? [])
// 当前列表(排序/过滤后)，下载顺序与它一致；设置本体在ChapterToolbar，这里是同一份单例状态
const { visibleChapters } = useChapterOrdering(chapterInfos)

/** 还能下载的章节: 已下载的、已经在队列里(未完成)的不用再下 */
function isChapterSelectable(chapter: ChapterInfo) {
  return isChapterDownloadable(chapter, activeChapterIds.value)
}
const activeChapterIds = computed<Set<number>>(
  () =>
    new Set(
      [...store.progresses.entries()].filter(([, progress]) => progress.state !== 'Completed').map(([chapterId]) => chapterId),
    ),
)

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

/** 是否正在解析自定义漫画源的图片链接 */
const resolving = ref<boolean>(false)
/** 最近一次检查的结果，`undefined`表示还没有检查过 */
const checkReport = ref<ComicCheckReport | undefined>(undefined)
/** 清理临时目录进行中 */
const cleaning = ref<boolean>(false)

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

watch(
  () => store.pickedComic,
  () => {
    clear()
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

/** 检查结果里有问题的章节 */
const problemChapters = computed(() => checkReport.value?.chapters.filter((chapter) => chapter.problems.length > 0) ?? [])
/** 检查结果是否一切正常(没有问题章节，也没有遗留的临时目录) */
const checkIsAllOk = computed(
  () => checkReport.value !== undefined && problemChapters.value.length === 0 && (checkReport.value.tempDirs?.length ?? 0) === 0,
)

/** 勾选的章节按列表显示顺序下载(排序成新到旧就先下最新的) */
async function downloadCheckedChapters() {
  if (store.pickedComic === undefined) {
    return
  }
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
      const result = await sourceStore.downloadChapters(comic, chapterIds, (text) => message.error(text))
      if (result.succeeded > 0) {
        message.success(t('chapter.downloadQueued', { count: result.succeeded }))
      }
    } finally {
      resolving.value = false
    }
    return
  }

  try {
    await commands.createDownloadTasks(comic, chapterIds)
    message.success(t('chapter.downloadQueued', { count: chapterIds.length }))
  } catch (error) {
    message.error(`${t('chapter.downloadQueueFailed')}: ${error instanceof Error ? error.message : String(error)}`)
  }
  clear()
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
            onClick={() => readChapter(props.chapter)}>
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
              selected: isChecked(props.chapter),
              abnormal,
            },
          ]}
          checked={isChecked(props.chapter)}
          onUpdate:checked={(checked: boolean) => setChecked(props.chapter, checked)}
          label={props.chapter.chapterTitle}
        />
      )
    }
  },
})

// region 检查章节下载完整性
/** 检查已下载章节的完整性: 本地核对文件，缺应有图片数的章节再联网核对图片数量 */
async function checkChapters() {
  const comic = store.pickedComic
  if (comic === undefined || checking.value) {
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

defineExpose({ checkChapters })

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
async function fillExpectedCountsFromSource(comic: NonNullable<typeof store.pickedComic>, chapters: ComicCheckReport['chapters']) {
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
</script>

<template>
  <div v-if="store.pickedComic !== undefined" class="flex-1 min-h-0 flex flex-col">
    <!-- 检查结果 -->
    <div
      v-if="checkReport !== undefined"
      class="mx-2 mt-2 border border-solid rounded-md p-2 flex flex-col gap-1"
      :class="checkIsAllOk ? 'border-green/50 bg-green/5' : 'border-orange/60 bg-orange/5'">
      <div class="flex items-center gap-2 select-none flex-wrap">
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
        <n-button class="ml-auto" quaternary size="tiny" :aria-label="t('common.cancel')" @click="checkReport = undefined">
          <template #icon>
            <n-icon size="16">
              <PhX />
            </n-icon>
          </template>
        </n-button>
      </div>
      <div v-if="problemChapters.length > 0" class="flex flex-col gap-row-1 select-none">
        <div v-for="chapter in problemChapters" :key="chapter.chapterId" class="text-sm">
          <span class="text-red">{{ chapter.chapterTitle }}</span>
          <span class="text-gray">　{{ chapter.problems.join('；') }}</span>
        </div>
      </div>
    </div>

    <!-- 选择栏: 全选/反选/清除都是看得见的按钮；章节多时右侧是翻页 -->
    <SelectionBar :count="checkedIds.size" :total="visibleChapters.length" @select-all="checkAll" @invert="invertAll" @clear="clear">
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
      class="chapter-download-pane-selection-container flex-1 min-h-0 overflow-auto box-border px-2 py-2 select-none"
      @contextmenu="showDropdown">
      <n-empty v-if="pagedChapters.length === 0" class="mt-8" :description="t('chapter.typeEmpty')" />
      <div v-else class="grid grid-cols-1 min-[768px]:grid-cols-2 min-[1500px]:grid-cols-3 gap-2 w-full">
        <ChapterRow v-for="chapter in pagedChapters" :key="chapter.chapterId" :chapter="chapter" />
      </div>
    </div>

    <!-- 吸底下载栏: 一直显示(没勾选时按钮不可点)，触屏上是大目标不跟工具栏挤在一起 -->
    <div class="pane-actionbar">
      <span class="text-sm whitespace-nowrap select-none">{{ t('chapter.selectedCount', { count: checkedIds.size }) }}</span>
      <n-button class="flex-1" type="primary" :disabled="checkedIds.size === 0" :loading="resolving" @click="downloadCheckedChapters">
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
/* 框选经过的行: 勾上并高亮 */
.chapter-download-pane-selection-container .chapter-row.selected {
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

/* 已下载行是阅读按钮: 绿色圆勾指示，不用置灰 */
.chapter-download-pane-selection-container .chapter-read-btn {
  border: 0;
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
