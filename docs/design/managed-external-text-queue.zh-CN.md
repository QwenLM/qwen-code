# EXTERNAL 文本暂存队列（A2）

[English](managed-external-text-queue.md) | [简体中文](managed-external-text-queue.zh-CN.md)

## 边界

[A1](managed-external-text-snapshot.zh-CN.md) 只在内存冻结单个引用。`claim` 批量领取排队输入，`startNext` 将非文本解释为普通附件，两者都不理解此格式。在 `ma_user_message` 分配序号，状态为 `external_held`，绝不设为 `queued`。仅暂存，不阻塞可执行 FIFO。调用方的普通输入、公开回执、预览、Hosted、UI 和唤醒均不变。启用前 A3 必须定义排序及授权后的结构化消费。

## 准入与恢复

`JdbcManagedUserMessageStore` 复用会话锁、32 条容量和命令键空间。请求摘要覆盖封闭引用及可信身份。A1 在 SQL 外读取前先以不透明持有令牌占键，并发请求不得越过占位读取。持锁复核提交权限、模型、上下文和私有 EXTERNAL 作用域。快照、序号、版本及替换回执一起提交。

Broker 先锁定存储，再读取会话。为避免循环等待，占位、重放和最终准入都先获取 Broker 共用的租户 placement 锁，再锁定会话。等待租户锁超时会返回可重试的 HTTP 503 `tenant_guard_contended`。在 Worker 读取前释放这两把锁。

回执仍是包含 `ext:` 消息 ID 的 JSON 字符串。`input_json` 将原始序号 `sequence` 和格式不变的快照 `snapshot` 一起持久化。重放时复核权限，将原始序号与 `sequence_number` 比对，并校验身份与字节，不读取文件。序号缺失或不匹配时拒绝恢复，包括早期开发版本写入的无序号快照。关闭会话时将暂存项改为 `withdrawn`。`ext:` 前缀让暂存和已撤销的快照都不出现在公开回执和侧查询输入计数中。

已知失败只清理本次占位。进程中断可能留下没有消息的命令栅栏，此时拒绝并等待人工核对，不自动过期或重发。提交回复丢失不能删除完成回执。

## 验收

在隔离 MySQL 8.4 上运行 `ExternalTextQueueMySqlIT`，模拟传输。检查同键并发、正文变化后新存储实例重放、拒绝、回滚、损坏、关闭撤销及不可领取。让重放与 Broker 释放流程交错获取锁，预期两个事务都能完成且不发生死锁。仅改动序号也必须拒绝重放且不再次读取。新实例验证 SQL 持久化，不代表 JVM 崩溃或真实 Worker 实测。
