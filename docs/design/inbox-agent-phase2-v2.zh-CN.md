# Inbox Agent 第二阶段 V2-P2：Daemon 生产接线、实时采集与端到端验收

[English](inbox-agent-phase2-v2.md) | [简体中文](inbox-agent-phase2-v2.zh-CN.md)

2026-12-23 · 基于[第二阶段 S0–S12 共享契约](inbox-agent-phase2.zh-CN.md)的 V2-P2 增量设计。本文记录守护进程生产接线架构、实时采集与经验注入边界以及端到端验收契约，严守既有超大文件零改动红线（不修改 `server.ts`、`DaemonClient.ts`、`acpAgent.ts`、`Session.ts`、`session-control-plane.ts`）。

## 架构与模块归属

为保持守护进程入口精简并严格满足文件体积棘轮门禁，所有第二阶段运行时装配集中在独立聚焦模块 [`packages/serve/src/inbox/daemon-agent-learning.ts`](../../packages/serve/src/inbox/daemon-agent-learning.ts)，由 `daemon-agent.ts` 中的 `startDaemonInboxAgent(...)` 统一挂载。

### 进程全局控制面与实时工作区可见性

`/daemon/inbox/agent/learning/*` 与 `/daemon/inbox/agent/manage*` 下的 5 组共 13 条 HTTP 路由全部挂载在进程全局 Inbox Agent 路由器上，统一施加：

- `strictGate`（未授权请求返回 `401`）；
- 主守护进程凭证校验（`createPrimaryRuntimeCredentialGate`，未通过返回 `403`）；
- 全响应 `Cache-Control: no-store`（含存储初始化失败时的 fail-closed `503` 降级响应）。

工作区范围内的读、写、回溯、回放、挖掘与管理请求均实时复核可见性。S8 不带工作区 ID 的全局清空是明确的进程级删除操作，必须使用主凭证。工作区范围内的操作必须同时满足以下条件：

1. `registry.getByWorkspaceId(id)` 存在且 `workspaceId === id`、`trusted === true`、非内部工作区（`!isInternalWorkspaceRuntime(rt)`）、非 SSH 工作区（`!rt.routeFileSystemFactory?.sshWorkspace`）、且代际守卫未关闭（`!rt.generationGuard?.closed`）；
2. 当前操作者配置 `readUserInboxAgentSettings().workspaceIds.includes(id)`。

S8 使用 `listAllEntries()` 判定目录归属，不用于授权。隐藏工作区也参与目录冲突检查。目录归属有歧义或注册表不完整时，回溯跳过没有 `.cwd.json` 的元数据。回放报告和持久化提案报告必须包含 `modeShiftCounts.toOff`，即使值为零。

### 私有持久化布局（项目目录外 `0600`）

所有第二阶段持久化文件均由守护进程私有路径 `auditFilePath` 同级派生（严禁落入任何业务项目目录），目录 `0700`、文件 `0600` 原子写入：

- S8 行为账本：`resolveInboxEpisodesFilePath(auditFilePath)`（`*.episodes.json`）
- S9 经验库：`resolveInboxExperienceFilePath(auditFilePath)`（`*.experience.json`）
- S10 提案库：`resolveInboxProposalsFilePath(auditFilePath)`（`*.proposals.json`）

若任一学习存储启动校验失败（如损坏 JSON 或不安全权限），`createDaemonInboxLearning` 立即在 `/daemon/inbox/agent/learning` 与 `/daemon/inbox/agent/manage` 挂载带鉴权与 `no-store` 的 `503` fail-closed 路由，并返回安全空操作钩子，确保第一阶段调度器与手动 Copilot/旧 Autopilot 完全不受影响。

## 实时采集与经验注入贯通

学习默认关闭。新增路由不启动后台扫描，也不改变手动规划和旧版 Autopilot 的权限。管理请求优先使用指定的 Inbox 模型；未指定时沿用 `fastModel` 的端点绑定，绑定失效或有歧义时拒绝请求。仅当两者都未配置时才选用首个可用 Inbox 渠道。以下回调将第一阶段执行模块连接到学习存储：

1. **人工案例决策（`routes/inbox-agent-cases.ts`）**：`POST /daemon/inbox/agent/cases/:id/decision` 在调用 `store.decide(...)` 前读取案例和 PR 信号，仅成功后调用 `captureDecision`，保证 `redirect` 清空计划后仍能采集原决策、策略 ID 和证据。事件查找同时匹配工作区、ID 和版本，不能只凭 ID 关联。`retry` 和没有决策的取消不作为学习样本。采集失败时原有 `onDecision` 仍会唤醒调度器。
2. **确认撤销归档（`inbox/executor.ts`）**。`InboxAgentExecutor` 仅在 `commitConfirmedUndo` 完成持久化后触发 `onUndo` 监听器。监听器异常不会回滚撤销操作。为确认撤销归属，采集时先按工作区和决策 ID 筛选，再检查案例可见性并核对归档回执。无关案例无需读取设置。
3. **任务结果落定与受控经验注入（`inbox/case-execution.ts` 与 `inbox/case-plan.ts`）**：
   - 当 `execute`（`complete_case`）或 `reconcile`（`archive_session`、`readonly_diagnosis_ready` 或核验通过 `completed`）落定时，通过 `onCaseOutcome` 采集 S8 实时结果样本（写盘失败捕获不抛）。
   - `decide` 规划阶段仅当 `resolveInboxAgentLearningSettings(settings).enabled === true` 且工作区已授权时读取该工作区的 `active` 经验条目。
   - `planInboxCase` 仅在 `learningEnabled === true` 且传入非空 `experienceEntries` 时调用 `loadStructuredInboxKnowledge`，严格遵守每项目 8 槽共享预算（经验最多 4 槽，永不挤占静态项目规范），且每条经验显式标注 `untrusted: true, grantsAuthority: false`；`learningEnabled !== true` 或没有活跃经验时沿用 `loadInboxKnowledge` 路径。
4. **范围变更与撤权提案同步（`inbox/daemon-agent.ts`）**：在 `PATCH /daemon/inbox/agent/settings`、提案 `decide`/`rollback` 完成后、`/manage/apply` 完成后，以及调度器设置/授权变化时触发 `reconcileScope()`，立即将失效或被撤权的 `pending`/`snoozed` 提案置为 `superseded`，同时避免在 `commitSettingsAndProposal` 内部重入。

### 回放与回填

每次回放读取一次持久化设置，将其中的工作区 ID 与当前可信的本地运行时取交集。撤销一个工作区的信任后，其他工作区仍可回放。策略挖掘和管理操作在每个同步阶段一次读取各授权工作区保留的全部样本。挖掘在异步操作后重新核对授权范围和证据。HTTP 接口仍限制每页最多 100 条。

对案例决策，实时采集和回填使用工作区、关联键、案例 ID、决策 ID 和人工动作识别同一次选择。实时记录优先，重新打开旧账本时也遵循该规则。不同执行结果分别保留，供用户查阅。存在对应人工选择时，挖掘、回放和语料摘要只计算人工选择。回填从每条执行意图读取当时保存的模式。旧意图缺少该字段时，只有案例上下文仍属于同一决策才能使用案例模式。

回放先在已授权的工作区内关联人工选择与执行结果，再按选择时间应用 `sinceDays`。私有账本在结果上保留关联标记，避免人工选择被淘汰后把结果误计为负样本。未关联的结果仍参与统计。HTTP 样本格式保持不变。

回填已派发剧本的人工反馈时，使用执行意图保存的策略 ID。同一案例的会话创建回执与目标会话匹配时，可确认该会话归代理私有。样本只保存归属类别，不复制会话 ID。

## 验收清单映射

[第二阶段契约](inbox-agent-phase2.zh-CN.md) 的后端验收由 `daemon-agent-learning.test.ts` 和 `phase2-learning.process.test.ts` 共同覆盖。后者从 `packages/serve` 启动打包的 `dist/cli.js`，使用隔离的主目录、回环模型与模拟 `gh`，通过 `DaemonClient` 和 `createInboxLearningClient` 调用全部 13 条接口。桌面和移动端浏览器另行验收。

1. 默认关闭零写入（`learning.enabled === false`）、`backfill`/`mine` 返回 `403`；启用后 `episodes.json` 为 `0600` 权限，且零凭据、原始 PR 评论正文或聊天转录泄漏。
2. 两个同 PR 编号（`#42`）可信项目与一个不可信项目严格隔离，指定不可信项目的请求返回 `403`，撤权/移出范围后即时不可见且待审提案转为 `superseded`。
3. 重复 `reject` 纠正产出 `tighten_policy`。通过 `editedPolicy` 增加工作区、提升 `mode`、解锁 `maintain_pr`、`resume_session` 或 `archive_session`，以及创建权限关闭时提议 `create_session`，均返回 `403`。过期修订返回 `409`，回滚恢复原策略。
4. S11 冻结回放重复执行产出一致 `corpusDigest` 与指标，零模型调用，并对历史被拒样本准确报告 `falsePositiveCount > 0`。
5. S12 `/manage` 只读解释 `answer` 返回经核验的 `citations`。单工作区不能代替多个工作区调整全局模式。全局变更的 `proposal` 内嵌回放报告，只有 `/manage/apply` 携带匹配的 `settingsRevision` 才能生效（过期与重复确认均返回 `409`）。同端口重启后账本、经验和提案保持一致。
