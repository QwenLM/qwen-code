# Runtime Broker 的 Provider 准入

[English](2026-12-26-managed-provider-admission.md) | [简体中文](2026-12-26-managed-provider-admission.zh-CN.md)

**S4 第一阶段提案 · 2026-12-26。** 本文独立细化 [S0 多租安全提案](2026-12-26-managed-multi-tenant-security.zh-CN.md)，描述拟议决策，不表示控制措施已部署或通过认证。不增加接口、配置、数据库结构或运行行为。S0–S5 切片编号属于本系列，区别于 [2026-12-19 状态设计的切片](2026-12-19-managed-multi-tenant-status.zh-CN.md)。

## 现有契约能证明什么

基线 `a44af87b62482`。[Broker 契约](../../packages/managed-agent-server/docs/runtime-broker.md) 区分控制面生命周期、Broker 绑定和 Harness 执行。[服务](../../packages/managed-agent-server/runtime-broker/src/main/java/com/alibaba/qwen/code/runtimebroker/service/RuntimeBrokerService.java) 提供资源分配和排空操作。[Provisioner 契约](../../packages/managed-agent-server/contracts/src/main/java/com/alibaba/qwen/code/runtimebroker/RuntimeProvisioner.java) 区分资源身份、观察和处置。

- 同一分配请求的重试必须收敛到同一个存活资源。`reserveResource` 只做有界的创建前检查，不创建资源。Broker 独立核验启动身份。进程内的 `confirm` 默认可接受缓存租约；`isUsable` 是本地检查。
- 新进程不能仅凭持久化的 `READY` 接管资源。接管持久绑定要求原 Provisioner 观察物理资源，Broker 通过传输层核验身份。缺少持久身份的旧绑定以 `runtime_reconciliation_required` 拒绝接管。
- [RuntimeBindingRepository](../../packages/managed-agent-server/contracts/src/main/java/com/alibaba/qwen/code/runtimebroker/RuntimeBindingRepository.java) 定义了 `authorizeDispatch`。在同一父记录锁和事务内，绑定必须为 `READY` 且未请求排空，原会话必须为 `READY`，执行记录必须通过 CAS 从 `DISPATCHING` 转为 `EXECUTING`。仅取得协调权不授予执行权限。
- `external-scratch` 适用于没有注册工作区的会话独占 Worker。其 Provider 没有 `release` 路由，关闭会话不能证明 Worker 已停止。`external-workspace` 是面向已注册外部存储的另一种分配方式。后端名称和有效的 Worker 身份都不能证明隔离达标。

## 拟议责任与证明范围

S1 在接收流量前检查静态前提。未设置等级时保留现有行为，不声称合规；`trusted-local` 假定只有一个信任域。`enterprise` 要求进程、文件和凭据隔离、网络策略、资源上限、可验证清理和审计，互不信任的工作负载必须使用强沙箱。`untrusted-saas` 还要求每次执行都使用强沙箱。不能因负载信任关系未知而降低隔离要求。不支持的共享等级不得启动。

既有 `qwen.managed-agent.runtime-broker.isolation-class` 和 `qwen.managed-agent.runtime-broker.bound-session-isolation-class` 选择 Worker 共享方式，不决定 Provider 准入。S4 的准入判断独立于这两个取值：`session` 不能代替 Provider 证明，`workspace` 共享须有覆盖其范围的证明并满足所选等级。

S2 提供已认证主体和当前授权；S3 维护会话归属和写入者代际。部署方落实隔离并提供可独立核验的证明。Broker 决定选定资源能否执行。调用方输入、Provider 自报、等级选择和成功的 Runtime 握手均不能代替该证明。

1. **资源尚未创建时**，将已批准的策略和负载要求与实际 Provider 身份、资源池及证明覆盖的部署配置匹配。仅凭 Provider 类型无法确定资源池。该决策只允许范围内的分配，不授权执行。
2. **资源落位后**，Broker 必须将证明范围与观察到的物理资源及其当前租约身份、租户、会话、适用时的工作区及工作区代际、隔离范围、绑定及绑定代际关联。另行检查写入者权限。这些是决策输入，不是拟新增的令牌字段。基础设施证明只能在明示范围内覆盖多个资源；准入结果不能跨会话或代际沿用。
3. **每次使用时**，检查当前覆盖范围、有效性和撤销状态。任何输入变化后都要重新判断，包括策略变化和租约轮换。缓存成功结果、操作租约或 Worker 寿命不能延长证明有效期。证明缺失、过期、撤销、无法核验或不匹配时拒绝新工作，短暂故障也不例外。只有重新核验后才能重试；不得降级或静默切换 Provider。

## 拟议生命周期决策

**A — 分配。** 对 `warm`、`warmExternalWorkspace`、首次使用及重试，嵌入服务解析已授权的分配目标。预留或创建前，Broker 检查证明是否覆盖该 Provider。拒绝时不发起新的资源创建调用。`ensureResource` 或 `provisionAttested` 返回后，先核验实际范围与身份，再将绑定置为可用或交付负载数据和凭据。若中途失去证明覆盖，拒绝准入，保留原身份供清理，绝不停止其他持权方的资源。重试沿用原请求身份。

**B — 复用与调度。** 即使本地缓存命中，Broker 也要检查。同一获授权会话继续执行时无须抹除其活动状态。重新分配前，Provider 必须证明已清除此前的临时状态和凭据且保留持久工作区数据；Broker 要求独立核验，否则隔离停用该资源。这不授权新的共享方式。每次新执行都要独立于分配检查重新核验，包括排队的工作。保留原子调度门禁。若在交给传输层前失效，不得发送；区分确定未发送和发送结果不明。若无法保证证明一直有效到交接点，共享等级仍不得启用。

**C — 恢复执行。** 在持有恢复权期间，原 Provisioner 用 `reconcile` 观察保存的句柄，不替换资源。Broker 在接管执行前重新核验身份、当前授权和证明。观察无定论时只能再次观察，不能调度。不匹配则拒绝接管；重新创建须单独取得分配授权。对结果不明的执行，`reconcileExecution` 只查询原 Runtime，仅凭终态答复收敛 `UNKNOWN`，绝不重放。

**D — 停止与清理。** 准入证明过期阻止新工作，不阻止已授权的处置。控制面请求排空；Broker 阻止新调度，允许已授权调用收敛。只有获授权的生命周期责任方可以操作保存的 Provider、资源和代际。清理不要求当前执行许可，但仍须核验归属、操作权和代际。排空时重放保存的启动种子只能用于停止原资源，不能准入工作。

- 正常排空：检查 `supportsDrainedStop(binding)`，并要求匹配的 `stopDrained` 回执证明物理停止。执行清单、`release`、`forgetPlacement` 和时间流逝均不是回执。不支持停止或身份不确定时继续禁用资源，不得复用或据此释放存储。
- 绑定丢失：`recoverBinding(bindingId, expectedGeneration)` 只观察和清理，不重新解析产品授权，也不创建 Worker。取得持久化停止证明后，`recoverResources` 清除原物理占用；其默认实现拒绝清理托管工作区。只有清理成功才允许 `finishLostRecovery`。失败时保留禁用状态和证据，供限定范围的重试或人工处置。停止证明本身不能证明已清理干净。

A–D 均记录决策、原因、策略和证明引用、关联 ID 及可用的范围标识（含代际）。审计记录不得包含凭据、原始证明或文件内容。隔离停用指核验前禁止新用途，不是新增数据库状态。

## 验收计划，非测试结果

S5 夹具使用两个合成租户、同一租户内的不同角色、可控时钟及可记录调用的 Provider 和传输层。每例比较前后的持久化绑定、会话和执行记录，按目标和代际核对调用次数，并检查脱敏决策记录。对两个共享等级（`enterprise` 和 `untrusted-saas`）分别执行以下用例：

- **A：** 范围和身份有效时，重复请求只得到一个可用资源。缺少覆盖时创建次数为零。创建后过期或返回不同资源时，可用准入和新调度次数均为零。失去操作权的一方不得停止胜出方的资源。
- **B：** 合法续用调度一次。分别改变租户、角色授权、工作区代际、负载要求或资源池；再分别在排队期间及交接前让证明过期或撤销。每次拒绝均无新调用发出，包括向备用 Provider 的调用。并发排空阻止新授权。未核实清理时不得重新分配；核实清理后临时标记和凭据消失，持久工作区标记仍在。
- **C：** 重启后，观察结果、身份、权限和证明匹配时可接管且不创建资源。分别仅提供 `READY`、返回未知观察结果、使用过时代际或过期证明：新调度和替换创建次数均为零。对结果不明的既有调用只查询状态，不二次执行。
- **D：** 让活动绑定的证明过期。具备停止授权和清理证明时，验证新调度为零、原调用结果可收敛且只有保存的代际退役。再分别模拟回执缺失、占用清理失败和新代际出现：不得错误退役、释放存储或停止后继资源。重试只针对原目标。

## 上线阻塞

部署负责人尚须确定由谁签发和更新证明、强沙箱的判定标准，以及如何确定有效期、过期和撤销。本文不预设签发者、沙箱技术或有效时长。在这些事项拍板、端到端强制检查落地并取得真实 Provider 的隔离和清理证据前，不启用共享等级。夹具不能认证基础设施。切换策略前排空受影响的工作；回滚不得将活跃会话迁入隔离更弱的资源池。
