# Web Shell 实时 Agent 团队面板

[English](2026-12-24-web-shell-agent-team-panel.md) | [简体中文](2026-12-24-web-shell-agent-team-panel.zh-CN.md)

## 问题陈述

当对话在 Web Shell 中创建 Agent Team 并启动多个并行成员时，用户目前无法直接从团队创建结果进入该团队的专属视图，只能翻看原始对话记录或逐个展开工具调用。用户需要一个按会话隔离的右侧面板，在不离开当前对话的前提下实时查看任务归属、进度、阻塞关系、验证状态以及成员活动状态。

## 范围边界

### 首版范围（本次变更实现）

- **对话入口**：Web Shell 中已完成的 `team_create` 结果提供 **打开团队**（**Open team**）操作按钮，点击后打开或聚焦按会话隔离的右侧面板标签页。
- **概览标签页（Overview）**：展示团队任务、负责人、完成进度和未解除的阻塞项。若运行时在任务上暴露了独立的提交状态与验证状态，面板会分别展示两者，绝不将成员的提交报告直接视作验证通过。
- **成员标签页（Members）**：展示负责人（Lead）与各团队成员、当前执行/空闲/结束状态和实时活动描述，并在运行时支持时（存在成员 `sessionId` 或当前会话中存在可打开的子 Agent 工具调用）提供 **打开对话**（**Open conversation**）入口。
- **刷新、重开与断连恢复**：
  - 重复点击同一团队创建结果会聚焦到已打开的同一个标签页，不会重复打开。
  - 后续创建的同名新团队带有独立的 `createdAt` / `toolCallId` 标识，不会复用旧团队的过期数据。
  - 关闭面板仅影响前端视图状态，不会停止或修改团队运行状态。
  - 当守护进程连接断开时，面板保持挂载并保留最后一次加载的视图、明确标注为过期状态，并在重新连接后自动刷新。

### 暂不包含（留待后续迭代）

- 共享 Board 视图与可回放的交互关系图（待有序、用户可见的团队事件流落地后补齐）。
- 新的多 Agent 编排模式或从面板直接发起的团队变更操作。

## 方案设计

### 1. Core 团队创建标识与实时快照（`packages/core`）

- `TeamResultDisplay`（`packages/core/src/tools/tools.ts`、`packages/core/src/tools/team-create.ts`）补充可选字段 `createdAt`，携带所创建 `TeamFile` 的时间戳，使前端即使在页面刷新后也能区分同名重建的团队实例。
- `TeamManager`（`packages/core/src/agents/team/TeamManager.ts`）在工具调用与结果事件中维护每个成员的 `currentActivities`，在状态切换时同步 `member.isActive`，并提供 `getLiveMemberStates()`。
- `packages/core/src/agents/team/team-snapshot.ts` 提供由 ACP 与 `qwen serve` 共用的快照序列化与读取逻辑（`buildTeamSnapshot`、`readSessionTeamSnapshot`、`extractTaskVerificationFields`）：
  - 严格校验会话归属（`leadSessionId === sessionId`），确保不同会话之间不会互相泄露团队数据。
  - 校验请求中的 `createdAt`：同一会话创建了同名新团队时返回 `state: 'replaced'`；团队已删除或不再活跃时返回 `state: 'ended'`。
  - 从 `SwarmTask.metadata` 提取可选的 `submissionState`、`verificationState` 及摘要字段，绝不从提交状态或 `status === 'completed'` 推断验证通过。

### 2. ACP 状态方法与守护进程路由（`packages/acp-bridge`、`packages/cli`、`packages/serve`、`packages/sdk-typescript`）

- **ACP 状态方法**：`qwen/status/session/team`（`SERVE_STATUS_EXT_METHODS.sessionTeam`）直接从所属 ACP `Session` 读取内存中的 `TeamManager` 实时状态、任务列表以及主会话是否处于执行态。
- **守护进程路由**：`GET /session/:id/team?teamName=<name>&createdAt=<ms>`
  - **归属分类**：`live-session-owner`（`withOwnerReadSession`）。未知、未加载或跨工作区会话均按声明语义 fail-closed，绝不回退到主工作区运行时。
  - 优先调用 `runtime.bridge.getSessionTeamStatus`，在旧版 ACP 子进程或回退测试桥接器不支持该方法时平滑降级到 `readSessionTeamSnapshot` 读取磁盘持久化文件。
- **SDK**：新增 `DaemonClient.sessionTeam(sessionId, query, clientId)` 与 `DaemonSessionClient.team(query)`，暴露类型化的 `DaemonSessionTeamResponse`。

### 3. Web Shell 面板与入口（`packages/web-shell`）

- `ToolGroup.tsx` 在交互模式下为已完成的 `team_create` 结果渲染 **Open team** 按钮（在 `--mode transcript` 静态 HTML 导出中剔除，零体积增加），通过 `TurnOutputOpenRequest`（`kind: 'team'`）触发右侧面板。
- `ArtifactPanel.tsx` 新增按会话隔离的 `kind: 'team'` 标签页类型并渲染 `AgentTeamPanel.tsx`。
- `App.tsx` 按 `(sessionId, teamName, teamCreatedAt, toolCallId)` 生成稳定标签页 ID，在同一会话断连期间保留已打开的 `team` 标签页以便展示过期视图并在重连后自动刷新，同时严格按会话保存与恢复标签页。
- 所有 `team.*` 文案均在 Web Shell 全部 6 个已发布语言包（`en`、`zh-CN`、`zh-TW`、`ja`、`ru`、`ar`）中完成本地化，并通过 `team-messages.transcript-stub.ts` 保持导出包零增量。

## 设计权衡与风险

- **ACP 实时查询 + 磁盘降级**：通过 `qwen/status/session/team` 读取实时状态避免了每次工具调用都写 `config.json`，同时仍能展示准确的执行/空闲/当前活动状态；磁盘降级保证了与旧版 ACP 子进程及重启恢复会话的兼容性。
- **成员对话打开能力**：当前进程内 `TeamManager` 成员默认不分配独立子 `Session` ID。成员标签页在存在独立 `member.sessionId` 时打开 `SessionPanel`，在主会话中存在匹配的可打开子 Agent 工具调用时打开 `SubagentDetail`；两者均不存在时不渲染无效按钮。
- **提交与验证分离**：当任务仅带有 `submissionState === 'submitted'` 而无显式 `verificationState` 时，UI 会同时展示 `Submitted` 与 `Unverified` 徽章，且不会将其计入已验证通过数量。

## 验证计划与验收标准

- Core 单元测试（`packages/core/src/agents/team/team-snapshot.test.ts`、`packages/core/src/tools/team-create.test.ts`）验证实时快照组装、`createdAt` 输出、会话隔离、同名替换检测以及提交/验证状态分离提取。
- Serve 路由测试（`packages/serve/src/routes/session-team.test.ts`、`session-route-table.test.ts`）验证实时桥接透传、磁盘降级、会话/工作区归属隔离以及查询参数校验。
- SDK 单元测试（`packages/sdk-typescript/test/unit/DaemonClient.test.ts`）验证 URL 编码与查询参数序列化。
- Web Shell 测试（`packages/web-shell/client/components/team/AgentTeamPanel.test.tsx`、`i18n.team.test.ts`）验证 **Open team** 入口、同团队标签去重、同名新团队状态重置、Overview/Members 视图、断连保留过期视图与重连自动刷新、关闭面板不停止团队以及 6 语言包一致性。
