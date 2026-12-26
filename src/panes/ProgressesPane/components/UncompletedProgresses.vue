<script setup lang="tsx">
/**
 * 未完成的下载任务: 按状态分组显示(下载中→排队→暂停→失败)，同一状态里保持入队顺序。
 * 勾选用每行左侧的勾选框(拖动经过也能选)，底部按钮对勾选的任务批量暂停/继续/删除；
 * 双击一行=暂停/继续(失败的任务双击=重新排队)；右键菜单保留(全选/清除)
 */
import { ProgressData } from '../../../types.ts'
import { ref, watchEffect, computed, nextTick, defineComponent, PropType, onBeforeUnmount } from 'vue'
import { useI18n } from 'vue-i18n'
import { PartialSelectionOptions, SelectionArea, SelectionEvent } from '@viselect/vue'
import { commands } from '../../../bindings.ts'
import type { CommandError, SourceHealthSnapshot } from '../../../bindings.ts'
import { NButton, NCheckbox, DropdownOption, NDropdown, NEmpty, NIcon, NProgress, ProgressProps, useMessage } from 'naive-ui'
import { useStore } from '../../../store.ts'
import { useSourceStore } from '../../../source/sourceStore.ts'
import { PhPause, PhChecks, PhTrash, PhCaretRight, PhCloudArrowDown, PhClock, PhWarningCircle } from '@phosphor-icons/vue'
import { pauseAllDownloadTasks, resumeAllDownloadTasks } from '../batchOps.ts'

const { t } = useI18n()

const store = useStore()

const sourceStore = useSourceStore()

const message = useMessage()

const selectionOptions: PartialSelectionOptions = {
  selectables: '.selectable',
  features: { deselectOnBlur: true },
  boundaries: '.uncompleted-progresses-selection-container',
}
const selectedIds = ref<Set<number>>(new Set())

/** 状态的显示顺序: 正在动的排最前，失败的沉到最后 */
const STATE_ORDER: Record<string, number> = { Downloading: 0, Pending: 1, Paused: 2, Failed: 3 }

const uncompletedProgresses = computed<[number, ProgressData][]>(() =>
  Array.from(store.progresses.entries())
    .filter(([, { state }]) => state !== 'Completed')
    // sort是稳定的: 同一状态里保持入队顺序
    .sort((a, b) => (STATE_ORDER[a[1].state] ?? 9) - (STATE_ORDER[b[1].state] ?? 9)),
)

// 下载健康(每5秒轮询一次): 有站点在冷却/降速时提示，并提供「重试失败任务」
const sourceHealth = ref<SourceHealthSnapshot[]>([])
const healthTimer = window.setInterval(() => {
  // 这条指令不会失败，只有IPC断开才会reject: 取不到就保留上一次的快照，不让轮询报错刷屏
  commands.getDownloadHealth().then((snapshot) => {
    sourceHealth.value = snapshot
  })
}, 5000)
onBeforeUnmount(() => window.clearInterval(healthTimer))
const unhealthySources = computed(() => sourceHealth.value.filter((h) => h.status !== 'closed' || h.slowLevel > 0))
const failedCount = computed(() => Array.from(store.progresses.values()).filter((p) => p.state === 'Failed').length)

async function retryFailed() {
  const result = await commands.retryFailedDownloadTasks()
  if (result.status === 'error') {
    message.error(`${result.error.err_title}: ${result.error.message}`)
    return
  }
  message.success(t('progresses.retryFailedDone', { count: result.data }))
}

// 可暂停(排队中/下载中)与已暂停的任务数，大于0才显示对应的全局按钮
const pausableCount = computed(
  () => Array.from(store.progresses.values()).filter((p) => p.state === 'Pending' || p.state === 'Downloading').length,
)
const pausedCount = computed(() => Array.from(store.progresses.values()).filter((p) => p.state === 'Paused').length)

/** 勾选的任务里可暂停/可继续的个数 */
const selectedPausableCount = computed(
  () =>
    [...selectedIds.value].filter((id) => {
      const state = store.progresses.get(id)?.state
      return state === 'Pending' || state === 'Downloading'
    }).length,
)
const selectedPausedCount = computed(() => [...selectedIds.value].filter((id) => store.progresses.get(id)?.state === 'Paused').length)

async function pauseAll() {
  const count = await pauseAllDownloadTasks(store.progresses)
  if (count > 0) {
    message.info(t('progresses.pauseAllDone', { count }))
  }
}

async function resumeAll() {
  const count = await resumeAllDownloadTasks(store.progresses)
  if (count > 0) {
    message.info(t('progresses.resumeAllDone', { count }))
  }
}

function isSelected(chapterId: number): boolean {
  return selectedIds.value.has(chapterId)
}

function toggleSelected(chapterId: number, selected: boolean) {
  if (selected) {
    selectedIds.value.add(chapterId)
  } else {
    selectedIds.value.delete(chapterId)
  }
}

function selectAll() {
  uncompletedProgresses.value.forEach(([chapterId]) => selectedIds.value.add(chapterId))
}

watchEffect(() => {
  // 任务完成/被删掉后把它的勾选去掉
  const uncompletedIds = new Set(uncompletedProgresses.value.map(([chapterId]) => chapterId))
  for (const id of selectedIds.value) {
    if (!uncompletedIds.has(id)) {
      selectedIds.value.delete(id)
    }
  }
})

function extractIds(elements: Element[]): number[] {
  return elements
    .map((element) => element.getAttribute('data-key'))
    .filter(Boolean)
    .map(Number)
}

function updateSelectedIds({
  store: {
    changed: { added },
  },
}: SelectionEvent) {
  // 拖动只做加选: 往回拖经过已选的行时不清掉原来的勾选(要取消用勾选框/清除)
  extractIds(added).forEach((id) => selectedIds.value.add(id))
}

function unselectAll({ event, selection }: SelectionEvent) {
  if (!event?.ctrlKey && !event?.metaKey) {
    selection.clearSelection()
    selectedIds.value.clear()
  }
}

const dropdownX = ref<number>(0)
const dropdownY = ref<number>(0)
const dropdownShowing = ref<boolean>(false)
const dropdownOptions = computed<DropdownOption[]>(() => [
  {
    label: t('progresses.menu.selectAll'),
    key: 'select-all',
    props: {
      onClick: () => {
        selectAll()
        dropdownShowing.value = false
      },
    },
  },
  {
    label: t('checkboxMenu.uncheckAll'),
    key: 'clear',
    props: {
      onClick: () => {
        selectedIds.value.clear()
        dropdownShowing.value = false
      },
    },
  },
])

/** 对勾选的任务逐个执行一个操作 */
async function runOnSelected(action: (chapterId: number) => Promise<{ status: 'ok' | 'error'; error?: CommandError }>) {
  for (const chapterId of [...selectedIds.value]) {
    const result = await action(chapterId)
    if (result.status === 'error') {
      console.error(result.error)
    }
  }
}

function pauseSelected() {
  // 只有排队中/下载中的能暂停
  return runOnSelected(async (chapterId) => {
    const state = store.progresses.get(chapterId)?.state
    return state === 'Pending' || state === 'Downloading' ? commands.pauseDownloadTask(chapterId) : { status: 'ok' as const }
  })
}

function resumeSelected() {
  // 只有已暂停的需要恢复
  return runOnSelected(async (chapterId) =>
    store.progresses.get(chapterId)?.state === 'Paused' ? commands.resumeDownloadTask(chapterId) : { status: 'ok' as const },
  )
}

function deleteSelected() {
  return runOnSelected((chapterId) => commands.deleteDownloadTask(chapterId))
}

async function showDropdown(e: MouseEvent) {
  dropdownShowing.value = false
  await nextTick()
  dropdownShowing.value = true
  dropdownX.value = e.clientX
  dropdownY.value = e.clientY
}

const UncompletedProgress = defineComponent({
  name: 'UncompletedProgress',
  props: {
    p: {
      type: Object as PropType<ProgressData>,
      required: true,
    },
  },
  setup(props) {
    async function onDoubleClick() {
      const chapterId = props.p.chapterInfo.chapterId
      if (props.p.state === 'Downloading' || props.p.state === 'Pending') {
        const result = await commands.pauseDownloadTask(chapterId)
        if (result.status === 'error') {
          console.error(result.error)
        }
      } else if (props.p.state === 'Paused') {
        const result = await commands.resumeDownloadTask(chapterId)
        if (result.status === 'error') {
          console.error(result.error)
        }
      } else {
        const progressData = store.progresses.get(chapterId)
        if (progressData === undefined) {
          return
        }
        const { comic } = progressData
        // 自定义漫画源的章节要先用extractor重新解析出图片链接
        if (comic.source != null) {
          await sourceStore.recreateTask(comic, chapterId, (text) => message.error(text))
          return
        }
        const result = await commands.createDownloadTask(comic, chapterId)
        if (result.status === 'error') {
          console.error(result.error)
        }
      }
    }

    const progressStatus = computed<ProgressProps['status']>(() => {
      if (props.p.state === 'Completed') {
        return 'success'
      } else if (props.p.state === 'Paused') {
        return 'warning'
      } else if (props.p.state === 'Failed') {
        return 'error'
      } else {
        return 'default'
      }
    })

    const colorClass = computed<string>(() => {
      if (props.p.state === 'Downloading') {
        return 'text-blue-500'
      } else if (props.p.state === 'Pending') {
        return 'text-gray-500'
      } else if (props.p.state === 'Paused') {
        return 'text-yellow-500'
      } else if (props.p.state === 'Failed') {
        return 'text-red-500'
      }
      return ''
    })

    const ProgressContent = () => {
      if (Number.isNaN(props.p.percentage)) {
        return <div class="ml-auto">{props.p.indicator}</div>
      }

      return (
        <NProgress
          class={colorClass.value}
          status={progressStatus.value}
          percentage={props.p.percentage}
          processing={props.p.state === 'Downloading'}>
          {props.p.indicator}
        </NProgress>
      )
    }

    return () => (
      <div
        data-key={props.p.chapterInfo.chapterId}
        class={[
          'selectable flex items-center gap-2 p-2 mb-2 rounded-lg',
          isSelected(props.p.chapterInfo.chapterId) ? 'selected shadow-md' : 'hover:bg-gray-1',
        ]}
        title={t('progresses.rowHint')}
        onDblclick={onDoubleClick}>
        <NCheckbox
          class="flex-shrink-0"
          checked={isSelected(props.p.chapterInfo.chapterId)}
          aria-label={t('progresses.selectTask', { title: props.p.chapterInfo.chapterTitle })}
          onUpdate:checked={(checked: boolean) => toggleSelected(props.p.chapterInfo.chapterId, checked)}
        />
        <div class="flex-1 min-w-0">
          <div class="text-ellipsis whitespace-nowrap overflow-hidden" title={props.p.comic.name}>
            {props.p.comic.name}
          </div>
          <div class="text-ellipsis whitespace-nowrap overflow-hidden text-sm" title={props.p.chapterInfo.chapterTitle}>
            {props.p.chapterInfo.chapterTitle}
          </div>
          <div class={`flex items-center mt-1 ${colorClass.value}`}>
            <NIcon class={[colorClass.value, 'mr-2 flex-shrink-0']} size={18}>
              {props.p.state === 'Downloading' && <PhCloudArrowDown />}
              {props.p.state === 'Pending' && <PhClock />}
              {props.p.state === 'Paused' && <PhPause />}
              {props.p.state === 'Failed' && <PhWarningCircle />}
            </NIcon>
            <ProgressContent />
          </div>
        </div>
      </div>
    )
  },
})
</script>

<template>
  <div class="uncompleted-progresses-selection-container h-full flex flex-col px-2" @contextmenu="showDropdown">
    <SelectionArea :options="selectionOptions" @move="updateSelectedIds" @start="unselectAll" />
    <div class="pane-toolbar gap-1">
      <span v-for="h in unhealthySources" :key="h.sourceKey" class="text-xs text-orange">
        {{ t('progresses.sourceUnhealthy', { source: h.sourceKey, status: t(`progresses.health.${h.status}`) })
        }}{{ h.slowLevel > 0 ? t('progresses.slowSuffix', { level: h.slowLevel }) : '' }}
      </span>
      <n-button v-if="failedCount > 0" size="tiny" type="warning" secondary @click="retryFailed">
        {{ t('progresses.retryFailed', { count: failedCount }) }}
      </n-button>
      <div class="ml-auto flex items-center flex-wrap justify-end gap-1">
        <n-button size="tiny" secondary :disabled="uncompletedProgresses.length === 0" @click="selectAll">
          <template #icon>
            <n-icon size="14">
              <PhChecks />
            </n-icon>
          </template>
          {{ t('progresses.menu.selectAll') }}
        </n-button>
        <n-button size="tiny" secondary :disabled="selectedIds.size === 0" @click="selectedIds.clear()">
          {{ t('checkboxMenu.uncheckAll') }}
        </n-button>
        <!-- 全局暂停/恢复: 不用勾选就能一键暂停或恢复整个队列 -->
        <n-button v-if="pausedCount > 0" size="tiny" type="info" secondary @click="resumeAll">
          {{ t('progresses.resumeAll', { count: pausedCount }) }}
        </n-button>
        <n-button v-if="pausableCount > 0" size="tiny" secondary @click="pauseAll">
          {{ t('progresses.pauseAll', { count: pausableCount }) }}
        </n-button>
      </div>
    </div>
    <div class="flex-1 min-h-0 overflow-auto select-none py-2">
      <n-empty v-if="uncompletedProgresses.length === 0" class="mt-6" :description="t('progresses.emptyUncompleted')" />
      <UncompletedProgress v-for="[, p] in uncompletedProgresses" :key="p.chapterInfo.chapterId" :p="p" />
    </div>
    <!-- 勾选了任务才出现的批量操作栏 -->
    <div v-if="selectedIds.size > 0" class="pane-actionbar">
      <span class="text-sm whitespace-nowrap select-none">{{ t('progresses.selectedCount', { count: selectedIds.size }) }}</span>
      <n-button size="small" secondary :disabled="selectedPausableCount === 0" @click="pauseSelected">
        <template #icon>
          <n-icon size="16">
            <PhPause />
          </n-icon>
        </template>
        {{ t('progresses.menu.pause') }}
      </n-button>
      <n-button size="small" secondary :disabled="selectedPausedCount === 0" @click="resumeSelected">
        <template #icon>
          <n-icon size="16">
            <PhCaretRight />
          </n-icon>
        </template>
        {{ t('progresses.menu.resume') }}
      </n-button>
      <n-button size="small" type="error" secondary class="ml-auto" @click="deleteSelected">
        <template #icon>
          <n-icon size="16">
            <PhTrash />
          </n-icon>
        </template>
        {{ t('progresses.menu.delete') }}
      </n-button>
    </div>
    <n-dropdown
      placement="bottom-start"
      trigger="manual"
      :x="dropdownX"
      :y="dropdownY"
      :options="dropdownOptions"
      :show="dropdownShowing"
      :on-clickoutside="() => (dropdownShowing = false)" />
  </div>
</template>

<style scoped>
.uncompleted-progresses-selection-container .selected {
  @apply bg-[rgb(204,232,255)];
}

:global(.selection-area) {
  @apply bg-[rgba(46,115,252,0.5)];
}
</style>
