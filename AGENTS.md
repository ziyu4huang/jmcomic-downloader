# AGENTS.md — 自动化开发须知

本app内置**只监听`127.0.0.1`的本机API**，专为自动化工具（agent）设计：读配置、搜索、建下载任务、看进度、看日志、切换分页/开关对话框，全部可以不点UI完成。

**开发或验证本app时，优先走本机API，不要用截图+坐标点击UI。**

## 第一步：读API文档

完整端点说明、认证方式、curl示例与典型自动化流程都在：

**[docs/agent-api.md](docs/agent-api.md)** ← 自动化之前必读

快速上手：

```bash
BASE=http://127.0.0.1:7357
# 健康检查(免令牌)，确认app在运行、拿到实际端口
curl -s "$BASE/api/health"
# 令牌在app数据目录(macOS)：
TOKEN=$(cat "$HOME/Library/Application Support/com.lanyeeee.jmcomic-downloader/agent_api_token")
H=(-H "Authorization: Bearer $TOKEN")
# 读UI状态 / 切分页 / 开关对话框
curl -s "${H[@]}" "$BASE/api/ui/state"
curl -s -X POST "${H[@]}" -H 'Content-Type: application/json' \
  -d '{"action":"switchTab","args":{"name":"downloaded"}}' "$BASE/api/ui/exec"
```

端口`7357`被占用时会顺延+1（最多+10），以`/api/health`或`agent_api.port`文件为准。

## 开发/验证流程

- **构建**：`pnpm tauri build --bundles app`（只要`.app`，不要dmg），产物在`src-tauri/target/release/bundle/macos/`。
- **测试**：`node --test tests/`；前端类型检查已含在`pnpm build`里（先跑vue-tsc再vite build）。
- **改前端后用纯cargo验证**：必须`pnpm build && touch src-tauri/src/lib.rs && cargo build`——tauri-build不会因dist变化重嵌资产。
- **重新生成`src/bindings.ts`**（tauri-specta）：构建并运行一次debug binary（export发生在`run()`开头）。
- **验证UI**：启动release `.app`后走API——`/api/health`发现实例 → `/api/ui/state`断言界面 → `ui/exec`切换界面 → `/api/logs?q=<关键字>`看日志痕迹。前端崩溃会写进窗口标题（`ERR: ...`）并可通过`/api/logs?q=frontend-error`读取。

## 约定

- UI文案与代码注释一律**简体中文**；日志用`tracing`生态（`err_title`+`message`两栏式），经`log_hub`进入ring buffer与本机API。
- naive-ui组件在每个SFC单独import；render-function VNode的样式用`:global(...)`。
- 可被自动化/读屏点击的交互一律用真实的`<button>`/`<a>`。
- 新增对话框时在组件内用`registerAgentDialog('<name>', showing)`注册，才能被`ui/exec`的`openDialog/closeDialog`控制。
- 修改`ui/exec`相关行为后，重跑冒烟测试脚本逐项验证（脚本不进repo，放`/tmp`）。
