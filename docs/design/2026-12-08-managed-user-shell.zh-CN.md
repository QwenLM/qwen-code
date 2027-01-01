# Managed 会话用户 Shell 命令

[English](2026-12-08-managed-user-shell.md) | [简体中文](2026-12-08-managed-user-shell.zh-CN.md)

状态：[#19549](https://github.com/QwenLM/qwen-code/issues/19549) 输入框优先实现，等待运行验收。

## 目标与范围

在满足条件且空闲的 Managed 会话中，WebShell 输入框里的 `!cmd` 直接运行一条前台命令，不调用模型。命令、限长文本预览和退出状态显示在对话内，重载后仍可查看。非零退出是执行结果，不是 HTTP 传输失败。不需要新增交互式 Terminal 行为。

本功能只面向 WebShell，覆盖符合条件的本地 Worker 和下文所述显式启用的外部 Worker。公共 REST、完整输出制品和 Hosted 模型上下文投影后续处理。ACP 在 [#19386](https://github.com/QwenLM/qwen-code/issues/19386) 跟进。

不改模型工具审批，不再开一个 PTY 入口，不把不受支持的 `!cmd` 输入转给模型，也不隐式给新的账号、工作区或 Worker 开放 Shell 权限。

## 当前边界

- [Managed Web Terminal](2026-11-10-managed-web-terminal.zh-CN.md) 要求 Workspace OPERATOR 或 OWNER、部署显式启用，以及带精确 Terminal capability 的 READY、未进入 drain 的绑定。PTY hold 持久化，但其输入输出刻意不进历史。
- [外部前台 Shell](2026-10-25-external-hosted-workspace.md#15-slice-c-external-foreground-shell-hosted-workspace-external-shell1) 有独立的 capability、审批和发布契约，由 Broker 持有执行和捕获。启用该 profile 当前不等于同意开放用户命令接口，也不能通过 Web Terminal 的精确绑定检查。
- Daemon 的 `POST /session/:id/shell` 确实由用户发起执行；Managed 的 `session_shell_command` 当前指向模型工具，两者不等价。

## 准入与执行

1. WebShell 命令走既有终端鉴权，沿用显式开关、OPERATOR 或 OWNER 和精确的 READY 绑定能力，不回落到控制面宿主或其他 Runtime。输入框只在服务端声明 `userShell` 时开启现有 Shell 模式；拒绝时保留草稿。
2. 用服务端生成的命令标识建立 Broker 终端 hold，再获取 Turn 准入使用的同一个 SQL Session 锁。命令能看到更早的 Turn，后续 Turn 能看到 hold。拒绝活跃 Turn、待恢复状态、冲突操作和并行命令，派发前复核原绑定代际。回包不明确时通过原 Worker 的终端控制协议结算，不假设 HTTP 失败已停止进程。
3. Worker 只在许可的本地 Terminal 或外部 Shell 绑定上注册路由，使用已有的租约认证和 PTY registry。将会话保存的相对目录解析到固定挂载内；使用下述环境运行一条前台 Shell，不开交互连接，不回落到新的裸进程启动路径。Worker 在 45 秒后、Relay 断开或 Broker drain 时终止它，命令标识阻止重复或过晚启动。
4. 持久化一条会话事件，预览最多 8192 字符。实时事件和物化后的历史都渲染为 `user_shell` 行，不伪造 Turn。不把原始输出写入服务日志。本批不增加完整输出捕获或模型上下文投影。
5. 只在 WebShell API 契约和 Surface Registry 登记输入框入口。parity 证据指向这个入口，不指向模型 Shell 或交互式 Terminal。

## 外部授权决策

外部 Shell Worker（`hosted-workspace-external-shell/1` 与 developer-capability `hosted-workspace-shell/1`）只有在显式、默认关闭的部署开关 `qwen.managed-agent.runtime-broker.external-user-shell` 开启时才接受 `!cmd`。`admitUserShell` 接受 READY、未进入 drain 的绑定，其 capability 要么是精确的 terminal 摘要（在 `web-terminal` 下），要么是两个外部摘要之一（在 `external-user-shell` 下）。两个开关彼此独立：开启一个不授予另一个，交互式 WebSocket 终端准入保持不变。Broker 派发、Worker 身份、捕获和原 Worker drain 证明均保留；独立的外部模型 Shell 不变。

会话响应分别声明 `userShell` 和 `terminal`：符合条件的外部绑定可以启用输入框的 Shell 模式，而不启用交互式终端。能力提示以已记录的绑定为准，派发时仍会复核准入与绑定代际。

### Managed-local：暂不开放外部用户命令

`qwen serve --managed` 和 `qwen daemon start --managed` 在 Java 启动配置中将 `external-user-shell`、`external-web-terminal` 固定为 `false`，并过滤继承的两项 Spring 属性别名。本地 `web-terminal` 不变。[外部模型 Shell](managed-local-external-workspace-shell.zh-CN.md) 开关 `QWEN_MANAGED_LOCAL_WORKER_GATEWAY_EXTERNAL_SHELL=true` 只允许符合条件的模型工具经审批执行（`default` 或 `auto-edit`），不授权用户直接执行命令。Daemon 的 `--enable-session-shell` 不支持与 `--managed` 同用。

新会话在首次绑定 Runtime 前就可能显示 `foregroundShell: true`。没有已记录、带租约且未进入 drain 的 `READY` 绑定时，`!cmd` 不能自行触发首次绑定。即便绑定就绪，managed-local 的 EXTERNAL 会话仍保持 `userShell: false`。支持单独开启的部署要求会话处于活跃且符合执行条件的状态、调用者具备工作区 OPERATOR 或 OWNER 权限，并检查空闲状态、复核绑定；用户命令不走模型逐条审批。

### Personal Worker 用户命令环境

Personal Worker 启动每个 Runtime 时都在进程内传入环境工厂，不依赖外部存储描述符，也不由请求或 boot 字段选择。每条通过准入的命令在授权根目录之外新建私有临时目录，作为 `HOME`、`USERPROFILE`、`TMPDIR`、`TMP` 和 `TEMP`。只允许沿用托管扩展基础白名单中的 `PATH`、语言区域、时区以及 Windows 的 `SystemRoot`，不应用扩展覆盖值、透传键或 Session/Turn 变量。临时父目录不安全、环境缺失或准备失败时拒绝启动。校验时忽略已消失的无关授权根。工作区和临时父目录都须可解析，且工作区必须仍在现存的授权根目录内。这只减少意外继承，**不能**阻止命令访问同一操作系统用户可访问的文件、进程或凭据，不是沙箱。

取消、配额、去重和退出证据仍由原 registry 管理。完成环境准备后，Worker 解析固定挂载内的 cwd；已终止、取消、超时、过期或关闭的命令不得迟到启动。每条命令在结束或失败后清理自己的目录，Runtime 关闭时等待本实例的在途命令完成清理。不追踪被移走的目录，也不递归删除替换上去的目录。清理失败单独向 stderr 和调试日志报告错误码与临时 HOME 路径，不覆盖已知退出码和输出；遇到权限失败时重新确认目录身份，仅在原目录树恢复所有者写权限后重试一次。空闲实例不创建目录。交互终端、模型工具和非 Personal 启动路径的环境不变。

**回归验证。** 在 `19ddce694157b` 上，回环 Personal Worker 带虚构的 `OPENAI_API_KEY`、`DASHSCOPE_API_KEY` 和一个无关变量运行命令，存在位为 `111`。加固后，有无标记、直连或经 TypeScript 网关都应返回 `000`。预期仅文件配置返回 404，`--no-shell` 返回 403，错误租约代际返回 409，撤销节点后使用原租约返回 `403 personal_worker_inactive`。这只验证 Worker 私有路径，不代表 Java 或 WebShell 已放行。

**仍然阻塞。** 部署开关接受两种外部摘要。新增默认关闭的启动开关前，必须能确认当前 Worker 支持该加固，不能只凭 `fg-shell/1` 或 `terminal/1`。能力提示和派发均须限于当前注册的 `hosted-workspace-external-shell/1` 会话、匹配的外部提供方、会话级隔离和对应摘要。验证两条启动路径都拒绝旧 Worker、已撤销的权限或能力、错误 profile、未绑定或正在 drain 的绑定及过期租约。满足这些条件后再验证 `!pwd` 不触发模型调用、不继承测试标记、不开交互终端。

## 验收证据

| 验证工具                           | 可观测结果                                                                                                                                                                                                 |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| WebShell 连接实际符合条件的 Worker | 在会话相对目录执行带唯一标记的无害命令；标记在实时及重载后历史中仅出现一次，命令本身不触发模型请求。大输出保持限长，非零退出如实展示。                                                                     |
| 在实际 SQL 和 Broker 上并发准入    | 故意让一条命令保持运行；并发 Turn 或命令不能进入，关闭或释放不能丢掉仍活跃的 owner。超时、客户端断开或 Worker 回包不确定时，核实结算或所有权确已丢失，再允许后续写入。旧代际或重复投递均不得再次启动命令。 |
| 授权拒绝用例                       | 错误租户、低权限角色、未启用、外部 profile 和绑定不匹配均在派发给 Worker 前拒绝。                                                                                                                          |

声明功能通过前，须完成真实 Runtime、SQL 并发和浏览器验收。
