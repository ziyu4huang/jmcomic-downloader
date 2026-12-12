import { createApp } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'
import { i18n } from './i18n/index.ts'
import 'virtual:uno.css'
import VueScan, { type VueScanOptions } from 'z-vue-scan'

// 全局错误上报: 写进窗口标题(截图可见)与日志管线，让无devtools的环境也能发现前端崩溃
window.onerror = (message, source, lineno, colno) => {
  const text = String(message)
  // ResizeObserver loop警告是批量布局的良性产物，WebView会把它抛进onerror；
  // e-ink渲染慢触发尤其频繁，非可行动错误，直接吞掉不污染窗口标题与日志
  if (text.includes('ResizeObserver loop')) {
    return
  }
  const location = `${source}:${lineno}:${colno}`
  document.title = `ERR: ${message} @ ${location}`
  void import('./bindings.ts').then(({ commands }) =>
    commands.sourceLog('frontend-error', 'error', `${message} @ ${location}`),
  )
}
window.onunhandledrejection = (event) => {
  document.title = `REJECT: ${event.reason}`
  void import('./bindings.ts').then(({ commands }) => commands.sourceLog('frontend-error', 'error', `${event.reason}`))
}

const pinia = createPinia()
const app = createApp(App)

const isProduction = import.meta.env.PROD
if (!isProduction) {
  app.use<VueScanOptions>(VueScan, {})
}

app.use(i18n).use(pinia).mount('#app')
