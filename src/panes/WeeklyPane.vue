<script setup lang="ts">
import { computed, h, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { GetWeeklyInfoRespData, commands } from '../bindings.ts'
import { NButton, NEmpty, NSelect, NSpin, NTabPane, NTabs, SelectProps, useMessage } from 'naive-ui'
import ComicCard from '../components/ComicCard.vue'
import SourceSwitcher from './components/SourceSwitcher.vue'
import SourceComicCard from './SourcePane/components/SourceComicCard.vue'
import { useStore } from '../store.ts'
import { useSourceStore } from '../source/sourceStore.ts'
import type { SourceListDef } from '../source/types.ts'

const { t } = useI18n()

const store = useStore()

const sourceStore = useSourceStore()

const message = useMessage()

const isJm = computed(() => sourceStore.browseSourceIsJm)

// region 内置JM的每周必看
const weeklyInfo = ref<GetWeeklyInfoRespData>()
/** 获取每周必看的分类失败时的原因 */
const weeklyError = ref<string>()

const selectedCategoryId = ref<string>('')
const currentWeeklyTypeId = ref<string>('')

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
    store.getWeeklyResult = undefined
    getWeekly()
  },
)

/** 每周必看的请求序号: 快速切换分类/类型时旧请求的结果作废，避免旧内容盖掉新内容 */
let weeklySeq = 0

async function getWeekly() {
  const seq = ++weeklySeq
  const result = await commands.getWeekly(selectedCategoryId.value, currentWeeklyTypeId.value)
  if (result.status === 'error') {
    console.error(result.error)
    return
  }
  if (seq !== weeklySeq) {
    return
  }

  store.getWeeklyResult = result.data
}

watch(
  isJm,
  async (value, oldValue) => {
    if (value === oldValue) {
      return
    }
    // 第一次切到内置JM时获取每周必看的分类信息
    if (value && weeklyInfo.value === undefined) {
      weeklyError.value = undefined
      const result = await commands.getWeeklyInfo()
      if (result.status === 'error') {
        console.error(result.error)
        weeklyError.value = result.error.message
        return
      }
      weeklyInfo.value = result.data
      selectedCategoryId.value = result.data.categories[0].id
      currentWeeklyTypeId.value = result.data.type[result.data.type.length - 1].id
    }
  },
  { immediate: true },
)
// endregion

// region 自定义漫画源的清单
const lists = ref<SourceListDef[]>([])
const currentListId = ref<string>('')
const filterValues = ref<Record<string, string>>({})
/** 当前漫画源的清单加载过一次之后才显示空状态，避免闪一下`没有清单` */
const listLoaded = ref<boolean>(false)

const currentList = computed(() => lists.value.find((list) => list.id === currentListId.value))

// 把当前显示的清单回填给store，本机API的状态快照才能回报每周必看在显示哪个清单
watch(
  currentListId,
  (listId) => {
    sourceStore.browseListId = listId
  },
  { flush: 'sync' },
)

watch(
  () => sourceStore.browseSourceId,
  async () => {
    if (isJm.value) {
      return
    }
    await loadLists()
  },
  { immediate: true },
)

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

async function loadLists() {
  const source = sourceStore.browseSource
  if (source === undefined) {
    // 漫画源还没加载完(没有选中ID)时保持加载状态，等`loadSources`选好默认漫画源
    if (sourceStore.browseSourceId === undefined) {
      return
    }
    lists.value = []
    listLoaded.value = true
    return
  }

  listLoaded.value = false
  // 换漫画源时先清掉上一个来源的清单，否则会短暂显示旧清单和`没有内容`
  lists.value = []
  currentListId.value = ''
  filterValues.value = {}
  lists.value = await sourceStore.loadListDefs(source)
  // 拿定义期间用户已切到别的漫画源时，旧源的后到结果作废——
  // 否则它会覆盖新源选中的清单标签和内容，面板卡在两个漫画源的混合状态上
  if (sourceStore.browseSourceId !== source.id) {
    return
  }
  listLoaded.value = true

  const first = lists.value[0]
  currentListId.value = first?.id ?? ''
  applyFilterDefaults(first)
  if (first !== undefined) {
    await fetchListPage(1)
  }
}

/** 换清单或换漫画源后，筛选项回到默认值 */
function applyFilterDefaults(list: SourceListDef | undefined) {
  filterValues.value = {}
  for (const filter of list?.filters ?? []) {
    filterValues.value[filter.key] = filter.default ?? filter.options[0]?.value ?? ''
  }
}

async function onListChange(listId: string) {
  currentListId.value = listId
  applyFilterDefaults(lists.value.find((list) => list.id === listId))
  await fetchListPage(1)
}

async function onFilterChange(key: string, value: string) {
  filterValues.value[key] = value
  await fetchListPage(1)
}

async function fetchListPage(page: number) {
  const source = sourceStore.browseSource
  if (source === undefined || currentListId.value === '') {
    return
  }

  const outcome = await sourceStore.fetchList(source, currentListId.value, page, { ...filterValues.value })
  if (!outcome.ok) {
    message.error(outcome.error)
  }
}

async function goListPage(page: number) {
  await fetchListPage(page)
}
// endregion
</script>

<template>
  <div class="h-full flex flex-col">
    <!-- 漫画源切换常驻，避免进了内置JM后没法直接切回来 -->
    <div class="box-border px-2 pt-2">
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
        class="p-4"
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
          <div v-if="store.getWeeklyResult !== undefined" class="flex flex-col gap-row-2 overflow-auto box-border px-2">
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
        class="p-4"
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
          class="flex flex-col gap-row-2 overflow-auto box-border px-2">
          <SourceComicCard
            v-for="comic in sourceStore.browseListComics"
            :key="comic.id"
            :source="sourceStore.browseSource"
            :comic="comic" />
        </div>
        <n-spin v-else-if="sourceStore.browseSearching" class="p-4 mx-auto" size="small" />
        <n-empty v-else class="p-4" :description="t('weekly.emptyNoContent')" />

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
