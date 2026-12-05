<script setup lang="ts">
import { computed, nextTick, reactive, ref, watch } from 'vue'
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
import type { ExtractorFnName, Source } from '../../source/types.ts'

const props = defineProps<{
  /** 要编辑的漫画源，id为空表示新建 */
  source: Source | undefined
}>()

const showing = defineModel<boolean>('showing', { required: true })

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

const testFn = ref<Extract<ExtractorFnName, 'search' | 'latest' | 'comic' | 'chapters' | 'pages'>>('search')
const testArgs = reactive({ keyword: '', page: 1, comicId: '', chapterId: '' })
const testRunning = ref<boolean>(false)
const testFailed = ref<boolean>(false)
const testOutput = ref<string>('')
const testLogs = ref<string[]>([])
const testElapsedMs = ref<number>(0)

const testFnOptions = computed<SelectOption[]>(() =>
  ['search', 'latest', 'comic', 'chapters', 'pages'].map((name) => ({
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
    message.error('请输入漫画源名称')
    return
  }
  if (draft.value.script.trim() === '') {
    tab.value = 'script'
    message.error('extractor脚本不能为空，可以从模板新建，或者粘贴别人分享的脚本')
    return
  }

  // 脚本最后一次改动可能还没有获取元信息
  await sourceStore.describe(draft.value.script)
  const error = sourceStore.getMetaError(draft.value)
  if (error !== undefined) {
    tab.value = 'script'
    message.error(`extractor脚本有错误，无法保存: ${error.split('\n')[0]}`)
    return
  }
  const missingFunction = REQUIRED_FUNCTIONS.find((fn) => !meta.value.functions.includes(fn))
  if (missingFunction !== undefined) {
    tab.value = 'script'
    message.error(`extractor必须实现\`${missingFunction}()\``)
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

    sourceStore.currentSourceId = result.data.id
    await sourceStore.loadSources()
    message.success('保存成功')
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
      :title="draft.id === '' ? '新建漫画源' : draft.id.startsWith('builtin-') ? '编辑内置漫画源' : '编辑漫画源'"
      content-style="max-height: 78vh; overflow: auto;"
      @close="showing = false">
      <div class="flex flex-col gap-2">
        <span v-if="draft.id.startsWith('builtin-')" class="text-gray text-sm">
          这是内置的漫画源，可以直接修改；改错了可以在`漫画源管理`里点`回复默认`还原
        </span>
        <n-tabs v-model:value="tab" type="line" size="small" animated>
          <n-tab-pane name="basic" tab="基本">
            <div class="flex flex-col gap-2 p-1">
              <FloatLabelInput v-model:value="draft.name" label="名称(显示在漫画源下拉框里)" size="small" />
              <div class="flex items-center gap-2">
                <n-switch v-model:value="draft.enabled" size="small" />
                <span>启用</span>
              </div>
              <span v-if="metaError === undefined" class="text-gray text-sm">
                extractor: {{ meta.name }}
                <template v-if="meta.description !== ''">，{{ meta.description }}</template>
              </span>
            </div>
          </n-tab-pane>

          <n-tab-pane name="settings" tab="设置" display-directive="show">
            <SettingsForm
              v-if="meta.settingsSchema.length > 0"
              v-model:value="draft.settings"
              :schema="meta.settingsSchema" />
            <span v-else class="text-gray text-sm">这个extractor没有声明设置项(settingsSchema)</span>
          </n-tab-pane>

          <n-tab-pane name="script" tab="Extractor">
            <div class="flex flex-col gap-2">
              <div class="min-h-22px flex items-center gap-1">
                <template v-if="draft.script.trim() === ''">
                  <span class="text-gray text-sm">把extractor脚本粘贴到这里，接口说明见`API说明`标签页</span>
                </template>
                <template v-else-if="metaError === undefined">
                  <n-tag size="small" :bordered="false">{{ meta.name }}</n-tag>
                  <span class="text-gray text-sm">实现了: {{ meta.functions.join('、') }}</span>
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

          <n-tab-pane name="test" tab="测试">
            <div class="flex flex-col gap-2 p-1">
              <div class="flex items-center gap-1">
                <n-select v-model:value="testFn" :options="testFnOptions" size="small" class="w-32" />
                <template v-if="testFn === 'search'">
                  <n-input v-model:value="testArgs.keyword" size="small" placeholder="关键词" />
                  <n-input-number v-model:value="testArgs.page" size="small" :min="1" class="w-27">
                    <template #prefix>页码</template>
                  </n-input-number>
                </template>
                <template v-else-if="testFn === 'latest'">
                  <n-input-number v-model:value="testArgs.page" size="small" :min="1" class="w-27">
                    <template #prefix>页码</template>
                  </n-input-number>
                </template>
                <template v-else-if="testFn === 'comic' || testFn === 'chapters'">
                  <n-input v-model:value="testArgs.comicId" size="small" placeholder="漫画ID" />
                </template>
                <template v-else>
                  <n-input v-model:value="testArgs.comicId" size="small" placeholder="漫画ID" />
                  <n-input v-model:value="testArgs.chapterId" size="small" placeholder="章节ID" />
                </template>
                <n-button
                  size="small"
                  type="primary"
                  secondary
                  :loading="testRunning"
                  :disabled="draft.script.trim() === '' || metaError !== undefined"
                  @click="runTest">
                  运行
                </n-button>
              </div>
              <span class="text-gray text-xs">
                参数与运行时的一致，`漫画ID`填search返回的id，`章节ID`填comic返回的章节id
              </span>
              <span v-if="testElapsedMs > 0" class="text-gray text-sm">耗时 {{ testElapsedMs }} 毫秒</span>
              <pre v-if="testLogs.length > 0" class="text-13px whitespace-pre-wrap p-2 bg-gray-2 rounded">
日志:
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

          <n-tab-pane name="api" tab="API说明">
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
          <n-button size="small" @click="showing = false">取消</n-button>
          <n-button size="small" type="primary" :loading="saving" @click="save">保存</n-button>
        </div>
      </div>
    </n-dialog>
  </n-modal>
</template>
