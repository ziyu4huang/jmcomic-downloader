<script setup lang="ts">
import { computed, h, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { NButton, NEmpty, NSelect, NSpin, NTabPane, NTabs, SelectProps, useMessage } from 'naive-ui'
import ComicCard from '../components/ComicCard.vue'
import SourceSwitcher from './components/SourceSwitcher.vue'
import SourceComicCard from './components/SourceComicCard.vue'
import { useStore } from '../store.ts'
import { useSourceStore } from '../source/sourceStore.ts'
import { loadWeeklyInfo, refreshWeekly, weeklyState } from './weeklyState.ts'
import type { InvokeOutcome } from '../source/extractorHost.ts'
import type { SourceSearchResult } from '../source/types.ts'

const { t } = useI18n()

const store = useStore()

const sourceStore = useSourceStore()

const message = useMessage()

const isJm = computed(() => sourceStore.browseSourceIsJm)

// region 内置JM的每周必看(选中的分类/标签放在weeklyState里，本机API的browseWeekly改的是同一份状态)
const { weeklyInfo, weeklyError, selectedCategoryId, currentWeeklyTypeId } = weeklyState()

const categoryOptions = computed<SelectProps['options']>(() =>
  weeklyInfo.value?.categories.map((category) => ({
    label: category.time,
    value: category.id,
  })),
)

watch(
  () => [selectedCategoryId.value, currentWeeklyTypeId.value],
  () => {
    if (!isJm.value) {
      return
    }
    void refreshWeekly()
  },
)

watch(
  isJm,
  async (value, oldValue) => {
    if (value === oldValue) {
      return
    }
    // 第一次切到内置JM时获取每周必看的分类信息
    if (value) {
      await loadWeeklyInfo()
    }
  },
  { immediate: true },
)
// endregion

// region 自定义漫画源的清单
// 清单标签、筛选项、当前清单都放在sourceStore里: 界面与本机API(browseList)改的是同一份状态，自动化切清单时界面才会跟着变
watch(
  () => sourceStore.browseSourceId,
  async () => {
    if (isJm.value) {
      return
    }
    await sourceStore.loadBrowseLists()
  },
  { immediate: true },
)

const lists = computed(() => sourceStore.browseLists)
const currentListId = computed(() => sourceStore.browseListId ?? '')
const currentList = computed(() => sourceStore.browseList)
const filterValues = computed(() => sourceStore.browseListFilters)
/** 当前漫画源的清单加载过一次之后才显示空状态，避免闪一下`没有清单` */
const listLoaded = computed(() => sourceStore.browseListsLoaded)

/** 清单标签用真正的button渲染，键盘可聚焦、自动化工具也能按名字点击 */
const tabLabel = (label: string) => () =>
  h(
    'button',
    { type: 'button', class: 'list-tab-label' },
    label,
  )

/** 下拉选项的标签也渲染成button，读屏和自动化工具才能选中 */
const renderOptionLabel = (option: { label?: string }) =>
  h('button', { type: 'button', class: 'select-option-label' }, option.label ?? '')

function reportFailure(outcome: InvokeOutcome<SourceSearchResult> | undefined) {
  if (outcome !== undefined && !outcome.ok) {
    message.error(outcome.error)
  }
}

async function onListChange(listId: string) {
  reportFailure(await sourceStore.selectBrowseList(listId))
}

async function onFilterChange(key: string, value: string) {
  reportFailure(await sourceStore.setBrowseListFilter(key, value))
}

async function fetchListPage(page: number) {
  reportFailure(await sourceStore.fetchBrowseListPage(page))
}

async function goListPage(page: number) {
  await fetchListPage(page)
}
// endregion
</script>

<template>
  <div class="h-full flex flex-col gap-2">
    <!-- 漫画源切换常驻，避免进了内置JM后没法直接切回来 -->
    <div class="pane-toolbar">
      <source-switcher />
    </div>

    <!-- 内置JM的每周必看 -->
    <template v-if="isJm">
      <n-select
        v-if="categoryOptions !== undefined && categoryOptions.length > 0"
        class="flex box-border px-2 pt-2"
        v-model:value="selectedCategoryId"
        :options="categoryOptions"
        :aria-label="t('weekly.categoryAria')"
        :show-checkmark="false"
        :render-label="renderOptionLabel"
        size="small" />
      <n-empty
        v-if="weeklyError !== undefined"
        class="pane-empty"
        :description="t('weekly.getFailed', { error: weeklyError })" />
      <n-tabs
        v-else-if="weeklyInfo !== undefined"
        class="h-full overflow-auto mb-2"
        v-model:value="currentWeeklyTypeId"
        type="line"
        size="small">
        <n-tab-pane
          class="h-full overflow-auto"
          v-for="weeklyType in weeklyInfo.type"
          :key="weeklyType.id"
          :name="weeklyType.id"
          :tab="weeklyType.title">
          <div v-if="store.getWeeklyResult !== undefined" class="pane-content">
            <ComicCard
              v-for="comicInWeekly in store.getWeeklyResult.list"
              :key="comicInWeekly.id"
              :comic-id="comicInWeekly.id"
              :comic-title="comicInWeekly.name"
              :comic-author="comicInWeekly.author"
              :comic-category="comicInWeekly.category"
              :comic-category-sub="comicInWeekly.category_sub"
              :comic-downloaded="comicInWeekly.is_downloaded"
              :comic-download-dir="comicInWeekly.comic_download_dir" />
          </div>
        </n-tab-pane>
      </n-tabs>
      <n-spin v-else class="p-4 mx-auto" size="small" />
    </template>

    <!-- 自定义漫画源的清单 -->
    <template v-else>
      <n-empty
        v-if="listLoaded && lists.length === 0"
        class="pane-empty"
        :description="t('weekly.emptyNoLists')" />
      <n-spin v-else-if="!listLoaded" class="p-4 mx-auto" size="small" />

      <template v-else-if="currentList !== undefined">
        <n-tabs
          v-if="lists.length > 1"
          class="mb-2 flex-shrink-0"
          :value="currentListId"
          type="line"
          size="small"
          @update:value="onListChange">
          <n-tab-pane v-for="list in lists" :key="list.id" :name="list.id" :tab="tabLabel(list.title)" />
        </n-tabs>

        <div v-if="currentList.filters !== undefined" class="flex flex-wrap gap-2 box-border px-2 pb-1">
          <n-select
            v-for="filter in currentList.filters"
            :key="filter.key"
            class="w-30%"
            size="small"
            :value="filterValues[filter.key]"
            :options="filter.options"
            :aria-label="filter.label"
            :show-checkmark="false"
            :render-label="renderOptionLabel"
            @update:value="onFilterChange(filter.key, $event)" />
        </div>

        <div
          v-if="sourceStore.browseListComics.length > 0 && sourceStore.browseSource !== undefined"
          class="pane-content">
          <SourceComicCard
            v-for="comic in sourceStore.browseListComics"
            :key="comic.id"
            :source="sourceStore.browseSource"
            :comic="comic" />
        </div>
        <n-spin v-else-if="sourceStore.browseSearching" class="p-4 mx-auto" size="small" />
        <n-empty v-else class="pane-empty" :description="t('weekly.emptyNoContent')" />

        <div
          v-if="sourceStore.browseListPage > 1 || sourceStore.browseListHasMore"
          class="flex justify-center items-center gap-2 box-border p-2 pt-0 mt-auto">
          <n-button
            size="small"
            :disabled="sourceStore.browseListPage <= 1 || sourceStore.browseSearching"
            @click="goListPage(sourceStore.browseListPage - 1)">
            {{ t('common.prevPage') }}
          </n-button>
          <span>{{ t('common.page', { page: sourceStore.browseListPage }) }}</span>
          <n-button
            size="small"
            :disabled="!sourceStore.browseListHasMore || sourceStore.browseSearching"
            @click="goListPage(sourceStore.browseListPage + 1)">
            {{ t('common.nextPage') }}
          </n-button>
        </div>
      </template>
    </template>
  </div>
</template>

<style scoped>
/* 清单标签看起来是普通文字，实际是可聚焦的button
   (button由渲染函数创建，拿不到scoped属性，所以用:global) */
:global(.list-tab-label) {
  background: transparent;
  border: 0;
  padding: 0;
  margin: 0;
  font: inherit;
  color: inherit;
  cursor: pointer;
}

/* 下拉选项的标签也是渲染函数创建的button */
:global(.select-option-label) {
  background: transparent;
  border: 0;
  padding: 0;
  margin: 0;
  font: inherit;
  color: inherit;
  cursor: pointer;
  text-align: left;
  width: 100%;
}
</style>
