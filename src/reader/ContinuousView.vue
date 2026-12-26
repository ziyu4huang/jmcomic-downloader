<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Virtualizer } from 'virtua/vue'
import PageImg from './PageImg.vue'
import { useReaderStore } from './readerStore.ts'

/**
 * 条漫垂直连续滚动模式(continuous)的渲染层:
 * 全部页面放进虚拟化滚动列表，只渲染视口附近几页，滚到哪读到哪。
 * 滚动位置实时同步回store(进度记录/前瞻预载都走store那条路)，
 * 外部跳页(进度恢复/自动化工具readerGoto)也会滚到对应页。
 */
const store = useReaderStore()

const scrollRef = ref<HTMLElement>()
const virtualizerRef = ref<InstanceType<typeof Virtualizer>>()
/** 全部页码的下标数组，给Virtualizer的data用 */
const pageIndices = computed<number[]>(() => Array.from({ length: store.pageCount }, (_, i) => i))

/** 容器宽度(ResizeObserver量)，用来从原始尺寸推算每页的显示高度 */
const containerW = ref<number>(0)
let observer: ResizeObserver | undefined
onMounted(() => {
  observer = new ResizeObserver(() => {
    containerW.value = scrollRef.value?.clientWidth ?? 0
  })
  if (scrollRef.value !== undefined) {
    observer.observe(scrollRef.value)
    containerW.value = scrollRef.value.clientWidth
  }
})
onBeforeUnmount(() => observer?.disconnect())

/** 未量到尺寸的页按3:2占位，量到后用真实宽高比(条漫普遍很高，高度会自动修正) */
function itemHeight(pageIdx: number): number {
  const w = containerW.value > 0 ? containerW.value : 800
  const dim = store.dims.get(pageIdx)
  if (dim === undefined || dim.width <= 0) {
    return Math.round(w * 2 / 3)
  }
  return Math.max(1, Math.round((dim.height / dim.width) * w))
}

/** 对齐中的目标页: 程序滚动(进度恢复/外部跳页)期间，列表自己的滚动事件不回写store。
    虚拟列表按估算高度落点，滚到位之前的那几帧算出来的顶部页可能是别的页，回写会把刚恢复的进度改掉 */
let aligningPage: number | null = null
let alignDeadline = 0
/** 落点与目标页对不上(前后页高度估计偏差大)时，最多这么久之后就不再等，交回给滚动同步 */
const ALIGN_SETTLE_MS = 600

/** 把列表滚到某一页的顶部(程序发起的滚动) */
function scrollToPage(pageIdx: number): void {
  const handle = virtualizerRef.value
  if (handle === undefined) {
    return
  }
  aligningPage = pageIdx
  alignDeadline = performance.now() + ALIGN_SETTLE_MS
  handle.scrollToIndex(pageIdx)
}

/** 滚动时把顶部可见页同步给store: 进度记录、前瞻预载都在store那条路上完成。
    同步由`pageAtScrollTop`与store.pageIndex比对驱动，滚动引起的变更不会再回滚列表 */
function onScroll(): void {
  const handle = virtualizerRef.value
  if (handle === undefined) {
    return
  }
  const page = handle.findItemIndex(handle.scrollOffset + 40)
  if (aligningPage !== null) {
    // 落点就是目标页: 对齐完成，之后的滚动才算用户的
    if (page === aligningPage || performance.now() > alignDeadline) {
      aligningPage = null
    }
    return
  }
  if (page !== store.pageIndex && page >= 0 && page < store.pageCount) {
    store.goToPage(page)
  }
}

/** 外部跳页(切章节/自动化工具readerGoto)滚到对应页；自己滚出来的同步不回滚 */
watch(
  () => store.pageIndex,
  (idx) => {
    const handle = virtualizerRef.value
    if (handle === undefined) {
      return
    }
    if (handle.findItemIndex(handle.scrollOffset + 40) === idx) {
      return
    }
    scrollToPage(idx)
  },
)

/** 打开/换会话/切到条漫模式时对齐到当前页(进度恢复的页码由store先设好)。
    PDF的页数要等解析完才知道，所以等loading结束、列表有了数据再滚 */
watch(
  () => [store.showing, store.session?.token, store.loading, store.pageCount > 0] as const,
  async ([showing, , loading, hasPages]) => {
    if (!showing || loading || !hasPages) {
      return
    }
    await nextTick()
    scrollToPage(store.pageIndex)
  },
  { immediate: true },
)
</script>

<template>
  <div ref="scrollRef" class="continuous-scroll">
    <Virtualizer
      ref="virtualizerRef"
      :data="pageIndices"
      :scroll-ref="scrollRef"
      :item-size="600"
      :buffer-size="600"
      @scroll="onScroll">
      <template #default="{ item, index }: { item: number, index: number }">
        <div class="continuous-page" :style="{ height: `${itemHeight(item)}px` }">
          <PageImg :key="`${item}-${index}`" :page-index="item" />
        </div>
      </template>
    </Virtualizer>
  </div>
</template>

<style scoped>
/* 占满阅读器书区，滚动条隐藏(条漫阅读沉浸式，滚轮/拖拽滚动即可) */
.continuous-scroll {
  position: absolute;
  inset: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: none;
}

.continuous-scroll::-webkit-scrollbar {
  display: none;
}

.continuous-page {
  width: 100%;
  overflow: hidden;
}
</style>
