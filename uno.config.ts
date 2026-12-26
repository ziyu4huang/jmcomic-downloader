import {
    defineConfig,
    presetAttributify,
    presetIcons,
    presetTypography,
    presetUno,
    presetWebFonts,
    transformerDirectives,
    transformerVariantGroup
} from 'unocss'

export default defineConfig({
    shortcuts: [
        // 各分页统一的"外壳"，让每个分页的工具栏/内容/底部操作栏长得一样:
        // 顶部工具栏(可换行)、可滚动内容区、空状态、吸底操作栏
        {
            'pane-toolbar': 'flex items-center flex-wrap gap-2 gap-y-1 box-border px-2 pt-2 select-none',
            'pane-content': 'flex flex-col gap-row-2 overflow-auto box-border px-2 pb-2',
            'pane-empty': 'p-4',
            'pane-actionbar': 'sticky bottom-0 flex items-center gap-3 px-3 py-2 border-t border-solid border-gray-2 bg-white select-none',
        },
    ],
    theme: {
        colors: {
            // ...
        }
    },
    presets: [
        presetUno(),
        presetAttributify(),
        presetIcons(),
        presetTypography(),
        presetWebFonts({
            fonts: {
                // ...
            },
        }),
    ],
    transformers: [
        transformerDirectives(),
        transformerVariantGroup(),
    ],
})