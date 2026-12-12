<script setup lang="ts">
// This starter template is using Vue 3 <script setup> SFCs
// Check out https://vuejs.org/api/sfc-script-setup.html#script-setup
import AppContent from './AppContent.vue'
import {
  GlobalThemeOverrides,
  NConfigProvider,
  NMessageProvider,
  NModalProvider,
  NNotificationProvider,
} from 'naive-ui'

// 触屏设备(BOOX等)加大控件触控目标；指针类型开机后不变，启动时判定一次即可
const isTouch = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches

const themeOverrides: GlobalThemeOverrides = {
  common: {
    primaryColor: '#FF7A00',
    primaryColorHover: '#FFB152',
    primaryColorPressed: '#D96200',
    primaryColorSuppl: '#FFB152',
    borderRadius: '4px',
    borderRadiusSmall: '3px',
    heightMedium: isTouch ? '40px' : '32px',
    heightSmall: isTouch ? '34px' : '24px',
  },
  Button: {
    paddingSmall: '0 8px',
    paddingMedium: '0 12px',
  },
  Radio: {
    buttonColorActive: '#FF7A00',
    buttonTextColorActive: '#FFF',
  },
  Dropdown: {
    borderRadius: '5px',
    padding: '6px 2px',
    optionColorHover: '#FF7A00',
    optionTextColorHover: '#FFF',
    optionHeightMedium: '28px',
  },
}
</script>

<template>
  <n-config-provider :theme-overrides="themeOverrides">
    <n-modal-provider>
      <n-notification-provider placement="bottom-right" :max="3">
        <n-message-provider>
          <app-content />
        </n-message-provider>
      </n-notification-provider>
    </n-modal-provider>
  </n-config-provider>
</template>

<style>
/* e-ink(触屏)上动画导致残影与持续重绘，粗指针设备全部瞬时化
   (naive-ui的过渡是inline style，须用!important压掉；桌面不受此媒体查询影响) */
@media (pointer: coarse) {
  *,
  *::before,
  *::after {
    transition-duration: 0s !important;
    animation-duration: 0s !important;
    animation-iteration-count: 1 !important;
  }

  /* 分页标签加大到44px触控高度 */
  .n-tabs .n-tabs-tab {
    min-height: 44px;
  }
}

/* 分页内容约束在分页容器内滚动，防止长列表溢出分页高度、
   被下方进度区盖住(BOOX窄屏上列表尾项与浮动按钮重叠的根因)。
   n-tabs默认是普通block布局，pane-wrapper高度不约束，长内容直接溢出 */
.n-tabs {
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.n-tabs .n-tabs-pane-wrapper {
  flex: 1;
  min-height: 0;
  overflow: auto;
}

.n-tabs .n-tab-pane {
  height: 100%;
}
</style>
