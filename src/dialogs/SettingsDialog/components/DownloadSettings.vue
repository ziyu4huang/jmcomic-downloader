<script setup lang="ts">
import { ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useStore } from '../../../store.ts'
import { NCheckbox, NInput, NRadio, NRadioGroup, NTooltip, useMessage } from 'naive-ui'

const { t } = useI18n()

const store = useStore()

const message = useMessage()

const dirFmt = ref<string>(store.config?.dirFmt ?? '')

watch([() => store.config?.apiDomainMode, () => store.config?.customApiDomain], () => {
  message.warning(t('settings.download.intervalWarning'))
})
</script>

<template>
  <div v-if="store.config !== undefined" class="flex flex-col">
    <span class="font-bold mt-2">{{ t('settings.download.format') }}</span>
    <n-radio-group v-model:value="store.config.downloadFormat">
      <n-tooltip placement="top" trigger="hover">
        <template #trigger>
          <n-radio value="Jpeg">jpg</n-radio>
        </template>
        <span class="whitespace-pre-line">{{ t('settings.download.jpgTip') }}</span>
      </n-tooltip>
      <n-tooltip placement="top" trigger="hover">
        <template #trigger>
          <n-radio value="Png">png</n-radio>
        </template>
        <span class="whitespace-pre-line">{{ t('settings.download.pngTip') }}</span>
      </n-tooltip>
      <n-tooltip placement="top" trigger="hover">
        <template #trigger>
          <n-radio value="Webp">webp</n-radio>
        </template>
        <span class="whitespace-pre-line">{{ t('settings.download.webpTip') }}</span>
      </n-tooltip>
    </n-radio-group>

    <span class="font-bold mt-2">{{ t('settings.download.dirFmt') }}</span>
    <n-tooltip placement="top" trigger="hover" :width="550">
      <div>{{ t('settings.download.dirFmtTip.slash') }}</div>
      <div class="text-orange">{{ t('settings.download.dirFmtTip.twoLevels') }}</div>
      <div class="font-semibold mt-2">{{ t('settings.download.dirFmtTip.fields') }}</div>
      <div class="grid grid-cols-2">
        <div>
          <span class="rounded bg-gray-500 px-1">comic_id</span>
          <span class="ml-2">{{ t('settings.download.dirFmtTip.fieldComicId') }}</span>
        </div>
        <div>
          <span class="rounded bg-gray-500 px-1">chapter_id</span>
          <span class="ml-2">{{ t('settings.download.dirFmtTip.fieldChapterId') }}</span>
        </div>
        <div>
          <span class="rounded bg-gray-500 px-1">comic_title</span>
          <span class="ml-2">{{ t('settings.download.dirFmtTip.fieldComicTitle') }}</span>
        </div>
        <div>
          <span class="rounded bg-gray-500 px-1">chapter_title</span>
          <span class="ml-2">{{ t('settings.download.dirFmtTip.fieldChapterTitle') }}</span>
        </div>
        <div>
          <span class="rounded bg-gray-500 px-1">author</span>
          <span class="ml-2">{{ t('settings.download.dirFmtTip.fieldAuthor') }}</span>
        </div>
        <div>
          <span class="rounded bg-gray-500 px-1">order</span>
          <span class="ml-2">{{ t('settings.download.dirFmtTip.fieldOrder') }}</span>
        </div>
      </div>
      <div class="font-semibold mt-2">{{ t('settings.download.dirFmtTip.example') }}</div>
      <div class="bg-gray-200 rounded-md p-1 text-black w-fit">
        {author}/[{author}] {comic_title}({comic_id})/{order} - {chapter_title}
      </div>
      <div class="font-semibold">{{ t('settings.download.dirFmtTip.exampleResult') }}</div>
      <div class="flex gap-1 text-black">
        <span class="bg-gray-200 rounded-md px-2 w-fit">藤本树, 藤本タツキ</span>
        <span class="rounded bg-gray-500 px-1 text-white">/</span>
        <span class="bg-gray-200 rounded-md px-2 w-fit">[藤本树, 藤本タツキ] 蓦然回首(384524)</span>
        <span class="rounded bg-gray-500 px-1 text-white">/</span>
        <span class="bg-gray-200 rounded-md px-2 w-fit">1 - 第1话</span>
      </div>
      <template #trigger>
        <n-input
          v-model:value="dirFmt"
          size="small"
          @blur="store.config.dirFmt = dirFmt"
          @keydown.enter="store.config.dirFmt = dirFmt" />
      </template>
    </n-tooltip>

    <span class="font-bold mt-2">{{ t('settings.download.other') }}</span>
    <n-checkbox class="w-fit" v-model:checked="store.config.shouldDownloadCover">
      {{ t('settings.download.downloadCover') }}
    </n-checkbox>
  </div>
</template>
