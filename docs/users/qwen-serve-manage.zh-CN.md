# 运行和管理守护进程

[English](./qwen-serve-manage.md) | [简体中文](./qwen-serve-manage.zh-CN.md)

这些命令用于查找、检查和控制本机上运行的[守护进程](./qwen-serve.zh-CN.md)。如需服务管理器监管和开机启动，请改用[本地启动模板](./qwen-serve-deploy-local.md)。

加密快照、只读快照校验、定时目录备份和恢复演练见[备份与灾难恢复](./backup-recovery.zh-CN.md)。

## 检查和控制本地守护进程

`qwen serve` 会为每个存活的监听器发布一条本地发现记录，因此在另一个终端中无需解析标准输出或搜索 `ps`：

```bash
qwen daemon start --port 4170      # detached; waits for the discovery record
qwen daemon status                 # ports, PIDs, workspaces, and health
qwen daemon status --json          # one JSON object per daemon
qwen daemon status --detail        # version, uptime, sessions, and issues
qwen daemon status --offline       # 无需 HTTP 即可读取本地连接槽占用
qwen daemon logs --port 4170 -f    # follow the recorded log file
qwen daemon stop --port 4170       # SIGTERM the recorded process
qwen daemon restart --port 4170    # stop, then start with the recorded settings
qwen daemon cleanup --dry-run      # preview what background cleanup would reclaim
qwen daemon cleanup                # run one cleanup pass now
```

记录存放在运行时目录（`$QWEN_RUNTIME_DIR`、`$QWEN_HOME` 或 `~/.qwen`）下的 `daemon/daemon-<port>.json` 中。它们在 POSIX 上的权限为 `0600`，且从不包含 bearer 令牌。崩溃的守护进程遗留的记录会显示为 `stale`；`status --prune` 或 `stop` 会将其删除。`stop` 仅在监听器响应 `/health` 或其 PID 仍然存活时才发送 `SIGTERM`；`--force` 会在优雅退出超时后追加 `SIGKILL`。注册了多个守护进程时，请传入 `--port`；`stop` 也接受 `--all`。

`qwen daemon cleanup` 会立即执行一轮守护进程的后台磁盘回收（过期的工具结果负载、未被引用的托管 npm 更新版本，以及过期的临时智能体工作树），无需等待计划的间隔。`--dry-run` 只报告数量和可回收的字节数，不删除任何内容；`--category tool-results,updates` 限定本轮回收的范围；`--json` 输出完整报告。它的发现和监听器身份校验与 `status --detail` 相同。对要求 bearer 令牌的守护进程，它发送 `QWEN_SERVER_TOKEN`；没有设置该变量时，发送用 `--save-token` 保存的令牌。当报告包含错误，或所有请求的类别都被跳过时，以 `1` 退出：被跳过的类别意味着回收并未执行，因此绝不会被报告为已完成的一轮。计划频率和保留策略由 [`serve.cleanup.*`](./configuration/settings.md) 配置；会话范围的清理属于由 `general.cleanupPeriodDays` 驱动的内务清理引擎。

`status --offline` 直接读取最近一次本地连接槽占用快照，显示总占用、按连接类型和监听器划分的计数以及采样时间。普通 `qwen serve` 监听器每五秒刷新一次快照。采样距现在满 15 秒或时间晚于现在时，快照标记为过期。读取端在本地 PID 命名空间确认进程已退出时，快照也标记为过期。跨 PID 命名空间读取时，进程存活状态未知，健康状态保持为 `unchecked`，快照的 `stale` 仅取决于采样时间。

JSON 输出的 `streamOccupancy` 包含 `asOf` 和 `stale`。managed-only 网关有发现记录，连接槽占用显示为不可用（JSON 中为 `null`），与快照缺失或读不到时的显示相同。`--detail` 和 `--prune` 须分别运行。

`status --detail` 会向守护进程查询它自身的状态：版本、运行时长、活动会话和问题数量。只有当记录表明守护进程使用 bearer 令牌，且记录中的进程存活、可寻址、启动时间与记录一致时，它才会发送 `QWEN_SERVER_TOKEN`；如果记录中的 PID 命名空间是当前进程无法寻址的，就绝不会向其发送 bearer 令牌。它不读取保存的令牌：没有设置 `QWEN_SERVER_TOKEN` 时，要求 bearer 令牌的守护进程会报告需要认证。

使用 `status --detail --json` 时，每个守护进程的 `detail` 还会保留 `/daemon/status` 中可用的 `runtime.process`、`runtime.memory` 和 `limits.memory` 诊断信息。数值保留原始单位和 null 值；旧版守护进程不提供的字段会被省略。`runtime.process` 描述的是守护进程本身，而不是它的进程树。子进程 RSS 是采样求和的结果：请查看 `children.sampled` 和 `oldestReadingAgeMs`，因为采样需要有活动的 SSE/WS 观察者，零个样本并不意味着子进程的内存占用为零。

`qwen daemon start` 以分离方式启动 `qwen serve`，等待其发现记录，然后打印绑定的 URL、PID、日志路径和停止命令。它会丢弃发起启动的会话的标识符和私有能力绑定，使子进程成为全新的守护进程；同时保留运维者的模型/认证环境，并传入 `--no-token-qr`，确保启动日志中不会出现令牌。工作区路径会被规范化；相对的运行时目录会在启动前固定到发起启动时所在的目录；Windows 上相对于驱动器的根路径会按发起启动时所在的驱动器解析。非回环绑定需要 `QWEN_SERVER_TOKEN`；如果想使用临时令牌，请直接使用 `qwen serve`。启动日志的权限为 `0600`，启动成功后会被删除。不带 `--wait` 时，已发布的记录会在一个短暂的宽限窗口内被再次探测：如果守护进程退出或报告运行时启动错误，命令会打印启动日志的末尾部分并以非零状态退出；窗口结束时仍在启动中的运行时会被报告为已启动。`--wait` 会等到运行时开始提供服务（没有 `daemon_runtime_starting` 问题，且状态不是 `error`）；超时则保留启动日志并以非零状态退出。

如需一个带认证、可重复使用本地凭据的后台守护进程，请通过环境变量提供固定令牌，并主动启用令牌 sidecar 文件：

```bash
export QWEN_SERVER_TOKEN="$(openssl rand -hex 32)"
qwen daemon start --require-auth --save-token --wait
qwen daemon token --port 4170          # print the saved bearer; treat the output as a secret
qwen daemon token --port 4170 --remove # delete only the local sidecar
```

优先使用 `QWEN_SERVER_TOKEN` 而不是 `--token`，后者会出现在 shell 进程列表中。`--save-token` 要求显式提供令牌，否则拒绝启动。sidecar 文件是与发现记录位于同一运行时目录下的 `daemon/daemon-<port>-<pid>.token`；它在 POSIX 上的权限为 `0600`，从不会写入发现记录或守护进程日志。`qwen daemon stop` 会删除它，而 `qwen daemon restart` 会把它带到替换后的实例。`qwen daemon token --remove` 只删除本地副本，不会更改或撤销正在运行的守护进程的凭据；要轮换凭据，请停止守护进程，再用新令牌启动。普通的 `qwen serve`（包括 `--open-with-auth`）不会写入该 sidecar 文件。

`qwen daemon restart` 通过 `daemon stop` 停止一个已注册的守护进程，再通过 `daemon start --wait` 按记录的端口和主机名重新启动，并沿用记录中的启动工作区、Conversations 工作目录根、Web Shell 模式和 `--require-auth` 设置；`--web`/`--no-web` 和 `--require-auth`/`--no-require-auth` 会覆盖记录中的值。持久化的工作区注册由新守护进程自行恢复，而不是作为 `--workspace` 重放。其他所有 `qwen serve` 选项（例如 `--profile`、`--channel`、`--allow-origin` 或速率限制）都会重置为默认值，因此配置了这些选项的守护进程请通过 `qwen serve` 重新启动。在停止任何进程之前，restart 会拒绝以下情况：HTTPS 守护进程、已不存在的启动工作区、从守护进程托管的 shell（例如它的 Web Shell 终端）内部运行，以及没有提供 `--token` 或 `QWEN_SERVER_TOKEN` 的 bearer 守护进程；正在运行的 bearer 守护进程必须接受该令牌，因此 restart 永远不会轮换凭据。仅保存在工作区 `.env` 或设置文件中的令牌不会被 `qwen daemon` 读取。只有你传入 `--force` 时，它才会被转发给 `daemon stop`。如果记录的端口已被占用，守护进程会在下一个空闲端口上启动，restart 以非零状态退出。

当前守护进程记录的 Conversations 根目录会在 `daemon restart` 时保留，即使执行重启的 shell 中的 `QWEN_CONVERSATIONS_DIR` 已经改变。不含该字段的旧版发现记录会重新使用启动环境或默认值，无法保证沿用之前的选择。要选择其他根目录，请停止守护进程，再用新值启动。持久化和恢复要求参见 [Conversations 工作目录](./qwen-serve-config.zh-CN.md#conversations-工作目录)。

## 守护进程日志文件

`qwen serve` 会在普通重启之间持续把诊断记录追加到固定的活动路径：

```
${QWEN_RUNTIME_DIR or ~/.qwen}/debug/daemon/daemon.log
```

每条文件记录都包含每次启动随机生成的 `runId` 和守护进程 PID，监听器启动后还包括实际的 `port=`。每条 stderr 记录的头部以 `pid=` 开头，开始监听后还会带上 `port=`（错误的堆栈帧作为缩进的续行跟在该头部下方），因此共享同一日志接收端的多个守护进程在按 PID 过滤时，每条记录仍能对应到各自的进程。成功取得固定日志所有权的守护进程，还会在支持符号链接的平台上把 `debug/daemon/latest` 更新为指向 `daemon.log`。在 macOS/Linux 上，可以用以下命令跟随轮转：

```bash
tail -F ~/.qwen/debug/daemon/daemon.log
```

在其他平台上，请将查看器配置为在路径名被替换后重新打开它。只保留旧文件句柄的查看器在轮转后会停留在归档文件上。

日志记录生命周期消息、路由错误（带 `route=` 和 `sessionId=` 上下文）、ACP 子进程的 stderr，以及设置 `QWEN_SERVE_DEBUG=1` 时额外的桥接调试痕迹。通过 `info` / `warn` / `error` 记录的生命周期消息、警告和错误仍会输出到 stderr；对它们而言，文件日志是**附加的**，而不是替代。启动记录只写入文件。ACP 子进程的 stderr 则不然：桥接会在子进程的每一行到达时将其写入 stderr，并加上子进程的 pid 和工作区作为前缀，同时也记录到文件中。因此，输出频繁的子进程仍会让外部捕获不断增长，此项改动对此没有任何作用。

例外是常规的逐请求访问记录（`INFO ... request completed`）以及下文所述的聚合摘要 `access polls aggregated`；两者遵循同一项选择性启用规则。在固定文件日志健康时，这类记录只写入文件，这样稳定状态下的 UI 轮询就不会让本身没有轮转机制的外部捕获（`launchd`、`systemd` 或 shell 重定向）不断增长。请用 `tail -F ~/.qwen/debug/daemon/daemon.log` 查看这些记录。状态码 400 及以上的访问记录属于 WARN，仍会输出到 stderr；在文件日志降级、当前守护进程写入回退日志族，或通过 `QWEN_DAEMON_LOG_FILE=0` 禁用文件日志时，所有访问记录也都会输出到 stderr。守护进程运行期间文件副本被拒绝或丢失的记录（队列压力、写入失败、轮转失败）同样会输出到 stderr。进程退出时仍在队列中的记录可能会像任何缓冲的文件写入一样丢失，因此进程被终止前的最后几个请求可能在两个目标中都缺失；如果 stderr 写入本身失败（例如捕获所在的卷已满），情况也一样。一旦报告了任何日志问题，当前守护进程在本次运行的剩余时间内都会重新把访问记录镜像到 stderr。

稳定状态下的 `304 Not Modified` 轮询会被聚合，而不是逐请求记录。每次重新验证都按路由计数，大约每分钟一次，日志会为每个被跟踪的路由写入一行 `INFO ... access polls aggregated`，其中带有 `polls=` 和 `windowMs=`（从该窗口内计入的第一个 `304` 开始计算）。每个窗口最多跟踪 32 个不同的路由；超出时，轮询最少的路由的计数会合并到一行 `route=(other routes)` 中，不再单独可见。只有 `304` 重新验证会被聚合；访问日志记录的其他所有状态仍逐请求写入，例外是被排除的 `GET /health`、`POST */heartbeat` 和成功的 `GET */events`，以及访问日志 60 条记录 / 每秒 2 条的限制，超出的行会合并为一条 `access logs suppressed` 警告。优雅关闭期间也会写入尚未结束的窗口。

独立会话创建失败时，会额外记录 `Standalone session creation failed.`，并附上经过校验的目标 `sessionId`、失败的 `phase`、安全的 `reason`、`dispatchState` 和 `cleanupOutcome`。子会话创建会保留子会话 ID，并把经过校验的父会话单独记录为 `relatedSessionId`。如需私有的来源确认或传输细节，请按会话 ID 关联 `source_persistence_failed` 行；`write_not_confirmed` 并不指明文件系统层面的原因。已完成的隔离不同于回滚，`unknown` 也不能证明清理成功。公开的错误码和重试行为保持不变。这些诊断信息不包含原始错误原因、提示和来源负载。

活动文件会在即将超过 10 MiB 前轮转。每个日志族在 `archive/` 下保留四个归档，每条文件记录的上限为 256 KiB。内存队列最多容纳 4 MiB 尚未落盘的文件负载。因此，队列压力、轮转失败或文件系统故障都可能导致文件副本被丢弃；`GET /daemon/status?detail=full` 会公开日志器的健康状况、问题以及被丢弃的记录数/字节数计数器。

在一个日志命名空间中，只有一个守护进程可以拥有固定日志族。并发运行的守护进程会写入 `debug/daemon/runs/run-<runId>/daemon.log`；启动横幅和完整状态中给出的是权威路径。`runs/recent-fallback` 是一个尽力而为的定位器，指向最近的某个回退日志族，而它指向的日志族可能仍在使用中。健康的命名空间会收敛到大约 100 MiB：固定日志族约 50 MiB，外加一个不活动的回退日志族。存活或尚未过期的回退日志族会被保留，因此并发的守护进程或崩溃/重启风暴可能会暂时占用更多空间。

一个运行时目录就是一个所有权和保留命名空间。如果多个守护进程需要各自独立的历史记录，请使用不同的 `QWEN_RUNTIME_DIR` 值。在 POSIX 上，新建的守护进程日志目录仅对当前用户可访问（`0700`），新文件使用 `0600`。没有基于时间的过期机制。

### 禁用

设置 `QWEN_DAEMON_LOG_FILE=0`（或 `false`/`off`/`no`）可以完全跳过文件日志。原本会输出到 stderr 的每条记录仍会输出到 stderr，常规访问记录也会回到 stderr，因为已经没有文件来存放它们。因此，这项设置不会减缓外部捕获的增长，反而会加快增长。

### 与会话调试日志的关系

会话范围的调试日志（`~/.qwen/debug/<sessionId>.txt` 和 `~/.qwen/debug/latest` 符号链接）是独立的。守护进程日志位于同级的 `daemon/` 子目录中；这项功能不改变单会话调试日志的语义。

### 外部轮转

不要让外部 logrotate 规则指向活动的 `daemon.log`。守护进程是唯一受支持的写入者和轮转者；外部的重命名、删除或截断会使它的大小模型失效。在不修改日志族的前提下复制或转发记录是安全的。旧的 `serve-<pid>.log` 和 `serve-<pid>-<workspaceHash>.log` 文件保持原样，也不计入新的保留策略。
