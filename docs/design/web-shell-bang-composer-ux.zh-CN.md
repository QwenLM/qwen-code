# Web Shell `!` 执行命令输入框交互

[English](web-shell-bang-composer-ux.md) | [简体中文](web-shell-bang-composer-ux.zh-CN.md)

## 问题与当前行为

输入框可以通过输入 `!` 进入 Shell 模式，但桌面端缺少可发现入口，模式没有
清晰的视觉态，当前模式标记只是一个不可点击的 `!` 字符。更关键的是，daemon
宿主从未把 `session_shell_command` 能力传入输入框，导致后端未开启 session
shell 命令时仍展示入口。输入状态机还存在跨会话/工作区泄漏 Shell 模式、移动端
把 `!` 留在普通文本、Shell 模式下产生 `!!cmd`，以及只有宿主显式开启
`oneShotShellMode` 才会发完一条命令后退出的问题。

## 提议方案

用 daemon 能力 `session_shell_command` 门控 Shell 模式。daemon 的 App 和
ChatPane 从已上报的 features 计算 `shellModeEnabled`，并设置
`oneShotShellMode: true` 与 Managed 宿主对齐。能力缺失时（包括未上报 features
的老版本 daemon），输入框隐藏 Shell 入口，`!` 保持普通文本行为。

桌面端 Add 菜单新增“运行命令”入口，移动端 Add 菜单对齐相同的终端图标、
动作标签与单行说明，桌面端额外显示 `!` 快捷键提示。Shell 模式激活时，两端
菜单显示选中/退出态，并隐藏不兼容项（附件/上传、文件引用、会话、移动端斜杠
命令面板、Skills、Extensions、MCP、BTW、Plan、Workflow、Live voice），保留
Shell 切换与输入历史。

将静态 `!` 前缀升级为可交互模式 Chip：展示 `!` 字符、简短标签、可点击的 `×`
退出按钮；tooltip 在可用时显示工作目录；桌面端提供轻量
`Esc / Backspace to exit` 提示；Chip 卸载时执行焦点交接；移动端满足 44px
触摸目标。Shell 模式下输入框外框使用 warning 强调色边框/底色，输入区切换为
等宽字体。

修复输入状态机：

- 空输入按 `Backspace` 在 CodeMirror 与移动端 textarea 均退出 Shell 模式。
- 切换会话或工作区时把 Shell 模式重置为 `false`。
- 移动端键入与粘贴对齐桌面：空输入的 `!`（半角或 IME 组合确认后的全角 `！`）
  进入 Shell 模式且不插入感叹号；非 Shell 模式粘贴以 `!` 开头的单行命令时
  剥离前导 `!` 并进入 Shell 模式；已在 Shell 模式下手敲或粘贴前导 `!` 时删除
  前导 `!`，避免拼成 `!!cmd`。
- 纯函数 `shell-mode-input.ts` 保持状态转换可独立测试；
  `useComposerShellModeInput.ts` 负责 DOM/CodeMirror 接线。

## 决策与范围

能力判断沿用现有 `features.includes(...) === true` 约定，使缺失或旧版本能力
列表降级为禁用，而不是摆出一个必然被后端拒绝的命令入口。移动端输入变更继续
遵守受控 textarea 契约，并在同一次转换中同步 DOM 值与光标。

本切片只负责输入框入口、视觉态、Chip、菜单对齐、能力门控与输入状态机。
Shell 消息渲染（`UserShellMessage`、`MessageItem`、`managed-session-messages`
与 `packages/sdk-protocol`）属于切片 S2；排队 Shell 命令、排队展示、
`useAtMentionMenu` 与快捷历史属于切片 S3，本 PR 不修改。

涉及的 `packages/web-shell/client` 文件包括 `App.tsx`、
`components/ChatPane.tsx`、`components/ChatEditor.tsx`、
`components/ChatEditor.module.css`、`components/composer/AddMenu.tsx`、
`components/composer/ShellModeChip.tsx`、
`components/composer/ShellModeChip.module.css`、
`components/composer/shell-mode-input.ts`、`hooks/useComposerCore.ts`、
`hooks/useComposerShellModeInput.ts` 以及各 i18n 目录。新增测试放在独立
聚焦测试文件中，避免既有超大套件触碰文件体积棘轮。

## 验证与验收标准

- daemon 上报 `session_shell_command` 时 Shell 模式可用；未上报时不展示 Shell
  菜单入口或 Chip，`!` 按普通文本处理。
- daemon 的 App 与 ChatPane 传入 `oneShotShellMode: true`；提交 Shell 命令后
  退出模式，显式 `oneShotShellMode: false` 则保持模式。
- 桌面与移动 Add 菜单展示相同的“运行命令”标签/说明/图标，Shell 模式下隐藏
  不兼容入口，Shell 行体现激活/退出态。
- Chip 显示 cwd tooltip 与桌面退出提示，点击触发退出，卸载时交接焦点，移动端
  带 44px 触摸目标标记。
- 半角/全角 `!`、前导感叹号粘贴、防双感叹号、空输入 Backspace 退出、会话/
  工作区重置以及单次自动退出均由聚焦单测与 DOM 测试覆盖。
- `npm run build && npm run typecheck`、定向 vitest、lint、i18n 目录检查与
  文件体积门禁通过；桌面与移动端真实前后对比截图随 PR 附上。

## 待决问题

本切片无待决问题。消息卡片、队列与历史跟进由切片 S2、S3 跟踪。
