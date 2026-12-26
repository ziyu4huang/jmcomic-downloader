<script setup lang="ts">
/**
 * 搜索分页: 内置JM与全部自定义漫画源共用一个入口(来源切换器在最左边)。
 * 漫画源的管理/账号设置/最新列表也在这里，不再单独开一个分页
 */
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { NButton, NEmpty, NIcon, NInputGroup, NPagination, NSelect, SelectProps, useMessage } from 'naive-ui'
import { PhClockClockwise, PhGearSix, PhMagnifyingGlass, PhUserCircle } from '@phosphor-icons/vue'
import ComicCard from '../components/ComicCard.vue'
import FloatLabelInput from '../components/FloatLabelInput.vue'
import SourceSwitcher from './components/SourceSwitcher.vue'
import SourceComicCard from './components/SourceComicCard.vue'
import SourceAccountPanel from './components/SourceAccountPanel.vue'
import SourceManagerDialog from '../dialogs/SourceManagerDialog/SourceManagerDialog.vue'
import { useStore } from '../store.ts'
import { useSourceStore } from '../source/sourceStore.ts'
import { browseLatest, reloadBrowsePage, runBrowseSearch, searchState, type BrowseSearchResult } from './searchState.ts'
import { isCoarsePointer } from '../pointer.ts'

const { t } = useI18n()

const store = useStore()

const sourceStore = useSourceStore()

const message = useMessage()

// 输入状态是模块级单例: 本机API的browseSearch搜索时，界面上的关键词/页码会跟着变
const { searchInput, searchMode, sortSelected, searchPage, sourceSearched, latestMode } = searchState()

const searching = ref<boolean>(false)
const managerShowing = ref<boolean>(false)
/** 当前漫画源的账号/设置内联面板(不依赖弹窗，e-ink上弹窗渲染有兼容问题) */
const accountShowing = ref<boolean>(false)

// 内置JM的搜索支持排序，自定义漫画源只有关键词
const sortOptions = computed<SelectProps['options']>(() => [
  { label: t('search.sort.latest'), value: 'Latest' },
  { label: t('search.sort.view'), value: 'View' },
  { label: t('search.sort.picture'), value: 'Picture' },
  { label: t('search.sort.like'), value: 'Like' },
])

const isJm = computed(() => sourceStore.browseSourceIsJm)

const sourceMeta = computed(() => (sourceStore.browseSource === undefined ? undefined : sourceStore.getMeta(sourceStore.browseSource)))

/** 当前漫画源实现了`searchAuthor`才能按作者搜索(内置JM本身支持) */
const supportsAuthor = computed(() => isJm.value || (sourceMeta.value?.functions.includes('searchAuthor') ?? false))

/** 当前漫画源实现了`latest`才显示「最新」 */
const supportsLatest = computed(() => !isJm.value && (sourceMeta.value?.functions.includes('latest') ?? false))

/** 当前漫画源的设置项里有需要填的(账号/域名等)才显示「账号设置」 */
const hasSettings = computed(() => (sourceMeta.value?.settingsSchema.length ?? 0) > 0)

const metaError = computed(() =>
  sourceStore.browseSource === undefined ? undefined : sourceStore.getMetaError(sourceStore.browseSource),
)

const modeOptions = computed(() => [
  { label: t('search.mode.keyword'), value: 'keyword' },
  ...(supportsAuthor.value ? [{ label: t('search.mode.author'), value: 'author' }] : []),
])

// 切换漫画源后收起上一个源的账号面板、回到关键词模式
watch(
  () => sourceStore.browseSourceId,
  () => {
    sourceSearched.value = false
    accountShowing.value = false
    searchMode.value = 'keyword'
  },
)

const jmSearchPageCount = computed(() => {
  const PAGE_SIZE = 80
  if (store.searchResult === undefined) {
    return 0
  }
  return Math.ceil(store.searchResult.total / PAGE_SIZE)
})

/** 两个模式共用入口: 关键词、页码、排序来自各自的输入框 */
async function doSearch(page = 1) {
  if (searching.value) {
    message.warning(t('search.warn.inProgress'))
    return
  }
  const authorMode = searchMode.value === 'author'
  searching.value = true
  try {
    reportResult(await runBrowseSearch(searchInput.value, page, searchMode.value, sortSelected.value), authorMode)
  } finally {
    searching.value = false
  }
}

async function doLatest(page = 1) {
  if (searching.value) {
    return
  }
  searching.value = true
  try {
    reportResult(await browseLatest(page), false)
  } finally {
    searching.value = false
  }
}

/** 自定义漫画源结果的上一页/下一页(搜索结果与「最新」列表各走各的) */
async function goPage(page: number) {
  if (searching.value) {
    return
  }
  searching.value = true
  try {
    reportResult(await reloadBrowsePage(page), searchMode.value === 'author' && !latestMode.value)
  } finally {
    searching.value = false
  }
}

function reportResult(result: BrowseSearchResult, authorMode: boolean) {
  if (!result.ok) {
    message.warning(result.error ?? t('search.warn.noResult'))
    return
  }
  if (result.picked === undefined && result.comics.length === 0) {
    message.warning(authorMode ? t('search.warn.noAuthorResult') : t('search.warn.noResult'))
  }
}
</script>

<template>
  <div class="h-full flex flex-col gap-2">
    <!-- 第一行: 来源 + 搜索 -->
    <div class="pane-toolbar">
      <n-input-group class="flex-1 min-w-0">
        <source-switcher />
        <n-select
          class="w-90px flex-shrink-0"
          v-model:value="searchMode"
          :options="modeOptions"
          :show-checkmark="false"
          size="small"
          :aria-label="t('search.mode.aria')"
          @update:value="doSearch(1)" />
        <float-label-input
          :label="isCoarsePointer() ? t('search.inputLabelTouch') : t('search.inputLabel')"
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
          :aria-label="t('search.sort.label')"
          @update:value="doSearch(1)" />
        <n-button
          :loading="searching || sourceStore.browseSearching"
          type="primary"
          size="small"
          class="w-15%"
          :aria-label="t('search.aria')"
          :title="t('search.aria')"
          @click="doSearch(1)">
          <template #icon>
            <n-icon size="22">
              <PhMagnifyingGlass />
            </n-icon>
          </template>
        </n-button>
      </n-input-group>
      <!-- 漫画源的管理入口常驻在搜索栏末尾(内置JM模式下也能管理漫画源) -->
      <n-button size="small" secondary class="flex-shrink-0" :title="t('sourcePane.manage')" @click="managerShowing = true">
        <template #icon>
          <n-icon size="18">
            <PhGearSix />
          </n-icon>
        </template>
      </n-button>
    </div>

    <!-- 第二行: 自定义漫画源专属的工具 -->
    <div v-if="!isJm" class="pane-toolbar pane-toolbar--tight">
      <template v-if="sourceStore.browseSource !== undefined">
        <n-button
          v-if="supportsLatest"
          size="small"
          :type="latestMode ? 'primary' : 'default'"
          :secondary="latestMode"
          :disabled="searching || sourceStore.browseSearching"
          @click="doLatest(1)">
          <template #icon>
            <n-icon size="18">
              <PhClockClockwise />
            </n-icon>
          </template>
          {{ t('sourcePane.latest') }}
        </n-button>
        <n-button
          v-if="hasSettings"
          size="small"
          :type="accountShowing ? 'primary' : 'default'"
          :secondary="accountShowing"
          @click="accountShowing = !accountShowing">
          <template #icon>
            <n-icon size="18">
              <PhUserCircle />
            </n-icon>
          </template>
          {{ t('sourcePane.account.toggle') }}
        </n-button>
      </template>
      <span v-if="metaError !== undefined" class="text-red text-sm line-clamp-1 min-w-0" :title="metaError">
        {{ t('sourcePane.metaError', { error: metaError }) }}
      </span>
    </div>

    <!-- 当前源的账号/设置面板: Komiic填邮箱密码解除每日配额，其他源同理 -->
    <SourceAccountPanel
      v-if="accountShowing && sourceStore.browseSource !== undefined"
      class="mx-2 mb-2"
      :key="sourceStore.browseSource.id"
      :source="sourceStore.browseSource" />

    <!-- 没有启用的漫画源 -->
    <n-empty v-if="!isJm && sourceStore.enabledSources.length === 0" class="pane-empty" :description="t('sourcePane.emptyNoEnabled')">
      <template #extra>
        <n-button size="small" @click="managerShowing = true">{{ t('sourcePane.manage') }}</n-button>
      </template>
    </n-empty>

    <!-- 内置JM的搜索结果 -->
    <template v-else-if="isJm">
      <div v-if="store.searchResult !== undefined" class="pane-content">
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
      <n-empty v-else-if="!searching" class="pane-empty" :description="t('search.emptyPrompt')">
        <template #extra>
          <n-button v-if="searchInput.trim() !== ''" size="small" @click="doSearch(1)">{{ t('search.aria') }}</n-button>
        </template>
      </n-empty>

      <n-pagination
        v-if="jmSearchPageCount > 0"
        class="box-border p-2 pt-0 mt-auto"
        :page-count="jmSearchPageCount"
        :page="searchPage"
        @update:page="doSearch($event)" />
    </template>

    <!-- 自定义漫画源的搜索结果 -->
    <template v-else>
      <div
        v-if="sourceStore.browseComics.length > 0 && sourceStore.browseSource !== undefined"
        class="pane-content">
        <SourceComicCard
          v-for="comic in sourceStore.browseComics"
          :key="comic.id"
          :source="sourceStore.browseSource"
          :comic="comic" />
      </div>
      <n-empty v-else-if="sourceSearched" class="pane-empty" :description="t('search.warn.noResult')" />
      <!-- 还没搜过: 告诉用户这里能做什么，不留一片空白 -->
      <n-empty v-else-if="!searching && !sourceStore.browseSearching" class="pane-empty" :description="t('search.emptyPromptSource')" />

      <div
        v-if="sourceSearched && (sourceStore.browsePage > 1 || sourceStore.browseHasMore)"
        class="flex justify-center items-center gap-2 box-border p-2 pt-0 mt-auto">
        <n-button
          size="small"
          :disabled="sourceStore.browsePage <= 1 || sourceStore.browseSearching"
          @click="goPage(sourceStore.browsePage - 1)">
          {{ t('common.prevPage') }}
        </n-button>
        <span>{{ t('common.page', { page: sourceStore.browsePage }) }}</span>
        <n-button
          size="small"
          :disabled="!sourceStore.browseHasMore || sourceStore.browseSearching"
          @click="goPage(sourceStore.browsePage + 1)">
          {{ t('common.nextPage') }}
        </n-button>
      </div>
    </template>

    <SourceManagerDialog v-model:showing="managerShowing" />
  </div>
</template>

<style scoped>
/* 第二行工具栏紧贴第一行，不再留出整行的间距 */
.pane-toolbar--tight {
  padding-top: 0;
}
</style>
