# Managed Harness Boot 租约

[English](2026-12-13-managed-harness-boot-lease.md) | [简体中文](2026-12-13-managed-harness-boot-lease.zh-CN.md)

状态：提案，2026-12-13，尚未实现。现状描述基于 `main` 的 `c25990053e` 核对。本文是 #20215 中写租约续期一项。它修订 [pull-released Sessions](2026-11-27-managed-harness-pull-released-sessions.zh-CN.md) 的存活规则，[journal 租约恢复](2026-10-18-managed-journal-lease-recovery.zh-CN.md) 的 journal fencing 保持不变。

## 1. 问题与现状

### 实测开销

2026-12-13，常驻 Turn probe 在 `main@72db76c0f1`（#20206 和 #20223 之后）上测量了一个空闲窗口（#20215，评论 7666017613）。环境为 1 个 Java 副本、1 个 Harness、MySQL 8.4，分别有 10 个和 30 个常驻 Session，没有 Turn：

| 来源           | 每个常驻 Session | 每个 Java 副本固定 |
| -------------- | ---------------: | -----------------: |
| 写租约续期     |  0.42 次 JDBC/秒 |               约 1 |
| 后台扫描任务   |                0 |                 46 |
| work poll tick |                0 |                 34 |
| work poll      |                0 |                1.5 |

写租约续期是唯一随常驻 Session 数增长的空闲开销。每个 Session 每 20 秒续期一次，每次 9.0 次 JDBC 调用。按比例推算到 2,000 个常驻 Session，约为每秒 100 次续期；按实测的每 Session 开销，约为每秒 820 次 JDBC 调用，与是否有 Turn 无关。这个推算值属于估算。

### 为什么续期这么频繁

- **租约时长。** Hosted Store 客户端申请 60 秒的写租约（`DEFAULT_LEASE_DURATION_MS`），契约允许 1–300 秒。打开 Session 时把同一个值作为 activation 租约。
- **频率。** writer 每半个租约（30 秒）续期一次。activation 每三分之一个租约（20 秒）续期一次，而且 activation 续期会在同一个事务里顺带延长写租约。所以每个 Session 每 20 秒续期一次。
- **一次续期做什么。** `JournalWriterLifecycle.renewWriter` 校验 writer 凭证、锁住已注册的根行、读取 placement 和 head、检查生命周期 claim、读取 activation 记录，然后更新 head 和 activation 行。#20072 合并了两次 head 写入，也评估过批量续期；批量方案被否决，因为一个覆盖多个 Session 的事务会占着它们的锁，阻塞 Turn 提交。

### 短租约换来了什么

租约短，是因为它是判断持有者已经消失的唯一信号：

- Java 在写租约有效期内把 pull 持有者算作存活（`JdbcHarnessPlacementStore` 中的 `LIVE`）。除非持有者已释放该 Session，否则只有在写租约已过期、且 activation 已过期或已被 release 或 revoke 时，继任者的 claim 才会被准入（`findClaimCandidates`、`reserveClaim`）。
- 恢复和生命周期代码读同样的列。分布在约 15 个持久化类中的约 25 处代码，会把 `writer_lease_until` 与数据库时钟比较（直接在 SQL 里，或读出后再比较）；另有 7 个类读取 activation 的到期时间：唤醒恢复、Workspace 生命周期与迁移、退役、工具发布、Runtime staging、transport consumer 和 Turn 执行。
- work poll 连续失败 45 秒的 Harness 会停止续期它持有的 Session 的 writer（`hosted-harness-work-poll.ts` 中的 `STALL_MS`），于是这些租约最多再过一个租约时长就会过期，之后其他 Harness 可以 claim 这些 Session。

租约并不保护 journal 写入。过期 writer 的提交会被 writer generation 和 head revision 拒绝；在故障期间租约过期的 writer 会重新获取租约，并结算它未决的追加（[journal 租约恢复](2026-10-18-managed-journal-lease-recovery.zh-CN.md)）。租约时间决定继任者何时可以接管，以及 Java 是否把持有者视为存活。过期也是持久的：租约过期的 writer 必须先重新获取租约才能再次提交，而这次获取会被期间发生的一切所 fence。

### activation 租约是 journal 的一部分

activation 的到期时间记录在 journal 里。安装记录带有 `expiresAt`。续期会抬高 `ma_session_journal_tx.activation_lease_until`，并把它复制到 `ma_session_head.activation_expires_at`。`JournalStoreRows.activationLeaseRow` 把低于记录值的已存到期时间、或与该行不一致的 head 视为 journal 损坏。因此 activation 租约只能增长，事后不能缩短。

## 2. 目标与范围

### 目标

- 不改契约的前提下，把每个常驻 Session 的空闲写租约续期减少至少 5 倍；第二阶段减少约 30 倍。
- Harness 崩溃后的接管保持今天的上限：持有者最后一次存活迹象之后约 60 秒。
- 任何读方都不能把存活的 writer 当作已死，包括这次改动漏改的读方。
- 过期保持持久：存活判定已过期的 writer 要先重新获取租约才能再次提交，与今天一样。
- journal 记录格式、activation 不变量和 journal fencing 保持不变。

### 非目标

- 跨 Session 的批量续期（已在 #20072 否决）。
- pull 模式 Hosted Harness 进程以外的 writer：CLI 和 daemon 的 writer，以及没有协商该特性的 Harness，保持今天的租约。
- 每 Turn 的语句、work poll tick 和后台扫描任务，由 #20215 另行跟踪。

## 3. 考虑过的方案

| 方案                             | 思路                                                                       | 结论                                                                                                                                                                    |
| -------------------------------- | -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. 用 boot 租约替代 Session 租约 | 不再续期 Session；只要 Harness boot 的租约有效，head 就算存活              | 否决。已存的租约会过时，任何没改到的读方都会把存活的 writer 当作已死，而这样的读方约有 30 处。一个 boot 如果丢了某个 Session 的状态，会在整个进程生命周期里一直占着它。 |
| B. 长租约，boot 死亡时缩短       | 很少续期；boot 死亡时 Java 把它的 Session 租约改成当前时间                 | 否决。activation 租约不能缩短（§1），而继任者的 claim 还要等 activation。                                                                                               |
| C. 只用长租约                    | 申请 300 秒租约                                                            | 否决。崩溃后的接管最长要 300 秒。                                                                                                                                       |
| D. Java 批量续期                 | 把一个 boot 的 Session 放在一起续期                                        | 已在 #20072 否决：一个事务会占着多个 Session 的锁，阻塞 Turn 提交。                                                                                                     |
| E. 更便宜的续期                  | 频率不变，每次续期的语句更少                                               | 与本设计相互独立，最多省一半左右。本文不做。                                                                                                                            |
| **F. boot 约束的租约**           | Session 租约变长，每个 Harness boot 一个短租约，两者都有效时 head 才算存活 | **采用。**                                                                                                                                                              |

F 让每个已存的租约仍是真实的上限，只是再加一个更早的上限。忽略 boot 租约的读方只看到较长的 Session 租约，恢复会慢一些，但永远不会把存活的 writer 当作已死。activation 租约仍然只增不减，所以 journal 不受影响。

## 4. 设计

### 4.1 boot 租约记录

新表 `ma_harness_boot` 每个 Harness 进程一行：`boot_id`（主键）、`instance_id`、按数据库时钟计的毫秒时间戳 `lease_until`、`lease_epoch`，以及创建和修改时间。只有协商了 `boot-lease/1`（§4.6）的 boot 才有这一行。`ma_session_head` 新增 `writer_boot_epoch`：boot 约束的 writer 获取租约时，把它设为所属 boot 当前的 `lease_epoch`，其他情况下为 `NULL`。按首个正式发布前的 schema 规则，直接修改 V1 基线。

### 4.2 由 work poll 续期

work poll 本身已经是每个 boot 的心跳：空闲的 Harness 至少每 20 秒轮询一次（`MAX_WAIT_MILLIS`），重试退避上限为 5 秒。

- 每次来自声明了 `boot-lease/1` 的 boot 的已认证 poll，都插入或延长它的行到 `NOW + 60 秒`（`BOOT_LEASE_MILLIS`），从不降低 `lease_until`。如果该行此前已经过期，同一条语句会把 `lease_epoch` 加一。
- 如果某个 Java 实例在最近 15 秒内已经延长过同一个 boot 的行，就跳过这次写入。每个实例在内存里记录这个时间，所以一个每秒轮询多次的繁忙 Harness，在每个实例上最多每 15 秒写一次。
- 60 秒与今天的写租约相同，所以崩溃后的接管保持今天的上限。它覆盖两次错过的空闲 poll 加上退避。
- 跳过写入不会掩盖过期：一行只有在 60 秒内没有任何 poll 时才会过期，所以最近 15 秒内没有实例写过它。

### 4.3 存活判定

用一个辅助方法定义存活，同时提供 SQL 片段形式，以及对同一条语句读出的 head 行做判断的 Java 形式：

- **writer 存活：** `h.writer_lease_until > NOW`，并且 `h.writer_boot_epoch IS NULL`，或者 `boot_id = h.writer_id` 的 `ma_harness_boot` 行满足 `lease_until > NOW` 且 `lease_epoch = h.writer_boot_epoch`。
- **activation 存活：** `h.activation_expires_at > NOW`，boot 条件相同。
- **已过期**是存活的否定，供恢复、claim 准入和退役使用。

boot 条件只作用于由 boot 约束的 writer 获取的 head。Hosted Harness 的 writer 用自己的 boot id 作为 `writer_id`，打开 Session 时会拒绝其他取值。CLI、daemon 的 writer 以及旧版 Harness 的 head，`writer_boot_epoch` 保持 `NULL`，所以它们的存活判定不变。

epoch 让过期变得持久。一个 boot 的行一旦过期，它获取过的每个 head 都保持过期，即使该 boot 之后恢复轮询也一样，因为那次 poll 让该行进入新的 epoch。每个这样的 writer 都要先重新获取租约才能提交，与今天租约过期的 writer 完全相同，而这次获取会记录新的 epoch。因此，基于这次过期采取行动的继任者 claim、恢复动作或生命周期操作，不会被回来的 boot 抢先。

§1 中的每处读取都改用这个辅助方法。`JournalFencing.requireWriter` 也用它判断 writer 自己的提交和续期，并在已有的 head 读取中通过 join 取得 boot 租约，所以提交不多一条语句。一个守护测试会在生产代码于辅助方法之外把 `writer_lease_until` 或 `activation_expires_at` 与时钟比较时失败。

### 4.4 租约时长

- **第一阶段。** grant 声明了 `bootLease`（§4.6）的 Store 客户端，从下一次续期起申请 300 秒写租约，即契约上限。在那次获取之后安装的 activation 也用 300 秒。于是 activation 续期从每 20 秒变为每 100 秒，每个 Session 每 100 秒续期一次，减少 5 倍。契约上限不变。
- **第二阶段。** 对 grant 声明了该能力的 writer，契约上限提高到 30 分钟，续期每 10 分钟一次，约为今天的三十分之一。第二阶段在第一阶段的测量和 §9 的开放问题有结论后再决定。

已存的租约仍然约束存活 boot 丢失状态的 Session：第一阶段 300 秒，第二阶段 30 分钟，今天是 60 秒。

### 4.5 Harness 行为

- 45 秒的停滞规则保留。它短于 boot 租约，所以无法轮询的 Harness 会在 Java 判定它死亡之前停止续期。
- 因 boot 过期而被拒的续期或提交，返回的是写租约过期。Store 客户端已经把它当作未结算的追加处理，并重新获取租约（journal 租约恢复）。只要 Harness 恢复轮询、且没有继任者接管该 Session，重新获取就会成功。控制面停机超过 boot 租约时也是如此：所有 boot 都会过期，停机结束后每个 writer 在下一次续期或追加时重新获取租约，与今天一样。
- 崩溃或网络隔离的 Harness，它的 Session 在 Java 看到的最后一次 poll 之后 60 秒过期，不管已存的租约怎么写。之后继任者照常 claim 它们。

### 4.6 协商与兼容

- Harness 在 poll 的 features 中加入 `boot-lease/1`。Java 只为这样的 boot 建立 boot 行。
- 只有当 writer id 有一条有效的 boot 行时，Java 才在写租约 grant 中声明 `bootLease`，方式与今天 grant 声明 ephemeral text deltas 相同。只有这样的 grant 才会让客户端延长租约。
- 旧版 Harness 不会声明该特性：没有 boot 行，保持 60 秒租约。旧版 Java 不会声明 `bootLease`，所以新版 Harness 保持 60 秒租约。这两种组合都不改变接管时间。
- 过期时间超过已存租约上限的 boot 行，由一个现有的周期性清理删除。行被删除后，对应的 head 读作已过期；到那时它们的已存租约本来也已过期。

## 5. 故障与竞态语义

| 情形                                  | 行为                                                                                                                                          |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Harness 崩溃                          | 它的 boot 行在最后一次 poll 之后 60 秒过期。它写过的每个 head 都读作已过期，claim 可以准入，恢复照常进行。                                    |
| Harness 的 poll 失败但进程仍在运行    | 它在 45 秒时停止续期，Java 在 60 秒时判定 boot 过期。如果继任者 claim 了某个 Session，旧 writer 之后的提交会像今天一样被 generation 拒绝。    |
| boot 过期后 poll 恢复                 | 该行以新的 epoch 延长。该 boot 获取过的每个 head 都保持过期，直到它的 writer 通过现有路径重新获取租约；若期间已有继任者接管，重新获取会失败。 |
| 续期与 boot 过期竞争                  | 续期在 head 锁下检查 boot，一旦该行过期就被拒绝。在过期之前刚提交的续期只是延长了已存租约，过期的 boot 行仍然约束它。                         |
| 控制面停机超过 60 秒                  | 所有 boot 都会过期。停机结束后每个 boot 以新的 epoch 轮询，每个 writer 在下一次续期或追加时重新获取租约，与今天租约过期的 writer 一样。       |
| 存活的 boot 丢失了某个 Session 的状态 | 由已存租约约束占用时长：第一阶段为 300 秒。请求仍然路由到持有者，它可以重新获取自己仍然有效的租约。                                           |
| 挂起拆除结果不确定                    | 对账门控由租约推导（`suspensionReconcileMs`），所以第一阶段对 boot 约束的 Session 变为 340 秒。第二阶段需要别的规则（§9）。                   |
| 某个 Java 实例不认识这张表            | 同一个 catalog 内不会发生：基线变更时，schema 规则要求重建 catalog。                                                                          |
| 某个读方没有改用辅助方法              | 它只看到已存租约。它的恢复更慢，但永远不会把存活的 writer 当作已死。                                                                          |

## 6. 开销

按 12-13 probe 的数据推算 2,000 个常驻 Session、20 个 Harness boot 的估算值：

| 项目                |   今天 |             第一阶段 |             第二阶段 |
| ------------------- | -----: | -------------------: | -------------------: |
| Session 续期次数/秒 |    100 |                   20 |                  3.3 |
| 续期 JDBC 调用/秒   | 约 820 |               约 165 |                约 30 |
| boot 租约写入/秒    |      0 | 每个 Java 实例 ≤ 1.3 | 每个 Java 实例 ≤ 1.3 |

JDBC 一行按续期频率缩放实测的每 Session 开销。boot 条件给本来就读 head 的读方查询增加一次主键查找。续期和提交通过它们已有的 head 读取取得 boot 租约。

## 7. 涉及的文件

- `persistence/src/main/resources/db/managed-schema/V1__managed_schema.sql`：`ma_harness_boot` 表和 `ma_session_head.writer_boot_epoch`。另外还有枚举各表和各列的 schema 投影（`ManagedSchemaProjection`）和 catalog 门禁。
- `persistence/.../JournalFencing.java`、`JournalWriterLifecycle.java`、`JournalStoreRows.java`：存活辅助方法、`requireWriter`、获取租约时记录的 epoch、续期中的 boot 检查和 grant 声明。
- §1 中的每处读取：`JdbcHarnessPlacementStore`、`JdbcWakeRecoveryStore`、`JdbcWorkspaceLifecycleStore`、`WorkspaceRecoveryStore`、`WorkspaceMigrationStore`、`WorkspaceIdentityReattestationStore`、`ManagedSessionRetirementStore`、`ToolPublicationStore`、`ToolPublicationEvidence`、`ToolPublicationRetentionStore`、`JdbcRuntimeStageStore`、`JdbcTransportConsumerStore`、`AgentTurnExecution` 和 `AgentLifecycleOperations`。
- `control-plane/.../HarnessWorkPoll.java`：在已认证的 poll 上续期 boot 租约，并接受这个可选特性。另有一个 store 方法负责插入或延长，以及清理过期行。
- `server/.../ManagedSessionStoreController.java` 和 `ManagedSessionStoreModels`：`WriterGrant` 上的 `bootLease`。
- `packages/core/src/managed-runtime/http-managed-session-store.ts` 及其线上类型：当 grant 声明 `bootLease` 时采用长租约。
- `packages/cli/src/serve/hosted-harness-work-poll.ts` 和 `hosted-harness-session/session-open.ts`：声明 `boot-lease/1`，activation 使用 store 的租约。

## 8. 验证计划

- **单元测试。** 辅助方法的 SQL 形式和 Java 形式，在已存租约、boot 行、epoch 和时钟的每种组合上结论一致。守护测试拒绝直接的时钟比较。poll 对每个 boot、每个实例最多每 15 秒续期一次。
- **H2 和 MySQL IT。** boot 过期后，即使已存租约仍有效，claim 候选、`reserveClaim` 和唤醒恢复也会准入它的 Session。boot 存活时 head 保持存活。boot 过期时的续期被拒。boot 恢复轮询后，head 保持过期直到它的 writer 重新获取租约；若期间已有继任者 claim 了该 Session，重新获取会失败。旧版 Harness 的 head 保持今天的规则。
- **Hosted 真实进程。** 用 SIGKILL 杀掉一个 Harness：另一个 Harness 在约 65 秒内 claim 它的 Session。阻断某个 Harness 的 poll：续期在 45 秒时停止，接管在约 60 秒时发生。用旧版 Harness 和旧版控制面分别运行混合版本用例。
- **Probe。** 重跑 10 个和 30 个 Session 的空闲窗口。第一阶段每个 Session 的续期开销应从 0.42 降到不超过 0.1 次 JDBC/秒。

## 9. 验收标准与开放问题

### 验收标准

- 第一阶段 probe：每个 Session 的空闲续期开销不超过 0.1 次 JDBC/秒，且其他地方没有新增按 Session 计的开销。
- Hosted 故障用例中，Harness 被 SIGKILL 后的接管 p95 不超过 70 秒。
- 生产代码中没有在辅助方法之外把租约列与时钟比较的地方。
- 混合版本的 Hosted 用例通过，旧版 Harness 保持 60 秒租约。

### 开放问题

1. **第二阶段与挂起。** 拆除结果不确定时的门控要等已存租约过期。租约为 30 分钟时需要另一种处理，例如由 boot 租约推导门控，第二阶段才能落地。
2. **存活 boot 上丢失的 Session。** 第一阶段把上限从 60 秒提高到 300 秒。在第二阶段之前，是否值得让 Harness 在 poll 中上报它持有的 Session？
3. **方案 E。** 更便宜的续期语句能让第一阶段再省一些。是否作为单独的改动跟进？
4. **core 的读方。** core 安装新的 activation 时不判断上一个 activation 是否到期，准入由 Java 决定。实现时应确认没有 TypeScript 读方把其他 worker 的租约与时钟比较。
