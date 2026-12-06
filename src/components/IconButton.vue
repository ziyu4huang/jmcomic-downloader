<script setup lang="ts">
defineProps<{
  title?: string
  onClick?: (e: MouseEvent) => void
}>()
</script>

<template>
  <!-- 真实的button: 读屏与自动化工具才能确定性地点到 -->
  <button
    type="button"
    :title="title"
    @click="onClick"
    class="cursor-pointer p-1 rounded-lg border-0 bg-transparent flex items-center justify-between text-gray-6 hover:bg-orange hover:text-white active:bg-orange-5 active:text-white">
    <slot />
  </button>
</template>
