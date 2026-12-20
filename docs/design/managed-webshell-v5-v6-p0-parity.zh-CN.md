# Web Shell Managed 模式 P0 一致性修复方案（V5/V6 验收）

[English](managed-webshell-v5-v6-p0-parity.md) | [简体中文](managed-webshell-v5-v6-p0-parity.zh-CN.md)

状态：已实现并完成本地验证（2026-12-15）

## 问题陈述

V5（会话主区域）与 V6（移动端布局）跨模式验收识别出 3 类阻断日常使用的 Managed Web Shell P0 缺陷：

1. **P0-A — 独立 Managed 停止键与 `Escape` 取消失效，并伴随 3 项交互缺陷：**
   - `ManagedSessionsPage` 将 Composer 取消（`composerCancelEnabled`、`composerProps.isRunning`）与 `Escape` 监听全部门控在 `home`（`hostSessionOnly || navigationTarget !== undefined`）上。独立 `ManagedAgentWebShell` 中 `home === false`，导致运行态 Composer 按钮保持灰掉的 `Send message`，且按 `Escape` 无任何响应。
   - 统一壳模式（`home === true`）下，按一次 `Escape` 就立即取消正在运行的 Turn，未对齐 Daemon 的两段式防误触确认窗口及弹层/终端/IME 拦截守卫。
   - 触屏设备运行态输入排队消息时，`ChatEditor` 内嵌的移动停止键与 `ManagedSessionsPage` 外置的 `Cancel turn` 按钮同时渲染，出现双停止键。
   - 服务端 Turn 失败事件（`event.type === 'failed'` / `summary.failure`）未标注 `source: 'turn_error'`，且在会话允许发送时缺少复制错误按钮与重试（点击 / `Ctrl+Y`）入口。

2. **P0-B — 进入审批（Approval）或用户提问（User Question）态时消息区被压到 `0px`、底栏裁切：**
   - `ManagedSessionsPage` 向 `ChatSurface` 传入 `hideComposerWhenCardActive={false}`，使约 126px 的 Composer 在审批/提问卡片下方继续占位，同时决策容器（`shrink-0`）没有最大高度上限与内部滚动。
   - 叠加独立模式多行顶栏、工作区/worktree 卡片、Todo 列表与多行单条待处理切换器后，消息滚动区被压到 `0px`（桌面提问态仅 `15px`），底部操作区被 `.chatPane { overflow: hidden }` 裁切。

3. **P0-C — 移动端软件键盘遮挡与横屏布局破坏：**
   - 独立 `ManagedAgentWebShell` 未设置 `data-compact-sidebar` 也未监听 `window.visualViewport`，覆盖式软键盘完全遮挡输入框。
   - 统一壳中 `App.tsx` 外层有 `.chatPane`，内部 `ManagedSessionsPage` 又渲染一层 `.chatPane`，导致 `.app[data-compact-sidebar] .chatPane` 同时命中两层并重复扣除两倍 `--web-shell-visual-viewport-inset-bottom`（`406.5px` x 2），消息区被压成 `0px`、输入框悬空在键盘上方 `175.5px`。
   - 独立 Managed 在移动端横屏视口（`844x390` 与 `568x320`）下，多行头部与静态工作区卡片占用 226–258px，将消息区压成 `0px` 并将输入框顶出视口底边（`384px > 320px`）。

## 范围边界

- **范围内：** `ManagedSessionsPage.tsx`、新增 `ManagedSessionsPage.module.css`、新增 `ManagedPendingActionsHeader.tsx`、`ManagedAgentWebShell.tsx`、`App.tsx`（仅复用于共享 `useVisualViewportInset`）、`App.module.css`、`managed-session-messages.ts`、独立抽离的 helper 模块（`useVisualViewportInset.ts`、`use-managed-escape-cancel.ts`、`managed-turn-retry.ts`）以及配套单元测试与 Playwright E2E 测试。
- **范围外：** 右栏容器/终端/轨迹面板、侧栏搜索/归档/Rename 一致性、Local→Managed 一键导入，以及 CLI 后端 `managed-local-*.ts`。

## 设计方案与关键决策

### 1. 共享 `useVisualViewportInset` 原语与嵌套 `.chatPane` 去重（P0-C）

- 将 `App.tsx` 中基于 `visualViewportBottomInset` 的同步副作用抽离为共享 Hook `packages/web-shell/client/hooks/useVisualViewportInset.ts`，由 `App.tsx` 与 `ManagedAgentWebShell.tsx` 共同复用，避免重复造轮子。
- `ManagedAgentWebShell` 通过 `ResizeObserver` 监测根容器宽度（`<= 760px`，与 `ManagedStandaloneSidebar` 对齐）维护 `data-compact-sidebar`，并在紧凑壳或设备本身命中粗指针查询（`isCoarsePointerDevice`）时启用 `useVisualViewportInset`，不受 `?composer=codemirror` 编辑器后端覆盖影响；`App.tsx` 同样以 `compactShell || isCoarsePointerDevice()` 启用该 hook，使统一壳在宽于 760px 的粗指针平板上也抬升输入框，两壳保持一致。
- 在 `App.module.css` 中，将 `--web-shell-visual-viewport-inset-bottom` 应用于 `.app[data-compact-sidebar] .chatPane` 与 `.app[data-visual-viewport-occluded] .chatPane`，并对任意嵌套后代 `.chatPane .chatPane` 显式清零 `padding-bottom: 0`，确保统一壳只做一次键盘抬升。

### 2. 两段式 `Escape`、统一停止权限、触屏单停止键与失败 Turn 重试（P0-A）

- 移除 `composerCancelEnabled`、`composerProps.isRunning` 与 `Escape` 监听中的 `home` 门控，使独立模式与统一壳共享同一套停止权限判定（`cancellationEnabled`、`!busy`、`summary.capabilities.canCancel`、`summary.activeTurnId`）。
- 抽离 `useManagedEscapeCancel`（`use-managed-escape-cancel.ts`），复用 `decideEscapeIntent` 实现 2000ms 两段式确认窗口（将 `cancelArmed` 透传给 `ChatEditor`）；在任意非 `Escape` 按键、超时、切换会话或丧失取消权限时自动复位。屏蔽条件覆盖 IME 组合态（`isComposing`、`keyCode === 229`）、按住重复（`event.repeat`）、已被消费的按键（`event.defaultPrevented`）、受限目标（终端、`[role="dialog"]`/`[role="alertdialog"]`、键盘作用域卡片、侧栏壳），以及通过共享 `hasOpenModalSurface(portalRoot)` 识别的打开模态面（Radix dialog/alert-dialog/drawer 内容，含 Shadow DOM 内；非模态 popover/details 不触发模态兜底）。任何被忽略的 `Escape`（目标受限、模态打开、按键已被消费或重复）都会复位已武装状态。
- 在 `ManagedSessionsPage` 中复用 `useIsTouchComposer()`：仅当非触屏且草稿含文字或附件（主按钮切为发送键）时才在 `composerFooter` 中渲染外置 `Cancel turn` 按钮；`!composerVisible && !pendingApproval`（如 `workspaceTurns: false`）时仍在隐藏 Composer 之外保留流内兜底停止键，使兜底与头部停止键互斥；当决策卡片在运行态隐藏 Composer 时将 `Cancel turn` 放入会话头部动作栏，在不额外占用纵向空间的前提下保持可达，同时单条待处理提示条保持单行并截断提示词，确保移动端提问卡的 `Submit` 按钮留在首屏内。任何运行态下屏幕上严格只有 1 个可达停止键。任务取消活区状态渲染在可隐藏的独立元数据行之外。
- 为 Managed `failed` 转录事件以及仅在 `summary.phase === 'failed'` 时的摘要 `failureMessage` 补充 `source: 'turn_error'`（流级 `detail.stoppedReason` 如 `session gone`/`history pruned` 绝不误标），使 `SystemMessage` 自动显示复制错误按钮；将失败事件的 `code` 透传为消息 `data.errorKind` 并复用 `isRetryableTurnErrorKind`，使 `loop_detected` 等不可重试类别不提供 Retry。
- 抽离纯函数模块 `managed-turn-retry.ts`：当会话允许发送（`recoveryCanSend`、`capabilities.canSend`、`!sendsBlocked`、`!pendingHere`、`!pendingElsewhere`、`!requestFailure`、生命周期阻断、模型切换与审批切换门控、`summary.phase === 'failed'`）、最新 Turn 以 `turn_error` 结束且对应前序用户消息为无附件纯文本（且未被新 Turn 或更新的可重试系统错误覆盖、未重复点击）时，将其标记为 `retryable: true`，并将点击重试与捕获阶段 `Ctrl+Y`（避免 Composer 键盘映射先 `preventDefault` 吞掉快捷键）统一接入重新提交。失败发送与 Turn 错误两类重试入口互斥，失败发送的 Retry 走 Composer 当前草稿而非旧 Turn 提示词；覆盖提交文本的重试在成功或拒绝时都不清理/覆盖无关草稿。若重试提交本身被拒绝（编码、持久化、守卫或准入失败），复位已尝试错误 ID 以恢复重试入口。

### 3. 有界滚动决策区与矮视口独立模式紧凑头部（P0-B 与 P0-C）

- 将 `ManagedSessionsPage` 传给 `ChatSurface` 的 `hideComposerWhenCardActive` 对齐 Daemon 设为 `true`（隐藏期间保持草稿挂载不丢失）。
- 新增 `ManagedSessionsPage.module.css` 约束纵向空间分配：
  - `.chatSurface { flex: 1 1 0%; min-height: 0; overflow: hidden; }`
  - `.chatTranscript { flex: 1 1 0%; min-height: 96px; }`（矮视口或键盘遮挡态为 `64px`；在 `[data-managed-empty]` 下清零为 `flex: 0 0 auto; min-height: 0` 以保护空态欢迎页垂直居中）
  - `.decisionSheet { flex: 0 1 auto; min-height: 0; max-height: min(60%, 440px); overflow-y: auto; overscroll-behavior: contain; }`（窄屏竖屏下放宽至 `64%` 使单题提问卡的 `Submit` 按钮首屏完整可见）
  - 当 `approvals.actions.length === 1` 时由 `ManagedPendingActionsHeader` 渲染紧凑单行元数据条（保留完整文案、按钮与可访问性属性），同时在审批/提问态收紧 Todo 列表最大高度。
- 将独立模式会话操作收束为单行横向可滚主栏（有活跃会话时将 `ManagedUpgrade` 与 `ManagedSurfaceDecisionsDialog` 合并进该操作栏），并在 `@media (max-height: 520px)` 与 `:global([data-visual-viewport-occluded])` 下隐藏静态次要卡片与固定模型提示（`.standaloneMetaRow`、`.standaloneSecondaryChrome`、`.composerFixedHint`），确保手机横屏（`844x390`、`568x320`）与软键盘弹出态始终保留可读消息区且输入框绝不溢出视口；窄屏竖屏下决策卡片激活时静态工作区/worktree 卡片也让出高度（`.decisionActiveChrome`），使提问 `Submit` 控件在不同引擎字体度量下都留在视口内。

## 约束与风险

- **TS 文件体积棘轮：** `App.tsx`（31,000+ 行）因抽离 `useVisualViewportInset` 实现净减行数；`ManagedSessionsPage.tsx` 将新逻辑抽至独立 helper 与 CSS 模块，控制在棘轮安全余量内。
- **浏览器模拟口径：** 本机 headless Chromium 验证覆盖模拟 `visualViewport` 软键盘与触屏粗指针仿真；真机 iOS Safari 复用 Daemon Web Shell 已线上验证的同一 `visualViewport` 原语。
- **既有测试契约同步：** 此前断言统一壳单次 `Escape` 立即取消、或在独立模式存在 Composer 时点击外置 `Cancel turn` 的少量旧测试已随新一致契约同步更新。

## 验证计划与验收标准

1. 仓库级 `npm run build && npm run typecheck` 通过。
2. Node 22 下定向单元测试套件（`useVisualViewportInset.test.tsx`、`use-managed-escape-cancel.test.tsx`、`managed-turn-retry.test.ts`、`ManagedSessionsPage.v5-v6-p0.test.tsx`、`ManagedSessionsPage.test.tsx`、`ManagedAgentWebShell.test.tsx`、`managed-session-messages.test.ts`）全部通过。
3. 在构建后的真实生产 bundle + headless Chromium 上复跑同一套改前/改后对比脚本，确认 3 类 P0 全部闭环：
   - P0-A：独立模式停止键可用且触发取消；首次 `Esc` 仅 arm 不取消、二次 `Esc` 触发取消；触屏排队输入态恰好 1 个停止键；失败 Turn 展示复制与重试按钮且点击成功重发。
   - P0-B：桌面（`1280x860`）与移动（`390x844`）审批/提问态均保留可读消息区高度（`>= 96px`），所有操作按钮完整位于视口内无裁切。
   - P0-C：独立模式（`390x844`）键盘弹出时输入框完整抬升至键盘上方（`bottom <= 437.5`）；统一壳（`390x844`）键盘避让仅生效一次（`chatPanePaddings: ["406.5px", "0px"]`）且保留可读消息区；独立模式横屏（`844x390`、`568x320`）保留可读消息区（`>= 64px`）且输入框不溢出视口。
