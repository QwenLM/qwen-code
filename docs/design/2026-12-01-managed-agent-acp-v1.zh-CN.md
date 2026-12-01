# Managed Agent 接入 ACP v1

[English](2026-12-01-managed-agent-acp-v1.md) | [简体中文](2026-12-01-managed-agent-acp-v1.zh-CN.md)

2026-12-01 设计，基于 `3775ba447bb`。本次实现 Java 入口和按需启用的 WebShell 对话试点。多副本部署以及第 5 节的后续能力在试点范围之外。

## 1. 范围

在 Java Managed Agent（MA）服务上增加 ACP v1 Agent 入口，让 WebShell 可以创建 Session、运行 Turn、回答工具审批、取消执行和回放历史。消息使用 ACP v1 JSON-RPC，MA 参考远程传输草案实现 HTTP/SSE。ACP v1 规范定义的标准传输是 `stdio`。只支持 `stdio` 的客户端需要经传输适配器访问 HTTP 入口。 [ACP v1 传输](https://agentclientprotocol.com/protocol/v1/transports) · [远程传输草案](https://agentclientprotocol.com/rfds/streamable-http-websocket-transport)

ACP 入口调用现有 MA 应用服务。Session、Turn、Action 和已提交的公开投影记录执行事实。首版沿用现有数据结构，原有客户端继续使用 REST 和 WebShell 路由。首版覆盖文本 Prompt 和工具权限 Action。可选 ACP 能力在对应行为完整后才声明。 [MA 公开 Controller](../../packages/managed-agent-server/server/src/main/java/com/alibaba/qwen/code/managedagent/api/PublicAgentController.java) · [MA Action 服务](../../packages/managed-agent-server/control-plane/src/main/java/com/alibaba/qwen/code/managedagent/session/ManagedActionService.java)

## 2. ACP 消息

- `initialize` 协商 `protocolVersion: 1`，返回已实现的能力。历史回放上线时声明 `loadSession: true`。在握手前由 HTTP 鉴权确定调用方身份。
- `session/new` 将虚拟 `cwd` `/workspaces/<workspaceId>[/relative]` 解析成已授权的 MA Workspace 及其相对目录。入口使用 `qwen.managed-agent.acp.agent-id` 配置，缺省为 `qwen-code`，再调用 `ManagedAgentService.createWorkspaceSession`。ACP 返回的 `sessionId` 就是 MA Session ID。文本输入通过后续 `session/prompt` 提交。首版接受空 `mcpServers` 数组，使用 Agent 管理的工具配置。非空 `mcpServers` 数组返回参数不受支持的错误。
- `session/prompt` 将 ACP 文本内容块转成 MA 文本输入并调用 `submitTurn`。提交前预留一个待处理项，记录请求 ID、MA 命令幂等键和受理后的 `turnId`。每个连接上的一个 Session 同时最多有一个待完成的 ACP Prompt。同一绑定上的第二个并发 Prompt 返回忙错误。跨客户端受理继续由 MA 服务负责。
- `session/update` 使用已授权的 MA 公开事件生成 `agent_message_chunk`、`agent_thought_chunk`、`tool_call` 和 `tool_call_update`。用稳定的 MA Item 标识映射 ACP `messageId` 和 `toolCallId`。首次工具调用先于状态更新和审批请求发送。客户端声明 `session.notices` 时，才将环境状态发送为实时 `notice`。
- `session/request_permission` 是 Agent 发给客户端的请求。收到 `requested` 状态的 `action.updated` 后，读取获准访问的 Action，并校验它归属于当前跟踪的 Turn。记录出站 RPC ID、Action ID、选项、两种修订号和答复幂等键。收到相同 ID 且包含合法 `optionId` 的 JSON-RPC 回复后，调用 `ManagedActionService.respond`。MA 应用决策后继续原 Turn。重复或迟到的回复按同一个待处理项核对，已结算的 Action 忽略后续回复。`cancelled` 结果关闭该待处理请求，Turn 仍活跃时走同一条 Turn 取消路径。首版启用只需权限 Action 的工具配置。若遇到尚未适配的结构化提问，明确报告错误并取消本连接发起的 Turn。
- `session/cancel` 是通知。通过本 HTTP 传输发送取消前，客户端先等待 Prompt POST 返回 HTTP `202`，确保服务端已经为该请求预留位置。定位本连接的待完成 Prompt 所提交的准确 Turn，调用 `cancelTurn`。如果 MA 还在受理 Turn，先记录取消，拿到 Turn ID 后再执行。结束该 Turn 上未处理的审批请求。MA 确认取消后，原 Prompt 返回 `stopReason: "cancelled"`。
- `session/load` 校验已存的 Workspace，按首屏游标的覆盖上限分页读取现有 Items 投影。跨页读取期间 Item 内容仍可能更新。按会话记录顺序把用户消息、Agent 消息、思考和已支持的工具状态回放为 `session/update`，回放结束再返回 load 结果。回放排除实时通知和审批请求。加载历史不接管其他连接的活跃 Turn。

适配层从提交前记录的 MA 事件位置开始读，覆盖在受理期间已发出的事件。按顺序消费已提交的事件，使用准确的 `turnId` 过滤 Prompt 输出和终态。发送完前面的更新，再用原 `session/prompt` ID 回复一次。Turn 成功时映射已知的 ACP 停止原因，正常结束用 `end_turn`。Turn 失败时返回带有客户端可见信息的 JSON-RPC 错误。 [ACP Prompt 生命周期](https://agentclientprotocol.com/protocol/v1/prompt-turn) · [ACP 工具调用](https://agentclientprotocol.com/protocol/v1/tool-calls) · [ACP Session Setup](https://agentclientprotocol.com/protocol/v1/session-setup)

下面是同一个 Turn 中的部分消息。每行是一条独立的 JSON-RPC 消息。审批往返使用 `"p1"`。最后的回复使用原 Prompt 的 ID `3`。

```jsonl
{"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":"s1","prompt":[{"type":"text","text":"Show the current directory"}]}}
{"jsonrpc":"2.0","id":"p1","method":"session/request_permission","params":{"sessionId":"s1","toolCall":{"toolCallId":"call_1"},"options":[{"optionId":"allow","name":"Allow once","kind":"allow_once"},{"optionId":"deny","name":"Reject","kind":"reject_once"}]}}
{"jsonrpc":"2.0","id":"p1","result":{"outcome":{"outcome":"selected","optionId":"allow"}}}
{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}
```

## 3. HTTP/SSE 传输

- `POST /acp` 接收一条 UTF-8 JSON-RPC 消息。`initialize` 返回 `200`，带上结果及 `Acp-Connection-Id`。后续合法消息在传输层受理后返回 `202`，需要回复的 RPC 结果通过 SSE 发送。初始化后的请求携带 `Acp-Connection-Id`。实时 Prompt、取消通知或审批回复还携带 `Acp-Session-Id`，它必须与获授权的绑定、`params.sessionId`（若有）及该 RPC 已记录的 Session（若有）一致。客户端提交前先打开对应的回传流。
- `GET /acp` 仅携带 `Acp-Connection-Id` 时开启连接级 SSE，同时携带两个 ID 时开启会话级 SSE。`session/new` 的结果走连接级流。`session/load` 的完整回放和最终回复也按顺序走同一条连接级流。这两个请求成功后，客户端可以开启会话级流。MA 在传输层选择同一条流来保证 v1 的回放顺序。当前远程传输草案示例通过两条流发送 load 的回放和回复。
- `DELETE /acp` 返回 `202` 并释放连接和传输资源。已受理的 Turn 和待处理的 Action 继续按现有 MA 生命周期处理。试点使用单 MA 副本。多副本部署需要连接亲和或共享连接所有权，让 SSE 和回复 POST 能访问同一份待处理请求状态。

将入口注册为需要鉴权的公开路由，并将连接绑定到已认证的租户和用户。开启 SSE 与传输期间都要检查 Session 读权限。提交、取消和审批沿用 MA 的写授权。限制连接数、待处理请求数和出站队列大小，连接到期时回收传输状态。 [MA 公开路由规则](../../packages/managed-agent-server/control-plane/src/main/java/com/alibaba/qwen/code/managedagent/security/PublicSurface.java) · [MA 事件流](../../packages/managed-agent-server/control-plane/src/main/java/com/alibaba/qwen/code/managedagent/session/ManagedEventStreamService.java)

## 4. WebShell 和恢复

在 WebShell 的 Managed Provider 边界增加 ACP 对话适配。客户端在提交时显示待完成的消息，通过 `session/update` 更新内容，用 `session/request_permission` 展示审批选项，再根据原 RPC 结果结算消息。当前 Managed Provider 在受理时返回 `turnId` 和 `operationId`。ACP 对话适配用 Session 和 RPC ID 跟踪待完成的工作。试点期间，需要立即拿到 MA 操作受理结果的视图继续使用现有 Managed Provider。v1 流程用标准审批回复和 `initialize` 的结果完成审批及能力发现。 [当前 Managed Provider](../../packages/web-shell/client/components/managed/java-managed-agent-provider.ts#L1088)

开启试点时给 `ManagedAgentWebShell` 传入 `acpConversationCwd`、MA 的 `baseUrl` 和宿主已有的鉴权。使用同源网关或能按授权转发 ACP 请求头的 fetch。传入已有的 `sessionId` 会触发 `session/load`。没有 Session 时发送第一条 Prompt 会先触发 `session/new`，再执行 `session/prompt`。 [WebShell 入口](../../packages/web-shell/client/ManagedAgentWebShell.tsx)

如果 MA 撤回已发送的内容（`stream.reconciled`），或内部 MA 回放游标过期，服务端关闭受影响的会话级 SSE。WebShell 将断开的实时视图标为失效，建立新连接，通过 `session/load` 重建对话。已受理的执行和 Action 状态继续由 MA 管理。重连不会自动重发 Prompt，也不会把缺失的审批回复当作同意。试点期间，断线后仍待答复的 Action 可以通过现有 MA 审批界面继续处理。新连接无缝接管运行中的 ACP 请求或审批属于后续工作。 [MA 事件回放设计](2026-09-27-managed-agent-event-replay.zh-CN.md)

## 5. 实施和验收

1. 在 Java 公开 API 层实现 HTTP/SSE、标准握手、创建、Prompt、审批和取消。复用控制面的已提交事件读取。在启用 WebShell Provider 前用原生 JSON-RPC 客户端验证。
2. 增加 `session/load` 和 WebShell 集成。验证多页对话在 load 回复前回放完成，且加载后可以发起新 Prompt。验证 SSE 断开和 `stream.reconciled` 都会重新加载历史，覆盖 Turn 已受理的场景。
3. 根据客户端需要扩展能力。优先评估的标准方法是 `session/list`、`session/resume`、`session/close`、`session/delete` 和 `session/set_config_option`。客户端声明支持时，将结构化提问映射到 ACP Elicitation。生产放量前验证多副本连接路由和断线行为。

验收用例发送一个会产生 Action 的 Prompt，回答服务端发出的 ACP 审批请求，确认同一个 MA Turn 继续执行，原 Prompt ID 上只有一次终态回复，且之前的更新已发出，同时只有一次 Action 决策生效。还要覆盖拒绝、等待审批时取消、受理后立即到达终态、重复及过期审批回复、仍有待处理 Action 时重连、跨用户及跨租户访问，以及现有 MA REST/SSE 兼容性。 [ACP Elicitation](https://agentclientprotocol.com/protocol/v1/elicitation) · [ACP 配置选项](https://agentclientprotocol.com/protocol/v1/session-config-options)
