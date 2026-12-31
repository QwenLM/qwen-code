# 在守护进程下运行渠道

[English](./qwen-serve-channels.md) | [简体中文](./qwen-serve-channels.zh-CN.md)

[守护进程模式](./qwen-serve.zh-CN.md)可以把你配置的消息渠道作为由守护进程管理的 worker 进程运行，使它们的生命周期跟随守护进程，而且无需重启就能更改选择。渠道本身的配置参见 [渠道](./features/channels/overview.md)。

## 启动和控制渠道

```bash
# Start one configured channel under qwen serve
qwen serve --channel telegram

# Start several configured channels under daemon-owned workspace workers
qwen serve --channel telegram --channel feishu

# Start all configured channels
qwen serve --channel all

# Or start a token-protected daemon with no channel worker
QWEN_SERVER_TOKEN=secret qwen serve

# Enable or replace its runtime selection later
qwen channel set telegram --token secret
qwen channel set telegram feishu --token secret
qwen channel set all --token secret

# Inspect or stop daemon-managed channels
qwen channel status --daemon-url http://127.0.0.1:4170 --token secret
qwen channel stop --daemon-url http://127.0.0.1:4170 --token secret
```

该模式是实验性的，由守护进程管理。它不会取代独立的 `qwen channel start` 命令：不带 `--daemon-url` 时，现有的 `qwen channel start`、`stop` 和 `status` 仍以独立方式运行。使用 `qwen serve --channel` 时，显式选择优先，守护进程会在开始监听之前预留渠道服务租约；如果初始 worker 无法就绪，启动就会失败。不带该参数启动时，守护进程会从每个受信任的已注册工作区恢复 `serve.channels`，因此非主工作区配置为启动的渠道会随守护进程一起恢复，不需要再调用运行时 API。如果两个来源都没有选择渠道，较重的渠道运行时不会加载，也不会预留渠道服务租约，直到第一次运行时 PUT，或者直到某个配置了自己 `serve.channels` 的工作区完成注册。守护进程启动后注册的受信任工作区也会恢复自己的 `serve.channels`，每次守护进程运行只恢复一次：之后再次注册它（在移除之后，或在其信任设置重新配置之后）不会重复恢复，因此你在此期间停止的渠道会保持停止。用显式 `--channel` 启动守护进程会完全跳过这一过程；用 `qwen channel stop`（`DELETE /workspace/channel`）停止渠道后同样会跳过，直到 `qwen channel set` 再次启用它们：注册工作区并不等于请求重新开启托管。如果启动时因为另一个实例持有渠道服务租约而放弃了设置恢复，那么整个运行期间也会跳过自动的后续恢复，即使持有者的记录已经消失；成功提交一次 `qwen channel set` 会在之后的注册中重新启用自动恢复，重启则会重新评估租约。单独启动某个渠道（`POST /workspace/channels/<name>/start`）会获取租约并运行该 worker，但不会重新启用自动恢复。暂时性的「已在启动中」启动竞争不会被这样锁定，而是由运行时的租约复查处理。每次跳过的恢复都会记在正在注册的工作区名下，并重述启动时放弃恢复的原因。启动时的恢复会跳过无法托管的名称并保留其余名称；后续注册则不同，如果工作区的列表中包含这样的名称，它的渠道一个都不会恢复，守护进程日志会记录原因。注册工作区不会等待其渠道启动完成。如果某个工作区列出的渠道名称无法由它托管，该名称会被跳过并记录日志，其他工作区的渠道继续运行；`all` 仍然只适用于主工作区。如果已就绪的 worker 之后崩溃，守护进程会继续运行，按有上限的重启策略重新启动它，并在 `GET /daemon/status` 中报告其状态（包括 `channel_worker_exited` 警告）。

自动恢复在 worker 启动之前遇到无效的启动字段、校验错误或租约错误时会跳过，记录对应的 `serve.channels` 来源，并让无关的设置继续生效。worker 启动失败后，只有清理成功，守护进程才会继续。由设置驱动的恢复在后台运行：守护进程无需等待适配器连接就会就绪，`GET /daemon/status` 会显示渠道 worker 从 `starting` 进入 `running`，全局运行时启动超时也不再适用于它，每个 worker 保留自己的启动超时。如果无法确认 worker 已停止，则沿用常规的启动失败行为，并且在 worker 终止未确认期间继续持有服务租约。显式的 `--channel` 选择仍然同步启动，并继续受全局运行时启动超时约束。请查看守护进程日志，了解被跳过或失败的恢复。

保存的启动名称不能为空，首尾不能有空白，也不能包含不安全的控制字符或不可见字符。无效条目会逐个跳过，并按数组索引记录日志。启动时既不会把它们修剪成另一个实例名，也不会改写设置。渠道启动开关反映的是持久化的配置，而运行时状态报告渠道是否正在运行。

运行时控制通过 `GET`、`PUT` 和 `DELETE /workspace/channel` 提供；对应的 SDK 辅助函数是 `getChannelWorkerControl()`、`setChannelWorkerSelection()` 和 `stopChannelWorker()`。PUT/DELETE/reload 使用严格的修改检查：受信任回环上的主调用方可以不带令牌调用，其他部署则需要操作者凭据。运行时选择有意设计为临时的：PUT 不会修改设置或启动选项，重启后会回到显式的 `qwen serve --channel` 选择；没有显式选择时，回到受信任主工作区的 `serve.channels`；两者都不存在时则为禁用。显式的 CLI 和运行时命名选择会去除首尾空白，并按首次出现的顺序去重；之所以保留顺序，是因为第一个渠道可能影响共享的模型选择。

基于守护进程的 `qwen channel set` 和 `qwen channel reload`，以及带 `--daemon-url` 的 `status` 和 `stop`，都无法获取 `--open-with-auth` 生成的令牌。请使用 `QWEN_SERVER_TOKEN`，并用 `--token` 把同一个值传给这些客户端，或者不使用带身份验证的打开模式。

守护进程在每个渠道的 worker 启动时读取该渠道的设置（令牌、`proxy`、每个渠道的 `model`）。要在不改变已提交选择的情况下重新读取设置，请调用 `POST /workspace/channel/reload`（SDK 的 `client.reloadChannelWorker()`，或 `qwen channel reload`）。重新加载会重新解析工作区归属，并通过同一条可安全回滚的协调路径重启选中的 worker。只要接入了运行时控制，就会提供 `channel_control` 能力；`channel_reload` 仅在管理器启用时提供。持久化的对话线程会从磁盘恢复。

每个选中渠道的 `cwd` 必须解析到一个已注册的工作区，渠道按其所属工作区分组：单工作区守护进程运行一个 worker（与之前相同）；多工作区守护进程（重复使用 `--workspace`）为每个拥有选中渠道的工作区运行一个 worker，每个 worker 绑定该工作区的 cwd、`QWEN_DAEMON_WORKSPACE` 和环境变量覆盖层。要在非主工作区中托管渠道，请在该工作区自己的 `.qwen/settings.json` 中定义它（无需 `cwd`），或设置一个与工作区路径相同的显式 `cwd`。只在用户/系统范围定义且没有 `cwd` 的渠道在多个工作区之间存在歧义：显式的 `--channel` 选择会导致启动失败，而自动恢复会记录归属错误，并在 worker 启动前跳过该选择。`--channel all` 仍然只适用于主工作区（它托管主工作区的渠道），且不能与命名渠道组合使用。

替换选择时，会先预检配置、归属和信任，然后才停止任何东西。有序选择没有变化的工作区 worker 会保留。如果某个有变化的 worker 无法启动，守护进程会停止新 worker 并恢复旧的选择。如果发送 SIGKILL 后守护进程仍无法确认旧子进程已退出，它会保留 PID 租约，并拒绝创建重复的 worker。只要至少有一个请求的适配器连接成功，worker 仍被视为就绪；此时 PUT 返回 `partial: true`，`/daemon/status` 会为缺失的适配器报告 `channel_worker_partial_connect`。守护进程未能启动的 `serve.channels` 名称（worker 启动失败的已配置选择、启动时无法确定归属的名称，或后续注册的恢复未能启动的名称）会在 `/daemon/status` 上报告为 `channel_restore_failed`；如果该名称由所在工作区自己的设置定义，它在该工作区的渠道列表中显示为 `error`，并附带 `lastError`。名称未被托管的其他情况只记录在守护进程日志中。

当适配器拒绝 `connect()` 时，当前的 worker 快照可能包含 `startupFailures` 条目，其中有渠道、`phase: "connect"`、可选的适配器代码，以及已隐去凭据的消息。`qwen channel set`、`qwen channel reload` 和远程的 `qwen channel status --daemon-url …` 会打印这些原因。如果在动态设置或重新加载期间所有适配器都失败，命令会收到 `502 channel_worker_start_failed`；响应中的原因描述的是这次尝试，其中的 `state` 描述的是回滚后的结果。之后的状态请求不会保留这次失败的尝试。每次 worker 启动最多保留 64 条原因；适配器代码应视为诊断信息，而不是稳定的分类。初始的 `qwen serve --channel …` 启动在没有任何适配器连接成功时仍会退出。
