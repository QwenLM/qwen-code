# Inbox Agent 第一阶段 V2-F：只读 PR 诊断剧本与生产调度接通

[English](inbox-agent-phase1-v2-f.md) | [简体中文](inbox-agent-phase1-v2-f.zh-CN.md)

状态：已在分支 `pr/inbox-p1-9-readonly-diagnosis` 实现并完成本地验证（2026-12-22）。

## 问题陈述

在 V2-D 与 V2-E2 之后，生产 Inbox Agent Daemon 已能安全 fork 并绑定隔离的 `--inbox-restricted-worker` 私有受限线程（`create_session`），且私有 worker 已具备受控的 `read-only-workspace` 四工具白名单上限（`read_file`、`grep_search`、`glob`、`list_directory`）。但生产链路上的 `dispatch_playbook` 仍处于全局关闭状态（`supports(..., 'dispatch_playbook', ...) === false`），原因在于尚无具备只读语义与诚实非修改验收逻辑的剧本：

- 若在只读私有线程上直接放开修改型剧本（`maintain_pr`、`investigate_pr_ci`、`address_pr_review`、`resolve_pr_conflict`），既违背最小权限原则，也会造成虚假预期。
- 标准 `reconcile` 假定修改型轮次完成后 PR 应转为全绿；若 PR 仍有失败信号，则会触发重试（`store.replan`）或标记 `verification_failed`。只读诊断不会修改代码，直接沿用修改型验收语义必然导致死循环或误报失败。

## 目标

1. 在配置校验、Case 规划、受限准入、受限运行时、Case 持久存储、PR 证据核验与生产 Daemon 接线中引入专用只读 PR 调查剧本 `diagnose_pr_readonly`。
2. 严守动作级与剧本级最小权限：生产链路仅允许对当前受 `restricted-runtime` 活跃管控、空闲、已授权、代际开启且模型指纹匹配的 Agent 自建私有受限线程派发 `diagnose_pr_readonly`。其余所有剧本、普通开发者会话、冷盘/外部会话以及 `resume_session` 恒返回 `false`。
3. 建立诚实、不死循环的只读诊断验收语义：完成 V1-C + V2-B 独立完成证明（`completedTurn` + 独立 prompt ledger + 当前 PR 证据 + `ceiling === 'read-only-workspace'`）核验后，从原生转录安全回读该轮最终助手诊断摘要（去控制字符、单行规整且 `<= 512` 字符），转入 `awaiting_user`（`reason = 'readonly_diagnosis_ready'`），落盘 `diagnosedHead` 防止同一 commit 重复诊断并在 PR 推送新 commit 变更 `head` 时允许再诊；若 PR 巧合全绿则仍走正常 `completed` 逻辑。已核实的失败终态独立记录为 `dispatch_failed` 并释放调度名额，同时保留人工处理与零自动重发；只读派发与落盘前均须核对工作区检出 HEAD 与已验证 PR head 一致且已跟踪文件无已暂存或未暂存改动，验收前出现新 head 时标注旧结果过期并重新规划新 head。
4. 既有超大文件（`DaemonClient.ts`、`acpAgent.ts`、`Session.ts`、`server.ts`、`session-control-plane.ts`）零改动，`ts-file-size-ratchet` 退出码保持 `0`。

## 范围边界

- **范围内**：
  - `packages/settings/src/config/serve-inbox-agent-schema.ts` 及同步生成的 `packages/vscode-ide-companion/schemas/settings.schema.json`。
  - `packages/serve/src/inbox/readonly-diagnosis.ts`（新增辅助模块，承载常量、摘要清洗与原生转录受验回读）。
  - `packages/serve/src/inbox/{case-plan,case-store,case-execution,restricted-admission,restricted-runtime,restricted-thread,pr-evidence,pr-evidence-runtime,daemon-agent}.ts`。
  - 单元测试与真实打包 Daemon HTTP 进程级 E2E 测试。
- **范围外**：
  - 旧手动 Copilot 的 `packages/serve/src/inbox/plan.ts`（其可用剧本集合保持不变并显式排除 `diagnose_pr_readonly`；合入基线后共用 settings 词汇表定义）。
  - 修改型剧本（`maintain_pr`、`investigate_pr_ci`、`address_pr_review`、`resolve_pr_conflict`、`post_merge_worktree_cleanup`、`retry_transient_error`、`summarize_sub_session`）、`resume_session` 或任何写入/Shell 工具。
  - 对 `DaemonClient.ts`、`acpAgent.ts`、`Session.ts`、`server.ts`、`session-control-plane.ts` 的任何修改。

## 方案设计

### 1. 剧本注册与信号匹配

- 在 `packages/settings/src/config/serve-inbox-agent-schema.ts` 的 `serve.inboxAgent` 策略 `allowedPlaybooks` 枚举中新增 `'diagnose_pr_readonly'`，并同步更新 `packages/vscode-ide-companion/schemas/settings.schema.json`。
- 在 `packages/serve/src/inbox/case-plan.ts`（`choice` schema 与 `supportsInboxPlaybook`）中接入 `diagnose_pr_readonly`，匹配 `role === 'create'` 的 `pr_attention` 四类可行动信号（`failingCi`、`conflict`、`changesRequested`、`unresolvedThreads`），并在 `case-execution.ts` 中允许其覆盖多信号 PR。
- 保持旧版手动规划器可用剧本集合不变：从手动 playbook 列表排除 `diagnose_pr_readonly`，同时共用 settings 词汇表定义。

### 2. 动作级与剧本级最小权限

- **`restricted-runtime.ts`**：
  - 新增 `canRunReadOnly(workspaceId, sessionId)`：仅当 `!sealed`、`!isClosing()`、`turns` 就绪、`sessionId` 位于 `restricted-runtime` 活跃表且属于该 `workspaceId`、`!handle.isClosed()`、`!handle.isBusy()`、`isEntryStillAuthorized(entry)`（工作区已授权、`mode !== 'off'`、`useWorktree === false`、`executionModelServiceId === undefined`、代际未关闭、模型指纹未漂移），且 `registry.resolveLiveSessionOwner(sessionId)` 命中 `{ kind: 'found', runtime: entry.runtime }` 时返回 `true`。
  - 新增 `lookupReadOnlyTurn(workspaceId, key)`：委派 `turns.completedTurn(workspaceId, key)`，并仅放行 `action === 'dispatch_playbook'`、`ceiling === 'read-only-workspace'`、`terminal === 'completed'`、非空 `turnId`、非空 `promptId` 且 `promptId !== turnId` 的记录。
  - 新增 `lookupReadOnlyFailure(workspaceId, key)`：委派 `turns.failedTurn(workspaceId, key)`，仅放行已核实的 `error`/`cancelled` 终态记录，且要求 `action === 'dispatch_playbook'`、`ceiling === 'read-only-workspace'`、非空 `promptId` 且 `promptId` 与 `turnId` 不冲突。
  - 加固 `runTurnWithCeiling`：在占位前与发 RPC 前的守卫内复核 `!sealed && !isClosing()`、`!entry.handle.isBusy()` 以及 live owner 归属。
- **`restricted-thread.ts`**：
  - 将重入互斥锁（`locked`）与对外暴露的忙碌态（`active`）分离：`locked` 在 `handle.run(...)` 入口立即阻止并发重入，`active` 仅在同步前置 `assertCurrent()` 校验通过、真正发出 `extMethod` RPC 时翻为 `true`。从而在不弱化 `pr-evidence` 快照签名校验和 `canRunReadOnly` 空闲校验的前提下，确保轮次执行全程准确上报忙碌态。
- **`restricted-admission.ts`**：
  - 扩展 `supports(workspaceId, action, sessionId?, playbookId?)`：
    - `create_session`：保留 V2-D 全部 8 项硬门禁不变。
    - `dispatch_playbook`：当且仅当 `playbookId === 'diagnose_pr_readonly'`、`sessionId` 非空、`dispatchReadOnly` 与 `supportsReadOnlyDispatch` 均已接线、`resolveLiveSessionOwner(sessionId)` 命中可信 runtime 且 `supportsReadOnlyDispatch(workspaceId, sessionId)` 返回 `true` 时返回 `true`；对其他全部剧本、普通开发者会话、冷盘/外部会话以及未接线或撤权状态恒返回 `false`。
    - `resume_session`：恒返回 `false`。
  - 扩展 `admit(op)`：对 `dispatch_playbook` 再次硬校验 `playbookId === 'diagnose_pr_readonly'`、非空 prompt、UUID 标识、可信 runtime、live owner 归属与 `supportsReadOnlyDispatch`，随后委派给 `dispatchReadOnly`（强制 `ceiling: 'read-only-workspace'`，走 V2-B `0600` 排他占位、原生 `turn_result` 与独立 prompt ledger）。若返回记录不是完整的 `read-only-workspace` 已完成轮次则直接抛错拒绝。RPC 返回后在签发回执前再次核对工作区/存储/owner、`supportsReadOnlyDispatch` 与代际守卫。
  - 扩展 `lookup(workspaceId, key)`：先查 `create_session` 回执（保留损坏文件 fail-closed 与 `in_flight -> undefined` 语义），未命中时再查 V2-B `restricted-turns`（优先 `lookupReadOnly`，否则回退只读 `createInboxRestrictedTurns`），仅对 `action === 'dispatch_playbook' && ceiling === 'read-only-workspace' && terminal === 'completed' && 非空 turnId && 非空 promptId && promptId !== turnId` 返回回执；对 `in_flight`、`error`、`cancelled` 及 `deny-all-tools` 一律返回 `undefined`。
  - 新增 `failure(workspaceId, key)`：经 `lookupReadOnlyFailure` 或只读 `createInboxRestrictedTurns` 回退返回已核实的 `error`/`cancelled` 终态失败证明（要求 `read-only-workspace`、workspace/key/action/prompt 一致），`lookup` 继续只返回 `completed` 回执。
- **`daemon-agent.ts`**：
  - 在默认生产接线中把 `supportsReadOnlyDispatch: restrictedRuntime.canRunReadOnly`、`dispatchReadOnly: restrictedRuntime.runReadOnlyTurn`、`lookupReadOnly: restrictedRuntime.lookupReadOnlyTurn`、`lookupReadOnlyFailure: restrictedRuntime.lookupReadOnlyFailure` 挂入 `createInboxRestrictedAdmission`（保留测试 `deps.adapters` 显式注入）。
  - 在 `daemon-agent.ts` 的对账门槛与对账后刷新守卫中，统一以 `!last.receipt && !last.failure` 识别未知结果，使已核实失败后到达的同一 PR 新事件能够重新进入规划，同时自动重试保持为零。
  - 在 `execute` 将 Case 推进至 `running` 后立即调用 `wake()`，并在未确认回执恢复至 `running` 时置 `dirty = true`，确保及时触发 PR 证据刷新与 `reconcile`，无需干等 5 秒定时器。

### 3. 诚实、不死循环的只读诊断验收

- **`case-store.ts`**：
  - 在持久化 `intents` 中新增可选 `playbookId` 与 `head`（`reserve` 自动写入，向后兼容旧版 `cases.json`）。
  - 在持久化 `entry` 与 `journal()` 中新增可选 `diagnosedHead`、`diagnosedSummary` 与 `diagnosedScope`（不污染 `case-store.ts` 中严格校验的公开 `InboxCase` 结构，向后兼容旧版 `cases.json`），并记录最近事件摘要 `eventSummary`。
  - 新增 `recordReadOnlyDiagnosis(caseId, expectedRevision, head, summary)`：要求 `state === 'verifying'`、非空 `head`、且最新 intent 为已获回执的 `diagnose_pr_readonly`（且若记录了 `intent.head` 则须一致）；将清洗后摘要与 `diagnosedHead`、以及来自已核对派发证据 `row.evidence.signals` 的 `diagnosedScope` 一起持久化（验收状态仍用最新信号判断），并用去控制/格式字符且 `<= 512` 码点截断的摘要更新 `case.summary`（保留 `title`）、清理计划、记录 `history(awaiting_user, 'readonly_diagnosis_ready', decisionId)` 并原子落盘。后续同一关联事件到达时，`case.summary` 保留上次诊断并标明其对应 head 与派发时信号检查范围；当 `analyze(caseId, expectedRevision, observedHead)` 观察到新 head 时，在同一次进入 `analyzing` 的转换/保存中清除已存诊断字段并恢复最近事件摘要，使调度器版本计算与守护进程 runner 保持一致。
  - 在 intent 增加独立于 `receipt` 的可选 `failure`（`{ id, sessionId, terminal: 'error' | 'cancelled' }`），并快照该次提案的 `signals`、`policyIds` 与 `title` 派发上下文。`recordFailure(caseId, key, value)` 记录已核实失败终态并将 `dispatching`/`awaiting_user` 转入 `awaiting_user`（`dispatch_failed`）；非取消、非人工且带有更新待复核事件（`review: true`）的失败则清空决策并转入 `pending`（`dispatch_failed`），持久化 `failureReviewHead` 标记可跨过中间的同提交 `evidence` / `review_required` 转换，待刷新证据确认不同且可处理后才重新规划，否则以 `awaiting_user / dispatch_failed` 挂起且不自动重试旧提交；当刷新无法取得证据时，守护进程核对案例版本后把该标记挂起为可重试的 `awaiting_user / dispatch_failed`；已确认的人工失败会清除失效决策，使 redirect 无法将其停在不前进的 pending 状态；该标记仅在规划消费、挂起处理或普通失败直接记录时清除，人工处理、已取消与未知回执保持原保护；调度、事件摄入追踪、对账、redirect、undo、retry 将 `receipt || failure` 视为已了结，二者皆无的 intent 继续按未知占位；`retry` 仍可供人工处理。Web Shell 的调度器与进度视图将 `dispatch_failed` 视为已了结的投递终态（而非未确认回执），从而启用 Retry，同时继续锁定真正未知的回执。人工状态只由内部 entry 标记与兼容的历史原因表达：公开 `InboxCase` 响应保持基线线形，不包含 `manual` 字段，SDK 校验器不变；Web Shell 从历史原因推导人工提示，即使存在合法提案也隐藏 Retry（包括归档复核的 `deferred`/`awaiting_user` 提案），同时保留提案操作；追踪中的人工事件记录其提示原因，非人工事件原因会重置推导；`hold(..., manual)` 与人工失败都会清理决策，使关闭、合并与人工失败状态隐藏 Retry。学习回填将当前上下文覆盖检查限定在反馈记录上；每条 `readonly_diagnosis_ready` 历史记录按自身决策 ID 及其已确认派发 intent 回执关联，从该历史决策首次出现位置到该诊断记录之间检查上下文覆盖，并使用 intent 自身的 `signals`、`policyIds` 与 `title` 快照。无快照的旧记录在诊断后上下文被覆盖或被更新决策取代时回退空数组与中性摘要，因此当前决策被清理或被更新决策取代后成功诊断仍可回填且不继承新决策的上下文。
  - 新增 `staleReadOnlyDiagnosis(caseId, expectedRevision, head)`：当运行/验收中的只读诊断被新 head 取代时，记录 `history(pending, 'readonly_diagnosis_stale', decisionId)`、清理计划、保留新事件摘要与 `review` 标记且不写 `diagnosedHead`，由新 head 重新规划。
  - 允许 `hold` 将 `running` 的 Case 转入 `awaiting_user`，使工作区 HEAD 核验失败时保留复核标记并明确给出原因（`workspace_head_mismatch` / `workspace_head_unavailable`）。
  - 在 `reconcile` 中，`archive=on_completion` 必须命中明确策略（`policyIds.length > 0`）且该策略允许 `archive_session`；无此授权时全绿案例直接 `completed`，不再落入无法推进的 `pending`/`archive_review`。存在明确归档授权时，已核实复核判定在保留 `journal.verified` 的前提下覆盖 `pending`/`analyzing` 以及决策动作为 `archive_session` 或 `complete_case` 的 `ready`/`dispatching`；`pr-evidence.ts`、`inspectCaseResult` 与 `planInboxCase` 仅在该已核实复核与命中策略同时成立时放行同一 PR 的 `pr_ready_to_merge` 事件，使规划（`analyze()` 进入 `analyzing` 后）与执行前刷新/执行检查均能正常推进已授权决定，同时普通派发仍要求可行动 `pr_attention`。当目标私有会话不满足归档条件（例如没有自身 PR 绑定）时，已验证且获授权的 `complete_case` 会重新核实同一已验证提交仍为全绿后直接完成。
- **`readonly-diagnosis.ts`**：
  - `sanitizeReadOnlyDiagnosisSummary(raw)` 去除 Unicode 控制与格式字符（`\p{Cc}` / `\p{Cf}`，含双向覆盖与零宽标记）、规整连续空白为单空格、`trim`、按 Unicode 码点安全截断至 `<= 512` 字符（超限时末尾补 `…`），为空时回退 `READONLY_DIAGNOSIS_FALLBACK_SUMMARY`。
  - `readVerifiedReadOnlyDiagnosisSummary(runtime, { sessionId, promptId, turnId })` 以 `O_NOFOLLOW` 打开原生 JSONL 转录，校验常规单链接文件且大小 `<= 4 MiB`，要求恰好命中 1 条 `system/turn_result`（`state === 'completed'`、`stopReason === 'end_turn'`、`promptId === turnId`、`systemPayload.promptId === promptId`），沿已核验 `parentUuid` 链追溯至 `assistant -> user(promptId === turnId)`（过滤 `thought` 分片；若无链接的助手记录则回退 `systemPayload.resultText`；任何失配、损坏或符号链接均 fail-safe 回退 `READONLY_DIAGNOSIS_FALLBACK_SUMMARY`）。报告文本严格作为不可信展示数据，绝不当作策略或命令执行。
- **`pr-evidence.ts` 与 `pr-evidence-runtime.ts`**：
  - `pr-evidence.ts` 的 `completedPrompt()` 在 `last.playbookId === 'diagnose_pr_readonly'` 时额外强制要求 `proof.ceiling === 'read-only-workspace'`。
  - `pr-evidence.ts` 的 `bindings()` 允许运行/验收中的 Case 用同一 PR 的 `pr_ready_to_merge` 事件（空信号）重新绑定，使回执写入后转绿的 PR 仍可核验远端状态与完成证明；pending/ready 派发阶段仍只接受可行动的 `pr_attention` 事件。`case-result.ts` 仅对 `running`/`verifying` Case 放行该就绪事件，保持派发条件不变。
  - `pr-evidence.ts` 还为运行/验收中的 Case 绑定 `pr_merged_cleanup`，核验已合并 PR 绑定与完成轮次证明，并在不读取 GitHub 的前提下构造携带 intent 线程目标的合成 pending 快照。`case-execution.ts` 核验持久证明与 PR 归属后以 `pr_merged_before_verification` 将其转入 `awaiting_user`，标记内部人工状态并清理过期决策，保留合并事件摘要且不写 `diagnosedHead`；这样释放调度名额而不把合并当作诊断成功。
  - 当运行/验收中的已完成诊断所有事件引用消失时，`pr-evidence.ts` 绝不凭事件消失推断关闭：解析关联身份后通过 `readInboxPullRequestState()`（`gh api graphql`）独立查询 PR 状态，仅接受 URL/编号匹配且 `state === 'CLOSED'` 的结果，按运行时实时/侧挂 PR 绑定解析唯一持有 PR 的开发会话（缺失或归属不明时 fail-closed），通过 `inspectPrSources(..., developer, bound)` 以案例绑定的诊断会话复核 prompt ledger 与完成轮次证明，并构造 `closed: true` 且 facts 为空的合成快照。`case-execution.ts` 校验持久只读证明、关联与最新 closed 快照后以 `pr_closed_before_verification` 转入 `awaiting_user`，标记内部人工状态并清理过期决策且不写 `diagnosedHead`；两类人工前置原因保留在 store 内部，Web Shell 通过兼容历史原因隐藏 Retry，服务端也拒绝 Retry（409，旧记录按原因兜底）；缺失、归属不明或仍为 `OPEN` 的远端确认保持未知保护。关闭确认读取若在等待期间失效或被中止，则丢弃待发布样本及其冷却；绑定的会话还须由本案例创建或为唯一开发者持有者。
  - 下次读取冷却键纳入当前 `eventRefs` 版本，使新的 PR 事件可立即刷新而不继承旧事件的五分钟冷却窗口。通过 `onDecision` 上报的显式 Case `retry` 会清理该关联的待生效读取冷却；`restricted-runtime.ts` 同时暴露 `retainLiveSession(sessionId)`，为已授权活跃私有 worker 追加有界空闲窗口 `min(2 * idleTimeoutMs, 10 分钟)`（下一轮开始时清除），使临近过期的重试仍能完成规划、准入并进入 worker 一次。
  - `pr-evidence-runtime.ts` 在核验已完成轮次（具备有效原生转录与独立 prompt ledger）时，允许绑定会话处于 `'idle'` 或 `'cold'`（支持崩溃重启后私有 worker 已退出时的冷盘验收收口）。
- **`case-execution.ts`**：
  - 为 `diagnose_pr_readonly` 提供明确只读提示词，包含已验证的提交 SHA 与当前活跃信号枚举，指示仅使用只读工具检查仓库代码、输出根因分析与最小修复建议，不修改文件、不宣称已改代码。
  - 在 `decide` 中，若 `journal.diagnosedHead === result.evidence.head` 则跳过 `diagnose_pr_readonly`（同一 commit 防重，PR 推送新 commit 更换 `head` 后允许再诊），并将 `playbookId` 传入 `restricted.supports(...)`。
  - 在 `execute` 锁内 `guard()` 中，传入 `playbookId` 复核 `restricted.supports(...)`，并复核 `journal.diagnosedHead !== result.evidence.head`。对 `complete_case` 要求全绿证据，并在存在 `journal.verified` 时要求证据 head 与已验证提交一致。
  - 在 `validateProof` 中，对 `diagnose_pr_readonly` 强制校验 `ceiling === 'read-only-workspace'`、`caseId`/`decisionId` 匹配及非空 `promptId !== turnId`；为已核实失败终态新增 `validateFailure`，同样绑定案例与决策标识。
  - 派发只读诊断前，以净化环境下的 `git rev-parse --verify HEAD`（`NO_EXEC_CONFIG`）核对实际工作区检出 HEAD 与 PR 证据 head 一致，并分别检查暂存区对 HEAD（`git diff --cached --quiet --no-ext-diff --no-textconv HEAD --`）与工作区对暂存区（`git diff --quiet --no-ext-diff --no-textconv --`），避免暂存/未暂存改动相互抵消（MM/AD）被漏判；不一致、有改动或无法读取时在 `reserve` 前分别以 `workspace_head_mismatch` / `workspace_head_unavailable` / `workspace_dirty` 挂起。记录结果前再次核对同一检出 HEAD 与工作区洁净度，且失败时不写 `diagnosedHead`。worker 的四个只读工具还会固定本轮提示词中已验证 Git 提交的快照并从中读取已跟踪 blob，因此回合中修改后还原或暂存改动不会以 PR SHA 进入摘要。
  - 在 `reconcile` 中，对已获回执的 `diagnose_pr_readonly` 先通过 `restricted.lookup(workspaceId, key)` 与 `validateProof` 复核持久证明再进入 `store.verify`。当 `result.current` 且 `result.evidence.signals` 仍包含明确可行动信号（`failingCi`、`conflict`、`changesRequested`、`unresolvedThreads`）时允许 `checks = 'pending'` 的证据收口（例如检查全绿但 `CHANGES_REQUESTED` + `BLOCKED` 仍解析为 pending）；`completed` 仍严格要求全绿的 `result.passed`。若验收 head 与派发 head 不同且 PR 未实际全绿：对就绪事件，在检查 pending 且无可行动信号时保持 `running` 可复核，等待后续全绿刷新/完成的就绪事件刷新结束，出现可行动信号或失败时显式挂起为 `awaiting_user / pr_ready_to_merge`；其余情况调用 `store.staleReadOnlyDiagnosis(...)`，不写入旧摘要与 `diagnosedHead`。若 `result.passed === true` 走正常完成逻辑；否则确认工作区 HEAD 未变化且已跟踪文件洁净后安全回读原生转录最终助手文本摘要并调用 `store.recordReadOnlyDiagnosis(...)` 转入 `awaiting_user`（`readonly_diagnosis_ready`）。`lookup` 未命中已完成回执时查询已核实失败终态并调用 `store.recordFailure(...)`，未知在途轮次仍保留 `uncertain`。

## 设计决策与理由

1. **`diagnosedHead` 放在内部 `Entry` 而非公开 `InboxCase`**：公开 case 载荷由 `case-store.ts` 的严格 `InboxCase` 结构校验，并通过既有 case 路由提供。将 `diagnosedHead` 存在 store 内部 `Entry` 中，可在不修改 `DaemonClient.ts` 的前提下保持公开 `InboxCase` 形状及既有 SDK 与 Web Shell 兼容。
2. **在 `pr-evidence.ts` 与 `case-execution.ts` 双层校验 `read-only-workspace` 上限**：防止任何错配适配器或 `deny-all-tools` 轮次被误认作只读工作区诊断。
3. **在 `restricted-thread.ts` 中分离重入锁 `locked` 与外显忙碌态 `active`**：既让同步前置 `assertCurrent()` 完整保留 `pr-evidence` 签名与 `canRunReadOnly` 空闲校验零弱化，又在真实 RPC 全程准确阻断并发并上报忙碌态。
4. **摘要回读 Fail-Safe 兜底**：转录损坏、符号链接或 `turn_result` 缺失/歧义时一律回退简洁保守文本，不抛错阻塞验收，且绝不把助手输出回喂给规划或执行器。
5. **已核实失败终态与未知回执分离**：落盘的 `terminal=error|cancelled` 是已证实的负面结果而非未知在途回执；在 intent 记录 `failure` 释放调度名额，`receipt_unknown` 继续占位，同时保留人工重试。
6. **派发前与落盘前双核对工作区 HEAD**：只有 worker 实际检出提交与 PR commit 一致、已跟踪文件洁净且工具读取该提交本轮固定快照时转录摘要才可信；以 `NO_EXEC_CONFIG` 执行 `git rev-parse --verify HEAD` 并核对已暂存/未暂存的已跟踪差异，同时以快照读取兜底，不匹配、有改动或回合中改动工作区都不写 `diagnosedHead`，验收前 head 前进则把旧结果标为过期而不冒名新 head。

## 约束与风险

- **文件体积棘轮**：五份既有超大文件零改动，`scripts/ts-file-size-ratchet.mjs` 对栈基线 `e6f91fa43286` 与主分支 merge base `9db55233479d` 均返回 exit `0`。
- **单 Case 尝试预算**：`store.ingest` 刻意不重置 `attempts`，因此 `create_session` + `diagnose_pr_readonly` 合计消耗 2 次尝试（与默认 `maxAttemptsPerCase: 2` 对齐）。若希望同一 Case 在后续新 commit 上再次自动诊断，需要配置 `maxAttemptsPerCase >= 3`。
- **工作区检出要求**：只读诊断要求工作区实际 `git rev-parse HEAD` 在派发时与落盘前均等于 PR head 且已跟踪文件无已暂存或未暂存差异，worker 工具还会从该已验证提交的本轮固定快照读取已跟踪 blob；不匹配、有改动或无法读取时以 `workspace_head_mismatch` / `workspace_dirty` / `workspace_head_unavailable` 挂起为 `awaiting_user`，且不写入去重标记。显式重试会清理该关联读取冷却并为已授权活跃私有会话保留有界窗口，确保空闲到期前仍可完成规划与准入。
- **已核实失败终态与未知在途轮次**：仅持久化 `terminal=error|cancelled` 记录会记为 `dispatch_failed` 并释放工作区任务名额；带更新非人工复核事件的失败进入 pending 复核，刷新证据确认不同可处理提交后才重新规划；`in_flight`/缺失回执轮次保持 `receipt_unknown`，在人工处理前继续占位。
- **就绪事件验收边界**：`pr_ready_to_merge` 在 Case 处于 `running`/`verifying`，或已核实复核具备 `journal.verified` 且策略明确匹配该就绪事件并能跨越 `pending`/`analyzing` 与 `archive_session` 或 `complete_case` 的 `ready`/`dispatching` 时允许重新绑定；新 head 的就绪事件在检查 pending 且无可行动信号时保持 `running` 可复核，否则显式挂起为 `awaiting_user / pr_ready_to_merge`；普通 pending/ready 规划仍要求可行动的 `pr_attention` 证据，`completed` 仍要求全绿 `result.passed`。
- **验收前关闭处理**：仅凭事件消失保持未知保护；只有独立远端确认为 `state === 'CLOSED'` 且 URL/编号/仓库匹配、针对绑定诊断会话的轮次证明与唯一 PR 归属开发会话均已核实时，才以 `pr_closed_before_verification` 转入 `awaiting_user`，标记内部人工状态并清理决策、隐藏且服务端拒绝 Retry，释放调度名额且不写 `diagnosedHead`。
- **验收前合并处理**：`running`/`verifying` 期间出现 `pr_merged_cleanup` 时，先核验完成轮次证明与 PR 归属，再转入 `awaiting_user`（`pr_merged_before_verification`），标记内部人工状态并清理决策、隐藏且服务端拒绝 Retry，保留合并摘要并释放调度名额，不记录诊断成功；旧派发随后失败时保留落盘内部人工标记并清理失效决策，Web Shell 通过历史原因隐藏 Retry，不暴露 `manual` 字段。
- **失败后新事件流程**：已核实失败落盘 `failure` 后，守护进程只把同时缺少 `receipt` 与 `failure` 的 intent 视为未知；同一 PR 新事件可重新进入规划，且自动重试仍为零。
- **归档授权**：`archive=on_completion` 仅在命中策略明确允许 `archive_session` 时进入归档复核，否则全绿案例直接完成。若目标私有会话不满足归档条件（例如没有自身 PR 绑定），已验证且获授权的 `complete_case` 会重新核实同一全绿提交后直接完成。
- **新 commit 到来时的冷盘受限线程**：若私有 worker 在新 commit 到来前因空闲超时退出或 Daemon 重启，由于 V2-F 刻意保持 `resume_session` 关闭（恒 `false`），`supports(..., 'dispatch_playbook', ...)` 将保守返回 `false`。

## 验证计划与验收标准

- **Settings Schema**：接受 `diagnose_pr_readonly` 并拒绝未知剧本；`settings.schema.json` 同步一致。
- **`supports` 权限矩阵**：`diagnose_pr_readonly` 仅在活跃空闲已授权受限线程上返回 `true`；其余 7 个剧本、普通开发者会话、冷盘/已关闭会话、忙碌线程、撤权配置、模型指纹漂移、关闭态以及 `resume_session` 全部返回 `false`。
- **验收与防重闭环**：`running -> verifying -> awaiting_user (readonly_diagnosis_ready)` 并落盘清洗摘要；同一 `head` 不再提供 `diagnose_pr_readonly`；新 `head` 允许再诊；PR 巧合全绿走 `completed`；待定检查但存在当前可行动评审信号时也能收口，但 `completed` 仍要求全绿。
- **Head 推进与就绪事件**：`running`/`verifying` 阶段被 `pr_ready_to_merge` 事件替换引用仍能刷新并完成；新 head 下检查 pending 且无可行动信号时保持 `running` 可复核，直到后续全绿刷新或完成的就绪事件刷新结束，可行动/失败的 ready head 显式收口为 `awaiting_user / pr_ready_to_merge`；验收前可行动的非就绪 head 变更记录 `readonly_diagnosis_stale`，保留新事件摘要与 `review` 标记并重新规划新 head；工作区检出与 PR head 不一致、脏或无法读取时挂起且不写 `diagnosedHead`；回合中修改并还原已跟踪文件后工具仍读取固定提交快照；临近默认空闲截止的显式重试会清理读取冷却并实际进入活跃 worker 一次。
- **崩溃与故障对账**：崩溃前落盘的 `completed` 回执重启后自动恢复零重发；已核实 `error`/`cancelled` 终态记录 `failure` + `dispatch_failed` 并释放调度名额，同时保留人工重试；更新非人工事件后的旧派发失败进入 pending 复核，仅在刷新证据确认不同可处理提交后重规划，同提交/无证据在刷新失败时也转可重试的 `awaiting_user / dispatch_failed`；人工失败清理失效决策并拒绝 redirect；`in_flight`/未知轮次保持 `receipt_unknown` 并继续占位；`deny-all-tools` 证明仍被拒绝；公开 case 响应保持基线形状且不含 `manual`。
- **合并与归档边界**：验收前合并经证明/归属核验后转入 `awaiting_user`（`pr_merged_before_verification`），不写 `diagnosedHead`，按人工处理并隐藏/拒绝 Retry；验收前关闭仅在独立关闭确认后转入 `awaiting_user`（`pr_closed_before_verification`），按人工处理并隐藏/拒绝 Retry，同时按唯一开发会话 PR 归属校验绑定诊断会话、归属不明时 fail-closed；已取消、人工事件与未知回执保持原有保护；未命中明确归档策略时直接完成，已授权的归档复核在 `pending → analyzing → ready` 全链路都能正常刷新规划，并在归档会话满足条件时执行 `archive_session`，否则通过已验证同提交的 `complete_case` 完成。
- **真实隔离打包 Daemon HTTP E2E**：基于最新 `dist/cli.js serve`、空白临时 `HOME`、诱饵 SessionStart Hook/MCP/`.env`/`QWEN.md`、受控回环 OpenAI 服务与假 `gh`，跑通完整自主闭环、提示词含 SHA/信号、同端口重启零重复派发、诱饵与 `/props` 零触发，以及违规请求 `run_shell_command` 立即 fail-closed 分支。
