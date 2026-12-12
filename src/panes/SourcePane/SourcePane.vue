<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { NButton, NEmpty, NIcon, NInputGroup, NSelect, useMessage } from 'naive-ui'
import { PhClockClockwise, PhGearSix, PhMagnifyingGlass } from '@phosphor-icons/vue'
import FloatLabelInput from '../../components/FloatLabelInput.vue'
import SourceComicCard from './components/SourceComicCard.vue'
import SourceAccountPanel from './components/SourceAccountPanel.vue'
import SourceManagerDialog from '../../dialogs/SourceManagerDialog/SourceManagerDialog.vue'
import { useSourceStore } from '../../source/sourceStore.ts'

const { t } = useI18n()

const sourceStore = useSourceStore()

const message = useMessage()

const searchInput = ref<string>('')
/** 是否已经搜过，用来区分`还没有搜索`与`搜索结果为空` */
const searched = ref<boolean>(false)
/** 当前显示的是哪一次搜索 */
const lastKeyword = ref<string>('')
const lastIsLatest = ref<boolean>(false)
/** 搜索模式: 按关键词或按作者 */
const searchMode = ref<'keyword' | 'author'>('keyword')
const managerShowing = ref<boolean>(false)
/** 当前源的账号/设置内联面板(不依赖弹窗，e-ink上弹窗渲染有兼容问题) */
const accountShowing = ref<boolean>(false)

const sourceOptions = computed(() =>
  sourceStore.enabledSources.map((source) => ({ label: source.name, value: source.id })),
)

const currentMeta = computed(() =>
  sourceStore.currentSource === undefined ? undefined : sourceStore.getMeta(sourceStore.currentSource),
)

const metaError = computed(() =>
  sourceStore.currentSource === undefined ? undefined : sourceStore.getMetaError(sourceStore.currentSource),
)

const modeOptions = computed(() => [
  { label: t('search.mode.keyword'), value: 'keyword' },
  { label: t('search.mode.author'), value: 'author' },
])

// 当前漫画源实现了`latest`时才显示`最新`按钮
const supportsLatest = computed(() => currentMeta.value?.functions.includes('latest') ?? false)
// 当前漫画源实现了`searchAuthor`时才能按作者搜索
const supportsAuthor = computed(() => currentMeta.value?.functions.includes('searchAuthor') ?? false)

// 切换漫画源后清空上一个漫画源的结果
watch(
  () => sourceStore.currentSourceId,
  () => {
    sourceStore.comics = []
    sourceStore.hasMore = false
    searched.value = false
  },
)

async function search(keyword: string, page: number, mode: 'keyword' | 'author', isLatest = false) {
  if (mode === 'author' && !supportsAuthor.value) {
    // 该漫画源的extractor没有实现作者搜索
    const name = sourceStore.currentSource?.name ?? ''
    message.warning(t('search.warn.authorNotSupported', { name }))
    return
  }
  if (!isLatest && keyword === '') {
    message.warning(mode === 'author' ? t('search.warn.enterAuthor') : t('search.warn.enterKeyword'))
    return
  }

  const outcome = isLatest
    ? await sourceStore.latest(page)
    : mode === 'author'
      ? await sourceStore.searchAuthor(keyword, page)
      : await sourceStore.search(keyword, page)
  if (!outcome.ok) {
    message.error(outcome.error)
    return
  }

  searched.value = true
  lastKeyword.value = keyword
  lastIsLatest.value = isLatest
  if (outcome.data.comics.length === 0) {
    message.warning(mode === 'author' ? t('search.warn.noAuthorResult') : t('search.warn.noResult'))
  }
}

function goPage(page: number) {
  void search(lastKeyword.value, page, searchMode.value, lastIsLatest.value)
}

/** 切换搜索模式时立即用当前关键词搜一次 */
function onSearchModeChange(value: string) {
  if (value !== 'keyword' && value !== 'author') {
    return
  }
  searchMode.value = value
  void search(searchInput.value.trim(), 1, value)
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
          :placeholder="t('sourcePicker.placeholder')"
          size="small" />
        <n-select
          class="w-20%"
          v-model:value="searchMode"
          :options="modeOptions"
          :show-checkmark="false"
          size="small"
          :aria-label="t('search.mode.aria')"
          @update:value="onSearchModeChange" />
        <FloatLabelInput
          :label="t('search.inputLabel')"
          size="small"
          v-model:value="searchInput"
          clearable
          @keydown.enter="search(searchInput.trim(), 1, searchMode)" />
        <n-button
          :loading="sourceStore.searching"
          type="primary"
          size="small"
          class="w-15%"
          @click="search(searchInput.trim(), 1, searchMode)">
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
          {{ t('sourcePane.manage') }}
        </n-button>
        <n-button
          v-if="sourceStore.currentSource !== undefined"
          size="small"
          :type="accountShowing ? 'primary' : 'default'"
          @click="accountShowing = !accountShowing">
          {{ t('sourcePane.account.toggle') }}
        </n-button>
        <n-button
          v-if="supportsLatest"
          size="small"
          secondary
          :loading="sourceStore.searching"
          @click="search('', 1, searchMode, true)">
          <template #icon>
            <n-icon size="18">
              <PhClockClockwise />
            </n-icon>
          </template>
          {{ t('sourcePane.latest') }}
        </n-button>
        <span v-if="metaError !== undefined" class="text-red text-sm line-clamp-1" :title="metaError">
          {{ t('sourcePane.metaError', { error: metaError }) }}
        </span>
      </div>
    </div>

    <!-- 当前源的账号/设置面板: Komiic填邮箱密码解除每日配额，其他源同理 -->
    <SourceAccountPanel
      v-if="accountShowing && sourceStore.currentSource !== undefined"
      class="mx-2"
      :key="sourceStore.currentSource.id"
      :source="sourceStore.currentSource" />

    <n-empty v-if="sourceOptions.length === 0" class="p-4" :description="t('sourcePane.emptyNoEnabled')" />
    <div
      v-else-if="sourceStore.comics.length > 0 && sourceStore.currentSource !== undefined"
      class="flex flex-col gap-row-2 overflow-auto box-border px-2">
      <SourceComicCard
        v-for="comic in sourceStore.comics"
        :key="comic.id"
        :source="sourceStore.currentSource"
        :comic="comic" />
    </div>
    <n-empty v-else-if="searched" class="p-4" :description="t('search.warn.noResult')" />

    <div
      v-if="searched && (sourceStore.searchPage > 1 || sourceStore.hasMore)"
      class="flex justify-center items-center gap-2 box-border p-2 mt-auto">
      <n-button
        size="small"
        :disabled="sourceStore.searchPage <= 1 || sourceStore.searching"
        @click="goPage(sourceStore.searchPage - 1)">
        {{ t('common.prevPage') }}
      </n-button>
      <span>{{ t('common.page', { page: sourceStore.searchPage }) }}</span>
      <n-button
        size="small"
        :disabled="!sourceStore.hasMore || sourceStore.searching"
        @click="goPage(sourceStore.searchPage + 1)">
        {{ t('common.nextPage') }}
      </n-button>
    </div>

    <SourceManagerDialog v-model:showing="managerShowing" />
  </div>
</template>
