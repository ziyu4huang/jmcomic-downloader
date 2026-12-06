<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { NCard, NSpin, useMessage } from 'naive-ui'
import { PhStar } from '@phosphor-icons/vue'
import { NIcon } from 'naive-ui'
import IconButton from '../../../components/IconButton.vue'
import { useSourceStore } from '../../../source/sourceStore.ts'
import type { Source, SourceComicSummary } from '../../../source/types.ts'

const { t } = useI18n()

const props = defineProps<{
  source: Source
  comic: SourceComicSummary
}>()

const sourceStore = useSourceStore()

const message = useMessage()

const cover = ref<string>()
const picking = ref<boolean>(false)
/** 收藏操作进行中，防止连点 */
const favoriting = ref<boolean>(false)

const placeholderLetter = computed(() => props.comic.title.slice(0, 1) || '漫')

const favorited = computed(() => sourceStore.isFavorite(props.source.id, props.comic.id))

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

async function toggleFavorite() {
  if (favoriting.value) {
    return
  }

  favoriting.value = true
  try {
    if (favorited.value) {
      await sourceStore.removeFavorite(props.source.id, props.comic.id)
      message.success(t('sourcePane.card.unfavorited'))
    } else {
      await sourceStore.addFavorite(props.source, props.comic)
      message.success(t('sourcePane.card.favorited'))
    }
  } finally {
    favoriting.value = false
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
            <!-- 用真正的button而不是带点击的span: 键盘可以聚焦，读屏和自动化工具也能识别成按钮 -->
            <button
              type="button"
              class="comic-card-title"
              :title="comic.title"
              :aria-label="t('comicCard.openComic', { title: comic.title })"
              @click="pickComic">
              {{ comic.title }}
            </button>
            <span v-if="comic.author" class="text-red">{{ t('common.author', { author: comic.author }) }}</span>
            <span v-if="comic.status" class="text-gray">{{ t('common.status', { status: comic.status }) }}</span>
            <span v-if="comic.tags?.length" class="text-gray line-clamp-1" :title="comic.tags.join('、')">
              {{ t('common.tags', { tags: comic.tags.join('、') }) }}
            </span>
            <span v-if="comic.intro" class="text-gray line-clamp-2" :title="comic.intro">{{ comic.intro }}</span>
          </div>
        </div>
        <IconButton
          class="flex-shrink-0 self-start"
          :title="favorited ? t('sourcePane.card.unfavorite') : t('sourcePane.card.favorite')"
          @click="toggleFavorite">
          <n-icon :size="24" :color="favorited ? 'rgb(250, 173, 20)' : undefined">
            <PhStar :weight="favorited ? 'fill' : 'regular'" />
          </n-icon>
        </IconButton>
      </div>
      <!-- 打开详情要请求来源站点的接口，需要几秒钟，明确显示出来 -->
      <div
        v-if="picking"
        class="absolute inset-0 z-1 flex items-center justify-center gap-2 bg-white/60 dark:bg-black/50 select-none">
        <n-spin :size="18" />
        <span>{{ t('sourcePane.card.picking') }}</span>
      </div>
    </div>
  </n-card>
</template>

<style scoped>
/* 卡片标题看起来像文字，实际是可聚焦的按钮 */
.comic-card-title {
  @apply font-bold text-lg line-clamp-2 cursor-pointer transition-colors duration-200 hover:text-blue-5;
  @apply bg-transparent border-0 p-0 text-left text-inherit font-inherit;
}
</style>
