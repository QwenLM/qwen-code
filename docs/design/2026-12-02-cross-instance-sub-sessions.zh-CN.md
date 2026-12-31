# 在另一个 `qwen serve` 上运行子会话

[English](2026-12-02-cross-instance-sub-sessions.md) | [简体中文](2026-12-02-cross-instance-sub-sessions.zh-CN.md)

状态：第 0 至 2 步已实现（PR #18974、#19017 和 #19361），第 3 步进行中（2026-12-07）。它把[在另一个 workspace 中运行子会话](2026-11-16-cross-workspace-sub-sessions.zh-CN.md)从一个 daemon 扩展到两个 daemon。文中关于现有代码的陈述读自 `main` 的 `c2a77137e0`（第 3 步读自 `e24e547658`），除非特别注明，都没有实际运行验证。

## 问题

`create_sub_session` 可以在另一个 workspace 里新建会话，但只限于注册在调用方自己 daemon 上的 workspace。daemon A 上的会话，没法让 daemon B 服务的某个 workspace 带着 B 的 `QWEN.md`、skills、MCP 服务器、设置和模型去做一件事并汇报回来。

对模型来说，现在也没有别的路径能做到：

- **Agent Host v2。** 它能跨 daemon 运行 Agent Collaboration 的轮次，但入口只有人的 `@` 提及、A2A 调用和 `session_send`。主会话的模型在那里没有派发工具，而且协调端的路由需要打开 `experimental.agentCollaboration`。
- **A2A。** 只有入站。daemon 没有出站的 A2A 客户端。
- **SSH workspace。** 会话和模型都在 A 上运行，只有文件和 shell 工具在远端机器上执行，也不加载远端的 hooks、skills 和 MCP 服务器。
- **跨会话消息（`/peers`）。** 会话可以经本地套接字给另一个会话发消息，所以只能触达同一台机器上已经在运行的会话。

## 现状

`packages/cli/src/serve/create-sub-session.ts` 里，跨 workspace 的路径已经分成两段：

- 调用方的启动器先做调用方一侧的检查：只允许嵌套一层、调用方受信任、读取调用方的审批模式，以及核对批准时对应的运行时代次（generation）。
- 然后调用目标启动器的 `launchForRemoteCaller(info, caller)`。目标启动器在自己的 bridge 上、按自己的并发上限新建会话，用 `delegatedApprovalMode` 设定子会话的模式（不会高于目标自己的模式），等待首轮或跟随 `sent` 的这一轮，再把结果汇报回去。

目标从调用方需要的全部信息，就是 `RemoteSubSessionCaller` 接口：`approvalMode`、`byPerson`、`assertCurrent()`、`deliverCompletion()`、`releaseCompletionSlot`、`report` 和 `source`。本设计把这个接口搬到 HTTP 上。

## 术语

- **关联（link）。** A 上关于 B 的一项配置：一个名字、B 的地址，以及 B 签发的一个密钥。模型只能按关联的名字指定 B。
- **关联授权（link grant）。** B 对这个密钥的记录：一个标签、密钥的哈希，以及可选的、它能用的 workspace 列表。
- **远端启动。** 指定了某个关联的 `create_sub_session` 调用。

本文不用 "peer"：这个代码库里的 `/peers` 已经表示其他会话发来的消息，以及被信任可以发这些消息的 controller。

## 目标

- daemon A 上的模型可以用同一个工具，在 daemon B 上一个受信任的 workspace 里新建子会话，支持 `first-turn` 和 `sent` 两种模式。
- 子会话在 B 的运行时下执行：B 的目录、设置、信任和权限。不管 A 声称什么，B 自己为这个 workspace 配置的审批模式都是上限。
- A 上调用方输入框上方的标记会一直显示这次启动，直到 B 的这一轮结束，包括它在等审批或等回答的时候。
- 浏览器验证了到 B 的连接后，人可以从标记打开子会话，在那里回答问题或停止轮次。能否通过这条连接审批，由 B 的审批策略决定。

## v1 不做的事

- B 上会话的后续消息（`sessionId`），以及人用 `/send` 发给 B 上的会话。
- 浏览器连不上 B 时，经 A 中继 B 的审批和提问。这个中继留到 #18776 里，和浏览器连不上目标时怎样打开会话一起确定。
- 由调用方取消远端启动。
- 位于 NAT 之后、只能主动往外连的目标。
- 任何一端重启后保留启动，本地启动也不保留。

## 决定

2026-12-02 确定，本文其余部分按这些决定来写。

1. **在工具上新增 `daemon` 参数，而不是在 `workspace` 里加一种 selector 写法。** `name:path` 这种 selector 会和 Windows 盘符冲突，比如 `C:\repo`。独立参数不需要新的 selector 语法，现有的 `key:value` 规则语法也直接覆盖它：`create_sub_session(daemon:devbox)`。代价是工具 schema 多一个可选参数。
2. **v1 用 B 上的 CLI 命令签发和撤销授权。** `qwen daemon link grant <label>` 只打印一次密钥，`qwen daemon link revoke <label>` 撤销它，`qwen daemon link list` 列出授权和关联。命令直接修改 B 的授权存储，daemon 在存储变化时重新读取。daemon 路由和 Web Shell 页面以后再做。
3. **授权可以列出它能用的 workspace。** 不列时，它能用 B 上每个受信任的已注册 workspace。B 在解析时和派发前都会核对选定的 workspace 是否在授权范围内。

## 设计

### 传输：A 连 B

A 通过 HTTP 把每次远端启动发给 B。B 为此开放两条窄路由，A 为每次启动保持一条 HTTP 流。

- **目标运行时。** B 复用 `launchForRemoteCaller` 设置子会话的委派审批模式、准备 worktree 并记录 transcript。启动路由额外执行下文的远端准入检查，并负责跟踪轮次直到结束。
- **不依赖实验开关，也不改 Agent Host 协议。** Agent Host 的传输路由只在打开 `experimental.agentCollaboration` 时挂载，改它的协议也会落进 #18776 正在确定的范围。
- **更简单。** 流开着就说明启动还活着。事件按顺序到达，`sent` 的完成通知也从这条流回来。不需要注册、租约和长轮询，B 也不用回连 A。
- **代价。** B 必须能被 A 连到。只能主动往外连的目标以后需要第二种传输，放在 A 上同一个代理启动器后面。

B 的这两条路由和 Agent Host 的传输路由一样，挂在 bearer 鉴权门之前。从代码读到：daemon 在每个监听器上服务同一个 Express 应用，这些路由之前也没有任何环节按监听器拒绝请求，所以它们在绑定到网络地址的主监听器上和 Remote Access 监听器上都能访问。Remote Access 监听器有自己的 CORS 允许名单、token 和连接上限，而不带 `Origin` 的请求（daemon 之间的请求就是这样）能通过 CORS 检查。已在 0.28.7 上实际运行验证：不带 token 的请求经 Remote Access 监听器、以及经绑定到网络地址的主监听器，都到达了挂在鉴权门之前的 Agent Host 注册路由，而鉴权门之后的路由在两者上都回答 401。

### 信任模型

- **授权代表 B 的操作者的同意。** 持有者可以在 B 上受信任的已注册 workspace（或授权列出的那些）里运行 prompt，每个 workspace 都不超过它自己的审批模式。
- **请求里的其他内容都只是 A 的声明。** B 把调用方的会话 id、审批模式、标题和 workspace 都当作未经认证的信息：
  - 声明的模式只能调低子会话的模式；
  - 并发上限按授权计，不按声明的调用方计；
  - 子会话的父会话标记带的是授权的 id，prompt 的来源带的是授权的标签，两者都取自 B 自己的存储；
  - B 从不接受网络上传来的 `byPerson`。
- **在 A 上，模型只能按关联的名字指定 B。** 地址和密钥来自操作者的关联文件，不进入项目设置、设置 API、会话的环境变量，也不写进日志。

### 目标端（B）

#### 关联授权

`qwen daemon link grant <label> [--port <port>] [--workspace <path-or-id>]...` 用密码学安全的随机源生成一个 256 位密钥，只打印一次，而且标准输出上只有这个密钥，方便脚本直接取用。命令需要本地 daemon 发现记录。同时注册多个 daemon 时，用 `--port` 选择目标。`list` 和 `revoke` 用同样的方式选 daemon。

授权文件以 SHA-256 哈希保存密钥，并记录标签和可选的 workspace 列表，文件权限为 0600。它位于所选 daemon 运行目录下的 `daemon/link-grants/`，按主监听地址、端口和主 workspace 分开存放。运行命令时使用与 daemon 一致的运行目录。旧共享文件里的授权需要重新签发，以选定目标 daemon。签发时会把 workspace 路径解析成实际路径。省略 `--workspace` 才会授权所有受信 workspace，每次传入该选项都必须给出非空的 selector。撤销后会拒绝新请求和仍未派发的 prompt，也会结束已打开的流。已经派发的轮次继续运行。

#### 路由

请求用 `Authorization: Bearer <secret>` 携带密钥。这两条路由只接受关联授权，daemon 自己的 token 不算关联授权。每个请求都带协议版本，B 拒绝它不支持的版本。

| 路由                                     | 归属                                                     | 用途                                                   |
| ---------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------ |
| `POST /daemon-link/sub-sessions/resolve` | selected-runtime：指定的已注册 workspace，从不是 primary | 在 A 请求批准之前，把 selector 解析成 workspace 绑定。 |
| `POST /daemon-link/sub-sessions`         | selected-runtime，同上                                   | 启动，并流式返回这次启动的事件，直到它结束。           |

两条路由都通过 daemon 现有的 workspace 索引解析：只认已注册且受信任的 workspace，不回退到 primary 运行时。每种状态只有一种应答：

| 状态                                            | 解析                               | 启动                                                                 |
| ----------------------------------------------- | ---------------------------------- | -------------------------------------------------------------------- |
| 没有密钥、密钥未知或授权已撤销                  | 401                                | 401。已打开的流上：先发 `error` 事件 `revoked`，再结束流。           |
| 协议版本不是 1                                  | 400 `unsupported_protocol_version` | 同左                                                                 |
| 请求体未通过 v1 字段校验                        | 400 `invalid_resolve_request`      | 400 `invalid_launch_request`                                         |
| 授权没有列出这个 workspace                      | 403 `workspace_not_allowed`        | 同左                                                                 |
| 没有匹配的已注册 workspace                      | 404 `workspace_not_found`          | 同左                                                                 |
| workspace 不受信任                              | 403 `workspace_untrusted`          | 同左                                                                 |
| workspace 列表尚未加载，或该 workspace 正在启动 | 503 `not_ready`                    | 同左                                                                 |
| daemon 或该 workspace 正在排空                  | 503 `draining`                     | 同左。已打开的流上：发 `error` 事件 `draining`。                     |
| 解析之后 workspace 被重新注册                   | 不适用                             | 409 `workspace_changed`：A 必须重新请求批准。                        |
| 目标使用 `consensus` 审批                       | 409 `consensus_unsupported`        | 同左，在派发前拒绝                                                   |
| 调用方的审批模式无法与 B 的模式组合             | 不适用                             | 400 `approval_mode_incompatible`，在派发前拒绝                       |
| B 无法确认父会话标记已持久化                    | 不适用                             | 503 `parent_not_persisted`，在派发前拒绝                             |
| 达到授权或 workspace 的启动上限                 | 不适用                             | 429 `too_many`                                                       |
| 共享流名额已满                                  | 不适用                             | 503 `sse_connection_limit_exceeded`，带 `Retry-After`                |
| 启动因其他原因失败                              | 不适用                             | 500 `launch_failed`。已打开的流上：发 `error` 事件 `launch_failed`。 |

解析还会返回 B 上的 workspace id、路径和 `workspaceGeneration`（B 注册该启动器时生成的随机 UUID）。A 在启动请求中带回获得批准的绑定，B 在派发前复核代次和授权范围。`consensus` bridge 在发出审批请求时就固定了有投票权的客户端，之后从浏览器打开新会话的人可能无法投票。因此 v1 在解析和派发前都检查目标的审批策略。

提到 workspace 的拒绝信息，会列出这个授权能用的 workspace，和本地的拒绝信息一样。列出了 workspace 的授权，得不到其他 workspace 的任何信息：它没列出的 selector 一律得到 `workspace_not_allowed`，不管这样的 workspace 是否存在；拒绝信息里也只提到 selector 本身。

#### 执行一次启动

B 验证授权后，按 v1 的字段清单校验启动请求体。必填项包括 `protocolVersion`，已获批的 `workspaceId`、`workspaceCwd` 和 `workspaceGeneration`，以及 `prompt`、`completion`、`approvalMode`、`callerSessionId` 和 `callerWorkspaceCwd`。可选项只有 `callerTitle`、`name` 和 `model`。缺少必填项、字段值无效或含未知字段，B 都会在调用启动器前拒绝。只要请求含有目标会话字段 `sessionId` 就会被拒绝，即使值为 null。

B 使用通过校验的字段和自己的授权记录构造新的启动参数，再将 `RemoteSubSessionCaller` 传入选定 workspace 的 `launchForRemoteCaller`：

- `approvalMode`：A 声明的模式，由 `delegatedApprovalMode` 按该 workspace 自己的模式封顶。
- `assertCurrent()`：授权仍然有效，并且流仍然开着。
- `report` 提供 `accepted` 和 `waiting`。每次启动只写一条结果：`sent` 写出 `deliverCompletion()` 提供的 `completion`，`first-turn` 把工具结果作为 `first_turn` 写出。
- 两种模式下，B 都要等到结果已写出、且自己的 bridge 已观察到轮次实际结束，才写 `settled` 并关流。`sent` 启动器会先调用 `report.settled()`，再交付结果。子会话仍在运行时，工具的五分钟等待可能超时。这时 B 只写一次超时结果，继续报告轮次状态。B 跟随一轮，直到它结束，或观察时限用完：30 分钟，轮次等人回应时暂停计时，和本地启动已经使用的时限相同。`sent` 启动的后台等待就是这个时限。若 B 无法完成协议，则发送终止事件 `error` 并关流。
- `source`：A 声明的调用方会话、workspace 和标题，挂在授权的标签下面。

并发上限：

- 在每个 workspace 的每调用方上限（`serve.maxConcurrentSubSessionsPerCaller`，16）里，B 把同一授权下的所有启动算作一个调用方。workspace 总上限（`serve.maxConcurrentSubSessionsTotal`，24）照常生效。按默认值，一个授权最多占用一个 workspace 24 个名额中的 16 个。B 在创建子会话前预占授权和 workspace 两个维度的执行名额，在确认派发前失败、在 B 上观察到轮次结束（包括会话终止）或上面的观察时限用完时，各释放一次。工具等待超时、流关闭或授权撤销后，B 仍通过自己的 bridge 跟随已派发的轮次。超过时限继续跟随，需要一种重新订阅轮次的新机制，而本地启动持有名额的时长本来就受这个时限约束。
- B 上每个授权最多同时保持 16 条启动流，跨所有 workspace 计算。每条流都计入 daemon 和监听器的共享流名额，B 在创建子会话前检查这两项上限。Remote Access 监听器另有 64 个 TCP 连接的上限。

子会话的父会话记为 `daemon-link:<grant id>:<caller session id>`。父会话标记写入失败时，bridge 仍可能返回已创建的子会话。B 必须收到 `parentSessionPersisted === true` 才能将首个 prompt 入队或报告启动已接受。否则 B 回滚未使用的子会话，释放执行名额并返回 `parent_not_persisted`。恢复会话时，深度检查读取持久化标记。本地会话 id 不会采用这种形式。PR① 会检查所有读取该字段的地方，包括会话列表的 `parentSessionId` 过滤。

关闭流永远不会取消 B 的这一轮：A 可能不再监听了，而人可能还在回答 B 的审批。

### 调用端（A）

#### 关联

`qwen daemon link add <name> <url> [--allow-http]` 从标准输入读取密钥，不从终端读取，因此密钥既不需要手敲，也不会回显。它写入 `~/.qwen/daemon-links.json`（权限 0600）；`qwen daemon link remove <name>` 删除这一项。模型只能指定这些关联。非回环地址默认必须使用 HTTPS，本地隧道的回环入口可以使用 HTTP。对可信网络，操作者可为该关联显式保存 `--allow-http`。A 在添加关联时校验此策略，并在解析和启动请求发送凭据之前再次校验。所有请求都拒绝重定向。

#### 工具

- 带 `daemon` 时，`workspace` 必填，按路径或 id 指定那个 daemon 上的 workspace。v1 拒绝 `sessionId`。
- **解析。** 工具本来就会在权限决定之前解析指定的 workspace。带 `daemon` 时，A 把 selector 转给 B 的解析路由。bridge 的解析回调改为异步，因为调用它的地方本来就是一个异步的扩展方法处理函数。未知的关联名会被拒绝，并列出已配置的名字；B 的拒绝会连同 B 给出的列表原样转达。
- **批准。** 远端目标永远不算同一个 workspace，所以跨 workspace 的规则原样适用：`default` 和 `auto-edit` 下需要一次性批准，`auto` 下走分类器，`yolo` 下自动批准，`plan` 下被拦住。确认框显示关联的名字、B 上的路径和完整的 prompt。
- **规则。** deny 和 ask 规则会同时对关联的名字和 B 返回的 workspace 身份做匹配。`create_sub_session(daemon:devbox)` 覆盖发往这个 daemon 的所有启动。已有的 `workspace:` 规则也会匹配路径或 id 相同的远端目标，这只会多出拒绝或询问。

#### 代理启动器

对于远端目标，A 的 `resolveWorkspace` 返回一个代理启动器。它的 `launchForRemoteCaller` 在发出启动请求之前，先做 A 的调用方检查（`assertCurrent`），然后按下表处理 B 的流：

| B 的事件     | 携带                                                   | A 的处理                                       |
| ------------ | ------------------------------------------------------ | ---------------------------------------------- |
| `accepted`   | 会话 id 和获批的 workspace 绑定                        | 在调用方名下记录二者及关联名（`daemonLink`）。 |
| `waiting`    | `waitingForInput`                                      | 更新这条记录。                                 |
| `first_turn` | 结果、停止原因                                         | 返回工具结果（仅 `first-turn`）。              |
| `completion` | 完成通知                                               | 投递给调用方，和本地 `sent` 启动一样。         |
| `settled`    | 最终状态；观察在轮次结束前终止时附带可选 `lostContact` | 结束这条记录，流随之结束。                     |
| `error`      | 错误码、消息、是否可能已启动                           | 以 B 给出的原因让这次启动失败。                |

- **谁持有这条流。** 持有者是 A 的启动器，不是这次工具调用。工具停止等待后（五分钟到了，或调用方这一轮被取消），记录会继续跟随 B 的这一轮。自 PR #18974 起，B 会在工具停止等待后继续跟随 `first-turn` 的这一轮。如果 B 的首回合后台观察超时、订阅失败或事件流在轮次结束前终止（除非前台首回合等待已确认结果或派发失败），或 sent drain 失联，B 将已结算任务标记为 `lostContact`，A 同步该可选标志，保留未知终态而不声称子会话已结束。
- **部分回复。** 首回合等待超时或事件流提前结束时，A 会返回已收到的文字。后续的 `settled` 事件不携带回复正文。如果它确认任务已完成，之后查询结果会得到 `resultUnavailable: true`，不包含这段部分回复。
- **不重发。** A 从不重发启动请求。请求发出之后失败的，报告为"可能已在 B 上启动"，和现在派发在写入中途超时时的说法一致。从未建立连接的请求（连接被拒、域名解析失败、连接超时）报告为"未启动"。所以 v1 不需要幂等键。
- **存活判断。** B 每 15 秒写一次保活。A 在 60 秒没收到任何字节、连接关闭或请求失败时，判定为失联。工具等待首轮结果仍然最多五分钟，和本地启动一样。A 为此自己计时：从 B 接受启动时开始，再加几秒留给 B 的回答送达，所以只发保活的目标无法一直占住调用方这一轮。计时到点后，工具返回和本地启动相同的超时结果。
- **失联之后。**
  - 仍在等待的 `first-turn` 调用会返回错误，说明子会话可能仍在 B 上运行，并附上已知的会话 id。如果工具已经返回，A 只更新记录。
  - 只有 A 尚未收到 `completion` 时，`sent` 启动才收到一条状态为 `failed` 的完成通知，并附同样的说明。即使在 `settled` 到达之前断线，A 对每次启动也最多交付一次结果。
  - 若最终状态未知，记录显示已失联。B 继续执行仍在运行的轮次。
- **检查窗口。** A 在发出请求前检查调用方；B 在派发前检查授权、workspace 代次和并发上限。在这两次检查之间，A 上的模式变化不会阻止这次启动。我们接受这个窗口：B 的上限是它自己的模式，A 的变化从下一次启动起生效。
- **A 的并发上限。** A 对未结束的远端启动，按它们在本地运行来计数：每个调用方受 `serve.maxConcurrentSubSessionsPerCaller` 限制，总数受 `serve.maxConcurrentSubSessionsTotal` 限制。和本地一样，`first-turn` 启动在工具调用拿到回答后就不再计数，它的记录则在记录上限内继续跟随 B。
- **交付前检查调用方。** A 在交付远端完成通知之前，检查调用方的 workspace 仍受信任且仍处于活动状态，和交付来自本机另一个 workspace 的完成通知时一样。

### Web Shell

#### 会话链接的统一规则

远端记录携带操作者配置的关联名（`daemonLink`）、B 上的 workspace id 和代次，以及子会话 id。两个 daemon 可能读到同一份 workspace 会话记录。会话 UUID 标识这份记录，代次标识接受本次启动的已注册运行时。

PR② 只向显式请求支持远端记录的客户端返回远端行，即在会话任务列表上带 `includeRemoteSubSessions=true`。失联后最终状态未知的行带 `lostContact`。标记显示关联名和状态。PR④ 之前，工具结果和完成通知用纯文本显示关联名和会话 id；PR④ 改为携带同一绑定的 `qwen-remote-session://` 链接。旧客户端只识别 `qwen-session://`，因此不会把远端链接作为本地会话打开。

#### 打开 B 上的会话

- PR③ 在需要鉴权的 `GET /capabilities` 路由返回的 `workspaces` 列表中，为每个活跃条目增加 `workspaceGeneration`。它是该运行时代次守卫（generation guard）的 id，workspace 每次重新注册都会换新。子会话索引使用同一个 id，因此远端记录和 B 列出的代次一致。
- 选中远端标记时，浏览器用各自的 token 向页面所在的 daemon 和页面可以访问的每个已保存连接发一次 `capabilities()` 请求。某个连接列出的 workspace 的 id 和代次都与记录相同，才算匹配。PR④ 起第一个匹配就打开面板，只有没有匹配时才等所有连接返回，每个连接最多等 5 秒。面板的 workspace 路径取匹配连接列出的路径，因此链接不需要携带 B 上的路径。每次查找都会重新读取工作区列表，因此重新注册工作区后，旧绑定将失效。即使 A 和浏览器通过不同地址连接 B（比如经过隧道），也能找到同一运行时。
- 匹配成功后，会话面板在自己的工作区连接里打开，连接到该地址并使用浏览器为它保存的 token。子会话的每次加载和重连都带上预期的 `workspaceGeneration`。B 在自己解析出的运行时上核验，代次不符或运行时已关闭时返回 409 `workspace_changed`，面板显示拒绝信息而不是会话。查找之后、加载之前工作区被重新注册的情况也由此覆盖。审批和回答都走同一条连接。代次只用于寻址，不授予任何访问权限。
- 面板是 B 的视图。面板里的文件预览和轮次产物留在面板内，不交给页面右侧属于 A 的面板。标签页按实际连接、workspace 路径、代次和会话 id 区分。点击标记会先查找目标，再复用对应的标签页。
- 没有匹配时，提示写明关联的 daemon，并请用户把这个浏览器连接到它。即使只有一个已连接的 daemon 在目录中查到这个会话 UUID，仅凭会话 UUID 匹配也不足以确认归属。
- 标记只列出运行中的行，所以远端子会话只能在运行或等待回答时打开。PR④ 补上结束后仍可打开它的远端会话链接。
- 在 B 的 `local-only` 策略下，除非浏览器经回环地址连到 B，B 会以 `remote_not_allowed` 拒绝这个浏览器的审批。审批卡片会说明原因。做选择之前，若策略是 `local-only` 且页面经非回环地址连到 daemon，显示一行不显眼的提示（只是提示：B 本机上的代理仍算本机）。被拒之后（仍会照常弹出错误提示），卡片提示到 B 本机去批准。此时允许类选项禁用，"拒绝"改为发送取消，`local-only` 接受任何客户端的取消。这适用于所有连到 `local-only` daemon 的 Web Shell 连接，不只是远端面板。

#### 远端会话链接

- PR④ 按本地子会话的方式为远端子会话加上链接：放在工具结果里（Web Shell 显示的就是模型读到的这段文本），以及完成通知的显示文本里。链接形如 `qwen-remote-session://<link>/<session>?workspace=<id>&generation=<generation>`。完成通知给模型的文本仍是纯文本的关联名和会话 id。
- 点击链接走和标记相同的查找，按 workspace id 和代次匹配。没有匹配时，提示会写明关联名。
- 远端面板里的内容指的是 B 上的会话。其中的 `qwen-session://` 链接在同一连接上的另一个远端面板里打开，绝不会在 A 上打开。指向面板所在 workspace 的链接沿用面板的代次；指向 B 上其他 workspace 的链接不带代次打开，因为它的代次未知。面板里的 `qwen-remote-session://` 链接指向 B 关联的 daemon，和其他远端链接一样走查找。
- 远端面板的轮次仍会触发浏览器通知，但点击通知只会聚焦页面，面板已经在页面上。若交给页面自己的跳转，会在 A 上打开这个会话 id。

## 步骤

0. **同一个 daemon 内，`first-turn` 启动进标记：** #18943，PR #18974（已合入）。它本身就有用，第 1、2 步的 `first-turn` 记录也依赖它。
1. **PR① B 端：** PR #19017（已合入）。授权及其命令、两条路由、按授权计的并发上限、父会话标记和来源标签。可以对一个 daemon 用 `curl` 验收，包括经过 Remote Access 监听器。
2. **PR② A 端。**
   - 关联及其命令、`daemon` 参数及其规则和批准文本、异步解析。
   - 代理启动器、存活判断和失联处理。
   - 远端标记记录携带获批的绑定，并兼容旧客户端。
   - 两个 daemon 之间的端到端测试。
3. **PR③ Web Shell：** PR #19407（已合入）。B 的浏览器 API 返回并核验 workspace 代次，浏览器据此从标记打开子会话。
4. **PR④ 远端会话链接。** 在工具结果和完成通知中为远端子会话加链接，让远端面板里的链接和通知留在 B，并在第一个匹配的连接上打开。
5. **`local-only` 审批引导。** 审批卡片说明 `remote_not_allowed` 拒绝，并允许在这里拒绝。

以后按需要再做：

- 浏览器连不上 B 时的中继，和 #18776 一起做；
- 由调用方取消；
- 发给 B 上会话的后续消息和 `/send`；
- 给只能主动往外连的目标的第二种传输；
- 可续接的启动流。

## 与其他工作的关系

- **#18776 和 PR #18786。**
  - #18786（尚未合并）从 session-agent 的运行快照中取数据，把托管 Host 上的 Agent Collaboration 运行也列进同一个标记。选中一项会聚焦它的运行卡片，那里的审批本来就会送到协调端。
  - #18786 把打开另一台 Host 上的原生会话，留给"另一套寻址与访问契约"。
  - 子会话记录带有关联名、workspace id 和代次，以及子会话 id。浏览器用自己的连接验证这份绑定，目标执行它自己的权限配置。
  - 如果 Host 的原生会话就是 Host daemon 上的一个会话，同一套契约也能打开它。
  - 我们建议在 #18776 里把记录字段和打开路径一次定下来。
  - 浏览器连不上目标时，运行的审批仍然经协调端传递，子会话的审批却没有这样的路径，而且两者都打不开会话本身。我们建议这部分也在 #18776 里，作为两者共用的一条路径来确定。
- **#17419**（同一个 daemon 内跨 workspace 的 Agent Collaboration）不受影响。
- **SSH workspace：** 如果需求只是在另一台机器上执行命令，它可能已经够用。本设计针对的是必须在 B 自己的运行时下完成的工作。

## 风险

- **启动流与 Web Shell 共用流名额。** 多个授权即使各自都低于上限，也可能合计占满共享名额。这时浏览器新建事件流会收到 503 和 `Retry-After`，名额释放后可以重连。v1 不为浏览器预留流名额。
- **失联后，工作仍在运行，但 A 上看不到。** 它在 B 自己的 Web Shell 里仍然可见，A 的提示也会说明这一点并给出会话 id。
- **上面说的检查窗口。**
- **PR③ 中面板的页面级上下文。** 面板把预览和轮次产物留在自己内部；任何交给页面右侧面板的内容都会读到 A 的文件。

## 验证

- **PR①，单元测试：**
  - 存的是哈希，密钥只打印一次；
  - 状态表的每一行；
  - 直接向 B 发送通过授权验证的请求，用目标字段 `sessionId` 指定一个现有会话。预期返回 400 `invalid_launch_request`，启动器调用次数为零，现有会话没有收到 prompt。把该字段设为 null，再验证一次。
  - 用多个授权占满共享流名额，同时让每个授权都低于自己的上限。新启动请求和浏览器新建事件流都应收到 503 和 `Retry-After`。释放一个名额后，浏览器可以重连。
  - 同一授权下的两个调用方共用上限。占满名额后，让工具等待超时，再断开仍在等待审批的子会话的流。新的启动仍收到 429，直到轮次结束才释放一个名额。
  - 分别让结果和轮次结束先到。两种模式都只写一次结果，然后才写终止事件 `settled` 并关流。让 `first-turn` 的等待在轮次运行时超时，验证流保持打开直到轮次结束。
  - 让父会话标记写入失败，验证子会话回滚、没有派发 prompt，也没有发出 `accepted`。
  - 在解析后将目标策略改为 `consensus`，验证启动在派发 prompt 前被拒绝。
  - 父会话标记在重启后仍阻止委派，并且在子会话过滤中匹配不到任何本地会话；
  - 来源显示 B 的标签；
  - 声明为 `yolo` 也不会调高子会话的模式；
  - 关闭流不会取消这一轮；
  - 撤销会结束已打开的流。
- **PR①，手工验证：** 经 Remote Access 监听器用 `curl` 做解析和启动。
- **PR②，单元测试：**
  - 未知的关联名被拒绝，并列出已配置的名字；
  - B 的拒绝被原样转达；
  - HTTPS 和回环 HTTP 均可使用。对非回环 HTTP，解析和启动默认都不发送凭据，为关联显式开启后两种请求均可成功。两种请求都拒绝重定向。
  - `daemon:` 的 deny 和 ask 规则；
  - 各模式下的批准路径；
  - 批准文本；
  - 事件表的每一行，包括收到 `completion` 后、收到 `settled` 前断流，此时不会再发第二条通知；
  - 两种模式下的失联，以及 60 秒空闲上限；
  - 不重发；
  - 旧客户端看到纯文本远端结果，也不会收到远端标记记录。
- **PR②，端到端：** 同一台机器上的两个 daemon，各用自己的 home 和端口。
  - `first-turn` 启动按 B 的 `QWEN.md` 作答。
  - `sent` 启动的完成通知送达 A。
  - 在 B 自己的 Web Shell 里审批时，A 的标记依次显示运行中、等待和完成。
  - 启动过程中撤销授权，A 上会报告出来，B 的这一轮照常完成。
- **PR③，端到端：** B 和另一台 daemon 都能在会话目录中查到同一个子会话 UUID，只有 B 持有正在运行的轮次。两者都已连接时，标记打开 B，审批送达 B。只连接了另一台时，标记显示提示。在查找后、打开会话前重新注册 workspace，B 会拒绝这次加载。

## 验收标准

A 上有一个名为 `devbox`、指向 B 的关联，B 上有一个针对 workspace W 的授权。模型调用 `create_sub_session`，参数为 `daemon: "devbox"` 和 `workspace: "W"`：

- `first-turn` 返回 B 的回答，它是在 W 的指令和设置下产生的。
- `sent` 在派发后返回，A 在流正常结束前收到一次完成通知。
- A 的标记一直显示这次启动，直到 B 的这一轮结束，包括它在等审批的时候。
- B 只接受新建子会话。直接请求中若指定了现有目标会话，B 会在派发前拒绝。B 确认父会话标记持久化后才派发，恢复后的子会话仍不能再委派。
- A 断线后，B 上仍在等待的轮次继续计入授权和 workspace 的执行上限。
- 浏览器只有在验证了 workspace 代次之后才能操作子会话。`local-only` 策略要求审批通过 B 的回环接口提交。`consensus` 目标在派发前拒绝启动。
- 只有关联显式允许时，A 才会通过非回环 HTTP 发送凭据。
- 子会话的模式永远不高于 W 在 B 上自己的模式。
- 没有授权或授权被撤销后，B 拒绝请求。
- 模型无法连到 A 的操作者没有关联的 daemon。

## 待定问题

- PR③ 之后，人的 `/send` 是否也应该能发到 B 上的会话？
- 授权的密钥是否支持原地轮换（标签不变、换新密钥），还是只能撤销后重新签发？
