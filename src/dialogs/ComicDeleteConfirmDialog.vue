<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { NButton, NDialog, NModal, useMessage } from 'naive-ui'
import { commands } from '../bindings.ts'
import { useStore } from '../store.ts'
import { registerAgentDialog } from '../agent/dialogRegistry.ts'

const { t } = useI18n()

const store = useStore()

const message = useMessage()

const showing = defineModel<boolean>('showing', { required: true })
// 注册给本地API，自动化工具能读取/开关这个确认框
registerAgentDialog('comicDeleteConfirm', showing)

/** 确认删除: 删下载目录+导出目录(后端还会移除它的下载任务)，然后刷新库存清单 */
async function confirmDelete() {
  const comic = store.comicPendingDelete
  if (comic === undefined) {
    showing.value = false
    return
  }

  const result = await commands.deleteDownloadedComic(comic.id)
  if (result.status === 'error') {
    message.error(`${result.error.err_title}: ${result.error.message}`)
    return
  }
  message.success(t('downloaded.deleteDone', { name: comic.name }))
  store.downloadedComics = await commands.getDownloadedComics()
  // 删的是当前打开的漫画时，章节详情里没有内容可看了，回到本地库存
  if (store.pickedComic?.id === comic.id) {
    store.pickedComic = undefined
    store.currentTabName = 'downloaded'
  }
  store.comicPendingDelete = undefined
  showing.value = false
}
</script>

<template>
  <n-modal v-model:show="showing">
    <n-dialog :show-icon="false" :title="t('downloaded.deleteConfirmTitle')" @close="showing = false">
      <p v-if="store.comicPendingDelete !== undefined" class="text-sm leading-6">
        {{
          t('downloaded.deleteConfirmBody', {
            name: store.comicPendingDelete.name,
            total: store.comicPendingDelete.chapterInfos.length,
          })
        }}
      </p>
      <template #action>
        <n-button @click="showing = false">{{ t('common.cancel') }}</n-button>
        <n-button type="error" @click="confirmDelete">{{ t('downloaded.deleteConfirm') }}</n-button>
      </template>
    </n-dialog>
  </n-modal>
</template>
