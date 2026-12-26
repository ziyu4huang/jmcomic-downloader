/**
 * 输入设备探测：粗指针(触屏/笔)上把鼠标专属的提示换成触控用语
 * (BOOX等e-ink平板没有鼠标左键/右键，提示文案必须区分)
 */
export function isCoarsePointer(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches
}

/** 事件目标是不是按钮/链接这类自己处理点击的元素(外层容器不该抢它的点击) */
export function isInteractiveTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('button, a, input, select, textarea, label, [role="button"]') !== null
}

/** 事件目标是不是可输入的元素(输入框/下拉框/可编辑区域)，键盘快捷键要让位给它的输入 */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false
  }
  const tag = target.tagName
  return target.isContentEditable || tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
}

/** 事件目标是不是靠方向键/空格操作的naive-ui控件(下拉选单、滑块、单选组、复选框、右键菜单) */
export function isKeyboardControlTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest('.n-base-selection, .n-base-selection-menu, .n-slider, .n-radio-group, .n-checkbox, .n-dropdown-menu, .n-popover') !==
      null
  )
}
