<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { commands, SearchSort } from '../bindings.ts'
import { NButton, NEmpty, NIcon, NInputGroup, NPagination, NSelect, SelectProps, useMessage } from 'naive-ui'
import { PhMagnifyingGlass } from '@phosphor-icons/vue'
import ComicCard from '../components/ComicCard.vue'
import FloatLabelInput from '../components/FloatLabelInput.vue'
import SourceSwitcher from './components/SourceSwitcher.vue'
import SourceComicCard from './SourcePane/components/SourceComicCard.vue'
import { useStore } from '../store.ts'
import { useSourceStore } from '../source/sourceStore.ts'

const store = useStore()

const sourceStore = useSourceStore()

const message = useMessage()

// 内置JM的搜索支持排序，自定义漫画源只有关键词
const sortOptions: SelectProps['options'] = [
  { label: '最新', value: 'Latest' },
  { label: '最多点击', value: 'View' },
  { label: '最多图片', value: 'Picture' },
  { label: '最多爱心', value: 'Like' },
]

const searchInput = ref<string>('')
const searching = ref<boolean>(false)
const sortSelected = ref<SearchSort>('Latest')
const searchPage = ref<number>(1)
/** 自定义漫画源是否已经搜过，用来区分`还没有搜索`与`搜索结果为空` */
const sourceSearched = ref<boolean>(false)

const isJm = computed(() => sourceStore.browseSourceIsJm)

// 切换漫画源后清空上一个漫画源的搜索状态
watch(
  () => sourceStore.browseSourceId,
  () => {
    sourceSearched.value = false
  },
)

const jmSearchPageCount = computed(() => {
  const PAGE_SIZE = 80
  if (store.searchResult === undefined) {
    return 0
  }
  const total = store.searchResult.total
  return Math.ceil(total / PAGE_SIZE)
})

async function search(keyword: string, page: number, sort: SearchSort) {
  if (searching.value) {
    message.warning('有搜索正在进行，请稍后再试')
    return
  }

  searching.value = true
  searchPage.value = page

  const result = await commands.search(keyword, page, sort)
  if (result.status === 'error') {
    console.error(result.error)
    searching.value = false
    return
  }
  const searchResultVariant = result.data
  if ('SearchResult' in searchResultVariant) {
    const respData = searchResultVariant.SearchResult
    if (respData.content.length === 0) {
      message.warning('什么都没有搜到，请尝试其他关键词')
      searching.value = false
      return
    }
    store.searchResult = respData
  } else if ('Comic' in searchResultVariant) {
    store.pickedComic = searchResultVariant.Comic
    store.currentTabName = 'chapter'
  }

  searching.value = false
}

async function searchSource(keyword: string, page: number) {
  const source = sourceStore.browseSource
  if (source === undefined) {
    message.warning('请先选择一个漫画源')
    return
  }
  if (keyword === '') {
    message.warning('请输入关键词')
    return
  }

  const outcome = await sourceStore.searchOn(source, keyword, page)
  if (!outcome.ok) {
    message.error(outcome.error)
    return
  }

  sourceSearched.value = true
  if (outcome.data.comics.length === 0) {
    message.warning('什么都没有搜到，请尝试其他关键词')
  }
}

/** 两个模式共用入口: 关键词、页码来自各自的输入框 */
function doSearch(page = 1) {
  if (isJm.value) {
    void search(searchInput.value.trim(), page, sortSelected.value)
  } else {
    void searchSource(searchInput.value.trim(), page)
  }
}
</script>

<template>
  <div class="h-full flex flex-col gap-2">
    <n-input-group class="box-border px-2 pt-2">
      <source-switcher />
      <float-label-input
        label="关键词"
        size="small"
        v-model:value="searchInput"
        clearable
        @keydown.enter="doSearch(1)" />
      <n-select
        v-if="isJm"
        class="w-30%"
        v-model:value="sortSelected"
        :options="sortOptions"
        :show-checkmark="false"
        size="small"
        @update-value="search(searchInput.trim(), 1, $event)" />
      <n-button
        :loading="searching || sourceStore.browseSearching"
        type="primary"
        size="small"
        class="w-15%"
        aria-label="搜索"
        title="搜索"
        @click="doSearch(1)">
        <template #icon>
          <n-icon size="22">
            <PhMagnifyingGlass />
          </n-icon>
        </template>
      </n-button>
    </n-input-group>

    <!-- 内置JM的搜索结果 -->
    <template v-if="isJm">
      <div v-if="store.searchResult !== undefined" class="flex flex-col gap-row-2 overflow-auto box-border px-2">
        <ComicCard
          v-for="comicInSearch in store.searchResult.content"
          :key="comicInSearch.id"
          :comic-id="comicInSearch.id"
          :comic-title="comicInSearch.name"
          :comic-author="comicInSearch.author"
          :comic-category="comicInSearch.category"
          :comic-category-sub="comicInSearch.categorySub"
          :comic-downloaded="comicInSearch.isDownloaded"
          :comic-download-dir="comicInSearch.comicDownloadDir" />
      </div>

      <n-pagination
        v-if="jmSearchPageCount > 0"
        class="box-border p-2 pt-0 mt-auto"
        :page-count="jmSearchPageCount"
        :page="searchPage"
        @update:page="search(searchInput.trim(), $event, sortSelected)" />
    </template>

    <!-- 自定义漫画源的搜索结果 -->
    <template v-else>
      <div
        v-if="sourceStore.browseComics.length > 0 && sourceStore.browseSource !== undefined"
        class="flex flex-col gap-row-2 overflow-auto box-border px-2">
        <SourceComicCard
          v-for="comic in sourceStore.browseComics"
          :key="comic.id"
          :source="sourceStore.browseSource"
          :comic="comic" />
      </div>
      <n-empty v-else-if="sourceSearched" class="p-4" description="什么都没有搜到，请尝试其他关键词" />

      <div
        v-if="sourceSearched && (sourceStore.browsePage > 1 || sourceStore.browseHasMore)"
        class="flex justify-center items-center gap-2 box-border p-2 pt-0 mt-auto">
        <n-button
          size="small"
          :disabled="sourceStore.browsePage <= 1 || sourceStore.browseSearching"
          @click="searchSource(searchInput.trim(), sourceStore.browsePage - 1)">
          上一页
        </n-button>
        <span>第 {{ sourceStore.browsePage }} 页</span>
        <n-button
          size="small"
          :disabled="!sourceStore.browseHasMore || sourceStore.browseSearching"
          @click="searchSource(searchInput.trim(), sourceStore.browsePage + 1)">
          下一页
        </n-button>
      </div>
    </template>
  </div>
</template>
