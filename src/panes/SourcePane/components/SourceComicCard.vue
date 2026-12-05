<script setup lang="ts">
import { computed, ref } from 'vue'
import { NCard, NSpin, useMessage } from 'naive-ui'
import { useSourceStore } from '../../../source/sourceStore.ts'
import type { Source, SourceComicSummary } from '../../../source/types.ts'

const props = defineProps<{
  source: Source
  comic: SourceComicSummary
}>()

const sourceStore = useSourceStore()

const message = useMessage()

const cover = ref<string>()
const picking = ref<boolean>(false)

const placeholderLetter = computed(() => props.comic.title.slice(0, 1) || '漫')

async function loadCover() {
  if (props.comic.cover === undefined) {
    return
  }
  cover.value = await sourceStore.coverDataUrl(props.source, {
    url: props.comic.cover,
    headers: props.comic.coverHeaders ?? {},
  })
}
void loadCover()

async function pickComic() {
  if (picking.value) {
    return
  }

  picking.value = true
  try {
    const outcome = await sourceStore.pickComic(props.source, props.comic)
    if (!outcome.ok) {
      message.error(outcome.error)
    }
  } finally {
    picking.value = false
  }
}
</script>

<template>
  <n-card content-style="padding: 0.25rem;" hoverable>
    <div class="relative">
      <div class="flex" :class="picking ? 'opacity-50' : ''">
        <!-- 封面由后端代为下载(来源站点多有防盗链)，拿到之前先显示占位 -->
        <div
          v-if="cover === undefined"
          class="w-24 h-32 mr-4 flex-shrink-0 bg-gray-2 flex items-center justify-center text-gray-4 text-2xl select-none">
          {{ placeholderLetter }}
        </div>
        <img
          v-else
          class="w-24 object-cover mr-4 cursor-pointer transition-transform duration-200 hover:scale-106 flex-shrink-0"
          :src="cover"
          alt=""
          referrerpolicy="no-referrer"
          @click="pickComic" />
        <div class="flex flex-col w-full justify-between min-w-0">
          <div class="flex flex-col">
            <span
              class="font-bold text-lg line-clamp-2 cursor-pointer transition-colors duration-200 hover:text-blue-5"
              :title="comic.title"
              @click="pickComic">
              {{ comic.title }}
            </span>
            <span v-if="comic.author" class="text-red">作者：{{ comic.author }}</span>
            <span v-if="comic.status" class="text-gray">状态：{{ comic.status }}</span>
            <span v-if="comic.intro" class="text-gray line-clamp-2" :title="comic.intro">{{ comic.intro }}</span>
          </div>
        </div>
      </div>
      <!-- 打开详情要请求来源站点的接口，需要几秒钟，明确显示出来 -->
      <div
        v-if="picking"
        class="absolute inset-0 z-1 flex items-center justify-center gap-2 bg-white/60 dark:bg-black/50 select-none">
        <n-spin :size="18" />
        <span>正在打开漫画详情…</span>
      </div>
    </div>
  </n-card>
</template>
