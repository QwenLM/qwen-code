# Web Shell 加载文案设置（已取代——功能已移除）

[English](web-shell-loading-phrases.md) | [简体中文](web-shell-loading-phrases.zh-CN.md)

## 状态

**已取代 / 已移除。** 轮换俏皮加载文案及对应的设置界面项
（`ui.accessibility.enableLoadingPhrases` / `setting:loading-phrases`）
已在 CLI 终端渲染器与 Web Shell 中一并移除。

## 问题与范围

原设计在 Web Shell 中暴露 `ui.accessibility.enableLoadingPhrases`，让用户可
隐藏任务运行中的轮换俏皮文案。实际上，这批轮换文案在 CLI 多语言包、Web
Shell 和一个未使用的 VS Code 插件文件中重复维护了三份文案表，并引入额外的
15 秒轮换定时器与设置行，而 Managed Agent 会话和 Web Shell 分屏本来就只显
示简洁状态行。

## 设计

- **彻底移除轮换加载文案**：删除 CLI 终端渲染器（Ink 与 OpenTUI）、Web
  Shell 以及未使用的 VS Code 插件常量文件中的内置俏皮文案表和 15 秒轮换定
  时器。
- **解耦保留真实功能性状态提示**：保留终端中的真实状态文本
  （`Waiting for user confirmation...` 与 `/btw` 提示）及 Web Shell 的后台
  任务标签，同时继续展示加载动画、耗时、token 指标、可选速率和取消提示。
- **平滑退役旧配置键而不破坏存量文件**：在配置 schema 中保留
  `ui.accessibility.enableLoadingPhrases` 和 `ui.customWittyPhrases`，将其
  标记为 `Deprecated.` 并设为 `showInDialog: false`，确保老 `settings.json`
  继续正常加载不报未知键警告，同时从 CLI 设置对话框、daemon 设置路由和 Web
  Shell 设置面板中移除该开关；移除 `setting:loading-phrases` 展示别名及无用
  多语言翻译。
- **保持 Web Shell 宿主的 TypeScript 兼容**：在 `WebShellProps` 和
  `WebShellCustomization` 中保留 `LoadingPhrasesResolver` 与
  `loadingPhrases` 作为 `@deprecated` 空实现，避免外部宿主直接编译报错。

## 归属与约束

不新增 daemon 路由。`/workspace/settings` 继续属于 legacy-primary 范围，
`/workspaces/:workspace/settings` 继续属于 selected-runtime 范围。由于两个
已弃用键均设为 `showInDialog: false`，两个路由都不会再下发它们，也会拒绝
写入。

## 影响范围

- CLI 加载状态 hook、Ink 与 OpenTUI 渲染器、多语言包及相关测试。
- 配置 schema、生成的 VS Code schema 及 daemon 设置路由测试。
- Web Shell 加载状态组件、弃用自定义类型、设置别名/翻译、E2E 用例和嵌入
  文档。

## 验证与验收

- CLI 单元测试确认 `useLoadingIndicator`、`Composer` 与
  `OpenTuiLoadingIndicator` 不再输出轮换俏皮文案或注册 15 秒轮换定时器，同
  时继续正常展示 `Waiting for user confirmation...`、耗时、token 指标与取消
  提示。
- Daemon 设置路由测试确认 `ui.accessibility.enableLoadingPhrases` 和
  `ui.customWittyPhrases` 不再出现在 `GET /workspace/settings` 和
  `GET /workspaces/:workspace/settings` 响应中，且 `POST` 写入会被拒绝；别
  名漂移测试确认 `SETTING_KEYS` 与接口返回设置保持同步。
- Web Shell 单元测试与 Playwright Chromium E2E 确认 `StreamingStatus` 仅展
  示加载动画、耗时、token 数和取消提示，不出现轮换文案或多余括号（即使存在
  旧配置或已弃用的 `loadingPhrases` 属性），且在浅色与深色主题下保持后台
  任务标签与前景色样式。

没有待定设计问题。
