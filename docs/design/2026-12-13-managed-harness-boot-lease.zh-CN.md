# Managed Harness Boot 租约

[English](2026-12-13-managed-harness-boot-lease.md) | [简体中文](2026-12-13-managed-harness-boot-lease.zh-CN.md)

状态：第一阶段已实现，2026-12-14；已验收，2026-12-15。存活判断辅助方法、它的表和各读方先行合入（#20392）。控制面在协商了 `boot-lease/1` 的 poll 上续期 boot 记录，获取写租约时记录 epoch，并下发 `bootLease` 和 boot 失效拒绝码（#20471）。Harness 协商这项特性，在 boot 租约下采用最长租约，收到拒绝码时重新获取，并在 epoch 变化时续期持有的写者（#20479）。回来的 Harness 会退役在 boot 租约中断期间 placement 已被推进的常驻 Session（#20514）。2026-12-14 的空闲探针测得每个常驻 Session 的写租约续期为 0.073 次 JDBC/s，在 0.1 的目标以内，比 12-13 的基线低 5.9 倍（#20215）。禁止直接比较时钟的 guard test 随 #20392 合入。Hosted 故障门禁在每次 full tier 中运行这些真实进程用例（#20647）。2026-12-15 的第一次 CI 运行落在 §9 的上限之内：SIGKILL 后 58.3–58.7 s 内所有 Session 均被接管并恢复运行；90 s 中断后，在第一次成功的 poll 之后 1.26 s 内 Turn 即完成；混合版本用例通过。接管数字来自一次运行中的三个 Session，说明 70 s 的上限成立，但不是 p95 测量。混合版本用例从一个 Harness 的 poll 中去掉 `boot-lease/1`，于是控制面把它当作旧版 Harness，而这个 Harness 收到的正是旧版控制面会发的内容；没有运行任何一方的真实旧版本构建。第二阶段尚未开始；是否推进第二阶段以及开放问题 1–3 由 #20679 跟踪。以上实施状态基于 `main` 的 `fb5b95e3f5` 核对；第 1 节的改造前现状基于 `main` 的 `c25990053e` 核对。本文是 #20215 中写租约续期一项。它修订 [pull-released Sessions](2026-11-27-managed-harness-pull-released-sessions.zh-CN.md) 的存活规则，[journal 租约恢复](2026-10-18-managed-journal-lease-recovery.zh-CN.md) 的 journal fencing 保持不变。

2026-12-13 根据 #20274 的审阅修订。初版声称现有 Store 客户端会在 boot 过期时重新获取租约；实际上它只在自己的租约按本地时钟到期后才会这样做。现在 boot 过期有独立的拒绝码，客户端收到后让本地 grant 立即过期并重新获取；当 poll 应答显示新的 boot epoch 时，Harness 会立即续期它持有的 writer（§4.5）。客户端按实际获得的租约推导续期阈值（§4.4）。`lease_epoch` 的递增按 MySQL 从左到右求值 `SET` 的规则排序（§4.2）。§1 和 §7 正确列出了读方，包括已归档的 Kubernetes 模块；§6 补上了 boot 条件对后台扫描的开销。修订本身的审阅（#20283）又补充了几点：客户端在把拒绝转成错误的地方让 grant 过期，于是每处租约判断都自动跟上；epoch 触发的续期会清掉停滞规则设置的锁存标志；获得的租约变化时重新设定 activation 定时器；没有独立拒绝码时，boot 过期可能让重新获取晚整整一个已获得的租约，而不是 240 秒。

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
- 恢复和生命周期代码读同样的列。有 16 个持久化类读取 `writer_lease_until`。其中 14 个类在约 25 处把它与时钟比较（直接在 SQL 里，或读出后再比较），另外 2 个只检查它是否为 `NULL`。除 `WorkspaceIdentityReattestationStore` 传入的是 JVM 时钟外，其余都用数据库时钟。这些读方包括唤醒恢复、Workspace 生命周期与迁移、退役、工具发布、Runtime staging、transport consumer 和 Turn 执行。有 7 个类读取 activation 的到期时间：journal 行、writer 生命周期与提交、Session Store、工具发布及其证据，以及 placement store。schema 投影列出了这两列。已归档的 Kubernetes 模块中也有两个类读取它们，但该模块不参与构建也不运行（见其 README），因此不在范围内。
- work poll 连续失败 45 秒的 Harness 会停止续期它持有的 Session 的 writer（`hosted-harness-work-poll.ts` 中的 `STALL_MS`），于是这些租约最多再过一个租约时长就会过期，之后其他 Harness 可以 claim 这些 Session。

租约并不保护 journal 写入。过期 writer 的提交会被 writer generation 和 head revision 拒绝；在故障期间租约过期的 writer 会重新获取租约，并结算它未决的追加（[journal 租约恢复](2026-10-18-managed-journal-lease-recovery.zh-CN.md)）。租约时间决定继任者何时可以接管，以及 Java 是否把持有者视为存活。过期也是持久的：租约过期的 writer 必须先重新获取租约才能再次提交，而这次获取会被期间发生的一切所 fence。

### activation 租约是 journal 的一部分

activation 的到期时间记录在 journal 里。安装记录带有 `expiresAt`。续期会抬高 `ma_session_journal_tx.activation_lease_until`，并把它复制到 `ma_session_head.activation_expires_at`。`JournalStoreRows.activationLeaseRow` 把低于记录值的已存到期时间、或与该行不一致的 head 视为 journal 损坏。因此 activation 租约只能增长，事后不能缩短。

## 2. 目标与范围

### 目标

- 不改契约的前提下，把每个常驻 Session 的空闲写租约续期减少至少 5 倍；第二阶段减少约 30 倍。
- Harness 崩溃后的接管保持今天的上限：持有者最后一次存活迹象之后约 60 秒。
- 任何读方都不能把存活的 writer 当作已死，包括这次改动漏改的读方。
- 过期保持持久：存活判定已过期的 writer 要先重新获取租约才能再次提交，与今天一样，并且在它的 boot 恢复轮询后立即这样做（§4.5）。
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

新表 `ma_harness_boot` 每个 Harness 进程一行：`boot_id`（唯一业务键）、`instance_id`、按数据库时钟计的毫秒时间戳 `lease_until`、`lease_epoch`，以及创建和修改时间。只有协商了 `boot-lease/1`（§4.6）的 boot 才有这一行。`ma_session_head` 新增 `writer_boot_epoch`：boot 约束的 writer 获取租约时，把它设为所属 boot 当前的 `lease_epoch`，其他情况下为 `NULL`。按首个正式发布前的 schema 规则，直接修改 V1 基线。

### 4.2 由 work poll 续期

work poll 本身已经是每个 boot 的心跳：空闲的 Harness 至少每 20 秒轮询一次（`MAX_WAIT_MILLIS`），重试退避上限为 5 秒。

- 每次来自声明了 `boot-lease/1` 的 boot 的已认证 poll，都插入或延长它的行到 `NOW + 60 秒`（`BOOT_LEASE_MILLIS`），从不降低 `lease_until`。如果该行此前已经过期，同一条语句会把 `lease_epoch` 加一。递增要放在 `lease_until` 之前赋值：MySQL 从左到右求值 `SET` 中的赋值，放在后面的递增会检查到新的到期时间而永远不触发；H2 则无论顺序都读旧值。测试在两种引擎上都断言这一点。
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

§1 中的每处读取都改用这个辅助方法。`JournalFencing.requireWriter` 也用它判断 writer 自己的提交和续期，并在已有的 head 读取中通过标量子查询取得 boot 租约，所以提交不多一条语句。用子查询而不用 join，是因为加锁读会锁住所有 join 表的行，那样同一个 boot 的所有 Session 都会排队等这个 boot 的行。若加锁读的结果会放行针对该 writer 的动作，例如 placement claim 或 Turn 取消，它和比较已存租约一样，在 Java 中用加锁之后读取的数据库时钟比较 boot 租约：语句自身的时钟在等锁之前读取，等锁期间失效的 boot 仍会被当作存活。Workspace 生命周期检查和 Session 退役中只在 writer 存活时拒绝或等待的语句，以及延长存活 writer 已存租约的 lifecycle v2 交接延长，和它们比较已存租约时一样，在语句内比较。等锁期间 boot 失效时，前两者只是推迟到重试；交接延长则延长了一个仍受已失效 boot 约束的已存租约，head 仍判为失效。当 head 只是不满足 boot 条件时，拒绝使用独立的错误码 409 `managed_session_writer_boot_lapsed`，而不是 `managed_session_writer_conflict`。boot 行无效时，boot 约束的 writer 获取租约也以同一错误码被拒。generation、token 或 writer 不符时仍是 `managed_session_writer_conflict`。一个守护测试会在生产代码于辅助方法之外把 `writer_lease_until` 或 `activation_expires_at` 与时钟比较时失败，无论比较写在 SQL 里，还是把时钟值作为参数绑定。今天唯一绑定 JVM 时钟的地方改用辅助方法，因而改用数据库时钟。

### 4.4 租约时长

- **第一阶段。** grant 声明了 `bootLease`（§4.6）的 Store 客户端，从下一次续期起申请 300 秒写租约，即契约上限。在那次获取之后安装的 activation 也用 300 秒。于是 activation 续期从每 20 秒变为每 100 秒，每个 Session 每 100 秒续期一次，减少 5 倍。契约上限不变。仅当配置的写租约不短于 60 秒默认值时才会拉长；配置更短的写租约意味着要求比 60 秒 boot 租约更紧的过期上界，此时保持所配置的时长。
- **第二阶段。** 对 grant 声明了该能力的 writer，契约上限提高到 30 分钟，续期每 10 分钟一次，约为今天的三十分之一。第二阶段在第一阶段的测量和 §9 的开放问题有结论后再决定。
- **按获得的租约，而不是申请的租约。** 客户端按最近一次 grant 实际给出的租约时长推导续期阈值，而不是按它申请的时长。不声明 `bootLease` 的 grant（例如来自旧版控制面）会让客户端的续期定时器、每次操作前的检查和 activation 续期都回到 60 秒租约。否则，一个申请了 300 秒但只获得 60 秒的客户端会在每次操作前都续期，因为那个检查在申请租约剩下三分之一时就续期。activation 续期是 Session 组装时就固定周期的定时器（`startActivationRenewal`），所以改变租约时长的 grant 要重新设定它。

已存的租约仍然约束存活 boot 丢失状态的 Session：第一阶段 300 秒，第二阶段 30 分钟，今天是 60 秒。

### 4.5 Harness 行为

- 45 秒的停滞规则保留，作为 Harness 自己的停止机制。它从 Harness 上一次成功收到 poll 应答时算起，而 Java 记录那次 poll 后可能挂住它 20 秒，所以这条规则最多可能在 boot 过期 5 秒后才触发。这段时间里的续期会被 boot 检查拒绝。
- **boot 过期会让客户端重新获取租约。** 今天的 Store 客户端只在自己的租约按本地时钟到期后才重新获取。它的两处重新获取入口、restore 路径的那一次重试，以及三处把拒绝判为未结算的地方（追加检查、提交重试循环和 `renewActivation`），都检查 `grant.leaseUntil <= Date.now()`，其他 409 则会永久停止续期。续期定时器不跟随 poll，一次续期可能恰好在 boot 过期前落地，这个检查在过期后就可能在整整一个已获得的租约内仍为假：第一阶段约 300 秒。因此，客户端在把 HTTP 拒绝转成错误的地方，遇到 `managed_session_writer_boot_lapsed` 先让本地 grant 过期，就像租约到期了一样，上述每处检查无需各自修改就会跟上。然后客户端走现有的租约过期路径（[journal 租约恢复](2026-10-18-managed-journal-lease-recovery.zh-CN.md)）：被拒的追加或 activation 续期记为未结算而不是失败，这个错误码永远不会把续期锁存为停止，下一次续期或追加会重新获取租约。在 Harness 再次轮询之前，重新获取会以同一错误码被拒；如果已有继任者接管该 Session，则永久失败。
- **新的 boot epoch 触发立即续期。** poll 应答带上该 boot 的 `lease_epoch`。当它与 Harness 上次看到的不同时，Harness 让它持有的每个 writer 在接下来的 10 秒内分散续期。停滞规则原本通过一个没有任何代码会清除的锁存标志（`renewalStopped`）停止续期，续期定时器在这个标志上直接返回，即使重新获取之后也一样。这个标志同时记录被永久 fence 的写者，所以停滞现在改用独立的暂停标志，同时暂停写者和它的 activation 续期；这次请求只清除这个暂停，并重新设定两个定时器。每个这样的 writer 都会收到拒绝码并重新获取租约。若在持有的 writer 重新获取之前已有需求到达（或继任者接管后又释放了该 Session），控制面会推进 `placement_epoch`；因此同一 owner 收到更高 `placement_epoch` 的加载请求，或续期因 placement 或 writer 归属已变更而被拒绝时，会在本地直接卸下已被取代的常驻实例而不触碰 Store。与 Harness 崩溃语义一致，本地驱逐有意跳过对 Broker 的远端 MCP、Hook、Runtime 释放与 monitor-stop 调用，避免已被 fence 的旧持有者误伤继任者正在使用的远端资源，交由 Broker 租约过期与新 epoch 冷启动恢复回收。控制面停机后，每个 Session 在 Java 恢复后大约一次 poll 就能重新写入，而不必等到下一次 activation 续期（第一阶段 100 秒，第二阶段 10 分钟）。用 Harness 侧测得的间隔来判断会漏掉一些过期：Java 在 poll 到达时就记录它，并可能挂住它 20 秒，所以 boot 过期时，Harness 上一次成功的 poll 可能还不到 45 秒。
- 崩溃或网络隔离的 Harness，它的 Session 在 Java 看到的最后一次 poll 之后 60 秒过期，不管已存的租约怎么写。之后继任者照常 claim 它们。

### 4.6 协商与兼容

- Harness 在 poll 的 features 中加入 `boot-lease/1`。Java 只为这样的 boot 建立 boot 行。
- 只有当 writer id 有一条有效的 boot 行时，Java 才在写租约 grant 中声明 `bootLease`，方式与今天 grant 声明 ephemeral text deltas 相同。只有这样的 grant 才会让客户端延长租约。
- 旧版 Harness 不会声明该特性：没有 boot 行，保持 60 秒租约。旧版 Java 不会声明 `bootLease`，所以新版 Harness 保持 60 秒租约。这两种组合都不改变接管时间。
- 过期时间超过已存租约上限的 boot 行，由一个现有的周期性清理删除。行被删除后，对应的 head 读作已过期；到那时它们的已存租约本来也已过期。

## 5. 故障与竞态语义

| 情形                                  | 行为                                                                                                                                                                                                                                                                                                    |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Harness 崩溃                          | 它的 boot 行在最后一次 poll 之后 60 秒过期。它写过的每个 head 都读作已过期，claim 可以准入，恢复照常进行。                                                                                                                                                                                              |
| Harness 的 poll 失败但进程仍在运行    | Java 在它看到的最后一次 poll 之后 60 秒判定 boot 过期。Harness 在那次 poll 的应答之后 45 秒停止续期，而应答可能晚到 20 秒，其间的续期由 boot 检查拒绝。如果继任者 claim 了某个 Session，旧 writer 之后的提交会像今天一样被 generation 拒绝。                                                            |
| boot 过期后 poll 恢复                 | 该行以新的 epoch 延长。poll 循环让每个持有的 writer 续期，拒绝码让它重新获取租约；在此之前，该 boot 获取过的每个 head 都保持过期。若其间需求已按新的 placement epoch 重新认领该 Session（包括派回当前 boot）或已有继任者接管，已被取代的本地常驻实例会在本地直接卸下，使新 placement 干净地冷启动加载。 |
| 续期与 boot 过期竞争                  | 续期在 head 锁下检查 boot，一旦该行过期就被拒绝。在过期之前刚提交的续期只是延长了已存租约，过期的 boot 行仍然约束它。                                                                                                                                                                                   |
| 客户端租约仍有效时 boot 过期          | 下一次续期或提交以 `managed_session_writer_boot_lapsed` 被拒。客户端让本地 grant 过期并把这次尝试记为未结算，于是在 boot 再次轮询后就重新获取租约，而不是等到自己的租约到期（最多晚整整一个已获得的租约，第一阶段约 300 秒）。                                                                          |
| 控制面停机超过 60 秒                  | 所有 boot 都会过期。停机结束后每个 boot 以新的 epoch 轮询，并在 10 秒内让持有的 writer 续期，每个 writer 在此时重新获取租约。                                                                                                                                                                           |
| 存活的 boot 丢失了某个 Session 的状态 | 由已存租约约束占用时长：第一阶段为 300 秒。请求仍然路由到持有者，它可以重新获取自己仍然有效的租约。                                                                                                                                                                                                     |
| 挂起拆除结果不确定                    | 对账门控由租约推导（`suspensionReconcileMs`），所以第一阶段对 boot 约束的 Session 变为 340 秒。第二阶段需要别的规则（§9）。                                                                                                                                                                             |
| 某个 Java 实例不认识这张表            | 同一个 catalog 内不会发生：基线变更时，schema 规则要求重建 catalog。                                                                                                                                                                                                                                    |
| 某个读方没有改用辅助方法              | 它只看到已存租约。它的恢复更慢，但永远不会把存活的 writer 当作已死。                                                                                                                                                                                                                                    |

## 6. 开销

按 12-13 probe 的数据推算 2,000 个常驻 Session、20 个 Harness boot 的估算值：

| 项目                |   今天 |             第一阶段 |             第二阶段 |
| ------------------- | -----: | -------------------: | -------------------: |
| Session 续期次数/秒 |    100 |                   20 |                  3.3 |
| 续期 JDBC 调用/秒   | 约 820 |               约 165 |                约 30 |
| boot 租约写入/秒    |      0 | 每个 Java 实例 ≤ 1.3 | 每个 Java 实例 ≤ 1.3 |

JDBC 一行按续期频率缩放实测的每 Session 开销。续期和提交通过它们已有的 head 读取取得 boot 租约。

`writer_lease_until` 上没有索引，所以每个租约条件本来就是在其他索引选出的 head 上过滤。boot 条件给每个被检查的 head 增加一次主键查找，不增加语句。空闲时的后台扫描中，只有唤醒恢复（默认每 2 秒一次，`wake-recovery.scan-delay`）和 pool 的归属清理（每个持有的 boot 每 5 秒一次）带有租约条件。在已过期形式中，boot 条件位于 `OR` 内的地方，实现时用 `EXPLAIN` 检查执行计划。停机结束后，恢复的 poll 会让每个持有的 Session 在 10 秒内续期一次，与今天 writer 在下一次续期时做的获取相同。

## 7. 涉及的文件

- `persistence/src/main/resources/db/managed-schema/V1__managed_schema.sql`：`ma_harness_boot` 表和 `ma_session_head.writer_boot_epoch`。另外还有枚举各表和各列的 schema 投影（`ManagedSchemaProjection`）和 catalog 门禁。
- `persistence/.../JournalFencing.java`、`JournalWriterLifecycle.java`、`JournalStoreRows.java`：存活辅助方法、`requireWriter`、获取租约时记录的 epoch、续期中的 boot 检查和 grant 声明。
- §1 中的每处读取：`JournalCommit`、`JdbcManagedSessionStore`、`JdbcHarnessPlacementStore`、`JdbcWakeRecoveryStore`、`JdbcWorkspaceLifecycleStore`、`WorkspaceRecoveryStore`、`WorkspaceMigrationStore`、`WorkspaceIdentityReattestationStore`、`ManagedSessionRetirementStore`、`ToolPublicationStore`、`ToolPublicationEvidence`、`ToolPublicationRetentionStore`、`JdbcRuntimeStageStore`、`JdbcTransportConsumerStore`、`AgentTurnExecution` 和 `AgentLifecycleOperations`。
- `control-plane/.../HarnessWorkPoll.java`：在已认证的 poll 上续期 boot 租约，在应答中带上该 boot 的 `lease_epoch`，并接受这个可选特性。实例写入该行时读回 epoch；跳过写入时用上次读到的 epoch 应答，它不可能已经变化，因为过期需要 60 秒内没有任何写入。另有一个 store 方法负责插入或延长，以及清理过期行。
- `packages/sdk-java/managed-kubernetes-archive/persistence/...`：`JdbcCsiActivationAdmission` 读取这两列，`ResidentWorkspaceRetirementStore` 读取写租约，但该模块是不参与构建也不运行的冷归档，因此保持不变。
- `server/.../ManagedSessionStoreController.java` 和 `ManagedSessionStoreModels`：`WriterGrant` 上的 `bootLease`，以及 `managed_session_writer_boot_lapsed` 错误码。
- `packages/core/src/managed-runtime/http-managed-session-store.ts` 及其线上类型：当 grant 声明 `bootLease` 时采用长租约，按获得的租约推导续期阈值，在 HTTP 拒绝转成错误的地方遇到 `managed_session_writer_boot_lapsed` 就让 grant 过期，使每处租约判断都跟上，这个错误码永远不锁存续期停止，并允许 Harness 清除该标志、重新设定续期定时器。`managed-session-assembly.ts` 在获得的租约变化时重新设定 activation 续期定时器。
- `packages/cli/src/serve/hosted-harness-work-poll.ts` 和 `hosted-harness-session/session-open.ts`：声明 `boot-lease/1`，在 poll 应答中的 boot epoch 变化时让持有的 writer 续期，activation 使用 store 的租约。

## 8. 验证计划

- **单元测试。** 辅助方法的 SQL 形式和 Java 形式，在已存租约、boot 行、epoch 和时钟的每种组合上结论一致。守护测试拒绝直接的时钟比较。poll 对每个 boot、每个实例最多每 15 秒续期一次，应答中的 epoch 变化会让 Harness 对每个持有的 writer 续期一次。
- **Store 客户端。** grant 为 300 秒且 boot 已过期时，续期和提交都收到 `managed_session_writer_boot_lapsed`。客户端让 grant 过期，把提交记为未结算，在下一次 poll 之后重新获取租约，而不是等待自己的租约到期。真正的 writer 冲突仍会让它停止。不声明 `bootLease` 的 grant 让它回到 60 秒的阈值。
- **H2 和 MySQL IT。** boot 过期后，即使已存租约仍有效，claim 候选、`reserveClaim` 和唤醒恢复也会准入它的 Session。boot 存活时 head 保持存活。boot 过期时的续期被拒。boot 恢复轮询后，head 保持过期直到它的 writer 重新获取租约；若期间已有继任者 claim 了该 Session，重新获取会失败。旧版 Harness 的 head 保持今天的规则。epoch 递增在两种引擎上都会触发，已过期形式的查询在 `EXPLAIN` 下保持原有执行计划。
- **Hosted 真实进程。** 用 SIGKILL 杀掉一个 Harness：另一个 Harness 在约 65 秒内 claim 它的 Session。阻断某个 Harness 的 poll：续期在 45 秒时停止，接管在约 60 秒时发生。在它的 Session 持有 300 秒租约时阻断 poll 90 秒再恢复：每个 Session 在一次 poll 加 10 秒的分散时间内重新接受 Turn。用旧版 Harness 和旧版控制面分别运行混合版本用例。
- **Probe。** 重跑 10 个和 30 个 Session 的空闲窗口。第一阶段每个 Session 的续期开销应从 0.42 降到不超过 0.1 次 JDBC/秒。

## 9. 验收标准与开放问题

### 验收标准

- 第一阶段 probe：每个 Session 的空闲续期开销不超过 0.1 次 JDBC/秒，且其他地方没有新增按 Session 计的开销。
- Hosted 故障用例中，Harness 被 SIGKILL 后的接管 p95 不超过 70 秒。
- poll 中断 90 秒后，持有的 Session 在 Harness 收到第一次成功的 poll 应答后 15 秒内重新可写。
- 生产代码中没有在辅助方法之外把租约列与时钟比较的地方。
- 混合版本的 Hosted 用例通过，旧版 Harness 保持 60 秒租约。

### 开放问题

1. **第二阶段与挂起。** 拆除结果不确定时的门控要等已存租约过期。租约为 30 分钟时需要另一种处理，例如由 boot 租约推导门控，第二阶段才能落地。
2. **存活 boot 上丢失的 Session。** 第一阶段把上限从 60 秒提高到 300 秒。在第二阶段之前，是否值得让 Harness 在 poll 中上报它持有的 Session？
3. **方案 E。** 更便宜的续期语句能让第一阶段再省一些。是否作为单独的改动跟进？
4. **core 的读方。** core 安装新的 activation 时不判断上一个 activation 是否到期，准入由 Java 决定。实现时应确认没有 TypeScript 读方把其他 worker 的租约与时钟比较。已在 #20479 中确认，并在 #20681 中复核：每个把 activation 到期时间与时钟比较的 TypeScript 读方判断的都是它自己的 activation，分别是 CSI 退役路径和 shell 输出捕获的可写性守卫（`managed-shell-result-session.ts`、`local-shell-stream-result-session.ts`）。只有 Java 判断其他 worker 的租约。
