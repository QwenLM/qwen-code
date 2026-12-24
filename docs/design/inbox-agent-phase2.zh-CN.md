# Inbox Agent 第二阶段：行为学习与策略建议（S8–S12 共享契约）

[English](inbox-agent-phase2.md) | [简体中文](inbox-agent-phase2.zh-CN.md)

2026-12-22 · 设计基线 `23f7938cbd61`（已适配 `origin/main` `f870a356ad24` 的 `packages/serve/src/` 目录布局）。本契约规定第二阶段 S8–S12 切片与第二阶段联合验收（V2-P2）的共享协议，不启用学习服务、不新增 SDK 导出、不修改默认设置。

## 问题与范围

[第一阶段](inbox-agent-phase1.zh-CN.md) 已落地守护进程级 Inbox Agent 调度器、案例持久化、PR 证据刷新门禁、隔离受限原生线程以及只读诊断剧本 `diagnose_pr_readonly`。操作者已经可以手工配置策略并逐条纠正决策，案例存储也已落盘轻量反馈记录（`{caseId, decisionId, feedback, outcome, at}`）。但当前 Agent 还无法从重复的人工处理或纠正中归纳习惯、按项目检索历史经验、基于冻结的历史样本评估策略草案，或接受自然语言策略管理。

第二阶段将已记录的人工决策与结果转化为可审计、可回滚的策略与经验建议闭环：**行为记录 -> 经验检索 -> 模式归纳 -> 冻结样本回放 -> 人工 CAS 确认 -> 异常一键回滚**。

### 非目标与硬边界

- 不做模型微调，不引入向量数据库，不引入外部 Embedding 服务。
- 不在未经确认的前提下静默或自动修改 `serve.inboxAgent` 配置与策略；所有变更都必须经操作者携带配置修订号（`settingsRevision`）显式 CAS 确认。授权范围内的低风险自动演进留给第三阶段（S16）。
- **学习永不扩权。** 自动生成的提案不得新增未授权工作区、不得将 `mode` 提升至全局上限之上、不得自动开启 `allowCreate`、不得调高速率限额、不得自动批准权限、合并 PR、删除 worktree/会话，也不得解锁生产仍禁用的动作与剧本（`resume_session`、`maintain_pr`、`investigate_pr_ci`、`address_pr_review`、`resolve_pr_conflict`、`post_merge_worktree_cleanup`）。
- 不默认后台扫描全盘历史聊天转录；历史回溯必须由操作者显式触发并限定范围与数量上限。
- 保持旧版手动 [Copilot](inbox-agent-copilot-integration.zh-CN.md)、仅归档 [Autopilot](inbox-agent-copilot-autopilot.zh-CN.md) 以及全部第一阶段接口完全独立兼容。

## 学习配置扩展（S8–S12）

协议记法沿用 [第一阶段](inbox-agent-phase1.zh-CN.md)：`?` 表示可选，`[]` 表示数组，`id` 为非空且不含控制字符的不透明字符串，时间戳为 Unix 毫秒，修订号为非负整数。拒绝未知字段与非法值。

在 `serve.inboxAgent`（仅操作者可写，忽略仓库级覆盖）下新增可选 `learning` 配置块。省略 `learning` 合法且等价于以下默认值，确保第一阶段既有配置 100% 兼容：

```json
{
  "learning": {
    "enabled": false,
    "maxEpisodes": 2000,
    "retentionDays": 90,
    "minPatternSupport": 5,
    "minAgreementRate": 0.8
  }
}
```

- `enabled`：默认为 `false`。升级绝不自动开启行为采集、模式挖掘或经验注入。
- `maxEpisodes`：正整数，上限 `10000`（每守护进程按 FIFO 有界淘汰）。
- `retentionDays`：正整数，上限 `365`。
- `minPatternSupport`：`>= 3` 的整数（生成正向策略建议所需的最小一致样本数；同一错误的负向纠正模式可在 `>= 2` 次重复纠正时触发）。
- `minAgreementRate`：`[0.5, 1.0]` 内的有限小数，正向策略提案需满足的一致率下限。

## S8：历史行为账本与显式回溯

第一阶段 `case-store.ts` 的反馈数组只记录 `{caseId, decisionId, feedback, outcome, at}`，缺少决策发生时的完整结构化上下文。S8 在守护进程私有收件箱存储目录（项目目录外、`0600` 权限）新增单写者原子存储，持久化结构化行为案例 `InboxEpisode`：

`InboxEpisode` = `{id, source: 'live' | 'backfill', workspaceId, correlationKey, eventKind, prSignals[], sessionOwnership: 'developer' | 'agent_private' | 'none' | 'ambiguous', hadActiveWatch, proposedAction?, proposedPlaybook?, proposedMode?, policyIds[], humanAction: 'accept' | 'reject' | 'redirect' | 'defer' | 'cancel' | 'undo' | 'manual_archive' | 'none', selectedTargetKind?: 'existing_developer' | 'agent_private' | 'new_session' | 'other', outcome: 'completed' | 'readonly_diagnosis_ready' | 'reverted' | 'escalated' | 'cancelled' | 'expired', caseId?, decisionId?, summary, recordedAt}`。

- **数据最小化**：`summary` 经净化（去除控制字符、规整单行、截断至 `<= 256` 个 Unicode 码点）。绝不保存 API Key、环境变量、原始 PR 评论正文、项目文件内容或完整对话转录。
- **实时采集**：在 `learning.enabled === true` 且目标 `workspaceId` 当前已授权时，挂接 `case-store` 人工决策、`executor` 撤销确认与 `case-execution` 验收结果事件。行为账本写入失败绝不阻断或破坏核心任务执行。
- **显式历史回溯**：仅响应操作者显式请求，须指定已授权的 `workspaceIds`、`sinceDays`（`1..90`）与 `maxSessions`（`1..200`）。仅在可信运行时只读扫描既有 PR 旁路元数据（`.pr.json`）、收件箱审计日志与案例日志，绝不扫描任意聊天消息或项目 `.env` 文件；按确定性 `(source, workspaceId, correlationKey, recordedAt)` 去重键保证幂等。
- **留存、撤权与删除**：自动淘汰超过 `retentionDays` 或超出 `maxEpisodes` 上限的旧记录。工作区撤销信任或移除时立即对读取不可见，并支持按工作区或全局一键清空样本。

## S9：结构化知识库与经验检索

在 `packages/serve/src/inbox/knowledge.ts` 上增量扩展，不引入向量数据库或 Embedding 服务，将知识明确划分为四层：

| 层级          | 来源                                        | 作用域                   | 信任与权限边界                                |
| ------------- | ------------------------------------------- | ------------------------ | --------------------------------------------- |
| `global`      | 操作者全局 `instructions` / 偏好说明        | 守护进程级               | 仅表达偏好，不得绕过硬限制                    |
| `project`     | 第一阶段既有 `knowledge[]`（`path`/`text`） | 单个可信 `workspaceId`   | 不可信证据，`O_NOFOLLOW` + 规范路径有界读取   |
| `operational` | 已注册且允许的 playbook/skill 元数据        | 已注册目录               | 描述能力边界，不授予新动作权限                |
| `experience`  | 沉淀的 `InboxExperienceEntry` 条目          | 单个已授权 `workspaceId` | 不可信证据，必须可追溯到 `evidenceEpisodeIds` |

`InboxExperienceEntry` = `{id, workspaceId, eventKinds[], prSignals?[], title, guidance, evidenceEpisodeIds[], status: 'active' | 'stale' | 'disabled', createdAt, updatedAt}`。

- **确定性分层检索**：严格过滤 `entry.workspaceId === case.workspaceId`、`entry.status === 'active'`、`eventKind` 命中，以及声明了 `prSignals` 时的非空信号交集；按 `(signalOverlapCount desc, evidenceEpisodeIds.length desc, updatedAt desc)` 确定性排序。
- **共享注入预算**：`project` 摘录与检索到的 `experience` 条目共享第一阶段单项目预算（总计最多 8 条、每条 `<= 4096` UTF-8 字节；其中 `experience` 最多占 4 个槽位，防止挤占静态项目规范文档）。严禁跨工作区泄漏任何知识。
- **生命周期管理**：操作者可新建、编辑、标记过期（`stale`）、禁用（`disabled`）或删除经验条目，并查看其来源 `evidenceEpisodeIds`。标记为 `stale` 或 `disabled` 后立即退出规划检索。

## S10：模式归纳与策略提案生命周期

S10 先以确定性聚合从累积的 `InboxEpisode` 中挖掘高频一致模式与重复纠正模式，再可选调用无工具模型润色人类可读的说明文案，产出 `InboxPolicyProposal`：

`InboxPolicyProposal` = `{id, kind: 'create_policy' | 'tighten_policy' | 'update_policy' | 'experience_candidate', workspaceId, status: 'pending' | 'accepted' | 'dismissed' | 'snoozed' | 'superseded' | 'rolled_back', targetPolicyId?, draftPolicy?, draftExperience?, rationale, evidenceEpisodeIds[], supportCount, agreementRate, contradictionCount, replaySummary, settingsRevision, snoozeUntil?, previousPolicy?, createdAt, updatedAt}`。

- **正向模式挖掘**：按 `(workspaceId, eventKind, sorted prSignals, sessionOwnership)` 对已授权样本分组。仅当 `supportCount >= learning.minPatternSupport` 且 `agreementRate >= learning.minAgreementRate`，且当前无等价启用策略覆盖该模式时产出候选提案。
- **纠正驱动优先**：当同一分组中出现 `>= 2` 次针对某条现有启用策略的 `reject`、`redirect` 或 `undo` 时，优先生成 `tighten_policy` 收紧提案（降低 `mode`、移除误触发动作/剧本、收窄 `prSignals`）或 `experience_candidate` 经验条目。
- **不扩权不变量（持久化前与采纳前双重代码强制校验）**：
  1. `draftPolicy` 必须通过 `inboxAgentSettingsSchema` 策略校验，且 `workspaceIds` 严格等于 `[proposal.workspaceId]` 并属于当前全局已授权 `settings.workspaceIds`。
  2. `draftPolicy.mode` 不得高于当前全局 `settings.mode`。除非同一工作区已有启用策略对全部提议动作/剧本明确授过 `automatic`，否则 `draftPolicy.mode` 最高只能提议到 `'assist'`。`tighten_policy` 提案绝不允许提高 `mode` 或扩大 `allowedActions`/`allowedPlaybooks`。
  3. `allowedActions` 与 `allowedPlaybooks` 必须与生产受限运行时当前真实支持的能力集合求交（`defer`、`escalate_human`、`dismiss_event`、`archive_session`；仅在全局 `allowCreate` 已为 `true` 且 `useWorktree` 为 `false` 时允许 `create_session`；`dispatch_playbook` 仅允许 `diagnose_pr_readonly`）。修改型剧本与 `resume_session` 一律拒绝。
- **原子 CAS 采纳与一键回滚**：采纳提案必须携带调用方当前的 `settingsRevision`（允许附带操作者编辑后的草案，重跑全套不变量校验），经既有 `InboxAgentSettingsService.update(...)` 原子落盘（修订号冲突返回 `409`），在私有提案历史中保留 `previousPolicy`（新建策略记 `null`），并提供一键回滚接口通过 CAS 恢复旧策略而不覆盖期间其他无关配置修改。全局范围变更或工作区撤权时自动将待审提案置为 `superseded`。

## S11：冻结样本回放与影子评估

所有 S10 策略提案与 S12 策略变更在提交操作者确认前都必须经过 S11 评估。S11 基于冻结的本地已授权样本集合执行确定性、零副作用回放：

`InboxReplayReport` = `{id, corpusDigest, workspaceIds[], sampleCount, matchedCount, eligibleCount, agreementRate, exactActionMatchCount, falsePositiveCount, conflictCount, estimatedHumanDelta, estimatedCallsSaved, modeShiftCounts: {toObserve, toAssist, toAutomatic, unchanged}, samples[], computedAt}`。

`samples[]` 每项明细（最多返回 50 条）= `{episodeId, eventKind, prSignals[], baselineMode, candidateMode, baselineAllowed, candidateAllowed, humanAction, verdict: 'agree' | 'disagree' | 'false_positive' | 'conflict' | 'unmatched'}`。

- **冻结输入可复现**：所选样本按 `(recordedAt asc, id asc)` 确定性排序，序列化规范投影后计算 SHA-256 `corpusDigest`。对比基线配置与候选策略始终作用于同一份冻结字节序列，确保新到达事件不会造成评估漂移。
- **零副作用硬保证**：回放完全在内存中执行 `matchInboxPolicies` 与确定性资格判定，默认零模型调用、零 GitHub 请求、零案例写入、零会话变动，且绝不消耗实时运行器的每小时模型预算。
- **误触发护栏**：凡是历史上被人类 `reject`、`cancel`、`undo` 或 `none` 处置的样本，若在候选策略下变为命中且允许执行动作，均计入 `falsePositiveCount` 并标记 `verdict = 'false_positive'`。`falsePositiveCount > 0` 的提案必须在确认视图中显式警示。

## S12：自然语言策略与学习管理

S12 支持操作者通过自然语言管理策略、经验与解释运行决策，且绝不破坏既有只读分诊对话契约（`POST /daemon/inbox/agent`）。

新增专用的两阶段管理通道：

1. **解析与提案**（`POST /daemon/inbox/agent/manage`）：接收 `{message, conversationId?, workspaceId?}`。使用无工具模型基于脱敏后的当前设置元数据、近期案例历史摘要、行为统计与经验标题（均按授权工作区过滤）生成严格校验的结构化 JSON：
   - `kind: 'answer'`（只读解释答复，必须附带可核验的 `caseIds[]` / `episodeIds[]` / `policyIds[]` 引用，严禁编造无证据的因果）；或
   - `kind: 'proposal'`，携带经服务端校验的 `InboxManagementProposal`（`{id, settingsRevision, operation, summary, diffPreview, replayReport?, expiresAt}`），`operation` 严格限定为 `patch_mode`、`upsert_policy`、`disable_policy`、`rollback_policy`、`update_experience`、`apply_proposal` 或 `dismiss_proposal`。
2. **确认与应用**（`POST /daemon/inbox/agent/manage/apply`）：接收 `{proposalId, settingsRevision}`。校验有效期（`<= 15m`）、一次性消费、实时工作区授权、不扩权不变量以及 `settingsRevision` CAS（冲突返回 `409`）后再原子提交。

- **防提示词注入与防扩权**：事件摘要、PR 标题与经验文本均视为不可信数据；仅已鉴权的操作者管理消息可触发提案生成，模型绝不可绕过硬限额、引入未注册的工作区/模型/剧本，或在未经独立 `/manage/apply` 确认前修改配置。

## HTTP 与 TypeScript SDK 契约

所有第二阶段路由挂载在 `/daemon/inbox/agent/learning` 与 `/daemon/inbox/agent/manage` 下的独立聚焦路由模块中（保证 `packages/serve/src/routes/inbox-agent.ts` 与 `packages/serve/src/server.ts` 满足文件行数门禁）。每个接口均须启用 `strictGate`、主守护进程凭证与 `Cache-Control: no-store`。控制面属于进程全局，每次读写都实时复核工作区可见性与信任状态。

新增 TypeScript SDK 辅助逻辑放在独立同级模块（`packages/sdk-typescript/src/daemon/inbox-learning.ts` 与 `inbox-learning-requests.ts`），确保 `DaemonClient.ts` 保持在净增行数门禁以内。每个 SDK 方法均严格校验响应并在末尾接受可选 `AbortSignal`。

| HTTP 路由                               | SDK 方法                                                                          | 请求 / 响应契约                                                               |
| --------------------------------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `GET /learning/episodes`                | `listInboxEpisodes({workspaceId?, eventKind?, cursor?, limit?})`                  | `{items: InboxEpisode[], nextCursor?}`；不透明游标，默认 25，最大 100         |
| `POST /learning/backfill`               | `backfillInboxEpisodes({workspaceIds, sinceDays, maxSessions})`                   | `{scannedSessions, addedEpisodes, skippedDuplicates}`                         |
| `DELETE /learning/episodes`             | `clearInboxEpisodes({workspaceId?})`                                              | `{deletedCount}`                                                              |
| `GET /learning/experience`              | `listInboxExperience({workspaceId?, status?})`                                    | `{items: InboxExperienceEntry[]}`                                             |
| `POST /learning/experience`             | `upsertInboxExperience(entry)`                                                    | `InboxExperienceEntry`（新建或更新；校验已授权 `workspaceId`）                |
| `DELETE /learning/experience/:id`       | `deleteInboxExperience(id)`                                                       | `{deleted: true}`                                                             |
| `GET /learning/proposals`               | `listInboxProposals({workspaceId?, status?})`                                     | `{items: InboxPolicyProposal[]}`                                              |
| `POST /learning/proposals/mine`         | `mineInboxProposals({workspaceIds?})`                                             | `{created: InboxPolicyProposal[], skippedExisting}`                           |
| `POST /learning/proposals/:id/decide`   | `decideInboxProposal(id, {settingsRevision, choice, editedPolicy?, snoozeDays?})` | `choice` 取 `accept` / `dismiss` / `snooze`；返回 `{proposal, settingsView?}` |
| `POST /learning/proposals/:id/rollback` | `rollbackInboxProposal(id, {settingsRevision})`                                   | 经 CAS 恢复 `previousPolicy`；返回 `{proposal, settingsView}`                 |
| `POST /learning/replay`                 | `replayInboxPolicy({settings, workspaceIds?, sinceDays?})`                        | `InboxReplayReport`（零副作用，确定性冻结样本）                               |
| `POST /manage`                          | `askInboxAgentManager({message, conversationId?, workspaceId?})`                  | `{kind: 'answer', answer, citations}` 或 `{kind: 'proposal', proposal}`       |
| `POST /manage/apply`                    | `applyInboxAgentProposal({proposalId, settingsRevision})`                         | `{applied: true, settingsView?, proposal?}`                                   |

错误语义沿用第一阶段：`400` 非法输入或未知字段、`403` 越权工作区或违反不扩权约束、`404` 未知或不可见记录、`409` 过期 `settingsRevision` 或已消费提案、`503` 模型或存储依赖不可用。

### Web Shell 工作台扩展

在 `InboxScheduler.tsx` / `InboxSchedulerSettings.tsx` 原位扩展（不新增一级导航入口）：

- 在 Inbox Agent 内新增紧凑的 `Learning` 标签页，展示待处理策略提案（含支持数、一致率、`falsePositiveCount` 警示徽章、证据案例、回放差异及 `Accept` / `Edit & accept` / `Dismiss` / `Snooze` / `Rollback`），以及 `Experience` 经验列表（`Active` / `Stale` / `Disable` / `Delete`）和显式限定项目/天数的 `Backfill history` 入口。
- 调度模式启用时，底部自然语言输入框接入 `/manage`，分别呈现带引用出处的只读答复或内嵌 S11 回放影响的两步确认卡片，经操作者点击确认后再调用 `/manage/apply`。
- 桌面端（`1360x900`）与移动端（`390x844`）均须保持零横向溢出，并在连接第一阶段守护进程返回 `404` 时优雅隐藏学习标签页。

## 切片计划与验收标准（V2-P2）

本 S0 契约落地后，按无重叠文件写边界并行推进 S8–S12，并在 V2-P2 联合验收：

```text
Phase 2 S0（本契约）
  ├── S8：行为账本、实时采集与显式回溯（settings + serve/inbox）
  ├── S9：结构化知识与经验检索（serve/inbox）
  ├── S11：冻结样本确定性回放引擎（serve/inbox）
  │     └── S10：模式归纳、提案生命周期与 CAS 回滚（依赖 S8 + S11）
  ├── S12：自然语言管理与两阶段确认应用（依赖 S8 + S9 + S10 + S11）
  └── S12-UI / SDK：TypeScript SDK 辅助 + Web Shell 学习与管理界面（S0 后可并行）
          └── V2-P2：守护进程接线、隔离真实守护进程与 Chromium 端到端验收
```

### V2-P2 验收清单

1. **默认关闭与隐私红线**：`learning.enabled === false` 时零行为记录、零回溯；`learning.enabled === true` 时核实持久化 `episodes.json` 为 `0600` 权限，且不含任何凭据、原始 PR 评论正文或完整转录。
2. **跨工作区严格隔离**：使用两个具有相同 PR 编号的可信项目加一个不可信项目，验证行为记录、经验检索、模式挖掘、回放报告与管理提问绝不跨项目泄漏，且撤销信任后立即不可见。
3. **纠正学习与不扩权验证**：回放重复的 `reject`/`redirect`/`undo` 事件验证能产出 `tighten_policy` 建议；验证任何试图引入未授权项目、开启 `allowCreate`、将 `mode` 提升超全局上限或解锁 `maintain_pr`/`resume_session` 的提案均返回 `403`。
4. **冻结回放确定性与误触发告警**：验证同一语料重复回放产生完全一致的 `corpusDigest` 与各项指标，且零模型调用、零状态写入；验证会误触发历史拒绝样本的候选策略准确报告 `falsePositiveCount > 0`。
5. **两阶段对话应用、冲突 CAS 与回滚**：经 `/manage` 发起自然语言策略变更，确认在显式调用携带匹配 `settingsRevision` 的 `/manage/apply` 前配置不变；验证过期修订返回 `409` 不生效、一键回滚精准恢复旧策略，并确认桌面与移动 Web Shell 零横向溢出及面对第一阶段守护进程 `404` 优雅降级。

本 S0 设计文档不声称已验证运行时行为。
