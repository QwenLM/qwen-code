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
运行中 Hook 的状态查询都适用（#22295）。预算用完时恢复租约仍被占用，调用方会收到该拒绝。
取消 Hook 会停止重发它的派发请求；如果此前的派发都被拒绝，该 Hook 会记录为已取消且从未启动。已经发出的请求仍会等待
响应，因为它可能已经启动了 Hook。响应丢失仍属于结果不明，绝不会因此再次派发。

Turn 对自己的 Hook 会等得更久。Broker 如果在恢复途中失联，它占用的恢复租约要到 30 秒到期后才会失效。30 秒的预算会提前
5 秒停止重发，于是 Hook 被记录为结果不明，Turn 一直阻塞到用户取消。因此，Turn 对自己的 Hook 的派发、状态查询和取消最多
重发 180 秒，相当于一个恢复租约、一次用满 120 秒时限的恢复，再加一次请求。单次请求仍在 30 秒后超时，派发授权的有效期为
300 秒。如果派发在整段时间内都被拒绝，会直接记录为结果不明，不再查询状态，因为 Worker 从未收到它。不属于这类等待的状态
查询（例如 drain 中的查询）仍使用 30 秒预算。

取消一个已在运行的 Hook 时，取消必须到达同一个 Worker，因此耗时可能与恢复一样长，但不会再等待其他事情。取消会停止重发
被拒绝的状态查询，并在已发出的请求得到响应后立即发出。如果取消在整个 180 秒内都被拒绝，Hook 会直接记录为结果不明，不再
查询状态。如果取消的响应带回了结果，就以该结果为准。如果取消没有得到响应，Turn 会查询状态，若 Hook 仍在运行则再次发出
取消；Worker 接受重复的取消。Worker 确认正在停止 Hook 之后，状态查询重新使用完整预算。

状态查询也可能得不到回答：连接中断、超时无响应、代理返回错误页，或者 Broker 自身出错、调用 Worker 失败而返回 5xx。这不能说明
Hook 的任何状态，而查询可以安全重复。因此 Turn 会像查询运行中的 Hook 一样，每 100 毫秒再查一次，直到连续 180 秒得不到回答。
取消没有得到回答时也同样重发。如果 Worker 不认识这个 Hook，或者 Broker 以 4xx 拒绝（例如 Runtime 已丢失），Turn 仍立即停止。
没有得到回答的派发绝不重发。drain 或后续 Turn 对未结算 Hook 所做的那一次状态查询也不重复，下一次查询会修正它的记录。

## 验证

强制 acquire 和文件历史 bind 落在共享同一数据库的两个 Broker 副本。将文件历史 prepare、Tool v2 预留和派发、
结果轮询、释放也拆到不同副本。确认文件操作使用原 Worker，拥有唯一执行回执，归属不符、已释放或无法验证的
Session 无法访问该 Worker。在恢复租约被占用期间，让 Hook 分别到达同一副本和另一副本：两者都不得到达 Worker，
恢复完成后重发时各执行一次。在两次重发之间取消 Hook：它不得到达 Worker。让一个 Broker 在恢复途中失联，并让 Hook 的派发、
状态查询和取消分别遇到它占用的恢复租约：Hook 只执行一次，租约失效后 Turn 继续。在状态查询被拒绝期间取消运行中的 Hook：
取消必须立即发出。再分别让取消一直被拒绝、让取消的响应丢失、让 Broker 在确认取消后立即失联：第一种情况记录为结果不明且
不查询状态，第二种情况会再次发出取消，第三种情况保留已确认的结果。让一次状态查询的响应丢失：Hook 只执行一次，Turn 继续。杭州验收需检查文件的实际字节、原 Turn 的终态事件和 Session 清理。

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

## 修订 3：另一副本恢复绑定期间的所有权校验

### 故障

#22358 中，一个副本已在处理某个 Session，另一个副本接管了同一绑定。前者随后对 `hook-status` 返回不可重试的
`409 workspace_close_identity_unverified`，Hosted Turn 因 Hook 结果未知而停下。Worker 及其 lease 均未变化。

所有权校验先无锁读取绑定，再在行锁内重新读取。两次读取只要有差异就会拒绝，包括操作权和认证代次的差异。一次恢复
会分三次提交修改这些字段：取得操作权、重新认证同一 Worker、释放操作权。每一次都可能落在两次读取之间。
Hook 执行、工具派发、acquire 和普通释放也受同一校验保护。

如果副本在恢复期间崩溃，故障会一直持续。已过期的操作权留在该行上，即使重新读取，每次校验也都会失败，直到某个副本
再次取得该绑定的操作权。

### 决策

以加锁读取的结果为准。它必须仍显示原 Worker，且处于调用方读到的状态：请求、seed、代次、资源句柄、lease、绑定状态
和 drain 标记均相同。存储所有权、Session 成员关系、Harness 准入以及新操作所需的 Workspace 授权照旧校验。

只有在已请求 drain 之后，才比较操作权和认证代次。drain 和退役依据自己的操作权行事，因此操作权被替换或过期时必须
停下。共享存储退役还依据这份有效的操作权，放行已删除的 Session。在 drain 之前，操作权属于正在恢复绑定的副本，与
调用方无关。

另一副本恢复绑定期间校验通过，并不是新的行为：调用方如果在操作权被取得之后才读取绑定，原本就能通过。

### 备选方案

- 完全不比较操作权。这样一来，操作权已被替换的退役流程仍能确认已删除 Session 的结果。
- 遇到差异时返回可重试的 `503`。工具派发会把拒绝记录为自己的结果，acquire 的最后一次校验会把它转成不可重试的
  失败，两者都不会重发。过期的操作权可能会耗尽所有重试。
- 由 Harness 重发 `409`。Harness 无法把它与 Worker 确实发生变化的情况区分开。

### 限制

如果 drain 恰好在两次读取之间开始，或其操作权在此期间被替换，状态查询仍可能被拒绝。已经被阻塞的 Turn 不会因此解除
阻塞。状态查询因其他原因（例如超时）失败时，Harness 仍会记录为结果未知。

### 验证

在 H2 和 MySQL 上，分别使用 session 隔离的绑定和共享绑定，在两次读取之间修改该行：取得操作权、重新认证 Worker、
释放操作权，以及留下已过期的操作权。原 Session 每次都必须仍被认定为持有者，`hook-status` 必须到达 Worker。请求
drain、变为 DRAINING、drain 操作权被替换以及 endpoint 变化，仍必须被拒绝。

## 修订 4：关闭时交出恢复

### 故障

Broker 恢复绑定时持有 30 秒的操作权，并持续续期。关闭 Broker 会停止续期，也会丢弃正在等待的重试，但不会释放操作权。
在操作权过期之前，其他副本会一直以 `runtime_reconcile_in_progress` 拒绝该绑定的请求，而实际上已没有副本在恢复它。

### 决策

如果恢复只是观测并认证原 Worker，其 Broker 可以在任意时刻放弃操作权。Broker 记录这类操作权，并在 `close()` 中释放：
此时调度器已停止，数据库仍可用。释放操作权也会拦住旧操作：之后才到达的 Worker 响应不能再写入该绑定。

这适用于由预热或 acquire 发起的恢复，以及冷请求（包括 Hook）所做的查询。如果操作可能正在创建、改变或停止 Worker，
则保留操作权：首次创建、drain、清理已丢失的 Worker，以及维护恢复。其他副本仍须等待这些操作权过期。

`close()` 在第一次释放失败时停止，这样数据库不可用时，不会为每个操作权各拖延一次关闭。其余操作权自行过期。

### 限制

- Broker 崩溃或被强制终止时，操作权仍会保留最多 30 秒。
- 如果恢复在 Broker 关闭期间才开始，其操作权也可能留下。
- 服务关闭时先等待未完成的请求，最多 30 秒。恢复在此期间保留操作权，因为它仍可能完成。

### 验证

在 H2 和 MySQL 上，分别针对预热和 Hook，在 Broker 认证 Worker 期间将其关闭。随后另一副本上的 Hook 必须立即执行，
迟到的 Worker 响应不得改变绑定。在 H2 上，在恢复等待下一次重试时关闭 Broker：操作权必须已释放。在首次创建期间
和清理已丢失的 Worker 期间关闭 Broker：操作权必须保留。
