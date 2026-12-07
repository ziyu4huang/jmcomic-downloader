<script setup lang="ts">
import { computed } from 'vue'
import { NSpin } from 'naive-ui'
import { commands } from '../bindings.ts'
import { useReaderStore } from './readerStore.ts'

const props = defineProps<{
  /** 页面下标 */
  pageIndex: number
}>()

const store = useReaderStore()

/** 文件夹/CBZ的协议URL立即可用；PDF要等渲染出blob URL，之前显示转圈 */
const url = computed(() => store.pageUrl(props.pageIndex))

/** 加载完把原始尺寸回填给store，跨页配对与fit会自动重排 */
function onLoad(event: Event): void {
  const image = event.target as HTMLImageElement
  store.setPageDim(props.pageIndex, { width: image.naturalWidth, height: image.naturalHeight })
}

/** 载入失败进日志管线，自动化工具用`/api/logs?q=阅读器`就能发现协议或文件问题 */
function onError(): void {
  void commands.sourceLog('reader', 'error', `页面图片载入失败: pageIndex=${props.pageIndex}`)
}
</script>

<template>
  <div v-if="url === undefined" class="page-loading">
    <n-spin size="small" />
  </div>
  <img v-else class="page-img" :src="url" alt="" draggable="false" @load="onLoad" @error="onError" />
</template>

<style scoped>
.page-img {
  width: 100%;
  height: 100%;
  object-fit: contain;
  user-select: none;
}

.page-loading {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  background: linear-gradient(135deg, #efece3, #e2ded1);
}
</style>
