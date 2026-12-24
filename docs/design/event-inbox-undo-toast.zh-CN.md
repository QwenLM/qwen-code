# Event Inbox：统一撤销提示（Undo Toast）

[English](event-inbox-undo-toast.md) | [简体中文](event-inbox-undo-toast.zh-CN.md)

## 问题与范围

此前 Event Inbox 仅通过 `InboxLocalActions` 渲染的内联撤销条支持批量确认回滚，单条确认 / 处理并下一条（以及卡片快捷确认）没有即时撤销手段，误点后只能切到 `已处理` 标签页手动恢复。

本切片用统一的底部悬浮 5 秒 Undo Toast 替代原有内联批量撤销条，覆盖单条确认、键盘 `Alt+E`（处理并下一条）与批量确认（含合并清理分组行的 `onAckAll` 及批量菜单确认）。改动严格限定在 `packages/web-shell/client/components/event-inbox/` 内，不改 daemon API，不碰全局 `ToastHost` 与 `i18n.tsx`。Event Inbox 的稍后提醒与条件唤醒由主干上已合入的 `#21980` case-wake 实现单独承载，不在本切片范围内。

全部新增文案统一收口在 `event-inbox-messages.ts`，并同步覆盖 Web Shell 的全部六种语言（`en`、`zh-CN`、`zh-TW`、`ja`、`ru`、`ar`）。

## 设计决策

### 1. 统一 5 秒可撤销提示（`InboxUndoToast.tsx`、`EventInboxPanel.tsx`）

- **触发范围**：单条 `确认` / `处理并下一条`（`Alt+E`）、卡片快捷操作确认、批量 `全部标记处理`、批量菜单确认与合并清理分组 `onAckAll` 均在 Event Inbox 容器底部弹出 5 秒悬浮可撤销提示（`role="status"`、`aria-live="polite"`，层级高于窄屏侧栏浮层、低于 Radix 弹层）。该提示替代原有内联批量撤销条（`InboxLocalActions` 现仅保留已处理标签页的 `清除` 操作）。
- **防踩踏精确回滚与焦点还原**：
  - 每次操作生成单调递增序号并保存精确确认补丁快照；连续操作以最新一次为准刷新提示并重置 5 秒计时，绝不覆盖前序条目。
  - `useInboxLocalActions.mark` 返回本次生效的确认补丁；`rollbackAck(patch)` 复用 `restorableIds`，确保后续新确认或已消失条目不被误删；`restoreButton(item, onRestored)` 恢复单条已处理卡片并同时关闭当前提示。
  - 仅当该操作直接推进了当前选中项且用户尚未手动切换焦点时，撤销后同步恢复原 `selectedEventId`。
- **键盘与移动端触控**：提示显示期间，在非输入区、非 `.xterm`、非模态对话框/菜单/列表且无打开的悬浮浮层（`data-slot="popover-content|dropdown-menu-content|select-content"` 且 `data-state="open"`）时按 `Z` 或 `Ctrl/Meta+Z` 即可撤销。共享守卫收口在 `inbox-keyboard-guards.ts`，由 `EventInboxPanel.tsx` 与 `InboxUndoToast.tsx` 共同引用且不产生模块循环。Toast 按钮在 `@media (pointer: coarse)` 下满足 `44px` 最小触控热区，所有 CSS 统一使用 `--web-shell-font-scale` 动态字号变量，零新增裸 px `font-size`。
- **Portal 与布局隔离**：提示在 Event Inbox 容器内通过 `useWebShellPortalRoot()` 与共享 `Button` 渲染；当嵌入式 Inbox Agent 视图打开时自动禁用。

## 风险与边界

- daemon 侧会话归档/释放/停止操作已有独立确认弹窗，不在本次本地确认回滚范围内。
- 提示仅保留单个槽位，快速连续确认会以最新一次覆盖前一次提示；撤销只作用于最近一次操作（与旧内联条一致）。
- 本切片不新增跨标签页确认存储同步，既有确认持久化语义保持不变。

## 验收标准与验证

- `event-inbox-undo-toast.test.tsx` 覆盖 `处理并下一条`、卡片确认、批量确认的 5 秒 Undo Toast，精确焦点还原，5 秒后自动消失，搜索框内 `Z` 忽略与非输入区 `Z` 撤销，连续操作互不覆盖，已处理卡片恢复同时关闭提示，以及 `.xterm`、dialog、menu、listbox 与打开浮层下的键盘守卫。
- `InboxLocalActions.test.tsx` 覆盖 `mark` 返回确认补丁、`rollbackAck` 仅回滚仍活跃的原始成员（后续确认、同毫秒覆盖、已消失事件不被误删）以及 `clear`。
- 既有 `event-inbox` 全部测试（`event-inbox-model`、`event-inbox-attention`、`event-inbox-i18n`、`InboxLocalActions`、`EventInboxSidePane`、`EventInboxPanel`）、`raw-px-font-size-ratchet.test.ts`、`interactive-cards-typography.test.ts`、`typecheck` 与 `lint` 均需全部通过。
