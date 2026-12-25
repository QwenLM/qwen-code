# Managed Agent ACP 与 Daemon 对齐设计（P0）

[English](2026-12-07-managed-agent-acp-p0-alignment.md) | [简体中文](2026-12-07-managed-agent-acp-p0-alignment.zh-CN.md)

跟踪 Issue：[QwenLM/qwen-code#19386](https://github.com/QwenLM/qwen-code/issues/19386) · 基础设计：[Managed Agent ACP v1](2026-12-01-managed-agent-acp-v1.zh-CN.md)

## 1. 背景与范围

Managed Agent Server 的 `/acp` 接口目前仅实现了最初的 v1 最小子集（`initialize`、`session/new`、`session/load`、纯文本 `session/prompt`、仅通知形态的 `session/cancel`，以及仅限 `permission` Action 的 `session/request_permission`）。而 Daemon 的 `/acp`（`packages/cli/src/serve/acp-http/`）已支持完整的标准 ACP 生命周期/配置方法、多模态输入、更丰富的 `session/update` 通知以及结构化提问（`AskUserQuestion`）。

P0 在保持无状态多副本 SQL 架构和既有租户/Actor/Workspace 授权边界不变的前提下，优先补齐 Managed Agent Server 底层控制面服务已具备的标准 ACP 协议能力。

### 本期范围（P0）

1. **握手能力声明（`initialize`）**：广告 `loadSession: true`、`configOptions: true`、`promptCapabilities: { image: true, embeddedContext: true }`、`sessionCapabilities: { list: {}, resume: {} }`。
2. **标准 ACP 方法**：
   - 控制流路由：`authenticate`、`session/list`、`session/resume`、`session/close`（在原有 `session/new`、`session/load` 基础上新增）。
   - 会话流路由：`session/set_config_option`（`model`、`mode`）、`session/set_mode`、`session/set_model`，以及请求形态的 `session/cancel`（在原有 `session/prompt` 和通知形态 `session/cancel` 基础上新增）。
   - `session/new` 支持可选的 `approvalMode`、`modelId`；`session/new`、`session/load`、`session/resume` 在可查询时返回 `configOptions`、`models`、`modes`。
3. **多模态 `session/prompt` 内容块**：在 `text` -> `input_text` 基础上，映射 ACP `image` -> MA `input_image`、文本 `resource` -> MA `input_file`，复用 MA 的 `ManagedInputAttachments` 校验。
4. **增强 `session/update` 通知**：
   - `tool_call` / `tool_call_update`：补充推导出的 ACP `kind`、更新后的 `title`、`_meta.toolName`，以及来自 `item.tool_result.updated` 的安全文本预览（`result.preview.text`）。严格保留 `HarnessEventProjector` 的白名单策略，不泄露私有原始工具输出。
   - `plan`：当 `item.tool_call.updated` 或回放的 `tool_call` Item 携带已提交的 `todoSnapshot` 时，发出 ACP `plan` 更新。
   - 会话级 `ma_public_event`（`turnId == null`，即使会话空闲也在 Session SSE 流上推送）：`session.model.changed` -> `config_option_update`，`session.approval.changed` -> `current_mode_update` + `config_option_update`，`session.updated`（标题更新）-> `session_info_update`。
5. **结构化提问（`kind = "question"` Action）与审批元数据**：
   - 在 `session/request_permission` 上补充 `_meta.qwen.requestId`，并保留 `allow_once` / `allow_always` / `reject_once` / `reject_always` 选项类型。
   - 将带非空 `questions` 数组的 `kind = "question"` Action 通过与 Daemon 兼容的 `session/request_permission` 下发（`toolCall._meta.qwenInteractionKind = "user_question"`、`toolCall._meta.qwenQuestions`、`proceed_once`/`cancel` 选项），不再直接取消 Turn 并报 `409 acp_action_unsupported`。
   - 兼容 Daemon 的 `Record<string, string>` 映射格式和 MA 的结构化 `[{ questionId, optionIds?, text? }]` 数组格式答案，并调用 `ManagedActionService.respond` 提交。

### 非本期范围（留待 P1 / P2）

- P1：HTTP 参数/状态错误统一返回 JSON-RPC 2.0 信封、pre-attach 缓冲、`/acp` WebSocket 升级、`session/permission` 辅助 RPC，以及依赖 MA 公开投影能力的 `usage_update` / `available_commands_update`。
- P2：`_qwen/*` 厂商扩展方法、WebSocket Client-MCP 复用以及 WebShell `ManagedAcpConversation` UI 开关放开。

## 2. 架构与存储变更

### 2.1 在 `V1__managed_schema.sql` 中原地扩展 `ma_acp_control_request`

遵循 `packages/managed-agent-server/AGENTS.md`，在首个正式版发布前原地维护 V1 基线，不新增第四张表，而是将 `ma_acp_control_request` 通用化以同时承载控制流和会话流的非 Prompt RPC：

- 新增 `stream_scope VARCHAR(16) NOT NULL DEFAULT 'CONTROL'`（`CHECK` 约束为 `'CONTROL'` 或 `'SESSION'`）。
- 新增可空列 `emitted_event_id BIGINT UNSIGNED`，用于固定 `SESSION` 作用域回复在会话流上的确定性 SSE `id:`，确保跨副本 `Last-Event-ID` 断线重连不丢帧、不重复。
- 将 `workspace_id` 与 `cwd_relative` 改为可空（`authenticate`、`session/list`、`session/close` 及会话配置/取消 RPC 无需工作区路径）。
- 扩展 `ck_ma_acp_control_request_method` 允许 `authenticate`、`session/new`、`session/load`、`session/resume`、`session/list`、`session/close`、`session/cancel`、`session/set_config_option`、`session/set_mode`、`session/set_model`。
- 新增索引 `idx_ma_acp_control_request_session (connection_hash, stream_scope, session_id, id)` 支持会话流按需读取。

### 2.2 流路由与确定性 SSE ID 分配

- **控制流（`GET /acp` 仅带 `Acp-Connection-Id`）**：按 `id` 顺序消费 `stream_scope = 'CONTROL'` 记录，沿用 `row.id * 1_000_000 + slot`（终态回复位于 `+ 999_999`）。
- **会话流（`GET /acp` 同时带 `Acp-Connection-Id` 与 `Acp-Session-Id`）**：
  - 公开事件（`ma_public_event`）占用 `sequence * 100 + slot`：`slot 0` 为主帧（文本/思考/工具调用/模式更新/配置更新/标题更新；Prompt 终态回复使用 `slot 2`），`slot 1` 为同一事件伴随的次帧（首次 `tool_call` 后的 `session/request_permission`、`todo_write` 后的 `plan`，或 `current_mode_update` 后的 `config_option_update`）。
  - 接管活跃 Turn 的既有待决 Action 占用 `[2..65]`；接管终态兜底帧占用 `[66]`。
  - 会话流合成 RPC 回复（Prompt 同步错误及 `stream_scope = 'SESSION'` 的 `session/set_config_option`、`session/set_mode`、`session/set_model`、请求形态 `session/cancel`）在 `max(lastSentId / 100, eventCursor, streamFloorSeq) * 100` 的 `[67..99]` 槽位中严格递增分配，并对 `emitted_event_id` 施加唯一性守卫；若在下一条已提交事件推进 `eventCursor` 之前累积超过 33 条合成帧，则 fail-closed 关闭会话流而不发出碰撞 ID（客户端可通过 `session/resume` 恢复）。
  - `SESSION` 记录通过 CAS 持久化 `emitted_event_id` 后，携带 `Last-Event-ID` 重连会按序补发 `emitted_event_id > lastSentId` 的记录；关闭或重开会话绑定时会回收该会话的 `SESSION` 记录，避免已关闭会话耗尽共享的 `MAX_CONTROL_REQUESTS = 256` 配额。
  - 由于 `SESSION` 请求存放在 `ma_acp_control_request` 而非 `ma_acp_session_binding.prompt_*` 单槽位，配置/模式/模型切换及请求形态取消不会与运行中的 `session/prompt` 冲突，并继续遵循 `AgentSessionPolicies` 的在线切换规则。

## 3. 方法与协议映射细节

### 3.1 模式与模型映射（`configOptions`、`modes`、`models`）

- MA 将 `approvalMode`（`default`、`auto`、`auto-edit`、`yolo`）与 `planMode`（布尔值）分开存储。
- ACP 统一暴露 `mode` 配置项（`category: "mode"`）：
  - 当 `planMode == true` 时当前 ACP 模式为 `"plan"`，否则为 `approvalMode`。
  - 当 `planModeSupported == true` 时可选列表前置 `"plan"`，其后为 `availableApprovalModes`。
  - 设置为 `"plan"` 时调用 `changeWebShellSessionApproval(..., currentApprovalMode, expectedRevision, Boolean.TRUE)`。
  - 设置为 `default`/`auto`/`auto-edit`/`yolo` 时调用 `changeWebShellSessionApproval(..., mode, expectedRevision, currentPlanMode ? Boolean.FALSE : null)`；当原本就不处于 Plan 模式时传入 `null`，以保留运行中 Turn 的在线审批切换能力（`AgentSessionPolicies.requirePolicyChange`）。
- 仅当 `approval.supported() == true` 时暴露 `mode` 配置项，仅当 `models.supported() == true` 时从 `queryWebShellSessionModels` 暴露 `model` 配置项（未选择模型时不伪造目录首项作为 `currentValue`/`currentModelId`），通过 `changeWebShellSessionModel(..., modelId, expectedRevision)` 切换。
- `session/new`、`session/load`、`session/resume` 在会话支持且可查询时附带 `configOptions`、`models`（`{ currentModelId?, availableModels: [{ id }] }`）及 `modes`（`{ currentModeId, availableModes: [{ id }] }`）。

### 3.2 `session/list`、`session/resume` 与 `session/close`

- `session/list`：校验可选参数 `cwd`（`/workspaces/<workspaceId>[/rel]`）、`cursor`、`archiveState`（`active`/`archived`/`all`）、`titleQuery` 与 `_meta.size`（`1..100`，默认 `20`），调用 `ManagedAgentService.listPublicSessions`。携带 `cwd` 过滤时单次最多扫描 4 页底层分页（因此 `sessions` 为空但 `nextCursor` 非空时客户端应继续翻页）。返回含 ISO-8601 时间戳的 `{ sessions: [{ sessionId, cwd, workspaceCwd, title?, displayName?, createdAt, updatedAt, hasActivePrompt, isArchived }], nextCursor? }`。
- `session/resume`：校验 `sessionId`、`cwd`、`mcpServers: []`，验证会话可读性与工作区匹配，不调用 `listPublicItems` 回放历史，直接从当前 `lastEventId` 绑定并接管活跃 Turn，返回 `{ sessionId, configOptions?, models?, modes?, _meta?: { qwen: { activeTurn: true } } }`。
- `session/close`：校验 `sessionId` 已绑定到当前连接，使用控制请求确定性 `requestKey` 调用 `SessionLifecycleService.admitPublic(..., OperationKind.CLOSE)`，并在 SQL 中将对应绑定标记为终态关闭，促使任意副本上的会话流退出，回复 `{}`。

### 3.3 多模态 `session/prompt`

- `text`：`{ type: "text", text }` -> `InputBlock("input_text", text)`。
- `image`：`{ type: "image", data, mimeType }` -> `InputBlock("input_image", null, mimeType, data, null)`。
- `resource`：`{ type: "resource", resource: { uri, text, mimeType? } }` -> `InputBlock("input_file", text, mimeType ?? "text/plain", null, derivedName)`（`derivedName` 取自解码后的 URI 末段清洗文件名，空值或 opaque URI 默认 `"context.txt"`）。说明：`embeddedContext: true` 覆盖 `ManagedInputAttachments` 支持的文本资源，二进制 blob 资源仍返回 `400`。
- 大小限制、UTF-8/NUL 检查、MIME 白名单及图片魔数校验全部继续由 `ManagedInputAttachments` 统一执行。

### 3.4 基于 `session/request_permission` 的 `question` Action

- 当 `requested` 状态的 Action 满足 `kind == "permission"`，或 `kind == "question"` 且包含非空 `questions` 数组时，由 ACP 下发。
- `ManagedAcpFrames.permission` 统一附带 `_meta.qwen.requestId = actionId`；对于 `"question"`，填充 `toolCall._meta.qwenInteractionKind = "user_question"`、`toolCall._meta.qwenQuestions`（含 `id`、源数据携带时透传的可选 `header`、`question`、`multiSelect`、`options: [{ id, label, description }]`），选项为 `proceed_once`（`Submit`/`allow_once`）与 `cancel`（`Cancel`/`reject_once`）。
- 收到客户端回复时：
  - `error`、`outcome: "cancelled"` 或 `optionId: "cancel"` 走与权限取消一致的 Turn 取消路径。
  - `outcome: "selected"` 且 `optionId: "proceed_once"` 时读取 `result.answers`：数组形态（支持 `questionId`/`optionIds` 及 `question_id`/`option_ids` snake_case 别名）直接透传给 `ManagedActionService.respond(..., "question", ...)`；Daemon 键值映射形态（优先按 0-based `answerKey` 索引、回退 `questionId`/`prompt`，并支持含逗号多选标签匹配）转换为规范的 `[{ questionId, optionIds?, text? }]` 后提交。
- 跨副本去重复用 `prompt_answered_actions_json` CAS，若 `actions.respond` 拒绝则回滚已答记录。

## 4. 风险与约束

- **授权与租户隔离**：所有新增方法均受当前连接绑定的 `TenantContext`（`tenantId`、`actorId`）约束；`session/close` 与 `session/set_*` 额外校验连接级会话绑定。
- **公开事件脱敏边界**：不放宽 `HarnessEventProjector`；`tool_call_update.content` 仅使用 `item.tool_result.updated` 已公开的安全预览文本。
- **向后兼容**：保留既有 v1 调用契约与 `ManagedAcpStore.reserveControlPending` 6 参重载。
- **多副本无状态**：控制流与会话流新增 RPC 回复均持久化在 `ma_acp_control_request`，不依赖粘性路由。

## 5. 验证计划与验收标准

- 在 `ManagedAcpStoreTest` 中补充 `stream_scope`（`CONTROL` / `SESSION`）、`emitted_event_id` CAS 分配、已投递会话请求清理及 `closeSessionBinding` 单测。
- 在 `ManagedAgentAcpIntegrationTest` 中覆盖：
  - `initialize` 新增能力声明（`configOptions`、`promptCapabilities`、`sessionCapabilities`）。
  - `authenticate`、`session/list`（含 `cwd` 过滤与分页）、`session/resume`（跳过回放并接管活跃 Turn）与 `session/close`。
  - `session/set_config_option`（`model` 与含 `"plan"` 切换的 `mode`）、`session/set_mode`、`session/set_model`、请求形态 `session/cancel` 及 `Last-Event-ID` 断点续传。
  - 多模态 `session/prompt`（`text`、`image`、`resource`）与不支持块的拒绝路径。
  - 增强后的 `session/update`：`tool_call`/`tool_call_update`（`kind`、`title`、`_meta.toolName`、`item.tool_result.updated` 预览）、`plan`（实时与回放 `todoSnapshot`）、`config_option_update`、`current_mode_update`、`session_info_update`。
  - `question` Action 的实时下发、Turn 接管、Daemon 映射与 MA 数组双形态应答及取消。
- 执行 `ManagedSchemaTest`、`ManagedSchemaTimeContractTest`、`ManagedAcpStoreTest`、`ManagedAgentAcpIntegrationTest`、`ManagedAgentAcpMultiNodeTest`、`ManagedAgentApiContractTest`、`SurfaceRegistryGateTest` 与 `checkstyle:check`。
- 真实 MySQL（`ManagedAcpStoreMySqlIT`）和真实 Hosted Harness（`HostedAcpIT`）在本地无可用 MySQL 环境或超出本地预算时记录为 CI 待跑门禁。
