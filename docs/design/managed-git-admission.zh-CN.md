# Managed Git 准入与回执归属

[English](managed-git-admission.md) | [简体中文](managed-git-admission.zh-CN.md)

## 当前边界

`WorkspaceGitJournal.admit` 限制操作种类，但 `move` 和 `verifyStop` 还会消费持久化记录。非 Clone 记录不一定属于检出区写入。状态推进和证明校验复用现有 `WRITE` 集合与 `cloneJob()`。其他记录仍可按租户和操作者读取，不执行副作用、不结算、不重试。`cloneCancel` 已是终态。不改表结构或 API。

## G6 待接线（未启用）

- **C1**：在 `ManagedWorkspaceGitConfiguration` 接入已认证调用方的显式提交与对账。不得复用索引或 Clone 授权。可撤销授权绑定租户、操作者、LOCAL 工作区、目录、修订、物理身份、操作、源地址、完整引用、HEAD 和请求 ID。同一事务获取 `WorkspaceGitFence` 并写入含执行 ID 的运行中意图。仅插入成功者可在复核授权后派发。意图变化拒绝，重放只读状态。
- **C2**：提供固定配置、限制命令资源、不继承凭据且出口受控的一次性隔离域。只抓取一个分支；拉取只允许快进到已核实的尖端。每次写入时复核。不得回退到 Shell 或 EXTERNAL。
- **C3**：干净工作区切换分支和设置上游的授权与推送显式确认分离。绑定配置、跟踪状态、目标和旧尖端。要求接收端原子比较，只创建或快进一个引用。未知不等于不存在。
- **C4**：要求已验证的成功推送回执，另行确认会话、基线和标题。每次推送只预留一次。核对所有者、工作区代次、存储、目录和实时引用。在会话锁下将匹配的仓库、PR URL、头部 SHA 和基线证据与 `ManagedSessionPrStore` 绑定一起提交。

## 验收

`WorkspaceGitJournalTest` 和 `WorkspaceGitJournalMySqlIT` 必须对不归属的操作拒绝即使匹配的检出区证明，并保留原记录。G6 还需离线丢响应与重启测试：不重发、回执无秘密，显式对账验证永久停止、绑定本次执行的结果摘要和最新观测前不释放。结算与释放必须原子完成。启用前要求 MySQL 8.4 与隔离执行器证据。
