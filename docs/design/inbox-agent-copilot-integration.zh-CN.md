# AI 原生事件收件箱 Copilot — 集成与生产接线

[English](inbox-agent-copilot-integration.md) | [简体中文](inbox-agent-copilot-integration.zh-CN.md)

状态：已实现（Slice 0 + Slice 1 已集成至 `feat/inbox-copilot-integrated`；Slice 2 Autopilot 延后）

## 关联切片设计文档

- 切片 C1（多协议传输与 `fastModel` 解析）：[inbox-agent-copilot-protocols.zh-CN.md](inbox-agent-copilot-protocols.zh-CN.md)
- 切片 C2（L0 确定性聚类与类型化动作规划）：[inbox-agent-copilot-planner.zh-CN.md](inbox-agent-copilot-planner.zh-CN.md)
- 切片 C3（受护动作执行器与审计/撤销账本）：[inbox-agent-copilot-executor.zh-CN.md](inbox-agent-copilot-executor.zh-CN.md)
- 切片 C4（SDK 协议契约与 Web Shell Copilot UI）：[inbox-agent-copilot-ui.zh-CN.md](inbox-agent-copilot-ui.zh-CN.md)

## 问题背景

在本轮集成之前，C1–C4 四个切片分别独立存在，而 daemon HTTP 路由（`packages/cli/src/serve/routes/inbox-agent.ts`）仍停留在只读 `triageInbox` 路径，存在三类生产缺口：

1. **整箱 409 饥饿**：`POST /daemon/inbox/agent` 将整个事件列表哈希进会话上下文键，只要 LLM 推理期间任意无关会话事件变动，整次分析就会被 `409` 拒绝。
2. **缺少运行时 PR 证据与执行接线**：路由检查器只返回 `{ workspaceId, sessionId, state }`，缺少 PR 证据（`InboxPrEvidence`）、`worktree` 状态与 PR watch 信号，且未暴露 `POST /daemon/inbox/agent/execute` 与 `POST /daemon/inbox/agent/undo`。
3. **缺少锚定 `fastModel` 解析**：`settings.fastModel` 可能携带 `\0<baseUrl>` 端点锚点，当锚定端点被删除时绝不能静默重定向到另一提供商的同名模型。

## 目标与范围边界

### 目标

- 在 `main` 之上无冲突合流 C1–C4，并以极小改动接入 `packages/cli/src/serve/server.ts`（净增行数远低于 TS 文件体积棘轮的 `+30` 行上限）。
- 新增专用模块 `packages/cli/src/serve/inbox/runtime-adapter.ts`，统一承载运行时检查器、PR 证据推导（live bridge 与 PR sidecar 合并）、锚定 `fastModel` 解析以及严格按 workspace 隔离的执行器依赖适配。
- 将事件抖动时的整箱 `409` 饥饿升级为执行期单事件 `(eventId, eventVersion)` 乐观锁，同时保留凭据/模型路由变更的 `409` fail-closed 防护。
- 使用全新打包的 `dist/cli.js` daemon、多协议 OpenAI + Anthropic 桩服务以及无头 Chromium（桌面端 + 移动端）完成端到端真实环境验收。

### 非目标（Slice 2 — Autopilot）

- 未经人工明确确认（`confirmed: true`）的后台自主执行。
- 任意 shell 命令生成或直接 GitHub 写操作（自动合并、强推、权限自动批准）。

## 端到端架构

```text
Web Shell (InboxAgent.tsx)
  │  SDK DaemonClient (getInboxAgent / analyzeInbox / executeInboxActions / undoInboxAction)
  ▼
Daemon HTTP 路由 (packages/cli/src/serve/routes/inbox-agent.ts)  [process-global]
  ├─ GET  /daemon/inbox/agent         → models, messages, defaultModelId (fastModel), audit[]
  ├─ POST /daemon/inbox/agent         → planInboxActions (C2) + 候选动作登记 (C3)
  ├─ POST /daemon/inbox/agent/execute → executor.execute({ actionIds, confirmed: true })
  └─ POST /daemon/inbox/agent/undo    → executor.undo(executionId)
         │
         ▼
运行时适配层 (packages/cli/src/serve/inbox/runtime-adapter.ts)
  ├─ resolveInboxFastModelId          → 锚定 selector\0baseUrl 过滤 + C1 解析器
  ├─ createInboxRuntimeInspector      → 按请求缓存各 workspace 会话与 watch + live/sidecar PR 证据
  └─ createInboxRuntimeExecutorDeps   → 严格可信 workspace 解析、requireIdle 归档/取消归档、
                                        共享锁 + 代际守卫 + tail 预热后的 admitSessionPrompt
```

## 路由归属分类

`registerInboxAgentRoutes` 注册的四条 HTTP 路由均归类为 **process-global**：

| 路由                               | 归属分类         | 准入门禁                                            | 缓存头                    |
| ---------------------------------- | ---------------- | --------------------------------------------------- | ------------------------- |
| `GET /daemon/inbox/agent`          | `process-global` | `strictGate` + `createPrimaryRuntimeCredentialGate` | `Cache-Control: no-store` |
| `POST /daemon/inbox/agent`         | `process-global` | `strictGate` + `createPrimaryRuntimeCredentialGate` | `Cache-Control: no-store` |
| `POST /daemon/inbox/agent/execute` | `process-global` | `strictGate` + `createPrimaryRuntimeCredentialGate` | `Cache-Control: no-store` |
| `POST /daemon/inbox/agent/undo`    | `process-global` | `strictGate` + `createPrimaryRuntimeCredentialGate` | `Cache-Control: no-store` |

在运行时检查与执行内部，所有会话操作均严格通过 `registry.getByWorkspaceId(workspaceId)` 解析，并校验 `runtime.trusted && runtime.workspaceId === workspaceId`，**绝不**回退到 primary runtime。`dispatchPrompt` 额外拒绝内部/独立会话运行时（`isInternalWorkspaceRuntime`），在进入 `archiveCoordinator.runSharedMany([sessionId], ...)` 前后双重校验 `resolveLiveSessionOwner(sessionId)` 精确指向该 runtime，校验代际守卫（`captureRuntimeGenerationAssertion` + `runtime.generationGuard?.assertOpen()`），同步复核空闲状态，预热转录尾节点 UUID（`prefetchBridgeTranscriptTailUuid` + `withPrimedTranscriptTailUuid`），并以确定性 `inbox:<sha256>` 幂等键调用 `admitSessionPrompt`。

## 设计决策与理由

### 1. 单事件乐观锁替代整箱 409

- **决策**：将 `createInboxConversation` 的 `getContextKey` 绑定到实时配置路由（含端点与 API Key）的 SHA-256 摘要，而非哈希整个事件数组；完整的 `[events, routes]` 摘要仅用于续聊历史失效判定。
- **行为**：
  - 推理期间若凭据或模型路由发生轮换，仍以 `409` fail-closed 丢弃在途结果且不登记任何候选动作。
  - 推理期间若仅有无关事件变动，正常返回 `200` 与规划结果，同时清空过期的续聊历史（下次分析以 `reset: true` 起新上下文）。
  - 每个可执行候选动作都携带规划快照时的 `(eventId, eventVersion)`。执行阶段 `executor.execute` 逐条校验 `isEventVersionCurrent(eventId, eventVersion)`：未变动条目正常执行，发生变动的条目在同批次内精准返回 `skipped_stale`。

### 2. Live Bridge 与 PR Sidecar 证据合并

- **决策**：在 `createInboxRuntimeInspector` 中按 workspace 缓存 `runtime.bridge.listWorkspaceSessions(runtime.workspaceCwd)`，并将磁盘上的活跃 PR sidecar（`<sessionId>.pr.json`，经 `sessionPrSidecarBelongsToCurrentProject` 校验）按 URL 合并覆盖在 `row.prs` 之上。
- **理由**：`session-pr-refresh.ts` 会将刷新后的 PR `state` 与 `activity` 写入 sidecar 并调用 `inbox.observePrs(...)`，而已存活的 bridge 内存项可能保留旧绑定。合并 sidecar 可确保生产环境中的 `InboxPrEvidence` 真实反映 `merged` / `conflicting` / `failingCi` / `mergeReady` 信号，且在无 sidecar 时零额外开销。
- **Worktree 与角色映射**：`BridgeSessionSummary` 上的 `row.worktree.worktreeRemoved` 为 `{ archiveKey: string }` 对象，统一经 `Boolean(row.worktree.worktreeRemoved)` 转换；`pr.role === 'verify'` 映射为 `'verify'`，`pr.role === 'review' || pr.source === 'review'` 映射为 `'review'`，完整保留 `cluster.ts` 与 `plan.ts` 的观察者角色抑制规则。

### 3. 锚定 `fastModel` 端点解析

- **决策**：在 `runtime-adapter.ts` 实现 `resolveInboxFastModelId`，处理设置持久化的 `selector\0baseUrl`。当包含 `\0` 时，按与 `inboxRoutes` 一致的协议/回环规则校验锚定 URL，按构造后的实际请求端点严格过滤路由，再委托 `resolveDefaultInboxModelId` 解析。
- **理由**：既能精确区分多端点同名模型对应的不透明路由 ID（`qwen-route:v1:...`），又能防止已删除的锚定端点被静默重定向到其他提供商。

### 4. 提示注入防线与封闭动作面

- 不可信的会话/PR 字段（`summary`、`title`、`tailExcerpt`、`failingChecks`）在 `planInboxActions` 中均有长度上限且严格按数据对待。
- 硬阻断事件（`permission_requested`、`question_asked`、`pr_ready_to_merge`、`daemon_issue`、`state: 'human'`、证据缺失）强制落入 `escalate_human`（`executable: false`）。
- `POST /daemon/inbox/agent` 仅登记 `executable: true` 且类型为 `archive_session` 或 `dispatch_playbook` 的候选动作；其中 `dispatch_playbook` 的 `promptText` 始终由服务端调用 `renderPlaybookPrompt(action.playbookId, { prNumber } | { prNumbers })`（使用可信运行时检查观测到的已校验正整数 PR 编号，同会话合并多 PR 上限 `MAX_PROMPT_PRS = 8`）生成，绝不采信模型输出文本或客户端入参。
- `POST /daemon/inbox/agent/execute` 强制校验 `confirmed: z.literal(true)`、一次性候选消费、按目标会话并发互斥锁、实时 `isSessionIdle` 校验以及 fail-closed 的 `hasActivePrWatch`（探测返回 `undefined` 时判 `skipped_watching`）。
- 审计账本以 `0600` 权限原子写入（恢复时走 `openSyncNoFollow`）到 `<runtimeBaseDir>/serve/inbox/<scope>.audit.json`。

## 约束与风险

- **TS 文件体积棘轮**：`packages/cli/src/serve/server.ts` 已超过 5,000 行，净增上限为 `+30` 行。所有检查器、`fastModel` 锚定解析与执行器适配逻辑均收口在 `runtime-adapter.ts`，使 `server.ts` 净增远低于上限。
- **冷态活跃会话与收件箱陈旧驱逐**：当会话未驻留在 `runtime.bridge.listWorkspaceSessions`（且 bridge 正常响应未抛错）时，`createInboxRuntimeInspector` 与 `isSessionIdle` 会回退经 `SessionService` 校验磁盘上的活跃常规（非符号链接、非空）转录文件（`.worktree.json` 损坏或不可读时 fail-closed 视作仍有活跃 worktree）；`dispatchPrompt` 在代际守卫与未占用前提下通过 `restoreSessionCore` 按需恢复经校验的冷态活跃会话，再进入 `archiveCoordinator.runSharedMany` 与 `admitSessionPrompt`。采集器（`collector.ts` / `events.ts`）同步驱逐已归档在线行、过期 `turn_completed`/`sub_session_completed` 以及转录已归档/缺失/符号链接不可见的冷态孤儿事件。
- **禁止自动合入与自动审批**：按设计约束，`pr_ready_to_merge`、`permission_requested`、`question_asked` 始终保持不可执行的人工升级态。

## 验证计划与验收标准

1. **构建、类型检查与打包**：`npm run build`、`npm run typecheck`、`npm run bundle` 全部退出码 `0`。
2. **单元测试**：CLI（`inbox/*`、`routes/inbox-agent.test.ts`）、SDK（`DaemonClient.inbox-agent.test.ts`、`daemon-public-surface.test.ts`）、Web Shell（`InboxAgent.test.tsx`、`event-inbox-i18n.test.ts`、`EventInboxPanel.test.tsx`）全部通过。
3. **静态与棘轮门禁**：对 `7347d91a1e1c..HEAD` 运行 Prettier、Oxlint、ESLint 与 `scripts/ts-file-size-ratchet.mjs` 全部通过。
4. **真实打包 Daemon + 多协议桩 + 无头 Chromium 验收**：
   - 隔离启动 `dist/cli.js serve --web`（剥离全部继承 `QWEN_*` 环境变量，独立临时 `HOME` 与 `QWEN_RUNTIME_DIR`）。
   - 本地回环桩同时提供 OpenAI 与 Anthropic 协议，配置 `fastModel: "anthropic:claude-inbox"`。
   - `GET /daemon/inbox/agent` 返回双协议模型列表且 `defaultModelId` 为 `"claude-inbox(anthropic)"`。
   - `POST /daemon/inbox/agent` 真实命中 Anthropic 桩，返回 `stats`、L0 `archive_session`、带服务端渲染 `promptPreview` 的 L1 `dispatch_playbook` 与只读 `escalate_human`。
   - `POST /daemon/inbox/agent/execute` 在同批次中实际归档目标会话磁盘文件，并对版本已变更的兄弟事件精准返回 `skipped_stale`。
   - `POST /daemon/inbox/agent/undo` 实际取消归档磁盘文件，并将审计条目更新为 `undone`（`canUndo: false`）。
   - 无头 Chromium 在桌面（`1360x900`）与移动（`390x844`）双视口下验证默认模型预选、分析统计与动作列表渲染、纯文本 `promptPreview`、勾选执行、审计区展示、撤销闭环，且零 `pageerror`、零非预期 4xx/5xx。
