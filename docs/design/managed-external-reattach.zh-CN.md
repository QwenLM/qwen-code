# 重新绑定原外部 Workspace Worker

[English](managed-external-reattach.md) | [简体中文](managed-external-reattach.zh-CN.md)

## 问题与方案

Provider 重启可能丢失进程内绑定，而持久记录对应的外部 Worker 仍存在。观察到 UNKNOWN 不能证明 Worker 已消失，也不能因此创建下一代 Worker。常驻外部 Workspace 可以显式重新绑定已保存的原环境，携带其启动文档、作用域、provider handle 和 endpoint。

客户端在现有具备认证及大小限制的 HTTP transport 中增加 reattach 操作。通用外部 provisioner 默认关闭重新绑定，仅常驻 Workspace profile 启用。响应沿用现有观测及所有权校验；endpoint 变化会被拒绝，重新绑定路径不会进入创建流程。

## Worker 原地重启

Worker 进程可能在崩溃后或更换版本时，使用原启动文档在原 endpoint 上重启。此时它的核验结果与原进程一致，绑定、代次和租约仍然有效，但进程内存中的内容全部丢失：Session 上下文与激活状态、执行记录和 MCP 连接。

- **上下文。** Broker 每次重新认领外部 Workspace 挂载时都会安装并激活 Session 上下文，而不只在首次 acquire 时执行。两个请求都是幂等的，因此没有重启的 Worker 上 Session 不受影响。如果绑定正在排空，关闭 Session 时会跳过这两步，因为排空中的 Worker 会拒绝激活。使用 MCP 的 Session 在每次模型请求前都会重新 acquire。Worker 会接受对其不认识的 Session 的释放请求，因为已经没有内容需要释放；受限（confined）Worker 仍会拒绝。
- **MCP 连接。** Worker 从启动时间开始为连接编号，因此重启后不会复用已保存记录仍在引用的连接代数。Worker 不再认识某个已建立的连接时，Harness 先加载已保存的目录，在下一次发现时确认连接已丢失，然后重新连接并退役旧记录。释放一个 Worker 不认识的连接时，没有内容需要释放。
- **执行中的调用。** Worker 停止时仍在运行的调用不会重新发送。带扩展包的 Worker 会停止上一个进程留下的命令。它证明这些命令已消失后，Broker 把该调用记为 `ABANDONED`，其他 Session 可以重新使用该 Worker。之后取消能结束该轮，除非该 Session 带有 Hook。参见[有活动轮次时的 External worker 重启](2026-12-23-managed-external-worker-restart-active-turns.zh-CN.md)。
- **扩展包。** Worker 把准备好的扩展包保存在磁盘上，激活状态只保存在内存中。每轮开始时，Harness 向外部 Worker 查询当前生效操作的状态。如果不是已激活，Harness 会重新准备并激活同一个操作，Hook 也会重新 acquire 其 owner。失败只记录日志，不会结束本轮，因为本轮可能并不需要 Worker。
- **等待审批的一轮。** Harness 会在派发获批的调用之前重新准备 Worker。获批的 MCP 调用属于已丢失的连接，因此不会开始，需要模型再次调用该工具。参见[有活动轮次时的 External worker 重启](2026-12-23-managed-external-worker-restart-active-turns.zh-CN.md)。

扩展包缓存目录必须在重启后保留。仍有四种情况没有覆盖：

- 如果 Worker 在另一个容器中被替换、所在容器重启，Worker 没有使用扩展包或设置了 `QWEN_MANAGED_HOOK_CGROUP_ROOT`，或它恰好在命令启动时被终止，正在执行的工具会保持结果未知。取消该轮也无法让它结束，同一 Worker 上的其他 Session 无法启动工具。只应在 Worker 上没有工具正在执行时替换或重启容器。
- 如果当时有工具正在执行，该 Session 无法关闭。带 Hook 的 Session 的该轮在取消后也不会结束，因此该 Session 不再接受新消息。
- 如果 Worker 在文件修改之后、保存其历史快照之前重启，该轮需要恢复。
- 如果 Session 的定义固定了 Hook 目录，但没有使用 MCP 或扩展包，它会保留旧的 acquire 状态，直到 Harness 重新加载该 Session；在此之前其 Hook 会失败。

## 兼容性与验证

本次更新补充常驻外部 Workspace 方案。外部 runtime client SPI 的实现方需要实现新增 reattach 方法；使用常驻重新绑定前，provider 需要支持对应端点。Scratch 的观察失败语义保持不变。

评审需要覆盖 UNKNOWN 后在同一 endpoint 返回 READY、原环境证据不匹配、拒绝和超时，以及 scratch 不进行重新绑定。保留的 HTTP、provisioner、启动和所有权回归源码仍需公开分支最新提交的 CI；不声称本地运行或测试通过。
