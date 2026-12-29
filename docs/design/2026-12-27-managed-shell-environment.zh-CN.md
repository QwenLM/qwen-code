# Managed Agent Shell 工具的 Session 与 Turn 环境变量

[English](2026-12-27-managed-shell-environment.md) | [简体中文](2026-12-27-managed-shell-environment.zh-CN.md)

状态：提案，在同一变更中实现。Issue：
[#22722](https://github.com/QwenLM/qwen-code/issues/22722)。

## 问题与现状

数据平台这类宿主掌握会话的一些事实，例如当前项目和资源组，Shell 命令需要用到
它们。这些事实在不同 Session 之间不同，也可能在同一 Session 的两个 Turn 之间
变化。

目前 Hosted Session 无法传递它们：

- Shell 子进程得到的是 Worker 自身的环境，加上 `QWEN_CODE_SESSION_ID` 等上下文
  变量。Worker 的环境在启动时固定，由该 Worker 上的所有 Session 共用。
- `QWEN_MANAGED_RUNTIME_PASSTHROUGH_ENV` 让扩展子进程继承指定的 Worker 变量，
  同样在 Worker 启动时固定。
- 扩展包的设置按扩展版本固定，而不是按 Session。
- `SessionStart` 等 Hook 写入的环境文件只属于本地 CLI。Hosted Session 不读取
  它们；从 Workspace 中 source 文件还会让仓库内容决定环境。

修改 Worker 的 `process.env` 不可行：多个 Session 的调用在同一进程中同时运行，
一个 Session 会看到另一个 Session 的值（即 #19449 描述的那类缺陷）。

## 目标与范围边界

- 已授权的宿主可以设置、替换和清除 Session 的非机密变量，并可为单个 Turn 覆盖。
- Shell 子进程无需重启 Worker 或新建 Session 就能得到生效值。
- 一个 Turn 从受理到结束只使用一组固定的值，经过审批、重试或在另一个 Harness 上
  恢复之后也一样。
- 不使用该功能的调用方没有任何变化：没有新的载荷字段，未启用的部署没有新的 SQL
  语句，摘要不变。

不在范围内：

- 机密。没有任何组件会把值写入日志，但值未加密存储，而且该 Session 的任何命令都
  可以打印它们。
- Hook 进程、MCP 服务器、交互式终端，以及用户在 Turn 之外从 Web Shell 运行的
  `!` 命令。
- SSH 私有根目录 profile 的受限 Shell（它只传递一份封闭的变量列表），以及定时自动化
  门禁的探测命令。对使用受限 profile 的 Session，服务器会拒绝设置值。
- 排队用户消息的逐条覆盖。排队的消息使用其 Turn 开始时的 Session 值。
- 用于编辑这些值的 Web Shell 界面。

## 方案

### 1. 运维方允许列表

`qwen.managed-agent.shell-environment-keys` 列出宿主可以设置的变量名。默认为空，
即功能关闭。最多接受 32 个名称。名称不可接受时，服务器拒绝启动：

- 必须匹配 `[A-Za-z_][A-Za-z0-9_]*`，且不超过 128 个字符；
- 不得是运行时或 Shell 自有的变量：`PATH`、`HOME`、`SHELL`、`USER`、`PWD`、
  `TMPDIR`、`TERM`、`ENV`、`IFS`、`PS4`、`PROMPT_COMMAND`、`TRACEPARENT`、
  `QWEN_*` 等；
- 不得控制加载器、解释器或构建工具注入选项：`LD_*`、`DYLD_*`、`BASH_*`、
  `NODE_OPTIONS`、`PYTHONPATH`、`PYTHON`、`PYTHONUSERBASE`、`JAVA_TOOL_OPTIONS`、
  `MAVEN_OPTS`、`GIT_*`、`NPM_CONFIG_*`、`DOTNET_*`、`CORECLR_*` 等；
- 不得改变程序信任哪些 TLS 对端，也不得重定向客户端/工具配置文件或命令执行：
  `NODE_TLS_REJECT_UNAUTHORIZED`、`NODE_EXTRA_CA_CERTS`、`SSL_CERT_FILE`、
  `REQUESTS_CA_BUNDLE`、`OPENSSL_*`、`PIP_*`、`CURL_*`、`WGETRC`、`XDG_*`、
  `EDITOR`、`VISUAL`、`BROWSER`、`MANPAGER`、`*_CA_BUNDLE`、`*_CA_CERTS`、
  `*_ASKPASS` 等；
- 不得像凭证：`TOKEN`、`SECRET`、`PASSWORD`、`API_KEY`、`ACCESS_KEY` 以及扩展透传
  已拒绝的其他名称，无论单独出现还是位于 `_` 之后。

`HTTP_PROXY` 等代理变量可以使用，因为宿主可能需要为每个客户设置代理。运维方一旦列出
这类名称，就等于允许宿主决定其命令的流量去向。

Worker 复用了 `packages/core` 中与 `shared-env-keys.ts` 共享的不可信子进程变量策略，
并对收到的每个名称再次应用同一规则。Java 与 TypeScript 用同一份共享 fixture 文件
测试各自的实现，且 TypeScript 测试会校验所有共享不可信子进程变量名都已固定在该
fixture 中，因此两套规则不会产生偏差。

### 2. 公共 API

`POST /v1/agents/sessions` 接受可选的 `environment` 对象：

```json
{ "agent_id": "qwen-code", "environment": { "PROJECT_ID": "alpha" } }
```

`GET /v1/agents/sessions/{sessionId}/environment` 返回 Session 的值：

```json
{
  "object": "agent.session.environment",
  "session_id": "…",
  "revision": 1,
  "environment": { "PROJECT_ID": "alpha" }
}
```

同一路径上的 `PUT` 替换全部值。它需要 Workspace 的 `OPERATOR` 角色、
`Idempotency-Key` 请求头，以及调用方上次读到的 revision：

```json
{ "expected_revision": 1, "environment": { "PROJECT_ID": "beta" } }
```

`POST /v1/agents/sessions/{sessionId}/events` 在 `agent.session.input.message` 上
接受可选的 `environment`，仅对该 Turn 生效：

```json
{
  "type": "agent.session.input.message",
  "input": [{ "type": "input_text", "text": "…" }],
  "environment": { "RESOURCE_GROUP_ID": "rg2" }
}
```

删除规则：

| 位置          | 省略的键          | `null`         | 字符串         |
| ------------- | ----------------- | -------------- | -------------- |
| Session `PUT` | 清除              | 拒绝           | 设置           |
| Turn 覆盖     | 使用 Session 的值 | 本 Turn 中移除 | 本 Turn 中设置 |
| 创建 Session  | 不设置            | 拒绝           | 设置           |

`PUT` 传 `{}` 会清除全部值。创建 Session 或发送消息时传空对象，等同于省略该字段。

限制：32 个条目，每个值 1,024 个 UTF-8 字节，已设置的名称和值合计 8,192 字节。移除项
不计入最后一项限制。Session 的值与 Turn 覆盖合并后的结果也必须符合这些限制。值必须
是格式正确、不含控制字符的文本。空字符串是一个值，不表示删除。

错误信息从不重复值：

| 代码                                  | 状态码 | 含义                                              |
| ------------------------------------- | ------ | ------------------------------------------------- |
| `invalid_shell_environment`           | 400    | 类型错误、过大或含控制字符                        |
| `shell_environment_key_not_allowed`   | 400    | 名称不在允许列表中                                |
| `shell_environment_revision_conflict` | 409    | 已有其他变更先行提交                              |
| `unsupported_feature`                 | 409    | 功能关闭、Session 没有 Shell，或 Harness 版本过旧 |

不带 Workspace 的创建请求没有 Shell，因此以状态码 400 返回 `unsupported_feature`。
在消息以外的事件上提供 `environment` 会返回 `invalid_request`。子 Session 拒绝
`PUT`，因为它的值来自父 Session。

Turn 覆盖仅在提供时才计入请求摘要，因此现有幂等键的摘要保持不变。

### 3. 哪个值生效

从低到高：

1. Worker 自身的环境；
2. 扩展包设置（仅扩展 Shell）；
3. Session 的值；
4. Turn 覆盖；
5. 运行时自有的变量，例如 `QWEN_CODE_SESSION_ID` 和 `TERM`。

只要 Session 曾经有过值，或 Turn 带有覆盖，该功能就会为这个 Turn 管理允许列表中的
每个名称。被管理但没有值的名称会从子进程中移除，即使 Worker 自身有同名变量。
否则“已清除”会显示 Worker 的值，而不是“未设置”。从未使用该功能的 Session 仍与
现在一样能看到 Worker 的变量。

### 4. 存储与 Turn 绑定

迁移 `V17__managed_shell_environment.sql` 新增：

- `ma_session.shell_environment_json`（null 表示从未使用）和
  `ma_session.shell_environment_revision`；
- `ma_turn.shell_environment_json`，即固定下来的结果。

该迁移不标记为兼容。旧版服务器会受理 Turn，却在没有任何提示的情况下丢掉它们的值。

Turn 的结果在受理事务中、锁定 Session 行之后计算。它使用当时的允许列表，因此从设置
中移除某个名称后，下一个 Turn 就会生效。结果是从名称到字符串或 `null` 的映射，
`null` 表示“从子进程中移除”。提交之后的变更只影响后续 Turn。

Harness 在 prompt 请求的 `shellEnvironment` 中收到该映射，并把它存入 Turn 的受理
记录。携带不同映射的重复请求会被拒绝。审批、重试和恢复都读取已存储的记录。

有两类 Turn 没有这样的请求：

- **唤醒 Turn**（后台 Shell 结束、监视器输出一行、定时任务）由 Harness 发起。
  Harness 用该 Turn 的输入 ID 向服务器查询值。服务器以 Session 当前的值应答，并在
  同一事务中把应答存为回执。之后对同一输入 ID 的查询会得到已存储的应答，因此恢复
  后的唤醒 Turn 保持原来的值。只有 writer grant 表明功能已开启时，Harness 才会
  查询。
- **子 Agent 与工作流子任务** 使用发起它的父 Turn 的值。Harness 把值写入启动记录，
  服务器再把它们复制到新的子 Session。父 Session 之后的变更不会影响正在运行的子任务。
  向已完成的子 Agent 发送消息会启动一次新的子运行；这同样是一次启动，因此使用发送
  消息的那个 Turn 的值。

### 5. 传递到 Shell 子进程

Harness 在计算输入摘要之前，把私有字段 `managedEnvironment` 加入
`run_shell_command` 和 `monitor` 的输入。因此该字段与命令本身适用同样的摘要、预留
和恢复规则。模型和 Hook 都无法设置它：包含该名称的调用会被拒绝。扩展的 `!{…}` 命令
在其 Hook 运行之后获得该字段，字段写入已保存的输入记录，Broker 会将请求与该记录
比对。

Worker 从工具参数中移除该字段，进行检查，并用 `AsyncLocalStorage` 把它绑定到本次
调用。构建子进程环境的代码会对前台、PTY、后台、监视器和扩展子进程应用它。Worker 的
`process.env` 从不改变。

### 6. 混合版本

| 旧组件  | 结果                                                                                                                                                                                      |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Harness | 它不声明 `shell-environment/1`。服务器拒绝该设置，也不会把带有值的 Session，或带有值的活动 Turn 所在的 Session，交给这个 Harness。                                                        |
| Worker  | Broker 在输入旁加上 `shellEnvironment: true`。请求格式是封闭的，因此旧 Worker 会在启动任何东西之前应答 400。Broker 把该调用结算为 `not_started`，错误为 `shell_environment_unsupported`。 |

认识该标记的 Worker 在每次应答工具请求时都会发送响应头
`X-Qwen-Managed-Shell-Environment`。因此它自己的 400 应答会保留原因；只有不带该响应头
的 400 才表示“不支持”。在带测量的协议上，Broker 会补上旧 Worker 没有发送的结果摘要，
因为没有摘要的带测量结果无法被确认。

旧 Worker 也会拒绝带有该字段的 `!{…}` 步骤，因为它在那里只接受 `command` 和
`timeout`。

没有该标记时，旧 Worker 会忽略未知字段，并用错误的值运行命令。没有值的请求不携带
标记。

### 7. 值不得出现的位置

| 位置                           | 规则                                   |
| ------------------------------ | -------------------------------------- |
| 模型提示、会话记录中的工具调用 | 显示模型的原始参数，而不是绑定后的输入 |
| 审批预览                       | 构建预览之前移除该字段                 |
| 审批分类器                     | 发送请求之前移除该字段                 |
| Hook                           | Hook 收到的是模型的参数                |
| 遥测 span                      | span 使用模型的参数                    |
| 日志与错误                     | 只出现名称，从不出现值                 |
| Session 事件                   | 变更不发布事件                         |

命令仍然可以打印某个值，其输出随后按普通输出处理。这正是该功能不适用于机密的原因。

## 设计决策与理由

- **在受理时固定，而不是在调用 Shell 时。** 每次调用都读取当前值，会让同一个 Turn
  为两个不同的项目各执行一条命令。
- **用当前的允许列表计算结果。** 仅复制已存储的值不需要额外 SQL，但运维方已移除的
  名称仍会被传递。额外的读取和更新只在设置非空时执行。
- **唤醒 Turn 使用回执。** 现有的回执表已经提供“首个应答生效”的语义。新的日志记录
  需要在两种语言中都增加新格式。
- **值放在工具输入之内。** 放在输入旁的独立字段不受输入摘要保护，而且调用的每份
  保存副本都需要第二个字段。
- **`PUT` 替换整个映射。** 宿主始终知道完整的集合。部分更新需要另一种表达删除的
  方式。

## 约束与风险

- schema 检查会拒绝回滚到没有 V17 的服务器。可以改为清空该设置来关闭功能。
- 启用该设置后，每次 Turn 受理增加一次读取，存在值时再增加一次更新。每个唤醒 Turn
  增加一次请求和一条回执。
- 如果唤醒 Turn 在设置为空时启动，而在运维方填写设置之后才恢复，它从恢复时起使用
  Session 的值。功能关闭期间 Harness 没有查询过值，因此没有已存储的应答。
- 启用该设置之前必须先升级外部 Worker。在此之前，带有值的 Session 的 Shell 调用会以
  `not_started` 失败；其他 Session 不受影响。

## 验证计划

- Java 与 TypeScript 共用一份接受与拒绝名称的 fixture。
- Java：创建、读取、替换、清除、冲突、重放、角色检查、受理时固定、允许列表变更、
  唤醒回执、子 Agent 与工作流子任务的继承、不含该字段的预览、旧 Worker 的
  `not_started`、新 Worker 拒绝请求时的原因。
- Harness：解析、携带不同映射的重放、恢复、唤醒 Turn、子 Agent、续接和工作流的启动
  记录、拒绝模型提供的字段、分类器输入。
- 使用真实子进程的 Worker：前台、PTY、后台、监视器和扩展 Shell；移除 Worker 自有的
  变量；两个 Session 同时运行；`process.env` 不变。
- 经由服务器、Harness 和 Worker 运行 Issue 中的完整场景，其中一个 Turn 在等待审批时
  由另一个 Harness 接管。

## 验收标准

`printf '%s/%s\n' "${PROJECT_ID-unset}" "${RESOURCE_GROUP_ID-unset}"` 的输出：

| 步骤                           | 输出          |
| ------------------------------ | ------------- |
| Session 的值为 `alpha`、`rg1`  | `alpha/rg1`   |
| 某个 Turn 把资源组覆盖为 `rg2` | `alpha/rg2`   |
| 下一个 Turn                    | `alpha/rg1`   |
| 项目改为 `beta`，资源组被清除  | `beta/unset`  |
| 另一个 Session 同时运行        | `gamma/rg3`   |
| 全部清除，Session 空闲后恢复   | `unset/unset` |

此外，Turn 等待审批期间所做的变更不影响该 Turn，不允许的名称会被拒绝，不含
`environment` 的请求保持其存储与传输的形式。
