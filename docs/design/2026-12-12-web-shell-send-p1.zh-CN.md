# Web Shell 发送延迟（P0 + P1）：增量投影、启动配置合并与乐观渲染

[English](2026-12-12-web-shell-send-p1.md) | [简体中文](2026-12-12-web-shell-send-p1.zh-CN.md)

## 问题

Web Shell 发送消息存在两类感知延迟：

1. **已有会话（P0）**：结构性转写更新受 100 ms 输入静默窗与 50 ms 帧节流阻塞，
   每次发送都会全量重投影历史消息、触发平滑滚动落底，且纯文本 mid-turn 排队行需等
   HTTP 返回后才渲染。
2. **新会话与附件（P1）**：Welcome 页首条消息需等待 1.5–6 秒会话创建完成才显示用户
   气泡；模型、推理力度与 Plan 模式通过 1–3 次串行 post-create RPC 下发；带附件消息
   和 Managed 模式在服务端响应前均无乐观气泡。

## 目标

1. 结构性转写变更绕过输入静默/节流窗立即通知；新增用户尾部增量投影并保留历史行引
   用；纯文本 mid-turn 立即乐观插入排队行；落底滚动改用 `'auto'`。
2. 将非默认模型、推理力度与 Plan 模式合并进 `POST /session`，同时保留工作区默认模型
   持久化、best-effort 回退与 Plan 模式的 fail-closed 确认。
3. Welcome 页提交时在会话创建完成前立即渲染乐观用户消息。
4. 放开带附件消息与 Managed 模式的乐观渲染。

## 范围边界

- `sessionAdapter` 宿主保持既有非乐观路径：适配器事件流缺少 `originatorClientId`，
  无法安全去重。
- Slash 命令（`/`）、Shell 命令（`!`）、重试提交与过载暂停状态排除在 Welcome 乐观渲染
  之外。
- PR #19998 触屏 blur 契约保持不变：composer commit 时序、焦点到达计数与 `readOnly`
  / `disabled` 行为均保留。
- 不支持 `session_startup_config` 或未回传 `planModeApplied` 的旧 daemon 透明回退至
  post-create setter。

## 方案

### P0：结构性立即通知、尾部增量投影与 mid-turn 乐观行

- `useAnimationFrameTranscriptBlocks.ts`：当 `store.getBlockChangeSummary()` 报告结
  构变更时，取消排队帧并同步通知，不再等待输入静默窗；纯流式文本增量继续走节流/延
  迟路径。
- `useMessages.ts`：新增 `projectAppendedTailMessages` 仅投影新追加的独立 user 块并
  复用既有消息引用；重写 `reuseUnchangedProjectedPrefix` 在全量重投影时保留相等前缀
  对象引用。
- `useQueuedPrompts.ts`：纯文本 mid-turn 提交立即插入 `midTurnState: 'submitting'` 行，
  服务端响应后原地升级或移除。
- `MessageList.tsx`：用户发送落底改用 `'auto'`，消除平滑滚动延迟。

### P1：启动配置合并与创建时 Plan 模式

- `sessionPreparation.ts`：
  - 显式传入 `startupConfig`（如订阅草稿模型）时，在支持能力的前提下将
    `reasoningEffort` 合并入 `startupConfig`。
  - 工作区仅选模型（无 `reasoningEffort`）且支持能力时，通过 `POST /session` 顶层
    `modelServiceId` 下发，由 daemon 在同一次请求内调用 `unstable_setSessionModel`，
    消除 post-create 往返的同时保留默认模型持久化与 `modelApplied` best-effort 语义。
  - 同时指定模型与 `reasoningEffort` 且支持 `session_startup_config` 时，通过
    `startupConfig: { modelServiceId, reasoningEffort }` 在单次 `POST /session` 中
    fail-closed 应用两者。
  - 工作区 Plan 模式随非 plan `approvalMode` 一并传入 `planMode: true`。
- `packages/acp-bridge` 与 `packages/cli`：在路由（`parseOptionalPlanMode`）和
  bridge（`parseStartupOptions` / `validateStartupPlanMode`）两层校验 `planMode`；
  `assertStartupPlanModeApplied` 在输出 `planModeApplied: true` 前核验两个半部：
  agent 返回 `mode === 'plan'`，且保留了请求的执行策略。未确认时关闭刚创建的会话，
  并抛出携带 sessionId 的 `SessionStartupConfigError('startup_config_rejected')`，
  使 REST 路由与 ACP dispatch 两条路径都回滚已持久化的 recording，而不再留下
  409 冲突或可列出的幻影会话。
- `session-create-requests.ts` 承载建会话请求构造（共享的 override 省略规则、
  thread 作用域的 detached 请求、以及 standalone 子集）。standalone builder 在
  运行时丢弃工作区专属键，因为 `POST /standalone/sessions` 校验精确 body。

### P1：Welcome、附件与 Managed 乐观渲染

- `pending-welcome-prompt.ts` 与 `App.tsx`：在 `messages.length === 0` 时于
  `LiveMessageList` 渲染 `PendingWelcomePrompt`。基于 token 的清理防止旧请求清掉新状
  态；`sourceVersion`、`workspaceCwd`、`allocatedSessionId`、`managedMode` 不匹配或
  真实消息到达时立即隐藏。
- `prompt-optimistic.ts`、`actions.ts` 与 `sdk-typescript`：上传开始前先插入携带本地
  文件 `Blob` 的用户块。上传被接受时每个文件必有对应引用，故 `syncOptimisticPromptFiles`
  以不带 `includeData` 的形式回填 `attachmentId`，经 `updateLocalUserTranscriptMessage`
  释放本地 `Blob`（同步调整 `retainedBytes`）；若无任何引用说明请求未离开本端，跳过回填
  并保留本地预览以支持重试。
- `optimistic-managed-messages.ts`、`ManagedSessionsPage.tsx` 与
  `use-managed-chat-controller.ts`：追踪 Managed 乐观用户消息，优先按 `turnId` 对账
  （在途时回退 `afterEventId`），在切换会话、中止、丢弃或报错时清理过期状态。

## 设计决策

- **顶层 `modelServiceId` 与 `startupConfig` 分流**：工作区纯选模型走顶层
  `modelServiceId` 既省掉 post-create `setModel` RPC，又保留 `persistDefault: true` 与
  best-effort 回退；`startupConfig` 保留给 fail-closed 组合（显式草稿配置或
  模型 + `reasoningEffort`）。
- **`planModeApplied` fail-closed 校验**：bridge 校验 `applied.mode === 'plan'`，避免
  忽略 `planMode: true` 的旧 agent 静默在宽松审批模式下运行 Plan 请求。
- **Token 清理与尾块比对**：避免旧提交晚期失败误清更新状态，避免 mock store 误捕
  block id。
- **可选 store 方法**：`updateLocalUserMessage` 在 `DaemonTranscriptStore` 上保持可选，
  兼容既有测试 mock。

## 约束

- `App.tsx` 体积棘轮上限：31,354 行。
- `session-control-plane.ts` 体积棘轮上限：18,383 行。
- `actions.ts` 阈值：5,000 行（已抽出辅助函数至 `prompt-optimistic.ts`）。

## 验证计划

- 覆盖 `acp-bridge`、`sdk-typescript`、`cli` 与 `web-shell` 的聚焦单测，涵盖启动配置与
  Plan 校验/回滚、`updateLocalUserTranscriptMessage`、`sessionPreparation` 合并与回退、
  `pending-welcome-prompt`、`prompt-optimistic`、`optimistic-managed-messages`、
  `useMessages.tailAppend`、`useAnimationFrameTranscriptBlocks`、`useQueuedPrompts`
  以及触屏 blur。
- 基于真实 `qwen serve --web --enable-session-shell` 与 Playwright Chromium / WebKit 的
  无 mock 端到端验证：Welcome 首条延迟与单次 `POST /session` 配置合并、120 轮历史发送
  延迟、附件上传前乐观预览与对账、mid-turn 乐观行以及触屏 blur 轨迹校验。

## 验收标准

- Welcome 首条消息在 `POST /session` 返回前立即出现在 DOM，对账后无重复气泡。
- 支持能力时模型、推理力度与 Plan 模式在单次 `POST /session` 内应用且零 post-create
  RPC，同时保留工作区模型持久化与旧 daemon 回退。
- 未确认的 `planMode: true` fail-closed 并销毁新建会话。
- 带附件消息在上传完成前即展示，提交成功后释放本地 `Blob`，失败时保留重试能力。
- Managed 乐观消息对账无重复，切换会话或中止后不再复现。
- 触屏 blur 契约通过 mobile-webkit E2E 且非空 `focusout` 为 0。
- 构建、类型检查、eslint/oxlint 与文件体积棘轮全部通过。
