# Managed automation 连续投递

[English](managed-automation-continuous-dispatch.md) | [简体中文](managed-automation-continuous-dispatch.zh-CN.md)

- **状态：** T2–T3.2 已在本地 MySQL 8.4.6 和 JDK 21 上验证。
- **范围：** 非阻塞扫描、有界队列、可选分页、持久化交接和过载恢复。
- **非范围：** 自适应扫描间隔、全局硬配额、`next_fire_at` 改动和公共 API 改动。

## 1. 证据与边界

当前 Scanner 虽然使用有界 row pool，但会等待所有已提交的 row task 后才返回 `tick()`。这保留了同步契约，却让单线程 scheduled driver 等待最慢的 Harness 调用。如果全局删除 join，则会破坏现有 caller，并允许连续 scheduled scan 在 task 到达 `claim()` 前重复入队同一行。

因此 T2.1 分离调用契约：

- `tick(now)` 等待所有已接收的任务完成。线程池满时，调用方随后同步处理剩余规则并计入结果。线程池关闭导致的拒绝会在已接收任务结束后报告。
- scheduled `scan()` 只提交工作，立即返回。

## 2. 设计

`AutomationScanner` 维护一个进程内 in-flight key 集合，key 为 `tenant_id + NUL + schedule_id`。行在提交前进入集合，在 task 的 `finally` 中移除。该集合跨 scheduled scan 生效，因此运行中或排队中的 row 不会重复提交。同一 tick 内原有的 armed/firing 去重仍然保留。

生产环境的工作线程池使用有界队列。`scanner-queue-capacity` 默认为 100，开启自动化时必须为正数。定时扫描遇到满队列时，线程池会在 `claim()` 前拒绝任务。扫描器移除对应的在途标记并记录日志，该规则在下轮扫描时仍可被选中。

异步 row failure 由 row task 记录日志。同步 `tick()` 仍然通过既有 join 路径观察并聚合 failure。无论 claim、Harness 或 settle 如何失败，row task 都必须释放 in-flight key。

## 3. 可靠性不变量

1. `scan()` 未能提交的任务不会认领租约，也不会生成执行记录。
2. 排队 task 与运行 task 使用同一个 in-flight identity，固定延迟 scan 不会创建重复队列项。
3. In-flight 集合只是优化守卫；lease、Fence、Occurrence 唯一性和 Harness 幂等仍是正确性权威。
4. 进程重启会清空集合，持久化的 scan/firing 状态负责恢复。
5. 直接 `tick()` 保留现有同步返回、join、中断、failure 聚合和测试语义。
6. 关闭流程不主动中断正在运行的 row task；继续使用现有 executor 关闭策略。

## 4. 配置

增加 `qwen.managed-agent.automation.scanner-queue-capacity`，默认 100，以及 `scanner-pages-per-scan`，默认 1。队列设置是上限，不是并发设置；`scanner-threads` 仍控制活动 row worker 数量。取下一页时会排除本轮已经见过的 key，因此第二页不会重复 in-flight 行。默认仍只取一页；提高页数是显式的 backlog 排空选择。

扫描间隔仍为固定值。读满一页时可以在页数预算内继续查询。

### T3.1 持久化后交接

扫描时刻决定时间槽窗口的上界。投递开始和调用失败时分别重新读取时钟，确保排队和等待 Harness 答复的时间不会消耗重试退避时间。

对于单个定时时间槽，`AutomationScanner` 先记录准入后的 `firing` 决策、更新覆盖位置，再释放租约。`ManagedArtifactConfiguration` 提供独立的有界投递池，两个池分别使用相同的线程及队列上限。投递任务执行时重新认领，复用已有重试路径。交接被拒或进程重启后，记录仍可发现，不消耗重试次数。定时扫描先提交恢复任务再处理新任务，无需新增表或定时器。

遇到到期重试、多槽补跑或需要核对重叠状态时，由投递池按原顺序处理整条规则，让后续决策仍能看到前一次答复。直接 `tick()` 和手动运行保持同步。两池隔离不同规则的工作，不允许同一规则并发持有租约。验收要求阻塞一次投递不影响第二条规则落账，新扫描器能恢复被拒任务，测试中只投递一次。

### T3.2 积压保护

设 C 为工作线程数与队列容量之和。`JdbcAutomationLedgerStore` 按租户统计 `firing` 记录。所有未完成记录都计入租户的 2C 软阈值，分页前排除已饱和租户。全局预算为 2C，只计算已可投递的记录，每个租户最多计入 C。退避记录因此不会耗尽其他租户的预算，两个或更多繁忙租户仍可能耗尽共享容量。恢复只重试已有记录。仍有预算且存在新候选时，恢复最多占用投递容量的一半（向上取整，最多一页），否则可用整页。下一轮重新评估，不因限流而删除规则或推进未处理规则的覆盖位置。

这是共享软阈值，不是原子配额。多副本、已排队工作、手动运行和多槽补跑可能超出阈值。长期故障仍适用原有回看窗口和错过触发策略。日志记录待投递数、最老记录年龄、提交背压和从落账到尝试投递的时间。用真实 MySQL、暂停的投递执行器和新扫描器验证饱和及接管，不从该确定性故障测试推断吞吐。

### 评审补充

写入定时决策时校验租约和定义版本，并要求规则仍然有效、启用且未阻塞。旧版本答复不能把重新启用边界及之前的时间槽重新绑定到新版本。手动运行保留独立准入规则。每个扫描器记住上一页最后访问的到期键（时间、规则、租户），后续从该键之后继续，到末尾后回绕。内存游标不是覆盖位置，被拒的任务仍可重试。MySQL 测试分别测量积压分组统计与候选发现成本。

本地 MySQL 8.4.6（READ-COMMITTED）每档预热后采样五次。100、1,000、10,000 个租户的 JDBC 分组读取中位耗时分别为 4.05、48.66、543.65 ms（每租户十条未完成记录，一半退避）。单独查询十万条定义的到期首页中位耗时为 3.62 ms。每个副本都会重复统计；两项独立测量不代表端到端延迟。增加副本或提高扫描频率前，应先评估聚合成本。

## 5. 测试

`ManagedAutomationCapacityMySqlIT` 固定时钟并暂停投递。配置一个工作线程、一个队列位置时，四条决策待投递，两条规则保持可扫描。释放部分任务后，恢复和新准入均有进展。同一 JVM 内两个扫描器读到相同的空积压快照时，每个节点配置四线程、八个队列位置，软阈值 24，实际积压达 48，阻塞 20 轮保持 48。接管后重放迟到的回调，100 条规则仍各投递一次。该峰值是本次实测值，不是集群上限。

`HostedAutomationSpringCrashIT` 另行运行真实 Spring 和 Harness 进程。覆盖位置故障注入现在只在决策落账后拦截带时间提示的写入。在此时或 Harness 答复到达前杀掉 Spring，再重启，每个受测时间槽都只有一条已提交的运行记录和一次已接收输入。租约接管测试先等待旧写入方尝试释放租约，再放行新写入方，最后等待执行记录进入 `fired` 状态且投递租约已释放。

定向覆盖：

- row fire 被阻塞时 scheduled `scan()` 仍立即返回；
- 两次 scheduled scan 之间的 in-flight 去重；
- 队列拒绝后释放 key，后续 scan 能重试；
- 异步 task failure 后释放 key；
- 直接 `tick()` 继续等待所有 row，并保留 failure/interrupt 语义；
- 生产 executor 队列容量和正值配置校验。

## 6. 验收标准

- 被阻塞的 Harness 调用不占住 `managedAutomationScheduler` 线程。
- 首个 task 运行或排队期间，同一 schedule 不会重复入队。
- 队列满只产生背压，不产生 claim、Occurrence 或静默丢失；下一轮 scan 可以重试。
- 现有同步 Scanner、recovery、schema 和 automation 测试继续通过。
- 不引入外部依赖、schema 字段、公共路由或公共 API。
