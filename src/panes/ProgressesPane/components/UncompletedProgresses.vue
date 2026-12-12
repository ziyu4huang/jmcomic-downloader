<script setup lang="tsx">
import { ProgressData } from '../../../types.ts'
import { ref, watchEffect, computed, nextTick, useTemplateRef, defineComponent, PropType, onBeforeUnmount } from 'vue'
import { useI18n } from 'vue-i18n'
import { hintKey } from '../../../pointer.ts'
import { PartialSelectionOptions, SelectionArea, SelectionEvent } from '@viselect/vue'
import { commands } from '../../../bindings.ts'
import type { SourceHealthSnapshot } from '../../../bindings.ts'
import { NButton, DropdownOption, NDropdown, NIcon, NProgress, ProgressProps, useMessage } from 'naive-ui'
import { useStore } from '../../../store.ts'
import { useSourceStore } from '../../../source/sourceStore.ts'
import {
  PhPause,
  PhChecks,
  PhTrash,
  PhCaretRight,
  PhCloudArrowDown,
  PhClock,
  PhWarningCircle,
} from '@phosphor-icons/vue'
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
const selectionAreaRef = useTemplateRef('selectionAreaRef')
const selectedIds = ref<Set<number>>(new Set())
const selectableRefs = useTemplateRef('selectableRefs')

const uncompletedProgresses = computed<[number, ProgressData][]>(() =>
  Array.from(store.progresses.entries())
    .filter(([, { state }]) => state !== 'Completed')
    .sort((a, b) => b[1].totalImgCount - a[1].totalImgCount),
)

// 下载健康(每5秒轮询一次): 有站点在冷却/降速时提示，并提供「重试失败任务」
const sourceHealth = ref<SourceHealthSnapshot[]>([])
const healthTimer = window.setInterval(async () => {
  sourceHealth.value = await commands.getDownloadHealth()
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

watchEffect(() => {
  // 只保留未完成的章节id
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
    changed: { added, removed },
  },
}: SelectionEvent) {
  extractIds(added).forEach((id) => selectedIds.value.add(id))
  extractIds(removed).forEach((id) => selectedIds.value.delete(id))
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
    icon: () => (
      <NIcon size="20">
        <PhChecks />
      </NIcon>
    ),
    props: {
      onClick: () => {
        if (selectionAreaRef.value === undefined || selectableRefs.value === null) {
          dropdownShowing.value = false
          return
        }
        const selection = selectionAreaRef.value?.selection
        if (selection === undefined) {
          dropdownShowing.value = false
          return
        }
        selection.select(selectableRefs.value.map((ref) => ref?.$el))
        dropdownShowing.value = false
      },
    },
  },
  {
    label: t('progresses.menu.resume'),
    key: 'resume',
    icon: () => (
      <NIcon size="20">
        <PhCaretRight />
      </NIcon>
    ),
    props: {
      onClick: () => {
        selectedIds.value.forEach(async (chapterId) => {
          const result = await commands.resumeDownloadTask(chapterId)
          if (result.status === 'error') {
            console.error(result.error)
          }
        })
        dropdownShowing.value = false
      },
    },
  },
  {
    label: t('progresses.menu.pause'),
    key: 'pause',
    icon: () => (
      <NIcon size="20">
        <PhPause />
      </NIcon>
    ),
    props: {
      onClick: () => {
        selectedIds.value.forEach(async (chapterId) => {
          const progressData = store.progresses.get(chapterId)
          if (progressData === undefined) {
            return
          }
          const { state } = progressData
          if (state === 'Completed' || state === 'Failed') {
            return
          }

          const result = await commands.pauseDownloadTask(chapterId)
          if (result.status === 'error') {
            console.error(result.error)
          }
        })
        dropdownShowing.value = false
      },
    },
  },
  {
    label: t('progresses.menu.delete'),
    key: 'cancel',
    icon: () => (
      <NIcon size="20">
        <PhTrash />
      </NIcon>
    ),
    props: {
      onClick: () => {
        selectedIds.value.forEach(async (chapterId) => {
          const result = await commands.deleteDownloadTask(chapterId)
          if (result.status === 'error') {
            console.error(result.error)
          }
        })
        dropdownShowing.value = false
      },
    },
  },
])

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

    function onContextMenu() {
      const chapterId = props.p.chapterInfo.chapterId
      if (selectedIds.value.has(chapterId)) {
        return
      }
      selectedIds.value.clear()
      selectedIds.value.add(chapterId)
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
      } else if (props.p.state === 'Completed') {
        return 'text-green-500'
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
        class={[
          'selectable p-3 mb-2 rounded-lg',
          selectedIds.value.has(props.p.chapterInfo.chapterId) ? 'selected shadow-md' : 'hover:bg-gray-1',
        ]}
        onDblclick={onDoubleClick}
        onContextmenu={onContextMenu}>
        <div class="grid grid-cols-[1fr_1fr]">
          <div class="text-ellipsis whitespace-nowrap overflow-hidden" title={props.p.comic.name}>
            {props.p.comic.name}
          </div>
          <div class="text-ellipsis whitespace-nowrap overflow-hidden" title={props.p.chapterInfo.chapterTitle}>
            {props.p.chapterInfo.chapterTitle}
          </div>
        </div>
        <div class={`flex items-center mt-1 ${colorClass.value}`}>
          <NIcon class={[colorClass.value, 'mr-2']} size={20}>
            {props.p.state === 'Downloading' && <PhCloudArrowDown />}
            {props.p.state === 'Pending' && <PhClock />}
            {props.p.state === 'Paused' && <PhPause />}
            {props.p.state === 'Failed' && <PhWarningCircle />}
          </NIcon>
          <ProgressContent />
        </div>
      </div>
    )
  },
})
</script>

<template>
  <div class="uncompleted-progresses-selection-container h-full flex flex-col px-2" @contextmenu="showDropdown">
    <SelectionArea ref="selectionAreaRef" :options="selectionOptions" @move="updateSelectedIds" @start="unselectAll" />
    <div class="flex items-center gap-2 select-none">
      <span v-for="h in unhealthySources" :key="h.sourceKey" class="text-xs text-orange">
        {{ t('progresses.sourceUnhealthy', { source: h.sourceKey, status: t(`progresses.health.${h.status}`) })
        }}{{ h.slowLevel > 0 ? t('progresses.slowSuffix', { level: h.slowLevel }) : '' }}
      </span>
      <n-button v-if="failedCount > 0" class="ml-auto" size="tiny" type="warning" secondary @click="retryFailed">
        {{ t('progresses.retryFailed', { count: failedCount }) }}
      </n-button>
      <span v-if="failedCount === 0" class="ml-auto select-none">{{ t(hintKey('progresses.hintDblclick')) }}</span>
      <!-- 全局暂停/恢复: 不用框选就能一键暂停或恢复整个队列 -->
      <n-button v-if="pausedCount > 0" size="tiny" type="info" secondary @click="resumeAll">
        {{ t('progresses.resumeAll', { count: pausedCount }) }}
      </n-button>
      <n-button v-if="pausableCount > 0" size="tiny" type="default" secondary @click="pauseAll">
        {{ t('progresses.pauseAll', { count: pausableCount }) }}
      </n-button>
    </div>
    <div class="h-full select-none">
      <UncompletedProgress
        ref="selectableRefs"
        v-for="[chapterId, p] in uncompletedProgresses"
        :key="chapterId"
        :data-key="chapterId"
        :p="p" />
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
.uncompleted-progresses-selection-container {
  @apply select-none overflow-auto;
}

.uncompleted-progresses-selection-container .selected {
  @apply bg-[rgb(204,232,255)];
}

:global(.selection-area) {
  @apply bg-[rgba(46,115,252,0.5)];
}
</style>
