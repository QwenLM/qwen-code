# 会话外部记录 HTTP API（`POST /session/:id/external-records`）

[English](2026-12-15-session-external-records-http-api.md) | [简体中文](2026-12-15-session-external-records-http-api.zh-CN.md)

- **状态**：已实现（Phase 1）
- **日期**：2026-12-15
- **关联 Issue**：#20768

## 问题陈述

当宿主平台或多租户系统跨账号/信任边界编排远程 Agent 对话轮次时，`qwen serve` 此前没有公开的 HTTP 接口将这些外部编排的轮次持久化到调用方会话的原生 JSONL 记录（`projects/<project>/chats/<sessionId>.jsonl`）中。宿主被迫在工作区外维护 sidecar 文件，导致与 JSONL 备份、会话导入导出、全文检索、遥测/延迟追踪视图以及主模型跨轮次上下文连续性割裂。

`qwen-code` 内部已具备原生持久化、回放和上下文注入原语（`Session.appendExternalRecord`、`ChatRecordingService.recordExternalAgentRecordStrict`、`SESSION_EXTERNAL_RECORD_EXT_METHOD`、`createAgentRecordTranscriptUpdate` 以及 XML 信封格式化函数），但此前仅限内部调用或受 `experimental.agentCollaboration` 门控。

## 目标与范围边界

### Phase 1（本次变更）

1. 在 `qwen serve` 上公开 `POST /session/:id/external-records`，复用标准会话变更鉴权与归属边界，且不依赖 `experimental.agentCollaboration`。
2. 仅在服务端基于校验并净化后的结构化字段生成 `modelText`（拒绝客户端直接传入原始 `modelText`），并支持可选的 `includeInModelContext?: boolean`（默认 `true`）。
3. 扩展外部记录契约与 `createAgentRecordTranscriptUpdate` 回放/SSE 投影，支持有界的远程目标/续接绑定元数据（`remoteTarget`）、耗时/用量遥测（`startedAt`、`endedAt`、`durationMs`、`usage`）、`nativeSessionId`、`triggerRecordId`、`recordKey`、`recordId` 以及 `'indeterminate'` 终态。
4. 支持首条记录为用户发起 `agent_mention` 的全新会话：正常创建 `.jsonl` 文件、生成 prompt 标题 sidecar、触发会话目录失效，并在 `SessionService.extractFirstPromptFromRecords` 无普通用户消息时回退至 `payload.displayText`。
5. 在现有会话生命周期闸门下安全处理磁盘上的冷/未加载会话（绝不回退到主工作区运行时），并保持轮次中延迟写入（`deferred: true`）在落盘刷出时通过 SSE 携带 `recordKey` 与 `recordId`。
6. 在 `/capabilities` 中声明 `session_external_records`，并保持托管会话的显式拒绝行为（`400 managed_session_unsupported`）。

### 非目标（推迟至 Phase 2）

- 跨账号 `daemon-link` v2 传输层、网关代理、可刷新凭证、按调用方隔离归属、轮次中流式增量或 `POST /session/:id/sub-sessions` 的 `deliveryMode` 选项。
- 托管会话 sink 对 `agent_mention` / `agent_message` 的映射。

## 方案设计

### 1. HTTP 路由与归属边界

- **端点**：`POST /session/:id/external-records`
- **鉴权与信任**：全局 daemon Bearer 鉴权 + `mutate({ strict: true })` + 显式工作区信任检查（要求 `runtime.trusted === true`，未信任工作区返回 `403 untrusted_workspace`），不依赖 `experimental.agentCollaboration`。
- **归属作用域**：优先解析在线会话归属（`workspaceRegistry.resolveLiveSessionOwner`），冷会话时扫描已注册的活跃工作区磁盘记录。
  - 会话不存在 -> `404 session_not_found`（绝不回退到主运行时）。
  - 会话已归档 -> `409 session_archived`。
  - 跨工作区归属歧义 -> `500 ambiguous_session_owner`。
  - 运行时不可用/排空/切换/阻塞 -> `503 workspace_runtime_unavailable`。
- **冷会话恢复**：当在磁盘上找到唯一活跃持久化会话时，在 `runOwnerActivity` 与 `archiveCoordinator.runSharedMany([sessionId], ...)` 内通过 `standaloneSessionService.resume`（内部对话运行时）或 `bridge.resumeSession`（工作区运行时）恢复会话，再调用 `bridge.appendExternalRecord`。若在线会话在查询与写入之间被空闲回收（`SessionNotFoundError`），验证其在同一运行时仍为活跃持久化会话后恢复并重试一次。
- **状态码**：
  - `201 Created`：立即落盘（`created: true`）。
  - `200 OK`：相同 `recordKey` 的幂等重放（`created: false`）。
  - `202 Accepted`：主模型轮次进行中而延迟写入（`deferred: true`、`recordId: ""`）。
  - `400 Bad Request`：载荷非法、传入原始 `modelText`（`raw_model_text_not_allowed`）或托管会话拒绝（`managed_session_unsupported`）。

### 2. Schema、校验与服务端信封格式化

- `SessionAgentRunStatus` / `SessionAgentTerminalStatus` 新增 `'indeterminate'`（在 A2A 中映射为 `TASK_STATE_FAILED`）。
- `AgentMentionRecordPayload` 新增可选有界 `remoteTarget`（`{ targetKey, displayName, remoteSessionId?, remotePromptId?, workspaceCwd?, instanceLabel? }`）与 `includeInModelContext?: boolean`。
- `AgentMessageRecordPayload` 新增可选 `startedAt`、`endedAt`、`durationMs`、`usage`（`{ inputTokens?, outputTokens?, totalTokens?, thoughtTokens?, cachedReadTokens? }`）与 `includeInModelContext?: boolean`。
- HTTP 边界拒绝原始 `modelText`，服务端通过 `formatAgentMentionModelText` / `formatAgentMessageModelText` 生成并通过 `parseSessionExternalRecordParams` 统一校验所有字段边界。
- 当 `includeInModelContext === false` 时，`Session.appendExternalRecord` 跳过 `pendingExternalAgentContext`，`session-api-history.ts` 在恢复/重载重建 API 历史时同样跳过该记录。

### 3. 首轮会话目录与标题支持

- `ChatRecordingService.appendRecordStrict` 支持 `projectPromptTitle`，`recordExternalAgentRecordStrict` 对用户发起的 `agent_mention`（`author === undefined`）启用该选项，写入 `prompt` 标题 sidecar，使原生目录扫描器与 JS 回退路径均可展示非空预览。
- `SessionService.extractFirstPromptFromRecords` 仍优先普通无 subtype 的用户记录，仅在尚无普通用户记录时回退到首条用户发起 `agent_mention` 的 `displayText`。
- `bridge.appendExternalRecord` 与 HTTP 路由在新建记录落盘后触发 `markSessionCatalogChanged()`。

### 4. 延迟写入持久性与回放一致性

- `createAgentRecordTranscriptUpdate` 接受 `recordKey?: string`，在实时 SSE 推送（`Session.ts`）与 `/transcript` 回放（`transcript-replay.ts`）中一致投影 `recordId`、`recordKey`、`remoteTarget`、`nativeSessionId`、`triggerRecordId`、`startedAt`、`endedAt`、`durationMs`、`usage` 与 `includeInModelContext`，并同步镜像至 `@qwen-code/sdk-protocol`（`parseQwenAgentMessageMeta`）。

## 风险与权衡

- **未信任工作区策略**：因外部记录写入会话持久化存储并可进入主模型下一轮上下文，路由强制要求 `runtime.trusted === true`（包含主工作区）与 `mutate({ strict: true })`。
- **冷会话恢复存活期**：通过 `bridge.resumeSession` 恢复的冷会话沿用 daemon 标准空闲回收器清理（与 `session-agents.ts` 一致），避免宿主在短时间内先后写入 `agent_mention` 和 `agent_message` 时重复冷启动子进程。
- **与 Phase 2 解耦**：Phase 1 仅负责记录持久化，不引入任何传输、链接或跨账号执行耦合，不会限制后续 `daemon-link` v2 演进。

## 验证计划与验收标准

- [x] `POST /session/:id/external-records` 在标准会话变更鉴权下接受幂等（`recordKey`）的 `agent_mention` 与 `agent_message` 写入，且不要求开启 `experimental.agentCollaboration`。
- [x] 记录直接持久化在 `projects/<project>/chats/<sessionId>.jsonl`，重载/恢复后保留，通过 `/transcript` 与实时 SSE 一致回放，在 `includeInModelContext !== false` 时注入主模型下一轮上下文（为 `false` 时不注入），且不额外触发主模型轮次。
- [x] 首条记录为用户发起 `agent_mention` 的全新会话正常创建磁盘 JSONL 文件，在工作区会话列表中展示非空预览/标题，且可正常恢复。
- [x] 有界 `remoteTarget`（`agent_mention`）与耗时/用量/`indeterminate`（`agent_message`）字段均通过校验、持久化并在 `createAgentRecordTranscriptUpdate` 与 `parseQwenAgentMessageMeta` 中一致投影。
- [x] 轮次中延迟写入（`deferred: true`）保持工具调用邻接关系，刷出时通过 SSE 携带 `recordKey` 与 `recordId`，且磁盘冷会话可安全追加并在重试时不产生重复记录。
- [x] `/capabilities` 声明 `session_external_records`，托管会话拒绝行为（`managed_session_unsupported`）由测试显式覆盖。
