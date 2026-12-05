<script setup lang="ts">
import { ref } from 'vue'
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
import type { Source } from '../../source/types.ts'

const showing = defineModel<boolean>('showing', { required: true })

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
    name: `${source.name}(副本)`,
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
  message.success(`已把\`${source.name}\`回复为默认`)
}

async function removeSource(source: Source) {
  const result = await commands.deleteSource(source.id)
  if (result.status === 'error') {
    message.error(`${result.error.err_title}: ${result.error.message}`)
    return
  }
  await sourceStore.loadSources()
  message.success(`已删除漫画源\`${source.name}\``)
}

async function importSources() {
  const selected = await open({ multiple: true, filters: [{ name: '漫画源文件', extensions: ['json'] }] })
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
  message.success(`导入了${result.data.length}个漫画源`)
}

async function exportSource(source: Source) {
  const fileName = `${source.name.replace(/[\\/:*?"<>|]/g, '_')}.json`
  const path = await save({ defaultPath: fileName, filters: [{ name: '漫画源文件', extensions: ['json'] }] })
  if (path === null) {
    return
  }
  const result = await commands.exportSource(source.id, path)
  if (result.status === 'error') {
    message.error(`${result.error.err_title}: ${result.error.message}`)
    return
  }
  message.success('导出成功')
}

function metaDescription(source: Source): string {
  const error = sourceStore.getMetaError(source)
  if (error !== undefined) {
    return error.split('\n')[0]
  }
  const meta = sourceStore.getMeta(source)
  return meta.description === '' ? '没有说明' : meta.description
}
</script>

<template>
  <n-modal v-model:show="showing">
    <n-dialog
      class="w-200!"
      :showIcon="false"
      title="漫画源管理"
      content-style="max-height: 78vh; overflow: auto;"
      @close="showing = false">
      <div class="flex flex-col gap-2">
        <span class="text-gray text-sm">
          带
          <span class="mx-1"><n-tag size="tiny" type="info" :bordered="false">内置</n-tag></span>
          标记的漫画源随app提供、可以直接使用:
          可以修改它的设置或脚本，点`回复默认`还原；点`复制`另存为独立的自定义漫画源，随便修改都不影响内置的
        </span>

        <div class="flex items-center gap-1">
          <n-dropdown :options="templateOptions" @select="createFromTemplate">
            <n-button size="small" type="primary" secondary>
              <template #icon>
                <n-icon size="16">
                  <PhFilePlus />
                </n-icon>
              </template>
              新建
            </n-button>
          </n-dropdown>
          <n-button size="small" secondary @click="importSources">
            <template #icon>
              <n-icon size="16">
                <PhUploadSimple />
              </n-icon>
            </template>
            导入
          </n-button>
        </div>

        <!-- 内置漫画源始终存在；这里只在没有自定义漫画源时提示 -->
        <n-empty
          v-if="sourceStore.sources.filter((source) => !source.builtin).length === 0"
          description="还没有自定义的漫画源，可以复制内置的漫画源来改，或点击`新建`"
          class="p-2" />
        <div
          v-for="source in sourceStore.sources"
          :key="source.id"
          class="flex items-center border border-solid rounded-md border-gray-2 p-2 gap-2"
          :class="{ 'bg-gray-1': source.builtin === true }">
          <div class="flex flex-col flex-1 min-w-0 gap-1">
            <span class="flex items-center gap-1 font-bold truncate">
              <span class="truncate">{{ source.name }}</span>
              <n-tag v-if="source.builtin === true" size="tiny" type="info" :bordered="false">内置</n-tag>
              <n-tag v-if="source.modified === true" size="tiny" type="warning" :bordered="false">已修改</n-tag>
            </span>
            <span class="text-gray text-sm truncate" :title="metaDescription(source)">
              {{ metaDescription(source) }}
            </span>
            <span v-if="sourceStore.getMetaError(source) !== undefined" class="text-red text-sm truncate">
              extractor加载失败: {{ metaDescription(source) }}
            </span>
            <span v-else class="flex gap-1 flex-wrap">
              <n-tag v-for="fn in sourceStore.getMeta(source).functions" :key="fn" size="tiny" :bordered="false">
                {{ fn }}
              </n-tag>
            </span>
          </div>
          <n-switch
            size="small"
            :value="source.enabled"
            :title="source.enabled ? '已启用' : '已停用'"
            @update:value="(checked) => toggleEnabled(source, checked === true)" />
          <IconButton title="编辑" @click="edit(source)">
            <PhPencil :size="20" />
          </IconButton>
          <IconButton title="复制为自定义漫画源" @click="duplicate(source)">
            <PhCopy :size="20" />
          </IconButton>
          <n-popconfirm
            v-if="source.builtin === true && source.modified === true"
            @positive-click="restoreBuiltin(source)">
            把设置、启用状态和脚本都回复为app内置的内容，确定吗？
            <template #trigger>
              <n-button size="small" secondary>回复默认</n-button>
            </template>
          </n-popconfirm>
          <template v-if="source.builtin !== true">
            <IconButton title="导出" @click="exportSource(source)">
              <PhDownloadSimple :size="20" />
            </IconButton>
            <n-popconfirm @positive-click="removeSource(source)">
              删除后，已经下载的漫画仍保留在本地库存中，但不能再重新下载或刷新章节。确定删除吗？
              <template #trigger>
                <IconButton title="删除">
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
