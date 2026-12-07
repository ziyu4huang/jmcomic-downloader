<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { NButton, NCheckbox, NIcon, NRadioButton, NRadioGroup, NSelect, NSpin, NSlider } from 'naive-ui'
import {
  PhCornersIn,
  PhCornersOut,
  PhCaretDoubleLeft,
  PhCaretDoubleRight,
  PhFilePlus,
  PhFolderPlus,
  PhX,
} from '@phosphor-icons/vue'
import { open as openFileDialog } from '@tauri-apps/plugin-dialog'
import { useReaderStore, type ReaderDirection, type ReaderSpreadMode } from './readerStore.ts'
import { spreadDisplay, type Spread } from './spread.ts'
import PageImg from './PageImg.vue'
import { registerAgentDialog } from '../agent/dialogRegistry.ts'

const { t } = useI18n()

const store = useReaderStore()

/** agent控制：把阅读器登记成`reader`对话框，本地API才能开关它 */
const showing = computed({
  get: () => store.showing,
  set: (value: boolean) => {
    if (!value) {
      store.close()
    } else {
      store.showing = true
    }
  },
})
registerAgentDialog('reader', showing)

/** 翻页动画时长(毫秒)，与CSS里的transition保持一致 */
const ANIMATION_MS = 560

interface FlipState {
  dir: 1 | -1
  fromSpread: number
  toSpread: number
  /** prep=摆好起始角度(无过渡)，run=播放过渡动画 */
  phase: 'prep' | 'run'
}

const flip = ref<FlipState | null>(null)
let flipFallbackTimer: number | undefined

const overlayRef = ref<HTMLDivElement>()
const areaRef = ref<HTMLDivElement>()
const areaW = ref<number>(0)
const areaH = ref<number>(0)
const isFullscreen = ref<boolean>(false)

const direction = computed<ReaderDirection>(() => store.settings.direction)
/** 阅读时翻页动作发生在哪一侧：日漫(rtl)翻左侧，欧美(ltr)翻右侧 */
const forwardSide = computed<'left' | 'right'>(() => (direction.value === 'ltr' ? 'right' : 'left'))

/** 页面尺寸未知时按常见漫画页比例兜底，等加载完会自动重排 */
const FALLBACK_DIM = { width: 1000, height: 1500 }

function dimOf(pageIdx: number | undefined): { width: number; height: number } {
  if (pageIdx === undefined) {
    return FALLBACK_DIM
  }
  return store.dims.get(pageIdx) ?? FALLBACK_DIM
}

function displayOf(spreadIndex: number): { left: number | undefined; right: number | undefined } {
  const spread: Spread = store.spreads[spreadIndex] ?? { start: 0, pages: [0] }
  return spreadDisplay(spread, direction.value)
}

/** 把当前跨页fit进窗口：书本与每一半的像素尺寸(scale=像素/原始像素) */
const fitModel = computed<
  | null
  | { mode: 'single'; bookW: number; bookH: number; scale: number }
  | { mode: 'double'; bookW: number; bookH: number; leftW: number; rightW: number; scale: number }
>(() => {
  const availW = areaW.value
  const availH = areaH.value
  if (availW <= 0 || availH <= 0 || store.pageCount === 0) {
    return null
  }
  const margin = 16
  const availWInner = Math.max(availW - margin * 2, 50)
  const availHInner = Math.max(availH - margin * 2, 50)
  if (!store.doubleEffective) {
    const dim = dimOf(store.pageIndex)
    const scale = Math.min(availWInner / dim.width, availHInner / dim.height)
    return { mode: 'single', bookW: dim.width * scale, bookH: dim.height * scale, scale }
  }
  const cur = displayOf(store.spreadIndex)
  const leftDim = dimOf(cur.left)
  const rightDim = dimOf(cur.right)
  const height = Math.max(leftDim.height, rightDim.height)
  const scale = Math.min(availWInner / (leftDim.width + rightDim.width), availHInner / height)
  return {
    mode: 'double',
    bookW: (leftDim.width + rightDim.width) * scale,
    bookH: height * scale,
    leftW: leftDim.width * scale,
    rightW: rightDim.width * scale,
    scale,
  }
})

/** 双页模式当前两侧显示的页面 */
const curDisplay = computed(() => displayOf(store.spreadIndex))

interface LeafModel {
  side: 'left' | 'right'
  x: number
  width: number
  origin: 'left' | 'right'
  rotFrom: number
  rotTo: number
  front: number | undefined
  back: number | undefined
  phase: 'prep' | 'run'
}

/**
 * 翻页叶片模型(双页，真实的"一张纸"结构)：
 * 正面=翻动侧的当前页，背面=目标跨页的对侧页；翻动侧下面垫目标跨页同侧页，对侧保持当前页
 */
const leafModel = computed<LeafModel | null>(() => {
  const f = flip.value
  const geometry = fitModel.value
  if (f === null || geometry?.mode !== 'double') {
    return null
  }
  const side = forwardSide.value
  const from = displayOf(f.fromSpread)
  const to = displayOf(f.toSpread)
  const front = f.dir === 1 ? from[side] : to[side]
  const back = f.dir === 1 ? to[side === 'left' ? 'right' : 'left'] : from[side === 'left' ? 'right' : 'left']
  const turningDim = dimOf(front ?? back)
  const endRotation = side === 'left' ? 180 : -180
  return {
    side,
    x: side === 'left' ? 0 : geometry.leftW,
    width: turningDim.width * geometry.scale,
    origin: side === 'left' ? 'right' : 'left',
    rotFrom: f.dir === 1 ? 0 : endRotation,
    rotTo: f.dir === 1 ? endRotation : 0,
    front,
    back,
    phase: f.phase,
  }
})

/** 双页模式下两个半页显示的页面下标(翻页时换成垫底页) */
const doubleModel = computed(() => {
  const leaf = leafModel.value
  if (leaf !== null) {
    const f = flip.value
    const from = displayOf(f?.fromSpread ?? store.spreadIndex)
    const to = displayOf(f?.toSpread ?? store.spreadIndex)
    // 垫底页=叶片"离开的那一侧"露出目标跨页的同侧页(翻页时下方渐渐露出的物理效果)，
    // "落下的那一侧"保持当前跨页(最后被叶片正脸盖上)
    const leaveSide = f?.dir === 1 ? leaf.side : leaf.side === 'left' ? 'right' : 'left'
    return {
      left: leaveSide === 'left' ? to.left : from.left,
      right: leaveSide === 'left' ? from.right : to.right,
      leaf,
    }
  }
  const cur = curDisplay.value
  return { left: cur.left, right: cur.right, leaf: null }
})

/** 单页模式：垫底页+整页叶片(叶片正反两面就是相邻两页) */
const singleModel = computed(() => {
  if (fitModel.value?.mode !== 'single') {
    return null
  }
  const f = flip.value
  if (f === null) {
    return { beneath: store.pageIndex, leaf: null }
  }
  const from = store.spreads[f.fromSpread]?.pages[0] ?? store.pageIndex
  const to = store.spreads[f.toSpread]?.pages[0] ?? store.pageIndex
  const endRotation = direction.value === 'ltr' ? -180 : 180
  return {
    beneath: f.dir === 1 ? to : from,
    leaf: {
      front: f.dir === 1 ? from : to,
      back: f.dir === 1 ? to : from,
      rotFrom: f.dir === 1 ? 0 : endRotation,
      rotTo: f.dir === 1 ? endRotation : 0,
      phase: f.phase,
    },
  }
})

/** 单页模式下叶片从哪一侧转出(书脊侧) */
const singleOrigin = computed<'left' | 'right'>(() => (direction.value === 'ltr' ? 'left' : 'right'))

function canFlip(dir: 1 | -1): boolean {
  if (flip.value !== null || store.session === undefined || store.pageCount === 0) {
    return false
  }
  const target = store.spreadIndex + dir
  return target >= 0 && target < store.spreads.length
}

function prefersReducedMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function startFlip(dir: 1 | -1): void {
  if (!canFlip(dir)) {
    return
  }
  const target = store.spreadIndex + dir
  if (!store.settings.animation || prefersReducedMotion()) {
    store.goToSpread(target)
    return
  }
  flip.value = { dir, fromSpread: store.spreadIndex, toSpread: target, phase: 'prep' }
  // 等两帧让起始角度先渲染出来，再切到run播放过渡
  void nextTick(() => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (flip.value !== null) {
          flip.value = { ...flip.value, phase: 'run' }
        }
      })
    })
  })
  // transitionend偶尔不触发(页面被切走等)，兜底完成翻页
  flipFallbackTimer = window.setTimeout(finishFlip, ANIMATION_MS + 240)
}

function finishFlip(): void {
  if (flipFallbackTimer !== undefined) {
    window.clearTimeout(flipFallbackTimer)
    flipFallbackTimer = undefined
  }
  const f = flip.value
  if (f === null) {
    return
  }
  flip.value = null
  store.goToSpread(f.toSpread)
}

function onLeafTransitionEnd(): void {
  finishFlip()
}

const canPrev = computed(() => store.spreadIndex > 0)
const canNext = computed(() => store.spreadIndex < store.spreads.length - 1)

function next(): void {
  startFlip(1)
}
function prev(): void {
  startFlip(-1)
}

// ---------- 工具栏 ----------

const chapterOptions = computed(() =>
  (store.session?.chapters ?? []).map((chapter, index) => ({ label: chapter.title, value: index })),
)

const indicatorText = computed(() => {
  const display = singleMode.value ? { left: undefined, right: store.pageIndex } : curDisplay.value
  const numbers = [display.left, display.right]
    .filter((value) => value !== undefined)
    .map((value) => value + 1)
  return t('reader.pageIndicator', { pages: numbers.join('-'), total: store.pageCount })
})

const singleMode = computed(() => fitModel.value?.mode !== 'double')

function sliderTooltip(value: number): string {
  const spread = store.spreads[value]
  if (spread === undefined) {
    return ''
  }
  const numbers = spread.pages.map((page) => page + 1)
  return t('reader.pageIndicator', { pages: numbers.join('-'), total: store.pageCount })
}

async function openWithErrorToast(open: () => Promise<string | undefined>): Promise<void> {
  const error = await open()
  if (error !== undefined) {
    // 阅读器是全屏覆盖层，naive-ui的message浮层可能被压在下面，用alert保证看得到
    window.alert(error)
  }
}

async function pickFile(): Promise<void> {
  const picked = await openFileDialog({
    multiple: false,
    directory: false,
    filters: [{ name: '漫画档案', extensions: ['cbz', 'zip', 'pdf'] }],
  })
  if (typeof picked !== 'string') {
    return
  }
  await openWithErrorToast(() => store.openPath(picked))
}

async function pickFolder(): Promise<void> {
  const picked = await openFileDialog({ multiple: false, directory: true })
  if (typeof picked !== 'string') {
    return
  }
  await openWithErrorToast(() => store.openPath(picked))
}

function toggleFullscreen(): void {
  if (document.fullscreenElement !== null && document.fullscreenElement !== undefined) {
    void document.exitFullscreen()
  } else {
    void overlayRef.value?.requestFullscreen()
  }
}

// ---------- 交互：点击翻页区/滚轮/键盘 ----------

const AREA_FLIP_BAND_RATIO = 0.22

function onAreaClick(event: MouseEvent): void {
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  const ratio = (event.clientX - rect.left) / Math.max(rect.width, 1)
  if (ratio < AREA_FLIP_BAND_RATIO) {
    // 左侧条带：日漫是下一页，欧美是上一页
    direction.value === 'rtl' ? next() : prev()
  } else if (ratio > 1 - AREA_FLIP_BAND_RATIO) {
    direction.value === 'ltr' ? next() : prev()
  }
}

let lastWheelTime = 0

function onWheel(event: WheelEvent): void {
  const now = Date.now()
  if (now - lastWheelTime < 220 || Math.abs(event.deltaY) < 8) {
    return
  }
  lastWheelTime = now
  if (event.deltaY > 0) {
    next()
  } else {
    prev()
  }
}

function onKeydown(event: KeyboardEvent): void {
  if (!store.showing) {
    return
  }
  if (event.key === 'Escape') {
    // 全屏时Esc先退全屏(浏览器默认行为)，不关阅读器
    if (document.fullscreenElement === null || document.fullscreenElement === undefined) {
      store.close()
    }
    return
  }
  switch (event.key) {
    case 'ArrowRight':
      direction.value === 'ltr' ? next() : prev()
      break
    case 'ArrowLeft':
      direction.value === 'rtl' ? next() : prev()
      break
    case ' ':
      event.preventDefault()
      event.shiftKey ? prev() : next()
      break
    case 'Home':
      store.goToSpread(0)
      break
    case 'End':
      store.goToSpread(store.spreads.length - 1)
      break
    default:
      break
  }
}

function onFullscreenChange(): void {
  isFullscreen.value = document.fullscreenElement === overlayRef.value
}

// ---------- 生命周期与观察 ----------

let resizeObserver: ResizeObserver | undefined

watch(areaRef, (element) => {
  resizeObserver?.disconnect()
  if (element !== undefined && element !== null) {
    resizeObserver?.observe(element)
  }
})

/** 预加载当前跨页前后各两个跨页(图片预热缓存/PDF提前渲染) */
watch(
  () => [store.spreadIndex, store.currentSpread, store.session?.token] as const,
  () => {
    for (const offset of [-1, 0, 1, 2]) {
      const spread = store.spreads[store.spreadIndex + offset]
      if (spread === undefined) {
        continue
      }
      for (const pageIdx of spread.pages) {
        void store.ensurePage(pageIdx)
      }
    }
  },
  { immediate: true },
)

/** 会话更换(切章节排序重开等)时丢弃进行中的翻页动画，避免跨页下标错位 */
watch(
  () => store.session?.token,
  () => {
    if (flip.value !== null) {
      if (flipFallbackTimer !== undefined) {
        window.clearTimeout(flipFallbackTimer)
        flipFallbackTimer = undefined
      }
      flip.value = null
    }
  },
)

watch(
  () => store.showing,
  (isShowing) => {
    if (isShowing) {
      window.addEventListener('keydown', onKeydown)
    } else {
      window.removeEventListener('keydown', onKeydown)
    }
  },
  { immediate: true },
)

onMounted(() => {
  resizeObserver = new ResizeObserver((entries) => {
    const rect = entries[0]?.contentRect
    if (rect === undefined) {
      return
    }
    areaW.value = rect.width
    areaH.value = rect.height
    store.viewportAspect = rect.width / Math.max(rect.height, 1)
  })
  document.addEventListener('fullscreenchange', onFullscreenChange)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown)
  document.removeEventListener('fullscreenchange', onFullscreenChange)
  resizeObserver?.disconnect()
  if (flipFallbackTimer !== undefined) {
    window.clearTimeout(flipFallbackTimer)
  }
})
</script>

<template>
  <Teleport to="body">
    <div v-if="store.showing" ref="overlayRef" class="reader-overlay">
      <!-- 书区：点击左右条带翻页，双击全屏，滚轮翻页 -->
      <div ref="areaRef" class="book-area" @click="onAreaClick" @wheel="onWheel" @dblclick="toggleFullscreen">
        <div v-if="store.errorMessage !== undefined" class="reader-center">
          <span class="reader-error">{{ store.errorMessage }}</span>
          <n-button size="small" @click.stop="store.close()">{{ t('reader.close') }}</n-button>
        </div>
        <div v-else-if="store.loading" class="reader-center">
          <n-spin size="medium" />
          <span>{{ t('reader.loading') }}</span>
        </div>
        <div
          v-else-if="fitModel !== null"
          class="book"
          :style="{ width: `${fitModel.bookW}px`, height: `${fitModel.bookH}px` }">
          <!-- 双页 -->
          <template v-if="fitModel.mode === 'double'">
            <div class="half half-left" :style="{ width: `${fitModel.leftW}px` }">
              <PageImg v-if="doubleModel.left !== undefined" :page-index="doubleModel.left" />
              <div v-else class="page-blank" />
            </div>
            <div class="half half-right" :style="{ left: `${fitModel.leftW}px`, width: `${fitModel.rightW}px` }">
              <PageImg v-if="doubleModel.right !== undefined" :page-index="doubleModel.right" />
              <div v-else class="page-blank" />
            </div>
            <div
              v-if="doubleModel.leaf !== null"
              class="leaf"
              :class="{ 'leaf-run': doubleModel.leaf.phase === 'run' }"
              :style="{
                left: `${doubleModel.leaf.x}px`,
                width: `${doubleModel.leaf.width}px`,
                transformOrigin: doubleModel.leaf.origin === 'left' ? 'left center' : 'right center',
                transform: `rotateY(${doubleModel.leaf.phase === 'run' ? doubleModel.leaf.rotTo : doubleModel.leaf.rotFrom}deg)`,
              }"
              @transitionend="onLeafTransitionEnd">
              <div class="face face-front">
                <PageImg v-if="doubleModel.leaf.front !== undefined" :page-index="doubleModel.leaf.front" />
                <div v-else class="page-blank" />
              </div>
              <div class="face face-back">
                <PageImg v-if="doubleModel.leaf.back !== undefined" :page-index="doubleModel.leaf.back" />
                <div v-else class="page-blank" />
              </div>
              <div class="leaf-shade" />
            </div>
          </template>
          <!-- 单页 -->
          <template v-else>
            <PageImg v-if="singleModel !== null" :page-index="singleModel.beneath" class="single-under" />
            <div
              v-if="singleModel?.leaf !== null && singleModel?.leaf !== undefined"
              class="leaf"
              :class="{ 'leaf-run': singleModel.leaf.phase === 'run' }"
              :style="{
                left: 0,
                width: '100%',
                transformOrigin: singleOrigin === 'left' ? 'left center' : 'right center',
                transform: `rotateY(${singleModel.leaf.phase === 'run' ? singleModel.leaf.rotTo : singleModel.leaf.rotFrom}deg)`,
              }"
              @transitionend="onLeafTransitionEnd">
              <div class="face face-front">
                <PageImg :page-index="singleModel.leaf.front" />
              </div>
              <div class="face face-back">
                <PageImg :page-index="singleModel.leaf.back" />
              </div>
              <div class="leaf-shade" />
            </div>
          </template>
        </div>
      </div>

      <!-- 工具栏 -->
      <div class="toolbar" @click.stop @wheel.stop @dblclick.stop>
        <n-button quaternary circle size="small" :aria-label="t('reader.close')" @click="store.close()">
          <n-icon><PhX /></n-icon>
        </n-button>
        <span class="toolbar-title" :title="store.session?.title ?? ''">{{ store.session?.title }}</span>
        <n-select
          v-if="(store.session?.chapters.length ?? 0) > 1"
          class="chapter-select"
          size="small"
          :value="store.chapterIndex"
          :options="chapterOptions"
          :aria-label="t('reader.chapter')"
          @update:value="(value: number) => store.goToChapter(value)" />
        <n-radio-group
          v-if="(store.session?.chapters.length ?? 0) > 1"
          size="small"
          :value="store.settings.newestFirst ? 'new' : 'old'"
          :aria-label="t('reader.sort.label')"
          @update:value="(value: 'old' | 'new') => void store.setChapterSort(value === 'new')">
          <n-radio-button value="old">{{ t('reader.sort.old') }}</n-radio-button>
          <n-radio-button value="new">{{ t('reader.sort.new') }}</n-radio-button>
        </n-radio-group>
        <n-button
          quaternary
          circle
          size="small"
          :aria-label="t('reader.next')"
          :disabled="!canNext || flip !== null"
          @click="next">
          <!-- 日漫往左翻(下一页在左边)，欧美往右翻 -->
          <n-icon>
            <PhCaretDoubleLeft v-if="store.settings.direction === 'rtl'" />
            <PhCaretDoubleRight v-else />
          </n-icon>
        </n-button>
        <n-slider
          class="page-slider"
          size="small"
          :min="0"
          :max="Math.max(store.spreads.length - 1, 0)"
          :value="store.spreadIndex"
          :disabled="flip !== null || store.spreads.length <= 1"
          :format-tooltip="sliderTooltip"
          :aria-label="indicatorText"
          @update:value="(value: number) => store.goToSpread(value)" />
        <n-button
          quaternary
          circle
          size="small"
          :aria-label="t('reader.prev')"
          :disabled="!canPrev || flip !== null"
          @click="prev">
          <n-icon>
            <PhCaretDoubleRight v-if="store.settings.direction === 'rtl'" />
            <PhCaretDoubleLeft v-else />
          </n-icon>
        </n-button>
        <span class="indicator">{{ indicatorText }}</span>
        <n-radio-group
          size="small"
          :value="store.settings.direction"
          :aria-label="t('reader.direction.label')"
          @update:value="(value: ReaderDirection) => (store.settings.direction = value)">
          <n-radio-button value="rtl">{{ t('reader.direction.rtl') }}</n-radio-button>
          <n-radio-button value="ltr">{{ t('reader.direction.ltr') }}</n-radio-button>
        </n-radio-group>
        <n-radio-group
          size="small"
          :value="store.settings.spread"
          :aria-label="t('reader.spread.label')"
          @update:value="(value: ReaderSpreadMode) => (store.settings.spread = value)">
          <n-radio-button value="auto">{{ t('reader.spread.auto') }}</n-radio-button>
          <n-radio-button value="single">{{ t('reader.spread.single') }}</n-radio-button>
          <n-radio-button value="double">{{ t('reader.spread.double') }}</n-radio-button>
        </n-radio-group>
        <n-checkbox
          size="small"
          class="toolbar-check"
          :checked="store.settings.animation"
          :aria-label="t('reader.animation')"
          @update:checked="(checked: boolean) => (store.settings.animation = checked)">
          {{ t('reader.animation') }}
        </n-checkbox>
        <n-button quaternary size="small" @click="pickFile">
          <template #icon>
            <n-icon><PhFilePlus /></n-icon>
          </template>
          {{ t('reader.openFile') }}
        </n-button>
        <n-button quaternary size="small" @click="pickFolder">
          <template #icon>
            <n-icon><PhFolderPlus /></n-icon>
          </template>
          {{ t('reader.openFolder') }}
        </n-button>
        <n-button
          quaternary
          circle
          size="small"
          :aria-label="isFullscreen ? t('reader.exitFullscreen') : t('reader.fullscreen')"
          @click="toggleFullscreen">
          <n-icon>
            <PhCornersOut v-if="!isFullscreen" />
            <PhCornersIn v-else />
          </n-icon>
        </n-button>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.reader-overlay {
  position: fixed;
  inset: 0;
  z-index: 1500;
  background: #101114;
  display: flex;
  flex-direction: column;
}

.book-area {
  position: relative;
  flex: 1;
  overflow: hidden;
  display: flex;
  align-items: center;
  justify-content: center;
  background: radial-gradient(ellipse at center, #23242a 0%, #101114 70%);
}

.reader-center {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  color: #d0d3da;
}

.reader-error {
  max-width: 70%;
  word-break: break-all;
  color: #ff8080;
  text-align: center;
}

.book {
  position: relative;
  perspective: 2600px;
}

.half {
  position: absolute;
  top: 0;
  height: 100%;
  background: #f4f1e9;
  overflow: hidden;
}

/* 书沟阴影：靠近书脊的内侧渐暗 */
.half-left::after {
  content: '';
  position: absolute;
  inset: 0;
  background: linear-gradient(to left, rgba(0, 0, 0, 0.16), transparent 12%);
  pointer-events: none;
}

.half-right::after {
  content: '';
  position: absolute;
  inset: 0;
  background: linear-gradient(to right, rgba(0, 0, 0, 0.16), transparent 12%);
  pointer-events: none;
}

.single-under {
  position: absolute;
  inset: 0;
}

.leaf {
  position: absolute;
  top: 0;
  height: 100%;
  transform-style: preserve-3d;
  will-change: transform;
}

.leaf-run {
  transition: transform 560ms cubic-bezier(0.32, 0.08, 0.24, 1);
}

.face {
  position: absolute;
  inset: 0;
  backface-visibility: hidden;
  -webkit-backface-visibility: hidden;
  overflow: hidden;
  background: #f4f1e9;
}

.face-back {
  transform: rotateY(180deg);
}

/* 叶片翻动时的高光与投影，模拟纸面反光 */
.leaf-shade {
  position: absolute;
  inset: 0;
  pointer-events: none;
  background: linear-gradient(90deg, rgba(0, 0, 0, 0.4), rgba(255, 255, 255, 0.28) 50%, rgba(0, 0, 0, 0.4));
  opacity: 0;
}

.leaf-run .leaf-shade {
  animation: leaf-shine 560ms ease-in-out;
}

@keyframes leaf-shine {
  0% {
    opacity: 0;
  }
  45% {
    opacity: 0.5;
  }
  100% {
    opacity: 0;
  }
}

.page-blank {
  width: 100%;
  height: 100%;
  background: linear-gradient(135deg, #efece3, #e2ded1);
}

.toolbar {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding: 6px 10px;
  background: rgba(16, 17, 20, 0.82);
  backdrop-filter: blur(8px);
  color: #e8eaef;
}

.toolbar-title {
  max-width: 220px;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-size: 13px;
  font-weight: 600;
}

.chapter-select {
  width: 200px;
}

.page-slider {
  flex: 1;
  min-width: 120px;
}

.indicator {
  font-size: 12px;
  white-space: nowrap;
  color: #b9bcc4;
  min-width: 96px;
  text-align: center;
}

.toolbar-check {
  white-space: nowrap;
  font-size: 12px;
}
</style>
