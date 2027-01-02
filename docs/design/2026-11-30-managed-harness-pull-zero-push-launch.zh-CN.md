# Managed Harness Pull：零 Push 上线（P5）

[English](2026-11-30-managed-harness-pull-zero-push-launch.md) | [简体中文](2026-11-30-managed-harness-pull-zero-push-launch.zh-CN.md)

状态：设计提案，2026-11-30，2026-12-02 修订（Harness 版本混用，#18982）。P5.0 到 P5.5 已实现。§4、§5 和 §12 记录了 P5.1 的实现方式，§6 记录了 P5.2 的实现方式，§7 和 §8 记录了 P5.3 的实现方式，§10 记录了 P5.4 的实现方式，§11 和 §15 记录了 P5.5 的 gauge 和参考 chart 的实现方式。现状描述对照 `main` 的 `1948bd1f21` 核实，§7 和 §8 中的现状对照 `56a5c36cb2` 核实，§10 的描述对照 `b686d0837a` 核实。本文是 #18514 拉取调度提案的 P5 阶段，该提案已改为首次上线时零 Push 成员、无 Push 兜底。本文建立在 [Managed Harness Pull for Released Sessions（P1）](2026-11-27-managed-harness-pull-released-sessions.zh-CN.md)、[Managed Harness Pull for Turn Dispatch and Live Signals（P3）](2026-11-30-managed-harness-pull-turn-dispatch-signals.zh-CN.md) 和 [Harness event ingest](2026-11-27-managed-harness-event-ingest.zh-CN.md) 之上。删除 Push 代码属于 P6。

## 1. 问题与现状

开启 work pull、event ingest 和 first placement 后，认领了某个 Session 的 Harness 会通过自己的 poll 处理该 Session 之后的所有调用（P1 §7、P3 §4）。但 Java 仍然要求配置 Push 成员，30 秒兜底也仍在替 Pull 兜住几类它自己处理不了的情况：

1. **启动。** `HarnessConfiguration` 在未开启 `qwen.managed-agent.harness.pool.enabled` 时拒绝 work pull，并拒绝实例数不在 1 到 256 之间的静态 pool。
2. **能力合约。** `HarnessPoolConnector` 只在与静态成员协商时设置 `contract`，`contract` 为 null 时 `feature()` 一律返回 false。没有成员时，所有 `supports*` 方法都返回 false：
   - 创建 Session 时，带初始模型选择的请求会被以 409 `unsupported_feature` 拒绝；Session 选项把 plan mode、附件和 Session skills 都报告为不支持。
   - `HarnessCoordinator` 提交 Turn 时不请求 event ingest，因为 `supportsEventIngest()` 为 false。
   - holder channel 跳过合约比对，因为它只在 `contract` 已设置时才比对。
3. **Demand。** 没有 placement 的 Session，只有在本 Java 实例 60 秒内见过有空槽的 first-placement poller 时才记录 demand（`placesNew`）。否则 `select` 立即分配一个成员；没有成员时返回 503 `harness_pool_unavailable`，且不记录 demand。超过 `CLAIM_FALLBACK_MILLIS` 的 demand 会跳过 claim wait 去找成员。一个不是 pull-held、且属主不是成员的 `ACTIVE` placement 永远不会进入 gate。
4. **等待的上限。** `HarnessCoordinator` 把 `harness_placement_released` 和 `harness_pool_unavailable` 当作不计重试预算的 pool wait。唯一的上限是等待 churn 上限：按默认配置连续失败 20 次、退避（单次最多 1 分钟）累计约 15 分钟后，Turn 以笼统的 `hosted_harness_unavailable` 失败。
5. **会选成员的路由。**
   - 生命周期操作带着 `OperationRecord` 做 selection，跳过 gate，为某个成员执行 `assignForLifecycle` 或 `takeoverForLifecycle`。poll 认领只接受 `ACTIVE` 的 Session，所以处于 `CLOSING`、`ARCHIVING` 或 `DELETING` 的 Session 无法被认领。
   - Side query：`prepareSideQuery` 在可接收工作的成员中轮询挑一个，并让该 query 的 submit、status 和 cancel 都留在那个进程上。`supportsSideQueries` 要求存在成员。
   - Client-files 注册在 holder channel 上被拒绝，因为它的 token 是随机生成的，投递时无法重新签发。它的 selection 也不带获取，所以在零成员时，没有活跃 pull holder 的 Session 会被拒绝。
   - Package preparation（`preparePackage`、`inspectPackage`、`previewPackage`）会选一个成员。它的包最大 100 MiB。
6. **恢复。** departed-placement reaper 只会把过期的 suspension 转移给成员。在 P3.0 和 P3.3 的诊断运行中，poll 被切断的 holder 大约在 71 到 117 秒后变得可被接管，但下一个 Turn 没有产出首个文本，其中一次以 `runtime_preparation_timeout` 失败。P5.0 随后把这次失败追溯到测试环境，并发现剩余时间耗在认领等待上（§10）。
7. **容量。** 目前没有任何地方暴露有多少 demand 在等待认领。参考 chart 运行一个应用 Pod，其中两个 Harness 进程作为静态成员，且没有传 `QWEN_MANAGED_HARNESS_WORK_URL`。

以下部分在没有成员时已经可用：有活跃 pull holder 的 Session，其所有调用都经由 holder 的 channel；wake 工作、决定、relay 和取消都经 P1 gate 记录 demand；经 `observe` 路由的读取（恢复检查、缓存的 attachment、流观察）会从活跃 holder 得到回答，没有 holder 时按“不存在”回答。

## 2. 目标、范围与前提

### 目标

- Java 在零 Push 成员的配置下启动并提供服务。
- 能力合约在 Java 接收公共流量之前即已确定，并通过 SQL 在各副本间共享（[跨副本 SQL 共享 Hosted Harness 能力合约](2026-12-03-managed-harness-shared-contract.zh-CN.md)）。
- 向前兼容的不同版本 Harness 进程在滚动升级期间可以同时认领和持有 Session，不需要重启 Java（#18982）。
- 每个需要 Harness 的 Session 都会记录 demand，无论调用落到哪个 Java 实例。
- 没有 poller 认领的 Turn 在可配置的截止时间内结束，并带有明确的公开错误码。
- 生命周期操作、side query 和 client-files 注册在零成员下可用。
- 在 poll 停顿或排空之后，Pull 接替者完成下一个 Turn，旧 writer 被 fence。
- 等待认领的 demand 可度量，部署可以据此扩缩容。
- 上线指标是绝对数值，在负载门槛运行前约定。

### 非目标

- **Package preparation。** 零成员时继续返回 503 `package_preparation_unavailable`（§9）。
- **独立调度的 Harness Pod 与逐实例的 poller 身份。** 上线时 Harness 仍在应用 Pod 内，处于共享 token 的信任边界之内（P3 §15.1）。
- **删除 Push 代码。** 兜底、reaper 和成员选择在有成员的部署中保留到 P6。
- **自动扩缩容策略，以及参考 chart 的多副本支持。**
- **RocketMQ 提示与租户公平性。**

### 前提

1. 负载门槛之前需要 P3.3（#18808）：§11 的指标假定已有其 50 毫秒唤醒 tick。
2. 负载门槛之前需要修复 #18807（连续 Turn 的启动尾部延迟）。
3. 在设计恢复修复之前，先完成 poll 停顿实验（P5.0，§10）。

P5.1、P5.2、P5.3 和 P5.5 现在即可实现。

## 3. 设计决策

| 决策                | 选择                                                                                                                                                                                                                                                           | 理由                                                                                              |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| 模式                | 纯 Pull 模式：开启 `qwen.managed-agent.harness.pool.enabled` 且 `instances` 为空；只有同时开启 work pull、event ingest、first placement、Session Store 并配置其 binding key 时才合法                                                                           | 一个配置开关。有成员的部署在 P6 之前保持 P3 行为                                                  |
| 合约来源            | 持久化在 SQL（`ma_harness_contract`）中的跨副本共享活跃合约，按数据库时间租约 60 s（[共享合约设计](2026-12-03-managed-harness-shared-contract.zh-CN.md)）。向前兼容的 poller（`satisfies(active)`）立即认领并在租约过期后晋升；较弱 poller 按 fail-closed 拒绝 | 保持各副本收敛，不需要维护静态 feature 列表；向前兼容升级无认领中断（#18982）                     |
| Readiness           | 纯 Pull 模式下，合约确定之前 readiness 一直为 down                                                                                                                                                                                                             | 不会有公共请求因为还没有 Harness poll 过而看到某个功能被报告为不支持                              |
| Demand              | 每个带获取、且没有活跃 pull holder 的 selection 都记录 demand 并执行 claim wait。没有 `placesNew` 条件，也没有按 demand 年龄的兜底                                                                                                                             | Demand 在 SQL 里，每个 Java 实例上的 poller 都能看到                                              |
| 认领截止时间        | `qwen.managed-agent.harness-pull.claim-deadline`，默认自开始等待起 120 秒。超过后仍在等待的 Turn 以 `hosted_harness_capacity_unavailable` 失败                                                                                                                 | 调用方可据以处理的上限和错误码。Turn 以外的持久工作继续等待                                       |
| 生命周期            | 生命周期 selection 记录 demand。poll 认领在操作的 claim 之下接受待 close、archive 或 delete 的 Session，且只做 placement-only 认领。close 只联系活跃 holder                                                                                                    | 在认领中执行 `takeoverForLifecycle` 的同一组校验。协调器自己的生命周期 load 经 channel 到达认领者 |
| Side query          | 经 holder channel 在 Session 的 holder 上执行。没有活跃 holder 的 Session 先被认领                                                                                                                                                                             | 跨 Java 实例可用，不需要进程注册表                                                                |
| 请求体中的凭据      | Side-query claim token 改为其 claim 的 HMAC，client-files token 改为其 Session 与请求体所带 nonce 的 HMAC。channel 在入库前剥离它们和共享的 store token，由投递的 poll 重新签发                                                                                | 沿用 writer token 的做法。`ma_harness_request` 不存储任何秘密                                     |
| Package preparation | 纯 Pull 模式下不可用                                                                                                                                                                                                                                           | 包最大 100 MiB，超出 channel 的 16 MiB 限制                                                       |
| 兜底分支            | 纯 Pull 模式下跳过，在 P6 随其余 Push 代码一起删除                                                                                                                                                                                                             | 现在删除会改变 P1.1 和混合配置及其测试的行为，而这些到 P6 本来就会删除                            |
| 容量信号            | 两个 Micrometer gauge：等待认领的 Session 数，以及其中最老 demand 的等待时长                                                                                                                                                                                   | 数据库全局值，在每个 Java 实例上都相同                                                            |

## 4. 纯 Pull 模式

### 配置

当 `qwen.managed-agent.harness.pool.enabled` 为 true 且 `qwen.managed-agent.harness.pool.instances` 为空时，进入纯 Pull 模式。此时 `HarnessConfiguration` 要求开启 `qwen.managed-agent.harness-pull.enabled`、`qwen.managed-agent.event-ingest.enabled`、`qwen.managed-agent.harness-pull.first-placement.enabled` 和 Session Store，并配置 `qwen.managed-agent.session-store.binding-key`，缺任何一项都拒绝启动。配置了成员时，1 到 256 的规则和所有 P3 行为保持不变。`HarnessPoolConnector` 在构造时得知所处模式。

### 合约

- `recordHolderPoller` 把 poller 的能力文档解析为 `HarnessContract`。文档必须能通过 SDK 协商、写明的是正在 poll 的进程，并具备 `event-ingest/1`；否则该 poller 收不到认领，Java 对每个 boot 记录一次日志。
- 活跃 `contract` 通过 SQL（`ma_harness_contract`）在各副本间共享，使用 60 s 数据库时间租约（[共享合约设计](2026-12-03-managed-harness-shared-contract.zh-CN.md)）。满足当前活跃合约（`satisfies(active)`）的 poller 可以认领；向前兼容的超集 poller 每个 boot 记录一次新增能力日志，并在旧合约租约过期后将共享合约晋升到下一代。较弱或不兼容的 poller 按 fail-closed 拒绝（每个 boot 记录一次缺失/新增能力日志），不会拉低活跃合约。
- **认领。** poll 在认领候选之前调用 `servesClaim`。由该 poller 自己的 channel client 按其能力回答：Session 的 pin 和选择所需的 feature；对生命周期认领，则是该操作的协议和 profile。poller 不支持的候选留给其他 poller。只放置的认领不构造可能拒绝的 load，因此也靠这项检查。
- **Holder。** `channel` 通过 `agrees` 校验 `event-ingest/1` 与 `satisfies(active)`（不满足时先执行一次不节流的 SQL 同步，仍不满足则返回 `503 harness_pool_unavailable`），因此向前兼容的 holder 可跨副本正常访问，较弱 holder 仍按 fail-closed 拒绝。channel 按各自的 holder 加锁打开，所以不回应协商的 holder 不会拖延其他 poller 的认领。
- **Package 准备**在共享合约同时具备两个 package 准备特性且配置了对象链接时对外宣告支持；`acceptsPackagePreparation` 确保 work poll 只把 package 准备任务交给已通过协商且具备这两个特性的合格 poller。
- **Readiness。** 新增一个健康检查项 `harnessContract`，仅在 classpath 上有 actuator 时注册，因为服务端把 actuator 作为可选依赖。纯 Pull 部署把它加入自己配置的 readiness 分组（`management.endpoint.health.group.readiness.include`）；参考 chart 自己设置该分组，在 P5.5 中加入这一项。打包的 `application.yml` 不设置该分组，因为在未开启健康探针的环境里写上 `readinessState` 会导致启动失败。纯 Pull 模式下，它在 `contract` 设置前报告 down，其余情况报告 up。在参考拓扑中，每个 Harness 进程经 loopback poll 本 Pod 的 Java，所以 Pod 在第一次 poll 之后、启动几秒内即变为 ready。

没有任何 poller 到达的 Java 实例会一直处于 unready。这符合 Pod 内的上线拓扑。如果 Harness 进程经负载均衡 poll，该拓扑必须把 poll 路由到尚未 ready 的实例（§18）。

### Gate

纯 Pull 模式下，带 `mayAcquire` 的 `select`：

1. 若 Session 有活跃 pull holder，把调用路由到 holder 的 channel，与现在一致；
2. 否则记录 demand（生命周期 selection 也一样），唤醒本实例的 poll 等待者，并在虚拟线程上执行 claim wait（P3 §5）；
3. claim wait 结束仍没有认领时返回 409 `harness_placement_released`；在平台线程上则立即返回。

没有 `placesNew` 条件，也没有兜底年龄。一个不是 pull-held、且属主不是成员的 placement 被视为不可达的 holder：其 Session 记录 demand，在 writer lease 允许后由 poller 经 takeover CAS 认领。departed-placement reaper 找不到可转移的成员，保持不工作。过期的 suspension 改由 wake recovery 经 gate 处理。

## 5. 认领截止时间

- `qwen.managed-agent.harness-pull.claim-deadline`，默认 120 秒，为暂定值，在纯 Pull 模式下生效。
- 当一个尚未提交的 Turn 以 `harness_placement_released` 失败时，`HarnessCoordinator` 从 Turn 被接受的时间（`TurnRecord.createdAt`）与该 Session 当前 demand 的记录时间（`harness_claim_requested_at`）中较晚的一个开始计算等待。纯 Pull 模式下，gate 在它抛出的等待拒绝中带上该 demand 的已存在时长（按数据库时间），协调器用自己的时钟倒推，因此不新增查询。其他地方抛出的 `harness_placement_released`（例如在 release 之后入队的请求）不带时长，仍按普通 pool wait 处理，下一次尝试会进入 gate。排在之前工作后面的 Turn，或其 Session 后来才失去 holder 的 Turn，从记录 demand 时才开始等待；之前失败的 Turn 留下的 demand 也不会缩短新 Turn 的等待。超过截止时间，就以 `hosted_harness_capacity_unavailable` 和消息 "No Hosted Harness claimed the Session in time." 让该 Turn 失败。截止前，这次失败仍是不计预算的 pool wait，其重试延迟被限制在距截止的剩余时间以内，这样 Turn 会在接近截止时失败，而不是最多晚一分钟。
- **Runtime 准备与认领截止时间。** 准入前的 Runtime 准备（`prepareRuntime`）保留独立的就绪超时窗口（`preparationTimeout`，超时报 `runtime_preparation_timeout`），并继续在 `attach` 之前执行，确保已取消或准备失败的 Turn 不占用认领槽位。纯 Pull 模式下，尚未提交的 Turn 在等待 warm 完成（或处于可重试 warm 退避）期间，每轮先复查 Turn 所有权（dispatch lease、属主与取消状态），再查询 `unclaimedDemandAgeMillis`——仅当 `harness_claim_requested_at` 已记录且当前没有活跃 pull holder 时返回其数据库时长。若存在未认领 demand 且按同一锚点 `max(TurnRecord.createdAt, demandSince) + claimDeadline` 计算的截止时间已到，Turn 立即以 `hosted_harness_capacity_unavailable` 失败且不取消共享 warm future，不再被 `preparationTimeout` 拖住。若尚未记录 demand、已有活跃 pull holder，或 `preparationTimeout` 到期时未认领 demand 仍在自己的窗口内，则仍报 `runtime_preparation_timeout`——绝不把 Runtime 准备超时当作没有 Harness 认领的证据。当已挂载 Session 因存活绑定仍处于确认新鲜度窗口内而跳过 `prepareRuntime`（#23371）时，`attach()` 会立即通过 `HarnessClaimWait` 执行同一 `claimDeadline` 约束。
- 等待 churn 上限仍作为外层上限。
- 其他调用方保持现有处理。wake recovery、决定、消息 / 子结果 / channel relay 和 automation 扫描器把该错误码当作没有终态的等待，因为它们的工作是持久的，有认领后就会继续。生命周期操作把它当作可自行消除的等待（§6）。Side query 以现有的中断结束（§7）。
- Turn 在提交之前失败或被取消时，在结束它的同一个事务里清除该 Session 的 demand。候选按 demand 从旧到新处理，留下的 demand 会让 poller 去打开 Turn 已经结束的 Session，而较新的 Turn 则等到超时（#19580）。已为该 Turn 预留的认领仍留在 Session 上，但没有 demand 就不再计入 poller 的占用槽位，否则会一直占到 30 秒预留结束（#21906）。如果 poller 在 Turn 结束之前就把该 Session 读成了候选，它的认领会被拒绝，并继续处理下一个候选。一个 Session 同时只有一个活动 Turn，等待同一 Session 的其他工作会在重试时重新记录 demand。已提交的 Turn 失败时保留 demand，因为它可能留下只有再次打开才能结清的状态。
- 有些调用需要一个既没有 journal 也没有活动 Turn 的 Session，例如读取从未启动的 Session 的 MCP 配置。这类调用同样会记录 demand，并在认领等待结束后放弃。没有 Turn 会结束，也就没有事务来清除这条 demand，poller 会为早已离开的调用方一次又一次地预留该 Session，每次 30 秒（#22650）。因此，这种 demand 只维持一次完整的预留：当 poller 再次选中该 Session，而上一次预留已经到期且未被使用时，认领事务会丢弃 demand，不再预留，poller 继续处理下一个候选。调用方放弃时不丢弃，因为 demand 没有记录是谁登记的，而且重试仍可能用上这次认领。发放认领时也不丢弃，因为在 create 到达之前，只有预留能防止同一个槽位被重复发放。丢弃之后再来的调用方会记录新的 demand。活动 Turn 的 demand 及其排队位置保持不变。
- 截止时间必须长于部署补充容量所需的时间，在负载门槛中调整。
- 公共 OpenAPI 合约没有枚举 Turn 错误码，所以新错误码不需要修改合约。README 与配置项一起说明它。

## 6. 生命周期操作

### 调用

- 需要打开 Session 的调用，即 `settleLifecycle`、`prepareLifecycleResources`、`settleLifecycleResources`、`detachLifecycle` 和 `runLifecycleChildOperation`，经由 `lifecycleCall`，其 selection 带着 `OperationRecord`。纯 Pull 模式下 gate（§4）对它们生效：有活跃 pull holder 时经其 channel 收到调用；否则记录 demand，调用方等待认领。随后 leaf 连接器经 channel 为生命周期加载 Session（`loadLifecycleAttachment`，带 `forLifecycle(operationId, claimGeneration, version)`），与任何认领一样，这次 load 获取 writer 时消费预留。
- `closeSession(operation)` 只是让 holder 丢弃该 Session，不会打开任何东西。纯 Pull 模式下，它经 channel 发给活跃 pull holder；没有 holder 时不联系任何 Harness，也不返回应答的 boot。协调器随后依靠它对活跃 writer 的检查，这与现在由一个并不持有该 Session 的 Harness 应答时的做法相同；并且只在确有 Harness 应答时才设置“settle 已到达 Harness”的标记。

### 候选与认领

- **候选。** 纯 Pull 模式下，声明 `first-placement/1` 的 holder-channel poller 的候选查询还接受状态为 `CLOSING`、`ARCHIVING` 或 `DELETING` 的 Session，head 条件与 `ACTIVE` 的相同，前提是该类未结束的操作处于 leased 状态且其 claim 尚未过期。候选携带该操作的 claim：操作 ID、类型、claim generation、owner 和生命周期协议版本。这类候选，以及再次提供的这类预留，一律是 placement-only，因为生命周期权限由协调器自己的 load 携带。
- **认领。** poll 用 `claimForLifecycle` 认领这类候选：它带着候选中的操作 claim，经 `lockEligible` 执行 takeover（没有 placement 的 Session 则执行 assignment）：先加租户的生命周期锁和工具发布锁，再锁 Session 行，再执行 `requireLifecycleClaim`。这正是 `takeoverForLifecycle` 执行的校验。若操作的 claim 在读取候选之后已过期或已转移，认领以 `workspace_lifecycle_claim_fenced` 被拒绝，poll 把该错误码加入跳过列表。
- **加锁顺序。** 只对生命周期候选，poll 认领先加租户锁再锁 Session 行，与 `assignForLifecycle` 的顺序相同。

### 协调器

`SessionLifecycleCoordinator` 已经把 `harness_placement_released` 视为池等待（`HarnessCoordinator.isPoolWait`），与此前生命周期 selection 返回的 503 `harness_pool_unavailable` 相同。该等待不消耗操作的重试预算；超过预算后，操作以该错误码发布为 `recovery_blocked`，等待容量的操作因此保持可见。协调器只改动标记：close 返回了应答的 boot 时，才记录 settle 已到达 Harness。

## 7. Side query

- **现状。** 包装所有生产连接器的 `SdkHarnessBoundary` 既不转发 `supportsSideQueries`，也不转发 `prepareSideQuery`，二者因此返回接口默认值。于是无论接入哪种 Harness，side query 都不受支持，准入时以 503 `side_query_unavailable` 拒绝。进程测试（`HostedSideQueryProcessIT`）直接经 SDK 驱动 Harness，覆盖不到这一点。P5.3 转发这两个方法，并像对待 context compression 的 submission 一样转换 target 各调用的失败。
- `HarnessConnector.prepareSideQuery()` 改为 `prepareSideQuery(tenant, session)`，`ManagedSideQueryService` 传入该 query 所属的 Session。单 Harness 连接器忽略 Session 参数。
- 有成员时，pool 连接器仍按轮询选择一个接受新工作的成员。
- 纯 Pull 模式下，pool 连接器带获取地 select 该 Session（§4），并返回绑定到这次 selection 的 target。其 `instanceId` 和 `bootId` 是 holder 的。其 `submit`、`status` 和 `cancel` 经 `call(selected, …)` 执行，每次交换都经 holder 的 channel 排在该 Session 上。没有活跃 holder 的 Session 先被认领。
- `ManagedSideQueryService.dispatch` 目前在请求线程上准备 target。改为把准备工作放进它本来就交给 `managedAgentExecutor` 的任务中，该执行器的虚拟线程会执行 claim wait。query 的 claim 仍在准备之后获取，因此它指向的是 holder。
- claim wait 结束仍没有认领时，query 以 `side_query_dispatch_interrupted` 结束，与现在任何派发失败一样。
- 如果 holder 在 query 执行期间释放或失去该 Session，query 仍在那个进程中继续执行，并通过它的 claim 写入结果；claim 绑定的是实例和 boot，而不是 placement。服务的 status 探测随后会在入队时失败，因为 placement 已经变化。服务已经会记录探测失败的日志，并把结果交给 query 的结果写入或截止时间决定。
- 纯 Pull 模式下，`supportsSideQueries` 只取决于合约中的 feature。
- 代价：side query 在同时运行该 Session Turn 的进程上执行；在已释放的 Session 上发起 side query 会认领它，如果该 Session 已有 managed head，就是一次被动加载。

## 8. Channel 请求体中的凭据

目前 `HolderRequestCredentials` 只在入库前移除 `managedSessionStore.writerToken`，由投递的 poll 按 placement 重新签发。Side-query 和 client-files 的请求体还带着另外三个凭据：

| 请求体                                 | 字段          | 现状                                      | P5                                                                                 |
| -------------------------------------- | ------------- | ----------------------------------------- | ---------------------------------------------------------------------------------- |
| Side-query 的 submit、status 和 cancel | `claim.token` | 两个随机 UUID；`ma_side_query` 存储其 key | 租户、query、claim 的实例、boot 和 generation 的 HMAC。表中仍只存储其 key          |
| Side-query 的 submit                   | `store.token` | 共享的 Harness bearer token               | 剥离，并从配置中恢复                                                               |
| Client-files 的 `register`             | `token`       | 32 个随机字节；relay 存储其 SHA-256       | 租户、Session、server ID 和本次注册 `tokenNonce` 的 HMAC。relay 仍只存储其 SHA-256 |

- **client-files token 不由 generation 派生。** 注册被拒绝后的补偿会把 binding 回退到上一个 generation，于是下一次注册会复用被拒绝那次的 generation（`ClientFilesRelayStore.restore`）。该 token 是 relay MCP 通道唯一的准入凭据，若由 generation 派生，装上了被拒绝那次注册的 Runtime 就能访问下一次注册的浏览器。因此每个注册请求体在 `tokenNonce` 中携带 16 个随机字节；Harness 忽略该字段，没有 binding key 时它也不构成秘密。
- 两个 HMAC 都使用 Session Store 的 binding key，并各自带不同的用途前缀，因此都不会与 writer token 混淆。没有 binding key 时（例如 loopback 上的单个 Harness），两个 token 都保持随机。这样的部署没有 holder channel，因为 pool 要求配置该 key。
- channel 按路径识别这些请求体：`POST /side-queries`、`POST /side-queries/{id}/status` 和 `POST /side-queries/{id}/cancel`（后两者的 query ID 只在路径中），以及 `POST /session/{id}/client-files` 的 `register` 动作。它在存储请求体之前剥离全部四个字段。投递的 poll 恢复它们：writer token 与现在一样；store token 取自配置；两个派生 token 则由留在请求体或路径中的字段（query ID、claim 的实例、boot 和 generation；server ID 和 nonce）加上请求项的租户和 Session 重新计算。
- 于是 client-files 注册在 holder 上执行：pool 连接器去掉 `isChannel` 拒绝；纯 Pull 模式下注册带获取地 select，没有活跃 holder 的 Session 在注册前先被认领。注销则不带获取地 select，因为没有活跃 holder 的 Session 上没有已注册的客户端需要移除。
- gate 的 claim wait 只在虚拟线程上执行（§4），而注册请求到达的是请求线程。因此 `ClientFilesRelayService` 把注册的派发放到 `managedAgentExecutor` 的虚拟线程上执行并等待其结果。否则在已释放 Session 上的第一次注册总会失败，而 Web Shell 不会重试失败的注册。
- **按 Session 判断的能力。** `supportsClientFiles(session)` 询问一个可达成员该 Session 的 profile 是否允许 client files：foreground-only 或没有 profile 的 Session 会被 Harness 以 409 `hosted_client_files_profile_unsupported` 拒绝。没有可达成员时它目前直接返回 true，因此纯 Pull 模式下会对每个 Session 都宣称支持 client files。这个答案只取决于 Session 及其 Workspace 存储，每个 leaf 连接器读到的都一样，因此没有可达成员时，pool 询问一个专为此创建一次、从不联系 Harness 的 leaf 连接器。

## 9. 其他路由

- **读取。** 经 `observe` 路由的读取，即 `inspectRecovery`、`cachedRecoveryAttachment`、`discardManagedRecovery` 和 `observeStream`，已经会经活跃 pull holder 的 channel 得到回答，没有 holder 时按“不存在”回答。`inspectUnattachedRecovery` 只对 `ACTIVE` placement 回答。它们都不需要成员，P5 不改动其中任何一个。
- **Runtime skill 读取。** `runtimeSkillCandidates`、`runtimeSkillSnapshot` 和 `runtimeSkillArchive` 要求原 Runtime 属主，没有活跃 holder 时返回 409 `managed_extension_owner_unavailable`，这与它们对 pull-held Session 的现有行为一致。P5 保持不变。
- **Package preparation。** 纯 Pull 模式下保持不可用：`supportsPackagePreparation` 维持原值，`packagePreparationMember` 在没有成员时继续返回 503 `package_preparation_unavailable`。后续切片需要按选定进程寻址、而不是按 placement 寻址的请求项，因为 preparation、archive 获取和释放必须到达同一个进程；还需要 100 MiB 包的传输路径，例如把包暂存为 Store 资源。[通过对象链接的 Pull package preparation](2026-12-01-managed-harness-pull-package-preparation.zh-CN.md) 取代了这一计划：任何有能力的 poller 都可接收的单个条目完成整个任务，字节通过对象存储签名链接传输。

## 10. Poll 停顿或排空后的恢复

P1 §7 的停顿规则会释放停顿 holder 的 writer lease，之后接替者可以认领该 Session。在 P3.0 和 P3.3 的诊断运行中，Session 变得可被接管，但下一个 Turn 没有产出首个文本。P3.0 的分析曾怀疑是仍存活的 holder 持有的 Runtime。P5 没有猜测修复方式，而是先做了测量。

### P5.0 的发现

P5.0（#18822，以及 #18828 的持久化 Runtime 测试环境）用两个 Java 实例、两个 Harness 进程和 MySQL 8.4 跑两组。**停顿组**只阻断 holder 的 work poll。**排空组**通过正常的排空流程停止 holder。每个检查点记录两个 placement 的 epoch 和属主、Runtime binding、下一个 Turn 的派发及其终态事件，并以对迟到 writer 的拒绝作为对照。

- **之前的准备超时来自测试环境。** 测试环境用的是非持久化本地 Runtime，而 Runtime Broker 只能观测到自己拉起的 Worker。因此没有拉起该 Worker 的那个 Java 实例，在 120 秒的准备期限内一直把它视为未知。改用持久化本地 Runtime 后，两组共 8 个下一个 Turn 全部完成，属主正常交接，所有迟到写入都被拒绝。停顿规则和 Runtime 属主都无需修改。
- **停顿组：从释放到完成 46–80 秒，主要耗在 Turn 重试上。** gate 等待认领 2 秒，随后本次尝试以 `harness_placement_released` 失败，Turn 从 1 秒退避到 16 秒。在两次尝试之间落地的认领在那里找不到工作，认领者 3 到 6 秒后因空闲挂起该 Session，于是下一次尝试又发现它已被释放。停顿本身仍需 105 到 121 秒才会释放。
- **排空组：33–35 秒，几乎全部耗在一次认领预留上。** holder 开始排空时，它在途的那次 poll 仍计入一个空闲槽位，于是 Java 把 Session 预留给了它。随后 holder 自己的加载以 409 `hosted_harness_quiescing` 拒绝了该认领，而这个预留一直把其他 poller 挡在外面，直到 30 秒后过期。

### P5.4：修复

三处改动，都不触及停顿规则、Runtime 属主或 writer fencing。

**Turn 在一次 drive 内等待认领。** 纯 Pull 模式下，提交前的 attach 可能因 gate 的认领等待（`HarnessClaimWait`）而失败。此时 `HarnessCoordinator` 在同一次 drive 内再次调用 gate，而不是让本次尝试失败，直到有 poller 认领该 Session，或超过认领截止时间（§5）。

- 每一轮最多等待 2 秒，所以认领落地时 drive 正在 gate 中。50 毫秒的 holder-wait tick（P3.3）会在任何 Java 实例上把认领交给这次 drive，它的 attach 会在认领者因空闲挂起之前到达认领者。
- 每一轮之前，drive 重新读取 Turn。如果 Turn 的状态变了，例如变为 `CANCELLING`，本次 drive 结束，由下一次 drive 处理。dispatch lease 丢失时与其他地方一样结束 drive；期间 lease 在后台持续续期。
- 到截止时间时，认领等待进入 `transientFailure`，与 P5.1 一样以 `hosted_harness_capacity_unavailable` 让 Turn 失败。各轮之间不重复 Runtime 准备。
- 只有尚未提交的 Turn 这样等待，因为认领截止时间不约束其他等待。gate 的其他调用方仍是每次尝试等待一次 2 秒。
- 固定的短间隔重试不可行。每次重试都要记录失败、释放并重新认领 Turn、再次准备 Runtime，而连续 20 次失败的等待抖动上限会在大约 40 到 50 秒时结束 Turn，早于截止时间。
- Turn 在 gate 中等待时，被认领的 Session 会在空闲挂起之前收到它的 Turn，因此不再加"不挂起仍有 Turn 在等待的 Session"这条规则。重跑时检查没有被认领的 Session 在收到 Turn 之前被挂起（§16）。

**channel 请求等待同一 Session 在途的认领加载。** 预留一提交，认领就被视为活跃。在 P3.3 的 50 毫秒 holder-wait tick 下，等待中的调用方常在认领者自己的认领加载尚未完成打开（`openings.inFlight`）时，就经 channel 送达 attach（`/load`）。此时 Harness 监听器回答 409 `hosted_session_already_attached` 并触发重试；一旦重试退避达到或超过空闲挂起超时，认领者会在两次尝试之间因空闲挂起该 Session，使后续重试反复陷入同一冲突。现在 `hosted-harness-work-poll.ts` 会先启动同一次 poll 回复中的新认领加载，再派发该回复里的 channel 请求；每条 channel 请求在调用本地监听器之前，都会先等待同一 Session 在途的本地认领加载结束。其他 Session 的请求和只做放置的认领（`load === null`）不等待，且 channel 请求不等待排空 Harness 向远端上报 `claims:abandon`。

**被拒绝的认领立即放弃。** 认领的预留与已获取的 writer 是两种不同的权限：预留在认领者获取 writer 并消费它之前把其他 poller 挡在外面，而只有 writer lease 才能 fence 写入。目前 Harness 的 poll 客户端通过 Harness 自己的 load 路由加载每个认领。排空期间，这个路由在读取生命周期授权和获取 writer 之前就回答 409 `hosted_harness_quiescing`。客户端只记录这次拒绝，任由预留过期。P5.4 之后，客户端通过新的内部路由 `POST /internal/managed-harness-work/v1/claims:abandon` 上报拒绝，带上 tenant、Session、placement epoch、instance 和 boot。随后 Java 在一个事务中：

1. 仅当该 Session 的 placement 仍指向这个 instance、boot 和 epoch、状态为 `ACTIVE`、且预留仍然有效时，把 `harness_claim_reserved_until` 设为数据库当前时间。
2. 如果设置成功，像释放一样让该 epoch 待投递和已投递的 holder 请求过期。

每次认领都会推进 epoch，而 writer 获取在同一行锁下清除预留（`consumeClaim`），所以这些条件恰好确定那份仍未消费的认领。该更新先锁 `ma_session` 行，与 takeover 和释放的加锁顺序一致。它不改动 demand 及其时间戳、epoch、属主和 pull-held 标记。NULL 表示已消费，而认领截止时间和候选顺序都读取 demand 时间戳。`JdbcHarnessRequestStore.enqueue` 也在同一 `ma_session` 行锁下检查 `harness_claim_reserved_until`，一旦预留已过期或被放弃就以 `harness_placement_released` 拒绝，防止此前已选中该 holder 的调用方在 `abandonClaim` 之后入队请求。

预留只是现在就过期。接替者通过 takeover 现有的预留过期路径认领，每个 Java 实例的 work-poll tick 看到未预留的 demand 增加后唤醒自己的 poller。被路由到已放弃 holder 的 channel 的调用方会发现自己的请求已过期；channel 把它报告为从未执行，调用方经 gate 重试。

- **认证。** 无论是否放弃了认领，该路由都回答 204。它与 reply 路由一样接受 Harness token，处于共享 token 的信任边界之内（P3 §15.1）。
- **歧义。** poll 客户端只在收到这个应答时上报。抛异常或超时的加载可能已经执行，所以客户端不上报。上报丢失时，预留照旧在 30 秒后过期。
- **迟到的写入。** 在 writer 获取之后、或在接替者认领之后到达的上报不改变任何状态。在接替者认领之前，同一 boot 迟到的加载仍可能在被放弃的 epoch 上获取 writer。那时仍然只有一个 writer：客户端从不重试被拒绝的加载，被放弃的认领也不会再被重新提供。
- **不覆盖的情况。** 只做放置的认领（首次放置）和 P5.2 的生命周期加载经 holder channel 送达，拒绝会回到 Java 调用方，而不是 poll 客户端。P5.0 没有覆盖这条路径（§18）。

## 11. 容量、部署与上线指标

### Gauge

- `managed.harness.claim.demand`：已记录 demand 且没有有效预留的 Session 数。
- `managed.harness.claim.oldest_age`：最老的这类 demand 至今的毫秒数（数据库时间），没有时为 0。

两者来自对 demand 索引的同一次查询，每个实例缓存 5 秒，注册在 Spring 的 `MeterRegistry` 上。由于数值是全库视角、每个 Java 实例上报相同的结果，跨实例请使用 `max` 聚合而不要使用 `sum`（`sum` 会将信号按副本数倍增）。Micrometer core 已经经 actuator starter 进入 classpath；按模块规则，直接使用的库要在 server POM 中声明，并与 actuator 一样保持 optional。仅当开启 work pull 且 Micrometer 存在时才注册这两个 gauge。最老需求的时长是 time gauge，各 registry 按自己的基本时间单位上报，例如 Prometheus 用秒。actuator 的 web 暴露默认仍为 `health,info`，部署通过自己的管理端点暴露这两个 gauge。

### 部署

- 当最老 demand 的等待时长持续超过几秒时，部署扩容应用 Pod，并至少保留一个 Pod。每个 Pod 在终止前排空其 Harness 进程（P3 §6）。
- 参考 chart 去掉静态成员列表，设置三个 pull 开关，并把 `QWEN_MANAGED_HARNESS_WORK_URL`（本 Pod 的内部 origin）传给两个 Harness 容器；这两个容器保留各自的 loopback 监听器，用于加载认领。chart 保持单副本和 `Recreate` 策略，不做自动扩缩容。
- Turn 派发与"哪个 Pod 的 Runtime Broker 拉起了本地 Worker"无关，而 Broker 无法观测其他 Pod 拉起的 Worker（§10）。因此在 chart 运行多于一个副本之前，使用本地 Runtime 横向扩展应用 Pod 需要单独核查。

### 上线指标

以下指标为提案，适用于上线拓扑，前提是已有 P3.3 和 #18807 的修复，按每个信号至少 40 次操作的 p95 度量。它们高于 P3.3 在单个 CI runner 上的诊断测量值：中位数方面，holder-channel 投递 26 到 38 毫秒，Turn 被接受到 `turn.started` 约 0.46 秒，取消约 630 毫秒；新 Session 从 demand 到认领 787 毫秒；认领到获取 writer 的 p95 为 136 毫秒。

| 信号                        | 起点 → 终点                                           | 提议 p95        |
| --------------------------- | ----------------------------------------------------- | --------------- |
| Turn 启动，已持有的 Session | Turn 被接受 → `turn.started`                          | ≤ 1 秒          |
| Turn 启动，新 Session       | 首个 Turn 被接受 → `turn.started`                     | ≤ 3 秒          |
| 取消                        | 取消被接受 → `turn.cancelled`                         | ≤ 1 秒          |
| 审批                        | 决定被接受 → 恢复的 Turn 的下一个公共事件             | ≤ 1 秒          |
| Demand 到认领（有空槽）     | 记录 demand → 认领提交                                | ≤ 1.5 秒        |
| 认领到获取 writer           | 认领提交 → 预留被消费                                 | ≤ 1 秒          |
| 没有可用 poller             | 开始等待（§5）→ `hosted_harness_capacity_unavailable` | 截止时间 + 5 秒 |
| 意外错误与超时              | 设计结果之外的任何失败                                | 0               |

首个可见文本和消息被取用的时间包含模型延迟。每次运行都报告，但不作为门槛。

## 12. 切片

1. **P5.0：停顿实验（仅测试）。** §10。现在即可在现有测试环境上运行。
2. **P5.1：纯 Pull 模式。** §4 和 §5：配置、合约与 readiness、gate 和认领截止时间。不改 SQL。生命周期选择在 P5.2 之前保持现有路径；P5.2 让这些 Session 可被认领，并让它们经过 gate（§6）。
3. **P5.2：生命周期认领。** §6：候选与认领的 SQL、close 路由和协调器的等待。需要 MySQL 证据验证加锁顺序。
4. **P5.3：channel 凭据、client files 和 side query。** §7 和 §8，包含 `HostedPublicWorkspaceIT` 中的纯 Pull 真实进程测试（§16）。
5. **P5.4：认领等待与被拒绝的认领。** §10：Turn 在一次 drive 内等待认领，排空中的 Harness 放弃它拒绝了的认领。
6. **P5.5：gauge 与参考 chart。** §11。
7. **P5.6：上线门槛。** §16 中的负载、无 poller、恢复和回滚运行，在 P3.3、#18807 的修复以及 P5.1 到 P5.5 之后进行。

P5.0 到 P5.3 以及 P5.5 可以并行推进。§17 全部满足时 P5 结束。

## 13. 兼容性、发布与回滚

| 配置                                                 | 行为         |
| ---------------------------------------------------- | ------------ |
| 配置了静态成员，任意开关                             | P3，保持不变 |
| 开启 pool、没有成员、所有必需开关和 binding key 齐备 | 纯 Pull 模式 |
| 开启 pool、没有成员、缺少某个必需开关或 binding key  | 拒绝启动     |

- **Harness。** 纯 Pull 模式需要 poller 声明 `work-pull/1`、`holder-channel/1`、`event-ingest/1` 和 `first-placement/1`，并设置 `QWEN_MANAGED_HARNESS_WORK_URL`。不声明 `holder-channel/1` 和 `event-ingest/1` 的 poller 收不到认领，因为没有成员规则会接纳它。不声明 `first-placement/1` 的 holder-channel poller 只能认领已有 managed head 的已释放 Session。
- **Work 和 Session Store 传输。** Harness 默认要求非 loopback 的 Work 地址使用 HTTPS。在隔离的预发网络验证独立 Harness 部署时，可设置 `QWEN_MANAGED_HARNESS_WORK_ALLOW_INSECURE_HTTP=true`，并把内网 HTTP 地址填入 `QWEN_MANAGED_HARNESS_WORK_URL`。池化 Harness 仅在 Session Store 的 base URL 等于这个已校验的 HTTP origin 时，接受描述符中的 `allowInsecureHttp: true`。Work 请求仍要求 Harness bearer token，Session Store 请求仍要求与 placement 绑定的 writer 凭据。HTTP 会以明文传输这两类凭据。
- **版本变更。** 在 `Recreate` 策略下，所有 Harness 进程同时停止。pull-held Session 的 writer lease 在 60 秒内失效，请求项在各自截止时过期，预留在 30 秒内失效，已记录的 demand 保留。新版本的 poller 经 lease 已过期的分支认领这些 Session，运行中的 Turn 经现有的 lease 失效路径恢复。回滚到更早的纯 Pull 版本走同样的路径，前提是 schema 一致。
- **第一个纯 Pull 版本**没有纯 Pull 的前一版本。更早的版本需要静态成员，也就是上线决策所排除的 P3 配置。因此上线后发现的缺陷通过向前发布修复。

## 14. 失败与竞态语义

| 窗口                                                    | 要求的结果                                                                                                                                                                               |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 没有 poller 到达某个 Java 实例                          | 该实例保持 unready，其他实例继续服务                                                                                                                                                     |
| 某个 poller 的合约与活跃合约不同                        | 若满足活跃合约（向前兼容超集），按 `servesClaim` 认领并在租约过期后晋升共享合约；若更弱或不兼容，按 fail-closed 不给认领；Java 对每个 boot 记录一次差异                                  |
| 某个 Turn 没有可用 poller                               | Turn 等待；到截止时间以 `hosted_harness_capacity_unavailable` 失败；其 demand 被清除                                                                                                     |
| 截止前有 poller 空出槽位                                | 它认领；等待中的调用方经其 claim wait 或下一次尝试，通过 channel 到达它                                                                                                                  |
| 生命周期操作的 claim 在读取候选与认领之间过期           | 认领以 `workspace_lifecycle_claim_fenced` 被拒绝并跳过                                                                                                                                   |
| 生命周期认领的预留在生命周期 load 之前过期              | 其他 poller 以新 epoch 认领；迟到的 load 在获取 writer 时被 fence                                                                                                                        |
| 没有活跃 holder 时 close                                | 不联系任何 Harness；由活跃 writer 检查决定                                                                                                                                               |
| side query 执行期间其 holder 释放了 Session             | query 通过其 claim 写入结果；status 探测在入队时失败并记录日志                                                                                                                           |
| 没有 poller 认领 side query 所属的 Session              | query 以 `side_query_dispatch_interrupted` 结束                                                                                                                                          |
| client-files 注册在其 binding 前进之后被拒绝            | binding 回退；下一次注册以新的 nonce 复用该 generation，被拒绝那次的 token 仍然无效                                                                                                      |
| 没有 poller 认领 client-files 注册所属的 Session        | 注册以 503 `client_files_relay_unavailable` 失败，并恢复之前的 binding                                                                                                                   |
| 有人读取了 `ma_harness_request` 中存储的请求体          | 其中不含任何 token：writer、store、claim 和 client-files token 都只在投递时恢复                                                                                                          |
| 一个不是 pull-held、属主也不是成员的 `ACTIVE` placement | 其 Session 记录 demand；writer lease 允许后由 poller 认领                                                                                                                                |
| 所有 Harness 进程同时重启                               | lease 失效，demand 保留，新的 poller 认领；每个运行中的 Turn 经 lease 失效路径恰好结束一次                                                                                               |
| 排空中的 Harness 自己的加载拒绝了它的认领               | 它上报这次拒绝；Java 立即让该预留过期，接替者以新 epoch 认领                                                                                                                             |
| 拒绝的上报在 writer 获取或另一次认领之后到达            | 它指向已消费或更旧的认领，不改变任何状态                                                                                                                                                 |
| 认领的加载抛异常或超时，或上报丢失                      | 不放弃任何认领；预留在 30 秒后过期                                                                                                                                                       |
| 调用方在认领预留过期或被放弃后尝试入队请求              | 入队在 Session 行锁下以 `harness_placement_released` 拒绝，不会写入请求项                                                                                                                |
| channel 请求在认领者自己的认领加载进行中到达            | poll 客户端先等该 Session 的本地认领加载结束，再把请求发往本地监听器                                                                                                                     |
| 已送达的请求在等待认领加载时，认领者停止                | 既不执行也不回复：调用方看到结果未知，接替者让该 Turn 恰好结束一次                                                                                                                       |
| 等待认领的 Turn 被取消                                  | 其 drive 在下一轮结束；下一次 drive 在准入前取消它                                                                                                                                       |
| Runtime 准备卡住且纯 Pull 模式下存在未认领 demand       | 复查 Turn 所有权与活跃 holder；若仍无人认领且到认领截止时间，报 `hosted_harness_capacity_unavailable`；若尚无 demand、已有活跃 holder 或仍在认领窗口内，报 `runtime_preparation_timeout` |

## 15. 受影响的文件

### 控制面

- `server/.../api/ManagedSessionStoreController.java`：在 `/model-config:query` 上改用 `HttpServletResponse.setHeader` 设置 `Cache-Control: no-store`，覆盖 `TenantContextFilter` 的预设值，避免发送重复响应头。
- `server/.../config/HarnessConfiguration.java`：纯 Pull 校验，把模式传给连接器，以及仅在存在 actuator 时注册的 `harnessContract` 健康检查项。
- `server/src/main/resources/application.yml` 和模块根目录的 `configuration-descriptions.json`：`qwen.managed-agent.harness-pull.claim-deadline`。
- `server/pom.xml`：`micrometer-core`，optional。
- `adapters/.../harness/HarnessPoolConnector.java`：模式、来自 poller 和 holder 的合约、gate、生命周期 selection、close 路由、side-query target、client-files 的 selection 与能力判断、`supportsSideQueries`、readiness 检查项，以及 `unclaimedDemandAgeMillis`（P5.6）。
- `contracts/.../harness/HarnessConnector.java` 和 `adapters/.../harness/QwenHostedHarnessConnector.java`：`prepareSideQuery(tenant, session)`，以及 leaf 对 client files 的 Session profile 检查。
- `adapters/.../harness/SdkHarnessBoundary.java`：转发 `supportsSideQueries` 和 `prepareSideQuery`。
- `adapters/.../harness/HarnessRequestChannel.java`：按路径剥离请求体。
- `contracts/.../harness/HolderRequestCredentials.java`：新增的三个字段。
- `contracts/.../security/WriterCredentialPolicy.java`：两个按用途区分的 HMAC。
- `control-plane/.../session/HarnessWorkPoll.java`：投递时恢复新增字段，向 `first-placement/1` poller 提供生命周期候选，跳过的错误码，以及放弃被拒绝的认领（P5.4）。
- `control-plane/.../session/HarnessCoordinator.java`：认领截止时间、在一次 drive 内等待认领（P5.4），以及在准入前 Runtime 准备期间检查未认领 demand（P5.6）。
- `server/.../api/HarnessWorkController.java`：`claims:abandon` 路由（P5.4）。
- `control-plane/.../session/SessionLifecycleCoordinator.java`：只在 close 确有应答时设置标记。
- `control-plane/.../session/ManagedSideQueryService.java`：在执行器任务中、带 Session 准备 target。
- `control-plane/.../session/ClientFilesRelayService.java`：注册 nonce 与派生的注册 token，以及在执行器上派发注册。
- `persistence/.../ManagedSideQueryStore.java`：派生的 claim token。
- `persistence/.../JdbcHarnessPlacementStore.java` 和 `contracts/.../repository/HarnessPlacementStore.java`：生命周期候选与 `claimForLifecycle`，gauge 查询、放弃认领（P5.4），以及 `unclaimedDemandAgeMillis`（P5.6）。
- `persistence/.../JdbcHarnessRequestStore.java`：预留过期或被放弃后拒绝入队（P5.4）。
- `contracts/.../harness/HarnessConnector.java` 和 `SdkHarnessBoundary.java`：`pullOnly()`（work poll 读取它来提供生命周期候选）以及 `unclaimedDemandAgeMillis`（P5.6）。
- `server/.../config/HarnessClaimDemandGauges.java`：gauge binder，由 `HarnessConfiguration` 注册，与 `harnessContract` contributor 放在一起。

### 部署

- `deploy/kubernetes/chart/templates/deployment.yaml` 以及 `deploy/kubernetes/README.md` 及其中文版：去掉成员列表，设置 pull 开关、work URL，并把 `harnessContract` 加入 readiness 分组。该模式不可配置，因此 values 文件无需修改。

### Harness

- `packages/cli/src/serve/hosted-harness-session/session-open.ts`：在 `mcpManagementOnly` 常驻重附着白名单中放行 `hosted-workspace-files/1` 与 `hosted-workspace-files/3`，使拉取认领后（或冷控制面上）的 client-files 注册不会触发 `hosted_tool_profile_conflict`，同时 `/mcp/management` 仍各自校验 shell/MCP profile 白名单（P5.3）。
- `packages/cli/src/serve/hosted-harness-work-poll.ts`：在执行同一 Session 的 channel 请求前等待在途本地认领加载完成，以及上报被自身加载拒绝的认领（P5.4）。

### 测试

- Java、H2 和 MySQL 8.4：`HarnessPoolConnectorTest`、`HarnessWorkPollTest`、`HarnessPlacementStoreTest`、`HarnessPlacementMySqlIT`、`HarnessRequestStoreTest`、`HarnessRequestStoreMySqlIT`、`HarnessCoordinator` 测试、`SessionLifecycleCoordinator` 测试、side-query 和 client-files 测试，以及 `HolderRequestCredentials` 测试。CLI 路由测试也会发送的注册 fixture `clientfiles/dispatch-register.json` 增加 `tokenNonce`。
- Harness：`hosted-harness-work-poll.test.ts` 和 `hosted-harness-session.client-files.test.ts`。
- 真实进程：`HostedPublicWorkspaceIT` 中的纯 Pull 测试环境。
- Chart：`deploy/kubernetes/chart.test.mjs`。

## 16. 验证计划

- **单元测试与 H2。**
  - 只有所有必需设置齐备时才接受纯 Pull 模式；有成员时保持 1 到 256 的规则。
  - 合约通过 SQL（`ma_harness_contract`）在各副本间共享；协商失败、缺少 `event-ingest/1` 或不满足活跃合约的 poller 收不到认领；向前兼容超集立即认领并在租约过期后晋升；存在共享合约前 readiness 为 down。
  - 向前兼容版本持有的 Session 仍可访问，协商挂起的 holder 不会拖延其他 poller 的认领。
  - poller 跳过自己缺少所需 feature 的 Session 或生命周期操作（无论有无 load），并认领下一个候选；链接式 package 准备只交付给已协商具备链接特性的 poller。
  - gate 为新的、已释放的、不可达的或非 pull-held 的 Session 记录 demand，不经过 `placesNew` 或兜底。
  - 认领截止时间在接近截止时以其错误码让等待中的 Turn 失败；排在之前工作后面的 Turn 从其 demand 开始计时；忽略之前失败的 Turn 留下的 demand；非 Turn 调用方继续等待。
  - 生命周期候选与认领；没有活跃 holder 时 close 不联系任何 Harness。
  - 四个字段的凭据剥离与恢复往返一致；派生 token 能通过已存储 key 的校验。
  - 同一 generation 上的两次 client-files 注册得到不同的 token。
  - side-query target 经 channel 路由 submit、status 和 cancel；gauge 的取值。
  - 生产边界报告支持 side query；在已释放 Session 上的注册会等待其认领；没有可达成员时，client-files 能力跟随 Session 的 profile。
  - P5.4：等待认领的 Turn 在一次 drive 内等到认领或截止时间，Turn 状态改变时结束，且只有它这样等待。放弃只匹配那份确切的有效预留，保留 demand 时间戳，让该 epoch 的请求过期，并且在 writer 获取或接替者认领之后不改变任何状态。`JdbcHarnessRequestStore.enqueue` 在预留过期或被放弃后拒绝入队，同时继续放行有效预留和已消费认领。poll 客户端只在加载被 409 `hosted_harness_quiescing` 拒绝时上报，并在执行同一 Session 的 channel 请求前等待在途本地认领加载完成，不阻塞其他 Session。
  - P5.6（`prepareRuntime` 与 `claimDeadline` 屏障矩阵）：（1）尚未记录 demand 且 warm 阻塞时，超时报 `runtime_preparation_timeout`；（2）demand 晚些记录且仍在自身窗口内时，不误报 `hosted_harness_capacity_unavailable`；（3）已有活跃 pull holder（包括 warm 期间新认领）且 warm 阻塞时，超时报 `runtime_preparation_timeout`；（4）未认领 demand 在 warm 阻塞或可重试退避期间到达 `claimDeadline` 时，立即报 `hosted_harness_capacity_unavailable` 且不修改共享 warm future，同时复查时取消或丢失 Turn 所有权仍优先；（5）前一个 Turn 留下的旧 demand 不缩短新 Turn 的等待。`HarnessPlacementStore.unclaimedDemandAgeMillis` 仅在存在未预留、无活跃 holder 的 demand 时返回时长（H2 与 MySQL 8.4），`HarnessPoolConnector` 与 `SdkHarnessBoundary` 仅在纯 Pull 模式下暴露它。
- **MySQL 8.4。**
  - 生命周期认领与生命周期协调器自己的 selection 及另一个 poller 竞争：只有一个 placement epoch 获取 writer。
  - 操作的 claim 过期后认领被拒绝。
  - 先租户后 Session 的加锁顺序下，同一租户并发 Turn 认领不产生死锁。
  - P5.4：放弃与认领者的 writer 获取竞争时没有死锁，并且最终只有一个 writer，位于该认领的 epoch；入队与放弃竞争时，要么在过期前落库并被过期，要么直接以 `harness_placement_released` 拒绝。
- **真实进程。** 两个 Java 实例、两个 Harness 进程、零成员、MySQL 8.4、关闭 RocketMQ，走正常的配置路径。
  - 新 Session 和已持有的 Session：首个 Turn、下一个 Turn、取消、审批和排队消息。Java 到 Harness 的直接 Session 调用为零，Harness 私有事件流为零，公共 SSE 从同一游标续传，每次恰好一个终态事件。
  - 启动后立即读取 Session 选项，并创建带初始模型选择的 Session。
  - 没有 poller：停掉两个 poller；Turn 在接近截止时以 `hosted_harness_capacity_unavailable` 失败，且不留下 demand；重启其中一个；下一个 Turn 的 demand 被认领，该 Turn 完成。
  - 对一个已释放的、绑定 Workspace 的 Session 执行 close、archive 和 delete，包括丢失认领回复和操作 claim 过期的情况。
  - 在已持有和已释放的 Session 上发起 side query，以及在 query 执行期间 holder 释放 Session。
  - 在已持有和已释放的 Session 上做 client-files 注册，并确认存储的请求体中没有 token。
  - 停顿与排空的 holder（P5.0）；P5.4 之后，接替者以一个终态事件完成下一个 Turn，旧 writer 被拒绝。排空组中，没有预留在拒绝之后继续存在。停顿组中，认领之后没有尝试以 `harness_placement_released` 失败，也没有被认领的 Session 在收到 Turn 之前被挂起。
- **滚动升级（#18982）。** 共享 Hosted fork 中的一个用例在 MySQL 8.4 上运行两个 Java 实例和三个 Harness 进程，并逐个替换 Harness 进程。两个版本相差一个 lifecycle profile；`-Dqwen.cli.previous-entry` 可改用更早的构建运行旧进程。主实例先在 SQL 中建立旧合约，副本从 SQL 读取该合约后再接纳首个升级后的 poller。混合窗口之前、之中和之后的首个 Turn 都能完成；旧 holder drain 后，它的 Session 以更高的 epoch 转到升级后的 Harness，旧 writer 被拒绝；两个 Java 实例都不重启。
- **组合门槛（P5.6）。** 在发布候选上运行一次，使用上面的真实进程测试环境，每个用例使用新建的 MySQL 8.4 schema。它和 P3.0、P5.0 一样通过 `-Dqwen.p5.gate=true` 按需运行，因为共享的 Hosted fork 已没有预算容纳它。除 P5.1 到 P5.3 的用例外，它新增：
  - 首次放置的认领回复丢失。下一次 poll 无论到达哪个 Java 实例，都会再次拿到相同的 epoch 和截止时间；认领者只获取一次 writer；两个 Turn 各以一个终态事件结束；公共事件流在另一个实例上从第一个 Turn 的游标续传。
  - create 被扣住，直到认领者的预留过期。另一个 poller 认领下一个 epoch 并完成该 Turn；被扣住的 create 迟到送达后，在获取 writer 时以 `writer_credential_invalid` 被拒绝。
  - 已离开 holder 留下的、过期的干净挂起，且有待处理的唤醒。唤醒恢复经 gate 记录 demand，另一个 poller 以下一个 epoch 认领该 Session，旧 writer 的授权被拒绝。
  - 零成员下的 P5.0 停顿组和排空组。下一个 Turn 必须恰好以一个终态事件完成，旧 writer 的提交必须以 403 被拒绝。
  - holder 在同一 Session 的请求等待其认领加载时停止。该请求既不执行也不回复，调用方看到的是结果未知，该 Turn 在接替者上恰好以一个终态事件结束（§14）。
  - 启动后立即读取 Session 选项并创建带初始模型选择的 Session。在任何 Session 创建之前，两个 Java 实例都已按协商出的 poller 合约回答 `session-options/query`，新建的绑定 Workspace 且指定 `modelId` 的 Session 在所选模型上完成首个 Turn。
  - 对已释放的绑定 Session 执行 close（覆盖丢失生命周期认领回复，以相同 epoch 和截止时间再次提供 placement-only 认领）并随后 archive；以及对已释放的绑定 Session 执行 delete 时操作 claim 过期（旧 claim 以 `workspace_lifecycle_claim_fenced` 被拦截，接替者在续租后的新操作 claim 下以新 epoch 完成 delete，迟到重放的旧生命周期加载被拒绝）。
  - side query 执行期间其 holder 释放 Session（通过空闲挂起）。reconcile status 探测在入队时失败但不中断进行中的 query，holder 仍通过其 claim 写入完成结果且 Session 保持释放状态。
  - 每个用例中，Java 到 Harness 的直接 Session 调用为零，Harness 私有事件流为零。

- **负载门槛。** 在上线拓扑上按 §11 的指标运行，覆盖稳态和突发负载、新的和已持有的 Session、已满和排空中的 Harness、poll 停顿，以及一段没有空槽的时间。报告 p50 和 p95、错误、超时、gauge、MySQL 查询速率和行锁等待，并据此调整认领截止时间和 30 秒预留。
- **回滚演练。** 在存在 pull-held Session 和有效预留时以 `Recreate` 重建部署。每个进行中的 Turn 恰好一个终态事件结束，没有 Session 同时有两个有效 writer。

## 17. 验收标准

- Java 以零 Push 成员启动，并在报告 ready 之前暴露与有 pool 时相同的能力合约。
- 每个新的和已释放的 Session 都会在收到其调用的 Java 实例上记录 demand。
- 没有 poller 认领的 Turn 在截止时间前以 `hosted_harness_capacity_unavailable` 失败；在此之前空出槽位的 poller 会处理它。
- 生命周期操作、side query 和 client-files 注册在零成员下成功；package preparation 返回 `package_preparation_unavailable`。
- 在 poll 停顿和正常排空两种情况下，Pull 接替者都以一个终态事件完成下一个 Turn，旧 writer 被 fence。
- `ma_harness_request` 从不存储 token。
- 在关闭 RocketMQ 的条件下，负载门槛满足约定的上线指标。
- 回滚演练中每个进行中的 Turn 恰好结束一次。
- 配置了静态成员时，行为与 P3 相同。

## 18. 风险与未决问题

1. **截止时间长度。** 120 秒是占位值。太短会让新增容量本可处理的 Turn 失败；太长会对用户掩盖故障。
2. **残留的 demand。** 在截止时间失败的 Turn 会留下 demand，之后的认领会打开一个没有工作的 Session。代价是每个失败的 Turn 一次冷启动，在无 poller 运行中度量。
3. **经负载均衡 poll。** readiness 依赖有 poll 到达该实例。这种拓扑必须把 poll 路由到尚未 ready 的实例，否则合约需要一个共享的来源。
4. **版本混用。** 所有副本现已通过 SQL 共享同一份活跃合约（`ma_harness_contract`，见[共享合约设计](2026-12-03-managed-harness-shared-contract.zh-CN.md)）。向前兼容升级（`C2 ⊇ C1`）无认领中断，并在 60 s 租约过期后集群晋升，同时由 `servesClaim` 在认领前校验各 poller 自身能力；回滚（`C2` -> `C1`）在 `C2` 的 60 s 租约过期前保持 fail-closed。仍须先升级 Java 再升级 Harness 进程：较旧的实例仍会拒绝与其第一个 poller 不同的 poller。
5. **poll 路径中的生命周期锁。** 生命周期认领会加租户级锁。与同一租户的 Workspace 生命周期和工具发布之间的竞争需要度量。
6. **side query 给 holder 带来的开销。** 在已释放的 Session 上发起 side query 会加载它。如果开销过大，后续切片可以改为把 side query 路由给任意 poller。
7. **经 channel 的拒绝。** 排空中的 Harness 拒绝经其 channel 送达的只做放置的 create 或生命周期加载时，仍会占着认领直到过期（§10）。这种拒绝会到达 Java 调用方，后者可以用同样的方式放弃认领。它随 P5.2 和 P5.3 处理。
8. **Package preparation** 在上线时保持不可用。
9. **Runtime skill 读取**需要活跃 holder。
10. **Gauge 暴露。** actuator 的默认暴露不会发布它们。部署必须在不扩大公共访问面的前提下暴露它们。
11. **信任边界。** 与 P3 §15.1 相同：所有 poller 在同一个受信边界内共享一个 token。
12. **与 #18514 计划文字的差异。** issue 中写的是删除兜底分支。本设计在纯 Pull 模式下跳过它，删除留到 P6，使 P1.1 和混合配置在此之前保持已测试的行为。
