/**
 * 输入设备探测：粗指针(触屏/笔)上把鼠标专属的提示换成触控用语
 * (BOOX等e-ink平板没有鼠标左键/右键，提示文案必须区分)
 */
export function isCoarsePointer(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches
}

/** i18n键选择：粗指针用Touch后缀的键 */
export function hintKey(base: string): string {
  return isCoarsePointer() ? `${base}Touch` : base
}
