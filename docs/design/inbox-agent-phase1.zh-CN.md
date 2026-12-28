# Inbox Agent 第一阶段：共享契约（S0）

[English](inbox-agent-phase1.md) | [简体中文](inbox-agent-phase1.zh-CN.md)

2026-12-21 · 设计基线 `fa66aba33b17`。S0 规定 S1–S7 和 V1 的契约，不启用服务、不新增 SDK 导出、不修改设置。

## 问题与范围

[Copilot](inbox-agent-copilot-integration.zh-CN.md) 按需规划动作，[Autopilot](inbox-agent-copilot-autopilot.zh-CN.md) 不调用模型即可归档符合条件的会话。两者都不负责从首次信号跟踪 PR 到验证问题已解决。第一阶段增加一个 daemon 调度器，不为每条事件创建开发会话。首个端到端场景为 PR 维护。手动分析、执行、撤销和 `serve.inboxAutopilot` 保持独立：升级或单独启用归档绝不授权调用模型或派发任务。

事件是证据，Case 是工作，会话负责执行。记录纠正和结果；不训练模型、不自动改策略、不摄入全部聊天、不增加向量库、不假设有新的 Issue 事件源。不自动回答权限请求、发布、合并、删除 worktree 或会话。

## 配置与策略（S1、S5）

协议记法：`?` 表示可选，`[]` 表示数组，`id` 是不透明字符串，时间戳为 Unix 毫秒，修订号为非负整数。拒绝未知字段和非法值。`serve.inboxAgent` 仅由操作者配置，忽略仓库覆盖。以下为 `InboxAgentSettings` 默认值：

```json
{
  "mode": "off",
  "workspaceIds": [],
  "instructions": "",
  "session": {
    "strategy": "prefer_existing",
    "allowCreate": false,
    "useWorktree": true,
    "archive": "never",
    "archiveDelayMinutes": 30
  },
  "limits": {
    "maxConcurrentTasks": 3,
    "maxTasksPerWorkspace": 2,
    "maxConcurrentDecisions": 2,
    "maxModelCallsPerHour": 60,
    "maxNewSessionsPerDay": 10,
    "maxAttemptsPerCase": 2
  },
  "knowledge": [],
  "policies": []
}
```

- `mode`：`off` / `observe` / `assist` / `automatic`。依次表示停止新任务、仅模拟、需要确认、在明确授权内执行。`workspaceIds` 为空则不授权任何项目。启用须指定已注册的 `modelServiceId`（id）；`executionModelServiceId?`（id）仅覆盖新会话的继承模型。模型不可用时阻止操作并提示，不静默切换服务商。
- `strategy`：`prefer_existing` / `existing_only` / `new_per_case`。新建还必须满足 `allowCreate`。`archive`：`never` / `on_completion`；只归档由 Agent 创建、已验收、空闲且冷却结束的会话，并遵守撤销抑制。限额为正整数；按滚动小时和天跨重启统计调用与新建次数。预算耗尽时排队。
- `knowledge[]`：`{workspaceId, text}` 或 `{workspaceId, path}`，文件路径相对项目。只在匹配的可信运行时读取有界摘录，拒绝包括符号链接在内的越界路径。文件、评论和事件文本是证据，不能授予权限。
- `policies[]` 中的 `InboxAgentPolicy`：`{id, name, enabled, workspaceIds, eventKinds, prSignals?, instructions, mode, allowedActions, allowedPlaybooks}`。id 唯一；项目和类型列表非空，分别按成员关系匹配。可选信号根据 `failingCi` 等真实证据进一步约束 `pr_attention`，不虚构事件类型。省略信号则不附加过滤。作用域必须是全局授权的子集。复用现有流程 id，`maintain_pr` 注册后才可用。
- 全局和命中的启用策略取授权交集、最低自动化程度。无匹配时最高为 `assist`，没有自动授权。指令冲突交人判断。自然语言和人工确认均不得绕过硬限制。观察模式也不能外发未授权项目数据。

## 事件与任务归属（S2、S3）

扩展 `packages/serve/src/inbox/collector.ts`，变化时通知运行器。按关联键合并 5 秒内的变化；`events.ts` 快照用于重启对账，不当作持久队列。无变化的扫描不调用模型。首次启用只建立已有事件基线，不自动派发，积压事件可预览。确认接收前持久化已接纳的版本。报告覆盖缺口，淘汰不代表成功。

`InboxCase` = `{id, correlationKey, workspaceId, eventRefs, sessionId?, policyIds, state, title, summary, revision, attempts, createdAt, updatedAt, decision?}`。`eventRefs` 是非空、去重的 `{id, version}` 字符串对数组。`policyIds` 为 id 数组。每个工作区、规范化仓库身份与 PR 编号组合只允许一个未结束任务；新提交使证据失效，不改变归属。非 PR 工作按会话与轮次身份关联。归属冲突或仅涉及 daemon 的问题交人判断，不能猜测项目。执行中到达的新证据标记为需要复核，不并发重复发送。

`pending → analyzing → ready → dispatching → running → verifying → completed`。分析也可转为 `awaiting_user` 或 `deferred`；确认经校验后回到 `ready`，证据变化或显式重试回到 `pending`。验收可以延后或升级。`cancelled` 停止调度，不终止用户会话。每次变更递增修订号。终态版本不重放；新的可处理版本可以开启新任务。

## 决策、执行与证据（S4–S6）

`InboxDecision` = `{id, caseRevision, settingsRevision, action, reason, expectedOutcome, playbookId?, targetSessionId?}`。决策绑定到提出方案时的任务修订号。批准时原子核对当前任务和设置修订号及决策 id，一次性消费提案，在新的 `ready` 修订号下登记获批 id。接纳时校验该修订号与 id，不沿用提案修订号。证据变化使批准失效。服务端提供 id、修订号及校验过的目标；`plan.ts` 的无工具模型只能选择给定选项。非法输出转 `awaiting_user`。模型不能输出任意提示词、Shell 命令或工作区。

- `defer`、`escalate_human`、`dismiss_event`、`complete_case` 仅改变调度状态。忽略限于通知，完成必须有当前证据。提问和权限请求始终交给人。
- `dispatch_playbook` 需要已注册且允许的模板和唯一合格会话。`resume_session` 和 `archive_session` 需要明确目标。`create_session` 无目标；先登记新绑定，再独立决策是否派发。优先原 PR 开发者会话，而非评审或验证会话。忙碌或已被看守时等待；看守状态未知时阻止操作。不回退主工作区。
- 扩展 `runtime-adapter.ts` 和 `executor.ts`，不削弱手动确认。持有目标锁时复核全部事件版本、PR 最新提交、设置、信任、会话归属、空闲状态、看守或自动修复归属和预算。目标无法落实授权范围时禁止自动派发。暂停取消待接纳操作，不中断已接纳的轮次。
- 产生副作用前以私有权限原子持久化意图。对同一任务、决策与动作的重试复用幂等键。恢复时核对创建绑定或接纳回执；投递结果不确定则交人核对，不盲目重发。写入失败时禁止执行。与归档 Autopilot 共用锁和撤销抑制。
- 回执只代表开始跟踪，不代表完成。将 Agent 产生的轮次关联到原任务。对全部相关信号核验最新提交检查、冲突状态和目标评审处理结果。缺证据时等待或升级。达到尝试上限停止。接受、拒绝、纠正或撤销及后续结果记录为 `{caseId, decisionId, feedback, outcome, at}`，不存凭据或完整转录。

## HTTP 与 TypeScript SDK（S1、S3、S6、S7）

在 `serve/routes/inbox-agent.ts` 的 `/daemon/inbox/agent` 下增加接口，使用 `strictGate`、主凭证和 `no-store`。控制面属于进程全局；每次读写重新校验工作区可见性。`packages/sdk-typescript/src/daemon/DaemonClient.ts` 校验响应，末尾接受可选 `AbortSignal`。现有方法保持不变。下文 `SettingsView` = `{revision, settings, workspaceIds, modelServiceIds, unavailableModels?}`，可选 id 按授权过滤；当已保存决策/执行模型被撤销而临时进入有效 `off` 状态时，`unavailableModels` 携带已保存模式与失效模型 ID（见 [Inbox M1](inbox-m1-model-pools.zh-CN.md)）。

- `GET /settings` → `getInboxAgentSettings()` → `SettingsView`。
- `PATCH /settings` → `updateInboxAgentSettings({revision, settings})` → `SettingsView`。完整替换配置，原子落盘后生效，旧决策失效。
- `GET /status` → `getInboxAgentStatus()` → `{mode, queued, running, callsLastHour, createdLastDay, lastError?}`。设为 `off` 暂停此调度器。
- `GET /cases` → `listInboxCases({state?, cursor?, limit?})` → `{items: InboxCase[], nextCursor?}`；游标不透明，默认 25，最大 100。
- `GET /cases/:id` → `getInboxCase(id)` → `{case: InboxCase, history}`；历史按序排列，每项 `{at, state, reason, decisionId?}`。
- `POST /cases/:id/decision` → `decideInboxCase(id, {revision, decisionId?, choice, sessionId?})` → 更新后的 `InboxCase`。`choice` 取 `accept`、`reject`、`redirect`、`defer`、`cancel` 或 `retry`；`cancel` 与 `retry` 不需要决策 id，只有 `redirect` 接收会话 id 且必须重新规划。批准要求当前设置修订号；核验可见性与任务修订号后仍可取消或显式重试，但存在未确认投递时禁止重试。拒绝后回到人工判断，不执行。
- `POST /preview` → `previewInboxAgent({settings, eventRefs})` → `{matches: {eventId, policyIds, mode}[]}`。只在当前授权内做本地匹配，不调用模型、不持久化、不派发。

输入非法返回 400，作用域被拒返回 403，未知或不可见任务返回 404，修订号或决策过期返回 409，依赖不可用返回 503。Web Shell 遇冲突刷新，不自动重放批准。在 `InboxAgent.tsx` 原位扩展：待决策优先，提供处理中、已完成、原始事件、历史、设置和暂停。展示依据，允许直接纠正，不额外要求填问卷。

## 集成与验收（V1）

S0 后，S1–S5 和 S7 按契约并行，再集成 S6，最后 V1。使用隔离 daemon、两个具有相同 PR 编号的可信项目、一个不可信项目和可计数模型端点。不改生产设置。

1. 关闭浏览器后重放同一版本 1000 次：最多分析一次，空闲时无调用。同一 PR 的 CI 和评审信号合并，不跨仓库。确认忙碌、已看守、证据不足和不可信目标均零派发。
2. 覆盖各模式、授权冲突、模型故障、配额耗尽和推理中暂停。接纳前替换提交或撤销信任，不执行过时动作。预览零副作用。
3. 在创建与派发前后模拟崩溃、重启并对账：不重复创建会话或发送提示词。验证仅有回执不能关闭任务；解决所有当前信号，再检查归档冷却与撤销抑制。
4. 验证 SDK 错误、双标签页过期决策、移动与桌面端纠正历史、现有手动和仅归档流程。获授权的历史回放冻结输入字节，分别报告识别率、可处理资格、正确率、人工介入、重复派发与成本。

未决门槛：S4/S6 须逐动作证明下游权限可落实且有持久接纳证据。在此之前，相关动作不得自动执行。S0 不声称已验证运行时行为。
