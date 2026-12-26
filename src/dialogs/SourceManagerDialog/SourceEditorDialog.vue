<script setup lang="ts">
import { computed, nextTick, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { commands } from '../../bindings.ts'
import type { JsonValue } from '../../bindings.ts'
import {
  NButton,
  NDialog,
  NInput,
  NInputNumber,
  NModal,
  NSelect,
  NSwitch,
  NTabPane,
  NTabs,
  NTag,
  useMessage,
} from 'naive-ui'
import type { SelectOption } from 'naive-ui'
import FloatLabelInput from '../../components/FloatLabelInput.vue'
import SettingsForm from './components/SettingsForm.vue'
import { API_DOC } from './apiDoc.ts'
import { toDisplayJson } from '../../source/validate.ts'
import { useSourceStore } from '../../source/sourceStore.ts'
import { registerAgentDialog } from '../../agent/dialogRegistry.ts'
import type { ExtractorFnName, Source } from '../../source/types.ts'

const { t } = useI18n()

const props = defineProps<{
  /** 要编辑的漫画源，id为空表示新建 */
  source: Source | undefined
}>()

const showing = defineModel<boolean>('showing', { required: true })
// 注册给本地API，让自动化工具能读取/开关这个对话框
registerAgentDialog('sourceEditor', showing)

const sourceStore = useSourceStore()

const message = useMessage()

const REQUIRED_FUNCTIONS: ExtractorFnName[] = ['search', 'comic', 'pages']

type TabName = 'basic' | 'settings' | 'script' | 'test' | 'api'

const tab = ref<TabName>('basic')
const draft = ref<Source>(emptySource())
const saving = ref<boolean>(false)

// 打开对话框时复制一份来编辑，点取消不会影响原有的漫画源
watch(
  () => showing.value,
  (value) => {
    if (!value) {
      return
    }
    const source = props.source
    draft.value = source === undefined ? emptySource() : { ...source, settings: { ...source.settings } }
    tab.value = 'basic'
    resetTestResult()
  },
)

function emptySource(): Source {
  return { id: '', name: '', enabled: true, settings: {}, script: '', createdAt: 0, updatedAt: 0 }
}

// region extractor元信息

/** extractor脚本改动后自动重新获取元信息(名称、设置表单、实现了哪些函数) */
let describeTimer: ReturnType<typeof setTimeout> | undefined
watch(
  () => draft.value.script,
  (script) => {
    clearTimeout(describeTimer)
    describeTimer = setTimeout(() => {
      void sourceStore.describe(script)
    }, 400)
  },
  { immediate: true },
)

const meta = computed(() => sourceStore.getMeta(draft.value))
const metaError = computed(() => sourceStore.getMetaError(draft.value))

// endregion

// region 测试

const testFn = ref<Extract<ExtractorFnName, 'search' | 'latest' | 'comic' | 'chapters' | 'pages' | 'comicUrl'>>('search')
const testArgs = reactive({ keyword: '', page: 1, comicId: '', chapterId: '' })
const testRunning = ref<boolean>(false)
const testFailed = ref<boolean>(false)
const testOutput = ref<string>('')
const testLogs = ref<string[]>([])
const testElapsedMs = ref<number>(0)

const testFnOptions = computed<SelectOption[]>(() =>
  ['search', 'latest', 'comic', 'chapters', 'pages', 'comicUrl'].map((name) => ({
    label: name,
    value: name,
    disabled: !meta.value.functions.includes(name),
  })),
)

function resetTestResult() {
  testFailed.value = false
  testOutput.value = ''
  testLogs.value = []
  testElapsedMs.value = 0
}

async function runTest() {
  if (testRunning.value) {
    return
  }

  testRunning.value = true
  testFailed.value = false
  testOutput.value = ''
  testLogs.value = []
  try {
    const outcome = await sourceStore.invoke({ ...draft.value }, testFn.value, { ...testArgs })
    testLogs.value = outcome.logs
    testElapsedMs.value = outcome.elapsedMs
    if (outcome.ok) {
      testOutput.value = toDisplayJson(outcome.data)
    } else {
      testFailed.value = true
      testOutput.value = outcome.error
    }
  } finally {
    testRunning.value = false
  }
}

// endregion

async function save() {
  const name = draft.value.name.trim()
  if (name === '') {
    tab.value = 'basic'
    message.error(t('sourcePane.editor.enterName'))
    return
  }
  if (draft.value.script.trim() === '') {
    tab.value = 'script'
    message.error(t('sourcePane.editor.scriptEmpty'))
    return
  }

  // 脚本最后一次改动可能还没有获取元信息
  await sourceStore.describe(draft.value.script)
  const error = sourceStore.getMetaError(draft.value)
  if (error !== undefined) {
    tab.value = 'script'
    message.error(t('sourcePane.editor.scriptError', { error: error.split('\n')[0] }))
    return
  }
  const missingFunction = REQUIRED_FUNCTIONS.find((fn) => !meta.value.functions.includes(fn))
  if (missingFunction !== undefined) {
    tab.value = 'script'
    message.error(t('sourcePane.editor.missingFunction', { fn: missingFunction }))
    return
  }

  saving.value = true
  try {
    const result = await commands.saveSource({
      id: draft.value.id,
      name,
      enabled: draft.value.enabled,
      settings: draft.value.settings as JsonValue,
      script: draft.value.script,
      createdAt: draft.value.createdAt,
      updatedAt: draft.value.updatedAt,
    })
    if (result.status === 'error') {
      message.error(`${result.error.err_title}: ${result.error.message}`)
      return
    }

    await sourceStore.loadSources()
    // 保存后直接切到这个漫画源(启用状态下)，回到搜索分页就能用它
    if (sourceStore.enabledSources.some((source) => source.id === result.data.id)) {
      sourceStore.browseSourceId = result.data.id
      sourceStore.clearBrowseResults()
    }
    message.success(t('sourcePane.editor.saved'))
    showing.value = false
  } finally {
    saving.value = false
  }
}

/** 在脚本编辑框里按Tab键插入缩进，而不是跳出输入框 */
async function insertIndentation(event: KeyboardEvent) {
  if (event.key !== 'Tab') {
    return
  }
  const textarea = event.target as HTMLTextAreaElement
  const start = textarea.selectionStart
  const end = textarea.selectionEnd
  const script = draft.value.script
  const isSelection = end > start

  // 有选中内容时(Shift+Tab减少缩进，Tab为每一行增加缩进)，没有选中内容时插入两个空格
  const selected = script.slice(start, end)
  const lines = selected.split('\n')
  const outdent = event.shiftKey
  const replacement = lines.map((line) => (outdent ? line.replace(/^  |^\t/, '') : `  ${line}`)).join('\n')
  draft.value.script = isSelection
    ? script.slice(0, start) + replacement + script.slice(end)
    : `${script.slice(0, start)}  ${script.slice(end)}`
  event.preventDefault()

  await nextTick()
  textarea.selectionStart = isSelection ? start : start + 2
  textarea.selectionEnd = isSelection ? start + replacement.length : start + 2
}
</script>

<template>
  <n-modal v-model:show="showing">
    <n-dialog
      class="w-210!"
      :showIcon="false"
      :title="
        draft.id === ''
          ? t('sourcePane.editor.newTitle')
          : draft.id.startsWith('builtin-')
            ? t('sourcePane.editor.editBuiltinTitle')
            : t('sourcePane.editor.editTitle')
      "
      content-style="max-height: 78vh; overflow: auto;"
      @close="showing = false">
      <div class="flex flex-col gap-2">
        <span v-if="draft.id.startsWith('builtin-')" class="text-gray text-sm">
          {{ t('sourcePane.editor.builtinNote') }}
        </span>
        <n-tabs v-model:value="tab" type="line" size="small" animated>
          <n-tab-pane name="basic" :tab="t('sourcePane.editor.tab.basic')">
            <div class="flex flex-col gap-2 p-1">
              <FloatLabelInput v-model:value="draft.name" :label="t('sourcePane.editor.nameLabel')" size="small" />
              <div class="flex items-center gap-2">
                <n-switch v-model:value="draft.enabled" size="small" />
                <span>{{ t('sourcePane.editor.enabled') }}</span>
              </div>
              <span v-if="metaError === undefined" class="text-gray text-sm">
                extractor: {{ meta.name }}
                <template v-if="meta.description !== ''">，{{ meta.description }}</template>
              </span>
            </div>
          </n-tab-pane>

          <n-tab-pane name="settings" :tab="t('sourcePane.editor.tab.settings')" display-directive="show">
            <SettingsForm
              v-if="meta.settingsSchema.length > 0"
              v-model:value="draft.settings"
              :schema="meta.settingsSchema" />
            <span v-else class="text-gray text-sm">{{ t('sourcePane.editor.noSchema') }}</span>
          </n-tab-pane>

          <n-tab-pane name="script" :tab="t('sourcePane.editor.tab.script')">
            <div class="flex flex-col gap-2">
              <div class="min-h-22px flex items-center gap-1">
                <template v-if="draft.script.trim() === ''">
                  <span class="text-gray text-sm">{{ t('sourcePane.editor.scriptEmptyHint') }}</span>
                </template>
                <template v-else-if="metaError === undefined">
                  <n-tag size="small" :bordered="false">{{ meta.name }}</n-tag>
                  <span class="text-gray text-sm">
                    {{ t('sourcePane.editor.implemented', { functions: meta.functions.join('、') }) }}
                  </span>
                </template>
              </div>
              <pre
                v-if="metaError !== undefined"
                class="text-red text-xs whitespace-pre-wrap max-h-40 overflow-auto p-2 bg-red/8 rounded"
                >{{ metaError }}</pre
              >
              <n-input
                v-model:value="draft.script"
                type="textarea"
                class="font-mono text-13px!"
                :input-props="{ spellcheck: false }"
                :autosize="{ minRows: 16, maxRows: 24 }"
                @keydown="insertIndentation" />
            </div>
          </n-tab-pane>

          <n-tab-pane name="test" :tab="t('sourcePane.editor.tab.test')">
            <div class="flex flex-col gap-2 p-1">
              <div class="flex items-center gap-1">
                <n-select v-model:value="testFn" :options="testFnOptions" size="small" class="w-32" />
                <template v-if="testFn === 'search'">
                  <n-input v-model:value="testArgs.keyword" size="small" :placeholder="t('sourcePane.editor.keywordPlaceholder')" />
                  <n-input-number v-model:value="testArgs.page" size="small" :min="1" class="w-27">
                    <template #prefix>{{ t('sourcePane.editor.pagePrefix') }}</template>
                  </n-input-number>
                </template>
                <template v-else-if="testFn === 'latest'">
                  <n-input-number v-model:value="testArgs.page" size="small" :min="1" class="w-27">
                    <template #prefix>{{ t('sourcePane.editor.pagePrefix') }}</template>
                  </n-input-number>
                </template>
                <template v-else-if="testFn === 'comic' || testFn === 'chapters' || testFn === 'comicUrl'">
                  <n-input v-model:value="testArgs.comicId" size="small" :placeholder="t('sourcePane.editor.comicIdPlaceholder')" />
                </template>
                <template v-else>
                  <n-input v-model:value="testArgs.comicId" size="small" :placeholder="t('sourcePane.editor.comicIdPlaceholder')" />
                  <n-input v-model:value="testArgs.chapterId" size="small" :placeholder="t('sourcePane.editor.chapterIdPlaceholder')" />
                </template>
                <n-button
                  size="small"
                  type="primary"
                  secondary
                  :loading="testRunning"
                  :disabled="draft.script.trim() === '' || metaError !== undefined"
                  @click="runTest">
                  {{ t('sourcePane.editor.run') }}
                </n-button>
              </div>
              <span class="text-gray text-xs">{{ t('sourcePane.editor.argsHint') }}</span>
              <span v-if="testElapsedMs > 0" class="text-gray text-sm">
                {{ t('sourcePane.editor.elapsed', { ms: testElapsedMs }) }}
              </span>
              <pre v-if="testLogs.length > 0" class="text-13px whitespace-pre-wrap p-2 bg-gray-2 rounded">
{{ t('sourcePane.editor.logs') }}
{{ testLogs.join('\n') }}</pre
              >
              <pre
                v-if="testOutput !== ''"
                class="text-13px whitespace-pre-wrap font-mono p-2 rounded overflow-auto max-h-100"
                :class="testFailed ? 'text-red bg-red/8' : 'bg-gray-2'"
                >{{ testOutput }}</pre
              >
            </div>
          </n-tab-pane>

          <n-tab-pane name="api" :tab="t('sourcePane.editor.tab.api')">
            <div class="flex flex-col gap-3 p-1">
              <div v-for="section in API_DOC" :key="section.title" class="flex flex-col gap-1">
                <span class="font-bold">{{ section.title }}</span>
                <span
                  v-for="(line, index) in section.lines"
                  :key="index"
                  class="text-xs font-mono whitespace-pre-wrap break-all leading-5">
                  {{ line }}
                </span>
              </div>
            </div>
          </n-tab-pane>
        </n-tabs>

        <div class="flex justify-end gap-2">
          <n-button size="small" @click="showing = false">{{ t('common.cancel') }}</n-button>
          <n-button size="small" type="primary" :loading="saving" @click="save">{{ t('common.save') }}</n-button>
        </div>
      </div>
    </n-dialog>
  </n-modal>
</template>
