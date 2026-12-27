# Managed Agent 接入 ACP v1

[English](2026-12-01-managed-agent-acp-v1.md) | [简体中文](2026-12-01-managed-agent-acp-v1.zh-CN.md)

2026-12-01 设计，基于 `3775ba447bb`；2026-12-02 升级为无状态多副本方案 A1（无需粘性会话，不强依赖 Redis 或 RocketMQ LiteTopic）：新增 3 张轻量 SQL 传输状态表、基于 MA 持久事件序号的跨节点 `Last-Event-ID` 续传、`session/load` 后接管活跃 Turn 与待处理审批、Managed 网关 `/acp` 透传，以及真实 Hosted Harness 与多副本端到端验证。第 5 节的后续能力仍在本期范围之外。

## 1. 范围

在 Java Managed Agent（MA）服务上增加 ACP v1 Agent 入口，让 WebShell 可以创建 Session、运行 Turn、回答工具审批、取消执行和回放历史。消息使用 ACP v1 JSON-RPC，MA 参考远程传输草案实现 HTTP/SSE。ACP v1 规范定义的标准传输是 `stdio`。只支持 `stdio` 的客户端需要经传输适配器访问 HTTP 入口。 [ACP v1 传输](https://agentclientprotocol.com/protocol/v1/transports) · [远程传输草案](https://agentclientprotocol.com/rfds/streamable-http-websocket-transport)

ACP 入口调用现有 MA 应用服务。Session、Turn、Action 和已提交的公开投影继续作为唯一权威执行事实；仅新增 3 张带数据库时钟 TTL 的轻量表（`ma_acp_connection`、`ma_acp_session_binding`、`ma_acp_control_request`）保存 ACP 传输连接元数据、流租约、在途 Prompt RPC 关联以及低频控制请求（`session/new`、`session/load`），使任意 MA 副本都能无状态处理任意 `POST`、`GET` 或 `DELETE` 请求，无需网关粘性路由。原有 REST 和 WebShell 路由保持可用。首版覆盖文本 Prompt 和工具权限 Action。可选 ACP 能力在对应行为完整后才声明。 [MA 公开 Controller](../../packages/managed-agent-server/server/src/main/java/com/alibaba/qwen/code/managedagent/api/PublicAgentController.java) · [MA Action 服务](../../packages/managed-agent-server/control-plane/src/main/java/com/alibaba/qwen/code/managedagent/session/ManagedActionService.java)

## 2. ACP 消息

- `initialize` 协商 `protocolVersion: 1`，返回已实现的能力。历史回放上线时声明 `loadSession: true`。在握手前由 HTTP 鉴权确定调用方身份。
- `session/new` 将虚拟 `cwd` `/workspaces/<workspaceId>[/relative]` 解析成已授权的 MA Workspace 及其相对目录。入口使用 `qwen.managed-agent.acp.agent-id` 配置，缺省为 `qwen-code`，再调用 `ManagedAgentService.createWorkspaceSession`。ACP 返回的 `sessionId` 就是 MA Session ID。文本输入通过后续 `session/prompt` 提交。首版接受空 `mcpServers` 数组，使用 Agent 管理的工具配置。非空 `mcpServers` 数组返回参数不受支持的错误。
- `session/prompt` 将 ACP 文本内容块转成 MA 文本输入并调用 `submitTurn`。提交前预留一个待处理项，记录请求 ID、MA 命令幂等键和受理后的 `turnId`。每个连接上的一个 Session 同时最多有一个待完成的 ACP Prompt。同一绑定上的第二个并发 Prompt 返回忙错误。跨客户端受理继续由 MA 服务负责。
- `session/update` 使用已授权的 MA 公开事件生成 `agent_message_chunk`、`agent_thought_chunk`、`tool_call` 和 `tool_call_update`。用稳定的 MA Item 标识映射 ACP `messageId` 和 `toolCallId`。首次工具调用先于状态更新和审批请求发送。客户端声明 `session.notices` 时，才将环境状态发送为实时 `notice`。
- `session/request_permission` 是 Agent 发给客户端的请求。收到 `requested` 状态的 `action.updated` 后，读取获准访问的 Action，并校验它归属于当前跟踪的 Turn。记录出站 RPC ID、Action ID、选项、两种修订号和答复幂等键。收到相同 ID 且包含合法 `optionId` 的 JSON-RPC 回复后，调用 `ManagedActionService.respond`。MA 应用决策后继续原 Turn。重复或迟到的回复按同一个待处理项核对，已结算的 Action 忽略后续回复。`cancelled` 结果关闭该待处理请求，Turn 仍活跃时走同一条 Turn 取消路径。首版启用只需权限 Action 的工具配置。若遇到尚未适配的结构化提问，明确报告错误并取消本连接发起的 Turn。
- `session/cancel` 是通知。通过本 HTTP 传输发送取消前，客户端先等待 Prompt POST 返回 HTTP `202`，确保服务端已经为该请求预留位置。定位本连接的待完成 Prompt 所提交的准确 Turn，调用 `cancelTurn`。如果 MA 还在受理 Turn，先记录取消，拿到 Turn ID 后再执行。结束该 Turn 上未处理的审批请求。MA 确认取消后，原 Prompt 返回 `stopReason: "cancelled"`。
- `session/load` 校验已存的 Workspace，按首屏游标的覆盖上限分页读取现有 Items 投影。跨页读取期间 Item 内容仍可能更新。按会话记录顺序把用户消息、Agent 消息、思考和已支持的工具状态回放为 `session/update`，回放结束再返回 load 结果。回放排除实时通知和审批请求。若该 Session 当前仍有活跃的 MA Turn（`accepted`、`running` 或 `cancelling`），`session/load` 会在绑定上记录首屏覆盖序号和活跃 Turn，并在结果中返回 `_meta.qwen.activeTurn: true`；客户端随后打开会话级 SSE 时，适配层从覆盖序号接管该 Turn 的实时事件流、为所有仍处于 `requested` 状态的权限 Action 发出 `session/request_permission`，并受理针对该 Turn 的审批回复与 `session/cancel`。

适配层从提交前记录的 MA 事件位置开始读，覆盖在受理期间已发出的事件。按顺序消费已提交的事件，使用准确的 `turnId` 过滤 Prompt 输出和终态。发送完前面的更新，再用原 `session/prompt` ID 回复一次。Turn 成功时映射已知的 ACP 停止原因，正常结束用 `end_turn`。Turn 失败时返回带有客户端可见信息的 JSON-RPC 错误。 [ACP Prompt 生命周期](https://agentclientprotocol.com/protocol/v1/prompt-turn) · [ACP 工具调用](https://agentclientprotocol.com/protocol/v1/tool-calls) · [ACP Session Setup](https://agentclientprotocol.com/protocol/v1/session-setup)

下面是同一个 Turn 中的部分消息。每行是一条独立的 JSON-RPC 消息。审批往返使用 `"p1"`。最后的回复使用原 Prompt 的 ID `3`。

```jsonl
{"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":"s1","prompt":[{"type":"text","text":"Show the current directory"}]}}
{"jsonrpc":"2.0","id":"p1","method":"session/request_permission","params":{"sessionId":"s1","toolCall":{"toolCallId":"call_1"},"options":[{"optionId":"allow","name":"Allow once","kind":"allow_once"},{"optionId":"deny","name":"Reject","kind":"reject_once"}]}}
{"jsonrpc":"2.0","id":"p1","result":{"outcome":{"outcome":"selected","optionId":"allow"}}}
{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}
```

## 3. HTTP/SSE 传输

- `POST /acp` 接收一条 UTF-8 JSON-RPC 消息。`initialize` 将连接 ID 的哈希写入 `ma_acp_connection` 并返回 `200`，带上结果及 `Acp-Connection-Id`。后续合法消息在 SQL 中校验连接与绑定并在持久化受理后返回 `202`，需要回复的 RPC 结果由当前持有对应 SSE 的任意副本推送。初始化后的请求携带 `Acp-Connection-Id`。实时 Prompt、取消通知或审批回复还携带 `Acp-Session-Id`，它必须与获授权的绑定、`params.sessionId`（若有）及该 RPC 已记录的 Session（若有）一致。客户端提交前先打开对应的回传流。
  - `session/prompt` 在 `ma_acp_session_binding` 上原子预留唯一在途 Prompt 槽位并写入独立的数据库时钟字段 `prompt_admitted_at`（不会被续租或重连覆盖），在返回 `202` 前完成 `submitTurn` 并通过 CAS 切入 `TRACKING` 状态记录 `(prompt_rpc_id_json, prompt_turn_id, prompt_key)`。若受理副本宕机或阻塞超过 `15 s`，活跃会话 SSE 写端基于 `prompt_admitted_at` 判定过期并将该槽位标错下发、解除后续阻塞；若慢速 `submitTurn` 随后在 `ADMITTING -> TRACKING` CAS 中失败，调用方会对孤儿 Turn 发起尽力取消。
  - 权限审批回复（`permission-<actionId>`）和 `session/cancel` 直接通过 MA 应用服务与 SQL 读取已授权 Action 或活跃 Turn，无需单机内存审批表即可在任意副本执行。
  - `session/new` 与 `session/load` 均先使用由 `(connection_hash, rpc_id_json)` 确定性派生的 `request_key` 占位 `PENDING` 状态 `ma_acp_control_request` 行，由 `(connection_hash, request_key)` 唯一约束跨副本原子拦截并发重试与已完成 RPC ID 的迟到复用（返回 `409`）。`session/new` 携带该确定性键创建 Session 后回填完成；`session/load` 由持有控制流 SSE 的副本直接分页读取 `listPublicItems` 推送历史帧，不把会话历史写入控制表。
- `GET /acp` 仅携带 `Acp-Connection-Id` 时开启连接级 SSE，同时携带两个 ID 时开启会话级 SSE。两类流均通过 SQL 单调递增的 `stream_gen` 与数据库时钟租约（`30 s` 租约每 `10 s` 续期）实现跨副本写端互斥：不带 `Last-Event-ID` 且租约未过期时返回 `409`，携带 `Last-Event-ID` 重连则通过 CAS 原子递增 `stream_gen` 平稳替换本机或跨副本的残留写端。
  - 会话级 SSE 的单调数字 `id:` 直接由 MA 持久 `ma_public_event` 序号确定性推导（`sequence * 100 + slot`：`[0..1]` 用于实时事件帧，`[2]` 用于 Turn 的终态回复，`[2..65]` 用于接管活跃 Turn 时通过持久化 `adopt_actions_json` 固定槽位补发的已有权限 Action，避免中段续传或外部答复导致丢帧或槽位漂移，`[66]` 用于接管 Turn 终态兜底，`[67..99]` 用于单事件步长内最多 33 次连续同步 Prompt 错误帧——新事件产生前的第 34 次及以后错误复用槽位 `99`，`ManagedAcpClient` 仍会正常分发——基准锚定到 `max(lastSentId / 100, eventCursor, stream_floor_seq)`，确保合成帧永不回退到 `Last-Event-ID` 以下，也永不溢出到 `(sequence + 1) * 100`），并复用 `SessionEventHub` + `EventTailPoller` 消费 `ma_public_event`（无需单机内存重放环形缓冲，也不强依赖 RocketMQ LiteTopic）。客户端带 `Last-Event-ID` 重连到任意副本均可直接从 SQL 续传；超出范围、回放游标过期（`ReplayCursorExpired`）或已终态关闭的流返回 `410`。
  - 控制级 SSE 按序消费 `ma_acp_control_request` 行并输出确定性数字 `id:`（`rowId * 1_000_000 + slot`，终态回复为 `rowId * 1_000_000 + 999_999`），对 `session/load` 直接从 `listPublicItems` 顺序回放历史后再发送最终回复，保持 v1 回放顺序在同一条流上。
  - **SQL 查询预算**：会话 SSE 每轮将写端存活检查与绑定读取合并为单次索引 JOIN 查询（`findActiveSessionBinding`）；活跃 Turn 通过 `SessionEventHub` / `EventTailPoller` 及时唤醒（兜底 `<= 200 ms`），而空闲（`IDLE`/`DONE`）会话流与空闲控制流采用指数退避直至 `500 ms`（每条空闲流约 4 QPS，相比退避前的 15–20 QPS 显著降低；同节点控制请求仍经进程内信号 `0 ms` 唤醒）。在典型并发规模下（单集群数百条活跃流），空闲保活负载约 1–2k 次/秒主键/索引点查，同时受租户级与全局连接上限（`128` / `1024`）严格约束。
- `DELETE /acp` 在任意副本将 SQL 中的 `closed_at` 置位并返回 `202`，各副本活跃 SSE 写端检测到关闭后立即断开、不进入宽限期。已受理的 Turn 和待处理的 Action 继续按现有 MA 生命周期处理。Managed 网关（独立网关 `qwen serve --managed-web-config` 挂载 `/acp`，双路径 `qwen serve --managed` 挂载 `/managed/acp` 以避免与本地 daemon 的 `/acp` 冲突）会对 `POST`/`GET`/`DELETE` 请求签名并透传 `Acp-Connection-Id`、`Acp-Session-Id` 与 `Last-Event-ID` 到 Java `/acp`，多副本部署不再需要粘性路由。

将入口注册为需要鉴权的公开路由，并将连接绑定到已认证的租户和用户。开启 SSE 与传输期间都要检查 Session 读权限。提交、取消和审批沿用 MA 的写授权。基于数据库时钟落实全局与租户级连接数上限、单连接 Session 数上限及过期清理。 [MA 公开路由规则](../../packages/managed-agent-server/control-plane/src/main/java/com/alibaba/qwen/code/managedagent/security/PublicSurface.java) · [MA 事件流](../../packages/managed-agent-server/control-plane/src/main/java/com/alibaba/qwen/code/managedagent/session/ManagedEventStreamService.java)

## 4. WebShell 和恢复

在 WebShell 的 Managed Provider 边界增加 ACP 对话适配。客户端在提交时显示待完成的消息，通过 `session/update` 更新内容，用 `session/request_permission` 展示审批选项，再根据原 RPC 结果结算消息。当前 Managed Provider 在受理时返回 `turnId` 和 `operationId`。ACP 对话适配用 Session 和 RPC ID 跟踪待完成的工作。试点期间，需要立即拿到 MA 操作受理结果的视图继续使用现有 Managed Provider。v1 流程用标准审批回复和 `initialize` 的结果完成审批及能力发现。 [当前 Managed Provider](../../packages/web-shell/client/components/managed/java-managed-agent-provider.ts#L1088)

开启试点时给 `ManagedAgentWebShell` 传入 `acpConversationCwd`、MA 的 `baseUrl` 和宿主已有的鉴权。使用同源网关或能按授权转发 ACP 请求头的 fetch。传入已有的 `sessionId` 会触发 `session/load`。没有 Session 时发送第一条 Prompt 会先触发 `session/new`，再执行 `session/prompt`。 [WebShell 入口](../../packages/web-shell/client/ManagedAgentWebShell.tsx)

如果 MA 撤回已发送的内容（`stream.reconciled`）、内部 MA 回放游标过期或读权限被撤销，服务端将受影响的会话绑定标记为终态关闭（`stream_closed_at`）并立即关闭会话级 SSE。遇到瞬时 SSE 断开或服务端副本切换时，`ManagedAcpClient` 会先携带 `Last-Event-ID` 原连接续传，使在途 `session/prompt` RPC 和待处理审批在同副本或任意其他 MA 副本上无缝继续。当原连接续传失败（`404`/`410` 或重试耗尽）时，WebShell 建立新连接并通过 `session/load` 重建对话。若已有 MA Turn 仍在运行或等待权限审批，在 `session/load` 后打开会话级 SSE 会接管该活跃 Turn、重发待处理的 `session/request_permission`、受理审批答复与 `session/cancel`，并在客户端声明 `session.notices` 时通过携带 `_meta.qwen.adoptedTurnSettled` 的 `notice` 通知 Turn 结算。已受理的执行和 Action 状态继续由 MA 管理。重连不会自动重发 Prompt，也不会把缺失的审批回复当作同意。 [MA 事件回放设计](2026-09-27-managed-agent-event-replay.zh-CN.md)

## 5. 实施和验收

1. 在 Java 公开 API 层基于无状态 SQL 表（`ma_acp_connection`、`ma_acp_session_binding`、`ma_acp_control_request`）实现 HTTP/SSE、标准握手、创建、Prompt、审批和取消。复用控制面的已提交事件读取与 `SessionEventHub` + `EventTailPoller`。在启用 WebShell Provider 前用原生 JSON-RPC 客户端与多副本集成测试验证。
2. 增加 `session/load` 和 WebShell 集成。验证多页对话在 load 回复前回放完成，且加载后可以发起新 Prompt。验证 SSE 断开、跨副本 `Last-Event-ID` 故障切换和 `stream.reconciled` 分别触发续传或全量历史重载，覆盖 Turn 已受理的场景。
3. 根据客户端需要扩展能力。优先评估的标准方法是 `session/list`、`session/resume`、`session/close`、`session/delete` 和 `session/set_config_option`。客户端声明支持时，将结构化提问映射到 ACP Elicitation。

验收用例发送一个会产生 Action 的 Prompt，回答服务端发出的 ACP 审批请求，确认同一个 MA Turn 继续执行，原 Prompt ID 上只有一次终态回复，且之前的更新已发出，同时只有一次 Action 决策生效。还要覆盖拒绝、等待审批时取消、受理后立即到达终态、重复及过期审批回复、仍有待处理 Action 时的重连与跨副本切换、跨用户及跨租户访问，以及现有 MA REST/SSE 兼容性。 [ACP Elicitation](https://agentclientprotocol.com/protocol/v1/elicitation) · [ACP 配置选项](https://agentclientprotocol.com/protocol/v1/session-config-options)
