# 与远程服务器协商 2026-07-28 MCP 协议

[English](2026-12-19-mcp-remote-negotiation.md) | [简体中文](2026-12-19-mcp-remote-negotiation.zh-CN.md)

状态：已在本次变更中实现。这是 MCP Events 跟踪 issue #21139 的 P0-b 步骤。代码引用基于 `main` 的 `abd3cf4`。SDK 行为是在 `@modelcontextprotocol/client` 2.6.0 上实测的。

## 问题

MCP 事件源大多是远程 HTTP 服务，而事件需要 2026-07-28 协议。qwen-code 只和 stdio 服务器协商这个协议：远程服务器总是走 2025 的 `initialize` 握手，即使它的配置写了 `versionNegotiation: "auto"`。

SDK v2 基础设计（`docs/design/mcp-2026-core-client-foundation.md`）推迟了远程协商，原因是 HTTP 上的 `server/discover` 探测超时后，SDK 让连接直接失败，而不是回退到 `initialize`。远程 2026-07-28 连接还有第二个缺口：连接死掉时没有任何东西报告。

## 现状

- `mcpVersionNegotiationFor()` 对所有带 `httpUrl`、`url` 或 `tcp` 的配置都返回 `legacy`，所以远程服务器从不会收到 `server/discover`。
- 在 2026-07-28 连接上，P0-c（#21272）只记录并输出传输错误、不改变状态，在传输关闭时把服务器标为已断开。这适合 stdio：进程退出时它的传输会关闭。
- P0-a（#21407）让 SDK 在连接时打开一条 `subscriptions/listen` 流，2026-07-28 连接上的 `notifications/tools/list_changed` 经它送达。P0-a 的决策 7 把重新打开这条流留给了本步骤。

## SDK 在 HTTP 上的行为

P0-b 的验证实验让 SDK 2.6.0 客户端分别连接官方 TypeScript SDK v1（有状态、无状态、HTTP+SSE）、Python SDK 1.30.0 和 2.4.0，以及脚本化的服务器。

`versionNegotiation: auto`、探测超时 5 s 时的探测结果：

| 服务器对 `server/discover` 的应答                                                               | SDK 结果                                                                             |
| :---------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------- |
| 除 `-32022` 外的 JSON-RPC 错误、401/403 以外的 HTTP 4xx（TypeScript SDK v1、Python SDK 1.30.0） | 自行在同一连接上回退到 `initialize`                                                  |
| `-32022` 只列出旧版本                                                                           | SDK 自行回退到 `initialize`                                                          |
| `-32022` 同时列出不兼容的现代版本和旧版本                                                       | SDK 抛出 `UnsupportedProtocolVersionError`                                           |
| 一个 `DiscoverResult`（Python SDK 2.4.0）                                                       | 协商出 2026-07-28                                                                    |
| 不应答，或 HTTP 202 空响应体                                                                    | 探测超时后连接失败：`REQUEST_TIMEOUT`，"Version negotiation probe timed out after …" |
| HTTP 5xx、一个 HTML 页面，或连接被断开                                                          | 连接立即失败：`ERA_NEGOTIATION_FAILED`                                               |
| HTTP 401                                                                                        | 连接失败：`CLIENT_HTTP_AUTHENTICATION`                                               |

除 401 外的所有失败行，用新的传输、带 `prior: { kind: 'legacy' }` 让同一个 `Client` 再连一次都能成功，且不再探测。

远程 2026-07-28 连接的生命周期：

- HTTP 传输只在 `close()` 里调用 `onclose`。服务器崩溃、流被断开、传输放弃重连（"Maximum reconnection attempts (2) exceeded."）都只经 `onerror` 报告，或者完全不报告。
- SDK 从不重新打开 listen 流。流结束时，它的句柄 `client.autoOpenedSubscription.closed` 会 resolve（`remote` 或 `graceful`），之后的变更通知全部丢失。
- qwen-code 自己关闭或重连客户端时，`closed` 也会 resolve 为 `remote`。
- 传输用 `Last-Event-ID` 续上的流不会让 `closed` resolve。
- 服务器恢复后，用 `client.listen()` 重新打开可以成功。拒绝以 `ProtocolError` 返回；连不上的服务器以网络错误失败。`autoOpenedSubscription` 始终返回第一个句柄。
- `ping` 不在 2026-07-28 的请求注册表里。

## 目标

- 配置了 `httpUrl` 和 `versionNegotiation: "auto"` 的远程服务器，在支持时协商出 2026-07-28。
- 探测以 2025 握手能挺过去的方式失败时，这类服务器仍然能连上。
- 2026-07-28 连接在 listen 流结束后仍能继续收到变更通知。
- 死掉的远程 2026-07-28 服务器会被标为已断开，让现有的重连路径运行。

## 非目标

- 默认协商。除非服务器选择启用，`versionNegotiation` 仍为 `"legacy"`。
- 用 `url`（HTTP+SSE）或 TCP 配置的服务器。2026-07-28 修订只定义了 stdio 和 Streamable HTTP。
- 跨连接缓存协商结果。
- 定时的存活检查。
- 打开 SDK 在连接时没有打开的 listen 流，例如服务器当时拒绝了它。

## 设计

### 1. 哪些服务器协商

`mcpVersionNegotiationFor()` 对设置了 `versionNegotiation: "auto"`、使用 Streamable HTTP（`httpUrl`）或 stdio（`command`，且无 `tcp`）的配置返回 `auto`。带多个端点的配置按其传输实际使用的那个判断：先 `httpUrl`，再 `url`、`tcp` 和 `command`。`url`、TCP 和 SDK 服务器仍为 `legacy`。探测超时最多 5 s。对 stdio，它像以前一样相应缩短，使发现预算为 2025 握手留出 `MCP_VERSION_NEGOTIATION_FALLBACK_HEADROOM_MS`（5 s）；预算容不下两者时跳过探测。按这条规则，远程服务器在默认的远程预算（同样是 5 s）下永远不会探测。HTTP 回退访问的是已经在运行的服务器，而不是启动一个进程，所以 HTTP 探测可以用一半的预算：默认 2.5 s。

### 2. 回退到 2025 握手

新增辅助函数 `connectWithLegacyFallback()` 负责连接客户端。经 Streamable HTTP 传输的连接因探测失败而失败时，它关闭这个传输（SDK 已把它和客户端解绑），再用新的传输、带 `prior: { kind: 'legacy' }` 让同一个客户端再连一次。stdio 协商保留 SDK 自己的回退。探测失败指以下之一：

- `ERA_NEGOTIATION_FAILED`；
- 对 `2026-07-28` 探测返回的 `UnsupportedProtocolVersionError`（`-32022`），且服务器列出了 SDK 支持的 2025 版本。这适用于 SDK 拒绝的混合版本列表。旧版 `initialize` 被拒绝时不重试。
- 消息以 "Version negotiation probe" 开头的 `REQUEST_TIMEOUT`。SDK 对任何请求超时都用这个错误码，而 SDK 已自行选择 2025 握手之后的慢 `initialize` 不能再跑第二遍。

以下情况不回退：

- 授权失败：401（`CLIENT_HTTP_AUTHENTICATION`），或按 SDK 源码，403（`CLIENT_HTTP_FORBIDDEN`）。第二次尝试会以同样方式失败，而 qwen-code 对探测的 401 和对 `initialize` 的 401 一样记录 OAuth 需求；
- `-32022` 报错未列出 SDK 支持的 2025 版本。
- 调用方已不再需要的尝试。`disconnect()` 会关闭传输，使探测以 `ERA_NEGOTIATION_FAILED` 失败；或者一个更新的 `connect()` 已经开始。此时再试一次，会在其所有者不知情的情况下把客户端连上。

`McpClient.connect()`、`qwen mcp list` 以及核心包仍然导出的旧函数 `connectToMcpServer()` 都使用这个辅助函数。在 `McpClient.connect()` 中：

- 传输字段指向正在使用的传输；
- 状态从连接中直接变为已连接，不经过已断开，因为失败的探测既不调用 `onerror` 也不调用 `onclose`；
- 被 `disconnect()` 或更新的 `connect()` 取代的尝试不做第二次尝试；用一个连接尝试计数器区分它们。新传输创建之后会再检查一次，因为创建 OAuth 传输时可能要刷新令牌。这样的尝试失败时，不改动更新那次连接的共享状态：状态、instructions、工作区 roots 监听和记录的错误。

`qwen mcp list` 的两次尝试共用它原有的 10 s 窗口。

### 3. 保持 listen 流打开

新增一个按连接创建的模块 `McpListenKeeper`，看守 2026-07-28 连接的 listen 流。

- **生命周期：**
  - SDK 在连接时打开了流（`client.autoOpenedSubscription`）时，`McpClient.connect()` 在状态变为已连接后创建它。
  - `connect()` 和 `disconnect()` 在动 SDK 客户端之前先停掉上一个实例。qwen-code 自己关闭时 `closed` 也会 resolve 为 `remote`，所以靠停掉模块来区分两者。
  - 它只在连接处于已连接、且不在断开过程中时动作。在 stdio 上，进程退出同样会关闭传输；P0-c 的处理器把服务器标为已断开并记录原因，模块发现连接已断，什么也不做。
- **重新打开：**
  - `closed` resolve 时，模块等待一段时间，然后用这条流的 `honoredFilter` 和服务器的 `timeout` 调用 `client.listen()`。
  - 成功后，它看守自己持有的新订阅，并通过 P0-a 的刷新机制把工具重新列一次，因为没有流打开期间发生的变更不会送达。这次列举使用 `cacheMode: 'refresh'`：没有任何通知让 SDK 缓存的列表失效。
- **等待时间：**
  - 第一次等待 1 s，之后每次翻倍，上限 60 s。
  - 保持打开 30 s 及以上的流让等待时间从 1 s 重新开始。这样，一个在静默一分钟后切断流的代理每次只带来一次快速重开，而一个立刻结束每条流的服务器很快就降到每分钟只重试一次。
- **失败：**
  - `ProtocolError` 表示服务器作了应答并拒绝 listen 流。模块停止并输出一条警告；连接保持，下次重连后工具变更会重新送达。
  - 其他任何错误（网络错误、HTTP 5xx、401、确认超时）都会重试。连续第三次失败把服务器标为已断开（§4）。因此几秒钟的重启不会改变状态。
- **续上的流：** 传输用 `Last-Event-ID` 续上的流从不让 `closed` resolve，因此不会被开第二条流。

该模块同样适用于 stdio 和 HTTP 的 2026-07-28 连接。

### 4. 远程连接死掉时

listen 模块第三次尝试失败时，把服务器标为已断开并记录最后一个错误，记账方式与 P0-c 的关闭处理器相同。这个状态的消费方和传输关闭时相同：

- **独立管理器：** 健康检查每 30 s 运行一次，连续三次发现服务器已断开后重连它。
- **连接池：** 条目变为 `failed`，把记录的原因报告给挂在它上面的会话，并离开连接池。
- **工具调用：** 服务器状态写入进程全局 MCP 状态表时，标为断开后失败的普通调用可尝试重连，安装了调用守卫时除外。仅当服务器和工作区均受信任，且 `readOnlyHint` 或 `idempotentHint` 表明可以安全重放时，才重试当前调用，否则报告结果不确定。MCP App 调用可绕过守卫检查修复连接，但不重放。Agent 独立注册表不发布全局状态，因此 listen 断开不会触发这条基于状态的重连路径。
- **状态视图：** `/mcp` 和 `qwen mcp reconnect` 显示记录的原因。非交互模式的警告只列出失败的服务器名称。

没有定时检查：2026-07-28 连接上没有 `ping`，而 listen 流本身已经能说明服务器是否还在。没有打开 listen 流的远程 2026-07-28 连接，在请求失败之前收不到任何信号。届时工具调用会重连，因为它的错误（例如 "fetch failed (cause: connect ECONNREFUSED …)"）匹配重连规则。

### 5. `qwen mcp list`

该命令通过同一个辅助函数连接，所以需要回退的服务器会显示为已连接。连接失败或超时时，它关闭正在使用的那个传输。

## 决策

| #   | 决策            | 选择                                                                        | 理由                                                                                                                                       |
| :-- | :-------------- | :-------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | 范围            | 设置了 `versionNegotiation: "auto"` 的 `httpUrl` 服务器；默认仍为 `legacy`  | 事件源在远程。2026-07-28 没有定义 HTTP+SSE 传输。选择启用让现有远程连接保持不变。                                                          |
| 2   | 哪些结果回退    | 探测超时、`ERA_NEGOTIATION_FAILED` 或探测被拒绝但双方支持同一 2025 版本     | 授权失败或调用方放弃后不再重试。                                                                                                           |
| 3   | 协商缓存        | 无                                                                          | 明确的应答只多一次往返。只有忽略探测的服务器每次连接要多花一半的发现预算（默认 2.5 s），而重连很少。缓存的回退结论永远发现不了服务器升级。 |
| 4   | 重新打开 listen | 由 qwen-code 重新打开：等待从 1 s 开始翻倍到 60 s；遇到拒绝就停；重开后刷新 | SDK 从不重新打开它。流关闭期间的变更会丢失，所以列一次来追上。                                                                             |
| 5   | 死掉的远程连接  | 三次重开失败后标为已断开；无定时检查                                        | HTTP 传输从不调用 `onclose`。2026-07-28 上没有 `ping`。三次尝试让短暂重启不改变状态。                                                      |
| 6   | 顺序            | listen 续开与远程协商一起交付                                               | 否则远程 2026-07-28 服务器死掉后仍会显示"已连接"，它的工具变更也会悄无声息地停止。                                                         |
| 7   | HTTP 探测时长   | 发现预算的一半，最多 5 s（默认 2.5 s）                                      | stdio 规则为冷启动进程留出 5 s，会让 5 s 的远程默认预算完全没有探测时间。HTTP 回退访问的是正在运行的服务器。                               |

## 受影响的文件

- `packages/core/src/tools/mcp-client.ts`：`mcpVersionNegotiationFor()` 中的范围规则和 HTTP 探测时长；`connectToMcpServer()` 使用辅助函数；`McpClient.connect()` 使用它、为尝试计数并启动 listen 模块；`disconnect()` 停止该模块；关闭处理器的记账逻辑与该模块共用。
- `packages/core/src/tools/mcp-legacy-fallback.ts`（新增）：`connectWithLegacyFallback()`。
- `packages/core/src/tools/mcp-listen-keeper.ts`（新增）：按连接创建的 listen 模块。
- `packages/cli/src/commands/mcp/list.ts`：通过辅助函数连接。
- `docs/design/mcp-2026-core-client-foundation.md` 及 `.zh-CN.md`：远程协商不再推迟。
- `docs/users/features/mcp.md` 和 `docs/developers/tools/mcp-server.md`：`versionNegotiation` 设置。

## 风险

- **升级后开始探测：** 已经在 `httpUrl` 服务器上设置了 `versionNegotiation: "auto"` 的配置（以前被忽略）会开始探测。为 HTTP 服务器传入该设置的 ACP 客户端也一样。
- **回退慢：** 从不应答探测的服务器每次连接要多花一半的发现预算（默认 2.5 s），因为没有缓存。应答探测比这更慢的现代服务器会用 2025 握手连上。
- **缓冲代理：** 缓冲 server-sent events 的代理会扣住 listen 确认。此时 2026-07-28 连接会一直等到确认超时（服务器的 `timeout`，或 SDK 的 60 s），然后在没有流的情况下继续。
- **依赖 SDK 消息：** 回退规则读取 SDK 探测超时的消息。用真实 SDK 的测试把它固定下来。
- **优雅关闭：** 优雅关闭的服务器在排空期间可能保持 listen 流打开。期间请求会失败；模块要到流结束时才察觉。
- **短暂中断：** listen 流结束后约 7 秒内都无法连通的 2026-07-28 服务器（重开尝试在第 1、3、7 秒）会被标为已断开。独立管理器的健康检查稍后会重连它。连接池条目则会失败，把原因报告给所附会话并离开连接池，和 stdio 服务器进程退出时一样。
- **未测试的服务器：** 没有抽样托管的第三方服务器。预计它们的失败会落在回退的那几行里。

## 验证计划

单元测试：

- **范围：** 带 `"auto"` 的 `httpUrl` 会协商，默认预算下探测 2.5 s，预算大时 5 s；`url`、TCP、SDK 服务器和默认配置仍为 `legacy`；同时带 `httpUrl` 和 `command` 的配置按 `httpUrl` 处理。
- **回退：** 真实 SDK 客户端对接回环 HTTP 服务器。
  - 探测超时、HTTP 500、HTML 页面和断开的连接都用 2025 握手连上。
  - 401 和 403 失败且不做第二次尝试。（验证实验表明 OAuth 需求会被记录。）
  - SDK 已选择 2025 握手之后的慢 `initialize` 失败，且不做第二次尝试。
  - 探测期间、或新传输创建期间的 `disconnect()` 或更新的 `connect()` 不做第二次尝试。
  - 被取代的尝试在更新的 `connect()` 成功后才失败时，那次连接仍为已连接，instructions、roots 监听都保留，也不记录错误。
  - 状态序列恰好是连接中、已连接。
  - 导出的 `connectToMcpServer()` 同样会回退。
- **listen 模块（假定时器）：** `remote` 和 `graceful` 后重新打开；重开后的刷新；遇到拒绝时停止；三次失败标记连接丢失；等待时间及其重置；停止会取消待执行的重开，并关闭之后才打开的流；未激活时什么也不做。
- **`McpClient` 对接脚本化的 2026-07-28 HTTP 服务器：**
  - 流结束，期间新增一个工具，流被重新打开，新工具生效。没有 `cacheMode: 'refresh'` 时该测试失败。
  - 服务器丢弃每个新的 listen 请求：状态变为已断开，并记录原因。（被丢弃的请求在所有平台上都会立即失败；被拒绝的连接在 Windows 上可能要几秒。）
- **`qwen mcp list`：** 通过辅助函数连接，并关闭正在使用的传输。

E2E（`.qwen/e2e-tests/mcp-remote-negotiation.md`），CLI 从源码运行：

- 通过 Streamable HTTP 的 Python SDK 2.4.0 服务器协商出 2026-07-28，它的工具可用。
- 从不应答探测的 2025 服务器在探测超时后连上，`qwen mcp list` 显示它已连接。
- 在一个 2026-07-28 HTTP 服务器上：
  - 工具变更经 listen 流送达；
  - 流被切断后，空档期间的变更会被拾取；
  - 服务器停止后，显示为已断开并给出原因；服务器恢复后，健康检查会重连它。
- 不设 `"auto"` 时，`httpUrl` 服务器不会收到探测。

## 验收标准

- 设置了 `versionNegotiation: "auto"` 的 `httpUrl` 服务器与支持的服务器协商出 2026-07-28，并在探测超时、5xx、无法使用的应答或连接断开后用 2025 握手连上。
- 对探测的 401 和 403 不做第二次尝试，连接失败；401 会像 `initialize` 期间一样记录 OAuth 需求。
- 未设置 `"auto"` 的配置、使用 `url` 传输的服务器和 stdio 服务器保持原有协商行为。listen 保活模块也监控协商出 2026-07-28 的 stdio 连接。
- listen 流结束后会被重新打开，工具被列一次；遇到拒绝时停止重开，且不改变状态。
- 流连续三次重开失败的 2026-07-28 服务器被标为已断开，并记录原因。
- `qwen mcp list` 把需要回退的服务器显示为已连接。

## 未决问题

- P2 的事件订阅是否需要同样的续开，还是 SDK 的事件客户端会自行重新订阅。
