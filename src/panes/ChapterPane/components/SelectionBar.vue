<script setup lang="ts">
/**
 * 章节面板的选择栏: 全选/反选/清除都用看得见的按钮(触屏没有右键)，
 * 右侧留给各面板放自己的东西(翻页/说明)
 */
import { useI18n } from 'vue-i18n'
import { NButton } from 'naive-ui'

defineProps<{
  /** 已勾选的章节数 */
  count: number
  /** 全选/反选作用的范围里有多少章 */
  total: number
}>()

const emit = defineEmits<{
  selectAll: []
  invert: []
  clear: []
}>()

const { t } = useI18n()
</script>

<template>
  <div class="pane-toolbar pane-toolbar--tight">
    <n-button size="tiny" secondary :disabled="total === 0" :title="t('selectionBar.selectAllHint', { count: total })" @click="emit('selectAll')">
      {{ t('checkboxMenu.selectAll') }}
    </n-button>
    <n-button size="tiny" secondary :disabled="total === 0" @click="emit('invert')">{{ t('checkboxMenu.invert') }}</n-button>
    <n-button size="tiny" secondary :disabled="count === 0" @click="emit('clear')">{{ t('checkboxMenu.uncheckAll') }}</n-button>
    <span class="text-sm select-none" :class="count > 0 ? 'text-primary' : 'text-gray'">
      {{ t('chapter.selectedCount', { count }) }}
    </span>
    <div class="ml-auto flex items-center gap-2">
      <slot />
    </div>
  </div>
</template>

<style scoped>
.pane-toolbar--tight {
  padding-top: 0;
}
</style>
