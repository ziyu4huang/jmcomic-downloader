<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { commands } from '../../../bindings.ts'
import type { JsonValue } from '../../../bindings.ts'
import { mergeSettings } from '../../../source/types.ts'
import { useSourceStore } from '../../../source/sourceStore.ts'
import type { SettingOption, Source, SettingSchemaItem } from '../../../source/types.ts'
import { NButton, NForm, NFormItem, NInput, NInputNumber, NSelect, NSwitch, useMessage } from 'naive-ui'
import type { SelectMixedOption } from 'naive-ui/es/select/src/interface'

const { t } = useI18n()

const sourceStore = useSourceStore()

const message = useMessage()

const props = defineProps<{
  source: Source
}>()

const emit = defineEmits<{
  saved: []
}>()

/** 编辑中的设置项副本(含schema默认值)，保存时整体写回源 */
const draft = ref<Record<string, unknown>>(
  mergeSettings(sourceStore.getMeta(props.source).settingsSchema, props.source.settings) as Record<string, unknown>,
)

const saving = ref<boolean>(false)

const schema = computed<SettingSchemaItem[]>(() => sourceStore.getMeta(props.source).settingsSchema)

// 切换源或外部设置变化时重置编辑副本
watch(
  () => [props.source.id, props.source.updatedAt],
  () => {
    draft.value = mergeSettings(sourceStore.getMeta(props.source).settingsSchema, props.source.settings) as Record<
      string,
      unknown
    >
  },
)

function selectOptions(item: SettingSchemaItem): SelectMixedOption[] {
  return (item.options ?? []).map((option: SettingOption) => ({ label: option.label, value: option.value }))
}

/** 各控件的v-model需要具体类型，unknown直绑会被TS拒绝，这里按控件类型分别取值 */
function textValue(item: SettingSchemaItem): string {
  const value = draft.value[item.key]
  return value === undefined || value === null ? '' : String(value)
}

function numberValue(item: SettingSchemaItem): number | undefined {
  const value = draft.value[item.key]
  return typeof value === 'number' ? value : undefined
}

function switchValue(item: SettingSchemaItem): boolean {
  return draft.value[item.key] === true
}

function selectValue(item: SettingSchemaItem): string {
  const value = draft.value[item.key]
  return typeof value === 'string' ? value : ''
}

function setValue(item: SettingSchemaItem, value: string | number | boolean | null | undefined) {
  draft.value[item.key] = value
}

async function save() {
  saving.value = true
  try {
    const result = await commands.saveSource({
      id: props.source.id,
      name: props.source.name,
      enabled: props.source.enabled,
      settings: draft.value as JsonValue,
      script: props.source.script,
      createdAt: props.source.createdAt,
      updatedAt: props.source.updatedAt,
    })
    if (result.status === 'error') {
      message.error(String(result.error))
      return
    }
    await sourceStore.loadSources()
    message.success(t('sourcePane.account.saved'))
    emit('saved')
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <div class="flex flex-col gap-row-2 border border-solid rounded-md border-orange-5 p-2 box-border">
    <n-form class="flex flex-col" label-placement="top" size="small">
      <n-form-item v-for="item in schema" :key="item.key" :label="item.label" :show-feedback="false">
        <n-select
          v-if="item.type === 'select'"
          :value="selectValue(item)"
          :options="selectOptions(item)"
          size="small"
          @update:value="(v) => setValue(item, v)" />
        <n-switch
          v-else-if="item.type === 'switch'"
          :value="switchValue(item)"
          @update:value="(v) => setValue(item, v)" />
        <n-input-number
          v-else-if="item.type === 'number'"
          :value="numberValue(item)"
          size="small"
          class="w-full"
          @update:value="(v) => setValue(item, v)" />
        <n-input
          v-else
          :value="textValue(item)"
          size="small"
          :type="item.type === 'password' ? 'password' : 'text'"
          :placeholder="item.placeholder"
          clearable
          @update:value="(v) => setValue(item, v)" />
      </n-form-item>
    </n-form>
    <div class="flex items-center gap-2">
      <n-button type="primary" size="small" :loading="saving" @click="save">
        {{ t('sourcePane.account.save') }}
      </n-button>
      <span v-if="schema.length === 0" class="text-gray text-sm">{{ t('sourcePane.account.noSettings') }}</span>
      <span v-else class="text-gray text-sm">{{ t('sourcePane.account.hint') }}</span>
    </div>
  </div>
</template>
