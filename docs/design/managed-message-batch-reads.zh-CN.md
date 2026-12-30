# Managed Session 资源批量读取

[English](managed-message-batch-reads.md) | [简体中文](managed-message-batch-reads.zh-CN.md)

## 问题

1,500 个 Session 的 Hosted 压测中，512 MiB 缓存减少了跨 Turn 的历史重读。HTTP 接纳到模型请求之间，成功 Turn 仍有中位 6 次资源请求。当时 Java Store 的每次单读都需要执行 writer 校验、获取阻止回收的读租约并更新验证记录。

## 设计

- Live Harness 投影把连续的内联 `managed-message` 正文引用组成批次，每批最多 32 条。缓存命中留在进程内处理。Journal 顺序、分支检查点、上下文压缩记录和分块消息重组保留现有语义。
- Harness 进程内的 Session 默认共享 256 MiB 消息正文缓存预算。部署时可在启动 Harness 前设置 `QWEN_HOSTED_HARNESS_MESSAGE_BODY_CACHE_MIB`，单位为 MiB，接受正整数。
- 每个 Turn 都会按顺序读取所属 Session 的全部消息正文。如果只按最久未使用来淘汰，合计超出预算的多个 Session 会互相挤掉对方接下来要读的正文，使每个 Turn 都从 Store 重新读取整份历史。因此，预算用满后，只有五分钟内没有被读取过的 Session 才会让出正文，否则不保留新正文。这类正文随后由该 Session 自己的已校验资源缓存提供。历史长度超过这个缓存时，从 Store 读回的消息不会挤掉其他消息，之后的 Turn 只需读取放不下的那部分。
- `POST /internal/managed-session-store/v1/sessions/{sessionId}/resources:read-batch` 接收一个 `workspaceId` 和有序的唯一 `resourceIds` 列表。Store 复用单读的凭证和有效 writer 校验，批量读取指定范围的记录，并逐项校验资源。响应按请求顺序返回，沿用现有资源字段及 Base64 字节。
- 加载使用工作区的 Session 时，会读取历史引用的每一个资源。因此，Harness 也会把同一时刻发出的其他资源读取合并成批次，每批最多 32 条，让 Store 读取 32 个小资源与读取一个一样，只执行五条查询。超过 64 KiB 的资源仍单独读取。工具结果记录也单独读取，因为 Shell 的结果记录可能是外部对象。每次读取都保留各自的结果：如果一批因为某个资源缺失或损坏而失败，Harness 会逐条重读这一批。Store 以不受支持为由拒绝这类批次后，Harness 在该 Session 内不再合并这些读取。
- 每批原始数据最多 2 MiB。该接口处理任意类型、单条不超过 64 KiB 的内联资源。旧版 Store 仅处理 `managed-message` 资源。接口不可用或批次明确不受支持时，Harness 回退到单读。授权、资源缺失及完整性错误照常报错。Harness 逐项校验返回的身份、类型、schema、长度和哈希。
- Harness 读取内联资源时，无论单读还是批读，都不获取读租约，也不更新 `last_verified_at`（#19315）。每条记录都随完整正文一起返回，回收不会让读取中断。Store 在读取之后再次确认 Session 未退役。两个接口都拒绝在调用方的事务中运行，所以没有调用方依赖租约附带的锁。外部对象的读取仍持有租约，Java 自身的资源读取也是如此。
- 使用 Druid 现有的 JMX 计数器采集等待次数、累计等待时间和取连接次数，分别报告连接等待、Turn 耗时和 Store HTTP 耗时。对照中的 writer 续租行为一致。

## 验证

验证有序回放、请求和响应限额、旧版 Store 兼容性，以及拒绝过期或越界的 writer。使用真实 MySQL 走通批读，对比相同会话数据下的每轮资源请求数、连接池等待及模型启动延迟。
