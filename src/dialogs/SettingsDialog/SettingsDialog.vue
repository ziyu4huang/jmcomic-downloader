<script setup lang="ts">
import { commands } from '../../bindings.ts'
import { computed, ref } from 'vue'
import { path } from '@tauri-apps/api'
import { appDataDir } from '@tauri-apps/api/path'
import { useStore, UI_SCALES } from '../../store.ts'
import { useI18n } from 'vue-i18n'
import { currentLocale, LOCALE_OPTIONS, setLocale } from '../../i18n/index.ts'
import type { AppLocale } from '../../i18n/index.ts'
import { NButton, NDialog, NForm, NFormItem, NSelect, NTabs, NTabPane, NModal } from 'naive-ui'
import DownloadSettings from './components/DownloadSettings.vue'
import NetworkSettings from './components/NetworkSettings.vue'
import ExportSettings from './components/ExportSettings.vue'
import ApiSettings from './components/ApiSettings.vue'
import { registerAgentDialog } from '../../agent/dialogRegistry.ts'

const { t } = useI18n()

const store = useStore()

const showing = defineModel<boolean>('showing', { required: true })
// 注册给本地API，让自动化工具能读取/开关这个对话框
registerAgentDialog('settings', showing)

const currentTabName = ref<string>('download_settings')

const selectedLocale = ref<AppLocale>(currentLocale())

// 界面缩放选项(百分比文案↔数值)，值列表与store保持一致
const UI_SCALE_OPTIONS = UI_SCALES.map((scale) => ({
  label: `${Math.round(scale * 100)}%`,
  value: scale,
}))
const selectedUiScale = computed<number>(() => store.uiScale)

function onUiScaleChange(scale: number) {
  store.uiScale = scale
}

function onLocaleChange(locale: AppLocale) {
  selectedLocale.value = locale
  setLocale(locale)
}

async function showConfigInFileManager() {
  const configName = 'config.json'
  const configPath = await path.join(await appDataDir(), configName)
  const result = await commands.showPathInFileManager(configPath)
  if (result.status === 'error') {
    console.error(result.error)
  }
}
</script>

<template>
  <n-modal v-if="store.config !== undefined" v-model:show="showing">
    <n-dialog class="w-140!" :showIcon="false" content-style="" @close="showing = false">
      <div class="flex flex-col gap-row-2">
        <n-tabs class="h-full" v-model:value="currentTabName" type="line" size="small" animated>
          <n-tab-pane name="general_settings" :tab="t('settings.tab.general')">
            <n-form class="pt-2" label-placement="left" size="small">
              <n-form-item :label="t('settings.general.language')">
                <n-select
                  class="w-40"
                  :value="selectedLocale"
                  :options="LOCALE_OPTIONS"
                  :show-checkmark="false"
                  size="small"
                  aria-label="Language"
                  @update:value="onLocaleChange" />
              </n-form-item>
              <n-form-item :label="t('settings.general.uiScale')">
                <n-select
                  class="w-40"
                  :value="selectedUiScale"
                  :options="UI_SCALE_OPTIONS"
                  :show-checkmark="false"
                  size="small"
                  aria-label="UI scale"
                  @update:value="onUiScaleChange" />
              </n-form-item>
            </n-form>
          </n-tab-pane>
          <n-tab-pane name="download_settings" :tab="t('settings.tab.download')">
            <DownloadSettings />
          </n-tab-pane>
          <n-tab-pane name="network_settings" :tab="t('settings.tab.network')">
            <NetworkSettings />
          </n-tab-pane>
          <n-tab-pane name="export_settings" :tab="t('settings.tab.export')">
            <ExportSettings />
          </n-tab-pane>
          <n-tab-pane name="api_settings" :tab="t('settings.tab.api')">
            <ApiSettings />
          </n-tab-pane>
        </n-tabs>

        <n-button class="ml-auto mt-2" size="small" @click="showConfigInFileManager">
          {{ t('settings.openConfigDir') }}
        </n-button>
      </div>
    </n-dialog>
  </n-modal>
</template>
