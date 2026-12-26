<script setup lang="ts">
/**
 * 章节面板的工具栏(下载/导出两个面板共用，只渲染一份):
 * 面板切换 + 排序 + 过滤 + 类型 + 刷新；右侧`actions`插槽放当前面板专属的按钮
 */
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { NButton, NCheckbox, NIcon, NRadioButton, NRadioGroup, NSelect } from 'naive-ui'
import type { SelectOption } from 'naive-ui'
import { PhArrowsClockwise } from '@phosphor-icons/vue'
import { useStore } from '../../../store.ts'
import { CHAPTER_SORT_MODES, useChapterOrdering, type ChapterPaneMode } from '../chapterOrdering.ts'

const { t } = useI18n()

const store = useStore()

const mode = defineModel<ChapterPaneMode>('mode', { required: true })

defineEmits<{
  reload: []
}>()

const chapterInfos = computed(() => store.pickedComic?.chapterInfos ?? [])
// 章节排序/过滤(下载与导出面板共用同一份设置)，下载/导出顺序与列表显示顺序一致
const { sortMode, filterAbnormal, chapterType, abnormalCount, episodeCount, volumeCount, filterReliable } =
  useChapterOrdering(chapterInfos)
const sortOptions = computed<SelectOption[]>(() =>
  CHAPTER_SORT_MODES.map((value) => ({ label: t(`chapter.sort.${value}`), value })),
)
</script>

<template>
  <div class="pane-toolbar pane-toolbar--tight">
    <n-radio-group v-model:value="mode" size="small" :aria-label="t('chapter.mode.label')">
      <n-radio-button value="download">{{ t('chapter.mode.download') }}</n-radio-button>
      <n-radio-button value="export">{{ t('chapter.mode.export') }}</n-radio-button>
    </n-radio-group>
    <n-select
      v-model:value="sortMode"
      class="w-36!"
      size="small"
      :options="sortOptions"
      :aria-label="t('chapter.sort.label')" />
    <n-checkbox v-model:checked="filterAbnormal" size="small">
      {{ t('chapter.filterNormal') }}
    </n-checkbox>
    <!-- 类型切换: 单行本(第N卷)与连载话(第N話)混排的漫画才显示 -->
    <n-radio-group
      v-if="volumeCount > 0"
      v-model:value="chapterType"
      size="small"
      :aria-label="t('chapter.type.label')">
      <n-radio-button value="all">{{ t('chapter.type.all') }}({{ episodeCount + volumeCount }})</n-radio-button>
      <n-radio-button value="episode">{{ t('chapter.type.episode') }}({{ episodeCount }})</n-radio-button>
      <n-radio-button value="volume">{{ t('chapter.type.volume') }}({{ volumeCount }})</n-radio-button>
    </n-radio-group>
    <span v-if="!filterReliable" class="text-xs text-gray">{{ t('chapter.sortRuleUnclear') }}</span>
    <span v-else-if="abnormalCount > 0" class="text-xs text-gray">
      {{
        filterAbnormal
          ? t('chapter.abnormalHidden', { count: abnormalCount })
          : t('chapter.abnormalShown', { count: abnormalCount })
      }}
    </span>
    <div class="ml-auto flex items-center gap-1">
      <slot name="actions" />
      <n-button size="small" secondary @click="$emit('reload')">
        <template #icon>
          <n-icon size="16">
            <PhArrowsClockwise />
          </n-icon>
        </template>
        {{ t('chapter.refresh') }}
      </n-button>
    </div>
  </div>
</template>

<style scoped>
.pane-toolbar--tight {
  padding-top: 0;
}
</style>
