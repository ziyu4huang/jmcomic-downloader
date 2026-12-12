<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { commands, events } from '../../bindings.ts'
import type { DownloadEvent, DownloadTaskState } from '../../bindings.ts'
import { open } from '@tauri-apps/plugin-dialog'
import { PhFolderOpen, PhGearSix } from '@phosphor-icons/vue'
import { useStore } from '../../store.ts'
import SettingsDialog from '../../dialogs/SettingsDialog/SettingsDialog.vue'
import UncompletedProgresses from './components/UncompletedProgresses.vue'
import CompletedProgresses from './components/CompletedProgresses.vue'
import { ProgressData } from '../../types.ts'
import ExportProgresses from './components/ExportProgresses.vue'
import { queueSnapshotToProgresses } from './queueSnapshot.ts'
import { NButton, NIcon, NInput, NInputGroup, NInputGroupLabel, NTabPane, NTabs } from 'naive-ui'

const { t } = useI18n()

const store = useStore()

/** 折叠摘要列生效时父组件把整个进度区藏起来(v-show，组件保持挂载，事件监听不断) */
defineProps<{
  collapsed?: boolean
}>()

const settingsDialogShowing = ref<boolean>(false)

let unListenDownloadEvent: (() => void) | undefined

/** 按任务状态拼进度提示文案(TaskUpdate事件与启动快照共用，保证文案一致) */
function buildIndicator(state: DownloadTaskState, done: number, total: number): string {
  let indicator = ''
  if (state === 'Pending') {
    indicator = t('downloadState.queue')
  } else if (state === 'Downloading') {
    indicator = t('downloadState.downloading')
  } else if (state === 'Paused') {
    indicator = t('downloadState.paused')
  } else if (state === 'Completed') {
    indicator = t('downloadState.completed')
  } else if (state === 'Failed') {
    indicator = t('downloadState.failed')
  }
  if (total !== 0) {
    indicator += ` ${done}/${total}`
  }
  return indicator
}

async function handleDownloadEvent(payload: DownloadEvent) {
  const { event, data } = payload
  if (event === 'Speed') {
    store.downloadSpeed = data.speed
  } else if (event === 'Sleeping') {
    const progressData = store.progresses.get(data.chapterId)
    if (progressData !== undefined) {
      progressData.indicator = t('downloadState.sleeping', { seconds: data.remainingSec })
    }
  } else if (event === 'Resolving') {
    const progressData = store.progresses.get(data.chapterId)
    if (progressData !== undefined) {
      progressData.indicator = t('downloadState.resolving', { attempt: data.attempt, max: data.maxAttempts })
    }
  } else if (event === 'TaskCreate') {
    const { chapterInfo, downloadedImgCount, totalImgCount } = data

    store.progresses.set(chapterInfo.chapterId, {
      ...data,
      percentage: 0,
      indicator: t('downloadState.queueWithCount', { done: downloadedImgCount, total: totalImgCount }),
    })
  } else if (event === 'TaskUpdate') {
    const { chapterId, state, downloadedImgCount, totalImgCount } = data

    const progressData = store.progresses.get(chapterId)
    if (progressData === undefined) {
      return
    }

    progressData.state = state
    progressData.downloadedImgCount = downloadedImgCount
    progressData.totalImgCount = totalImgCount

    if (state === 'Completed') {
      progressData.chapterInfo.isDownloaded = true
      await syncPickedComic()
      await syncComicInSearch(progressData)
      await syncComicInFavorite(progressData)
      await syncComicInWeekly(progressData)
    }

    progressData.percentage = (downloadedImgCount / totalImgCount) * 100

    progressData.indicator = buildIndicator(state, downloadedImgCount, totalImgCount)
  } else if (event === 'TaskDelete') {
    store.progresses.delete(data.chapterId)
  }
}

/** 快照是否已填充完成：填充完成前事件先进缓冲区，之后按序回放 */
let snapshotLoaded = false
const bufferedDownloadEvents: DownloadEvent[] = []

onMounted(async () => {
  await events.downloadEvent
    .listen(async ({ payload }) => {
      // 快照与事件之间不丢也不乱：监听先注册(事件缓冲)，快照是监听之后拉的一致视图
      if (!snapshotLoaded) {
        bufferedDownloadEvents.push(payload)
        return
      }
      await handleDownloadEvent(payload)
    })
    .then((unListenFn) => {
      unListenDownloadEvent = unListenFn
    })

  // 后端启动恢复的队列不发TaskCreate事件(启动阶段前端收不到)，从快照补全进度表
  const result = await commands.getDownloadTasks()
  if (result.status === 'ok') {
    for (const [chapterId, progress] of queueSnapshotToProgresses(result.data, buildIndicator)) {
      if (!store.progresses.has(chapterId)) {
        store.progresses.set(chapterId, progress)
      }
    }
  }

  snapshotLoaded = true
  for (const payload of bufferedDownloadEvents.splice(0)) {
    await handleDownloadEvent(payload)
  }
})

onUnmounted(() => {
  unListenDownloadEvent?.()
})

async function syncPickedComic() {
  if (store.pickedComic === undefined) {
    return
  }
  const result = await commands.getSyncedComic(store.pickedComic)
  if (result.status === 'error') {
    console.error(result.error)
    return
  }
  Object.assign(store.pickedComic, result.data)
}

async function syncComicInSearch(progressData: ProgressData) {
  if (store.searchResult === undefined) {
    return
  }
  const comic = store.searchResult.content.find((comic) => comic.id === progressData.comic.id)
  if (comic === undefined) {
    return
  }
  const result = await commands.getSyncedComicInSearch(comic)
  if (result.status === 'error') {
    console.error(result.error)
    return
  }
  Object.assign(comic, result.data)
}

async function syncComicInFavorite(progressData: ProgressData) {
  if (store.getFavoriteResult === undefined) {
    return
  }
  const comic = store.getFavoriteResult.list.find((comic) => comic.id === progressData.comic.id)
  if (comic === undefined) {
    return
  }
  const result = await commands.getSyncedComicInFavorite(comic)
  if (result.status === 'error') {
    console.error(result.error)
    return
  }
  Object.assign(comic, result.data)
}

async function syncComicInWeekly(progressData: ProgressData) {
  if (store.getWeeklyResult === undefined) {
    return
  }
  const comic = store.getWeeklyResult.list.find((comic) => comic.id === progressData.comic.id)
  if (comic === undefined) {
    return
  }
  const result = await commands.getSyncedComicInWeekly(comic)
  if (result.status === 'error') {
    console.error(result.error)
    return
  }
  Object.assign(comic, result.data)
}

async function showDownloadDirInFileManager() {
  if (store.config === undefined) {
    return
  }
  const result = await commands.showPathInFileManager(store.config.downloadDir)
  if (result.status === 'error') {
    console.error(result.error)
  }
}

async function selectDownloadDir() {
  if (store.config === undefined) {
    return
  }

  const selectedDirPath = await open({ directory: true })
  if (selectedDirPath === null) {
    return
  }

  store.config.downloadDir = selectedDirPath
}
</script>

<template>
  <div v-if="store.config !== undefined" v-show="!collapsed" class="flex flex-col flex-1 overflow-auto">
    <div class="flex gap-1 box-border px-2 pt-2.5">
      <n-input-group class="">
        <n-input-group-label size="small">{{ t('progresses.downloadDir') }}</n-input-group-label>
        <n-input v-model:value="store.config.downloadDir" size="small" readonly @click="selectDownloadDir" />
        <n-button class="w-10" size="small" @click="showDownloadDirInFileManager">
          <template #icon>
            <n-icon size="20">
              <PhFolderOpen />
            </n-icon>
          </template>
        </n-button>
      </n-input-group>
      <n-button size="small" @click="settingsDialogShowing = true">
        <template #icon>
          <n-icon size="20">
            <PhGearSix />
          </n-icon>
        </template>
        {{ t('progresses.config') }}
      </n-button>
    </div>
    <n-tabs class="h-full overflow-auto" v-model:value="store.progressesPaneTabName" type="line" size="small">
      <n-tab-pane class="h-full p-0! overflow-auto" name="uncompleted" :tab="t('progresses.tab.uncompleted')">
        <UncompletedProgresses />
      </n-tab-pane>
      <n-tab-pane class="h-full p-0! overflow-auto" name="completed" :tab="t('progresses.tab.completed')">
        <CompletedProgresses />
      </n-tab-pane>
      <n-tab-pane class="h-full p-0! overflow-auto" name="export" :tab="t('progresses.tab.export')" display-directive="show">
        <ExportProgresses />
      </n-tab-pane>

      <template #suffix>
        <span class="whitespace-nowrap text-ellipsis overflow-hidden">{{ store.downloadSpeed }}</span>
      </template>
    </n-tabs>
    <SettingsDialog v-model:showing="settingsDialogShowing" />
  </div>
</template>
