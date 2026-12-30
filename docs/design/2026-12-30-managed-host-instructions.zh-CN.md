# Managed Agent 宿主提供的 Session 与 Turn 指令

[English](2026-12-30-managed-host-instructions.md) | [简体中文](2026-12-30-managed-host-instructions.zh-CN.md)

状态：提案，并在同一变更中实现。Issue：
[#23209](https://github.com/QwenLM/qwen-code/issues/23209)。相关：
[Shell 环境变量](2026-12-27-managed-shell-environment.zh-CN.md)（#22813）、
[Hosted 指令](2026-12-10-hosted-managed-instructions.zh-CN.md)、
[#23221](https://github.com/QwenLM/qwen-code/issues/23221)（禁用 Skill）。

## 问题与现状

数据平台这类宿主掌握模型需要的事实和规则，例如当前项目、该项目适用的规则，以及用于
生成链接的控制台 URL。它们在不同 Session 之间不同，也可能在同一 Session 的两个
Turn 之间变化。现有渠道都不合适：

- **`AgentDefinition.instructions`** 属于定义本身。每个用户或项目都要有自己的定义。
- **用户指令和 Workspace 指令**在 Harness 首次创建 Session 时固定。之后的修改只影响
  新 Session，而且影响所有新 Session，而不是某一个。
- **写进用户消息的文本**会留在历史中，切换后模型仍会看到旧项目的规则。用户也会看到
  这段文本，而不由宿主提交的 Turn 永远拿不到它。
- **`UserPromptSubmit` Hook** 可以追加上下文，但宿主无法指定某个已受理的 Turn 对应
  哪一段确切文本。

#22813 已经为 Shell 变量解决了同样的生命周期问题：Session 默认值、单个 Turn 的覆盖，
以及在 Turn 受理时冻结的结果。本设计把这套生命周期用于发给模型的文本。

## 目标与范围边界

- 宿主可以设置、替换和清除 Session 的附加指令，并可为单个 Turn 替换或停用。
- 一个 Turn 的每个主模型请求都带有该 Turn 受理时生效的文本，经过工具调用、审批、重试
  或在另一个 Harness 上恢复之后也一样。
- 用户消息、用户指令、Workspace 指令和 `AgentDefinition` 都不变。
- 不使用该功能的调用方没有任何变化：没有新的载荷字段，功能关闭时没有新的 SQL 语句，
  摘要不变。

不在范围内：

- 机密。文本未加密存储，模型也可能复述它。
- 通过这段文本做访问控制。它只引导模型，不强制任何事情。
- 排队用户消息的逐条取值。启动新 Turn 的排队消息使用当时的 Session 文本；加入正在运行
  的 Turn 的消息使用该 Turn 的文本。
- Web Shell、ACP 和用户消息队列 API 中的字段，以及 Web Shell 界面。从这些入口提交的
  Turn 使用 Session 的文本。
- Hosted Harness 之外的 `qwen serve`。
- 禁用 Skill（#23221）。只共用第 5 节的内部查询。

## 方案

### 1. 开关与权限

`qwen.managed-agent.host-instructions-enabled` 用于启用该功能，默认为 `false`。

设置文本所需的权限与向该 Session 发送消息相同：Workspace 的 `OPERATOR` 角色；对没有
Workspace 的 Session，则是能看到该 Session 的调用方。所有能读取该 Session 的人都能
读取这段文本。

服务器只知道租户和 actor，无法区分宿主和以同一身份直接调用公开 API 的终端用户。因此，
只有宿主不让终端用户直接访问这些路由时，这段文本对终端用户才是只读的。运维文档必须
写明这一点。

与 Shell 变量不同，该功能既不需要 Shell，也不需要 Workspace。

### 2. 公开 API

`POST /v1/agents/sessions` 接受可选的字符串 `additional_instructions`：

```json
{ "agent_id": "qwen-code", "additional_instructions": "Current project: alpha" }
```

`GET /v1/agents/sessions/{sessionId}/instructions` 返回 Session 的文本：

```json
{
  "object": "agent.session.instructions",
  "session_id": "…",
  "revision": 1,
  "additional_instructions": "Current project: alpha"
}
```

从未有过文本的 Session 返回版本 `0` 和空字符串。

对同一路径 `PUT` 会替换文本。它需要 `Idempotency-Key` 请求头，以及调用方上次读到的
版本：

```json
{ "expected_revision": 1, "additional_instructions": "Current project: beta" }
```

`POST /v1/agents/sessions/{sessionId}/events` 在 `agent.session.input.message` 上接受
该字段，只对该 Turn 生效：

```json
{
  "type": "agent.session.input.message",
  "input": [{ "type": "input_text", "text": "…" }],
  "additional_instructions": "Current project: gamma"
}
```

| 位置          | 省略                        | `""`             | 文本        | `null` |
| ------------- | --------------------------- | ---------------- | ----------- | ------ |
| 创建 Session  | 无文本                      | 无文本           | 设置        | 拒绝   |
| Session `PUT` | 拒绝                        | 清除             | 设置        | 拒绝   |
| Turn          | 使用 Session 的文本（若有） | 该 Turn 没有文本 | 用于该 Turn | 拒绝   |

Turn 的文本整体替换 Session 的文本，两者从不拼接。

文本最多 65,536 个 UTF-8 字节，与其他指令层相同，且必须是不含 NUL 的合法 Unicode。该
上限独立于用户消息和 Shell 变量的上限。文本从不截断。

错误信息从不包含文本内容：

| 代码                                        | 状态码 | 含义                                     |
| ------------------------------------------- | ------ | ---------------------------------------- |
| `invalid_request`                           | 400    | 不是字符串、含非法字符，或不在消息事件上 |
| `instructions_too_large`                    | 413    | 超过 65,536 字节                         |
| `additional_instructions_revision_conflict` | 409    | 已有其他修改先行生效                     |
| `unsupported_feature`                       | 409    | 功能关闭，或 Harness 不支持              |

子 Session 对 `PUT` 返回 `unsupported_feature`，因为它的文本来自父级。

该字段是请求摘要的一部分，但仅在出现时才计入，因此已有的幂等键保持原摘要。带 `""` 的
Turn 也算作出现。

### 3. 存储

文本按 Session 和内容只存一份，保存为不可变的 Session 资源，使用新的种类
`managed-host-instructions`。资源标识包含文本的 SHA-256，与用户层和 Workspace 层的
资源相同。其他位置只存储或发送引用（资源 ID、种类、长度和摘要），不包含文本。

迁移 `V21__managed_host_instructions.sql` 新增：

- `ma_session.host_instructions_resource_id`（null：没有文本）和
  `ma_session.host_instructions_revision`（零：从未使用）；
- `ma_turn.host_instructions_resource_id`，即冻结的结果（null：没有文本）。

该迁移不标记为兼容。旧服务器会受理 Turn 并在没有任何提示的情况下丢弃其文本。

`PUT` 的回执存储版本和资源 ID。重放时从资源中读取该版本的文本。

凡是列出现有指令层种类的地方，都必须登记新种类：服务器端的大小上限和发布、服务器端的
恢复读取，以及 Harness 端的引用解析和恢复会话。恢复流程已经会跟随受理记录中的引用。

### 4. 与 Turn 绑定

受理事务在锁定 Session 行之后计算该 Turn 的结果：字段出现时用 Turn 自己的文本，否则用
Session 的文本。新文本在同一事务中发布。之后才提交的 `PUT` 只影响后续 Turn。

Harness 在 prompt 请求中收到引用 `hostInstructionsRef`，并存入该 Turn 的受理记录。
重复请求若带有不同的引用，会以 `hosted_prompt_conflict` 拒绝。审批、重试和恢复都读取
已存储的记录。

运维方关闭该功能后，之后受理的 Turn 没有文本。已受理的 Turn 保留原有文本，Session 的
文本仍然保存。唤醒 Turn 是例外，见第 5 节。

### 5. 不由宿主提交的 Turn

**唤醒 Turn**（后台 Shell 结束、监视器输出一行、定时计划）由 Harness 启动，Harness 必须
向服务器查询它们的设置。Shell 变量使用 `shell-environment:query`。若每个功能各有一个
查询，每个唤醒 Turn 就会随功能增多而多发请求，因此本设计新增一个共用查询
`turn-settings:query`，返回为该 Turn 冻结的全部内容：

```json
{
  "shellEnvironment": { "PROJECT_ID": "alpha" },
  "hostInstructionsRef": { "resourceId": "…", "…": "…" }
}
```

- 功能关闭或没有值时，省略对应成员。
- 对已关闭的功能，既不读取也不保存任何内容。唤醒 Turn 恢复时会再次查询，因此如果运维方
  在此期间改变了开关，恢复后的 Turn 可能失去文本，也可能得到文本。
- 对同一输入 ID 的首个回答会被保存，之后重复返回。每个功能保留自己的回执，全部在同一
  事务中写入。Shell 变量沿用现有回执，因此由 v0.35.0 Harness 启动的唤醒 Turn 在由更新的
  Harness 恢复时，变量值不变。
- 至少启用一个功能时，写入授权带有标志 `turnSettings`。看到它的 Harness 使用共用查询；
  没有它时，Harness 仍使用 `shell-environment:query`。
- `shell-environment:query` 保留，因为 v0.35.0 已包含它。

#23221 可以在这个回答中增加一个成员。它的存储、版本和公开 API 与本设计保持独立。

**子 Agent、团队成员和 workflow 子任务**采用启动它们的父 Turn 的文本。Harness 把引用
写入启动记录。服务器从父级资源读取文本，并在创建子 Session 的事务中，将其发布为新子
Session 自己的资源和 Session 文本。父级之后的修改不影响正在运行的子任务。向已完成的
子任务发送消息会启动新的子任务运行，它采用发送消息的那个 Turn 的文本。

### 6. 在模型请求中的位置

Harness 把文本作为系统提示中指令部分的最后一层：

```
agent → 扩展 → Skill 目录 → plan 模式 → todo
  → 用户 → Workspace → 附加
```

它的标题是 `# Additional instructions`。workflow Turn 依次包含用户层、Workspace 层和
附加层。已挂载的 Session 按引用保留最近一次的文本，因此未变化的文本不会在每个 Turn
重新读取。

| 模型请求                              | 是否带有该文本               |
| ------------------------------------- | ---------------------------- |
| 主对话，该 Turn 的所有轮次            | 是                           |
| 从已保存快照重发的请求                | 是，快照中已包含             |
| workflow 的 `agent()` 调用            | 是                           |
| Turn 内复用其提示的压缩               | 是，它发送该 Turn 的系统提示 |
| 由用户或 API 启动的压缩               | 否，它不属于任何 Turn        |
| 权限分类器、prompt Hook、`btw`、recap | 否，它们使用各自的系统提示   |

分类器看不到这段文本，因此文本不能用来批准命令。

### 7. 文本可能出现的位置

| 位置                     | 规则                                              |
| ------------------------ | ------------------------------------------------- |
| 对话记录和 Session 事件  | 不显示；修改不产生事件                            |
| 上下文用量               | 一个条目 `Additional instructions`，只含 token 数 |
| Hook 输入                | 不传入                                            |
| Shell 变量               | 任何方向都不自动复制                              |
| 日志和错误               | 只有大小、版本和摘要                              |
| 默认设置下的遥测         | 不出现                                            |
| 记录内容的遥测或请求日志 | 出现，作为系统提示的一部分                        |
| 已保存的模型请求快照     | 出现；随 Session 删除                             |

运维方设置 `includeSensitiveSpanAttributes` 或启用模型请求日志后，会记录整个系统提示。
该功能不改变这一点。若从这些记录中去掉某一层，记录就会与实际发送的内容不一致。

### 8. 版本混用

支持该功能的 Harness 会声明 `host-instructions/1`。

| 旧的部分    | 结果                                                                                                       |
| ----------- | ---------------------------------------------------------------------------------------------------------- |
| Harness     | 服务器拒绝该字段和 `PUT`，并且不会把带有文本的 Session，或活动 Turn 带有文本的 Session，交给这个 Harness。 |
| 服务器      | 它不发送 `turnSettings` 或 `hostInstructionsRef`，因此新 Harness 的行为与目前相同。                        |
| 外部 Worker | 不受影响。发给 Worker 的请求没有变化。                                                                     |

## 设计决策与理由

- **用引用而不是复制。** #22813 把值复制到 Turn 行、prompt 请求、受理记录、回执和启动
  记录中，这对 8 KiB 可行。启动记录连同子任务的提示在内上限为 32 KiB，放不下最长 64 KiB
  的文本。使用引用也减少了文本可能泄漏的位置。
- **放在系统提示中，而不是消息中。** 消息中的文本要么留在历史里，使旧项目的规则继续
  存在；要么每个 Turn 都移到最新消息，使缓存前缀每次都变化。系统提示只在文本变化时
  变化。
- **作为最后一层。** 这段文本最具体，也最常变化。切换之后，它之前的内容保持不变。
- **`""` 表示没有。** 用户层和 Workspace 层已采用这一含义。`null` 会被拒绝，因为调用方
  可能以为它会清除文本，而常见的 JSON 库把它当作省略。
- **第一版就包含单个 Turn 的覆盖。** 仅有 Session 默认值已能满足项目切换，但一个关于其他
  项目的提问就需要额外两次更新，其间的唤醒 Turn 还会拿到错误的文本。
- **共用一个查询，功能各自独立。** 共用查询可减少请求。若共用存储和版本，修改文本就会与
  修改禁用的 Skill 冲突。
- **除角色之外还有开关。** 不了解该功能的宿主不应因为升级就暴露它。

## 约束与风险

- **提示缓存。** 修改文本会改变系统提示，因此提供方缓存的后续对话会失效一次。单个 Turn
  的覆盖会失效两次：该 Turn 一次，下一个 Turn 一次。
- **启用后的开销。** 每次 Turn 受理增加一次读取，有文本时增加一次更新，文本为新内容时
  增加一次插入。每个唤醒 Turn 增加一个回执。
- **增长。** 一个 Session 的每段不同文本都会保存到 Session 删除为止。宿主若在文本中写入
  时间戳，每个 Turn 都会产生一个资源。文档必须建议避免这种做法。
- **之前的回答。** 历史中仍可能提到之前的项目，Turn 内的压缩也可能把这类事实带入摘要。
  文本应完整说明当前的事实。
- **各层冲突。** 顺序并不能强制模型优先采用最后一层。宿主必须避免与 agent 的指令矛盾。
- **回滚。** 结构检查会拒绝没有 V21 的服务器，应改为关闭开关。v0.35.0 Harness 无法读取
  带有文本的子任务的启动记录，因此这类 Session 仍在使用时不得回滚 Harness。

## 实现步骤

本设计与全部实现包含在同一个变更中：

1. 主路径：迁移、API、存储、受理时绑定、prompt 请求、系统提示、审批和恢复。
2. 使用共用查询的唤醒 Turn、子 Agent、团队成员和 workflow 子任务。
3. 能力 `host-instructions/1`，以及运维文档和 API 文档。

该能力不得早于第 1、2 部分发布。否则唤醒 Turn 和子任务会在没有文本且没有任何提示的
情况下运行。

## 验证计划

- Java：创建、读取、替换、清除、冲突、重放、角色检查、没有 Workspace 的 Session、按字节
  计算的大小上限、`null`、非法文本、两个 Turn 之间关闭开关、在并行 `PUT` 下的受理时
  冻结，以及不带该字段时摘要不变。
- 基于 MySQL 的 Java 测试：迁移，以及并行的 `PUT` 和 Turn 受理。
- Harness：文本只出现一次及其位置、带不同引用的重放、恢复、共用查询和旧查询、workflow
  请求，以及分类器、Hook、`btw` 和 recap 请求中没有该文本。
- 唤醒 Turn：`PUT` 之后仍保留首个回答；通过 `shell-environment:query` 绑定的唤醒 Turn
  经共用查询仍保留其变量。
- 子任务：在覆盖下启动的子任务、子任务运行期间父级的修改，以及发给已完成子任务的消息。
- 经过服务器和两个 Harness 的端到端测试，捕获模型请求，覆盖验收表的每一行。

## 验收标准

Session A 和 B 在同一个 Harness 上使用同一个 agent 定义。捕获到的模型请求包含：

| 步骤                                                                    | 宿主文本                               |
| ----------------------------------------------------------------------- | -------------------------------------- |
| A 以 Alpha 启动，B 以 Beta 启动，同时进行                               | A 只有 Alpha，B 只有 Beta              |
| A 的一个 Turn 以 Gamma 覆盖，随后一个 Turn 不带该字段                   | 先 Gamma，后 Alpha                     |
| A 等待审批，其文本改为 Delta，由另一个 Harness 接管                     | 等待中的 Turn 为 Alpha，下一个为 Delta |
| A 的一个 Turn 带 `""`，随后清除 Session 文本                            | 该 Turn 及之后的 Turn 都没有           |
| 唤醒 Turn 已绑定，随后 Session 文本变化，再由另一个 Harness 恢复该 Turn | 首次绑定时的文本                       |
| 带覆盖的 Turn 启动一个子 Agent                                          | 子 Agent 带有覆盖的文本                |

此外：

- 文本在每个请求中恰好出现一次，任何请求都不会把其他 Session 的文本或之前 Turn 的文本
  作为宿主文本包含进来。
- 定义摘要保持不变。
- 只作为 Shell 变量设置的值不会自行出现在模型请求中。
- 默认设置下，文本不出现在任何日志和遥测中。
- 不带该字段的请求保持原有的存储和传输形式。
