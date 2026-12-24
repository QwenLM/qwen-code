# External Workspace 文件请求跨 Broker 副本执行

[English](2026-11-30-runtime-broker-external-file-replicas.md) | [简体中文](2026-11-30-runtime-broker-external-file-replicas.zh-CN.md)

## 故障

#18631 中，一个 Broker 获取了 Runtime Session，另一个 Broker 处理首次文件历史请求时返回
`runtime_session_not_found`。共享数据库里已有该 Session，但普通请求要求接收方的本地注册表中存在其上下文。
文件历史准备、工具预留、派发、结果轮询和释放之间也可能发生同样的路由切换。

## 请求处理

保留本地命中时的处理路径。缓存未命中时，按租户、Harness Session 和 Runtime Session ID 定位持久化记录。
对于外部文件运行位置，使用 acquire 已记录的原 binding 代次。接收请求的 Broker 本地缺少已验证的 lease 时，
复用现有的绑定接续路径，重新观测并校验原 Worker。控制、执行及释放继续执行原有的准入、存储所有权和派发
fencing 校验。此过程禁止替换 Worker、重新占有 Workspace 挂载或重放 acquire。

普通文件控制、Tool v2 预留、派发、结果轮询、取消和释放共用此查询。符合条件的控制和派发仍要求 Session
处于 READY。普通释放进入 RELEASING 后失败时，另一副本可在同一 Worker 上重试。显式生命周期 drain 和依赖
进程内 mount claim 的挂载归还继续遵循原有语义。

如果另一个请求正持有该绑定的恢复租约（无论在本 Broker 还是另一 Broker），落到冷副本的请求仍会收到原有的可重试
`runtime_reconcile_in_progress` 响应。Broker 在把请求转发给 Worker 之前就给出这个响应，因此它证明该请求没有启动任何操作。
Hosted Harness 据此在 30 秒的请求预算内重发同一请求，与已有的 `tenant_guard_contended` 处理一致。Hook 派发和
运行中 Hook 的状态查询都适用（#22295）。预算用完时恢复租约仍被占用，调用方会收到该拒绝。响应丢失仍属于结果不明，
绝不会因此再次派发。

## 验证

强制 acquire 和文件历史 bind 落在共享同一数据库的两个 Broker 副本。将文件历史 prepare、Tool v2 预留和派发、
结果轮询、释放也拆到不同副本。确认文件操作使用原 Worker，拥有唯一执行回执，归属不符、已释放或无法验证的
Session 无法访问该 Worker。在恢复租约被占用期间，让 Hook 分别到达同一副本和另一副本：两者都不得到达 Worker，
恢复完成后重发时各执行一次。杭州验收需检查文件的实际字节、原 Turn 的终态事件和 Session 清理。

## 修订 2：全部外部运行位置与其余 acquire 后接口

普通请求的冷接续不再局限于外部文件 capability digest，现扩展到所有受准入的外部运行位置：

- `WorkspaceExecutionProfile.isExternalWorkspaceRequest` 准入的全部 `external-workspace` 绑定（`CAPABILITY_DIGEST`、session 隔离的 `EXTERNAL_SHELL_CAPABILITY_DIGEST` 以及 `DEVELOPER_CAPABILITY_DIGEST`）；
- session 隔离且非托管上下文的 `external-scratch` 绑定。

Local、SSH、static 以及未准入的 workspace 绑定在普通请求上仍保持仅本地可查，在冷副本继续返回 `404 runtime_session_not_found`。

此前仍只查本地注册表的其余 acquire 后接口现统一接入该冷接续路径：

- 不携带内联 `payloadJson` 的延迟 `startExecution`；
- `acknowledgeExecution`（包括本地 Tool v3 回执与 publication v3 回执）；
- 未传 `writerGeneration` 的 `installPublisher`；
- 在冷外部副本上重试确认已预备 provider 执行的取消。
