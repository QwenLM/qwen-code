# EXTERNAL 文本暂存队列（A2）

[English](managed-external-text-queue.md) | [简体中文](managed-external-text-queue.zh-CN.md)

## 边界

[A1](managed-external-text-snapshot.zh-CN.md) 只在内存冻结单个引用。`claim` 批量领取排队输入，`startNext` 将非文本解释为普通附件，两者都不理解此格式。在 `ma_user_message` 分配序号，状态为 `external_held`，绝不设为 `queued`。仅暂存，不阻塞可执行 FIFO。调用方的普通输入、公开回执、预览、Hosted、UI 和唤醒均不变。启用前 A3 必须定义排序及授权后的结构化消费。

## 准入与恢复

`JdbcManagedUserMessageStore` 复用会话锁、32 条容量和命令键空间。摘要覆盖封闭引用及可信身份，不依赖实时正文。A1 在 SQL 外读取前先以不透明持有令牌占键，并发请求不得越过占位读取。持锁复核提交权限、模型、上下文和私有 EXTERNAL 作用域。显式快照、序号、版本及替换回执一起提交。关闭会话时撤销暂存项。重放检查权限及持久化身份与字节，不读取文件。行丢失或改变不视作新提交。

已知失败只清理本次占位。进程中断可能留下没有消息的命令栅栏，此时拒绝并等待人工核对，不自动过期或重发。提交回复丢失不能删除完成回执。

## 验收

在隔离 MySQL 8.4 上运行 `ExternalTextQueueMySqlIT`，模拟传输。检查同键并发、正文变化后新存储实例重放、拒绝、回滚、损坏、关闭撤销及不可领取。新实例验证 SQL 持久化，不代表 JVM 崩溃或真实 Worker 实测。
