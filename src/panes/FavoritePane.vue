<script setup lang="ts">
/**
 * 收藏夹分页: 内置JM的收藏夹与自定义漫画源的本地收藏共用一个漫画源切换器。
 * 内置JM没登录时给出明确的空状态(以前是整页空白)
 */
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { commands, FavoriteSort } from '../bindings.ts'
import { NButton, NEmpty, NPagination, NSelect, NSpin, SelectProps, useMessage } from 'naive-ui'
import ComicCard from '../components/ComicCard.vue'
import DownloadAllFavoriteButton from '../components/DownloadAllFavoriteButton.vue'
import SourceSwitcher from './components/SourceSwitcher.vue'
import SourceComicCard from './components/SourceComicCard.vue'
import { useStore } from '../store.ts'
import { useSourceStore } from '../source/sourceStore.ts'
import type { SourceComicSummary } from '../source/types.ts'

const { t } = useI18n()

const store = useStore()

const sourceStore = useSourceStore()

const message = useMessage()

const isJm = computed(() => sourceStore.browseSourceIsJm)
const loggedIn = computed(() => store.userProfile !== undefined)

// region 内置JM的收藏夹
const sortOptions = computed<SelectProps['options']>(() => [
  { label: t('favorite.sort.favoriteTime'), value: 'FavoriteTime' },
  { label: t('favorite.sort.updateTime'), value: 'UpdateTime' },
])

const sortSelected = ref<FavoriteSort>('FavoriteTime')
const pageSelected = ref<number>(1)
const folderIdSelected = ref<number>(0)
const favoriteLoading = ref<boolean>(false)

const favoritePageCount = computed(() => {
  const PAGE_SIZE = 20
  if (store.getFavoriteResult === undefined) {
    return 0
  }
  const total = store.getFavoriteResult.total
  return Math.ceil(total / PAGE_SIZE)
})
const folderOptions = computed<SelectProps['options']>(() => [
  { label: t('favorite.folderAll'), value: 0 },
  ...(store.getFavoriteResult?.folderList || []).map((folder) => ({
    label: folder.name,
    value: parseInt(folder.FID),
  })),
])

watch(
  [loggedIn, isJm],
  async ([isLoggedIn, isJmValue], [wasLoggedIn]) => {
    if (!isJmValue) {
      return
    }
    if (!isLoggedIn) {
      store.getFavoriteResult = undefined
      return
    }
    // 登录状态变化或第一次切到内置JM时都刷新收藏夹
    if (isLoggedIn !== wasLoggedIn || store.getFavoriteResult === undefined) {
      await getFavourite(0, 1, 'FavoriteTime')
    }
  },
  { immediate: true },
)

async function getFavourite(folderId: number, page: number, sort: FavoriteSort) {
  folderIdSelected.value = folderId
  sortSelected.value = sort
  pageSelected.value = page
  favoriteLoading.value = true
  try {
    const result = await commands.getFavoriteFolder(folderId, page, sort)
    if (result.status === 'error') {
      console.error(result.error)
      return
    }
    store.getFavoriteResult = result.data
  } finally {
    favoriteLoading.value = false
  }
}

async function syncFavoriteFolder() {
  const result = await commands.syncFavoriteFolder()
  if (result.status === 'error') {
    console.error(result.error)
    return
  }
  await getFavourite(0, 1, 'FavoriteTime')
  message.success(t('favorite.syncDone'))
}
// endregion

// region 自定义漫画源的本地收藏
/** 收藏项转换成漫画卡片需要的概要信息 */
function favoriteToSummary(favorite: (typeof sourceStore.favorites)[number]): SourceComicSummary {
  return {
    id: favorite.comicId,
    title: favorite.title,
    cover: favorite.cover?.url,
    coverHeaders: favorite.cover?.headers,
    author: favorite.author ?? undefined,
  }
}

const sourceFavorites = computed(() =>
  sourceStore.favorites.filter((favorite) => favorite.sourceId === sourceStore.browseSourceId),
)
// endregion
</script>

<template>
  <div class="h-full flex flex-col gap-2">
    <!-- 漫画源切换常驻: 在内置JM与自定义漫画源之间来回切 -->
    <div class="pane-toolbar">
      <source-switcher />
    </div>

    <!-- 内置JM的收藏夹 -->
    <template v-if="isJm">
      <n-empty v-if="!loggedIn" class="pane-empty" :description="t('favorite.loginRequired')">
        <template #extra>
          <n-button size="small" type="primary" @click="store.loginDialogShowing = true">{{ t('app.login') }}</n-button>
        </template>
      </n-empty>

      <template v-else>
        <div class="pane-toolbar pane-toolbar--tight">
          <n-select
            v-model:value="folderIdSelected"
            :options="folderOptions"
            :show-checkmark="false"
            size="small"
            class="flex-1 min-w-0"
            :aria-label="t('favorite.folderAria')"
            @update-value="getFavourite($event, 1, sortSelected)" />
          <n-select
            v-model:value="sortSelected"
            :options="sortOptions"
            :show-checkmark="false"
            size="small"
            class="w-32 flex-shrink-0"
            :aria-label="t('favorite.sortAria')"
            @update-value="getFavourite(folderIdSelected, 1, $event)" />
          <download-all-favorite-button />
          <n-button size="small" secondary @click="syncFavoriteFolder">{{ t('favorite.syncButton') }}</n-button>
        </div>

        <n-spin v-if="favoriteLoading && store.getFavoriteResult === undefined" class="p-4 mx-auto" size="small" />
        <n-empty v-else-if="store.getFavoriteResult !== undefined && store.getFavoriteResult.list.length === 0" class="pane-empty" :description="t('favorite.emptyList')" />
        <div v-else-if="store.getFavoriteResult !== undefined" class="pane-content flex-1 min-h-0">
          <ComicCard
            v-for="comicInFavorite in store.getFavoriteResult.list"
            :key="comicInFavorite.id"
            :comic-id="comicInFavorite.id"
            :comic-title="comicInFavorite.name"
            :comic-author="comicInFavorite.author"
            :comic-category="comicInFavorite.category"
            :comic-category-sub="comicInFavorite.categorySub"
            :comic-downloaded="comicInFavorite.isDownloaded"
            :comic-download-dir="comicInFavorite.comicDownloadDir" />
        </div>

        <n-pagination
          v-if="favoritePageCount > 1"
          class="box-border p-2 pt-0 mt-auto"
          :page-count="favoritePageCount"
          :page="pageSelected"
          @update:page="getFavourite(folderIdSelected, $event, sortSelected)" />
      </template>
    </template>

    <!-- 自定义漫画源的本地收藏 -->
    <template v-else>
      <n-empty v-if="sourceStore.browseSource === undefined" class="pane-empty" :description="t('favorite.emptyNoSource')" />
      <n-empty v-else-if="sourceFavorites.length === 0" class="pane-empty" :description="t('favorite.emptyNoFavorites')" />
      <div v-else class="pane-content flex-1 min-h-0">
        <SourceComicCard
          v-for="summary in sourceFavorites.map(favoriteToSummary)"
          :key="summary.id"
          :source="sourceStore.browseSource"
          :comic="summary" />
      </div>
    </template>
  </div>
</template>
