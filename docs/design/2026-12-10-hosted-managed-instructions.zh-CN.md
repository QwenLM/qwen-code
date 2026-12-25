# 从 Managed 存储读取 Hosted 指令

[English](2026-12-10-hosted-managed-instructions.md) | [简体中文](2026-12-10-hosted-managed-instructions.zh-CN.md)

- **日期：** 2026-12-10
- **状态：** 提议中
- **取代：** [Hosted Workspace 项目上下文](2026-10-01-hosted-workspace-context.zh-CN.md)（#13168）中的 Runtime 读取，并回答该设计关于持久化 pin 的未决问题
- **扩展于：** [Hosted Session 的层级 Workspace 指令](2026-12-23-hosted-hierarchical-instructions.zh-CN.md)，提议按工作目录支持嵌套的 `QWEN.md` 和 `AGENTS.md`
- **相关：** [Hosted Harness 私有协议](2026-09-21-hosted-harness-private-protocol.zh-CN.md)、[Managed Workspace 绑定契约](2026-09-25-managed-workspace-binding-contract.zh-CN.md)、[External Hosted Workspace](2026-10-25-external-hosted-workspace.zh-CN.md)

## 1. 问题陈述

Hosted 模型 turn 以 `safeMode: true` 运行，所以 core 从不从 Harness 主机加载
`QWEN.md` 或 `AGENTS.md`。目前只有 Workspace 这一层指令，它经由 `workspace-context`
Runtime control 送到模型：该 control 在 `HostedWorkspaceToolTurn.acquire()` 里读取
Session 目录下的 `QWEN.md` 和 `AGENTS.md`，读到的文本缓存在已挂载 Session 的内存中。
之后由 `Config.setUserMemory` 注入，再由 `refreshSystemInstruction` 重建 system instruction。

Runtime 是懒获取的：要等第一个需要 Workspace 的 tool batch 才会获取。由此产生三个问题。

**覆盖面。** 有几类绑定了 Workspace 的 Session 永远收不到这些指令：

- 既没有 tool profile 也没有 memory 的 Session：没有 tool turn。
- memory-only Session：有 tool turn，但没有 Workspace 工具，所以从不获取 Runtime。
- `confined` shell profile：代码里显式跳过读取。
- 不属于 Workspace shell profile 的 MCP Session：读取位于 `fileBackupsEnabled` 分支内，因此被跳过。
- workflow launch turn：没有 tool turn。

即使是会读取的 Session，也有两种情况拿不到指令：

- Session 的第一次模型请求发出时不带指令。`hosted-harness-model.test.ts` 固定了
  `refresh → request → inject → refresh → request` 这个顺序。
- 缓存只在内存里，所以每次冷重开都从空开始。

一个从不调用 Workspace 工具的 turn，回答时不带指令。

**性能。** 有两项开销：

- 第一次 Workspace 工具调用在派发前，要多等一次 Runtime control 往返。
- 每个新建或重开的 Session，在第一个 turn 中途都会更换一次 system instruction。
  模型服务端的前缀缓存从 system instruction 开始，所以这次更换会让整个已缓存的前缀失效。
  这一点是推断，尚未实测。

**没有用户层。** 本地 CLI 会在项目文件之前加载 `~/.qwen/QWEN.md` 和 `~/.qwen/AGENTS.md`。
Hosted 没有对应的东西：

- Harness 主机的 home 目录不是用户的。
- 个人记忆（`ma_memory_store`）是检索式召回，结果追加在 prompt 后面，不是常驻指令。

现有设计还列出了两个已知的过期缺口：已提交的 cwd 变更后仍沿用旧目录的规则；
shell 命令修改指令文件不会被察觉。

## 2. 目标与非目标

目标：

- 每个 Session 从第一次模型请求起就带上用户指令和 Workspace 指令。
  无论它用什么 tool profile，也无论它是否获取过 Runtime。
- 文本在整个 Session 内保持不变，因此 system instruction 不会因它而改变。
- 任何 turn 路径上都没有 Runtime 往返。
- 什么都不配置时，已有 `QWEN.md` 或 `AGENTS.md` 的 Workspace 继续可用；
  没有设置个人指令的用户使用 operator 配置的官方默认值。

非目标：

- 跟随仓库内文件的实时修改。这是有意的语义变更，见 §4。
- 按工作目录区分的指令、层级发现、`@import`、rules 目录。按目录的层级文件已在
  [层级 Workspace 指令](2026-12-23-hosted-hierarchical-instructions.zh-CN.md)中提议。
- 编辑指令的 Web Shell UI。这是后续工作。
- 上传用户本机的 `~/.qwen/QWEN.md`。这是客户端的后续工作。

## 3. 方案

### 3.1 层级与顺序

新增两层，都存放在 Managed 存储中，每个 Session 只 pin 一次。pin 发生在 Harness
第一次创建该 Session 时，也就是 admission 之后紧接着的那次派发；本文中的"admission"
指的就是这个时刻。`contextWithInstructions` 按以下顺序拼接：

```
agent instructions → extension instructions → Skills catalog
  → plan-mode instructions → todo context
  → user instructions → Workspace instructions
```

用户指令排在 Workspace 指令之前，与本地 CLI 中全局文件排在项目文件之前一致。
更具体的一层放在最后。

### 3.2 Workspace 指令记录

在 V1 baseline 中给 `ma_workspace` 加三个可空列。这三列要么全为 `NULL`，要么全部有值。

| 列                      | 含义                                                                         |
| ----------------------- | ---------------------------------------------------------------------------- |
| `instructions_revision` | `BIGINT UNSIGNED`。`NULL` 表示从未设置，此时走默认值（§3.3）。每次变更加一。 |
| `instructions_source`   | `API` 或 `IMPORTED`                                                          |
| `instructions_text`     | `MEDIUMTEXT`，UTF-8 最多 64 KiB，存放要注入的原文。`''` 表示不要指令。       |

`CHILD_GIT` Workspace 没有自己的记录，解析其根 Workspace 的记录。

### 3.3 Workspace 默认值：一次性导入

Session admission 时，如果其 Workspace 的 `instructions_revision` 为 `NULL`，就导入一次：

1. **读取。** 从 Workspace 根目录（而不是 Session 的 `cwdRelative`）依次读取
   `QWEN.md`、`AGENTS.md`。读取走现有的 `WorkspaceFileStore` 路径：`LOCAL` 存储用
   `WorkspaceFileProcess`，`SSH_LOCAL` 用 `SshWorkspaceFiles`，不涉及 Session Runtime。
   现有的限定规则继续适用：
   - 真实路径必须留在根目录内。
   - 只读普通文件。
   - 两个文件名指向同一个物理文件时只读一次。
   - 缺失或读不了的文件跳过。
2. **格式与上限。** 导入沿用现在的分段格式
   （`--- Context from: <name> --- … --- End of Context from: <name> ---`）。
   合并后上限为 64 KiB，超出时以截断说明结尾。现有 `read` 操作单个文件上限 24 KiB、
   stdout 上限 64 KiB，所以导入需要一个专用的 worker 操作，在这个预算内返回两个文件。
   两个文件放不下时，每个文件截到同一个长度：短文件保持完整，任何一个文件都不会因为另一个而丢光全部文本。
3. **写入。** 用条件更新（`… WHERE instructions_revision IS NULL`）写入 revision 1，
   来源为 `IMPORTED`。两个 admission 并发时，失败的一方重读胜出者写入的记录。
   读取在任何事务之外进行。
4. **没有文件访问能力的存储类型。** 对 `EXTERNAL`、`CSI`、`EPHEMERAL` 存储，
   服务端读不到文件。如果 admission 时记录仍未设置，导入记录 revision 1，文本为 `''`，
   之后不再重试。`EXTERNAL` Workspace 通常在 materialize 时就已经有了记录（见下文）。
   文本被 store 拒绝的文件（例如含 NUL 字符）同样只记录一次 `''`，不会在每次 admission 时重新读取。
5. **临时性失败。** reader 繁忙、超时或进程失败时，什么都不记录。
   本次 admission 的 Session 没有 Workspace 指令，下一次 admission 会再试。
   admission 本身永远不会因为导入而失败。

对 `EXTERNAL` 存储，由 operator 在 materialize Workspace 时提供文件。服务端读不到这类存储，
但 operator 的系统在那个时刻已经持有这些文件。`workspace:materialize-external`
新增一个可选字段 `instructionFiles`：

- **格式。** 一个 `{name, text}` 条目列表：
  - `name` 为 `QWEN.md` 或 `AGENTS.md`，按此顺序，每个最多出现一次。
  - 每个 `text` 最多 64 KiB 的 UTF-8。
  - 两个文件名是同一个物理文件时，operator 只发送一次。
- **拼接。** 服务端按第 2 步的方式拼接这些条目，包括 64 KiB 上限和截断说明。
- **写入。** 在创建 `ma_workspace` 的同一事务中写入 revision 1，来源为 `IMPORTED`。
- **空列表或省略。** 空列表记录 `''`。省略该字段则记录保持未设置，第一次 admission 按第 4 步记录 `''`。
- **幂等。** 该字段计入请求的幂等摘要。完全相同的重试返回原回执。
  同一个 key 下文件内容变化返回 `idempotency_conflict`。
- **请求体上限。** 封闭请求体的上限从 16 KiB 提高到 160 KiB。
- **后续修改。** materialize 永远不会改写这条记录。仓库文件变化时，operator 通过 §3.5 的
  Workspace 指令 operator 端点同步。用户也可以通过公开 API 编辑。
- **文档。** [External Hosted Workspace](2026-10-25-external-hosted-workspace.zh-CN.md)
  中 slice A 的描述在同一变更中更新。

### 3.4 用户指令与官方默认值

用户记录存放在新表 `ma_user_instructions` 中：

- 每个 `(tenant_id, actor_key)` 一行。`actor_key` 与 `ma_session.owner_actor_key`
  是同一种原始 actor 身份。
- `revision`：`BIGINT UNSIGNED`。
- `text`：`MEDIUMTEXT`，UTF-8 最多 64 KiB。`''` 表示显式不要。
- 没有这一行表示从未设置。

官方默认值是新表 `ma_default_user_instructions` 中按 tenant 存放的记录：

- 每个 `tenant_id` 一行。
- `revision`：`BIGINT UNSIGNED`。
- `text`：`MEDIUMTEXT`，UTF-8 最多 64 KiB。
- 没有这一行表示该 tenant 没有默认值。
- 只有 operator 能写，通过 §3.5 中的 operator 端点。修改后对之后 admission 的 Session 生效，无需重启。

admission 时，用户层按 Session 所有者（`COALESCE(owner_actor_key, creator_actor_key)`）
解析如下：

| Session            | 用户层                                             |
| ------------------ | -------------------------------------------------- |
| 所有者有记录       | 所有者的 `text`。`''` 表示不要，同时也关闭默认值。 |
| 所有者没有记录     | 官方默认值                                         |
| Session 没有所有者 | 官方默认值                                         |

个人文本作用于所有者拥有的每个 Session，包括 Workspace Session，与本地的
`~/.qwen/QWEN.md` 一致。Workspace Session 不是 owner-only 的：对该 Workspace 有读权限的人
都能读取它，因此能从输出中看到这些指令的效果，也可以让模型把它们打印出来。用户 API 文档会写明：
用户指令用来放偏好，不要放机密。

### 3.5 API

Workspace 端点仿照现有的 Workspace extension settings 端点，访问规则也相同：

- `GET /v1/agents/workspaces/{workspaceId}/instructions` 返回 `{revision, source, text}`。
  默认值尚未生成时返回 `{revision: null}`。
- `POST /v1/agents/workspaces/{workspaceId}/instructions` 接受 `expectedRevision`
  （记录未设置时为 `null`），以及以下两者之一：
  - `text`：设置来源为 `API`。`''` 表示显式关闭指令。
  - `importFromWorkspace: true`：立即执行 §3.3 的读取，并设置来源为 `IMPORTED`。
    读取失败时返回错误，不做任何改动。在 `EXTERNAL`、`CSI`、`EPHEMERAL` 存储上
    返回 `workspace_files_unsupported`。

用户端点只访问已认证 actor 自己的记录：

- `GET /v1/agents/me/instructions` 返回 `{revision, text}`；该 actor 从未设置时返回
  `{revision: null}`。
- `POST /v1/agents/me/instructions` 接受 `{text, expectedRevision}`。

`expectedRevision` 过期时返回冲突。超过 64 KiB 的文本会被拒绝。
OpenAPI 契约在同一变更中更新。

公开端点之外，还有两个只供 operator 使用的端点。

**官方默认值。** 默认值没有公开端点：

- `GET /internal/managed-workspaces/v1/default-user-instructions` 返回
  `{revision, text}`；该 tenant 没有默认值时返回 `{revision: null}`。
- `POST /internal/managed-workspaces/v1/default-user-instructions` 接受
  `{text, expectedRevision}`。设为 `''` 与没有默认值效果相同。

**Workspace 指令。** operator 在仓库文件变化后用这个端点同步：

- `GET /internal/managed-workspaces/v1/workspaces/{workspaceId}/instructions`
  返回 `{revision, source, text}`，与公开的 `GET` 相同。
- `POST /internal/managed-workspaces/v1/workspaces/{workspaceId}/instructions`
  接受 `{instructionFiles, expectedRevision}`：
  - `instructionFiles` 的格式和拼接方式与 materialize 时相同（§3.3），空列表记录 `''`。
  - 写入来源为 `IMPORTED`，revision 加一。
  - 接受所有存储类型。对 `EXTERNAL` 存储，它是同步仓库文件的唯一途径，
    因为 `importFromWorkspace` 读不到这类存储。
  - operator 先读取。`expectedRevision` 防止它覆盖自己没看到的用户 API 编辑。

两个 operator 端点的规则如下：

- **守卫。** 它们使用与 `storage:register-external` 和 `workspace:materialize-external`
  相同的守卫：
  - 显式的 loopback 监听端口；
  - loopback 本地地址和对端地址；
  - Broker bearer 凭据；
  - tenant header。

  这个守卫目前是 `ExternalStorageRegistrationController` 里的私有方法 `requireOperator`，
  需要移到共用的位置。

- **授权。** 公开的 Workspace 或用户授权都无法访问它们，因此任何用户都不能借此修改整个 tenant 的默认值。
- **请求体。** JSON 请求体是封闭的，上限 160 KiB，与 materialize 相同。
- **限制。** 冲突和大小限制与公开端点相同。
- **重试。** 如果一个 `POST` 的 `expectedRevision` 只落后一个版本，且它的写入结果与已存储的记录完全相同，
  则返回该记录，而不是冲突。因此丢失响应后的重试是安全的。
- **清单。** 与其他 operator 端点一样，它们不进入公开 OpenAPI 契约，但要加入路由准入清单和能力清单。

### 3.6 Session 快照

快照就是这两个 Session 资源本身，由 `JdbcManagedSessionInstructions.pin` 在 Harness
第一次创建 Session 时发布：

1. **解析。** 文本在任何事务之外解析，因为 Workspace 导入可能需要读文件。
2. **发布。** 在 Session 行锁下，把每个非空的层发布为内容寻址的资源，kind 为
   `managed-workspace-instructions` 或 `managed-user-instructions`，发布方式与
   `managed-agent-instructions` 相同。
3. **先 pin 者胜。** 已持有这类资源的 Session 返回同样的 ref，因此 Harness create 重试结果一致。

重开和 takeover 从保存的 Session definition 中读取 ref，所以之后通过任何端点做的修改
（包括默认值），只影响修改之后创建的 Session。child Session pin 父 Session 的文本。
没有绑定 Workspace 的 Session 没有 Workspace 层。两层都为空的 Session 什么都不发布，
下次 create 时会重新解析。

### 3.7 Harness 协议与使用

- **能力门控。** Harness 声明一个新的能力特性 `managed-instructions/1`。
  只有 Harness 声明了它，Java 才发送新字段，做法与 Session Skills 相同。
- **字段。** `createSession` 只在 create 时携带 `workspaceInstructionsRef` 和
  `userInstructionsRef`。两者都是持久化资源（kind 分别为
  `managed-workspace-instructions` 和 `managed-user-instructions`，schema 版本 1，
  最多 64 KiB），发布方式与 `managed-agent-instructions` 相同。某一层为空时不发送它的 ref。
- **持久化。** Harness 把两个 ref 存进 Session definition。重开和 takeover 从保存的
  definition 中读取，与 `agentDefinition.instructionsRef` 的模式相同。
- **读取。** Session 打开时，Harness 读取两个资源，校验字节长度和 sha256，
  并在任何 Turn 开始前填好两个 slot。由于 slot 在打开时就已填好，第一次请求就带上了文本，
  并且文本在 Session 内不会改变。workflow launch Turn 按同样的顺序，把这两层设为其 `agent()`
  调用所用 config 的 memory。
- **诊断。** 上下文用量报告两个 `instructionFiles` 条目：`User instructions`
  和已有的 `Workspace instructions`。

### 3.8 删除项

Runtime 路径及其失效逻辑全部删除：

- `workspace-context` provider 操作：
  - TS：`MANAGED_WORKSPACE_CONTEXT_FILES`、protocol 分支、`ManagedRuntimeProviderWorker.control`、
    `ManagedToolExecutor.readWorkspaceContext`。
  - Java：`ProviderRuntimeProtocol`、`HttpRuntimeTransport`、
    `WorkspaceRuntimeTransport.requireExternalControl` 中的放行。
  - `HostedWorkspaceBroker.workspaceContext()`。
- `HostedWorkspaceToolTurn.fetchWorkspaceContext` 及其调用点。
- 缓存失效逻辑：
  - `touchesWorkspaceContext`。
  - 原生 Write/Edit 触发的失效。
  - 文件 rewind 触发的失效。
  - 重新 acquire 和 question-child 触发的失效。
- `HostedWorkspaceContextSlot` 上的 `write` 和 `invalidate`。

`HostedWorkspaceBroker.readWorkspaceContext()` 从 capabilities 读取 cwd 和
context revision，与本设计无关，保留。model recovery 记录中的 `workspaceContext`
字段保持不变。

## 4. 设计决策与理由

| 决策                                                                      | 被否决的替代方案                              | 理由                                                                                                                                                                                                                            |
| ------------------------------------------------------------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Managed 存储是唯一来源，不再按 Session 读取仓库文件。                     | DB 文本与保留的 Runtime 读取叠加。            | 保留 Runtime 读取，那部分仍有首次请求为空、turn 中途换 prompt 和往返的问题，目标只能达成一半。单一来源还意味着模型写入的文件不能再改写它之后的 system instruction。                                                             |
| Workspace 默认值为一次性导入。                                            | 默认为空。                                    | 默认为空会让所有已有 `QWEN.md` 的 Workspace 悄无声息地失去指令。                                                                                                                                                                |
| Workspace 默认值为一次性导入。                                            | 每次 Session admission 都读文件。             | `LOCAL` 读取会启动一个 Node 进程（`HostCommandRunner`，15 秒超时）。每次 admission 都这样做，等于把 Runtime 往返换成了进程启动。                                                                                                |
| 每个 Workspace 一份记录，在根目录读取。                                   | 按 `cwdRelative` 区分。                       | 更简单，同时消除了 cwd 变更导致的过期缺口。                                                                                                                                                                                     |
| 用户层属于 Session 所有者。                                               | 触发该 Turn 的 actor。                        | channel、cron、automation Session 的触发者可能不是所有者。所有者在整个 Session 内不变，这正是 pin 住的快照所需要的。                                                                                                            |
| 个人用户文本用于所有者拥有的每个 Session。                                | 只用于 owner-only Session。                   | Managed 只对没有 Workspace 或绑定了个人记忆的 Session 设置 `owner_only`，更严格的规则几乎永远不会应用个人文本。本地 CLI 也在所有地方应用 `~/.qwen/QWEN.md`；API 文档写明文本对 Session 的读者可见。                             |
| 官方默认值是 Managed 存储中按 tenant 存放的一行。                         | 服务端配置文件。                              | 文件修改要重启，且每个副本上必须完全相同。数据库中的一行对下一次 admission 立即生效、在所有副本上一致、可以按 tenant 区分，并有 `expectedRevision` 保护。                                                                       |
| `EXTERNAL` 文件由 operator 在 materialize 时提供。                        | 新增 provider 读取操作，或只用 API。          | operator 的系统在那时已持有这些文件，因此不需要新的 provider 契约，也不需要 Runtime。只用 API 会让 `EXTERNAL` Workspace 没有自动的指令。                                                                                        |
| operator 可以随时通过自己的端点同步 Workspace 指令。                      | 只能在 materialize 时提供，或只能用公开 API。 | operator 的系统知道仓库何时变化。公开 API 需要一个有 Workspace 权限的用户身份，operator 的自动化流程没有这样的身份。                                                                                                            |
| 只有 operator 能写默认值。                                                | 公开端点。                                    | 公开 API 没有 tenant 管理员角色，公开端点会让任何用户都能修改整个 tenant 的默认值。                                                                                                                                             |
| 所有内容在 Session 第一次 Harness create 时以 Session 资源的形式 pin 住。 | 实时读取记录；或把文本记进创建回执。          | 保持 system instruction 稳定、Harness create 重试结果确定，与 agent revision 和 Session Skills 一致。创建回执中是一份严格校验、带版本的快照，多个读取方按精确的键检查它；使用资源不需要改动它，Workspace 恢复也已经会遍历资源。 |

## 5. 约束、风险与缓解

- **用户可见的行为变化。** 这些变化写进 README 和 API 参考：
  - 导入之后对仓库 `QWEN.md` 或 `AGENTS.md` 的修改，要调用 `importFromWorkspace` 才生效。
  - 位于子目录的 Session 不再读取该子目录的文件。
  - `EXTERNAL` Workspace 的 Workspace 指令只来自 operator 传入的内容（materialize 时，
    或之后通过 operator 端点），或者来自用户通过 API 的编辑。`importFromWorkspace` 读不到这类存储。
  - `CSI` 和 `EPHEMERAL` Workspace 没有自动的 Workspace 指令，需要通过 API 设置。
  - 如果 operator 为该 tenant 设置了官方默认值，所有者没有记录的 Session 现在会收到它。
- **导入延迟。** 在 `LOCAL` 或 `SSH_LOCAL` 上，每个 Workspace 的第一次 admission 要付出一次文件读取。
  在 `LOCAL` 上它受 15 秒进程超时约束。之后的 admission 不再有这项开销。
- **版本偏差。** Managed Agent 尚无正式发布（V1 baseline 政策），因此 Server 和 Harness 一起发布。
  在新旧版本混跑期间，旧版 Harness 配新版 Server 时拿不到 Workspace 指令：它没有声明
  `managed-instructions/1`，所以收不到 ref，而 Server 会拒绝它的 `workspace-context` control。
  新版 Harness 配旧版 Server 时收不到 ref，也就什么都不注入。不提供回退。
- **大小。** 每层上限 64 KiB，因此两层合计最多给 system instruction 增加 128 KiB。
  导入时与现在一样，截断并附说明。

## 6. 验证计划与验收标准

Java（含 MySQL IT）：

- 并发 admission 只导入一次。
- 不支持的存储类型，以及文本被 store 拒绝的文件，只记录一次 `''`。
- 临时性读取失败什么都不记录，admission 仍然成功。
- Workspace API（设置、导入、过期 `expectedRevision`）的行为符合规定，且对 `EXTERNAL`
  调用 `importFromWorkspace` 返回 `workspace_files_unsupported`。
- 带 `instructionFiles` 的 materialize：
  - 与 Workspace 在同一事务中写入 revision 1。
  - 完全相同的重试返回原回执。
  - 同一个 key 下文件内容变化返回冲突。
  - 超大的文件、未知或重复的文件名、顺序错误都会被拒绝。
- 用户 API 只返回调用者自己的记录。
- 用户层遵循 §3.4 的表，包括 `''` 会关闭默认值。
- pin 时每个非空层只发布一次，create 重试返回同样的 ref，child Session 得到父 Session 的文本。
- 两个 operator 端点：
  - 拒绝未通过 operator 守卫的请求。
  - 拒绝过期的 `expectedRevision`，以及超过 64 KiB 的文本或文件。
  - 对丢失响应后的重试返回已存储的记录。
  - 修改无需重启即可作用于下一次 admission。
- Workspace operator 端点对 `instructionFiles` 的拼接与 materialize 完全一致，并写入来源 `IMPORTED`。
- 同一 Session 的 create 重试重发同样的 ref。
- child Session 复制父 Session 的快照。

TypeScript：

- 模型测试：第一次请求前两层就已存在，顺序符合 §3.1，且不会因它们在 turn 中途调用
  `refreshSystemInstruction`。这取代现有的"两次请求之间 `inject`"顺序测试。
- Session 测试：重开和 takeover 使用保存的 ref；digest 不匹配时拒绝打开。
- no-tool、memory-only、confined、workflow Session，以及不属于 Workspace shell profile 的 MCP Session，都能收到文本。

E2E：

- 有 `QWEN.md` 的 Workspace，第一次请求的上下文用量中就显示 `Workspace instructions`。
- 修改 `QWEN.md` 后，新 Session 不受影响。
- 调用 `importFromWorkspace` 之后，下一个 Session 能看到修改。
- operator 同步了 `EXTERNAL` Workspace 修改后的 `QWEN.md` 之后，下一个 Session 能看到修改，
  正在运行的 Session 保持原快照。
- 带 `QWEN.md` materialize 的 `EXTERNAL` Workspace，第一次请求就显示
  `Workspace instructions`，且没有发出 `workspace-context` control。
- 用户层：Session 显示其所有者的 `User instructions`；所有者没有设置时显示默认值。

性能，在新建和重开的 Session 上对比改动前后：

- 到第一个工具结果的时间。
- 第一个 turn 第二次请求的缓存 prompt token 数。
- 冷启动基准。

满足以下全部条件即验收：

- 上述每一类 Session 从第一次请求起都带上两层指令。
- 没有任何 Hosted turn 发出 `workspace-context` control。
- §3.8 的删除全部完成。
- 性能对比没有退化。

## 7. 未决问题

- `LOCAL` 和 `SSH_LOCAL` 在注册时是否也应提前执行导入，把它移出第一个 Session 的 admission 路径？
- Web Shell API 是否应镜像这些端点以支持设置 UI？这是后续工作。
