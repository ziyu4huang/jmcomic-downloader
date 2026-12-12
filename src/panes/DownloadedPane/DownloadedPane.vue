<script setup lang="tsx">
import { Comic, commands } from '../../bindings.ts'
import { computed, nextTick, ref, watch, watchEffect, useTemplateRef } from 'vue'
import { useI18n } from 'vue-i18n'
import { hintKey, isCoarsePointer } from '../../pointer.ts'
import DownloadedComicCard from './components/DownloadedComicCard.vue'
import { open } from '@tauri-apps/plugin-dialog'
import { PhFolderOpen } from '@phosphor-icons/vue'
import { useStore } from '../../store.ts'
import {
  DropdownOption,
  NButton,
  NDropdown,
  NIcon,
  NInput,
  NInputGroup,
  NInputGroupLabel,
  NPagination,
  NSelect,
} from 'naive-ui'
import type { SelectMixedOption } from 'naive-ui/es/select/src/interface'
import { PartialSelectionOptions, SelectionArea, SelectionEvent } from '@viselect/vue'
import { PhChecks, PhCheck, PhX } from '@phosphor-icons/vue'
import UpdateDownloadedComicsButton from './components/UpdateDownloadedComicsButton.vue'
import {
  downloadedOrderingState,
  visibleDownloadedComics,
  DOWNLOADED_SORT_MODES,
} from './downloadedOrdering.ts'

const { t } = useI18n()

const store = useStore()

// 搜索与排序是共享单例(与自动化工具setDownloadedOrdering同一份状态)
const { search: searchKeyword, sortMode } = downloadedOrderingState()
const sortOptions = computed<SelectMixedOption[]>(() =>
  DOWNLOADED_SORT_MODES.map((mode) => ({ label: t(`downloaded.sortMode.${mode}`), value: mode })),
)

// 搜索/排序后的可见清单，分页都基于它
const visibleComics = computed<Comic[]>(() =>
  visibleDownloadedComics(store.downloadedComics, searchKeyword.value, sortMode.value),
)

const selectionOptions: PartialSelectionOptions = {
  selectables: '.selectable',
  features: { deselectOnBlur: true },
  boundaries: '.downloaded-pane-selection-container',
}
const selectedIds = ref<Set<number>>(new Set())
const checkedIds = ref<Set<number>>(new Set())
const { dropdownX, dropdownY, dropdownShowing, dropdownOptions, showDropdown } = useDropdown()
const selectionAreaRef = useTemplateRef('selectionAreaRef')

const PAGE_SIZE = 20
// 当前页码
const currentPage = ref<number>(1)
// 总页数(按搜索/排序后的可见清单算)
const pageCount = computed<number>(() => {
  if (visibleComics.value.length === 0) {
    return 1
  }
  return Math.ceil(visibleComics.value.length / PAGE_SIZE)
})
// 当前页的漫画
const currentPageComics = computed<Comic[]>(() => {
  const start = (currentPage.value - 1) * PAGE_SIZE
  const end = start + PAGE_SIZE
  return visibleComics.value.slice(start, end)
})
// 确保当前页码不超过总页数
watchEffect(() => {
  if (currentPage.value > pageCount.value) {
    currentPage.value = pageCount.value
  }
})
// 搜索词或排序变化后回到第一页，避免停在空页
watch([searchKeyword, sortMode], () => {
  currentPage.value = 1
})

// 本地库存的统计: 漫画总数、章节总数与已下载的章节数
const totalChapters = computed<number>(() =>
  store.downloadedComics.reduce((sum, comic) => sum + comic.chapterInfos.length, 0),
)
const downloadedChapterCount = computed<number>(() =>
  store.downloadedComics.reduce(
    (sum, comic) => sum + comic.chapterInfos.filter((chapter) => chapter.isDownloaded === true).length,
    0,
  ),
)

watch(currentPage, () => {
  selectedIds.value.clear()
  checkedIds.value.clear()
  selectionAreaRef.value?.selection?.clearSelection()
  selectionAreaRef.value?.$el.scrollTo({ top: 0, behavior: 'instant' })
})

// 监听标签页变化，更新下载的漫画列表
watch(
  () => store.currentTabName,
  async () => {
    if (store.currentTabName !== 'downloaded') {
      return
    }

    store.downloadedComics = await commands.getDownloadedComics()
  },
  { immediate: true },
)

async function selectExportDir() {
  if (store.config === undefined) {
    return
  }

  const selectedDirPath = await open({ directory: true })
  if (selectedDirPath === null) {
    return
  }

  store.config.exportDir = selectedDirPath
}

async function showExportDirInFileManager() {
  if (store.config === undefined) {
    return
  }
  const result = await commands.showPathInFileManager(store.config.exportDir)
  if (result.status === 'error') {
    console.error(result.error)
  }
}

function extractIds(elements: Element[]): number[] {
  return elements
    .map((element) => element.getAttribute('data-key'))
    .filter(Boolean)
    .map(Number)
}

function updateSelectedIds({
  store: {
    changed: { added, removed },
  },
}: SelectionEvent) {
  extractIds(added).forEach((id) => selectedIds.value.add(id))
  extractIds(removed).forEach((id) => selectedIds.value.delete(id))
}

function unselectAll({ event, selection }: SelectionEvent) {
  if (!event?.ctrlKey && !event?.metaKey) {
    selection.clearSelection()
    selectedIds.value.clear()
  }
}

function checkboxChecked(comic: Comic): boolean {
  return checkedIds.value.has(comic.id)
}

function handleCheckboxClick(comic: Comic) {
  if (checkedIds.value.has(comic.id)) {
    checkedIds.value.delete(comic.id)
  } else {
    checkedIds.value.add(comic.id)
  }
}

function handleContextMenu(comic: Comic) {
  if (selectedIds.value.has(comic.id)) {
    return
  }

  selectedIds.value.clear()
  selectedIds.value.add(comic.id)
}

async function exportCbz() {
  if (checkedIds.value.size === 0) {
    return
  }

  store.progressesPaneTabName = 'export'
  const comics = currentPageComics.value.filter((comic) => checkedIds.value.has(comic.id))
  for (const comic of comics) {
    const result = await commands.exportCbz(comic)
    if (result.status === 'error') {
      console.error(result.error)
      return
    }
  }
}

async function exportPdf() {
  if (checkedIds.value.size === 0) {
    return
  }

  store.progressesPaneTabName = 'export'
  const comics = currentPageComics.value.filter((comic) => checkedIds.value.has(comic.id))
  for (const comic of comics) {
    const result = await commands.exportPdf(comic)
    if (result.status === 'error') {
      console.error(result.error)
      return
    }
  }
}

function useDropdown() {
  const dropdownX = ref<number>(0)
  const dropdownY = ref<number>(0)
  const dropdownShowing = ref<boolean>(false)
  const dropdownOptions = computed<DropdownOption[]>(() => [
    {
      label: t('checkboxMenu.check'),
      key: 'check',
      icon: () => (
        <NIcon size="20">
          <PhCheck />
        </NIcon>
      ),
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
      icon: () => (
        <NIcon size="20">
          <PhX />
        </NIcon>
      ),
      props: {
        onClick: () => {
          selectedIds.value.forEach((id) => checkedIds.value.delete(id))
          dropdownShowing.value = false
        },
      },
    },
    {
      label: t('checkboxMenu.selectAll'),
      key: 'select-all',
      icon: () => (
        <NIcon size="20">
          <PhChecks />
        </NIcon>
      ),
      props: {
        onClick: () => {
          currentPageComics.value.forEach((comic) => selectedIds.value.add(comic.id))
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

  return {
    dropdownX,
    dropdownY,
    dropdownShowing,
    dropdownOptions,
    showDropdown,
  }
}
</script>

<template>
  <div v-if="store.config !== undefined" class="h-full flex flex-col">
    <div class="flex gap-1 box-border px-2 pt-2">
      <n-input-group>
        <n-input-group-label size="small">{{ t('downloaded.exportDir') }}</n-input-group-label>
        <n-input v-model:value="store.config.exportDir" size="small" readonly @click="selectExportDir" />
        <n-button class="w-10" size="small" @click="showExportDirInFileManager">
          <template #icon>
            <n-icon size="20">
              <PhFolderOpen />
            </n-icon>
          </template>
        </n-button>
      </n-input-group>
      <update-downloaded-comics-button />
    </div>
    <div class="flex flex-wrap gap-2 gap-y-1 items-center px-2 select-none">
      <n-input
        v-model:value="searchKeyword"
        size="small"
        clearable
        :placeholder="t('downloaded.searchPlaceholder')"
        class="w-44" />
      <n-select
        v-model:value="sortMode"
        size="small"
        :options="sortOptions"
        :aria-label="t('downloaded.sortMode.aria')"
        class="w-32" />
      <i18n-t class="text-sm text-gray select-none min-w-0 truncate" keypath="downloaded.stats" tag="span" scope="global">
        <template #comics>{{ visibleComics.length }}</template>
        <template #progress>
          <span :class="downloadedChapterCount < totalChapters ? 'text-red' : 'text-green'">
            {{ downloadedChapterCount }}/{{ totalChapters }}
          </span>
        </template>
      </i18n-t>
      <n-button class="ml-auto flex-shrink-0" type="primary" size="small" @click="exportCbz">{{ t('downloaded.exportCbz') }}</n-button>
      <n-button class="flex-shrink-0" type="primary" size="small" @click="exportPdf">{{ t('downloaded.exportPdf') }}</n-button>
    </div>
    <div class="flex gap-2 items-center px-2 select-none">
      <div class="text-sm text-red flex flex-col" :class="{ 'animate-pulse': !isCoarsePointer() }">
        <div>{{ t(hintKey('downloaded.hintDrag')) }}</div>
        <div>{{ t('downloaded.hintButtons') }}</div>
      </div>
    </div>
    <SelectionArea ref="selectionAreaRef" :options="selectionOptions" @move="updateSelectedIds" @start="unselectAll" />
    <div
      class="flex flex-col overflow-auto box-border px-2 downloaded-pane-selection-container mb-2"
      @contextmenu="showDropdown">
      <DownloadedComicCard
        v-for="comic in currentPageComics"
        :key="comic.id"
        :data-key="comic.id"
        :class="['selectable mb-2', selectedIds.has(comic.id) ? 'selected shadow-md' : 'hover:bg-gray-1']"
        :comic="comic"
        :checkbox-checked="checkboxChecked"
        :handle-checkbox-click="handleCheckboxClick"
        :handle-context-menu="handleContextMenu" />
    </div>

    <n-pagination
      class="box-border p-2 pt-0 mt-auto"
      :page-count="pageCount"
      :page="currentPage"
      @update:page="currentPage = $event" />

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
.downloaded-pane-selection-container {
  @apply select-none overflow-auto;
}

.downloaded-pane-selection-container .selected {
  @apply bg-[rgb(204,232,255)];
}
</style>
