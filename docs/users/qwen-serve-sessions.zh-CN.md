# 会话与工作区

[English](./qwen-serve-sessions.md) | [简体中文](./qwen-serve-sessions.zh-CN.md)

本文介绍[守护进程](./qwen-serve.zh-CN.md)如何承载多个会话和工作区、客户端如何加载和恢复持久化会话、崩溃或重启后哪些内容会保留，以及如何在远程守护进程上登录模型提供商。

## 子会话深度

默认只有顶层会话可以调用 `create_sub_session`。若要让子会话在同一项目工作区内创建孙会话，请在 `~/.qwen/settings.json` 中设置 `"serve": { "maxSubSessionDepth": 2 }` 并重启 `qwen serve`。根会话为第 0 层。配置值必须是 1 到 100 的整数。项目设置不能改变此限制。守护进程无法在本地核实父链时会拒绝继续委派。现有并发限制仍然适用。Live 和独立会话仍限一层。

## 多会话与多工作区部署

多次传入 `--workspace`，即可在一个 `qwen serve` 进程中注册多个互不重叠的工作区。第一个路径为主工作区。每个已注册的工作区拥有各自隔离的运行时边界，而守护进程级的监听器、认证策略和会话总数上限是共享的。为了兼容，生产环境会尝试预热主 ACP 子进程，失败后在首次使用时重试；受信任的次要工作区按需启动自己的子进程，不受信任的次要工作区不会启动 ACP。请求可以通过规范化的 `cwd` 选择已注册的工作区；省略 `cwd` 的请求使用主工作区。每个用户或安全主体请使用一个守护进程；工作区信任是执行关卡，而不是访问控制列表（ACL）。

不受信任的次要工作区在 Web Shell 中显示为 `untrusted` 和 `read-only`。可以展开它查看持久化的会话清单，但目前还不能在 Web Shell 中选择或打开、恢复、用它创建会话，也不能完整导出。REST API 遵循现有的有界文件系统读取策略，同样公开它的持久化会话分组清单；在公布 `workspace_persisted_transcript` 时，还可以通过有界的工作区限定分页器读取它的活动持久化会话记录。向前读取和游标读取不会启动 ACP 子进程；对于实时会话，向后读取的第一页只会排空已经在运行的记录器，以刷出持久化记录的尾部。完整的工作区限定导出需要受信任的工作区和单独的 `workspace_session_export` 能力。在使用执行、变更或导出功能之前，请先信任该工作区并重启守护进程。不受信任的主工作区在 Web Shell 中仍处于禁用状态。

一个会话可以把工作交给另一个已注册的工作区。向 `create_sub_session` 传入目标的绝对路径或工作区 ID。指定调用方当前所在的工作区时，权限流程与省略选择器相同。显式指定的工作区在 Plan 模式下仍会被阻止。对于其他工作区，`default` 和 `auto-edit` 需要一次人工审批；确认界面会显示解析后的工作区路径和完整提示。`auto` 即使匹配到旧版的允许规则，也会使用它的分类器；`yolo` 则会自动批准该调用，但仍受现有豁免检查的约束。显式的询问规则和权限钩子仍可能要求确认。自动确认会记录当时的实时模式。AUTO 决定可以在审批流程中升级为 `yolo`，之后会带着 `requiresYolo` 转发；否则，记录下来的 AUTO 决定要求 `auto`。分派时，记录的模式必须仍然生效。如果该模式失效，或者切换到 `default` 或 `auto-edit`，则需要在新模式下重新决定。如果目标运行时在启动前发生变化，请重新请求审批。省略工作区时，现有的永久授权仍然适用。拒绝规则会作用于传入的选择器、注册路径和工作区 ID。子会话使用目标工作区的目录、`QWEN.md`、技能和设置。它的父会话是发起调用的会话。使用 `completion: "first-turn"` 时，调用方会等待第一轮的文本。使用 `completion: "sent"` 时，工具会在桥接分派提示后报告成功。此模式下的跨工作区调用需要启用聊天记录，并通过任务通知返回结果；如果目标运行时先停止，则返回取消。会话链接会在目标工作区中打开子会话。

两个工作区都必须受信任。未知或不受信任的选择器会返回可以指定的工作区列表。守护进程会读取两个实时会话的审批模式，并为子会话应用兼容的模式。以 `auto` 启动的目标接受处于 `auto` 或 `yolo` 的调用方。`auto` 调用方可以委托给以 `default` 或 `yolo` 启动的目标。`auto-edit` 目标会拒绝这种组合。如果任一会话的模式在启动期间发生变化，调用方可以在新模式下重试。只有顶层会话可以跨工作区、跨守护进程委派，或通过工具向已有会话追发消息。启动次数计入目标工作区的 `serve.maxConcurrentSubSessionsPerCaller` 和 `serve.maxConcurrentSubSessionsTotal`。目标在该轮结束时释放执行槽位。调用方所在的工作区使用它自己的 `serve.maxConcurrentSubSessionsTotal` 来限制尚未完成的远程 `sent` 调用。

使用 `completion: "sent"` 的启动会立即返回。如果子会话运行在另一个工作区，或者这次调用是向已有会话追发消息，工作结束时会通知调用方。使用 0.x CLI 的会话在自己的工作区里新建子会话时，可以设置 `notifyOnCompletion: true` 来接收通知。子会话完成、失败或被取消时，调用方会自行开始新的一轮，并收到结果。通知会等正在运行的一轮结束，每个子会话各占一轮。调用方需要启用聊天记录。等待审批或回答的子会话不会唤醒调用方，但 Web Shell 会在输入区上方显示它。如果守护进程重启时子会话仍在运行，调用方不会收到通知。

要向已有会话发送提示而不是新建会话，请把它的 ID 作为 `sessionId` 传入；如果它位于另一个工作区，还要同时传入 `workspace`。在同一个守护进程上，除调用方会话本身之外，任何活动会话都可以被指定，包括旁支任务、计划任务的运行以及在别处启动的会话。该会话保留自己的父会话和来源。如果守护进程已经关闭了该会话，它会被恢复，保留之前的上下文和名称，并在当前正在运行的轮次结束后收到提示。指定了工作区的后续消息需要经过与在该工作区新建会话相同的审批和模式检查。在调用方自己的工作区中，目标当前的模式必须已经兼容，并保持生效。使用 `consensus` 的工作区会拒绝工具发起的后续消息。每条以 `completion: "sent"` 发送的后续消息都会在提示入队后返回，在完成时回报结果（如果轮到它时检查不通过，则报告失败），并要求调用方启用聊天记录。`model`、`name` 和 `reasoningEffort` 仅用于新建会话，不能与 `sessionId` 同时使用。新建会话时，`reasoningEffort` 可覆盖本次启动继承或配置的思考强度。

对于已链接的守护进程，请向 `create_sub_session` 同时提供相同的 `daemon` 链接名、远程 `workspace`，以及首次启动时返回的完整 `sessionId`。目标会检查链接授权，并将调用方会话 ID 与子会话保存的父会话进行比对。它会验证授权，并依赖发送方守护进程来识别调用方。每条后续消息都有自己的任务 ID。两个守护进程都必须支持后续消息。较旧的目标仍然可以启动新会话，但被拒绝的后续消息绝不会转而启动替代会话。如果失去联系，请先检查远程会话，再重新发送。

先打开已关闭的工作树会话，等待其工作目录恢复后再发送后续消息。如果后续消息排队期间工作树发生变化，该消息可能会失败，可以重试。如果 `first-turn` 后续消息超时，它的提示可能仍在队列中或正在运行。超时结果包含已有的部分输出。

在 Web Shell 中，`first-turn` 启动会显示在调用方输入区上方的标签中。工具停止等待后，标签可能仍会保留。它会在该轮结束或 30 分钟观察时限到期时消失，而目标在时限之后仍可继续运行。目标等待输入期间，观察计时会暂停。点击标签可在侧边面板中打开目标。只有当目标工作区的权限策略允许该客户端投票时，才能在那里批准或回答。使用 `designated` 时，与发起提示的客户端绑定的请求只能由该客户端回答或批准。使用 `local-only` 时，审批和回答请求必须通过回环连接到达守护进程。在 `consensus` 下，请求发出后才加入的面板客户端不能批准该请求，也不能回答该问题。

在 Web Shell 中，使用 `/send [--workspace <name>] [--session-id <id>] <message>` 向本守护进程上的另一个会话发送消息。不带 `--workspace` 时，消息发往当前工作区。不带 `--session-id` 时，会新建一个会话。输入区会提示受信任的工作区及其会话。选择工作区即表示批准一次本地发送，目标保留自己的审批模式；你也可以在子会话的页面中发送。输入区上方的标签会在侧边面板中打开本地会话，并在该会话需要回答或审批时给出提示。

要发送到已链接的守护进程，请指定链接名，以及该守护进程上的工作区路径或 ID。要继续对话，请使用已链接守护进程返回的完整会话 ID。

```text
/send --daemon devbox --workspace "/work/my project" Summarize the failing tests
/send --daemon devbox --workspace "/work/my project" --session-id <id> Explain the first failure
```

远程守护进程会应用与链接工具调用相同的权限。只有在同一授权和同一调用方会话下创建的子会话才能接收后续消息。任务通过与远程守护进程的现有连接打开。目标为远程守护进程时，输入区不会提示本地工作区或会话。使用 `--daemon` 之前，请先升级 Web Shell 和发送方守护进程。旧版 Web Shell 可能会把该选项当作消息文本，并在本地发送。

对于这两种发送方式，当前打开的会话都需要启用聊天记录。它会显示发出的消息，并在目标完成时回报回复。

只读面板显示保存的 MCP 卡片输出或摘要。如果目标工作区使用 `consensus` 权限策略，请打开目标会话并在那里发送消息。

启用 Agent Collaboration 后，同一个标签还会统计托管 Host 上排队中和运行中的任务。选择一个任务，即可在当前对话中聚焦它的卡片。卡片显示进度，并允许你回答它待处理的审批。任务完成后会从标签中移除。

当你需要更小的故障或安全边界、独立的 bearer 令牌、配额、审计边界、操作系统级隔离或独立的资源监管时，请使用多个独立的守护进程。多工作区模式面向一个运维者托管多个仓库的场景，并不是多租户隔离边界。单个守护进程令牌可以授权该守护进程公开的所有受 bearer 保护的 API 路由，包括所有已注册工作区允许访问的只读清单。

> **附加会话时，先订阅再提交 `modelServiceId`。** 当客户端带着 `modelServiceId` 调用 `POST /session`，而该工作区已有一个运行着不同模型的会话时，守护进程会在内部调用 `setSessionModel`，但失败并不会以 HTTP 错误的形式传播（会话会继续使用当前模型运行）。可见的失败信号是会话 SSE 流上的 `model_switch_failed` 事件。如果你先调用 `POST /session`，之后才打开 `GET /session/:id/events`，就会错过失败事件，在不知情的情况下继续和错误的模型对话。请先打开 SSE 流，或者在订阅时传入 `Last-Event-ID: 0`，以重放环形缓冲区中最早的可用事件。

如需服务多个**用户或安全主体**（各自拥有独立的令牌、配额、审计日志、沙箱或进程故障边界），或者需要突破单个进程的上限（冷启动预算、FD 数量、RSS），请在外部编排器后面为每个主体启动一个守护进程。每个这样的守护进程仍然可以为该主体托管多个工作区。编排器（多租户 / OIDC / 配额 / 审计 / k8s）**不属于** qwen-code 项目的范围，设计思路请参阅 issue [#3803](https://github.com/QwenLM/qwen-code/issues/3803)「External Reference Architecture」。

## 加载和恢复持久化会话

守护进程通过 HTTP 公开 ACP 的 `session/load` 和恢复流程，另外还提供一个独立的只读会话记录分页器：

| 路由                                                    | 适用场景                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /session/:id/load`                                | 客户端本地**没有**已渲染的可用历史（冷重连、先选择再打开）。对于实时会话，守护进程会返回并注入当前有界的重放快照窗口；如果更早的重放已被丢弃，快照会以 `history_truncated` 开头。能力标签：`session_load`。                                                                    |
| `POST /session/:id/resume`                              | 客户端屏幕上已经有这些轮次，只需要取回守护进程端的句柄。模型上下文在智能体端恢复，不进行 UI 重放，SSE 流保持干净。能力标签：`session_resume`（`unstable_session_resume` 仍作为面向旧客户端的已弃用别名保留）。                                                                 |
| `GET /session/:id/transcript`                           | 客户端需要完整的活动持久化会话记录。它以游标分页返回不带 id 的重放帧，不会调用 `/load`、挂接客户端、填充实时 EventBus、创建实时会话，也不会改变实时重放窗口。能力标签：`session_transcript`。                                                                                  |
| `GET /workspaces/:workspace/session/:id/transcript`     | 客户端需要从选定的工作区读取活动持久化会话记录。读取器保持在守护进程本地；对于实时会话，向后读取的第一页会通过已在运行的记录器刷出持久化尾部，不会启动 ACP，也不会加载工作区设置。已注册的不受信任次要工作区可以使用这条只读路径。能力标签：`workspace_persisted_transcript`。 |
| `GET /workspaces/:workspace/session/:id/export`         | 客户端需要从选定的受信任工作区获取完整的 `html`、`md`、`json` 或 `jsonl` 附件。它读取活动持久化存储，不会启动 ACP，也不会回退到主工作区。能力标签：`workspace_session_export`。                                                                                                |
| `GET /workspaces/:workspace/session/:id/archive/export` | 客户端需要从选定受信任工作区的归档持久化存储中获取同样格式的附件。它不会取消归档、不会启动 ACP，也不会回退到活动会话或主工作区会话。能力标签：`workspace_archived_session_export`。                                                                                            |

对于加载和恢复，TypeScript SDK 在 `DaemonSessionClient` 上提供了静态工厂方法：

```ts
import { DaemonClient, DaemonSessionClient } from '@qwen-code/sdk';

const client = new DaemonClient({ baseUrl: 'http://127.0.0.1:4170' });

// Cold reconnect — daemon will replay the bounded snapshot window through SSE.
const session = await DaemonSessionClient.load(client, 'persisted-id');

// Or, if your UI already has the history, skip the replay:
// const session = await DaemonSessionClient.resume(client, 'persisted-id');

for await (const event of session.events()) {
  // First the replayed `session_update` frames (load only),
  // then live events.
}
```

调用对应路由之前，请先预检 `caps.features.session_load`、`caps.features.session_resume` 或 `caps.features.session_transcript`，旧版守护进程会返回 `404`。`unstable_session_resume` 仍作为已弃用的兼容别名公布。针对同一 id 的并发同类请求会被合并；跨操作的竞争（`load` 与 `resume` 竞争）以及调用方指定 id 的启动与恢复操作之间的竞争，会得到 `409 restore_in_progress` 和 `Retry-After: 5`。如果准备阶段就耗尽了 `limits.sessionRestoreTimeoutMs`，守护进程会返回可重试的 `504 session_restore_timeout`，其中包含 `dispatched: false`，没有 `Retry-After`。此时可以立即用同一 ID 重试，共享通道仍可能完成启动。如果 ACP 请求发出后才超时，返回的 `504 session_restore_timeout` 会带有根据预算计算的 `Retry-After`（限制在 5-120s 之间）；仍在运行的子进程请求会一直被隔离，直到清理完成；在此期间对同一 id 的重试会得到 `409 restore_in_progress`，带有 `reason: awaiting_abandoned_cleanup`，以及根据预算计算、限制在 5-120 秒之间的 `Retry-After`，而不是固定的 5 秒延迟。如果清理结果不确定，或者被放弃的恢复在截止时间之后又经过一个完整的恢复预算仍未结束，新的会话操作会暂时得到 `503 acp_channel_unavailable`，并带有 `reason: restore_cleanup_failed` 或 `restore_settlement_overdue`。会话初始化超时但没有及时结束时，也可能类似地返回：迟到的清理无法确定结果时为 `reason: new_session_cleanup_failed`，子进程请求在又一个初始化预算内仍未完成时为 `new_session_settlement_overdue`。对于这四种原因，已经在运行的实时会话都仍可正常使用。完整的错误信封参见[协议参考](../developers/qwen-serve-protocol.md)。

如需完整的持久化重放，请使用 `DaemonClient.getSessionTranscriptPage(sessionId, { cursor, limit })` 或原始 REST 路由分页读取：

```bash
curl "http://127.0.0.1:4170/session/$SESSION_ID/transcript?limit=100"
```

对于已注册的工作区，请使用 `client.workspaceById(workspaceId).getSessionTranscriptPage(sessionId, { cursor, limit })` 或 `/workspaces/:workspace/session/:id/transcript`。即使 SDK 客户端使用的是可替换的 ACP 传输，工作区限定的方法也始终使用原生 REST。它的游标只在守护进程本次运行期间有效，守护进程重启后必须从第一页重新开始。对于实时会话，向后读取的第一页会先通过已在运行的子进程的记录器刷出持久化尾部，再进行读取（不会启动子进程，也不会加载设置）。

如需从受信任的已注册工作区获取完整附件，请预检 `workspace_session_export`，然后调用 `client.workspaceById(workspaceId).exportSession(sessionId, { format: 'html' })` 或原始的 `/workspaces/:workspace/session/:id/export` 路由。不要根据 `session_export` 或 `workspace_qualified_rest_core` 推断是否支持：旧版守护进程可能同时公布这两项，但导出仍只支持主工作区。当前 Web Shell 的导出操作仍只支持主工作区；导出其他工作区请使用 SDK 或 REST 路由。

如需归档附件，请预检 `workspace_archived_session_export`，然后调用 `client.workspaceById(workspaceId).exportArchivedSession(sessionId, { format: 'html' })` 或 `/workspaces/:workspace/session/:id/archive/export`。此路径直接读取归档存储，对于只存在于活动存储中的 id 返回 `409 session_not_archived`；它不会取消会话的归档。当该能力可用时，Web Shell 会为受信任的主工作区和次要工作区中的归档条目提供同样的导出。

`limit` 是活动聊天记录条数的目标值，而不是发出的重放帧数；一条记录可能产生多个 `session_update` 事件。为保持轮次和工具调用/结果的边界，向后的分页最多可扩展到 `3 * limit` 条记录。第一个响应会冻结 JSONL 快照的大小，并在 `hasMore` 为 true 时返回 `nextCursor`。后续分页会忽略第 1 页之后追加的内容，但如果文件被删除、截断、替换、归档，或以其他方式与冻结的游标冲突，则返回 `409`。非常大的快照会在建立索引之前返回 `413 transcript_too_large`，避免守护进程在请求路径上扫描无上限的会话记录文件。

单数形式的路由（`GET /session/:id/transcript`）及其同级的 `GET /session/:id/turn-index` 现在在守护进程本地读取，与工作区限定路由共享守护进程进程内的会话记录索引缓存。该缓存在 ACP 子进程退出（会话切换、空闲 TTL、子进程重新启动）后依然保留，因此重复分页不再会重新启动子进程，也不会每页都重建索引，`--channel-idle-timeout-ms` 也不再影响分页读取会话记录的开销。该缓存是一个内存中的 Map，因此守护进程重启后会重建一次。只有实时会话向后读取的第一页会经过实时刷写屏障，它会排空已在运行的记录器，但不会启动子进程。由于守护进程本地的重放不传入完整的 `Config`，重放出的工具调用会回退为持久化的工具名称，并使用 `kind: "other"` 和空的 `locations`（这条路径上无法提供解析后的工具图标和文件链接）。

注意：实时会话的历史重放受两重限制：`Last-Event-ID` 重连受 SSE 环形缓冲区的数量和字节上限约束，`POST /session/:id/load` 返回的快照受 `--compacted-replay-max-bytes` 约束。历史较长且轮次输出较多时，可能超出其中任一上限。守护进程会用 `history_truncated` 表明快照被截断；需要完整的活动持久化历史时，请使用 `/transcript`。

## 持久性模型

**守护进程重启会中断实时会话，但持久化会话仍保存在磁盘上，可以重新加载：**

- 子进程崩溃会发布 `session_died`，并从守护进程的映射表中移除该实时会话。只要能启动新的智能体子进程，磁盘上持久化的会话就**可以**通过 `POST /session/:id/load` 重新加载。
- 守护进程重启会丢失所有进行中的实时会话。持久化会话仍保存在磁盘上，可以在新的守护进程中加载，同样遵循工作区绑定规则。
- 客户端长时间断开（在输出频繁的轮次中超过 5 分钟）可能超出 SSE 重放环形缓冲区（默认 8000 帧）的范围，此时 `Last-Event-ID` 重连会触发 `state_resync_required`。对于移动端或网络不稳定的客户端，请准备在长时间断开后重新打开 SSE，或调用 `POST /session/:id/load` 恢复当前有界的重放快照；不要假定该路由会返回完整的会话记录。
- 文件操作（`writeTextFile`）在崩溃时是原子的（先写入再重命名）；但在守护进程重启时，它们不具备重放意义上的原子性：文件写入要么已经完成，要么没有。

如果你的集成需要超出 `session/load` 覆盖范围的服务端跨重启持久性（例如由服务端管理的重试队列），仍然需要在应用层恢复状态。不要在守护进程的会话中保存长时间运行、对重启敏感的状态。

## 已知限制

### 同一工作区中的会话共享一个 `qwen --acp` 子进程

同一个受信任工作区上的多个会话借助智能体原生的多会话支持，**共享该运行时的 `qwen --acp` 子进程**。桥接为每个会话调用 `connection.newSession({cwd, mcpServers})`，智能体把它们存入自己的会话映射表，并按每次调用的 sessionId 分流。生产环境最多可拥有一个主子进程（默认尝试预热），外加每个受信任次要工作区一个按需子进程；不受信任的次要工作区没有子进程。

同一工作区上 N=5 个会话时的实际开销：

| 资源                          | 每个会话                             | N=5 时                                        |
| ----------------------------- | ------------------------------------ | --------------------------------------------- |
| 守护进程 Node 进程            | 一个                                 | **30–50 MB**（一个守护进程）                  |
| `qwen --acp` 子进程           | 共享                                 | **60–100 MB**（一个子进程）                   |
| MCP 服务器子进程              | 公布时使用工作区池；否则每个会话独立 | 由匹配的池条目共享，旧版回退模式下最多 3×N 个 |
| `FileReadCache`（子进程堆内） | 共享                                 | 只解析一次                                    |
| `CLAUDE.md` / 层级记忆解析    | 共享                                 | 只解析一次                                    |
| OAuth 刷新令牌状态            | 共享                                 | **一条刷新路径**                              |
| 自动记忆学到的事实            | 共享                                 | 每个子进程一个知识库                          |
| 冷启动                        | 仅首次                               | 首个会话之后 <200 ms                          |

每个活动的工作区运行时保持**一个桥接边界**。生产环境会尝试预热主通道，失败后在首次使用时重试；受信任的次要工作区按需打开自己的通道和子进程，不受信任的次要工作区则从不打开。只要至少有一个会话存活，通道就保持运行。最后一次 `killSession` 之后，运行时默认会立即终止其子进程，或在配置的通道空闲宽限期之后终止；通道级崩溃也会将其拆除，且不会改选其他运行时。

**MCP 服务器子进程**在公布 `mcp_workspace_pool` 时使用工作区范围的传输池：匹配 `(workspace runtime, server name, config fingerprint)` 的条目会在会话之间进行引用计数。如果没有该能力，旧版的单会话管理器会各自独立启动它们。

### 提示正文上限为 10 MB

该限制及其变通方法参见[访问与安全](./qwen-serve-security.zh-CN.md#默认部署威胁模型)。

## 登录远程守护进程

当守护进程运行在远程 pod 上（与你没有共享显示）时，客户端可以通过 HTTP 触发 OAuth 设备流。守护进程会自己轮询 IdP；你只需要在任意一台有浏览器的设备上打开一个 URL。

新部署请使用 [**Qwen Account with Subscription**](https://chat.qwen.ai/?memberPlan=qwen_code&entry=qwen_code&paywallScene=cli)，并订阅 Plus 或 Pro。订阅和浏览器授权请使用同一个 Qwen 账号。

1. 用 `POST /auth/subscription/flows?paywallScene=cli` 开始登录，保存响应中的 `id`。
2. 轮询 `GET /auth/subscription/flows/:id`。出现 `authorizationUrl` 后打开它，并在浏览器中完成登录。
3. 流程进入 `ready` 后，为将要使用该订阅的工作区调用 `POST /workspaces/:workspace/auth/subscription`。

> [!note]
>
> Qwen OAuth 免费额度已于 2026-04-15 停止提供。下面的 `qwen-oauth` 示例仅作为旧版设备流协议的参考。

```bash
# 1. Start a flow. The daemon contacts the IdP, returns a code + URL.
curl -X POST http://127.0.0.1:4170/workspace/auth/device-flow \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"providerId":"qwen-oauth"}'
# → 201 {
#     "deviceFlowId": "fa07c61b-…",
#     "userCode": "USER-1",
#     "verificationUri": "https://chat.qwen.ai/api/v1/oauth2/device?entry=qwen_code&paywallScene=cli",
#     "verificationUriComplete": "https://chat.qwen.ai/...?user_code=USER-1&entry=qwen_code&paywallScene=cli",
#     "expiresAt": 1700000600000,
#     "intervalMs": 5000,
#     "attached": false
#   }

# 2. Visit the URL on your phone / laptop, enter the user code.
# 3. Poll for completion (or subscribe to SSE for the auth_device_flow_authorized event):
curl http://127.0.0.1:4170/workspace/auth/device-flow/fa07c61b-… \
  -H "Authorization: Bearer $TOKEN"
# → status transitions: pending → authorized
```

TypeScript SDK 把这两步封装成了一个辅助方法：

```ts
import { DaemonClient } from '@qwen-code/sdk';

const client = new DaemonClient({ baseUrl, token });
const flow = await client.auth.start({ providerId: 'qwen-oauth' });
console.log(`Open ${flow.verificationUri}\nCode: ${flow.userCode}`);
const result = await flow.awaitCompletion({ signal: abortCtrl.signal });
// result.status === 'authorized'
```

**守护进程从不替你打开浏览器。** 即使在本地运行，守护进程也保持被动：它只返回 URL，由 SDK 或用户决定在哪里打开。这是有意为之：运行在无头 pod 上的守护进程如果调用 `xdg-open`，会悄无声息地失败，从而掩盖真正的认证入口。请在你的客户端中仿照 `gh auth login` 的「Press Enter to open browser」交互。

**`--require-auth` 与开发便利性。** 设备流路由使用严格的变更关卡。默认的免令牌受信任回环模式可以直接启动和管理流程；没有凭据的非受信任嵌入方会得到 `401 token_required`。在共享主机、CI 运行器、远程开发机，或任何本地进程之间不能互相信任的环境中，请设置受管理的 `QWEN_SERVER_TOKEN` 并传入 `--require-auth`。

**跨守护进程的限制。** `oauth_creds.json` 由多个守护进程共享（`~/.qwen/oauth_creds.json`），因此在守护进程 A 中成功登录后，守护进程 B 下次刷新令牌时会自动获取，但守护进程 B 的 SDK 客户端不会收到 `auth_device_flow_authorized` 事件（事件按守护进程分发）。

**跨客户端接管。** 同一守护进程上的两个 SDK 客户端如果都针对同一提供商调用 `POST /workspace/auth/device-flow`，会得到该提供商的单例：第一次调用发起新的 IdP 请求并返回 `attached: false`；第二次调用返回已存在的进行中条目，并带有 `attached: true`。接管会记录在审计轨迹中（记在第二个客户端的 `X-Qwen-Client-Id` 名下），但不会发出单独的事件：用户完成 IdP 页面后，两个客户端最终都会收到同一个 `auth_device_flow_authorized`。如果你的 UI 需要区分「我发起的」和「我加入的别人的流程」，请根据 `start()` 返回的 `attached` 字段分别处理。
