<script setup lang="ts">
import { NInput, NInputNumber, NSelect, NSwitch } from 'naive-ui'
import type { SelectOption } from 'naive-ui'
import type { SettingSchemaItem } from '../../../source/types.ts'

defineProps<{
  schema: SettingSchemaItem[]
}>()

const value = defineModel<Record<string, unknown>>('value', { required: true })

function textValue(item: SettingSchemaItem): string {
  const current = value.value[item.key]
  return current === undefined || current === null ? '' : String(current)
}

function numberValue(item: SettingSchemaItem): number | null {
  const current = value.value[item.key]
  return typeof current === 'number' ? current : null
}

function booleanValue(item: SettingSchemaItem): boolean {
  return value.value[item.key] === true
}

function selectOptions(item: SettingSchemaItem): SelectOption[] {
  return (item.options ?? []).map((option) => ({ label: option.label, value: option.value }))
}
</script>

<template>
  <div class="flex flex-col gap-3">
    <div v-for="item in schema" :key="item.key" class="flex flex-col gap-1">
      <span class="text-sm">{{ item.label }}</span>
      <n-input
        v-if="item.type === 'text' || item.type === 'password'"
        :value="textValue(item)"
        :type="item.type"
        :placeholder="item.placeholder"
        size="small"
        @update:value="(text) => (value[item.key] = text ?? '')" />
      <n-input-number
        v-else-if="item.type === 'number'"
        :value="numberValue(item)"
        :placeholder="item.placeholder"
        size="small"
        @update:value="(number) => (value[item.key] = number ?? item.default)" />
      <n-switch
        v-else-if="item.type === 'switch'"
        :value="booleanValue(item)"
        size="small"
        @update:value="(checked) => (value[item.key] = checked === true)" />
      <n-select
        v-else
        :value="textValue(item)"
        :options="selectOptions(item)"
        :placeholder="item.placeholder"
        size="small"
        @update:value="(selected) => (value[item.key] = selected === null ? '' : String(selected))" />
      <span v-if="item.description !== undefined" class="text-gray text-xs">{{ item.description }}</span>
    </div>
  </div>
</template>
