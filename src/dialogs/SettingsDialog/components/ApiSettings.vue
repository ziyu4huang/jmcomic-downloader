<script setup lang="ts">
/**
 * 本机API设置：只监听127.0.0.1的HTTP接口，供自动化工具(agent)控制本app
 * 开关和端口直接绑定`store.config`(AppContent的deep watcher会自动保存，后端会重启服务器)
 */
import { onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { NButton, NCheckbox, NIcon, NInputGroup, NInputGroupLabel, NInputNumber, NTag, useMessage } from 'naive-ui'
import { PhCopy } from '@phosphor-icons/vue'
import { commands } from '../../../bindings.ts'
import type { AgentApiStatus } from '../../../bindings.ts'
import { useStore } from '../../../store.ts'

const { t } = useI18n()

const store = useStore()

const message = useMessage()

const status = ref<AgentApiStatus>()
let refreshTimer: number | undefined

async function refreshStatus() {
  try {
    status.value = await commands.getAgentApiStatus()
  } catch (error) {
    console.error(error)
  }
}

onMounted(() => {
  void refreshStatus()
  // 定时刷新运行状态(开关/改端口后，服务器在后台异步重启)
  refreshTimer = window.setInterval(() => void refreshStatus(), 2000)
})

onUnmounted(() => {
  if (refreshTimer !== undefined) {
    window.clearInterval(refreshTimer)
  }
})

async function copyToken() {
  if (status.value === undefined) {
    return
  }
  try {
    await navigator.clipboard.writeText(status.value.token)
    message.success(t('settings.api.copied'))
  } catch (error) {
    console.error(error)
    message.error(t('settings.api.copyFailed'))
  }
}
</script>

<template>
  <div v-if="store.config !== undefined" class="flex flex-col gap-2 pt-2">
    <n-checkbox v-model:checked="store.config.enableLocalApi">
      {{ t('settings.api.enable') }}
    </n-checkbox>

    <n-input-group class="w-50%">
      <n-input-group-label size="small">{{ t('settings.api.port') }}</n-input-group-label>
      <n-input-number
        v-model:value="store.config.localApiPort"
        class="w-full"
        size="small"
        :min="1024"
        :max="65535"
        :show-button="false"
        :parse="(x: string) => Number(x)" />
    </n-input-group>
    <p class="text-gray text-xs">{{ t('settings.api.portHint') }}</p>

    <p class="text-gray text-xs">{{ t('settings.api.securityHint') }}</p>

    <div class="flex items-center gap-2">
      <span class="font-bold">{{ t('settings.api.status') }}</span>
      <n-tag v-if="status?.running === true" size="small" type="success" round>
        {{ t('settings.api.running', { port: status.port }) }}
      </n-tag>
      <n-tag v-else size="small" round>{{ t('settings.api.stopped') }}</n-tag>
    </div>

    <div v-if="status !== undefined && status.token !== ''" class="flex items-center gap-2">
      <span class="font-bold">{{ t('settings.api.token') }}</span>
      <code class="text-xs break-all">{{ status.token }}</code>
      <n-button size="tiny" :title="t('settings.api.copy')" @click="copyToken">
        <template #icon>
          <n-icon>
            <PhCopy />
          </n-icon>
        </template>
      </n-button>
    </div>
  </div>
</template>
