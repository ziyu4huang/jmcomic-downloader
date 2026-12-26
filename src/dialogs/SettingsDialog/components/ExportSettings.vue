<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { open } from '@tauri-apps/plugin-dialog'
import { PhFolderOpen } from '@phosphor-icons/vue'
import { commands } from '../../../bindings.ts'
import { useStore } from '../../../store.ts'
import { NButton, NCheckbox, NIcon, NInput, NInputGroup, NInputGroupLabel, NInputNumber, NSelect, NTooltip } from 'naive-ui'

const { t } = useI18n()

const store = useStore()

async function selectExportDir() {
  if (store.config === undefined) {
    return
  }
  const selectedDirPath = await open({ directory: true })
  if (selectedDirPath === null) {
    return
  }
  store.config.exportDir = selectedDirPath
}

async function showExportDirInFileManager() {
  if (store.config === undefined) {
    return
  }
  const result = await commands.showPathInFileManager(store.config.exportDir)
  if (result.status === 'error') {
    console.error(result.error)
  }
}

const exportSkipModeOptions = computed(() => [
  { label: t('settings.export.skipNone'), value: 'None' },
  { label: t('settings.export.skipExisting'), value: 'SkipExisting' },
  { label: t('settings.export.skipExported'), value: 'SkipExported' },
])
</script>

<template>
  <div v-if="store.config !== undefined" class="flex flex-col">
    <!-- 导出目录: 点输入框选目录，右侧按钮在文件管理器里打开 -->
    <n-input-group>
      <n-input-group-label size="small">{{ t('downloaded.exportDir') }}</n-input-group-label>
      <n-input v-model:value="store.config.exportDir" size="small" readonly @click="selectExportDir" />
      <n-button class="w-10" size="small" :aria-label="t('progresses.export.openExportDir')" @click="showExportDirInFileManager">
        <template #icon>
          <n-icon size="20">
            <PhFolderOpen />
          </n-icon>
        </template>
      </n-button>
    </n-input-group>

    <div class="flex gap-1 items-center mt-2">
      <n-input-group class="w-70">
        <n-input-group-label size="small">{{ t('settings.export.pdfConcurrency') }}</n-input-group-label>
        <n-input-number
          class="w-full"
          v-model:value="store.config.createPdfConcurrency"
          size="small"
          :min="1"
          :parse="(x: string) => Number(x)" />
      </n-input-group>
      <n-tooltip placement="top" trigger="hover">
        <div>{{ t('settings.export.mergeTooltipLine1') }}</div>
        <div>{{ t('settings.export.mergeTooltipLine2') }}</div>
        <div>{{ t('settings.export.mergeTooltipLine3') }}</div>
        <template #trigger>
          <n-checkbox class="ml-4 w-fit" v-model:checked="store.config.enableMergePdf">
            {{ t('settings.export.autoMerge') }}
          </n-checkbox>
        </template>
      </n-tooltip>
    </div>

    <n-tooltip placement="top" trigger="hover">
      <div>{{ t('settings.export.skipModeTooltipLine1') }}</div>
      <div>{{ t('settings.export.skipModeTooltipLine2') }}</div>
      <template #trigger>
        <n-input-group class="mt-2 w-fit">
          <n-input-group-label size="small">{{ t('settings.export.skipMode') }}</n-input-group-label>
          <n-select
            v-model:value="store.config.exportSkipMode"
            :options="exportSkipModeOptions"
            size="small"
            class="w-50" />
        </n-input-group>
      </template>
    </n-tooltip>
  </div>
</template>
