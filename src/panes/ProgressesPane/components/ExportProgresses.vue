<script setup lang="tsx">
import { commands, events } from '../../../bindings.ts'
import { computed, defineComponent, nextTick, onMounted, onUnmounted, PropType, ref, watchEffect } from 'vue'
import { useI18n } from 'vue-i18n'
import { DropdownOption, NButton, NDropdown, NEmpty, NIcon, NProgress } from 'naive-ui'
import { PhChecks, PhCircleNotch, PhFolderOpen, PhTrash } from '@phosphor-icons/vue'
import { PartialSelectionOptions, SelectionArea, SelectionEvent } from '@viselect/vue'
import { useStore } from '../../../store.ts'
import IconButton from '../../../components/IconButton.vue'

const { t } = useI18n()

type ProgressState = 'Processing' | 'Error' | 'End'

export interface ProgressData {
  uuid: string
  exportType: 'cbz' | 'pdf'
  state: ProgressState
  comicTitle: string
  current: number
  total: number
  percentage: number
  indicator: string
  chapterExportDir?: string
  comicId?: number
}

const store = useStore()
const selectionOptions: PartialSelectionOptions = {
  selectables: '.selectable',
  features: { deselectOnBlur: true },
  boundaries: '.export-progresses-selection-container',
}
const selectedIds = ref<Set<string>>(new Set())
const { dropdownX, dropdownY, dropdownShowing, dropdownOptions, showDropdown } = useDropdown()

const progresses = ref<Map<string, ProgressData>>(new Map())

watchEffect(() => {
  // 保证selectedIds中的uuid在progresses中存在
  const uuids = new Set(progresses.value.keys())
  for (const uuid of selectedIds.value) {
    if (!uuids.has(uuid)) {
      selectedIds.value.delete(uuid)
    }
  }
})

async function syncPickedAndDownloadedComic(comicId: number) {
  const pickedComic = store.pickedComic?.id === comicId ? store.pickedComic : undefined
  const downloadedComic = store.downloadedComics.find((comic) => comic.id === comicId)

  if (pickedComic === undefined && downloadedComic === undefined) {
    return
  }

  const comic = pickedComic ?? downloadedComic
  if (comic === undefined) {
    return
  }

  const result = await commands.getSyncedComic(comic)
  if (result.status !== 'ok') {
    return
  }

  if (pickedComic !== undefined) {
    Object.assign(pickedComic, result.data)
  }
  if (downloadedComic !== undefined) {
    Object.assign(downloadedComic, result.data)
  }
}

let unListenExportCbzEvent: undefined | (() => void)
let unListenExportPdfEvent: undefined | (() => void)

onMounted(() => {
  events.exportCbzEvent
    .listen(async ({ payload: exportEvent }) => {
      if (exportEvent.event === 'Start') {
        const { uuid, comicTitle, total } = exportEvent.data
        progresses.value.set(uuid, {
          uuid,
          exportType: 'cbz',
          state: 'Processing',
          comicTitle,
          current: 0,
          total,
          percentage: 0,
          indicator: t('progresses.export.cbzCreating'),
        })
      } else if (exportEvent.event === 'Progress') {
        const { uuid, current } = exportEvent.data
        const progressData = progresses.value.get(uuid)
        if (progressData !== undefined) {
          progressData.state = 'Processing'
          progressData.current = current
          progressData.percentage = progressData.total === 0 ? 100 : (current / progressData.total) * 100
          progressData.indicator = `${t('progresses.export.cbzCreating')} ${current}/${progressData.total}`
        }
      } else if (exportEvent.event === 'Error') {
        const { uuid } = exportEvent.data
        const progressData = progresses.value.get(uuid)
        if (progressData !== undefined) {
          progressData.state = 'Error'
          progressData.indicator = t('progresses.export.cbzFailed')
        }
      } else if (exportEvent.event === 'End') {
        const { uuid, comicId, chapterExportDir } = exportEvent.data
        const progressData = progresses.value.get(uuid)
        if (progressData !== undefined) {
          progressData.state = 'End'
          progressData.current = progressData.total
          progressData.percentage = 100
          progressData.chapterExportDir = chapterExportDir
          progressData.comicId = comicId
          progressData.indicator = t('progresses.export.cbzDone')
        }
        await syncPickedAndDownloadedComic(comicId)
      }
    })
    .then((unListenFn) => {
      unListenExportCbzEvent = unListenFn
    })

  events.exportPdfEvent
    .listen(async ({ payload: exportEvent }) => {
      if (exportEvent.event === 'CreateStart') {
        const { uuid, comicTitle, total } = exportEvent.data
        progresses.value.set(uuid, {
          uuid,
          exportType: 'pdf',
          state: 'Processing',
          comicTitle,
          current: 0,
          total,
          percentage: 0,
          indicator: t('progresses.export.pdfCreating'),
        })
      } else if (exportEvent.event === 'CreateProgress') {
        const { uuid, current } = exportEvent.data
        const progressData = progresses.value.get(uuid)
        if (progressData !== undefined) {
          progressData.state = 'Processing'
          progressData.current = current
          progressData.percentage = progressData.total === 0 ? 100 : (current / progressData.total) * 100
          progressData.indicator = `${t('progresses.export.pdfCreating')} ${current}/${progressData.total}`
        }
      } else if (exportEvent.event === 'CreateError') {
        const { uuid } = exportEvent.data
        const progressData = progresses.value.get(uuid)
        if (progressData !== undefined) {
          progressData.state = 'Error'
          progressData.indicator = t('progresses.export.pdfFailed')
        }
      } else if (exportEvent.event === 'CreateEnd') {
        const { uuid, comicId, chapterExportDir } = exportEvent.data
        const progressData = progresses.value.get(uuid)
        if (progressData !== undefined) {
          progressData.state = 'End'
          progressData.current = progressData.total
          progressData.percentage = 100
          progressData.chapterExportDir = chapterExportDir
          progressData.comicId = comicId
          progressData.indicator = t('progresses.export.pdfDone')
        }
        await syncPickedAndDownloadedComic(comicId)
      } else if (exportEvent.event === 'MergeStart') {
        const { uuid, comicTitle, total } = exportEvent.data
        progresses.value.set(uuid, {
          uuid,
          exportType: 'pdf',
          state: 'Processing',
          comicTitle,
          current: 0,
          total,
          percentage: 0,
          indicator: t('progresses.export.pdfMerging'),
        })
      } else if (exportEvent.event === 'MergeProgress') {
        const { uuid, current } = exportEvent.data
        const progressData = progresses.value.get(uuid)
        if (progressData !== undefined) {
          progressData.state = 'Processing'
          progressData.current = current
          progressData.percentage = progressData.total === 0 ? 100 : (current / progressData.total) * 100
          progressData.indicator = `${t('progresses.export.pdfMerging')} ${current}/${progressData.total}`
        }
      } else if (exportEvent.event === 'MergeError') {
        const { uuid } = exportEvent.data
        const progressData = progresses.value.get(uuid)
        if (progressData !== undefined) {
          progressData.state = 'Error'
          progressData.indicator = t('progresses.export.pdfMergeFailed')
        }
      } else if (exportEvent.event === 'MergeEnd') {
        const { uuid, comicId, chapterExportDir } = exportEvent.data
        const progressData = progresses.value.get(uuid)
        if (progressData !== undefined) {
          progressData.state = 'End'
          progressData.current = progressData.total
          progressData.percentage = 100
          progressData.chapterExportDir = chapterExportDir
          progressData.comicId = comicId
          progressData.indicator = t('progresses.export.pdfMergeDone')
        }
      }
    })
    .then((unListenFn) => {
      unListenExportPdfEvent = unListenFn
    })
})

onUnmounted(() => {
  unListenExportCbzEvent?.()
  unListenExportPdfEvent?.()
})

function extractIds(elements: Element[]): string[] {
  return elements
    .map((element) => element.getAttribute('data-key'))
    .filter(Boolean)
    .filter((uuid) => uuid !== null)
}

function updateSelectedIds({
  store: {
    changed: { added, removed },
  },
}: SelectionEvent) {
  extractIds(added).forEach((uuid) => selectedIds.value.add(uuid))
  extractIds(removed).forEach((uuid) => selectedIds.value.delete(uuid))
}

function unselectAll({ event, selection }: SelectionEvent) {
  if (!event?.ctrlKey && !event?.metaKey) {
    selection.clearSelection()
    selectedIds.value.clear()
  }
}

/** 已经结束/失败的导出记录(进行中的不能选) */
const selectableCount = computed(() => [...progresses.value.values()].filter((p) => p.state !== 'Processing').length)

function selectAll() {
  progresses.value.forEach((p, uuid) => {
    if (p.state !== 'Processing') {
      selectedIds.value.add(uuid)
    }
  })
}

/** 把勾选的记录从列表里移掉(只是清掉记录，不删已经导出的文件) */
function deleteSelected() {
  selectedIds.value.forEach((uuid) => progresses.value.delete(uuid))
  selectedIds.value.clear()
}

function useDropdown() {
  const dropdownX = ref<number>(0)
  const dropdownY = ref<number>(0)
  const dropdownShowing = ref<boolean>(false)
  const dropdownOptions = computed<DropdownOption[]>(() => [
    {
      label: t('checkboxMenu.selectAll'),
      key: 'check-all',
      icon: () => (
        <NIcon size="20">
          <PhChecks />
        </NIcon>
      ),
      props: {
        onClick: () => {
          progresses.value.forEach((p, uuid) => {
            if (p.state !== 'Processing') {
              selectedIds.value.add(uuid)
            }
          })
          dropdownShowing.value = false
        },
      },
    },
    {
      label: t('progresses.menu.delete'),
      key: 'delete',
      icon: () => (
        <NIcon size="20">
          <PhTrash />
        </NIcon>
      ),
      props: {
        onClick: () => {
          selectedIds.value.forEach((uuid) => progresses.value.delete(uuid))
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

  return {
    dropdownX,
    dropdownY,
    dropdownShowing,
    dropdownOptions,
    showDropdown,
  }
}

const ExportProgress = defineComponent({
  name: 'ExportProgress',
  props: {
    uuid: {
      type: String,
      required: true,
    },
    p: {
      type: Object as PropType<ProgressData>,
      required: true,
    },
  },
  setup(props) {
    const progressSelectable = computed(() => props.p.state !== 'Processing')
    const selectableClass = computed(() => {
      return ['selectable', selectedIds.value.has(props.uuid) ? 'selected shadow-md' : 'hover:bg-gray-1']
    })

    function onContextMenu() {
      if (selectedIds.value.has(props.p.uuid)) {
        return
      }
      selectedIds.value.clear()
      selectedIds.value.add(props.p.uuid)
    }

    async function showChapterExportDirInFileManager() {
      if (props.p.chapterExportDir === undefined) {
        return
      }

      const result = await commands.showPathInFileManager(props.p.chapterExportDir)
      if (result.status === 'error') {
        console.error(result.error)
      }
    }

    return () => (
      <div
        data-key={props.uuid}
        class={[
          'flex flex-col border border-solid rounded-md border-gray-2 p-1 mb-2',
          progressSelectable.value && selectableClass.value,
        ]}
        onContextmenu={progressSelectable.value ? onContextMenu : undefined}>
        <div class="text-ellipsis whitespace-nowrap overflow-hidden" title={props.p.comicTitle}>
          {props.p.comicTitle}
        </div>

        {props.p.state === 'Processing' && (
          <div class="flex">
            <NIcon class="text-blue-5 mr-2" size={20}>
              <PhCircleNotch class="animate-spin" />
            </NIcon>
            <NProgress class="text-blue-5" percentage={props.p.percentage} processing>
              {props.p.indicator}
            </NProgress>
          </div>
        )}
        {props.p.state === 'Error' && (
          <NProgress class="text-red-5" status="error" percentage={props.p.percentage}>
            {props.p.indicator}
          </NProgress>
        )}
        {props.p.state === 'End' && (
          <div class="text-green-5 flex items-center ml-auto">
            <span>{props.p.indicator}</span>
          </div>
        )}
        {props.p.chapterExportDir !== undefined && (
          <IconButton class="ml-auto" title={t('progresses.export.openExportDir')} onClick={showChapterExportDirInFileManager}>
            <PhFolderOpen size={24} />
          </IconButton>
        )}
      </div>
    )
  },
})
</script>

<template>
  <div class="h-full export-progresses-selection-container px-2 flex flex-col" @contextmenu="showDropdown">
    <SelectionArea :options="selectionOptions" @move="updateSelectedIds" @start="unselectAll" />
    <!-- 选择栏: 全选/清除/移除记录都是看得见的按钮(进行中的导出不能选) -->
    <div class="pane-toolbar pane-toolbar--tight gap-1">
      <span class="text-sm text-gray select-none truncate">{{ t('progresses.export.recordCount', { count: progresses.size }) }}</span>
      <div class="ml-auto flex items-center gap-1">
        <n-button size="tiny" secondary :disabled="selectableCount === 0" @click="selectAll">
          {{ t('checkboxMenu.selectAll') }}
        </n-button>
        <n-button size="tiny" secondary :disabled="selectedIds.size === 0" @click="selectedIds.clear()">
          {{ t('checkboxMenu.uncheckAll') }}
        </n-button>
        <n-button size="tiny" type="error" secondary :disabled="selectedIds.size === 0" @click="deleteSelected">
          {{ t('progresses.export.removeRecords', { count: selectedIds.size }) }}
        </n-button>
      </div>
    </div>
    <div class="flex flex-col flex-1 min-h-0 overflow-auto py-2">
      <n-empty v-if="progresses.size === 0" class="mt-6" :description="t('progresses.export.empty')" />
      <ExportProgress v-for="[uuid, p] in progresses" :key="uuid" :p="p" :uuid="uuid" />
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
.export-progresses-selection-container {
  @apply select-none overflow-auto;
}

.export-progresses-selection-container .selected {
  @apply bg-[rgb(204,232,255)];
}
</style>
