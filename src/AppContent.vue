<script setup lang="tsx">
import { computed, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { commands } from './bindings.ts'
import { NAvatar, NButton, NIcon, NTabPane, NTabs, useMessage } from 'naive-ui'
import LoginDialog from './dialogs/LoginDialog.vue'
import SearchPane from './panes/SearchPane.vue'
import ChapterPane from './panes/ChapterPane/ChapterPane.vue'
import ProgressesPane from './panes/ProgressesPane/ProgressesPane.vue'
import FavoritePane from './panes/FavoritePane.vue'
import AboutDialog from './dialogs/AboutDialog.vue'
import { PhCaretDown, PhCaretUp, PhInfo, PhUser, PhClockCounterClockwise, PhDownloadSimple } from '@phosphor-icons/vue'
import DownloadedPane from './panes/DownloadedPane/DownloadedPane.vue'
import { useStore } from './store.ts'
import LogDialog from './dialogs/LogDialog.vue'
import ComicDeleteConfirmDialog from './dialogs/ComicDeleteConfirmDialog.vue'
import ReaderOverlay from './reader/ReaderOverlay.vue'
import WeeklyPane from './panes/WeeklyPane.vue'
import { runSelfTest } from './source/extractorHost.ts'
import { useSourceStore } from './source/sourceStore.ts'
import { setupAgentBridge } from './agent/agentBridge.ts'
import { setupResolveBridge } from './source/resolveBridge.ts'
import { isCoarsePointer } from './pointer.ts'

const { t } = useI18n()

const store = useStore()

const sourceStore = useSourceStore()

const message = useMessage()

const aboutDialogShowing = ref<boolean>(false)
const logViewerShowing = ref<boolean>(false)

// 窄屏(平板直向)时下半屏空间宝贵，进度区可折叠成单行摘要；宽屏左右分割不折叠
const isNarrow = ref<boolean>(!window.matchMedia('(min-width: 1200px)').matches)
window.matchMedia('(min-width: 1200px)').addEventListener('change', (event) => {
  isNarrow.value = !event.matches
})

/** 能折叠=触屏且窄屏；桌面横屏保持原有左右分割布局 */
const canCollapse = computed<boolean>(() => isCoarsePointer() && isNarrow.value)
/** 折叠生效：只显示单行摘要，进度面板本体v-show隐藏但保持挂载(事件监听不断) */
const compact = computed<boolean>(() => canCollapse.value && store.progressesCollapsed)

const tabsClass = computed<string>(() =>
  compact.value
    ? 'flex-1 min-h-0 w-full min-[1200px]:h-full min-[1200px]:w-1/2'
    : 'h-1/2 w-full min-[1200px]:h-full min-[1200px]:w-1/2',
)

const bottomClass = computed<string>(() =>
  compact.value
    ? 'w-full h-auto min-h-0 min-[1200px]:h-full min-[1200px]:w-1/2 overflow-hidden flex flex-col'
    : 'w-full min-[1200px]:w-1/2 h-1/2 min-[1200px]:h-full overflow-auto flex flex-col',
)

/** 折叠摘要列的统计: 进行中任务数与图片张数(完成/失败之外的都算进行中) */
const progressSummary = computed<{ active: number; done: number; total: number }>(() => {
  let active = 0
  let done = 0
  let total = 0
  for (const progress of store.progresses.values()) {
    if (progress.state === 'Completed') {
      continue
    }
    active += 1
    done += progress.downloadedImgCount
    total += progress.totalImgCount
  }
  return { active, done, total }
})

// 监听后端的重解析请求(漫画源任务图片链接失效时自动救回)。
// 必须在恢复下载队列之前注册好监听，否则后端发出的第一个请求会干等90秒超时
const resolveBridgeReady = setupResolveBridge()

/**
 * 分页标签用真正的button渲染
 * 这样键盘可以聚焦，读屏和自动化工具也能按名字找到并点击分页
 */
const tabLabel = (label: string) => () => (
  <button type="button" class="tab-label">
    {label}
  </button>
)

/**
 * 配置改动后延迟一会儿再保存: 连续拖数值/切开关不必每一下都写盘。
 * 保存成功不提示(改设置本来就是即时生效的事)，只有失败才提示；启动时载入配置的那一次不算改动
 */
const CONFIG_SAVE_DELAY_MS = 300
let configLoaded = false
let saveConfigTimer: number | undefined
watch(
  () => store.config,
  () => {
    if (store.config === undefined) {
      return
    }
    if (!configLoaded) {
      configLoaded = true
      return
    }
    const config = store.config
    window.clearTimeout(saveConfigTimer)
    saveConfigTimer = window.setTimeout(async () => {
      const result = await commands.saveConfig(config)
      if (result.status === 'error') {
        console.error(result.error)
        message.error(t('app.configSaveFailed'))
      }
    }, CONFIG_SAVE_DELAY_MS)
  },
  { deep: true },
)

onMounted(async () => {
  // 屏蔽浏览器右键菜单
  document.oncontextmenu = (event) => {
    event.preventDefault()
  }
  // 开始监听本地API转发来的UI控制请求(切分页/开关对话框/读状态)
  // 必须在登录之前：登录失败会提前return，不能耽误自动化工具控制界面
  setupAgentBridge()
  // 获取自定义漫画源列表
  void sourceStore.loadSources()
  // 获取配置
  store.config = await commands.getConfig()
  try {
    // 重解析监听就绪后再恢复队列，衔接顺序不能反
    await resolveBridgeReady
    // 如果username和password不为空，尝试登录
    if (store.config.username !== '' && store.config.password !== '') {
      const result = await commands.login(store.config.username, store.config.password)
      if (result.status === 'error') {
        console.error(result.error)
        return
      }
      store.userProfile = result.data
      message.success(t('app.autoLoginSuccess'))
    }
  } finally {
    // 前端就绪：让"上次崩溃时正在下载"的任务继续。登录失败也会继续(漫画源任务不依赖JM登录)
    const resumeResult = await commands.resumeRestoredDownloadTasks()
    if (resumeResult.status === 'ok' && resumeResult.data > 0) {
      message.success(t('progresses.restored', { count: resumeResult.data }))
    }
  }
  // 确认自定义漫画源的extractor worker能用，结果写入日志
  void runSelfTest()
})
</script>

<template>
  <div v-if="store.config !== undefined" class="h-screen flex flex-col min-[1200px]:flex-row overflow-hidden">
    <!-- 直向(平板)上下堆疊，橫向/寬屏維持左右分割 -->
    <n-tabs
      :class="tabsClass"
      v-model:value="store.currentTabName"
      type="line"
      size="small">
      <n-tab-pane class="h-full overflow-auto p-0!" name="search" :tab="tabLabel(t('tabs.search'))" display-directive="show">
        <SearchPane />
      </n-tab-pane>
      <n-tab-pane class="h-full overflow-auto p-0!" name="favorite" :tab="tabLabel(t('tabs.favorite'))" display-directive="show">
        <FavoritePane />
      </n-tab-pane>
      <n-tab-pane class="h-full overflow-auto p-0!" name="weekly" :tab="tabLabel(t('tabs.weekly'))" display-directive="show">
        <WeeklyPane />
      </n-tab-pane>
      <n-tab-pane
        class="h-full overflow-auto p-0!"
        name="downloaded"
        :tab="tabLabel(t('tabs.downloaded'))"
        display-directive="show">
        <DownloadedPane />
      </n-tab-pane>
      <n-tab-pane class="h-full overflow-auto p-0!" name="chapter" :tab="tabLabel(t('tabs.chapter'))" display-directive="show">
        <ChapterPane />
      </n-tab-pane>
    </n-tabs>
    <div :class="bottomClass">
      <!-- 折叠时的单行摘要: 进行中任务数/张数/速度 + 日志关于入口 + 展开按钮 -->
      <div v-show="compact" class="flex items-center gap-1 px-2 box-border min-h-12">
        <n-icon size="20" class="flex-shrink-0">
          <PhDownloadSimple weight="bold" />
        </n-icon>
        <span class="text-sm truncate select-none">
          {{
            progressSummary.active > 0
              ? t('progresses.summary.active', {
                  count: progressSummary.active,
                  done: progressSummary.done,
                  total: progressSummary.total,
                })
              : t('progresses.summary.none')
          }}{{ store.downloadSpeed === '' ? '' : ` · ${store.downloadSpeed}` }}
        </span>
        <n-button quaternary circle :aria-label="t('app.log')" @click="logViewerShowing = true">
          <template #icon>
            <n-icon size="20">
              <PhClockCounterClockwise />
            </n-icon>
          </template>
        </n-button>
        <n-button quaternary circle :aria-label="t('app.about')" @click="aboutDialogShowing = true">
          <template #icon>
            <n-icon size="20">
              <PhInfo />
            </n-icon>
          </template>
        </n-button>
        <n-button quaternary circle :aria-label="t('progresses.summary.expand')" @click="store.progressesCollapsed = false">
          <template #icon>
            <n-icon size="20">
              <PhCaretUp />
            </n-icon>
          </template>
        </n-button>
      </div>
      <div v-show="!compact" class="flex px-2 gap-1">
        <n-button type="primary" @click="store.loginDialogShowing = true">
          <template #icon>
            <n-icon>
              <PhUser />
            </n-icon>
          </template>
          {{ t('app.login') }}
        </n-button>
        <n-button secondary @click="logViewerShowing = true">
          <template #icon>
            <n-icon size="20">
              <PhClockCounterClockwise />
            </n-icon>
          </template>
          {{ t('app.log') }}
        </n-button>
        <n-button secondary @click="aboutDialogShowing = true">
          <template #icon>
            <n-icon size="20">
              <PhInfo />
            </n-icon>
          </template>
          {{ t('app.about') }}
        </n-button>
        <n-button v-if="canCollapse" :title="t('progresses.summary.collapse')" @click="store.progressesCollapsed = true">
          <template #icon>
            <n-icon size="20">
              <PhCaretDown />
            </n-icon>
          </template>
        </n-button>
        <div v-if="store.userProfile !== undefined" class="flex items-center ml-auto overflow-hidden">
          <n-avatar
            class="flex-shrink-0"
            round
            :size="32"
            :src="store.userProfile.photo"
            fallback-src="https://cdn-msp.18comic.vip/templates/frontend/airav/img/title-png/more-ms-jm.webp?v=2" />
          <span class="whitespace-nowrap text-ellipsis overflow-hidden" :title="store.userProfile.username">
            {{ store.userProfile.username }}
          </span>
        </div>
      </div>
      <ProgressesPane :collapsed="compact" />
    </div>
    <LoginDialog v-model:showing="store.loginDialogShowing" />
    <AboutDialog v-model:showing="aboutDialogShowing" />
    <LogDialog v-model:showing="logViewerShowing" />
    <ComicDeleteConfirmDialog v-model:showing="store.comicDeleteConfirmShowing" />
    <!-- 阅读器：全屏覆盖层，自己挂在body上 -->
    <ReaderOverlay />
  </div>
</template>

<style scoped>
:global(.n-notification-main__header) {
  @apply break-words;
}

:global(.n-tabs-pane-wrapper) {
  @apply h-full;
}

:deep(.n-tabs-nav) {
  @apply px-2;
}

/* 分页标签: 看起来还是普通标签，实际是可聚焦的button
   (button由渲染函数创建，拿不到scoped属性，所以用:global) */
:global(.tab-label) {
  background: transparent;
  border: 0;
  padding: 0;
  margin: 0;
  font: inherit;
  color: inherit;
  cursor: pointer;
}
</style>
