<script setup lang="ts">
/**
 * 浏览分页(搜索/每周必看/收藏夹)共用的漫画源切换器
 * `jm`代表内置JM，其余为自定义漫画源；切换后清空上一个漫画源的结果
 */
import { computed, h } from 'vue'
import { NSelect } from 'naive-ui'
import { useSourceStore, JM_NATIVE_SOURCE_ID } from '../../source/sourceStore.ts'

const sourceStore = useSourceStore()

const options = computed(() => [
  { label: '禁漫天堂', value: JM_NATIVE_SOURCE_ID },
  ...sourceStore.enabledSources.map((source) => ({ label: source.name, value: source.id })),
])

function onChange(value: string) {
  sourceStore.browseSourceId = value
  sourceStore.clearBrowseResults()
}

/**
 * 选项的标签渲染成真正的button
 * naive-ui的选项本身是div，读屏和自动化工具只能读到文字、点不动；
 * 换成button后点击会冒泡到选项上，键盘也能用
 */
const renderLabel = (option: { label?: string }) =>
  h('button', { type: 'button', class: 'select-option-label' }, option.label ?? '')
</script>

<template>
  <n-select
    class="w-40%"
    :value="sourceStore.browseSourceId"
    :options="options"
    placeholder="选择漫画源"
    aria-label="漫画源"
    size="small"
    :show-checkmark="false"
    :render-label="renderLabel"
    @update:value="onChange" />
</template>

<style scoped>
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
