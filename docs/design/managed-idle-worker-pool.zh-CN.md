# S5.6：限制 Managed 空闲物理 Worker 数量

[English](managed-idle-worker-pool.md) | [简体中文](managed-idle-worker-pool.zh-CN.md)

**仅本地实现，未发布。** 保留[物理进程池](2026-12-27-managed-physical-worker-pool.zh-CN.md)及其显式 trim 和重新接管后退役路径。可选上限用于释放普通注销后多余的空进程。

## 证据与局限

给定的 `607147cd423e` 历史观测：两个工作区共享一个物理进程。正常注销最后一个槽位后未执行 trim，观察到 65 s 时进程仍存活。显式 trim 后约 20 ms 退出；重新接管后通过 `closeIfEmpty` 约 16 ms 退出。这是分场景观测，不代表 TTL、泄漏诊断、退出时限或 RSS 收益。

`LocalRuntimeProviderFactory`、`LocalPhysicalWorkerPool` 和 `LocalProcessRuntimeProvisioner` 到 `fc03a26a9818` 和实现基线 `b7e4cd3749e4` 均未变化。未重复历史计时实验。

本地对照：临时 JDK 21 夹具使用持久化提供方及从本工作树转译的真实 `runManagedRuntimeAttestationWorker` 入口，而非完整打包的 CLI。在独占 `flock` 和回环隔离下，两个租户共占 17 槽、两个进程。按顺序普通排空后等待一秒，测得 Worker 合计 PSS（`smaps_rollup`）与下一次 `ensureResource` + `provision` 耗时：

- 未配置：保留 2 个，138248 KiB，复用 PID，11.93 ms。
- `0`：保留 0 个，0 KiB，新 PID，844.94 ms。
- `1`：保留 1 个，70437 KiB，复用 PID，14.59 ms。

关池后全部子进程均已退出。每种策略仅一个样本，没有工具负载；不代表服务总内存或时延保证。

## 基线行为

- 在 `qwen.managed-agent.runtime-broker` 下，`application.yml` 中 `durable-local-process` 默认为 `true`，`physical-worker-pool-enabled` 默认为 `false`；`application-managed-local.yml` 默认同时开启两者。`LocalRuntimeProviderFactory` 仅为非持久化预热接入 `local-warm-pool-size`（默认 `0`）。预热进程过期和读取线程保活时间都不限制空的共享进程。未发现物理进程空闲数量或 TTL 配置。
- `LocalPhysicalWorkerPool.reserve` 在注册 I/O 前持池锁记录种子对应的分配并递增 `reservedSlots`。每进程 16 槽限制共享规模，不限制进程数。正常确认注销后调用 `forget`，仅匹配删除成功才减计数。归零通常保留复用；拒绝、关池和显式 trim 各有清理路径。`trimIdleWorker` 在锁内核对端点和零预留、摘除并请求 `destroy()`，不等待退出。
- `LocalProcessRuntimeProvisioner.release` 会停止临时租约，对持久化租约不做操作。持久化 `stopDrained` 用 PID、启动身份和端点匹配池内存活进程。匹配后只注销该槽、移除归属、保存 `RETIRED` 并返回排空回执，不证明进程已退出。持久化关池保留有预留的进程供恢复。对已脱离池的共享注册，`retireDetached` 使用恢复密钥；[Worker](../../packages/serve/src/managed-runtime-pool-worker.ts) 仅在没有存活、关闭中或注册中的槽时执行 `closeIfEmpty`。
- `RuntimeHarnessLifecycle.releaseIdleBinding` 检查租户、代次、符合条件的 `READY` 绑定、空闲状态和已登记 PID。`RuntimeDrainCoordinator` 用 `beginIdleDrain` 复核准入，仅对 `idleOnly` 在 `RELEASED` CAS 成功并移除缓存后，经原提供方和租约端点调用 trim。普通关闭不请求该 trim。绑定释放后已不再是可选的空闲 `READY` 目标。日常回合结束不等于排空。

## 本地数量策略

在 `b7e4cd3749e4` 上沿用 YAML 映射 `qwen.managed-agent.runtime-broker.provider-options`：`physical-worker-pool-max-idle: '1'`。`LocalRuntimeProviderFactory` 仅在启用物理池时、打开本地状态前校验这个可选非负十进制整数 `N`，并经 `LocalProcessRuntimeProvisioner` 传给 `LocalPhysicalWorkerPool`。同步生成配置参考，不改配置接口。两个配置档未设置时均维持现状；启用时负数拒绝，关闭池时忽略该项。`0` 不保留符合条件的空进程；`1` 允许保留一个供复用，不预热也不补齐。跨租户按物理进程实例去重，不按绑定、工作区、会话或租约计数。不改池开关、请求排除条件和非池化提供方。显式 trim 仍可回收已确认的空进程；持久化模式下按登记进程身份而非仅端点匹配，不回收未确认空闲的进程。

1. **确认空闲。** 只考虑当前未关闭池内由本地启动、已验证且存活的 `ActiveWorker`，要求零预留、无分配记录、无在途工作、归属无疑义。无回合、CPU 为零、重启后 Broker 映射为空或单独的 `remainingContexts` 都不足以证明空闲。基线 `confirmUnregister` 只校验计数范围。回执矛盾或注册、关闭、回滚结果不明时，在核清前排除该进程；不得为满足上限而在超时后丢弃预留。
2. **先持久化再淘汰。** 启用上限时，持久化分配从注册开始即保持预留直至 `RETIRED` 保存成功，再对对应种子和进程完成一次 `forget`。分配记录保存失败时保留预留以便重试或排空；重试在注册前重新保存分配记录。未启用时仍先释放预留再写入。写失败时即使兄弟槽先完成也保留原重试目标。存储 I/O 不移入池锁。临时进程以确认注销为准。覆盖可证明为空的回滚、发布后未使用的新进程，不能把每次 `forget` 都视为确认。不改变排空回执、绑定 CAS 和显式 trim 的顺序。
3. **归零时限制数量。** 每次进入符合条件的零槽状态时，持有与 `reserve` 相同的锁，在现有队列中统计合格进程，数到 `N + 1` 即停。超额则复用 trim 的锁内检查与摘除逻辑，立即摘除刚变空的对象。无需空闲列表、时钟、定时线程、额外 RPC 或热路径 SQL。最多在拆除时遍历池，不在每回合扫描。从空池开始，每次转换至多增加一个，多个完成操作由锁串行化。
4. **以摘除裁决竞态。** 预留先赢，非零计数阻止摘除；摘除先赢，分配只能复用其他进程或新建。仅摘除成功者在锁外向捕获的 `Process` 发退出请求，不再按 PID 或端点查找。显式 trim 和关池不能再次选中它。发送失败不重新入池，也不把已提交的槽退役改判为排空失败。

## 归属与不保证项

持久化分配在首次写入及每次重试期间都受预留保护。关池时仅丢弃写入已失败的预留。重试在开始 I/O 前持池锁将该预留移出失败集合。

末槽注销成功后，如果 `RETIRED` 的原子替换已可见但目录同步失败，新提供方可能发现原进程仍在运行。重试排空时，若进程身份已核实且有恢复密钥，提供方会再次发送带认证的 `closeIfEmpty` 注销请求。进程自行检查是否还有兄弟槽。此次额外请求失败不影响已提交的退役结果。

预算只存在于内存，不是新的归属依据。脱离池、外部所有或身份无法验证的进程不纳入计数，不按 PID 终止。保留恢复、密钥轮换和停止未确认的错误语义。不改 `LocalRuntimeStore` 格式、SQL 模式、令牌、协议、租户授权或工作区隔离。租户只能释放自己的合格绑定；任何兄弟槽预留都保护整个进程。不向租户暴露进程清单或跨租户淘汰控制权。

上限只约束**符合条件且留池的空进程**，不约束全部存活 PID、等待退出的进程、活跃容量、孤儿清理、内存或退出耗时。允许保留的备用进程可能长期存活。较小上限可能增加冷启动。不新增扫描器、强杀或自动释放安静绑定的行为。

## 验收计划与未决项

现有 `LocalPhysicalWorkerPoolTest` 覆盖共享、第 17 槽扩容、复用、显式 trim 与密钥轮换后重启。`RuntimeHarnessDrainTest` 覆盖空闲准入及回合与执行占用复核。保留这些基线，实施上线前补充以下验证：

- 未配置时验证两种模式仍可复用、配置档默认值不变。关闭池时无影响。拒绝负值。用 17 个并发槽占用两个进程，分别按两种顺序普通释放全部槽：`N = 0` 留零个，`N = 1` 留一个；验证复用不再启动进程，未超限时显式 trim 仍有效。
- 两个租户共享进程。释放一个后验证兄弟槽仍能服务，拒绝越权释放。按不同进程身份而非记录行计数。用同步屏障控制预留先后、并发末槽释放、trim 和关池，断言不重复减计数、不重复发送信号、摘除后不再分配。
- 注入回执丢失、回滚、`RETIRED` 写失败并发兄弟槽释放、旧端点复用、未知归属与重启。检查重试收敛、不误发信号、脱离池的末槽仅在安全时关闭，且不新增 SQL 或调度器。摘除和退出分别观测，测试采用有界等待，不用历史耗时作阈值。

启用上限后，注册尝试使此前的零槽证据失效。并发注销回执可能乱序：只采信同一注册代次内的零值，且须全部预留归零才行动。因此，交叠的注册可能使回收推迟到下次确认空闲；在此之前，自动淘汰和显式 trim 都不作用于该进程。写入中断留下的 `REGISTERED` 记录仅能在匹配的本地进程上恢复丢失的预留；重试已可见的 `RETIRED` 记录时，在保存成功后完成释放。

未决：考虑更改默认值前需在真实负载下反复测量冷启动与内存。还需确定如何在不暴露身份的情况下报告退出请求失败。
