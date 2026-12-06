<script setup lang="ts">
import { getVersion } from '@tauri-apps/api/app'
import { ref, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { NA, NDialog, NModal } from 'naive-ui'
import { registerAgentDialog } from '../agent/dialogRegistry.ts'
import icon from '../../src-tauri/icons/128x128.png'

const { t } = useI18n()

const showing = defineModel<boolean>('showing', { required: true })
// 注册给本地API，让自动化工具能读取/开关这个对话框
registerAgentDialog('about', showing)
const version = ref('')

onMounted(async () => {
  version.value = await getVersion()
})
</script>

<template>
  <n-modal v-model:show="showing">
    <n-dialog :showIcon="false" @close="showing = false">
      <div class="flex flex-col items-center gap-row-6">
        <img :src="icon" alt="icon" class="w-32 h-32" />
        <div class="font-bold text-lg">漫畫下載器</div>
        <div class="text-center text-gray-400 text-xs">
          <i18n-t keypath="about.help" tag="div" scope="global">
            <template #github>
              <n-a href="https://github.com/ziyu4huang/jmcomic-downloader" target="_blank">GitHub</n-a>
            </template>
          </i18n-t>
          <div class="mt-1">{{ t('about.support') }}</div>
        </div>
        <div class="flex flex-col w-full gap-row-3 px-6">
          <div class="flex items-center justify-between py-2 px-4 bg-gray-100 rounded-lg">
            <span class="text-gray-500">{{ t('about.version') }}</span>
            <div class="font-medium">v{{ version }}</div>
          </div>
          <div class="flex items-center justify-between py-2 px-4 bg-gray-100 rounded-lg">
            <span class="text-gray-500">{{ t('about.repo') }}</span>
            <n-a href="https://github.com/ziyu4huang/jmcomic-downloader" target="_blank">GitHub</n-a>
          </div>
          <div class="flex items-center justify-between py-2 px-4 bg-gray-100 rounded-lg">
            <span class="text-gray-500">{{ t('about.issues') }}</span>
            <n-a href="https://github.com/ziyu4huang/jmcomic-downloader/issues" target="_blank">GitHub Issues</n-a>
          </div>
        </div>
        <div class="flex flex-col text-xs items-center text-gray-400">
          <i18n-t keypath="about.basedOn" tag="div" scope="global">
            <template #repo>
              <n-a href="https://github.com/lanyeeee/jmcomic-downloader" target="_blank">lanyeeee/jmcomic-downloader</n-a>
            </template>
            <template #author>
              <n-a href="https://github.com/lanyeeee" target="_blank">lanyeeee</n-a>
            </template>
          </i18n-t>
          <i18n-t keypath="about.modification" tag="div" scope="global">
            <template #author>
              <n-a href="https://github.com/ziyu4huang" target="_blank">ziyu4huang</n-a>
            </template>
            <template #license>
              <n-a href="https://github.com/ziyu4huang/jmcomic-downloader/blob/main/LICENSE" target="_blank">
                MIT License
              </n-a>
            </template>
          </i18n-t>
        </div>
      </div>
    </n-dialog>
  </n-modal>
</template>
