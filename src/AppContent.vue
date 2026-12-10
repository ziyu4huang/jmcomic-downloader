<script setup lang="tsx">
import { onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { commands } from './bindings.ts'
import { NAvatar, NButton, NIcon, NTabPane, NTabs, useMessage } from 'naive-ui'
import LoginDialog from './dialogs/LoginDialog.vue'
import SearchPane from './panes/SearchPane.vue'
import ChapterPane from './panes/ChapterPane/ChapterPane.vue'
import ProgressesPane from './panes/ProgressesPane/ProgressesPane.vue'
import FavoritePane from './panes/FavoritePane.vue'
import AboutDialog from './dialogs/AboutDialog.vue'
import { PhInfo, PhUser, PhClockCounterClockwise } from '@phosphor-icons/vue'
import DownloadedPane from './panes/DownloadedPane/DownloadedPane.vue'
import { useStore } from './store.ts'
import LogDialog from './dialogs/LogDialog.vue'
import ComicDeleteConfirmDialog from './dialogs/ComicDeleteConfirmDialog.vue'
import ReaderOverlay from './reader/ReaderOverlay.vue'
import WeeklyPane from './panes/WeeklyPane.vue'
import SourcePane from './panes/SourcePane/SourcePane.vue'
import { runSelfTest } from './source/extractorHost.ts'
import { useSourceStore } from './source/sourceStore.ts'
import { setupAgentBridge } from './agent/agentBridge.ts'
import { setupResolveBridge } from './source/resolveBridge.ts'

const { t } = useI18n()

const store = useStore()

const sourceStore = useSourceStore()

const message = useMessage()

const loginDialogShowing = ref<boolean>(false)
const aboutDialogShowing = ref<boolean>(false)
const logViewerShowing = ref<boolean>(false)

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

watch(
  () => store.config,
  async () => {
    if (store.config === undefined) {
      return
    }

    const result = await commands.saveConfig(store.config)
    if (result.status === 'error') {
      console.error(result.error)
      return
    }
    message.success(t('app.configSaved'))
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
  <div v-if="store.config !== undefined" class="h-screen flex overflow-hidden">
    <n-tabs class="h-full w-1/2" v-model:value="store.currentTabName" type="line" size="small" animated>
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
      <n-tab-pane class="h-full overflow-auto p-0!" name="source" :tab="tabLabel(t('tabs.source'))" display-directive="show">
        <SourcePane />
      </n-tab-pane>
      <n-tab-pane class="h-full overflow-auto p-0!" name="chapter" :tab="tabLabel(t('tabs.chapter'))" display-directive="show">
        <ChapterPane />
      </n-tab-pane>
    </n-tabs>
    <div class="w-1/2 overflow-auto flex flex-col">
      <div class="flex px-2 gap-1">
        <n-button type="primary" @click="loginDialogShowing = true">
          <template #icon>
            <n-icon>
              <PhUser />
            </n-icon>
          </template>
          {{ t('app.login') }}
        </n-button>
        <n-button @click="logViewerShowing = true">
          <template #icon>
            <n-icon size="20">
              <PhClockCounterClockwise />
            </n-icon>
          </template>
          {{ t('app.log') }}
        </n-button>
        <n-button @click="aboutDialogShowing = true">
          <template #icon>
            <n-icon size="20">
              <PhInfo />
            </n-icon>
          </template>
          {{ t('app.about') }}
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
      <ProgressesPane />
    </div>
    <LoginDialog v-model:showing="loginDialogShowing" />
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
