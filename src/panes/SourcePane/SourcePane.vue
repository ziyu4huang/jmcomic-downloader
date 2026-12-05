<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { NButton, NEmpty, NIcon, NInputGroup, NSelect, useMessage } from 'naive-ui'
import { PhClockClockwise, PhGearSix, PhMagnifyingGlass } from '@phosphor-icons/vue'
import FloatLabelInput from '../../components/FloatLabelInput.vue'
import SourceComicCard from './components/SourceComicCard.vue'
import SourceManagerDialog from '../../dialogs/SourceManagerDialog/SourceManagerDialog.vue'
import { useSourceStore } from '../../source/sourceStore.ts'

const sourceStore = useSourceStore()

const message = useMessage()

const searchInput = ref<string>('')
/** 是否已经搜过，用来区分`还没有搜索`与`搜索结果为空` */
const searched = ref<boolean>(false)
/** 当前显示的是哪一次搜索 */
const lastKeyword = ref<string>('')
const lastIsLatest = ref<boolean>(false)
const managerShowing = ref<boolean>(false)

const sourceOptions = computed(() =>
  sourceStore.enabledSources.map((source) => ({ label: source.name, value: source.id })),
)

const currentMeta = computed(() =>
  sourceStore.currentSource === undefined ? undefined : sourceStore.getMeta(sourceStore.currentSource),
)

const metaError = computed(() =>
  sourceStore.currentSource === undefined ? undefined : sourceStore.getMetaError(sourceStore.currentSource),
)

// 当前漫画源实现了`latest`时才显示`最新`按钮
const supportsLatest = computed(() => currentMeta.value?.functions.includes('latest') ?? false)

// 切换漫画源后清空上一个漫画源的结果
watch(
  () => sourceStore.currentSourceId,
  () => {
    sourceStore.comics = []
    sourceStore.hasMore = false
    searched.value = false
  },
)

async function search(keyword: string, page: number, isLatest = false) {
  if (!isLatest && keyword === '') {
    message.warning('请输入关键词')
    return
  }

  const outcome = isLatest ? await sourceStore.latest(page) : await sourceStore.search(keyword, page)
  if (!outcome.ok) {
    message.error(outcome.error)
    return
  }

  searched.value = true
  lastKeyword.value = keyword
  lastIsLatest.value = isLatest
  if (outcome.data.comics.length === 0) {
    message.warning('什么都没有搜到，请尝试其他关键词')
  }
}

function goPage(page: number) {
  void search(lastKeyword.value, page, lastIsLatest.value)
}
</script>

<template>
  <div class="h-full flex flex-col gap-2">
    <div class="box-border px-2 pt-2 flex flex-col gap-2">
      <n-input-group>
        <n-select
          class="w-40%"
          v-model:value="sourceStore.currentSourceId"
          :options="sourceOptions"
          placeholder="选择漫画源"
          size="small" />
        <FloatLabelInput
          label="关键词"
          size="small"
          v-model:value="searchInput"
          clearable
          @keydown.enter="search(searchInput.trim(), 1)" />
        <n-button
          :loading="sourceStore.searching"
          type="primary"
          size="small"
          class="w-15%"
          @click="search(searchInput.trim(), 1)">
          <template #icon>
            <n-icon size="22">
              <PhMagnifyingGlass />
            </n-icon>
          </template>
        </n-button>
      </n-input-group>
      <div class="flex items-center gap-1">
        <n-button size="small" secondary @click="managerShowing = true">
          <template #icon>
            <n-icon size="18">
              <PhGearSix />
            </n-icon>
          </template>
          漫画源管理
        </n-button>
        <n-button
          v-if="supportsLatest"
          size="small"
          secondary
          :loading="sourceStore.searching"
          @click="search('', 1, true)">
          <template #icon>
            <n-icon size="18">
              <PhClockClockwise />
            </n-icon>
          </template>
          最新
        </n-button>
        <span v-if="metaError !== undefined" class="text-red text-sm line-clamp-1" :title="metaError">
          extractor加载失败: {{ metaError }}
        </span>
      </div>
    </div>

    <n-empty
      v-if="sourceOptions.length === 0"
      class="p-4"
      description="没有已启用的漫画源，请在`漫画源管理`里启用或添加一个" />
    <div
      v-else-if="sourceStore.comics.length > 0 && sourceStore.currentSource !== undefined"
      class="flex flex-col gap-row-2 overflow-auto box-border px-2">
      <SourceComicCard
        v-for="comic in sourceStore.comics"
        :key="comic.id"
        :source="sourceStore.currentSource"
        :comic="comic" />
    </div>
    <n-empty v-else-if="searched" class="p-4" description="什么都没有搜到，请尝试其他关键词" />

    <div
      v-if="searched && (sourceStore.searchPage > 1 || sourceStore.hasMore)"
      class="flex justify-center items-center gap-2 box-border p-2 mt-auto">
      <n-button
        size="small"
        :disabled="sourceStore.searchPage <= 1 || sourceStore.searching"
        @click="goPage(sourceStore.searchPage - 1)">
        上一页
      </n-button>
      <span>第 {{ sourceStore.searchPage }} 页</span>
      <n-button
        size="small"
        :disabled="!sourceStore.hasMore || sourceStore.searching"
        @click="goPage(sourceStore.searchPage + 1)">
        下一页
      </n-button>
    </div>

    <SourceManagerDialog v-model:showing="managerShowing" />
  </div>
</template>
