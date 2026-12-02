# 在另一个 `qwen serve` 上运行子会话

[English](2026-12-02-cross-instance-sub-sessions.md) | [简体中文](2026-12-02-cross-instance-sub-sessions.zh-CN.md)

状态：提案，尚未实现（2026-12-02）。它把[在另一个 workspace 中运行子会话](2026-11-16-cross-workspace-sub-sessions.zh-CN.md)从一个 daemon 扩展到两个 daemon。第 0 步是 PR #18957，尚未合并。文中关于现有代码的陈述读自 `main` 的 `c2a77137e0`，除非特别注明，都没有实际运行验证。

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
- 浏览器能连上 B 时，人可以从标记打开子会话，在那里审批、回答或停止它。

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
3. **授权可以列出它能用的 workspace。** 不列时，它能用 B 上每个受信任的已注册 workspace。检查只是解析时的一次比较。

## 设计

### 传输：A 连 B

A 通过 HTTP 把每次远端启动发给 B。B 为此开放两条窄路由，A 为每次启动保持一条 HTTP 流。

- **两端语义相同。** B 执行的仍是 `launchForRemoteCaller`，所以嵌套限制、并发上限、委派审批模式、worktree 和 transcript 的行为，和同一个 daemon 的两个 workspace 之间一样。
- **不依赖实验开关，也不改 Agent Host 协议。** Agent Host 的传输路由只在打开 `experimental.agentCollaboration` 时挂载，改它的协议也会落进 #18776 正在确定的范围。
- **更简单。** 流开着就说明启动还活着。事件按顺序到达，`sent` 的完成通知也从这条流回来。不需要注册、租约和长轮询，B 也不用回连 A。
- **代价。** B 必须能被 A 连到。只能主动往外连的目标以后需要第二种传输，放在 A 上同一个代理启动器后面。

B 的这两条路由和 Agent Host 的传输路由一样，挂在 bearer 鉴权门之前。从代码读到：daemon 在每个监听器上服务同一个 Express 应用，这些路由之前也没有任何环节按监听器拒绝请求，所以它们在绑定到网络地址的主监听器上和 Remote Access 监听器上都能访问。Remote Access 监听器有自己的 CORS 允许名单、token 和连接上限，而不带 `Origin` 的请求（daemon 之间的请求就是这样）能通过 CORS 检查。PR① 会经 Remote Access 监听器实际请求一次来验证这一点。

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

`qwen daemon link grant <label> [--workspace <path-or-id>]...` 生成一个随机密钥，只打印一次，并把它的 SHA-256 哈希连同标签和可选的 workspace 列表存进 `~/.qwen/daemon-link-grants.json`（权限 0600）。协调端存 Agent Host 密钥也是同样的做法，只存哈希。撤销后，这个授权的下一个请求就会被拒绝，它已经打开的流也会结束，但其中的轮次继续运行。

#### 路由

请求用 `Authorization: Bearer <secret>` 携带密钥。这两条路由只接受关联授权，daemon 自己的 token 不算关联授权。每个请求都带协议版本，B 拒绝它不支持的版本。

| 路由                                     | 归属                                                     | 用途                                                   |
| ---------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------ |
| `POST /daemon-link/sub-sessions/resolve` | selected-runtime：指定的已注册 workspace，从不是 primary | 在 A 请求批准之前，把 selector 解析成 workspace 绑定。 |
| `POST /daemon-link/sub-sessions`         | selected-runtime，同上                                   | 启动，并流式返回这次启动的事件，直到它结束。           |

两条路由都通过 daemon 现有的 workspace 索引解析：只认已注册且受信任的 workspace，不回退到 primary 运行时。每种状态只有一种应答：

| 状态                                            | 解析                        | 启动                                                       |
| ----------------------------------------------- | --------------------------- | ---------------------------------------------------------- |
| 没有密钥、密钥未知或授权已撤销                  | 401                         | 401。已打开的流上：先发 `error` 事件 `revoked`，再结束流。 |
| 授权没有列出这个 workspace                      | 403 `workspace_not_allowed` | 同左                                                       |
| 没有匹配的已注册 workspace                      | 404 `workspace_not_found`   | 同左                                                       |
| workspace 不受信任                              | 403 `workspace_untrusted`   | 同左                                                       |
| workspace 列表尚未加载，或该 workspace 正在启动 | 503 `not_ready`             | 同左                                                       |
| daemon 或该 workspace 正在排空                  | 503 `draining`              | 同左。已打开的流上：发 `error` 事件 `draining`。           |
| 解析之后 workspace 被重新注册                   | 不适用                      | 409 `workspace_changed`：A 必须重新请求批准。              |
| 达到并发上限                                    | 不适用                      | 429 `too_many`                                             |

提到 workspace 的拒绝信息，会列出这个授权能用的 workspace，和本地的拒绝信息一样。

#### 执行一次启动

启动路由根据请求构造一个 `RemoteSubSessionCaller`，然后调用目标 workspace 的 `launchForRemoteCaller`：

- `approvalMode`：A 声明的模式，由 `delegatedApprovalMode` 按该 workspace 自己的模式封顶。
- `assertCurrent()`：授权仍然有效，并且流仍然开着。
- `report`：变成流上的 `accepted`、`waiting` 和 `settled` 事件。
- `deliverCompletion()`：变成一个 `completion` 事件。如果流已经关闭，B 记录这条丢失的完成通知。
- `source`：A 声明的调用方会话、workspace 和标题，挂在授权的标签下面。

并发上限：

- 在每个 workspace 的每调用方上限（`serve.maxConcurrentSubSessionsPerCaller`，16）里，B 把同一授权下的所有启动算作一个调用方。workspace 总上限（`serve.maxConcurrentSubSessionsTotal`，24）照常生效。按默认值，一个授权最多占用一个 workspace 24 个名额中的 16 个。
- B 上每个授权最多同时保持 16 条启动流，跨所有 workspace 计算。这些流和其他长连接流一样计入监听器的流准入。Remote Access 监听器总共接受 64 个连接。

子会话的父会话记为 `daemon-link:<grant id>:<caller session id>`。本地会话 id 不可能是这种形式。所以深度限制照样能阻止子会话再创建子会话，B 重启后也一样；而按这个字段查找的地方，比如会话列表的 `parentSessionId` 过滤，都找不到本地会话。PR① 会检查这个字段的每个读取方，改掉其中假定它是本地 id 的地方。

关闭流永远不会取消 B 的这一轮：A 可能不再监听了，而人可能还在回答 B 的审批。

### 调用端（A）

#### 关联

`qwen daemon link add <name> <url>` 从标准输入读取密钥，写入 `~/.qwen/daemon-links.json`（权限 0600）；`qwen daemon link remove <name>` 删除这一项。模型只能指定这些关联。允许用明文 `http://`，和 Web Shell 的远程连接一样，但用户文档建议使用 TLS 或隧道。A 拒绝重定向，daemon 现有的远端 workspace 路由在连另一台 daemon 时也是这样，所以密钥不会被发到别的 origin。

#### 工具

- 带 `daemon` 时，`workspace` 必填，按路径或 id 指定那个 daemon 上的 workspace。v1 拒绝 `sessionId`。
- **解析。** 工具本来就会在权限决定之前解析指定的 workspace。带 `daemon` 时，A 把 selector 转给 B 的解析路由。bridge 的解析回调改为异步，因为调用它的地方本来就是一个异步的扩展方法处理函数。未知的关联名会被拒绝，并列出已配置的名字；B 的拒绝会连同 B 给出的列表原样转达。
- **批准。** 远端目标永远不算同一个 workspace，所以跨 workspace 的规则原样适用：`default` 和 `auto-edit` 下需要一次性批准，`auto` 下走分类器，`yolo` 下自动批准，`plan` 下被拦住。确认框显示关联的名字、B 上的路径和完整的 prompt。
- **规则。** deny 和 ask 规则会同时对关联的名字和 B 返回的 workspace 身份做匹配。`create_sub_session(daemon:devbox)` 覆盖发往这个 daemon 的所有启动。已有的 `workspace:` 规则也会匹配路径或 id 相同的远端目标，这只会多出拒绝或询问。

#### 代理启动器

对于远端目标，A 的 `resolveWorkspace` 返回一个代理启动器。它的 `launchForRemoteCaller` 在发出启动请求之前，先做 A 的调用方检查（`assertCurrent`），然后按下表处理 B 的流：

| B 的事件     | 携带                           | A 的处理                                      |
| ------------ | ------------------------------ | --------------------------------------------- |
| `accepted`   | 会话 id、B 上的 workspace 路径 | 在调用方名下记录这次启动，带上 `daemonLink`。 |
| `waiting`    | `waitingForInput`              | 更新这条记录。                                |
| `first_turn` | 结果、停止原因                 | 返回工具结果（仅 `first-turn`）。             |
| `completion` | 完成通知                       | 投递给调用方，和本地 `sent` 启动一样。        |
| `settled`    | 最终状态                       | 结束这条记录，流随之结束。                    |
| `error`      | 错误码、消息、是否可能已启动   | 以 B 给出的原因让这次启动失败。               |

- **谁持有这条流。** 持有者是 A 的启动器，不是这次工具调用。工具停止等待后（五分钟到了，或调用方这一轮被取消），记录会继续跟随 B 的这一轮。只有合入 PR #18957 后，B 才会在工具停止等待后继续跟随 `first-turn` 的这一轮。
- **不重发。** A 从不重发启动请求。请求发出之后失败的，报告为"可能已在 B 上启动"，和现在派发在写入中途超时时的说法一致。所以 v1 不需要幂等键。
- **存活判断。** B 每 15 秒写一次保活。A 在 60 秒没收到任何字节、连接关闭或请求失败时，判定为失联。工具等待首轮结果仍然最多五分钟，和本地启动一样。
- **失联之后。**
  - `first-turn` 调用返回一个错误，说明子会话可能仍在 B 上运行；如果 B 已经接受，会附上会话 id。
  - `sent` 启动收到一条状态为 `failed` 的完成通知，附同样的说明。
  - 记录以 `failed` 结束，B 的这一轮继续运行。
- **检查窗口。** A 在发出请求前检查调用方；B 在派发前检查授权、workspace 代次和并发上限。在这两次检查之间，A 上的模式变化不会阻止这次启动。我们接受这个窗口：B 的上限是它自己的模式，A 的变化从下一次启动起生效。
- **A 的并发上限。** A 对未结束的远端启动，按它们在本地运行来计数：每个调用方受 `serve.maxConcurrentSubSessionsPerCaller` 限制，总数受 `serve.maxConcurrentSubSessionsTotal` 限制。

### Web Shell

#### 会话链接的统一规则

B 上的会话绝不能被当作 A 上的会话打开。工具结果、`sent` 的完成通知文本和标记，要么带上关联的名字，要么只以文本显示会话 id、不给会话链接。记录和 `qwen-session://` 链接里把它叫作 `daemonLink`，因为 Web Shell 页面 URL 和 daemon 的远端 workspace 路由里的 `daemon` 都已经表示 daemon 的 origin。#18786 的第一轮评审抓到的就是这类问题：为一个只存在于另一台 daemon 上的会话打开了面板。

- PR② 最先产生远端记录，所以这个保护和它们一起交付。远端记录在标记里的那一行显示它的状态，点击时说明这个会话运行在那个 daemon 上，而不是打开本地面板。
- 不认识新增 `daemonLink` 字段的客户端，会在 A 上查找这个会话 id，结果什么也找不到。会话 id 是随机的 UUID，所以它不会打开别人的会话。

#### 打开 B 上的会话

- **浏览器保存了到 B 的远程连接时**（Web Shell 的多 daemon 支持，#13727）：
  - 点击标记时，向每个已连接的 daemon 查询这个会话 id。
  - 右侧面板的会话标签连到有这个会话的 daemon：`DaemonSessionProvider` 拿到那个 daemon 的 `baseUrl`，以及浏览器自己为它保存的 token。
  - 审批、回答和停止（#18832 合入后）直接发给 B，用的是浏览器自己的访问权限，由 B 执行它自己的权限配置。A 的关联密钥不参与。
- **按会话 id 而不是按地址匹配是有意的。** A 连 B 用的地址和浏览器连 B 用的 origin 常常不同，比如经过隧道。
- **没有任何已连接的 daemon 有这个会话时，** 这一行会说明会话运行在那个 daemon 上，加一个到它的远程连接就能打开。
- **`qwen-session://` 链接**增加 `daemonLink` 参数，按同样的方式打开。
- **PR③ 的主要风险。** 面板里的文件预览和产物链接，必须用面板所连的 daemon，而不是页面的 daemon。fan-out 模块自己也写着完整的多 provider 支持还没完成。

## 步骤

0. **同一个 daemon 内，`first-turn` 启动进标记：** #18943，PR #18957（尚未合并）。它本身就有用，第 1、2 步的 `first-turn` 记录也依赖它。
1. **PR① B 端。** 授权及其命令、两条路由、按授权计的并发上限、父会话标记和来源标签。可以对一个 daemon 用 `curl` 验收，包括经过 Remote Access 监听器。
2. **PR② A 端。**
   - 关联及其命令、`daemon` 参数及其规则和批准文本、异步解析。
   - 代理启动器、存活判断和失联处理。
   - 标记记录上的 `daemonLink`，以及会话链接保护。
   - 两个 daemon 之间的端到端测试。
3. **PR③ Web Shell。** 通过浏览器自己的连接打开 B 上的会话，以及带 `daemonLink` 的 `qwen-session://` 链接。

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
  - 本设计为子会话定义了这样一套契约：记录写明会话在哪台 daemon 上（`daemonLink`）以及会话 id，浏览器用自己的连接打开它，目标执行它自己的权限配置。
  - 如果 Host 的原生会话就是 Host daemon 上的一个会话，同一套契约也能打开它。
  - 我们建议在 #18776 里把记录字段和打开路径一次定下来。
  - 浏览器连不上目标时，运行的审批仍然经协调端传递，子会话的审批却没有这样的路径，而且两者都打不开会话本身。我们建议这部分也在 #18776 里，作为两者共用的一条路径来确定。
- **#17419**（同一个 daemon 内跨 workspace 的 Agent Collaboration）不受影响。
- **SSH workspace：** 如果需求只是在另一台机器上执行命令，它可能已经够用。本设计针对的是必须在 B 自己的运行时下完成的工作。

## 风险

- **每个未结束的启动都在 B 上占一个连接。** 每个授权的上限和流准入，保证已关联的 daemon 挤不掉操作者自己的浏览器。
- **失联后，工作仍在运行，但 A 上看不到。** 它在 B 自己的 Web Shell 里仍然可见，A 的提示也会说明这一点并给出会话 id。
- **上面说的检查窗口。**
- **PR③ 中面板的页面级上下文。**

## 验证

- **PR①，单元测试：**
  - 存的是哈希，密钥只打印一次；
  - 状态表的每一行；
  - 同一授权下声明的两个调用方共用一个上限计数；
  - 父会话标记在重启后仍阻止委派，并且在子会话过滤中匹配不到任何本地会话；
  - 来源显示 B 的标签；
  - 声明为 `yolo` 也不会调高子会话的模式；
  - 关闭流不会取消这一轮；
  - 撤销会结束已打开的流。
- **PR①，手工验证：** 经 Remote Access 监听器用 `curl` 做解析和启动。
- **PR②，单元测试：**
  - 未知的关联名被拒绝，并列出已配置的名字；
  - B 的拒绝被原样转达；
  - `daemon:` 的 deny 和 ask 规则；
  - 各模式下的批准路径；
  - 批准文本；
  - 事件表的每一行；
  - 两种模式下的失联，以及 60 秒空闲上限；
  - 不重发；
  - 会话链接保护。
- **PR②，端到端：** 同一台机器上的两个 daemon，各用自己的 home 和端口。
  - `first-turn` 启动按 B 的 `QWEN.md` 作答。
  - `sent` 启动的完成通知送达 A。
  - 在 B 自己的 Web Shell 里审批时，A 的标记依次显示运行中、等待和完成。
  - 启动过程中撤销授权，A 上会报告出来，B 的这一轮照常完成。
- **PR③，端到端：** 浏览器保存了到 B 的连接时，标记能打开 B 的会话，并在那里回答审批；没有保存连接时，标记显示提示。

## 验收标准

A 上有一个名为 `devbox`、指向 B 的关联，B 上有一个针对 workspace W 的授权。模型调用 `create_sub_session`，参数为 `daemon: "devbox"` 和 `workspace: "W"`：

- `first-turn` 返回 B 的回答，它是在 W 的指令和设置下产生的。
- `sent` 立即返回，A 稍后收到完成通知。
- A 的标记一直显示这次启动，直到 B 的这一轮结束，包括它在等审批的时候。
- B 上的子会话不能再创建子会话。
- 子会话的模式永远不高于 W 在 B 上自己的模式。
- 没有授权或授权被撤销后，B 拒绝请求。
- 模型无法连到 A 的操作者没有关联的 daemon。

## 待定问题

- PR③ 之后，人的 `/send` 是否也应该能发到 B 上的会话？
- daemon 是否应该有稳定的身份，让记录和浏览器连接无需逐个询问已连接的 daemon 就能对上？
- 授权的密钥是否支持原地轮换（标签不变、换新密钥），还是只能撤销后重新签发？
