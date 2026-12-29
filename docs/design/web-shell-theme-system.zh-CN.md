# Web Shell 主题系统

[English](web-shell-theme-system.md) | [简体中文](web-shell-theme-system.zh-CN.md)

**基于 `main` 的 `b23b415352` 实现 · 2026-12-17。** 下文列出的检查为验收条件。

## 为什么要做

[#20883](https://github.com/QwenLM/qwen-code/pull/20883) 通过[柔和石墨](web-shell-soft-graphite.zh-CN.md)改善了输入框、消息和代码的区分度。此前只有一套浅色配色，改动会影响所有用户。喜欢白色画布的人应能自行选择，其他人继续沿用新默认值。各区域也需要独立配色，调整菜单焦点颜色时应保留用户气泡的底色。

**颜色模式**决定当前用浅色还是深色。**主题**选择该模式的内置预设。**微调**按预设保存。例如选择跟随系统后，白天使用经典白和紫色强调色，晚上切到墨蓝，次日自动恢复白天的配色。

## 设置 → 界面 → 外观

在[界面设置](../../packages/web-shell/client/components/messages/SettingsMessage.tsx)中，把外观放在**默认明暗模式**（原有共享设置 `ui.theme`）之后、关怀模式之前。整组只标一次**仅本浏览器**。用户和工作区页签共用这份本地偏好。可按分组和字段名称搜索。侧栏、`/theme light` 和 `/theme dark` 保留原有明暗快捷切换。`/theme` 弹窗展示各模式记住的预设，并提供当前模式的主题选择器。

窄屏下，三张模式预览等宽排列，五个输入控件在同一列对齐。空间不足时所有控件统一移到各自说明下方，触屏操作区域至少高 44 像素。

| 控件       | 行为                                                                                                                                                         |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 颜色模式   | 跟随系统用左右拼合缩略图，浅色和深色各有完整预览。显示文字、选中描边和勾选标记。沿用默认值时选中实际生效的缩略图并注明来源。窄屏将缩略图移到说明下方。       |
| 主题       | 显示 `Aa` 和当前模式的预设。浅色默认柔和石墨（`graphite-light`），可选经典白（`classic-light`）。深色默认 Qwen 深色（`qwen-dark`），可选墨蓝（`ink-dark`）。 |
| 强调色     | 色点搭配默认、蓝色、紫色、绿色或琥珀色。调整焦点和选中提示，保留状态色、差异对比色和气泡底色。                                                               |
| 背景和前景 | 显示色块和可编辑的 `#RRGGBB`。按 Enter 或失焦确认，按 Esc 放弃编辑。错误时保留上次可读的颜色并在相应字段旁解释原因。                                         |
| 字体       | 菜单和控件可选系统、衬线或等宽。会话正文、代码、终端字体和现有字号设置保持不变。                                                                             |
| 高级       | 可恢复当前主题的微调，也可单独恢复沿用共享明暗模式。                                                                                                         |

## 偏好归属与兼容性

- 独立站按一次性 `?theme=` 链接（浅色或深色）、`qwen-code-web-shell-theme`（`light`、`dark` 或 `system`）、daemon 的有效 `ui.theme`、`dark` 的顺序解析。没有本地选择时向 Web Shell 传入 `undefined`。迟到的 daemon 响应可以改变初始深色画布。仅在明确选择跟随系统时监听 `matchMedia('(prefers-color-scheme: dark)')`。系统变化保留用户偏好，不写入 daemon。
- 在 `qwen-code-web-shell-presets` 中保存各模式的预设 ID 及每个预设的微调。例如 `{"light":"classic-light","dark":"ink-dark","overrides":{"classic-light":{"accent":"violet"}}}`。损坏的 JSON 视为空。逐个模式校验，忽略无效微调，读取时不覆写存储。浏览器禁用存储时仍可在当前页面使用。
- [主题接口](../../packages/web-shell/client/themeContext.ts)的 `WebShellTheme` 和 `useTheme()` 保持浅深两种取值。`onThemeChange` 用于主动切换，`onThemeResolved` 用于被动同步。共享设置保留 `Qwen Light` 和 `Qwen Dark` 的映射。浏览器外观调整不写入 `ui.theme`。
- 宿主可向 `WebShell`、`ManagedAgentWebShell` 或 `WebShellTranscript` 传入 `themePresets`。缺项或模式不匹配时回退到该模式默认值。交互式宿主提供 `onThemePresetChange(mode, id)` 后启用选择器，并负责传回更新值。可用 `builtin:appearance` 控制设置项可见性。偏好由宿主持久化。只有独立站修改文档和浏览器外观。

## 渲染方式

[预设表](../../packages/web-shell/client/themes/presets.ts)定义 ID、明暗模式、主要颜色、语法和终端配色。[构建插件](../../packages/web-shell/theme-build.ts)从 `presetTokens` 生成限定到实例的 CSS 差异，叠加在现有浅深主题类上，保留深色 shadcn 优先级、宿主变量和默认弹窗配色。新增配色需更新预设表、本地化名称和测试。组件按用途引用变量，无需判断预设名称。

- `--message-user-bg` 回退到 `--accent`，`--code-block-bg` 回退到 `--secondary`，`--composer-idle-border` 回退到 `--agent-gray-200`。柔和石墨保留输入框阴影和独立的 `--tool-card-bg`。经典白恢复 #20883 之前 `a7e5abc21f` 的浅色配色，包括中性灰的消息和代码底色、无阴影输入框、原有 GitHub 语法配色与加载失败重试页。选中提示使用 `--interactive-accent`，菜单字体使用 `--font-ui`。
- 在根节点设置 `data-web-shell-preset`、明暗类和 `color-scheme`。依次应用已校验的本地差异和宿主样式。变量同步到对应的浮层、插件 Shadow DOM 挂载点和托管插槽。自定义配色时弹窗继承浮层颜色。[关怀模式](web-shell-care-mode.zh-CN.md)优先于配色调整，退出时恢复所选颜色。
- 为兼顾固定卡片和画布上的可读性，浅色要求背景相对亮度 ≥ 0.84、前景 ≤ 0.1、对比度 ≥ 6:1。深色要求背景 ≤ 0.039、前景 ≥ 0.4、对比度 ≥ 4.5:1。自定义背景时增强辅助文字对比度。
- [index.html](../../packages/web-shell/client/index.html) 的内联脚本和 [main.tsx](../../packages/web-shell/client/main.tsx) 共用画布、前景和 `theme-color` 解析逻辑。保留 [#20996](https://github.com/QwenLM/qwen-code/pull/20996) 的默认浏览器色 `#f8f9fb` 和 `#0d0d0d`。主模块加载失败时仍可阅读提示并重试。
- Markdown、Git Diff 两侧和支持可选 `presetId` 的 `highlightCode` 使用相同的语法配色规则。[高亮缓存](../../packages/web-shell/client/components/messages/codeHighlighter.ts)按预设区分，丢弃过时结果。两类终端均原地更新 xterm。MCP App 重新读取允许的样式变量，协议仍传递明暗模式。Pierre 和 Mermaid 保留各自的浅深渲染器。

## 验收与边界

1. 运行[外观场景](../../packages/web-shell/client/e2e/web-shell.appearance.spec.ts)和[已有入口检查](../../packages/web-shell/client/e2e/web-shell.theme-entry-compat.spec.ts)。验证跟随系统、同一模式切换预设、键盘选择、错误颜色恢复、刷新、重置及共享设置无写入。检查 1280 像素宽度的布局，并在 320、390、430 像素下运行[移动端对齐检查](../../packages/web-shell/client/e2e/web-shell.appearance.mobile.spec.ts)。
2. 检查同页多个只读会话、宿主指定预设、浮层刷新、关怀模式、终端保持连接、高亮缓存复用和禁用主脚本时的首屏颜色。导出渲染器须满足现有体积预算。
3. 对每个预设检查[对比度](../../packages/web-shell/client/styles/theme-contrast.test.ts)。核心正文至少 4.5:1，浅色辅助文字对画布至少 6:1，柔和石墨的工具卡与嵌套代码底色大于 1.1:1。经典白沿用旧版共用底色。保留关怀模式的更严格检查。

首版覆盖内置配色和本地微调。暂不提供主题复制、导入导出、任意 CSS、主题市场和跨设备同步。撤下可选预设只需移除登记。旧 ID 随后回退到对应模式默认值，共享设置保持不变。
