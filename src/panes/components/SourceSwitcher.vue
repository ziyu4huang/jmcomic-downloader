<script setup lang="ts">
/**
 * 浏览分页(搜索/每周必看/收藏夹)共用的漫画源切换器
 * `jm`代表内置JM，其余为自定义漫画源；切换后清空上一个漫画源的结果
 */
import { computed, h } from 'vue'
import { useI18n } from 'vue-i18n'
import { NSelect } from 'naive-ui'
import { useSourceStore, JM_NATIVE_SOURCE_ID } from '../../source/sourceStore.ts'
import { builtinId } from '../../source/builtinSources.ts'

const { t } = useI18n()

const sourceStore = useSourceStore()

/** 包子漫画(全年龄内容)排第一，既有的内置JM放到最后 */
const options = computed(() => {
  const baozimh = sourceStore.enabledSources.find((source) => source.id === builtinId('baozimh'))
  const others = sourceStore.enabledSources.filter((source) => source.id !== builtinId('baozimh'))
  return [
    ...(baozimh === undefined ? [] : [{ label: baozimh.name, value: baozimh.id }]),
    ...others.map((source) => ({ label: source.name, value: source.id })),
    { label: '禁漫天堂', value: JM_NATIVE_SOURCE_ID },
  ]
})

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
    class="w-44 flex-shrink-0"
    :value="sourceStore.browseSourceId"
    :options="options"
    :placeholder="t('sourcePicker.placeholder')"
    :aria-label="t('sourcePicker.aria')"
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
