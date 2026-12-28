# Local Managed Runner 资源池

[English](runner-fleet.md) | [简体中文](runner-fleet.zh-CN.md)

## 问题与范围

个人 Worker 将工作区绑定到节点。CI 需要可替换的容量，无需更改远程 Shell 审批。GitHub 负责作业调度。不实现 Native Job 调度器，不迁移现有检查。

## 设计

- R1–R2：已配对主机通过独立管理进程主动加入。Gateway 接收经过设备认证的报告。`resources` 描述主机 CPU 数、内存字节数、可用磁盘字节数与槽位上限，独立于 `runner`（池、标签、状态）。报告临时保存；启用状态持久化，按租户、用户、节点隔离，默认关闭。标签只用于选择，不用于授权。
- R3–R4：Gateway 授予本地 `scripts/ci/ephemeral-runner` 管理器可续期的运行许可。仅本机操作员配置仓库、唯一池 ID、标签、镜像、槽位和凭证。管理器负责 JIT 注册和清理。排空、撤销或失联会停止补位并启动限时关闭，而非立即取消。禁止同池运行两个管理器。使用专用隔离主机，管理凭证置于 Worker 根目录和作业之外。
- R5：复用 Web Shell 计算节点与 serve 管理代理。区分期望与上报状态，不改变工作区准入。
- R6：手动触发的 Linux 冒烟任务使用独立标签。不检出 PR，不使用密钥。真实注册需要操作员批准和受限 Runner 组。

## R9.1–R9.3：容量观测

静态上限无法反映使用情况。`fleet.mjs` 在 `resources` 中可选上报两次采样之间的主机 CPU 忙碌百分比（首次未知）、内存已用和可用量（Linux MemAvailable）及状态目录所在文件系统总字节数。`manager.mjs` 只观察本地进程名：Runner.Worker 表示占用，只有 Runner.Listener 表示本地空闲，不代表可调度。不推断 GitHub 队列或分配状态。准备中、探测不可读、清理中均为未知；重试退避为异常。确认停止后全部槽位空闲。`slotUsage` 将配置槽位划分为 busy、idle、failed 和 unknown；关闭时 draining 与这些计数重叠。不包含作业数据、配额界面、额外 GitHub 调用或分发文件。

`runner-fleet.ts` 校验可选指标，不改变归属检查和授权策略。计算节点卡片和 managed-only 视图在可见时每 10 秒刷新节点列表。按 Gateway 剩余 TTL（旧服务端为 30 秒）使报告过期，刷新失败也生效。仅汇总未撤销且有效的报告；CPU 按数量加权，缺失指标标为未知。用隔离夹具验证新旧混用、版本稳定、响应延迟、过期后仍可排空及窄屏布局。管理器重试循环改动需与 R7.3 协调。

## 运维约束

在同一 Gateway 数据库内，首次启用后，一个节点与一个仓库/池 ID 永久绑定。排空和撤销不释放这个身份，因为断联的管理器可能仍在清理。更换设备时使用新 ID 并重新配对。禁止复制设备配置。报告在 30 秒后过期；启用需要当前版本号。令牌轮换、标签、仓库、池或槽位变更都会使授权失效。管理器上报 `running` 不代表 GitHub 有空闲 Runner。

恢复时检查池内所有已有槽位，包括缩容后超出新上限的槽位。新上限仅用于补位。主机最多可上报 100 个标签。

冒烟验证需要在专用主机上配置 `self-hosted`、`Linux`、`qwen-managed` 标签，Runner 镜像内需有 Node.js 22 或更新版本。参见[操作说明](../../scripts/ci/ephemeral-runner/README.md#optional-managed-fleet-local-execution-host)。在 managed-only 模式打开本地服务状态。首次加载失败或列表为空时，手动刷新也能发现主机。

## 验收

验证节点独立、跨用户更新被拒、重启持久化、过期报告、排空与恢复、管理器清理及 GitHub 手动运行。确认不上报的既有 Worker 不变。资源报告仅供参考，不代表资源预留。
