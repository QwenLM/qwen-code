# Event Inbox：统一撤销提示（Undo Toast）

[English](event-inbox-undo-toast.md) | [简体中文](event-inbox-undo-toast.zh-CN.md)

## 问题与范围

此前 Event Inbox 仅通过 `InboxLocalActions` 渲染的内联撤销条支持批量确认回滚，单条确认 / 处理并下一条（以及卡片快捷确认）没有即时撤销手段，误点后只能切到 `已处理` 标签页手动恢复。

本切片用统一的专用行 5 秒 Undo Toast 替代原有内联批量撤销条，覆盖单条确认、键盘 `Alt+E`（处理并下一条）与批量确认（含合并清理分组行的 `onAckAll` 及批量菜单确认）。改动严格限定在 `packages/web-shell/client/components/event-inbox/` 内，不改 daemon API，不碰全局 `ToastHost` 与 `i18n.tsx`。Event Inbox 的稍后提醒与条件唤醒由主干上已合入的 `#21980` case-wake 实现单独承载，不在本切片范围内。

全部新增文案统一收口在 `event-inbox-messages.ts`，并同步覆盖 Web Shell 的全部六种语言（`en`、`zh-CN`、`zh-TW`、`ja`、`ru`、`ar`）。

## 设计决策

### 1. 统一 5 秒可撤销提示（`InboxUndoToast.tsx`、`EventInboxPanel.tsx`）

- **触发范围**：单条 `确认` / `处理并下一条`（`Alt+E`）、卡片快捷操作确认、批量 `全部标记处理`、批量菜单确认与合并清理分组 `onAckAll` 均弹出 5 秒悬浮可撤销提示（`role="status"`、`aria-live="polite"`）。该提示替代原有内联批量撤销条（`InboxLocalActions` 现仅保留已处理标签页的 `清除` 操作）。
- **专用流式行（绝不覆盖控件）**：提示改为布局流中的专用行而非绝对定位浮层。宽屏与窄屏列表视图下作为左侧列表列底部的 flex 行渲染；header、controls/filters 与列表统一包入可滚动的 `leftScrollRegion`（`flex: 1 1 auto; min-height: 0; overflow-y: auto`），因此在 `390×320` 且 Filters 展开时，上方内容整体收缩/滚动而 Toast 行保持固定可见（批量 `Done (N)` 可立即撤销）。窄屏侧栏浮层内通过 `EventInboxSidePane` 的 `banner` 插槽渲染在 header/操作栏之后、可滚动 body/composer 之前，因此在极短视口或展开多行草稿的 composer 下都不会遮挡 `Done`、`Done & Next`、模型选择器、Add 菜单或审批模式按钮。窄屏布局下将 header 的元数据行封顶为 `44px` 并允许纵向滚动（`overflow-y: auto`），同时 context bar 拆成上下两行全宽布局：摘要行（严重度徽标、完整 headline、detail chip，仅在必要时横向滚动）与独立的横向可滚动作区行动作行（`Done & Next`、归档/删除/更多、`Done`）。因此归档/删除/更多动作不会再把摘要压成 0 宽，动作也可通过横向滚动保持可达。在 CI 的 DejaVu Sans 基线字体下，启用 archive/delete 能力时 `390×320` 的高 PR header 实测为 `178px`，嵌套 `ChatPane` 保留 `70px` 高度（`scrollHeight 148`），Chromium 真实触摸滑动与 WebKit 的布局/点击回退均可露出并激活 composer 控件，同时 Undo 行保持可见。
- **防踩踏精确回滚、选中项还原与稳定截止时间**：
  - 每次操作生成单调递增序号、记录绝对过期时间 `expiresAt = Date.now() + 5000` 并保存精确确认补丁快照；连续操作以最新一次为准刷新提示，绝不覆盖前序条目。
  - 倒计时仅调度到 `expiresAt` 的剩余时间，撤销入口也会再次校验 `expiresAt`，因此即使关闭计时器被节流或时钟前跳，超过截止时间后按 `Z` 或激活残留按钮都不再生效；在窄屏浮层 banner 与列表列提示行之间切换引发重挂时不会重置 5 秒窗口。
  - `useInboxLocalActions.mark` 返回本次生效的确认补丁；`rollbackAck(patch)` 复用 `restorableIds`，确保后续新确认或已消失条目不被误删；`restoreButton(item, onRestored)` 恢复单条已处理卡片并同时关闭当前提示。
  - 仅当该操作直接推进了当前选中项、自动推进后选择修订号未变化且用户未手动切换焦点时，撤销后才恢复原 `selectedEventId`（包括离开再回到同一卡片的 B → C → B 场景也不会覆盖手动选择）。
- **键盘与移动端触控**：提示显示期间，在非输入区、非 `.xterm`、非模态对话框/菜单/列表且无打开的悬浮浮层（`data-slot="popover-content|dropdown-menu-content|select-content"` 且 `data-state="open"`）时按 `Z` 或 `Ctrl/Meta+Z` 即可撤销。拉丁字母优先按逻辑 `event.key` 判断（忽略 `key='y', code='KeyZ'` 与 `Ctrl+Y`；QWERTZ 下 `key='z', code='KeyY'` 正常撤销），仅当 `key` 非可识别字母时才回退到 `event.code === 'KeyZ'`。共享守卫收口在 `inbox-keyboard-guards.ts`，由 `EventInboxPanel.tsx` 与 `InboxUndoToast.tsx` 共同引用且不产生模块循环。Toast 按钮在 `@media (pointer: coarse)` 下满足 `44px` 最小触控热区，所有 CSS 统一使用 `--web-shell-font-scale` 动态字号变量，零新增裸 px `font-size`。
- **Portal 与布局隔离**：提示在 Event Inbox 列表列或窄屏浮层内通过 `useWebShellPortalRoot()` 与共享 `Button` 渲染；当嵌入式 Inbox Agent 视图打开时自动隐藏并禁用，已处理标签页 `清除` 会关闭当前提示。

## 风险与边界

- daemon 侧会话归档/释放/停止操作已有独立确认弹窗，不在本次本地确认回滚范围内。
- 提示仅保留单个槽位，快速连续确认会以最新一次覆盖前一次提示；撤销只作用于最近一次操作（与旧内联条一致）。
- 本切片不新增跨标签页确认存储同步，既有确认持久化语义保持不变。

## 验收标准与验证

- `event-inbox-undo-toast.test.tsx` 覆盖 `处理并下一条`、卡片确认、批量确认的 5 秒 Undo Toast，侧栏选中项还原，5 秒后自动消失，重挂以及窄屏浮层返回列表切换后保持原截止时间（原始截止后 `Z` 失效），关闭计时器未运行时撤销入口仍按 `expiresAt` 复检（过期后 `Z`/按钮均被忽略），搜索框内 `Z` 忽略与非输入区 `Z` 撤销，修饰键/重复/输入法组合守卫，逻辑键优先于物理键（QWERTZ 下 `y/KeyZ` 忽略、`z/KeyY` 撤销），连续操作互不覆盖，手动跳转与 B → C → B 重选后不覆盖选中，`清除` 与已处理卡片恢复关闭提示，Inbox Agent 打开时隐藏，ARIA 状态与按钮可访问语义，`.xterm`/dialog/menu/listbox/浮层守卫，以及流式行/coarse pointer 44px CSS 规则。
- `InboxLocalActions.test.tsx` 覆盖 `mark` 返回确认补丁、`rollbackAck` 仅回滚仍活跃的原始成员（后续确认、同毫秒覆盖、已消失事件不被误删）以及 `clear`。
- `web-shell.event-inbox-undo-toast.mobile.spec.ts` 为 `@smoke` 触控设备 Playwright 测试（Pixel 7/iPhone 项目），启用基线 `session_archive_idle_guard`/`session_delete_idle_guard` 能力：复现 `390×844` → `390×320` 的高 PR header 场景，断言摘要行保留可读宽度且 headline 全文可见、动作行可横向滚动使 Done 保持可达、封顶后的 header 仍留下正高度的可滚动 `ChatPane` 区域，在嵌套 pane 上于 Chromium 执行真实触摸滑动（CDP `Input.dispatchTouchEvent`）；WebKit 因 Playwright 1.61 在 `isMobile` 下拒绝 wheel 输入，改为断言 pane 具备 `overflow-y: auto` 并显式设置 `scrollTop = Math.min(80, scrollHeight - clientHeight)` 进行布局与点击校验（该回退不能验证原生 swipe），随后在 Undo Toast 可见时命中并点击 composer 的 Add 控件打开菜单。
- `web-shell.event-inbox-undo-toast.spec.ts` 包含七条隔离的 Playwright `@smoke` 浏览器测试：桌面（`1280×720`）与窄屏浮层（`390×844`）的模型选择器布局/不重叠检查与真实点击；独立窄屏浮层 Undo 真实点击恢复条目；独立窄屏浮层 Add 菜单真实点击；短视口（`390×320`）下 `Done`/`Done & Next`/Undo 命中与真实点击，并在命中 composer footer 前对嵌套 `ChatPane` 执行真实滚轮手势；`568×320` 多行展开 composer 场景下 `Done & Next` 在 Toast 可见时仍可点击；`390×320` 且 Filters 展开时点击批量 `Done (3)`，验证固定在视口内的 Undo 行可被真实点击并恢复全部三条且布局不变。每个对 5 秒计时敏感的交互都使用独立的确认/Toast，避免与截止时间竞态。
- 既有 `event-inbox` 全部测试（`event-inbox-model`、`event-inbox-attention`、`event-inbox-i18n`、`InboxLocalActions`、`EventInboxSidePane`、`EventInboxPanel`）、`raw-px-font-size-ratchet.test.ts`、`interactive-cards-typography.test.ts`、`typecheck` 与 `lint` 均需全部通过。
