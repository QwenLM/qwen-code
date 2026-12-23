# Event Inbox：稍后提醒（Snooze）与撤销提示（Undo Toast）

[English](event-inbox-snooze-and-undo.md) | [简体中文](event-inbox-snooze-and-undo.zh-CN.md)

## 问题与范围

此前 Event Inbox 仅支持二元分诊：要么保留在 `待处理` 中，要么标记 `已处理`（本地确认，直到事件指纹变化才重新出现）。用户无法将暂不紧急的提醒延后到指定时间再回来处理；同时只有批量确认提供内联撤销条，单条确认 / 处理并下一条没有即时回滚手段，误点后只能去 `已处理` 中翻找恢复。

本切片严格限定在 `packages/web-shell/client/components/event-inbox/` 内实现（不改 daemon API，不碰全局 `ToastHost` 与 `i18n.tsx`）。全部新增文案统一收口在 `event-inbox-messages.ts`，并同步覆盖 Web Shell 的全部六种语言（`en`、`zh-CN`、`zh-TW`、`ja`、`ru`、`ar`）。

## 设计决策

### 1. Snooze 数据模型、持久化与自动唤醒

- **持久化（`event-inbox-snooze.ts`）**：按事件 ID 将 `{ snoozeUntil, snoozedAt, fingerprint? }` 持久化在 `localStorage` 键 `qwen-web-shell-event-inbox-snoozes-v1` 中，上限 `500` 条，并防御原型链污染键名与损坏 JSON。新建延后条目会绑定当前活跃事件的 `fingerprint`，避免条目自动解决后残留的孤儿延后记录隐藏同一事件的新一次故障。当 `localStorage` 不可用或抛出配额异常时自动回退到内存映射。过期条目（`snoozeUntil <= now`）在读取、写入与唤醒检查时自动清理。
- **预设与自定义选择器（`InboxSnoozeMenu.tsx`）**：提供精简的本地时间预设——`1 小时后`、`今天稍晚`（12 点前取 14:00、17 点前取 18:00、20 点前取 21:00，20 点起隐藏以保证所有选项严格递增）、`明早 9:00`、`下周一 9:00`（周日自动推进 +8 天以免与明早的周一重复），以及内联 `datetime-local` 自定义日期时间表单，校验非法日期、过去时间与超过一年的超远时间。预设仅在弹层打开时计算，关闭行零时钟/格式化开销。
- **队列投影与未读角标（`event-inbox-model.ts`、`event-inbox-attention.ts`）**：
  - `reconcileEventInbox` 与 `reprojectEventInboxState` 将处于 Snooze 期的条目从 `待处理` 与 `全部动态` 中隐藏，并按到期时间从早到晚排入 `snoozedItems`。
  - 本地确认（`ackMap`）优先级高于延后；对已延后条目执行标记处理会同时清理其延后记录，并纳入撤销快照。
  - 若条目在延后期间其底层条件已消解，它会自动移出 `snoozedItems` 并记入 `auto_resolved`。
  - `deriveEventInboxAttentionCount` 将已延后的阻塞审批/提问（遵循审批优先于提问的优先级）、回合报错与 daemon 异常从侧边栏未读角标中排除（外部聚合传入的 PR watch 计数保持不变）。
- **轻量自动唤醒**：`EventInboxPanel` 与 `useEventInboxAttentionCount` 仅在存在未到期 Snooze 时注册单个 `setTimeout`（延迟上限钳位在 `24h`，避免 32 位定时器溢出），同时监听 `document` 的 `visibilitychange`（切回 `visible`），保证休眠或后台切回前台时立即唤醒。跨标签页通过 `storage` 与 `qwen:event-inbox-snoozes-changed` 同步。
- **已延后视图**：为避免无用常驻占屏，仅当存在已延后条目或用户正停留在 `已延后` 标签页时才展示该 Tab。每张延后卡片与侧栏顶部展示目标唤醒时间与剩余时长（仅在浏览 `已延后` Tab 时每 60 秒轻量刷新），并提供一键 `立即唤醒` 与调整提醒时间入口。

### 2. 统一 5 秒可撤销提示（Undo Toast）

- **触发范围（`InboxUndoToast.tsx`、`EventInboxPanel.tsx`）**：单条 `确认` / `处理并下一条`（`Alt+E`）、批量 `全部标记处理` / 勾选批量确认、`稍后提醒`（含改期）及 `立即唤醒` 均在 Event Inbox 容器底部弹出 5 秒悬浮可撤销提示（`role="status"`、`aria-live="polite"`，层级高于窄屏侧栏浮层、低于 Radix 弹层）。该提示替代原有的内联批量撤销条，避免重复占屏，同时保留 `data-testid="event-inbox-undo"` 与 `useInboxLocalActions` 既有 hook 契约。
- **防踩踏精确回滚与焦点还原**：
  - 每次操作生成单调递增序号并保存精确补丁与前值快照；连续操作以最新一次为准刷新提示并重置 5 秒计时，绝不覆盖前序条目。
  - 确认回滚复用 `restorableIds`，确保后续新确认或已消失条目不被误删。
  - 延后回滚校验条目对象引用一致（无关过期清理与未改动条目的跨标签页存储重写都会保留原引用），对改期操作执行撤销时精确回退到此前未过期的 `snoozeUntil`。
  - 仅当该操作直接推进了当前选中项且用户尚未手动切换焦点时，撤销后同步恢复原 `selectedEventId`。
- **键盘与移动端触控**：提示显示期间，在非输入区、非 `.xterm`、非模态框且无打开浮层时按 `Z` 或 `Ctrl/Meta+Z` 即可撤销。弹层选项、自定义输入与 Toast 按钮在 `@media (pointer: coarse)` 下均满足 `44px` 最小触控热区，所有 CSS 统一使用 `--web-shell-font-scale` 动态字号变量，零新增裸 px `font-size`。
- **React 18/19 与 Portal 隔离**：`InboxSnoozeMenu` 复用共享 `ui/popover`（内部接入 `useWebShellPortalRoot()`），并通过 `React.forwardRef` 封装 `InboxSnoozeTriggerButton` 以兼容 React 18/19 的 Radix `asChild`。

## 风险与边界

- Snooze 状态保存在浏览器本地 `localStorage` 中，与现有本地确认（`ackMap`）语义一致，不跨设备或在 daemon 侧持久化。
- `useEventInboxAttentionCount` 中外部传入的 `prWatchNeedsHumanCount` 为聚合数值，不单独在 Event Inbox 内按条 Snooze。
- daemon 侧会话归档（`archiveSessionsData`）已有独立确认弹窗，不在本次本地 `ackMap`/`snoozeMap` 撤销范围内。

## 验收标准与验证

- 独立测试套件 `event-inbox-snooze-undo.test.tsx`、`event-inbox-snooze-helpers.test.ts` 与 `event-inbox-snooze-ui.test.tsx` 覆盖预设单调性（含午后/晚间与周日跨周）、自定义时间校验、存储容错与过期清理、畸形 JSON 与原型污染键防御、指纹绑定的状态机投影、未读角标优先级与定时/前台唤醒、`React.forwardRef` 与 `useWebShellPortalRoot()` 隔离及焦点管理，以及单条/批量确认、延后、改期、唤醒、跨标签页存储重写后的 Undo Toast 回滚、键盘防误触与连续操作隔离。
- 既有 `event-inbox` 全部测试（`event-inbox-model`、`event-inbox-attention`、`event-inbox-i18n`、`InboxLocalActions`、`EventInboxSidePane`、`EventInboxPanel`）、`raw-px-font-size-ratchet.test.ts`、`interactive-cards-typography.test.ts`、`typecheck` 与 `lint` 均需全部通过。
