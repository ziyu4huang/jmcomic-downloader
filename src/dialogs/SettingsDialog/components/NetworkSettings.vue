<script setup lang="ts">
import { ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useStore } from '../../../store.ts'
import { NCheckbox, NInput, NInputGroup, NInputGroupLabel, NInputNumber, NRadioButton, NRadioGroup, useMessage } from 'naive-ui'

const { t } = useI18n()

const store = useStore()

const message = useMessage()

const proxyHost = ref<string>(store.config?.proxyHost ?? '')
const customApiDomain = ref<string>(store.config?.customApiDomain ?? '')

// 换线路后JM的登录态可能失效，提示一下(只在用户真的切换线路时提示一次；
// 这个提示以前下载设置页也有一份，换一次线弹两次)
watch(
  () => store.config?.apiDomainMode,
  (mode, oldMode) => {
    if (mode !== undefined && oldMode !== undefined && mode !== oldMode) {
      message.warning(t('settings.download.intervalWarning'))
    }
  },
)
</script>

<template>
  <div v-if="store.config !== undefined" class="flex flex-col">
    <span class="font-bold">{{ t('settings.network.speed') }}</span>
    <div class="flex flex-col gap-1">
      <div class="flex gap-1">
        <n-input-group class="w-35%">
          <n-input-group-label size="small">{{ t('settings.network.chapterConcurrency') }}</n-input-group-label>
          <n-input-number
            class="w-full"
            v-model:value="store.config.chapterConcurrency"
            size="small"
            @update:value="message.warning(t('settings.network.chapterConcurrencyRestart'))"
            :min="1"
            :parse="(x: string) => Number(x)" />
        </n-input-group>
        <n-input-group class="w-65%">
          <n-input-group-label size="small">{{ t('settings.network.chapterInterval') }}</n-input-group-label>
          <n-input-number
            class="w-full"
            v-model:value="store.config.chapterDownloadIntervalSec"
            size="small"
            :min="0"
            :parse="(x: string) => Number(x)" />
          <n-input-group-label size="small">{{ t('settings.network.seconds') }}</n-input-group-label>
        </n-input-group>
      </div>
      <div class="flex gap-1 items-center">
        <n-input-group class="w-35%">
          <n-input-group-label size="small">{{ t('settings.network.sourceChapterConcurrency') }}</n-input-group-label>
          <n-input-number
            class="w-full"
            v-model:value="store.config.sourceChapterConcurrency"
            size="small"
            :min="1"
            :parse="(x: string) => Number(x)" />
        </n-input-group>
        <span class="text-xs text-gray">{{ t('settings.network.sourceChapterConcurrencyHint') }}</span>
      </div>
      <div class="flex gap-1">
        <n-input-group class="w-35%">
          <n-input-group-label size="small">{{ t('settings.network.sourcePageInterval') }}</n-input-group-label>
          <n-input-number
            class="w-full"
            v-model:value="store.config.sourcePageIntervalMs"
            size="small"
            :min="0"
            :parse="(x: string) => Number(x)" />
          <n-input-group-label size="small">{{ t('settings.network.ms') }}</n-input-group-label>
        </n-input-group>
        <n-input-group class="w-65%">
          <n-input-group-label size="small">{{ t('settings.network.sourceImgInterval') }}</n-input-group-label>
          <n-input-number
            class="w-full"
            v-model:value="store.config.sourceImgIntervalMs"
            size="small"
            :min="0"
            :parse="(x: string) => Number(x)" />
          <n-input-group-label size="small">{{ t('settings.network.ms') }}</n-input-group-label>
        </n-input-group>
      </div>
      <div class="flex gap-1">
        <n-input-group class="w-35%">
          <n-input-group-label size="small">{{ t('settings.network.imgMaxRetries') }}</n-input-group-label>
          <n-input-number
            class="w-full"
            v-model:value="store.config.imgMaxRetries"
            size="small"
            :min="1"
            :parse="(x: string) => Number(x)" />
        </n-input-group>
        <n-input-group class="w-65%">
          <n-input-group-label size="small">{{ t('settings.network.chapterMaxRetries') }}</n-input-group-label>
          <n-input-number
            class="w-full"
            v-model:value="store.config.chapterMaxRetries"
            size="small"
            :min="1"
            :parse="(x: string) => Number(x)" />
        </n-input-group>
        <n-input-group class="w-65%">
          <n-input-group-label size="small">{{ t('settings.network.chapterMaxResolves') }}</n-input-group-label>
          <n-input-number
            class="w-full"
            v-model:value="store.config.chapterMaxResolves"
            size="small"
            :min="0"
            :parse="(x: string) => Number(x)" />
        </n-input-group>
      </div>
      <div class="flex items-center gap-4 select-none">
        <n-checkbox v-model:checked="store.config.enableSourceGuard" size="small">
          {{ t('settings.network.enableSourceGuard') }}
        </n-checkbox>
        <n-checkbox v-model:checked="store.config.autoSwitchApiDomain" size="small">
          {{ t('settings.network.autoSwitchApiDomain') }}
        </n-checkbox>
      </div>
      <div class="flex gap-1">
        <n-input-group class="w-35%">
          <n-input-group-label size="small">{{ t('settings.network.imgConcurrency') }}</n-input-group-label>
          <n-input-number
            class="w-full"
            v-model:value="store.config.imgConcurrency"
            size="small"
            @update-value="message.warning(t('settings.network.imgConcurrencyRestart'))"
            :min="1"
            :parse="(x: string) => Number(x)" />
        </n-input-group>
        <n-input-group class="w-65%">
          <n-input-group-label size="small">{{ t('settings.network.imgInterval') }}</n-input-group-label>
          <n-input-number
            class="w-full"
            v-model:value="store.config.imgDownloadIntervalSec"
            size="small"
            :min="0"
            :parse="(x: string) => Number(x)" />
          <n-input-group-label size="small">{{ t('settings.network.seconds') }}</n-input-group-label>
        </n-input-group>
      </div>
      <n-input-group>
        <n-input-group-label size="small">{{ t('settings.network.favoritesInterval') }}</n-input-group-label>
        <n-input-number
          class="w-full"
          v-model:value="store.config.downloadAllFavoritesIntervalSec"
          size="small"
          :min="0"
          :parse="(x: string) => Number(x)" />
        <n-input-group-label size="small">{{ t('settings.network.seconds') }}</n-input-group-label>
      </n-input-group>
      <n-input-group>
        <n-input-group-label size="small">{{ t('settings.network.updateInterval') }}</n-input-group-label>
        <n-input-number
          class="w-full"
          v-model:value="store.config.updateDownloadedComicsIntervalSec"
          size="small"
          :min="0"
          :parse="(x: string) => Number(x)" />
        <n-input-group-label size="small">{{ t('settings.network.seconds') }}</n-input-group-label>
      </n-input-group>
    </div>

    <span class="font-bold mt-2">{{ t('settings.network.apiDomain') }}</span>
    <n-radio-group v-model:value="store.config.apiDomainMode" size="small">
      <n-radio-button value="Domain1">{{ t('settings.network.line1') }}</n-radio-button>
      <n-radio-button value="Domain2">{{ t('settings.network.line2') }}</n-radio-button>
      <n-radio-button value="Domain3">{{ t('settings.network.line3') }}</n-radio-button>
      <n-radio-button value="Domain4">{{ t('settings.network.line4') }}</n-radio-button>
      <n-radio-button value="Domain5">{{ t('settings.network.line5') }}</n-radio-button>
      <n-radio-button value="Custom">{{ t('settings.network.custom') }}</n-radio-button>
    </n-radio-group>
    <n-input-group v-if="store.config.apiDomainMode === 'Custom'" class="mt-1">
      <n-input-group-label size="small">{{ t('settings.network.customApiDomain') }}</n-input-group-label>
      <n-input
        v-model:value="customApiDomain"
        size="small"
        placeholder=""
        @blur="store.config.customApiDomain = customApiDomain"
        @keydown.enter="store.config.customApiDomain = customApiDomain" />
    </n-input-group>

    <span class="font-bold mt-2">{{ t('settings.network.proxyMode') }}</span>
    <n-radio-group v-model:value="store.config.proxyMode" size="small">
      <n-radio-button value="System">{{ t('settings.network.systemProxy') }}</n-radio-button>
      <n-radio-button value="NoProxy">{{ t('settings.network.noProxy') }}</n-radio-button>
      <n-radio-button value="Custom">{{ t('settings.network.custom') }}</n-radio-button>
    </n-radio-group>
    <n-input-group v-if="store.config.proxyMode === 'Custom'" class="mt-1">
      <n-input-group-label size="small">http://</n-input-group-label>
      <n-input
        v-model:value="proxyHost"
        size="small"
        placeholder=""
        @blur="store.config.proxyHost = proxyHost"
        @keydown.enter="store.config.proxyHost = proxyHost" />
      <n-input-group-label size="small">:</n-input-group-label>
      <n-input-number
        v-model:value="store.config.proxyPort"
        size="small"
        placeholder=""
        :parse="(x: string) => parseInt(x)" />
    </n-input-group>
  </div>
</template>
