<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useStore } from '../../../store.ts'
import { NCheckbox, NInputGroup, NInputGroupLabel, NInputNumber, NSelect, NTooltip } from 'naive-ui'

const { t } = useI18n()

const store = useStore()

const exportSkipModeOptions = computed(() => [
  { label: t('settings.export.skipNone'), value: 'None' },
  { label: t('settings.export.skipExisting'), value: 'SkipExisting' },
  { label: t('settings.export.skipExported'), value: 'SkipExported' },
])
</script>

<template>
  <div v-if="store.config !== undefined" class="flex flex-col">
    <div class="flex gap-1 items-center">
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
