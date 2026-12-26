<script setup lang="ts">
/**
 * 本地库存分页: 搜索/排序/更新库存在第一行，勾选用卡片左侧的勾选框(只有这一种选法)，
 * 底部的导出按钮作用于勾选的漫画
 */
import { Comic, commands } from '../../bindings.ts'
import { computed, ref, watch, watchEffect } from 'vue'
import { useI18n } from 'vue-i18n'
import DownloadedComicCard from './components/DownloadedComicCard.vue'
import { NButton, NEmpty, NIcon, NInput, NPagination, NSelect } from 'naive-ui'
import { PhChecks, PhFilePdf, PhFileZip, PhX } from '@phosphor-icons/vue'
import UpdateDownloadedComicsButton from './components/UpdateDownloadedComicsButton.vue'
import { downloadedOrderingState, visibleDownloadedComics, DOWNLOADED_SORT_MODES } from './downloadedOrdering.ts'
import type { SelectMixedOption } from 'naive-ui/es/select/src/interface'
import { useStore } from '../../store.ts'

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

/** 勾选的漫画ID(导出按钮作用于它们) */
const checkedIds = ref<Set<number>>(new Set())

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
  return visibleComics.value.slice(start, start + PAGE_SIZE)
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

// 换页/换搜索词后勾选不跨页保留(勾选的是"这一页里的哪几本")
watch(currentPage, () => {
  checkedIds.value.clear()
})
watch([searchKeyword, sortMode], () => {
  checkedIds.value.clear()
})
// 被删掉的漫画不再占着勾选
watchEffect(() => {
  const ids = new Set(store.downloadedComics.map((comic) => comic.id))
  for (const id of [...checkedIds.value]) {
    if (!ids.has(id)) {
      checkedIds.value.delete(id)
    }
  }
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

function isChecked(comic: Comic): boolean {
  return checkedIds.value.has(comic.id)
}

function toggleChecked(comic: Comic) {
  if (checkedIds.value.has(comic.id)) {
    checkedIds.value.delete(comic.id)
  } else {
    checkedIds.value.add(comic.id)
  }
}

function checkPage() {
  currentPageComics.value.forEach((comic) => checkedIds.value.add(comic.id))
}

function invertPage() {
  for (const comic of currentPageComics.value) {
    if (checkedIds.value.has(comic.id)) {
      checkedIds.value.delete(comic.id)
    } else {
      checkedIds.value.add(comic.id)
    }
  }
}

/** 勾选的漫画(按当前页的显示顺序) */
const checkedComics = computed<Comic[]>(() => currentPageComics.value.filter((comic) => checkedIds.value.has(comic.id)))

async function exportCbz() {
  store.progressesPaneTabName = 'export'
  for (const comic of checkedComics.value) {
    const result = await commands.exportCbz(comic)
    if (result.status === 'error') {
      console.error(result.error)
      return
    }
  }
}

async function exportPdf() {
  store.progressesPaneTabName = 'export'
  for (const comic of checkedComics.value) {
    const result = await commands.exportPdf(comic)
    if (result.status === 'error') {
      console.error(result.error)
      return
    }
  }
}
</script>

<template>
  <div v-if="store.config !== undefined" class="h-full flex flex-col gap-2">
    <!-- 第一行: 搜索 / 排序 / 更新库存 -->
    <div class="pane-toolbar">
      <n-input
        v-model:value="searchKeyword"
        size="small"
        clearable
        :placeholder="t('downloaded.searchPlaceholder')"
        class="flex-1 min-w-0" />
      <n-select
        v-model:value="sortMode"
        size="small"
        :options="sortOptions"
        :aria-label="t('downloaded.sortMode.aria')"
        class="w-32 flex-shrink-0" />
      <update-downloaded-comics-button />
    </div>

    <!-- 第二行: 统计 + 勾选操作 -->
    <div class="pane-toolbar pane-toolbar--tight">
      <i18n-t class="text-sm text-gray select-none min-w-0 truncate" keypath="downloaded.stats" tag="span" scope="global">
        <template #comics>{{ visibleComics.length }}</template>
        <template #progress>
          <span :class="downloadedChapterCount < totalChapters ? 'text-orange' : 'text-green'">
            {{ downloadedChapterCount }}/{{ totalChapters }}
          </span>
        </template>
      </i18n-t>
      <div class="ml-auto flex items-center gap-1">
        <n-button size="tiny" secondary :disabled="currentPageComics.length === 0" @click="checkPage">
          <template #icon>
            <n-icon size="14">
              <PhChecks />
            </n-icon>
          </template>
          {{ t('downloaded.checkPage') }}
        </n-button>
        <n-button size="tiny" secondary :disabled="currentPageComics.length === 0" @click="invertPage">
          {{ t('checkboxMenu.invert') }}
        </n-button>
        <n-button size="tiny" secondary :disabled="checkedIds.size === 0" @click="checkedIds.clear()">
          <template #icon>
            <n-icon size="14">
              <PhX />
            </n-icon>
          </template>
          {{ t('checkboxMenu.uncheckAll') }}
        </n-button>
      </div>
    </div>

    <div class="pane-content flex-1 min-h-0">
      <n-empty v-if="currentPageComics.length === 0" class="mt-8" :description="t('downloaded.empty')" />
      <DownloadedComicCard
        v-for="comic in currentPageComics"
        :key="comic.id"
        :comic="comic"
        :checked="isChecked(comic)"
        :toggle="toggleChecked" />
    </div>

    <n-pagination
      v-if="pageCount > 1"
      class="box-border px-2 pb-2 mt-auto"
      :page-count="pageCount"
      :page="currentPage"
      @update:page="currentPage = $event" />

    <!-- 吸底导出栏: 作用于勾选的漫画，没勾选时不可点 -->
    <div class="pane-actionbar">
      <span class="text-sm whitespace-nowrap select-none" :class="checkedIds.size > 0 ? 'text-primary' : 'text-gray'">
        {{ t('downloaded.checkedCount', { count: checkedIds.size }) }}
      </span>
      <n-button class="flex-1" type="primary" secondary :disabled="checkedIds.size === 0" @click="exportCbz">
        <template #icon>
          <n-icon size="18">
            <PhFileZip />
          </n-icon>
        </template>
        {{ t('downloaded.exportCbz') }}
      </n-button>
      <n-button class="flex-1" type="primary" secondary :disabled="checkedIds.size === 0" @click="exportPdf">
        <template #icon>
          <n-icon size="18">
            <PhFilePdf />
          </n-icon>
        </template>
        {{ t('downloaded.exportPdf') }}
      </n-button>
    </div>
  </div>
</template>
