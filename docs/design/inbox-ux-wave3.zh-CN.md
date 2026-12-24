# 以决策为首页的事件收件箱 — 第三批（处理偏好推荐与结果异常追踪）

[English](inbox-ux-wave3.md) | [简体中文](inbox-ux-wave3.zh-CN.md)

## 提案与范围

基于[第二批](inbox-ux-wave2.zh-CN.md)（`cbac779db63f`），第三批在不修改后端协议、不新增执行权限、也不自动启用策略的前提下，补齐用户可控规则草稿推荐与处理结果/异常可见性。打开事件收件箱保持零模型调用；新增客户端持久化均有上限、防原型污染、事件驱动缓存（无关重渲染零 `localStorage.getItem`），并在存储拒写时安全降级。

## 组合契约

在 `packages/web-shell/client/components/event-inbox` 内使用 SDK 类型（下文 `Case` 指 `DaemonInboxCase`）。各切片独立维护 6 个新文件（模型、模型单测、组件、CSS Module、组件单测、六语文案 `0..5`，顺序同 `schedulerMessages`）。父侧合流负责注册文案并接线进 `InboxScheduler`、`InboxSchedulerSettings`、`InboxAgent` 与 `EventInboxPanel`；各切片不得修改共享文件。

- J（S11 — 用户处理偏好与策略草稿推荐）：
  - `inbox-preference-suggestions.ts`：独立存储键 `qwen-web-shell-inbox-preference-signals-v1`，变更事件 `qwen:inbox-preference-signals-changed`，上限 `MAX_PREFERENCE_EVENTS = 200` 与 `MAX_DISMISSED_PATTERNS = 100`。存储记录与内存缓存按当前聚焦 daemon 的 origin 隔离（`preferenceStorageKey(daemonOrigin)` 追加编码后的 origin 后缀），切换主机时即使两个 daemon 暴露同名工作区，批准与忽略记录也互不串用。
  - 导出 `MIN_PREFERENCE_APPROVALS = 3`、`preferenceStorageKey(daemonOrigin?: string): string`、`PreferenceApprovalInput`、`PreferenceStoreState`、`InboxPreferenceSuggestion`、`ApprovalEventRef`、`ApprovalEventKindSource`、`resolveApprovalEventKind(workspaceId: string, refs: readonly ApprovalEventRef[], events: readonly ApprovalEventKindSource[] | undefined): string | undefined`、`isEligiblePreferenceApproval(input: Pick<PreferenceApprovalInput, 'action' | 'playbookId'>): boolean`、`recordPreferenceApproval(input: PreferenceApprovalInput, daemonOrigin?: string)`、`dismissPreferenceSuggestion(patternKey: string, now?: number, daemonOrigin?: string)`、`derivePreferenceSuggestions(settings: DaemonInboxAgentSettings | undefined, state?: PreferenceStoreState, daemonOrigin?: string): InboxPreferenceSuggestion[]`、`buildDraftPolicyFromSuggestion(suggestion: InboxPreferenceSuggestion, existingPolicyIds: readonly string[]): DaemonInboxAgentPolicy`，以及 `usePreferenceStoreState(enabled?: boolean, daemonOrigin?: string): PreferenceStoreState`。
  - 安全约束：仅记录显式的 `accept` 决定，且仅当事件引用的 `workspaceId`、事件 `id` 与 `version` 在当前事件快照中匹配到唯一事件类型时才记录；无法唯一确定类型时跳过批准，避免把推测值写入策略。默认决策流通过既有 `GET /daemon/inbox` 路由读取实时快照（零模型调用）；实时请求不可用或格式无效时回退到手动分析事件快照。快照读取仅针对符合条件的动作，并与批准决定并行发起，绝不阻塞决定提交或页面刷新；仅当批准成功且快照精确匹配后异步记录偏好。按 `(workspaceId, caseId, decisionId)` 去重批准记录，防止重试抬高计数。仅对配置范围与当前可用 `view.workspaceIds` 的交集生成建议，并在可用列表变化时重新计算；从手动模式返回设置时保留正在编辑的表单、草稿预填与未保存修改。仅允许安全且非破坏性的提案参与推荐：`dispatch_playbook`（须带明确 `playbookId`）、`create_session`、`dismiss_event`（延后或拒绝任务绝不计为批准）。绝不为 `archive_session`、`resume_session`、`escalate_human` 或 `complete_case` 推荐策略。绝不自动保存或推荐 `mode: 'automatic'`；所有生成的策略草稿均固定为 `mode: 'assist'` 且 `enabled: false`，必须由用户在 `InboxSchedulerSettings` 中显式审阅、预览、启用并保存。未授权工作区、已忽略模式或已被现有启用策略覆盖的模式一律不推荐。
  - `InboxPreferenceSuggestionBar.tsx`：参数 `{ suggestions: readonly InboxPreferenceSuggestion[]; disabled?: boolean; onReviewDraft: (suggestion: InboxPreferenceSuggestion) => void; onDismiss: (patternKey: string) => void }`。渲染为 `null`（`0px` 占位）当 `suggestions.length === 0`；每次最多紧凑展示 1 条首要建议，提供 `Review draft` 与 `Not now` 操作，两者在 `disabled` 为真时均禁用（例如设置刷新期间）；在窄屏与窄横屏视口下自动换行展示完整摘要与工作区，不再截断。
- K（S12 — 处理结果反馈与异常追踪）：
  - `inbox-case-outcome.ts`：导出 `InboxCaseOutcomeKind`（`'verified_completed' | 'completed_unverified' | 'cancelled' | 'readonly_diagnosed' | 'delivery_uncertain' | 'not_delivered' | 'needs_attention_retry' | 'in_progress' | 'none'`）、`InboxCaseOutcomeSeverity`（`'ok' | 'info' | 'warning' | 'error'`）、`InboxCaseOutcome`、`classifyInboxCaseOutcome(item: Case, history?: DaemonInboxCaseDetail['history']): InboxCaseOutcome`、`countCaseAnomalies(items: readonly Case[]): number`，以及 `formatOutcomeDuration(durationMs: number | undefined): string | undefined`。
  - 证据诚实原则：`verified_completed` 要求 `item.state === 'completed'` 且具备验证/完成证据（或非会话型 `dismiss_event`/`complete_case`）；会话动作（`create_session`/`dispatch_playbook`/`resume_session`）到达 `completed` 却在历史中缺少 `verifying` 步骤时归类为 `completed_unverified`（`isAnomaly: true`）。未消除的 `receipt_unknown` 归类为 `delivery_uncertain`（`isAnomaly: true`），即使后续被取消亦然。`readonly_diagnosis_ready` 归类为 `readonly_diagnosed` 且绝不暗示已修复。`evidencedSessionId` 必须具备已接纳证据（绝不将来源或计划目标误作处理者）。绝不为终态 `completed` 或 `cancelled` 任务虚构后端重开动作。
  - `InboxCaseOutcomeCard.tsx`：参数 `{ detail: DaemonInboxCaseDetail; busy?: boolean; onOpenSession?: (workspaceId: string, sessionId: string) => void; onRecheck?: () => void }`。渲染为 `null`（`0px` 占位）当 `outcome.kind === 'none'` 或无异常 `in_progress`。对终态或异常结果展示结论、有证据的处理者/耗时/尝试次数、只读 `Re-check status`（传入 `onRecheck` 时）以及 `Open session`（仅同时存在 `evidencedSessionId` 与 `onOpenSession` 时）。

## 验收与风险

X 在 `1360px`、`667x375` 横屏与 `390px` 视口下基于隔离打包 `dist/cli.js serve` 验证且打开零模型调用：S11 保持 `0px` 当未达阈值或面对不安全动作（`archive_session`、`resume_session`），在 3 次不同安全批准后展示单条草稿建议且零 `PATCH /daemon/inbox/agent/settings`，在设置中打开未保存的 `mode: 'assist'` / `enabled: false` 策略草稿当点击 `Review draft`，在窄屏与横屏下完整换行展示摘要与工作区，忽略后持久化回到 `0px`；S12 区分已验证完成、未验证完成异常、投递不确定、只读诊断与已取消结果，支持只读 `Re-check status`（仅 `GET`）及有证据时的 `Open session`，绝不提供虚假重开写入按钮。全部 CSS Module 必须满足 `--web-shell-font-scale`。
