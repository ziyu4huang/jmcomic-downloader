<script setup lang="ts">
/**
 * 浏览分页(搜索/每周必看/收藏夹)共用的漫画源切换器
 * `jm`代表内置JM，其余为自定义漫画源；切换后清空上一个漫画源的结果
 */
import { computed } from 'vue'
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
</script>

<template>
  <n-select
    class="w-40%"
    :value="sourceStore.browseSourceId"
    :options="options"
    placeholder="选择漫画源"
    size="small"
    :show-checkmark="false"
    @update:value="onChange" />
</template>
