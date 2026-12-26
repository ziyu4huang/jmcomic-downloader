/**
 * 章节面板的勾选状态(下载/导出面板各用一份):
 * - 勾选(`checkedIds`)是唯一的"选中"概念: 底部的下载/导出按钮、全选/反选都作用于它
 * - 框选只是快速勾选的办法: 拖动经过的行松手后变成勾选。
 *   以前是"框选高亮→右键→勾选→再点按钮"三步，触屏上更是没有右键，现在拖完即勾选
 * - 右键菜单保留(全选/反选/取消全选)，与工具栏上的按钮是同一组操作
 */
import { computed, nextTick, ref, watch, watchEffect, useTemplateRef } from 'vue'
import type { Ref } from 'vue'
import type { SelectionEvent } from '@viselect/vue'
import { useI18n } from 'vue-i18n'
import type { DropdownOption } from 'naive-ui'
import { useStore } from '../../store.ts'
import type { ChapterInfo } from '../../bindings.ts'

export function useChapterSelection(options: {
  /** 这一章现在能不能勾选(已下载/下载中的不能下载，未下载的不能导出) */
  isSelectable: (chapter: ChapterInfo) => boolean
  /** 全选/反选作用的范围(排序/过滤后的可见章节) */
  target: Ref<ChapterInfo[]>
}) {
  const { t } = useI18n()
  const store = useStore()
  const chapterInfos = computed<ChapterInfo[]>(() => store.pickedComic?.chapterInfos ?? [])
  const checkedIds = ref<Set<number>>(new Set())
  /** 框选高亮中的行(松手后并入勾选) */
  const draggedIds = ref<Set<number>>(new Set())
  const selectionAreaRef = useTemplateRef<{ selection?: { clearSelection(): void } }>('selectionAreaRef')

  /** 范围里现在能勾选的章节 */
  const selectableTarget = computed<ChapterInfo[]>(() => options.target.value.filter(options.isSelectable))

  function clear() {
    checkedIds.value.clear()
    draggedIds.value.clear()
    selectionAreaRef.value?.selection?.clearSelection()
  }

  watch(
    () => store.pickedComic,
    () => {
      clear()
    },
  )

  // 章节变得不能勾选后(下载完成/进入队列/被删除)把它的勾选去掉
  watchEffect(() => {
    const selectable = new Set(chapterInfos.value.filter(options.isSelectable).map((chapter) => chapter.chapterId))
    for (const id of [...checkedIds.value]) {
      if (!selectable.has(id)) {
        checkedIds.value.delete(id)
      }
    }
    for (const id of [...draggedIds.value]) {
      if (!selectable.has(id)) {
        draggedIds.value.delete(id)
      }
    }
  })

  function extractIds(elements: Element[]): number[] {
    return elements
      .map((element) => element.getAttribute('data-key'))
      .filter(Boolean)
      .map(Number)
      .filter((id) => chapterInfos.value.some((chapter) => chapter.chapterId === id))
  }

  function onStart({ event, selection }: SelectionEvent) {
    if (!event?.ctrlKey && !event?.metaKey) {
      selection.clearSelection()
      draggedIds.value.clear()
    }
  }

  function onMove({
    store: {
      changed: { added, removed },
    },
  }: SelectionEvent) {
    extractIds(added).forEach((id) => draggedIds.value.add(id))
    extractIds(removed).forEach((id) => draggedIds.value.delete(id))
  }

  /** 松手: 拖过的行全部勾选 */
  function onStop() {
    const selectable = new Set(selectableTarget.value.map((chapter) => chapter.chapterId))
    for (const id of draggedIds.value) {
      if (selectable.has(id)) {
        checkedIds.value.add(id)
      }
    }
    draggedIds.value.clear()
    selectionAreaRef.value?.selection?.clearSelection()
  }

  function isChecked(chapter: ChapterInfo): boolean {
    return checkedIds.value.has(chapter.chapterId) || draggedIds.value.has(chapter.chapterId)
  }

  function setChecked(chapter: ChapterInfo, checked: boolean) {
    if (!options.isSelectable(chapter)) {
      return
    }
    if (checked) {
      checkedIds.value.add(chapter.chapterId)
    } else {
      checkedIds.value.delete(chapter.chapterId)
    }
    draggedIds.value.delete(chapter.chapterId)
  }

  function checkAll() {
    for (const chapter of selectableTarget.value) {
      checkedIds.value.add(chapter.chapterId)
    }
  }

  function invertAll() {
    for (const chapter of selectableTarget.value) {
      if (checkedIds.value.has(chapter.chapterId)) {
        checkedIds.value.delete(chapter.chapterId)
      } else {
        checkedIds.value.add(chapter.chapterId)
      }
    }
  }

  // 右键菜单: 与工具栏按钮同一组操作
  const dropdownX = ref<number>(0)
  const dropdownY = ref<number>(0)
  const dropdownShowing = ref<boolean>(false)
  const dropdownOptions = computed<DropdownOption[]>(() => [
    {
      label: t('checkboxMenu.selectAll'),
      key: 'check-all',
      props: {
        onClick: () => {
          checkAll()
          dropdownShowing.value = false
        },
      },
    },
    {
      label: t('checkboxMenu.invert'),
      key: 'invert',
      props: {
        onClick: () => {
          invertAll()
          dropdownShowing.value = false
        },
      },
    },
    {
      label: t('checkboxMenu.uncheckAll'),
      key: 'uncheck-all',
      props: {
        onClick: () => {
          clear()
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
    checkedIds,
    draggedIds,
    selectionAreaRef,
    clear,
    onStart,
    onMove,
    onStop,
    isChecked,
    setChecked,
    checkAll,
    invertAll,
    dropdownX,
    dropdownY,
    dropdownShowing,
    dropdownOptions,
    showDropdown,
  }
}
