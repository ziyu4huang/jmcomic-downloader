<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { commands, FavoriteSort } from '../bindings.ts'
import { NButton, NEmpty, NPagination, NSelect, NTooltip, SelectProps, useMessage } from 'naive-ui'
import ComicCard from '../components/ComicCard.vue'
import DownloadAllFavoriteButton from '../components/DownloadAllFavoriteButton.vue'
import SourceSwitcher from './components/SourceSwitcher.vue'
import SourceComicCard from './SourcePane/components/SourceComicCard.vue'
import { useStore } from '../store.ts'
import { useSourceStore } from '../source/sourceStore.ts'
import type { SourceComicSummary } from '../source/types.ts'

const { t } = useI18n()

const store = useStore()

const sourceStore = useSourceStore()

const message = useMessage()

const isJm = computed(() => sourceStore.browseSourceIsJm)

// region 内置JM的收藏夹
const sortOptions = computed<SelectProps['options']>(() => [
  { label: t('favorite.sort.favoriteTime'), value: 'FavoriteTime' },
  { label: t('favorite.sort.updateTime'), value: 'UpdateTime' },
])

const sortSelected = ref<FavoriteSort>('FavoriteTime')
const pageSelected = ref<number>(1)
const folderIdSelected = ref<number>(0)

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
  [() => store.userProfile, isJm],
  async ([userProfile, isJmValue], [oldUserProfile]) => {
    if (!isJmValue) {
      return
    }
    if (userProfile === undefined) {
      store.getFavoriteResult = undefined
      return
    }
    // 登录状态变化或第一次切到内置JM时都刷新收藏夹
    if (userProfile !== oldUserProfile || store.getFavoriteResult === undefined) {
      await getFavourite(0, 1, 'FavoriteTime')
    }
  },
  { immediate: true, deep: true },
)

async function getFavourite(folderId: number, page: number, sort: FavoriteSort) {
  folderIdSelected.value = folderId
  sortSelected.value = sort
  pageSelected.value = page
  const result = await commands.getFavoriteFolder(folderId, page, sort)
  if (result.status === 'error') {
    console.error(result.error)
    return
  }
  store.getFavoriteResult = result.data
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
  <!-- 内置JM的收藏夹 -->
  <div v-if="isJm" class="h-full flex flex-col gap-2">
    <div v-if="store.getFavoriteResult !== undefined" class="flex box-border px-2 pt-2">
      <n-select
        v-model:value="folderIdSelected"
        :options="folderOptions"
        :show-checkmark="false"
        size="small"
        @update-value="getFavourite($event, 1, sortSelected)" />
      <n-select
        v-model:value="sortSelected"
        :options="sortOptions"
        :show-checkmark="false"
        size="small"
        @update-value="getFavourite(folderIdSelected, 1, $event)" />
      <download-all-favorite-button />
    </div>

    <div v-if="store.getFavoriteResult !== undefined" class="flex box-border px-2 gap-2">
      <n-tooltip placement="top" trigger="hover">
        <i18n-t keypath="favorite.deprecated" tag="span" scope="global">
          <template #local>
            <span class="bg-gray-2/30 px-1 rounded">{{ t('tabs.downloaded') }}</span>
          </template>
          <template #update>
            <span class="bg-gray-2/30 px-1 rounded">{{ t('updateComics.button') }}</span>
          </template>
        </i18n-t>
        <template #trigger>
          <n-button disabled class="ml-auto" size="small">{{ t('favorite.updateComics') }}</n-button>
        </template>
      </n-tooltip>
      <n-button size="small" type="primary" secondary @click="syncFavoriteFolder">
        {{ t('favorite.syncButton') }}
      </n-button>
    </div>

    <div v-if="store.getFavoriteResult !== undefined" class="flex flex-col gap-row-2 overflow-auto box-border px-2">
      <ComicCard
        v-for="comicInFavorite in store.getFavoriteResult?.list"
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
      class="box-border p-2 pt-0 mt-auto"
      :page-count="favoritePageCount"
      :page="pageSelected"
      @update:page="getFavourite(folderIdSelected, $event, sortSelected)" />
  </div>

  <!-- 自定义漫画源的本地收藏 -->
  <div v-else class="h-full flex flex-col">
    <div class="box-border px-2 pt-2">
      <source-switcher />
    </div>

    <n-empty
      v-if="sourceStore.browseSource === undefined"
      class="p-4"
      :description="t('favorite.emptyNoSource')" />
    <n-empty
      v-else-if="sourceFavorites.length === 0"
      class="p-4"
      :description="t('favorite.emptyNoFavorites')" />
    <div v-else class="flex flex-col gap-row-2 overflow-auto box-border px-2 pt-2">
      <SourceComicCard
        v-for="summary in sourceFavorites.map(favoriteToSummary)"
        :key="summary.id"
        :source="sourceStore.browseSource"
        :comic="summary" />
    </div>
  </div>
</template>
