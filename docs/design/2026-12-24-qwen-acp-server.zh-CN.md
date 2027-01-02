# 基于 Harness 内核的 ACP 子进程：骨架

[English](2026-12-24-qwen-acp-server.md) | [简体中文](2026-12-24-qwen-acp-server.zh-CN.md)

状态：由新增本文的 PR 实现。基于[协议包](2026-12-24-acp-protocol-package.zh-CN.md)（#22256）。

## 问题

`qwen serve` 为每个工作区启动一个 `qwen --acp` 子进程，用 ACP 加一批私有方法和 `_meta` 字段与它通信。`packages/qwen` 里的新 CLI 运行 Harness 内核的 `AcpServer`，只认识标准 ACP。把 `QWEN_CLI_ENTRY` 指向新入口后，daemon 依次在这些地方失败：

1. 握手被拒绝，因为子进程没有确认工具守卫。
2. 用调用方指定的 id 建会话被拒绝，因为子进程用了自己生成的 id。
3. 关闭会话失败，因为子进程不认识 `qwen/control/session/close`。

## 目标

- 不改动的 `qwen serve` 能启动新子进程，建会话、完成一轮对话并关闭会话。
- 直接启动 `qwen --acp` 的客户端看不到任何变化。

## 非目标

- 其他所有私有方法。它们一律回 JSON-RPC `-32601`，协议设计把它定义为“不支持”。
- 改动 daemon、bridge、线上协议或 `packages/harness`。
- 在新 CLI 里提供 `serve` 命令。由[后续改动](2026-12-24-qwen-serve-command.zh-CN.md)添加。

## 设计

`QwenAcpAppFramework` 继承内核的 `AcpAppFramework`，创建继承自内核 `AcpServer` 的 `QwenAcpServer`。框架工厂只在 ACP 模式下加载它们。`packages/qwen/src/acp` 下的代码不引用旧 core，也不引用 `acp-bridge`。方法名来自 `@qwen-code/acp-protocol`；它还没有定义的少数 `_meta` 键和环境变量集中在 `daemon-protocol.ts` 一个文件里。

### 握手

框架在构造函数里读取私有环境变量并删除，早于启动任何会继承它们的 MCP server 或 hook。

- **父进程凭据。** 设置了 `QWEN_CODE_PRIVATE_ACP_CAPABILITY` 时，`initialize` 必须在 `_meta` 里带上相同的值。不一致时回 `-32602`，之后这个进程拒绝所有重试。
- **能力。** 回包只列出真正可用的能力：daemon 请求版本 1 时的通道存活检测，以及装好之后的工具守卫。活跃工作心跳、退休回执、启动画像和模型路由健康都不回显，所以 daemon 不会依赖它们。

### 工具守卫

只要没有固定执行沙箱，daemon 就要求守卫，这是默认情况。它用守卫防止会话里的 shell 命令改动工作目录以外的 Git 仓库。只确认而不实现，会悄悄丢掉这层保护，所以子进程实现了它。

一个内置的 `PreToolUse` hook 把每次 `Bash`、`PowerShell` 和 `Monitor` 调用以 0.x 的工具名发给 `qwen/control/external_tool_guard/prepare`，只有收到 `allowed: true` 才执行。

- 内核会忽略抛错或超时的 hook。所以这个 hook 把所有失败都转成拒绝，并在 30 秒后放弃等待 daemon，早于内核自己的超时。
- 它是内部 hook，`disableAllHooks` 关不掉它。
- 它排在用户和项目 hook 之后顺序执行，检查的是它们改写后的命令。
- 内核的 shell 在多次调用之间保留所在目录。hook 发送会话或子代理的起始目录，并把之后的 `cd` 写在命令前面，让 daemon 按命令实际执行的位置审核。
- `BashInput` 向运行中的终端输入内容。daemon 无法判断按键，所以这个调用一律拒绝。
- 外部守卫提供方必须看到每一次工具和子代理调用。这个 hook 不发送那些调用，所以接了提供方时子进程不确认守卫，daemon 会拒绝启动它。

### 会话 id

`session/new` 读取 `_meta['qwen-code/sessionId']`，要求是 RFC UUID v1–v5，并转成小写。错误保持 0.x 的形状：`-32602` 加 `errorKind: 'invalid_session_id'` 和 `httpStatus: 400`，或者加 `errorKind: 'session_id_conflict'`。会话正在运行、正在创建，或者项目里已有它的 transcript 时，id 冲突。内核把这项检查留给产品：打开一个正在运行的 id 会替换那个会话的状态。

### 私有方法

| 方法                             | 行为                                                                                        |
| -------------------------------- | ------------------------------------------------------------------------------------------- |
| `qwen/status/channel/ping`       | 校验 `v` 和 `nonce` 后原样返回。                                                            |
| `qwen/status/workspace/resource` | 返回 `rssBytes` 和自上次轮询以来的 `cpuPercent`。不返回 `heap`，bridge 会理解为“没有测量”。 |
| `qwen/control/session/close`     | 校验与 0.x 子进程一致，通过内核关闭。不存在的会话算作已关闭。                               |

[后续改动](2026-12-24-qwen-serve-command.zh-CN.md#审批模式)添加了 `qwen/control/session/approval_mode`。

关闭接受三种条件：

- `requireFlush` 先写入一个持久化检查点。写入失败时请求失败，会话保持打开。
- 对运行中的会话带 `onlyIfUnheld` 时回 `closed: false`，因为子进程还不能证明会话空闲。
- 严格退休请求回 `retirementUnavailable: true`。

后两种，daemon 只会发给协商过相应能力的子进程。

## 决策

- **守卫用 hook，不用权限检查器。** 给 `Bash` 注册检查器会替换掉内核自己的检查器。hook 在所有权限模式下都会运行，也不需要改内核。
- **不包装 `session/update`，也不发回合标记。** 普通回合里 bridge 两者都不需要。

## 已知限制

- 已安装插件的 hook，以及 skill 或 agent 为会话注册的 hook，在守卫之后运行。它们如果改写命令，daemon 审核的就是改写前的文本。要堵住这一点，需要内核在执行前提供一个钩子。
- 同样的缺口还有两处：`PermissionRequest` hook 在批准时改写命令；skill 正文里内嵌的 shell 命令，内核执行时不触发任何 `PreToolUse` hook。
- `drainTimeoutMs` 会被校验，并作为 `session/close` 刷盘待写 shell 历史前的**空闲等待上限**（取预算的 40%，最高 5 秒）；transcript 写入本身不设超时。若刷盘失败或超时，`session/close` 会拒绝关闭并保持会话打开（此时进行中的回合已被取消）。另外，当排队的 shell 历史无法在下一条 `session/prompt` 开始前完成刷盘时，`session/prompt` 会以 `-32000`（`errorKind: 'session_busy'`）拒绝，提示客户端重试。其余内核关闭时的 transcript 等待仍受内核自身 5 秒上限约束。
- daemon 自己的重复检查不看新 CLI 的 transcript。重用已关闭会话的 id 会由子进程拒绝，REST 返回 HTTP 500 而不是 409。
- daemon 实验性的双引擎模式还要求 `session/new` 返回引擎回执，子进程不发送。
- daemon 在开启对应选项时转发的 `--experimental-lsp`、`--restore-ask-user-question` 和 `--openai-logging-dir`，新 CLI 不认识。新 CLI 自己的 `qwen serve` 会拒绝它们。
- 依赖其他私有方法的 daemon 功能还不能用，例如 MCP 和 skill 状态、会话标题，以及在 Web Shell 里恢复历史。

## 验证

单元测试覆盖校验、报错和拒绝的路径。一条端到端测试用假模型启动构建出的 `qwen --acp`，分别按 daemon 的方式和编辑器的方式各跑一遍。

验收标准：

- 使用请求的会话 id；拒绝非法或重复的 id。
- 能完成一轮对话，关闭会话成功。
- 父进程凭据错误时握手失败。
- 没有实现的私有方法回 `-32601`。
- daemon 拒绝或无法判断的 shell 命令不会执行。
- 直连的客户端拿到不含私有字段的标准回包。
