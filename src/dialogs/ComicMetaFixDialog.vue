<script setup lang="ts">
/**
 * 修正本地库存漫画的元数据(标题/作者/标签/简介)
 * 来自自定义漫画源的漫画还可以从来源重新获取一遍，并用来源的新封面替换本地封面
 */
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { openUrl } from '@tauri-apps/plugin-opener'
import { NButton, NDialog, NInput, NModal, NSelect, useMessage } from 'naive-ui'
import { commands } from '../bindings.ts'
import type { Comic, SourceImage } from '../bindings.ts'
import { useSourceStore } from '../source/sourceStore.ts'
import { registerAgentDialog } from '../agent/dialogRegistry.ts'
import { useSourceCover } from '../source/useSourceCover.ts'

const { t } = useI18n()

const props = defineProps<{
  /** 要修正的已下载漫画 */
  comic: Comic
}>()

const showing = defineModel<boolean>('showing', { required: true })
// 注册给本地API，让自动化工具能读取/开关这个对话框
registerAgentDialog('comicMetaFix', showing)

const sourceStore = useSourceStore()
const message = useMessage()

const titleInput = ref<string>('')
const authorInput = ref<string>('')
const tagsInput = ref<string>('')
const descriptionInput = ref<string>('')
/** 保存时要不要用来源的新封面替换本地封面 */
const updateCover = ref<boolean>(false)
/** 新封面(从来源获取元数据时拿到) */
const newCover = ref<SourceImage>()
/** 预览新封面用的data url */
const newCoverSrc = ref<string>()
const saving = ref<boolean>(false)
const refreshing = ref<boolean>(false)

/** 漫画所属的自定义漫画源(内置JM没有可重新获取的来源详情) */
const origin = computed(() =>
  props.comic.source === undefined || props.comic.source === null
    ? undefined
    : sourceStore.findSource(props.comic.source.sourceId),
)
/** 来源存在且启用时才能从来源重新获取 */
const canRefresh = computed(() => origin.value?.enabled ?? false)

/** 内置JM的网页域名，漫画页是/album/漫画ID(与封面一样由漫画ID推出) */
const JM_WEB_DOMAIN = '18comic.vip'

/** 漫画在来源站点上的网页地址，`修正元数据`的对话框里会显示这个链接 */
const originUrl = ref<string>()

/** 内置JM的链接由漫画ID直接拼出；自定义漫画源问extractor要(实现了`comicUrl()`才有) */
async function resolveOriginUrl() {
  originUrl.value = undefined
  // 记下是哪本漫画，等待期间换了漫画(或对话框关掉)就丢弃结果
  const comicId = props.comic.id
  const sourceInfo = props.comic.source
  if (sourceInfo === undefined || sourceInfo === null) {
    originUrl.value = `https://${JM_WEB_DOMAIN}/album/${props.comic.id}`
    return
  }
  const source = origin.value
  if (source === undefined || !source.enabled) {
    return
  }
  if (!sourceStore.getMeta(source).functions.includes('comicUrl')) {
    return
  }
  const url = await sourceStore.comicUrlOn(source, sourceInfo.comicId)
  if (showing.value && props.comic.id === comicId) {
    originUrl.value = url
  }
}

/** 用系统默认浏览器打开来源页面，不占用app自己的窗口 */
async function openInBrowser() {
  if (originUrl.value === undefined) {
    return
  }
  try {
    await openUrl(originUrl.value)
  } catch (error) {
    console.error(error)
    message.error(t('chapter.metaFix.openFailed'))
  }
}

const sourceCover = useSourceCover(computed(() => props.comic))
const currentCover = computed(() =>
  sourceCover.value ??
  // 内置JM的封面地址由漫画ID推出
  (props.comic.source == null
    ? `https://cdn-msp3.18comic.vip/media/albums/${props.comic.id}_3x4.jpg`
    : undefined),
)

/** 表单的初值来自当前漫画；每次打开都重置一遍，对话框开着时换了漫画也要重置(读屏工具能点到对话框后面的按钮) */
watch(
  [showing, () => props.comic.id],
  ([value]) => {
    if (!value) {
      return
    }
    titleInput.value = props.comic.name
    authorInput.value = props.comic.author.join(', ')
    tagsInput.value = props.comic.tags.join(', ')
    descriptionInput.value = props.comic.description
    updateCover.value = false
    newCover.value = undefined
    newCoverSrc.value = undefined
    void resolveOriginUrl()
  },
  { immediate: true },
)

/** 逗号分隔的文本拆成去掉空白项的数组 */
function splitValues(text: string): string[] {
  return text
    .split(/[,，、]/)
    .map((item) => item.trim())
    .filter((item) => item !== '')
}

/** 从来源重新获取一遍元数据，填进表单(封面在保存时一并替换) */
async function refreshFromSource() {
  const source = origin.value
  const sourceInfo = props.comic.source
  if (source === undefined || sourceInfo === null || sourceInfo === undefined) {
    return
  }

  refreshing.value = true
  try {
    const outcome = await sourceStore.loadComic(source, sourceInfo.comicId)
    if (!outcome.ok) {
      message.error(outcome.error)
      return
    }
    titleInput.value = outcome.data.title
    authorInput.value = outcome.data.author ?? ''
    tagsInput.value = (outcome.data.tags ?? []).join(', ')
    descriptionInput.value = outcome.data.intro ?? ''
    if (outcome.data.cover !== undefined) {
      newCover.value = { url: outcome.data.cover, headers: outcome.data.coverHeaders ?? {} }
      updateCover.value = true
      const result = await commands.sourceCoverDataUrl(source.id, newCover.value)
      if (result.status === 'error') {
        console.error(result.error)
        newCoverSrc.value = undefined
      } else {
        newCoverSrc.value = result.data ?? undefined
      }
    }
    message.success(t('chapter.metaFix.refreshed'))
  } finally {
    refreshing.value = false
  }
}

async function save() {
  if (saving.value) {
    return
  }

  saving.value = true
  try {
    const outcome = await sourceStore.fixPickedComicMeta({
      title: titleInput.value.trim(),
      author: splitValues(authorInput.value).join(', '),
      tags: splitValues(tagsInput.value),
      intro: descriptionInput.value.trim(),
      cover: updateCover.value ? (newCover.value ?? null) : null,
    })
    if (!outcome.ok) {
      message.error(outcome.error)
      return
    }
    message.success(t('chapter.metaFix.saved'))
    showing.value = false
  } finally {
    saving.value = false
  }
}

/** 封面下拉的选项(更新/保留) */
const coverOptions = computed(() => [
  { label: t('chapter.metaFix.coverUpdate'), value: 'update' },
  { label: t('chapter.metaFix.coverKeep'), value: 'keep' },
])
const coverSelectValue = computed({
  get: () => (updateCover.value ? 'update' : 'keep'),
  set: (value: string) => {
    updateCover.value = value === 'update' && newCover.value !== undefined
  },
})
</script>

<template>
  <n-modal v-model:show="showing">
    <n-dialog
      class="w-140!"
      :show-icon="false"
      :title="t('chapter.metaFix.title')"
      content-style=""
      @close="showing = false">
      <div class="flex flex-col gap-row-3">
        <p v-if="comic.comicDownloadDir != null" class="text-gray text-sm">
          {{ t('chapter.metaFix.hint', { dir: comic.comicDownloadDir.split('/').pop() }) }}
        </p>

        <div class="flex gap-4">
          <div class="w-24 flex-shrink-0 flex flex-col items-center gap-1">
            <img
              v-if="newCoverSrc !== undefined"
              class="w-24 object-cover"
              :src="newCoverSrc"
              :alt="t('chapter.metaFix.newCover')" />
            <img
              v-else-if="currentCover !== undefined"
              class="w-24 object-cover"
              :src="currentCover"
              :alt="t('chapter.metaFix.currentCover')" />
            <div v-else class="w-24 h-32 bg-gray-2" />
            <span class="text-gray text-xs">
              {{ newCoverSrc !== undefined ? t('chapter.metaFix.newCover') : t('chapter.metaFix.currentCover') }}
            </span>
          </div>

          <div class="flex flex-col gap-row-2 w-full">
            <!-- 来源站点的网页地址，点击用系统浏览器打开 -->
            <a
              v-if="originUrl !== undefined"
              class="text-blue-500 text-sm w-fit cursor-pointer hover:underline"
              :href="originUrl"
              :title="originUrl"
              @click.prevent="openInBrowser">
              {{ t('chapter.metaFix.openSourceUrl') }}
            </a>
            <n-button v-if="canRefresh" size="small" secondary :loading="refreshing" @click="refreshFromSource">
              {{ t('chapter.metaFix.refreshFromSource') }}
            </n-button>
            <p v-else-if="comic.source != null" class="text-gray text-xs">
              {{ t('chapter.metaFix.refreshUnavailable', { name: comic.source.sourceName }) }}
            </p>

            <n-input
              v-model:value="titleInput"
              :placeholder="t('chapter.metaFix.titlePlaceholder')"
              size="small"
              :aria-label="t('chapter.metaFix.titlePlaceholder')" />
            <n-input
              v-model:value="authorInput"
              :placeholder="t('chapter.metaFix.authorPlaceholder')"
              size="small"
              :aria-label="t('chapter.metaFix.authorPlaceholder')" />
            <n-input
              v-model:value="tagsInput"
              :placeholder="t('chapter.metaFix.tagsPlaceholder')"
              size="small"
              :aria-label="t('chapter.metaFix.tagsPlaceholder')" />
            <n-input
              v-model:value="descriptionInput"
              type="textarea"
              :placeholder="t('chapter.metaFix.introPlaceholder')"
              size="small"
              :autosize="{ minRows: 2, maxRows: 5 }"
              :aria-label="t('chapter.metaFix.introPlaceholder')" />

            <n-select
              v-if="newCover !== undefined"
              v-model:value="coverSelectValue"
              :options="coverOptions"
              :show-checkmark="false"
              size="small"
              aria-label="Cover" />
          </div>
        </div>

        <div class="flex justify-end gap-2">
          <n-button size="small" @click="showing = false">{{ t('common.cancel') }}</n-button>
          <n-button size="small" type="primary" :loading="saving" @click="save">{{ t('common.save') }}</n-button>
        </div>
      </div>
    </n-dialog>
  </n-modal>
</template>
