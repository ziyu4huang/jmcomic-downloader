<script setup lang="ts">
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { open, save } from '@tauri-apps/plugin-dialog'
import { commands } from '../../bindings.ts'
import type { JsonValue } from '../../bindings.ts'
import { NButton, NDialog, NDropdown, NEmpty, NIcon, NModal, NPopconfirm, NSwitch, NTag, useMessage } from 'naive-ui'
import type { DropdownOption } from 'naive-ui'
import { PhCopy, PhDownloadSimple, PhFilePlus, PhPencil, PhTrash, PhUploadSimple } from '@phosphor-icons/vue'
import IconButton from '../../components/IconButton.vue'
import SourceEditorDialog from './SourceEditorDialog.vue'
import { builtinTemplates } from '../../source/templates/index.ts'
import { useSourceStore } from '../../source/sourceStore.ts'
import { registerAgentDialog } from '../../agent/dialogRegistry.ts'
import type { Source } from '../../source/types.ts'

const { t } = useI18n()

const showing = defineModel<boolean>('showing', { required: true })
// 注册给本地API，让自动化工具能读取/开关这个对话框
registerAgentDialog('sourceManager', showing)

const sourceStore = useSourceStore()

const message = useMessage()

/** 正在编辑的漫画源，id为空表示新建 */
const editing = ref<Source>()
const editorShowing = ref<boolean>(false)

const templateOptions: DropdownOption[] = builtinTemplates.map((template) => ({
  label: template.defaultName,
  key: template.id,
}))

function createFromTemplate(key: string | number) {
  const template = builtinTemplates.find((item) => item.id === key)
  if (template === undefined) {
    return
  }
  editing.value = {
    id: '',
    name: template.defaultName,
    enabled: true,
    settings: {},
    script: template.script,
    createdAt: 0,
    updatedAt: 0,
  }
  editorShowing.value = true
}

function duplicate(source: Source) {
  // 复制出来的是独立的自定义漫画源，复制时用的是当前内容(内置的有修改就用修改后的)
  editing.value = {
    ...source,
    id: '',
    name: t('sourcePane.manager.duplicateSuffix', { name: source.name }),
    settings: { ...source.settings },
    builtin: false,
    templateId: undefined,
    modified: undefined,
  }
  editorShowing.value = true
}

function edit(source: Source) {
  editing.value = source
  editorShowing.value = true
}

async function toggleEnabled(source: Source, enabled: boolean) {
  const result = await commands.saveSource({
    id: source.id,
    name: source.name,
    enabled,
    settings: source.settings as JsonValue,
    script: source.script,
    createdAt: source.createdAt,
    updatedAt: source.updatedAt,
  })
  if (result.status === 'error') {
    message.error(`${result.error.err_title}: ${result.error.message}`)
    return
  }
  await sourceStore.loadSources()
}

/** 内置漫画源回复默认: 删除它的覆盖文件，回到app内置的内容 */
async function restoreBuiltin(source: Source) {
  await sourceStore.restoreBuiltin(source)
  message.success(t('sourcePane.manager.restoreDone', { name: source.name }))
}

async function removeSource(source: Source) {
  const result = await commands.deleteSource(source.id)
  if (result.status === 'error') {
    message.error(`${result.error.err_title}: ${result.error.message}`)
    return
  }
  await sourceStore.loadSources()
  message.success(t('sourcePane.manager.deleteDone', { name: source.name }))
}

async function importSources() {
  const selected = await open({
    multiple: true,
    filters: [{ name: t('sourcePane.manager.fileFilter'), extensions: ['json'] }],
  })
  if (selected === null) {
    return
  }
  const paths = Array.isArray(selected) ? selected : [selected]
  const result = await commands.importSources(paths)
  if (result.status === 'error') {
    message.error(`${result.error.err_title}: ${result.error.message}`)
    return
  }
  await sourceStore.loadSources()
  message.success(t('sourcePane.manager.imported', { count: result.data.length }))
}

async function exportSource(source: Source) {
  const fileName = `${source.name.replace(/[\\/:*?"<>|]/g, '_')}.json`
  const path = await save({
    defaultPath: fileName,
    filters: [{ name: t('sourcePane.manager.fileFilter'), extensions: ['json'] }],
  })
  if (path === null) {
    return
  }
  const result = await commands.exportSource(source.id, path)
  if (result.status === 'error') {
    message.error(`${result.error.err_title}: ${result.error.message}`)
    return
  }
  message.success(t('sourcePane.manager.exportDone'))
}

function metaDescription(source: Source): string {
  const error = sourceStore.getMetaError(source)
  if (error !== undefined) {
    return error.split('\n')[0]
  }
  const meta = sourceStore.getMeta(source)
  return meta.description === '' ? t('sourcePane.manager.noDescription') : meta.description
}
</script>

<template>
  <n-modal v-model:show="showing">
    <n-dialog
      class="w-200!"
      :showIcon="false"
      :title="t('sourcePane.manager.title')"
      content-style="max-height: 78vh; overflow: auto;"
      @close="showing = false">
      <div class="flex flex-col gap-2">
        <span class="text-gray text-sm">{{ t('sourcePane.manager.builtinHint') }}</span>

        <div class="flex items-center gap-1">
          <n-dropdown :options="templateOptions" @select="createFromTemplate">
            <n-button size="small" type="primary" secondary>
              <template #icon>
                <n-icon size="16">
                  <PhFilePlus />
                </n-icon>
              </template>
              {{ t('sourcePane.manager.new') }}
            </n-button>
          </n-dropdown>
          <n-button size="small" secondary @click="importSources">
            <template #icon>
              <n-icon size="16">
                <PhUploadSimple />
              </n-icon>
            </template>
            {{ t('sourcePane.manager.import') }}
          </n-button>
        </div>

        <!-- 内置漫画源始终存在；这里只在没有自定义漫画源时提示 -->
        <n-empty
          v-if="sourceStore.sources.filter((source) => !source.builtin).length === 0"
          :description="t('sourcePane.manager.emptyCustom')"
          class="p-2" />
        <div
          v-for="source in sourceStore.sources"
          :key="source.id"
          class="flex items-center border border-solid rounded-md border-gray-2 p-2 gap-2"
          :class="{ 'bg-gray-1': source.builtin === true }">
          <div class="flex flex-col flex-1 min-w-0 gap-1">
            <span class="flex items-center gap-1 font-bold truncate">
              <span class="truncate">{{ source.name }}</span>
              <n-tag v-if="source.builtin === true" size="tiny" type="info" :bordered="false">
                {{ t('sourcePane.manager.builtin') }}
              </n-tag>
              <n-tag v-if="source.modified === true" size="tiny" type="warning" :bordered="false">
                {{ t('sourcePane.manager.modified') }}
              </n-tag>
            </span>
            <span class="text-gray text-sm truncate" :title="metaDescription(source)">
              {{ metaDescription(source) }}
            </span>
            <span v-if="sourceStore.getMetaError(source) !== undefined" class="text-red text-sm truncate">
              {{ t('sourcePane.metaError', { error: metaDescription(source) }) }}
            </span>
            <span v-else class="flex gap-1 flex-wrap" :aria-label="t('sourcePane.manager.functionsAria')">
              <n-tag v-for="fn in sourceStore.getMeta(source).functions" :key="fn" size="tiny" :bordered="false">
                {{ fn }}
              </n-tag>
            </span>
          </div>
          <n-switch
            size="small"
            :value="source.enabled"
            :title="source.enabled ? t('sourcePane.manager.enabled') : t('sourcePane.manager.disabled')"
            @update:value="(checked) => toggleEnabled(source, checked === true)" />
          <IconButton :title="t('sourcePane.manager.edit')" @click="edit(source)">
            <PhPencil :size="20" />
          </IconButton>
          <IconButton :title="t('sourcePane.manager.duplicate')" @click="duplicate(source)">
            <PhCopy :size="20" />
          </IconButton>
          <n-popconfirm
            v-if="source.builtin === true && source.modified === true"
            @positive-click="restoreBuiltin(source)">
            {{ t('sourcePane.manager.restoreConfirm') }}
            <template #trigger>
              <n-button size="small" secondary>{{ t('sourcePane.manager.restore') }}</n-button>
            </template>
          </n-popconfirm>
          <template v-if="source.builtin !== true">
            <IconButton :title="t('sourcePane.manager.export')" @click="exportSource(source)">
              <PhDownloadSimple :size="20" />
            </IconButton>
            <n-popconfirm @positive-click="removeSource(source)">
              {{ t('sourcePane.manager.deleteConfirm') }}
              <template #trigger>
                <IconButton :title="t('sourcePane.manager.delete')">
                  <PhTrash :size="20" />
                </IconButton>
              </template>
            </n-popconfirm>
          </template>
        </div>
      </div>
    </n-dialog>

    <SourceEditorDialog v-model:showing="editorShowing" :source="editing" />
  </n-modal>
</template>
