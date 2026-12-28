# Runtime 交接时的部署证据（S4.3c）

[English](managed-dispatch-evidence.md) | [简体中文](managed-dispatch-evidence.zh-CN.md)

## 缺口与范围

缓存会话等待槽位或通道时，[分配证据](managed-deployment-evidence.zh-CN.md)可能过期。保留宿主固定的[提供方证据](2026-12-27-managed-provider-evidence.zh-CN.md)范围、原子 `authorizeDispatch` 事务与排空规则。不改协议、数据库结构、共享等级或 S4.4。

## 决策

授权且通道就绪后，`RuntimeExecutionDispatcher` 从 `RuntimeBindingRegistry` 获取可选的 `DeploymentEvidence`。非恢复 `control` 以及 publisher/publication 凭据或通道安装也采用相同的本地检查与交接串行化；恢复、观察和清理仍保持豁免。先准备参数，再用该部署的同一把锁将最后一次时钟和覆盖检查、同步调用 `execute`、`executeV3` 或 `executeV4` 与 `replace` 串行化。检查是准入线性化点：先更新则更新生效，后更新不能撤回交接。同步传输准备可能延迟更新。锁外注册后续处理，不持锁等待完成。该顺序只针对本地交接，不保证网络送达或其他副本。正常路径不增加 SQL、RPC 或线程。

SQL 挂载操作开始后，Broker 在首次挂载、缓存会话重新挂载或已保存会话重新挂载交给传输层前复查证据。安装 publisher 凭据时，先检查租约，再做最后一次证据检查。若在挂载操作开始期间或检查租约时撤销证据，传输层调用次数必须为零。

原 Broker 退出后，若外部 Shell 仍在运行，携带原始且已验证授权的重复启动请求可以重连该执行的通道。接替的 Broker 必须先接管已到期的执行租约，才能观察结果并搬运输出。此恢复路径不能启动命令。为新执行打开通道仍须提供当前有效证据。

## 结算与验收

只有调用前的本地拒绝能证明 `not_started`。沿用既有所有权结算和后台兄弟记录清理，本次拒绝不轮询或确认。缺少 diagnostics 的已计量 V4 `not_started` 结算在后续读取时直接返回持久记录，不再发起 `statusV4` 查询；确认与排空也按已结算处理，不调用 Worker。独立排空仍对持久记录沿用 SSH 和外部 Workspace 的确认规则。不能仅凭错误码就认定可以跳过清理。租约丢失或存储故障不能绕过持久化栅栏。保留结果不确定、观察、清理和未启用行为。使用可控时钟与 JDBC 夹具验证：有效时调用一次；授权后撤销、范围不符或到达任一截止时间时传输调用为零且持久结算。丢失应答不得重放。真实部署另行验证。
