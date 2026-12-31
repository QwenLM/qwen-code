# 新 CLI 的 `qwen serve` 和 `qwen daemon`

[English](2026-12-24-qwen-serve-command.md) | [简体中文](2026-12-24-qwen-serve-command.zh-CN.md)

状态：由添加本文档的 PR 实现。基于 [ACP 子进程](2026-12-24-qwen-acp-server.zh-CN.md)（#22271）。

## 问题

daemon 已搬到 `packages/serve`，不再依赖 0.x CLI；`packages/qwen` 里的新 CLI 也能当它的 ACP 子进程。但新 CLI 的 `qwen serve` 仍提示“暂不支持”，两者配合使用还需要 0.x CLI 和 `QWEN_CLI_ENTRY`。

## 目标

- 新 CLI 的 `qwen serve` 和 `qwen daemon` 可用，并拉起自己的 `qwen --acp` 当子进程。
- REST、SSE、Web Shell 和线上协议不变。
- `qwen`、`qwen -p`、`qwen --acp` 行为不变，且不加载 daemon。

## 非目标

- 修改 `packages/serve` 或 `packages/harness`。
- 审批模式之外的 ACP 私有方法、自更新、扩展，以及 Inbox 受限会话（它的 worker 在 0.x CLI 里）。
- 消息渠道。`qwen channel` 保留占位。

## 设计

### 分流

`main.ts` 在转换 0.x 参数和加载内核之前，先看第一个参数：

1. daemon 拉起的 worker 命令，由 `resolveWorkerRole` 识别。带 `skipsStartup` 的角色立即运行，其余的先删除下文所说的继承凭据再运行。
2. `serve` 先尝试 `tryRunServeFastPath`，不行再用 yargs 和 `serveCommand` 解析完整参数。
3. `daemon` 用 yargs 和 `daemonCommand` 解析。
4. 其他情况照旧交给内核。

yargs 解析 `serve` 或 `daemon` 之前，会像 daemon 自己那样从用户的 `.env` 读取 `QWEN_HOME` 和 `QWEN_RUNTIME_DIR`，两者因此使用同一个目录存放 daemon 记录。

只有前三种情况会导入 daemon。bridge 用 `process.argv[1]` 启动子进程，也就是本 CLI，因此不需要任何设置。

`serve`、`daemon` 和后一类 worker 会删除继承来的会话间消息地址和令牌。外部工具守卫令牌也一样，只是 `serve` 会自己读取并删除它。与 0.x 一致，带 `skipsStartup` 的角色在这些处理之前就运行。

内核的命令列表也声明了 `serve` 和 `daemon`，所以 `qwen --help` 会列出它们。只有选项写在命令名前面时（如 `qwen --debug serve`）才会执行到这个声明，它提示把命令名放在最前面，并以状态码 1 退出。

### 宿主

`ServeHost` 只提供 `getVersion`。没有 `selfUpdate` 时，更新接口会报告无法更新。

版本取自 `packages/qwen/package.json`，不是 `qwen --version` 显示的内核版本。Managed 模式用它选择要下载的 runtime，SSH runtime 报告的版本不同则会被拒绝，两者都需要发布版本。

### 不支持的选项

`--experimental-lsp`、`--restore-ask-user-question`、`--openai-logging-dir` 会转发给不认识它们的子进程，`--experimental-paired-engines` 会用子进程同样不认识的 `--acp-execution-engine` 启动它，`--channel` 需要渠道 worker。`qwen serve` 会指出是哪个选项，并以状态码 1 退出。

检查针对解析后的选项，而不是原始参数：快速路径用 `parseServeFastPathArgs` 的结果，完整解析则在 `serveCommand` 的 handler 外包一层，检查 yargs 参数。关闭选项（如 `--no-experimental-lsp`）可以接受。

### 设置里的渠道

工作区可以在 `serve.channels` 里列出渠道。daemon 会为它们启动 `qwen channel daemon-worker`，它会走到占位命令并以状态码 1 退出。daemon 随后在日志里写明 `qwen channel` 不受支持，输出 “Continuing without channels”，其余功能照常。`/daemon/status` 会显示 `channel_restore_failed` 警告。这部分不需要专门的代码。

### 子进程

daemon 可以预热一个子进程，让它通过私有的 standby 握手等待使用。新 CLI 没有实现这个握手，所以 `serve` 把 `QWEN_SERVE_ACP_STANDBY` 设为 `0`，关闭预热。

### 审批模式

Web Shell 新建会话时总会带上审批模式，daemon 通过 `qwen/control/session/approval_mode` 应用它。子进程不认识这个方法时，整个请求都会失败，所以新 CLI 实现了它。

- 模式名双向转换：`auto-edit` 对应内核的 `acceptEdits`；`default`、`auto` 和 `yolo` 相同。
- `plan` 在内核里不是权限模式，而是单独的状态。响应里模式报告为 `plan`，权限模式放在 `planExecutionMode`。
- 被拒绝的请求不改变任何状态。先检查 plan 是否启用，再设置内核可能拒绝的权限模式，最后在同一个 tick 里进入或离开 plan。这个顺序也让以 `dont_ask`（会阻止 plan）启动的会话能切换到 `default` 加 plan。
- 会话自己改变模式时（例如用户批准计划后离开 plan），子进程会发送 `qwen/notify/session/mode-update`。没有它，agent 已经在改文件时 Web Shell 仍会显示 plan。只有 daemon 启动的子进程才会发送。
- 因目录不受信任而被拒绝的模式返回 `-32003`，带 `errorKind: 'trust_gate'`，与 0.x 一致。其他拒绝返回 `-32602` 和内核给出的消息。

### 目录信任

内核在 headless 运行时信任所有目录，而通过管道启动的子进程就属于这种情况。内核还把信任决定存在 `permissions.trustDirectories`，daemon 和 Web Shell 用的则是 0.x 的 `trustedFolders.json`。如果不处理，用户标为 `DO_NOT_TRUST` 的目录也能切换到 `yolo`，并执行项目设置里的 hook。

因此，daemon 启动的子进程按 0.x 的规则判定信任：`security.folderTrust.enabled` 没有打开时信任所有目录；打开后，由 `trustedFolders.json` 里最具体的一条决定。这个开关先看 0.x 的系统设置，再看用户设置，最后看系统默认设置。没有对应条目视为不信任，文件里有无效的值或 daemon 无法解析该文件时也一样。用户设置和 `trustedFolders.json` 都从 daemon 的主目录（`QWEN_HOME` 或 `~/.qwen`）读取，即使 `QWEN_CONFIG_DIR` 移动了内核自己的设置。判定由设置服务给出，所以审批模式、项目设置、hook 和 MCP 服务器都遵循它。`qwen -p` 和编辑器启动的 `qwen --acp` 仍用内核的规则。

在不受信任的目录里，内核拒绝执行交互式会话的所有 hook，而 daemon 的工具守卫就是一个 hook。子进程通过内核提供给产品的工厂安装自己的 hook runner，让内核和产品自带的 hook（例如 goal 循环和守卫）以及用户和用户插件的 hook 照常执行，与 0.x 一致。来源取自 hook 注册表，而不是 hook 自身，因为作者可以在 hook 里冒充其他来源。`agent` 类型的 hook 仍不执行，因为放行会延伸到它调用的工具。与 0.x 不同，agent 和 skill 定义的 hook 也不执行，包括用户自己的，因为内核不记录它们是否来自项目。

### 0.x 记录的会话

daemon 能列出 0.x 的会话并显示历史，但内核只读取自己的 transcript，所以恢复这些会话时会返回 404。现在，`session/load` 或 `session/resume` 请求某个会话时，子进程会先用 `qwen --resume` 的转换器转换它。直接连接到 `qwen --acp` 的客户端也可以通过 `session/fork` 转换源会话。

- 只转换被请求的会话，且只转换一次。0.x 的文件不变，此后 daemon 读取转换后的文件。通过直连 ACP 删除转换后的记录后，0.x 仍可读取原文件，ACP 后续不会再自动转换它。
- **模型。** 0.x 的 `session_model` 可以在模型 ID 和认证类型之外记录地址。内核用 `<provider>/<model>` 表示模型。转换时按会话实际生效的设置查找 provider。恢复 `session_model` 时，优先找记录的地址，其次找未显式配置地址的条目，最后取该类型的第一个匹配项。从用户消息推断协议且有多个匹配项时，如果启动模型可用并符合记录的模型 ID 和协议，内核就沿用它。启动模型优先取 `QWEN_MODEL`，其次取设置中的模型名称。启动模型不可用或与记录不匹配时，按 0.x 设置中的顺序取第一个可加载的匹配项，找不到时取生效设置中第一个可加载的匹配项。会话设定的模型优先于最后一条回复实际使用的模型。没有 provider 提供该模型时，会话使用默认模型。
- **审批模式。** 内核的 transcript 没有地方存放它。子进程只在完成转换的那一次恢复之后应用记录的模式：后续的切换没有记录，重复应用可能在用户改选 `default` 之后又恢复成 `yolo`。如果没有单独的审批模式记录，且当前对话分支的用户消息最后一次记录的模式是 Plan，会话进入 Plan，退出后使用默认权限。Plan 记录的执行权限被拒绝时，也采用这一做法。其他模式被拒绝时会记录日志，会话保持默认模式。恢复记录的审批模式时，如果批量回放超过大小限制，daemon 会保留已恢复的会话，并标记历史回放不完整。daemon 以外的客户端保持启动时的模式。
- daemon 首次转换 0.x 会话时要求工作区受信任。在不受信任的工作区恢复时，会在写入转换副本前被拒绝。
- daemon 的运行目录和 CLI 配置目录分开时，首次转换会在写入前被拒绝。REST 响应的错误数据包含 `LEGACY_SESSION_SEPARATE_STORAGE`，HTTP ACP 返回通用内部错误。daemon 在自己的运行目录中读取历史和删除会话。
- 0.x managed 引擎的会话无法转换，恢复时返回 `MANAGED_SESSION_NOT_SUPPORTED`，而不是 404。
- `foo-bar` 和 `foo_bar` 共用一个 transcript 目录，属于另一个项目的会话不会被转换。

### 未捕获的错误

终端在读取或调整大小时关闭，`node-pty` 会以未捕获异常的形式报告。和 0.x 入口一样，`serve` 会忽略这类异常，关闭 Web Shell 终端不会结束 daemon。其他未捕获异常会打印出来，并以状态码 1 退出。

## 已知限制

- 在内核版本跟随发布版本之前，`qwen --version` 和 daemon 显示的版本不同。
- 依赖子进程尚未实现的私有方法的 daemon 功能会返回 `-32601`，其中包括通过 daemon 的 HTTP ACP 入口调用 `session/fork`。
- `--managed` 只把 `packages/cli` 下的入口识别为源码目录，因此从源码运行新 CLI 时，它的开发模式不生效。
- daemon 重启后，会话会丢失审批模式，之前转换过的会话也一样。
- 新 CLI 转换过的会话仍能在 0.x 里继续，但两份文件会各自变化，daemon 只显示转换后的那份。
- 内核不读取 0.x 的系统设置文件，子进程只从中读取目录信任的开关。
- 新 CLI 的 CI 会在 `packages/serve` 和 `packages/settings` 变化时运行，但只改动 `packages/serve` 所依赖的其他包时不会运行。

## 验证

单元测试覆盖入口内的分流、凭据删除、宿主和每种拒绝情况。端到端测试用假模型和独立的 home 启动构建后的 CLI。

验收标准：

- 不设 `QWEN_CLI_ENTRY`，两条启动路径都能打开 Web Shell，并完成带审批模式的建会话、回答提示和关闭会话。
- `qwen daemon` 能启动、列出、查看日志和停止服务。
- 四个选项和 `--channel` 会被点名拒绝，状态码非 0。
- 会话内离开 plan 会通知到 daemon。
- 切换审批模式会生效：`default` 在执行 shell 命令前询问，`yolo` 不询问。
- 打开目录信任后，没有决定或标为 `DO_NOT_TRUST` 的目录会以 `trust_gate` 拒绝 `yolo`，也不执行项目 hook，但 daemon 的工具守卫和用户的 hook 照常执行；受信任的目录两者都允许。
- 设置里的渠道会给出提示，其余功能正常。
- `qwen -p` 和 `qwen --acp` 除 worker 角色表和命令名之外不加载 daemon 代码。
- 0.x 记录的会话能带着之前的消息、模型和审批模式继续。重启后消息和模型仍在，删除会话会同时删掉两份文件。
- 服务停止后没有遗留进程。
