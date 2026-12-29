# D29：见证 LOCAL Git 停止

[English](managed-git-d29-supervisor.md) | [简体中文](managed-git-d29-supervisor.zh-CN.md)

## 边界

日志需要独立的停止验证器。工作进程响应或父进程退出都不能证明后代进程已停止。本切片在 contracts 增加 `LocalGitSupervisor`，在 runtime-local 增加 `LinuxGitSupervisor`，在 persistence 增加 `WorkspaceGitWitness`。不注册工厂、Bean、Clone 路径或写入口。

## 执行与证明

只有 `capabilities()` 可以在没有检出目录时启动 `--help`。`read` 和 `reserve` 都要求提供检出目录。监督器拒绝超过 64 KiB 的请求和超过 2 MiB 的响应。首次调用 `dispatch` 即消耗该执行域。如果首次调用失败，即使只是在校验阶段失败，执行域也保持未封闭，且不能重用。

要求专用非 root Linux 账户、独占的 cgroup v2 委派，以及受信、不可变、root 所有且无子挂载的只读镜像挂载点。部署必须排除其他写入方和挂载变化。启动前复核宿主和挂载身份。仅在已加入组的进程是唯一成员时放行。Bubblewrap 隔离网络并只读挂载检出目录；仅一次性写域可将普通 `.git` 目录绑定为可写。

委派的 cgroup 根目录专用于 Git 监督，不与运行时代理组或其他写入方共享。委派的 cgroup 根目录及其 `cgroup.procs` 归该服务账户所有，服务进程运行在该子树内。只读镜像以文件系统根路径挂载为只读（mountinfo 挂载根为 `/`），而不是可写文件系统的子目录 bind，且部署不得在别处开放该文件系统的可写挂载；镜像内预置 `/checkout` 目录作为检出挂载点。宿主策略必须允许非 root 账户创建 bubblewrap 用户命名空间且不剥夺沙箱内能力；前提缺失时在启动或派发阶段失败关闭。

成功退出后最多等待 2 秒，确认原组为空，再要求成功删除目录。清理不能证明停止。在认领线程上，对照运行中的日志项和已封闭域核对操作、代次、执行、宿主、bootId 和隔离身份。`begin` 在见证内部铸造新的随机 `executionId`，不接受调用方传入；认领线程把 `attempt.executionId()` 写入日志认领事实与证明中。因此其他线程无法仅凭日志字段铸造匹配的 `Attempt`——无论在认领写入日志之前，还是在 `end()` 之后。取消永久禁止派发，且只有尚未记录隔离身份时才可证明未派发。见证丢失或结果不明必须保留围栏；停止本身不代表成功。

## 集成与验收

对接 D28 时须在写前复核授权、物理身份和工作进程 v1 能力，再将独立观测的实际状态与事先计划比较。围栏所有权（`holder_id`、复核、释放）继续使用 fence 自身的 `executionId`，而日志认领事实与停止证明必须使用见证的 `attempt.executionId()`。由于 `progress` 不会覆盖 `executionId`，调用方必须在认领提交 `pending` 到 `running` 之前于认领线程调用 `begin(operationId, pendingGeneration + 1, host, boot)`（例如在 `recordStart` 中先于 `journal.move` 执行），相应调整 D28 的 `execute` 与 `proof`，并且只在结算完成后才在该线程的 `finally` 中调用 `end()`；包住 `end()` 的 `try/finally` 必须紧接在 `begin()` 之后开始并完整覆盖认领事务，确保认领失败不会泄漏线程局部状态。传给 `read` 和 `dispatch` 的请求按沙箱内 `/checkout` 寻址（`root` 为 `/checkout`，`allowedRoots` 为 `/checkout`，`stateDirectory` 位于 `/tmp` 下且不与 `/checkout` 重叠，`localRootIdentity` 取宿主 stat 读数，bind 挂载保持不变）。D30 必须选用已核验、会话独占的本地提供方，排除池化，并将本见证与 clone 停止验证器组合后提供给日志：本见证只证明非 clone 作业的 `running` 状态 `exited` 与 `notDispatched` 证明，不接受 clone 的 `cancelling` 或 `reboot` 证明，因此见证丢失或重启均保留围栏。不得降级。D32 须验证延迟空组通知、持续占用、身份丢失、伪造证明、取消和真实隔离下的索引与引用操作。监督器与见证行为已在委派 Linux cgroup v2 和 bubblewrap 环境实测通过；端到端 D28 执行器集成仍留待 D28 和 D32 完成。
