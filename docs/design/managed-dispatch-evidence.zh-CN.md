# Runtime 交接时的部署证据（S4.3c）

[English](managed-dispatch-evidence.md) | [简体中文](managed-dispatch-evidence.zh-CN.md)

## 缺口与范围

缓存会话等待槽位或通道时，[分配证据](managed-deployment-evidence.zh-CN.md)可能过期。保留宿主固定的[提供方证据](2026-12-27-managed-provider-evidence.zh-CN.md)范围、原子 `authorizeDispatch` 事务与排空规则。不改派发准入协议、数据库结构或共享等级；跳过从未启动的外部 Shell 通道时使用[外部容器发布](2026-10-25-external-container-publication.zh-CN.md)记录的 `publication:discard` 路由。

## 决策

授权后，`RuntimeExecutionDispatcher` 从 `RuntimeBindingRegistry` 获取可选的 `DeploymentEvidence`。非恢复 `control` 以及 publisher/publication 凭据或通道安装也采用相同的本地检查与交接串行化；恢复、观察和清理仍保持豁免。MCP owner 列表同样使用强制交接，没有豁免。先准备参数。准入检查读取 volatile 快照，不等待交接；`replace` 与 `handoff` 仍由该部署的锁串行化。再用同一把锁将最后一次时钟和覆盖检查、同步调用 `execute`、`executeV3` 或 `executeV4` 与 `replace` 串行化。对于外部 Shell 通道，在交接内打开工作进程通道，再进入调用续体，因此本地拒绝不会创建通道，后续更新也不能撤回已交接的调用。若 Broker 的发布安装交接已打开该通道，调度器只接收通道 ID，不重复准入检查。若异步打开的通道在关闭、取消或失去所有权后完成，调度器先把从未启动的执行本地结算为 `not_started`（若无其他调度器接管，则接管其过期租约），成功后才通过 `publication:discard` 丢弃 worker 通道；若结算失败、记录为 `UNKNOWN` 或由其他调度器持有，则保留通道。发布安装早返回仅对从未派发且已终止、已取消或缺失的执行同样处理，并在关闭时先把已准备的记录结算为 `not_started`；`UNKNOWN` 或可能仍有在途调用的执行保留 channel 以便恢复。共享槽位等待退出时，只有记录已结算或缺失且没有派发所有者时才丢弃已打开的 channel。可重试的所有权检查失败无法判定结果：不发送请求、保留通道供重试，也不把 worker 标记为失败。续租在等待部署交接前启动。交接只返回原始传输 stage；响应处理与结果轮询在解锁后注册。检查是准入线性化点：先更新则更新生效。同步传输准备可能延迟更新。锁外注册后续处理，不持锁等待完成。该顺序只针对本地交接，不保证网络送达或其他副本。

每次受部署证明约束的派发在交接锁内调用一次 `claimDispatch`。该事务锁定执行行，按数据库时间检查租约。有效租约保持不变。即使没有其他 Broker 尝试接管，租约过期的 `EXECUTING` 记录也会转为 `UNKNOWN`。事务返回后，调度器核对所有者、代际、授权和 Broker 关闭状态。由于等待行锁时部署证明或撤销信息可能过期，发送前还要复查两个截止时间。如果 Broker 在等待期间关闭，调度器不会发送请求，持有的调用可按 `not_started` 结算；若租约已过期且没有被其他调度器接管，结算会先重新接管再写入。

SQL 挂载操作开始后，Broker 在首次挂载、缓存会话重新挂载或已保存会话重新挂载交给传输层前复查证据。安装 publisher 凭据时，先检查租约，再做最后一次证据检查。若在挂载操作开始期间或检查租约时撤销证据，传输层调用次数必须为零。

原 Broker 退出后，若外部 Shell 仍在运行，携带原始且已验证授权的重复启动请求可以重连该执行的通道。接替的 Broker 必须先接管已到期的执行租约，才能观察结果并搬运输出。此恢复路径不能启动命令。为新执行打开通道仍须提供当前有效证据。

## 结算与验收

只有调用前的本地拒绝（包括等待部署交接期间失去所有权）能证明 `not_started`。沿用既有所有权结算和后台兄弟记录清理（仅在所有权结算成功后清理兄弟记录），本次拒绝不轮询或确认。缺少 diagnostics 的 broker 合成已计量 V4 `not_started` 或 `cancelled` 结算在后续读取时直接返回持久记录，不再发起 `statusV4` 查询；确认与排空也按已结算处理，不调用 Worker。携带 diagnostics 的 Worker 已结算已计量 V4 结果走 V4 确认（V3 族无 capture 结果携带 no-start receipt），从不使用旧版 SSH no-start 确认。独立排空仍对持久记录沿用 SSH 和外部 Workspace 的确认规则。不能仅凭错误码就认定可以跳过清理。租约丢失或存储故障不能绕过持久化栅栏。保留结果不确定、观察、清理和未启用行为。使用可控时钟与 JDBC 夹具验证：有效时调用一次；授权后撤销、范围不符或到达任一截止时间时传输调用为零且持久结算。丢失应答不得重放。真实部署另行验证。
