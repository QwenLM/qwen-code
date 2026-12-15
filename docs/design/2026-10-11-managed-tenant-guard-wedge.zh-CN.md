# Managed Session 流量的租户守卫耦合加界

[English](2026-10-11-managed-tenant-guard-wedge.md) | [简体中文](2026-10-11-managed-tenant-guard-wedge.zh-CN.md)

- 状态：已实现。D2 按语句限制等待时间。F2 区分普通发布和仍需守卫的入口。无界等待见「后续」。
- 2026-11-03 更新：Turn 提交准入不再获取 placement 守卫；参见
  [Turn 准入设计](2026-11-03-managed-turn-admission-tenant-guard.zh-CN.md)
- 2026-11-03 更新：普通 journal commit 改为在其 Session 行上排队，不再获取
  placement 守卫；参见
  [journal commit 设计](2026-11-03-managed-journal-commit-tenant-guard.zh-CN.md)
- Issue：[#13800](https://github.com/QwenLM/qwen-code/issues/13800)——一个处于
  `recovery_blocked` 的 Session 楔死同 daemon 上其他 Session 的后续轮次。
  本改动并不实现该 issue 的 W1 或 W2，见「范围」。
- 证据：[#13800](https://github.com/QwenLM/qwen-code/issues/13800) 正文记录了跨会话冻结与恢复。[H3 报告](../verification/13532-linux-h3/README.md) 记录了一次前台发布对照阻塞。

## 问题

在 managed-agent 链路（MariaDB → managed-agent-server → hosted-harness
daemon → runtime worker）上，一个被标记为 `recovery_blocked` 的 Session
与无关 Session 的冻结存在相关性：受害 Session 的 journal 停在
`hostedModelAttempt` 之后，模型端点不再收到请求，回合从此不再结束。物理
验收环境中清掉存储行后行为恢复。#13800 只说明了相关性。

### 范围

#13800 的 W1 已落定为另一种机制：Workspace 执行挂载租约，每个
`(tenantId, storageId)` 一行，由停住的被阻塞回合持有。楔死期间
`innodb_trx` 与各锁等待表均为空、broker 线程空闲，排除了租户级行锁
（[issue 评论](https://github.com/QwenLM/qwen-code/issues/13800#issuecomment-6094220681)）。
W2 是 [#13816](https://github.com/QwenLM/qwen-code/pull/13816)。本改动既不
实现 W1，也不满足 W2 的验收。

它修复的是调查中独立证实的另一种耦合（下文的守卫持有变体）：每个 Session
的逐轮 store 流量都在两张租户级守卫行上排队，任一行被长时间持有，就会让
无关 Session 冻结到超出客户端预算。

## 机制

Managed Session store 在**每一个** Session 的热写路径上无条件地取两个
per-tenant InnoDB record lock：

1. `qwen_runtime_placement_guard`（每租户一行），经
   `WorkspaceLifecycleStore.lockPlacement` 与
   `WorkspaceMigrationAdmission.lockTenant` 进入
   `JdbcRuntimeBindingRepository.lockPlacementDomain`。
2. `qwen_tool_publication_tenant`（每租户一行），经
   `ToolPublicationRetentionStore.lockTenant`。

本改动之前 `ManagedSessionStore` 的调用矩阵：

| 操作                 | placement guard                                                               | publication tenant 行                               | per-session 锁（head 行 / drain / session 行） |
| -------------------- | ----------------------------------------------------------------------------- | --------------------------------------------------- | ---------------------------------------------- |
| `acquireWriter`      | 是——`checkLifecycleWriter`，及 `WorkspaceMigrationAdmission.sessionAdmission` | 是——`checkLifecycleWriter` 及一次显式调用           | 是                                             |
| `renewWriter`        | 是——`checkLifecycleWriter`                                                    | 是——`checkLifecycleWriter` + `requireHeadForUpdate` | 是                                             |
| `sealWriter`         | 是——`checkLifecycleWriter`                                                    | 是                                                  | 是                                             |
| `commit`             | 是——`checkLifecycleWriter`                                                    | 是                                                  | 是                                             |
| `blockRecovery`      | 否                                                                            | 是——`requireHeadForUpdate`                          | 是                                             |
| `authorizeOrdinary`  | 是——显式                                                                      | 是——显式                                            | 是（drain + head）                             |
| `authorizeLifecycle` | 是                                                                            | 是                                                  | 是（claim + session + head）                   |

对 `authority == null`（普通、非生命周期流量）`checkLifecycleWriter`
取两把锁，并执行一次 v2 探测（`ma_operation` 按 `operation_id` join
drain 行，种类 `CLOSE`/`ARCHIVE`/`DELETE`，
`lifecycle_protocol_version = 2`）；存在 v2 claim 时抛
`workspace_lifecycle_claim_fenced`。D1 迁移了这道栅栏，而不是删掉它。任何
事务把其中一行持有得比 harness 客户端 30 秒请求超时更久，其后到达的同租户
其他 Session 的下一次 store 调用都会被冻结，因为：

- InnoDB 锁等待（默认 50 秒）大于客户端超时（30 秒）；
- 每次超时调用会被重试，重试到达时服务端语句可能仍在排队，客户端等待
  与服务端等待叠加；
- 失败的 `acquireWriter` 可能留下已插入但未被接管的头行，同会话 ID 的
  后续创建在死写者租约到期前一律收到 `409
managed_session_writer_conflict`。

### 复现（守卫持有证据）

当前持锁见证见 `ManagedSessionGuardConvoyIT`。以下历史实验使用本地 MariaDB 10.11、managed-agent-server、打包的 hosted harness 和假模型端点。

- **守卫持有变体（阳性）。** 外部事务持两行（`UPDATE ... WHERE
tenant_id = ?`）。结果：
  - 无关会话 ID 的创建卡在 `POST /writers:acquire`；daemon 报
    `Managed Session Store POST /writers:acquire failed ... aborted due
to timeout`（30002 ms），路由返回 503 `managed_session_open_failed`；
    `sys.innodb_lock_waits` 显示 29 个 waiter；后续创建在半插入头行上
    返回 409 `managed_session_writer_conflict`。
  - 预建受害 Session 的 `POST /session/:id/prompt` 卡住 30009 ms 并返回
    503 `hosted_execution_authorization_unavailable`；该回合模型端点
    零请求；释放守卫后正常完成。
- **裸 `recovery_blocked` 标记（阴性）。** 仅把
  `qwen_managed_session_journal_head.recovery_status` 设为
  `'BLOCKED_RESOURCE'` 不会楔死全新会话的回合（验收 pin 提交与调查
  head 两臂均验证）。
- **物化器 gap 毒害（单因子阴性）。** 在被卡会话事件流里人工注入序列
  gap 会触发 10 Hz `Message projection event sequence has a gap` 绊线
  （确证存在，`ManagedAgentStore.materializeNextBatch`），但本机受害
  回合正常完成。它是 2026-10-02 审计在册的真实放大器（§B1/B2），但不
  是此处的单独楔死机制。

守卫持有变体并不能解释物理 rig 上的楔死（见「范围」）。已被证明的缺陷是
耦合本身：**在本改动覆盖的车道上，租户级锁绝不能给它不属于的会话的逐轮
store 流量设卡。** 上表描述存储操作，F2 说明发布路径，回合准入设计说明提交路径。G2 区分存储响应与调用方结果。

## 守卫存在的理由（以及为什么不能一删了之）

两张守卫行实现的是跨域栅栏，整体删除会破坏真实契约：

- `WorkspaceMigrationAdmission.lockTenant`（placement guard）——「栅栏
  安装与准入共享此锁，先于任何 Session 锁」：storage-migration 栅栏
  （`qwen_runtime_storage_fence`）必须排除新的 Session writer。准入时点
  的 TOCTOU 窗口使该锁对 W1c 离线 workspace 迁移是负载语义。
- `WorkspaceLifecycleStore.lockPlacement` + claim 检查（placement
  guard）——L3 生命周期协议（close/delete）认领操作并串行化生命周期
  结算与普通写者。
- `ToolPublicationRetentionStore.lockTenant`（publication tenant 行）—
  工具输出 publication 域的 CAS 根（publish / receipts / 会话自有退休
  / 保留扫掠）。publication 路径按设计保留 per-tenant 串行化。

所以缺陷不在栅栏而在其**放置与窗口**：

1. 每个热路径操作（renew、普通 commit、seal、blockRecovery、普通授权）
   即使既不是准入、也不产生生命周期或 publication 效果，也照样取两把
   守卫。
2. 两侧持有窗口都无上界：获取侧不带语句超时（热路径实际
   `setQueryTimeout(0)`）；已知胖持有者（生命周期恢复事务、
   `requireIdleJournal` 的整 journal `FOR UPDATE` 扫描加 Java 侧 JSON
   解析）跨 O(journal)/O(records) 工作持锁。
3. 失败不对称（客户端 30 秒 < InnoDB 锁等待 50 秒）把瞬时争用放大成客
   户端可见的冻结。

## 目标

- G1：普通流量不再在它不需要的租户级守卫行后排队：另一事务持有租户守卫
  行时，会话的续租、普通准入与恢复状态都能完成。不含清理记录的普通 journal 提交（F4）与回合提交也不再取 placement（见上文十一月更新）。writer 获取仍按 D2 对准入加锁。
- G2：覆盖范围内的守卫语句超时时，存储层返回 `tenant_guard_contended`。适配器保留该 503 时，客户端在共享请求预算内重试，并在最终错误上保留名称（D2）。持续争用可能耗尽整个预算。此时能落地的回合报告通用 `error`，因为 harness 把该拒绝排除在 `managed_session_store_unavailable` 之外（验收标准 3）。
- G3：`requireIdleJournal` 的 journal 扫描先以无锁方式运行，只有扫到已锁
  head 的 revision 时才被采信，否则改以加锁读重扫（D3）。生命周期恢复/校
  验事务在本改动中保留无界获取，也仍在租户行下做 journal 侧工作；给它们加
  界列为后续。
- G4：一条见证集成测试钉住该几何：耦合恢复时红、改动后绿。

## 非目标

- 钉出物理 rig 在 2026-10-09 那次的确切持有者（证据未留存；本修复消除
  的是楔死类而不是历史个案）。
- 改动生命周期 claim 协议语义、publication 域串行化、migration fence
  排除结果。
- 启用 `monitor_run` 或 `child_run` 的 `shell` kind，以及停在
  `dispatch_started` 的 `child_run` 记录（按 issue 口径另案）。
- 物化器 gap 绊线熔断与其它审计 §B 卫生项（另案跟踪，列为后续）。
- 续期调度器饥荒候选（复现假设 H2）——未决；本设计不针对它改动。

## 设计

### D1. 非准入热路径不再取租户守卫

在 `ManagedSessionStore`：

1. `checkLifecycleWriter` 仅当 `authority != null`（生命周期签发 writer）
   才取 placement guard 与 publication tenant 行。普通
   （`authority == null`）`commit`、`sealWriter`、`renewWriter` 与
   `acquireWriter` 不再经它取两道守卫。per-session 栅栏保留：Session 根行
   与 head 行的 `FOR UPDATE` 串行化单会话写者；drain 行栅栏
   （`requireOrdinaryAdmission`、`lifecycleFenced`）维持
   ordinary-vs-lifecycle 隔离。v2 claim 栅栏从 `checkLifecycleWriter` 迁到
   `requireNoLifecycleClaim`：`requireOrdinaryAdmission` 调用它，renew、
   seal、commit（首次尝试与重复提交的重放分支）以及工具结果发布在取得自身
   守卫或 head 锁之后调用它。
2. `authorizeOrdinary` 去掉其显式两道守卫；准入仍由
   `requireOrdinaryAdmission`（drain 行）+ head 行治理。
3. `findHeadForUpdate`/`requireHeadForUpdate` 不再经 `lockSessionHead`
   （它拖着 `lockTenant`），直接锁 head 行，并保留 `requireLive`。
   `lockSessionHead`/`lockTenant` 用于仍需守卫的 retention 操作。普通发布见 F2。
4. `blockRecovery` 形状不变，只失去继承来的 tenant 行。

准入路径保留项：`authorizeLifecycle`（claim 协议）、`acquireWriter` 的
migration 准入（`WorkspaceMigrationAdmission.requireSessionOpen`；本改动
删掉了它自身的 `lockTenant`，placement 守卫改由调用方显式、有界地获取）
**及其 publication tenant CAS 行**
——Session 还没有 head 行时，该行是同 Session delete/retire 在飞期间的
唯一排序点（`writerAcquisitionAndRetirementSerializeEvenWithoutAnExistingHead`
钉住的契约），所以 `acquireWriter` 保留两者并按 D2 加界。发布写入路径的后续变化见 F2。

### D2. 对覆盖路径上的每条守卫语句加界

合法设防的准入路径（`acquireWriter` 的 migration 准入、
`authorizeLifecycle`、经 `checkLifecycleWriter` 带 authority 的生命周期
签发 commit/seal）以短语句超时获取守卫——使用既有的
`JdbcRuntimeBindingRepository.lockPlacementDomain(connection, tenant,
timeoutSeconds)` 重载，并为 `ToolPublicationRetentionStore.lockTenant`
实现等价的有界变体：

- 热路径守卫获取预算：每条语句 **5 秒**。
- 先等 placement 再等 publication CAS 时，两条语句合计可能接近 10 秒（`JournalWriterLifecycle`）。存储层把超时映射为 `tenant_guard_contended`。只有保留该具名 503 的适配器才能触发以下重试。
- 在 `packages/core/src/managed-runtime/http-managed-session-store.ts` 中，共享争用预算（默认请求超时 30 秒）剩余超过 250 毫秒时，客户端等待 250 毫秒再试。`guardRetries` 与普通瞬时故障的三次尝试分开计数。持续争用可能耗尽整个预算。
- 覆盖车道包括 CSI 钉住 Session 的续接检查——在 renew、commit 与恢复状态
  上，它的 placement 与 publication 获取就是首个租户级等待。

### D3. 已知无界持有者的重构

- `requireIdleJournal`（`WorkspaceLifecycleStore`）：journal 扫描先不带
  `FOR UPDATE` 运行。已有的 head 行 `FOR UPDATE` 先取——每个写者都只在
  它之后追加 revision——所以扫描过程中不会有 revision 提交，head 行仍是
  idle 检查的唯一序列化点。但无锁扫描是快照读，而外层生命周期事务可能在
  head 锁授予之前就用普通读（`beginWorkspaceLifecycle` 的重放与未结操作
  读取）钉住了 REPEATABLE READ 快照，这个窗口内提交的 revision 对扫描不可
  见。因此只有当扫描到的最大 revision 达到已锁 head 的 `journal_revision`
  时才采信它；否则改以加锁读重扫——加锁读读取当前已提交的 journal——并据
  此给出结论（`turn_active` 或放行）。加锁重扫后仍落后于自身 head 的
  journal 以 `workspace_lifecycle_journal_unverified` 失败闭。本改动的第一
  版在快照过期时一律拒绝，会让最后一个回合刚提交、实际空闲的 Session 得到
  409（已在 2026-10-16 的评审轮修正）。
- 生命周期恢复事务（`recoverEffects`/`saveEffects`）本次不动；D1 之后
  同租户普通流量已不再在这些守卫后面排队，其窗口压界列为后续。

### D4. Harness 侧契约（TypeScript）

当一回合内 store 重试被 transport/5xx 失败耗尽时，回合必须以具名原因
结束而不是 journal 冻结：

- `packages/cli/src/serve/hosted-harness-session.ts`：在 prompt 路由的
  落定路径里，store 不可用类失败以 `turn_result` `state: 'error'` 落定，
  `stopReason: 'managed_session_store_unavailable'`（SSE/stderr 文案同
  码）。若 `turn_result` 自身也无法提交（写路径已闭锁），daemon 在内存
  保留该具名失败并经由 `/session/:id/status` 反映
  （`recoveryBlocked` 保持 per-session；既有行为是置
  `session.blocked`）——具名原因在 block 存续期经同一 JSON 载荷的
  `recoveryReason` 字段返回。
- 请求超时不变。D2 在同一截止时间内为具名争用增加独立重试。

### D5. 见证集成测试

在 `managed-agent-server` 新增集成测试 `ManagedSessionGuardConvoyIT`（沿用
既有 `*MySqlIT` 夹具族）。它需要 `jdbc:mysql:` URL，可在 MySQL 8.4 或
MariaDB 10.11 上运行。它不是 PR 门禁：#14205 起 Java 数据库车道只按每日
计划与手动触发运行，因此其变异保证需要人工执行。

1. 同租户建两个会话，一个标成 `recovery_blocked`（头行 UPDATE，对齐复
   现夹具手法）。
2. 另开一个外部 JDBC 事务持两行（`UPDATE ... WHERE tenant_id = ?`）。
3. **见证断言**：持锁期间，另一会话的 `acquireWriter`（migration 准入
   情形）在一个守卫预算内以具名错误失败（断言上限固定为 15 秒，把预算调
   到超过它时见证会变红）；`renewWriter`、
   `authorizeOrdinary`、`blockRecovery` 与普通 journal 提交在两个守卫均被持有时仍能完成（F4）。被卡行的 `recovery_status` 不变。
4. 释放持有；先前具名失败的操作重试成功。
5. 变异反证：恢复 `checkLifecycleWriter` 的无条件获取后 D1 情形重新被
   拖死（测试夹具由此硬编码预期调用矩阵）。

`requireIdleJournal` 的见证：
`WorkspaceLifecycleMySqlIT#idleJournalCheckReadsARevisionItsSnapshotCannotSee`
钉住 REPEATABLE READ 快照，从另一连接提交一个让回合保持未决的 revision，
然后分别直接调用 idle 检查与经 `beginWorkspaceLifecycle` 调用，断言
`turn_active`；`#idleJournalCheckFailsClosedOnAJournalShortOfItsHead` 对落后
于 head 的 journal 断言 `workspace_lifecycle_journal_unverified`。「外部持守
卫时 idle 检查仍可完成」没有见证。

## 风险与缓解

- **R1——migration 准入回归（D1 不动它，D2 给它加界）。**
  `acquireWriter` 为 `requireSessionOpen` 保留 placement guard，现在在它
  之前显式、有界地获取；5 秒预算
  只会把曾经的冻结竞态变成具名 503。迁移 IT 必须全绿
  （`WorkspaceLifecycleMySqlIT` 族）。
- **R2——生命周期协议栅栏。** 生命周期签发写者保留全套锁与 claim 检查；
  `authorizeLifecycle` 语义不变。既有生命周期套件加见证的生命周期臂覆
  盖。
- **R3——发布顺序。** 普通原生绑定下，即使两个守卫都被持有，`ToolPublicationAdmissionStore.commitReceipt` 仍推进历史版本。见 `ManagedSessionGuardConvoyIT#heldTenantGuardsBoundPublicationLaneEntries` 和 F2。
- **R4——`requireIdleJournal` 无锁读会看到过期的未决集合。** 以扫描到的最
  大 revision 与已锁 head 的 revision 对比来缓解：扫描落后则改以加锁读重
  扫，只有重扫后仍落后于 head 的 journal 才失败闭（blocked，不放行）。
- **R5——MySQL/MariaDB 方言。** 有界获取走 Connector/J 语句超时，不用
  `NOWAIT`/厂商子句；已在 MariaDB 10.11.18（计划内 CI 车道的镜像）与
  MySQL 8.4.7 上实测。
- **R6——持续争用。** 短暂持锁可能在重试期间解除。持续持锁可能耗尽仍需守卫的路径的共享预算（G2）。

## 验证计划

1. `managed-agent-server` 与 `runtime-broker` 的单元/集成套件（Maven、
   JDK 21）：生命周期、publication、迁移、凭据、store binding 套件必须
   全绿（两模块 `mvn verify`）。
2. 新见证 `ManagedSessionGuardConvoyIT` 在 `mysql-integration` profile 下运行。
   PR 不再运行它（#14205 把 Java 数据库车道改为每日计划与手动触发），合入
   证据须是一次手动触发的 `sdk-java.yml` 运行，或附上的
   `mvn -Pmysql-integration -Dit.test=ManagedSessionGuardConvoyIT` 记录。
3. TypeScript：`packages/core` 的 HTTP 会话存储既有测试、`packages/cli`
   hosted-harness 套件；为具名落定路径新增单测。
4. 运行 `ManagedSessionGuardConvoyIT` 验证 F2 持锁场景，运行 `http-managed-session-store.test.ts` 的争用用例验证重试时间。按验收标准 3 核对 `packages/cli/src/serve/hosted-harness-session/` 中的 daemon 映射。
5. #13532 的物理 rig 复验仍是独立后续，属于 #13800 的 W2（#13816），
   不属于本改动。

## 验收标准

1. `ManagedSessionGuardConvoyIT` 在手动触发或本地的 `mysql-integration`
   运行中绿；回退 D1 调用点后转红（开发期变异验证）。
2. managed-agent 全部既有 Java 套件绿（生命周期/publication/迁移各
   条车道语义无漂移）。
3. 持续争用耗尽重试后，打开失败返回 503 `managed_session_open_failed`（`session-open.ts`）。能落地的回合报告通用 `error`。`session-http.ts` 中的 `namedStoreFailure` 排除了守卫争用，守卫名称仅供诊断（G2）。
4. `recovery_blocked` 标记的表述仍准确：被卡会话继续准确报告自身阻
   塞状态（见证步骤 3 的断言）。

## 评审修正（R1，2026-10-12）

首轮评审证明解耦本身引入了三处缺陷；三处均在本改动内修复并以见证钉
住。

### F1. 重放快照只允许在取得 head 锁之后钉住

从 `findHeadForUpdate` 移除 per-Session 的 `lockSession` 后，`requireLive`
这条普通读成了事务首个一致性读。REPEATABLE READ 下它在 head 行锁等待
之前钉快照：被该锁放行的重复提交在 `findTransactionByCommand` 里仍读旧
快照，看不到赢家已提交的事务，落入 `validateHead`，把幂等重试变成
`managed_session_head_conflict` 409。`findHeadForUpdate` 现在先执行 head 行
`SELECT ... FOR UPDATE`，依赖快照的读取均在持锁之后。见证：
`ManagedSessionGuardConvoyIT#duplicateCommitReplaysOnceTheWinnerReleasesItsGuards`。

### F2. 有界必须落在各车道首次获取处，而不是下游

#14542 为 producer 和 dispatch 的 placement 等待加界。后续的[发布守卫](2026-11-04-managed-publication-tenant-guards.zh-CN.md)和 [placement](2026-11-04-managed-publication-placement.zh-CN.md) 改动让普通原生 Workspace 共享绑定和当前 Session 隔离绑定跳过两个租户守卫。`ManagedSessionGuardConvoyIT#heldTenantGuardsBoundPublicationLaneEntries` 在两个守卫都被持有时验证预留、派发、完成、准入和回执。

符合条件时，`ToolPublicationPlacement.lockEntry` 获取 Session root。需要 placement 时先按 D2 的语句超时获取 placement。该上界不覆盖整个请求。

取得 tenant 行后，`lockSessionHead` 也为 root UPSERT、root 加锁读取与 head
加锁读取设置每条语句五秒的上界，并共享 `tenant_guard_contended` 映射，
包括锁等待超时 1205，避免因一个 Session 的 writer 占住 publication 守卫，
一直等到数据库默认锁等待超时。既有更短的语句或事务超时继续生效；普通
root-only writer 路径保留原等待设置与死锁映射。见证
`ManagedSessionGuardConvoyIT#heldSessionRowsBoundRetentionReads` 检查 root 与
head 被持有时的有界拒绝，以及释放后的成功读取，覆盖 #14393 A.2。

#14563 为所报告的回收和生命周期入口首次获取 publication CAS 加界。`ManagedSessionGuardConvoyIT#heldPublicationGuardBoundsLifecycleCompletion` 验证具名失败、回滚和释放后重试成功。它只持有 publication 守卫。更早的 placement 等待见「后续」。

### F3. writer 获取保持 placement 先于 drain 栅栏

普通分支的 `checkLifecycleWriter` 早退后，`acquireWriter` 先读
`requireOrdinaryAdmission`、再取 placement guard。drain 行不存在时，
`SELECT ... FOR UPDATE` 在 REPEATABLE READ 下持有 next-key/gap 锁；生命周期
侧恒以 placement 在先、再插入 drain 行，因此 writer 持 gap 锁等待
placement 成环，InnoDB 以击毙 writer 化解（经有界路径浮出水面的是 1213 而
非正确的 409）。`acquireWriter` 现在先取有界的 placement guard，再读 drain
栅栏。见证：
`ManagedSessionGuardConvoyIT#writerAcquisitionOrdersPlacementBeforeTheDrainFence`。

## 评审修正（R2，2026-10-12）

R1 推送后两条 Java/MySQL CI 车道转红；在 R1 前基线（`134ff291da`）上的
SHA 级复现给出完全相同的签名，三处失败均可归因于 D1 自身而非 R1 改
动。两处机理在本改动内修复并以见证钉住。

### F4. 普通 journal 提交现按 Session 串行化

R2 恢复了有界 placement，避免 DELETE 准入绕过仍在等待的提交。十一月的 journal 改动把排序点移到了 Session root。在 `JournalCommit.doCommit` 中，携带清理记录的普通提交仍需有界 placement，生命周期授权仍需两个守卫。`ManagedSessionGuardConvoyIT#heldTenantGuardsDoNotWedgeUnrelatedSessions` 要求不含清理记录的普通提交在持锁期间仍能完成。

### F5. `acquireWriter` 的首个一致性读在 CAS 等待之后钉住

R1 的顺序把 `WorkspaceMigrationAdmission.requireSessionOpen`——一条普
通 SELECT、本事务的首个一致性读——排在 CAS 获取之前，REPEATABLE
READ 的快照由此在 `qwen_tool_publication_tenant` 等待之前钉住；在该等
待之下提交的退休对随后的 `requireLive` 不可见。retention harness 抛出
的是 `managed_session_not_writable` 而非 `tool_output_session_retired`
（`WorkspaceSessionRetentionMySqlIT#retirementSerializesQueuedWriterAndProjectionCompletion`），
O4 门控的迟到 writer 在应被拒绝处径直获得授权
（`O4MySqlGate#writerReallyWaitsOnRetirementTransactionAndThenIsRejected`）。
`acquireWriter` 现在依次执行有界 placement 获取、有界 CAS 获取，然后
才是它的一致性读，快照在等待之后钉住，可见赢家的提交。要守住的不变量
是：本车道上的每一条普通读都在这些等待之后。目前第一条是 CSI 运行时标记
探测（在根行锁之后，对 `ma_runtime_slot` 与 `ma_runtime_binding` 的两条普通
`SELECT`），其后是 `requireSessionOpen`。把任一条移到等待之前都会让缺陷
复现。

## Schema 整合（#14069，2026-10-14）

32 表 baseline（#14069）在本改动评审期间合入。上文各节保留整合前的表名。
合并后的 baseline 上：

- `qwen_runtime_placement_guard` 与 `qwen_tool_publication_tenant` 成为
  `ma_tenant_guard` 的 `runtime_placement` 与 `output_publication` 两个
  domain，仍是每租户每 domain 一行。D2 的有界获取对两个 domain 原样适用。
- journal head 与 Harness drain 行合并为每 Session 一行 `ma_session_head`，
  drain 准入读取与 head 锁落在同一行上。
- baseline 在租户守卫与 head 之间加入了每 Session 一行的 `ma_session` 根行
  （`lockSessionHead`），记录提交在 head 之后还会再锁该根行
  （`isBeingDeleted`）。普通写路径保留根行：`findHeadForUpdate` 先锁根行
  再锁 head，只去掉租户级行。`authorizeOrdinary` 在读 drain 之前先锁根行，
  `ensureSessionRoot` 在 `INSERT IGNORE` 之前先以排他锁取根行。因此所有
  不持租户守卫的写路径都是先根行后 head，也不会有共享锁排在别的写者的
  排他请求之后再升级。
- baseline 给记录提交、工具结果发布与 publication writer 加了
  `requirePhysicalSessionOpen`（placement 加物理存储准入），其中的
  placement 获取同样走有界包装。
- baseline 的心跳锁（`requireHeartbeatHead`）依赖 `checkLifecycleWriter`
  过去持有的租户守卫。现在它先锁 head 再做 `requireLive`，与
  `findHeadForUpdate` 顺序一致。
- `commit()` 保留 baseline 的顺序：重放查找在 head 锁之前。重复提交仍能
  重放，因为两次提交都先取有界的 placement 守卫，落后者的第一次一致性读
  发生在胜者提交之后。
- `requireNoLifecycleClaim` 按 Session scope key 与生命周期种类（`CLOSE`、
  `ARCHIVE`、`DELETE`）读 `ma_operation`。与 PR 之前的探测不同，它不 join
  drain 行：只要存在 v2 生命周期操作就拦截，包括 drain 行尚未写入该操作 id
  的窗口。没有任何代码路径会清除 drain 行上的操作或把其 phase 重新打开，
  因此两个谓词结论不同时 drain 守卫本来就会拒绝该写入，差别只在错误码。
- 在工具结果通道上，claim 检查对生命周期调用方同样生效。这保持了 baseline
  的行为：它在调用方自身检查之后再调用一次
  `checkLifecycleWriter(…, null)`，对所有调用方拦截 v2 Session。

## 评审修正（2026-10-15）

对 `f668634b96` 的评审找出了仍然无界等待或跳过栅栏的车道：

- CSI 钉住 Session 的续接检查以 10 秒超时取 placement、以无超时取
  publication 行，且不在具名映射之内，因此 publication 行被持有时，renew、
  commit 与恢复状态会冻结满 50 秒锁等待。两者现在都走有界封装。见证：
  `ManagedAgentCsiMutationMySqlIT#pinnedSessionBoundsItsTenantGuards`。
- 回合提交准入（`insertTurnCommand`）最初无超时地获取 placement 行。十月的修复为等待加界，十一月的改动移除了这次等待。
  `heldTenantGuardsDoNotWedgeUnrelatedSessions` 现在验证两个守卫均被持有时回合仍能提交成功。
- 对 v2 已认领 Session 的普通重复 `commit()` 会被重放，因为迁移后的 claim
  栅栏只在重放分支之后运行。重放分支现在也运行它。见证：
  `WorkspaceProfileLifecycleTest#duplicateOrdinaryCommitIsFencedByAVersionTwoClaim`。
- CSI 运行时标记探测的两条普通读现在带守卫类的 10 秒语句超时，因为普通读
  仍会等元数据锁。

## 评审修正（2026-10-16）

对 `e1ba36ad4b` 的评审发现：

- **有界获取点上的死锁可能逃出具名映射。** 有界封装原先只捕获
  `CannotAcquireLockException` 与 `QueryTimeoutException`。经本栈默认的翻
  译器，MySQL/MariaDB 的 1213（SQLState 40001）以
  `CannotAcquireLockException` 到达（下方见证在 MariaDB 10.11.18 上实测），
  因此已被具名；而按错误码翻译的翻译器把它报为兄弟类
  `DeadlockLoserDataAccessException`，原先不会被具名。封装现在捕获整个
  `PessimisticLockingFailureException` 族。见证：
  `ManagedSessionGuardMappingTest`。
- **CSI 钉住环的另一个牺牲者未具名。** 钉住 Session 的续接先取根行再取租
  户守卫（D1 让普通 Session 不碰守卫，所以它无法先取守卫），而该 Session
  上的其他车道——包括 retention 读与各 collector——先取守卫再取根行。
  InnoDB 可能回滚任一方。续接一侧的等待原本就已具名；现在守卫之后的根行等
  待（`lockSessionRoot`、遗留的 `isPrivate` 探测）遇到 1213 也具名为
  `tenant_guard_contended`，按厂商错误码识别，因此两种翻译器的形态都能匹
  配。曾尝试改为让 retention 一侧根行优先，但被否决：publication、生命周期
  授权与 writer 获取在每个 Session 上都先取租户 CAS 行再取根行，这样会在普
  通 Session 上也形成环。见证：
  `ToolPublicationLockOrderMySqlIT#pinnedSessionDeadlockNamesTheRetentionVictim`
  与 `#ordinaryPublicationBesideARetentionOwnerDoesNotDeadlock`。各 collector
  的候选查询已排除钉住 Session，因此实际上这个环的 retention 一侧是请求路
  径上的 retention 读。
- **`requireIdleJournal` 会拒绝合法准入**：外层事务的快照早于 head 锁时
  （见上文 D3，已修正）。
- **客户端争用预算。** 守卫重试在 commit 的共享争用截止时间内运行，但一次
  调用的首个尝试保有自己的请求预算，因此在停顿或较早的争用拒绝之后赢得的
  重启不会一发出就已过期。争用拒绝之后的截止 abort 保留守卫自己的名字，并
  报告共享预算已耗尽，从而停止外层重启；publication commit 车道与事务车道
  走同一个重试引擎。

## 后续（不在本次改动）

- 生命周期恢复事务的守卫窗口压界（`recoverEffects`/`saveEffects`/
  `verifyCompletion` 的快照复核化）。
- `WorkspaceMigrationStore.lockAuthority` 与 `JdbcWorkspaceLifecycleStore.lock` 获取 placement 和 publication 时仍没有语句上界。
- 检查 `AgentSessionAdmissions`、`ChildSessionAdmissions` 与 `AgentLifecycleOperations` 中创建 Session、子会话准入与生命周期变更时无界的双参数 `WorkspaceMigrationAdmission.lockTenant` 调用。
- `AgentLifecycleOperations.completeOperation` 仍在有界 publication 获取之前调用双参数 `JdbcWorkspaceLifecycleStore.lockPlacement`。生命周期完成时可能在 placement 上等到 `innodb_lock_wait_timeout`。
- `AgentLifecycleOperations` 的生命周期准入仍调用双参数 `ToolPublicationRetentionStore.lockTenant`。这些等待与普通发布分开评估。
- 物化器 gap 绊线熔断（审计 §B2；毒化的 consumer progress 标死而不是
  10 Hz 永久异常）。
- 续期调度器隔离基线（复现假设 H2）——当前未决；rig 证据若指向它再
  议。
- 停在 `dispatch_started` 的 `child_run` 记录（按 #13800 自身范围口径
  另案）。

## 未决问题

- 是否应额外为 store 连接池整池下调 `innodb_lock_wait_timeout`（不在
  本次范围；D2 的逐语句预算已达成有界形态，无需全局旋钮）。
