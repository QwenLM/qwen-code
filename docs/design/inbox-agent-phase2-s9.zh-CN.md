# Inbox Agent 第二阶段 S9：四层结构化知识与确定性经验检索

[English](inbox-agent-phase2-s9.md) | [简体中文](inbox-agent-phase2-s9.zh-CN.md)

状态：基于 `origin/main`（`packages/serve/src/...`）独立实现。守护进程路由挂载、规划器接线、SDK 辅助与 Web Shell 界面集成留待 V2-P2 联合验收。

## 问题陈述

在[第一阶段](inbox-agent-phase1.zh-CN.md)中，`packages/serve/src/inbox/knowledge.ts` 仅读取静态项目级 `knowledge[]`（`text` 或经 `O_NOFOLLOW` 与规范路径校验的 `path` 摘录），并返回扁平 `string[]`。按照第二阶段 S0 契约（S9 节：结构化知识库与经验检索；待 P2-PR 1 合入后补充互链），第二阶段需要在不引入向量数据库、外部 Embedding 服务或任何新增执行权限的前提下，建立四层结构化知识模型与由私有单写者存储支撑的确定性、工作区隔离经验检索能力。

## 目标

1. 在私有单写者 `0600` 原子存储中持久化 `InboxExperienceEntry`，实施严格字段校验、控制字符清洗、UTF-8 字节有界限制与实时工作区授权校验。
2. 保持既有 `loadInboxKnowledge` 100% 向后兼容，同时新增四层结构化知识装载（`loadStructuredInboxKnowledge`）与确定性经验检索（`retrieveInboxExperience`）。
3. 在静态 `project` 摘录与检索到的 `experience` 条目之间实施每工作区总计最多 `8` 条（每条 `<= 4096` UTF-8 字节）的共享预算，且 `experience` 最多占用 `4` 个槽位，确保永不挤占静态项目规范文档。
4. 暴露 `/daemon/inbox/agent/learning/experience` CRUD 路由，启用 `strictGate`、主守护进程凭证、`Cache-Control: no-store` 以及逐次工作区可见性与授权复核。

## 范围边界

- **范围内**：
  - `packages/serve/src/inbox/experience-store.ts` 与 `experience-store.test.ts`
  - `packages/serve/src/inbox/knowledge.ts` 与 `knowledge.test.ts`
  - `packages/serve/src/routes/inbox-agent-learning-experience.ts` 与 `inbox-agent-learning-experience.test.ts`
  - 双语设计增量文档 `docs/design/inbox-agent-phase2-s9{,.zh-CN}.md`
- **范围外（留待同级切片与 V2-P2）**：
  - `packages/settings/`、`packages/serve/src/server.ts`、`packages/serve/src/inbox/case-plan.ts`、`packages/serve/src/inbox/policy.ts`
  - `packages/sdk-typescript/` 与 `packages/web-shell/`
  - 自动模式挖掘（`S10`）、冻结语料回放（`S11`）与自然语言策略管理（`S12`）

## 方案设计

### 1. 私有经验存储（`experience-store.ts`）

`createInboxExperienceStore({ file, isWorkspaceAuthorized, now? })` 管理 `InboxExperienceEntry`：

`{ id, workspaceId, eventKinds[], prSignals?[], title, guidance, evidenceEpisodeIds[], status: 'active' | 'stale' | 'disabled', createdAt, updatedAt }`

- **单写者 `0600` 原子持久化**：启动加载与每次写入前均通过 `lstatSync` 校验目标路径（若存在）必须是单链接常规文件（`nlink === 1`）、属主为当前 UID 且无组/其他用户权限位（`mode & 0o077 === 0`）。写入时先以 `{ mode: 0o600, flag: 'wx', flush: true }` 创建同目录临时文件再 `renameSync` 原子替换；失败时清理临时文件且保持内存状态不变。
- **严格校验与清洗**：
  - 拒绝未知字段（`z.strictObject`）、空字符串/含首尾空白/控制字符/点段（`.`/`..`）/孤立代理项的经验 `id`、空 `eventKinds`、空 `evidenceEpisodeIds`、空 `prSignals`，以及 `eventKinds` 不包含 `'pr_attention'` 时声明 `prSignals`。
  - 对 `eventKinds`、`prSignals` 与 `evidenceEpisodeIds` 按首次出现顺序去重，防止重复证据 ID 或重复信号人为刷高检索排序权重。
  - 对 `title` 与 `guidance` 清洗 Unicode 控制字符（`\p{Cc}` 替换为空格）、折叠空白并 `trim`；拒绝清洗后为空或超出 UTF-8 字节上限的输入（`MAX_EXPERIENCE_TITLE_BYTES = 256`、`MAX_EXPERIENCE_GUIDANCE_BYTES = 4096`）。
  - 单存储条目总数上限 `MAX_EXPERIENCE_ENTRIES = 1000`，单条证据引用上限 `MAX_EXPERIENCE_EVIDENCE_IDS = 200`。
- **实时授权与撤权隔离**：
  - `list`、`listForWorkspace`、`get`、`upsert`、`setStatus`、`delete` 均实时复核 `isWorkspaceAuthorized(workspaceId)`。
  - 工作区撤销信任后，其条目立即在 `list` 与 `listForWorkspace` 中不可见；对其执行 `get`/`setStatus`/`delete` 或按同 `id` 尝试 `upsert` 返回 `404`；显式按该 `workspaceId` 查询或新建返回 `403`。
  - 禁止通过已有 `id` 跨工作区转移条目（返回 `403`）。更新已有条目且未显式传入 `status` 时保留其原有状态，不静默将 `stale` 或 `disabled` 复活为 `active`。

### 2. 四层结构化知识与确定性检索（`knowledge.ts`）

`loadInboxKnowledge(entries, project, signal)` 保持原有签名、抛错语义、`O_NOFOLLOW` + 规范路径校验与 `string[]` 返回值完全不变。

新增两个导出接口：

- **`retrieveInboxExperience(entries, query)`**：
  - 严格过滤 `entry.workspaceId === query.workspaceId`、`entry.status === 'active'`、非空可追溯 `evidenceEpisodeIds`、`eventKind`/`eventKinds` 命中，以及声明 `entry.prSignals` 时的非空信号交集。
  - 基于去重后的信号与证据 ID，严格按 `(signalOverlapCount desc, evidenceEpisodeIds.length desc, updatedAt desc, id asc)` 确定性排序。
  - 输出上限钳制在 `<= 4` 条（`INBOX_KNOWLEDGE_MAX_EXPERIENCE_SLOTS`），每条清洗后的摘录严格截断至 `<= 4096` UTF-8 字节，且不切裂多字节 UTF-8 字符或 UTF-16 代理对。
- **`loadStructuredInboxKnowledge(input)`**：
  - 将知识明确组织为四层：
    - `global`：清洗后的操作者全局偏好说明（`trust: 'operator_preference'`、`evidenceOrigin: 'operator_global_preference'`、`<= 4096` UTF-8 字节）。
    - `project`：第一阶段静态项目文本与文件摘录，复用 `O_NOFOLLOW` + 规范路径有界读取（`trust: 'untrusted_evidence'`、`evidenceOrigin: 'project_text' | 'project_file'`，最多 8 条）。
    - `operational`：去重后的已注册允许 playbook/skill 元数据（`trust: 'registered_metadata'`、`evidenceOrigin: 'registered_playbook' | 'registered_skill'`，最多 32 条、摘要 `<= 512` UTF-8 字节）。
    - `experience`：经 `retrieveInboxExperience` 按工作区检索得到的活跃经验条目（`trust: 'untrusted_evidence'`、`evidenceOrigin: 'workspace_experience'`）。
  - **共享注入预算**：按 `experienceBudget = Math.min(4, 8 - projectItems.length)` 计算经验槽位，确保 `project.length + experience.length <= 8`、`experience.length <= 4`，且永不挤占静态项目规范文档。
  - **不可信与不扩权标记**：四层输出的每一条记录均携带 `untrusted: true` 与 `grantsAuthority: false`。

### 3. 经验管理 HTTP 路由（`inbox-agent-learning-experience.ts`）

`registerInboxAgentLearningExperienceRoutes(app, { runtimeToken?, strictGate, store })` 在 `/daemon/inbox/agent/learning/experience` 下注册进程全局控制面接口：

- `GET /daemon/inbox/agent/learning/experience`（`workspaceId?`、`status?`）-> `200 { items: InboxExperienceEntry[] }`
- `POST /daemon/inbox/agent/learning/experience`（新建或更新正文）-> `200 InboxExperienceEntry`
- `DELETE /daemon/inbox/agent/learning/experience/:id` -> `200 { deleted: true }`

每个接口均强制启用 `Cache-Control: no-store`、`strictGate` 与 `createPrimaryRuntimeCredentialGate(runtimeToken)`。错误码映射：`400`（非法查询/正文或未知字段）、`403`（缺少主凭证、越权工作区或跨工作区转移）、`404`（未知或不可见记录）、`503`（存储或授权依赖不可用）。

## 设计决策与理由

1. **写入与检索双层去重 `evidenceEpisodeIds` 与 `prSignals`**：即使下游直接向 `retrieveInboxExperience` 传入内存条目，重复证据 ID 或重复信号也无法虚增排序权重。
2. **更新未传 `status` 时保留现有状态**：避免操作者仅编辑 `title`/`guidance` 时将已标记 `stale` 或 `disabled` 的条目静默复活为 `active`。
3. **共享 8 槽预算优先保障静态 `project` 文档**：通过 `experienceBudget = Math.min(4, 8 - projectCount)`，保证静态项目文档永远不被挤占，同时在零静态文档场景下也将经验注入上限锁定在 4 槽。
4. **全层显式携带 `untrusted: true` 与 `grantsAuthority: false`**：使不扩权不变量在 TypeScript 类型系统与序列化载荷中同时可核验，方便下游规划器（`case-plan.ts`）与对话管理（`S12`）消费。

## 约束与风险

- **文件体积棘轮**：仅修改/新增聚焦的 S9 模块与 `packages/serve/src/inbox/knowledge.ts`，不触碰既有大文件（`packages/serve/src/server.ts`、`DaemonClient.ts`、`case-plan.ts`、`policy.ts`）。
- **无跨进程文件锁**：与守护进程既有单写者 JSON 存储一致，`experience-store.ts` 假定单守护进程独占写者，通过 `wx` 临时文件写入加 `renameSync` 保证单写者原子性。
- **接线留待 V2-P2**：路由与四层知识装载已独立封装并完成隔离测试；挂入 `packages/serve/src/server.ts` 与接入 `packages/serve/src/inbox/case-plan.ts`（含受 `learning.enabled === true` 门控）在 V2-P2 联合验收阶段完成。

## 验证计划与验收标准

- **单元测试**：
  - `experience-store.test.ts`：`0600` 持久化、跨重启重载、单调时间戳、状态保留、严格 schema 拒绝、UTF-8 字节边界、控制字符清洗、实时撤权（`403`/`404`），以及不安全权限/符号链接/硬链接/损坏 JSON 的 fail-closed 检查。
  - `knowledge.test.ts`：既有 `loadInboxKnowledge` 向后兼容（含硬链接与符号链接拒绝）、`retrieveInboxExperience` 确定性排序与输入顺序无关性、`stale`/`disabled`/跨工作区排除、`0/5/8` 静态文档下的 `8` 共享槽/`4` 经验槽预算、四层不可信与不扩权标记，以及 `AbortSignal` 中止处理。
  - `inbox-agent-learning-experience.test.ts`：`strictGate`（`401`）、主凭证（`403`）、`Cache-Control: no-store`、CRUD 闭环、严格参数校验（`400`）、动态撤权（`403`/`404`）与依赖不可用（`503`）。
- **仓库门禁**：`npm run build`、`npm run typecheck`、改动文件 `prettier --check`、`oxlint`、`eslint --max-warnings=0`，以及 `scripts/ts-file-size-ratchet.mjs` 相对 `origin/main` 均退出码 `0`。

## 未决事项与后续接线（V2-P2）

- 在 `packages/serve/src/server.ts` 挂载 `registerInboxAgentLearningExperienceRoutes`，接入守护进程私有目录 `experience.json`，并以实时工作区信任及 `serve.inboxAgent.workspaceIds` 授权驱动 `isWorkspaceAuthorized`。
- 在 `packages/serve/src/inbox/case-plan.ts` 接入 `loadStructuredInboxKnowledge`，在 `learning.enabled !== true` 时保持 `experienceEntries: []`。
- 待 P2-PR 1 合入 `main` 后，补充与 `inbox-agent-phase2{,.zh-CN}.md` 的双向链接。
