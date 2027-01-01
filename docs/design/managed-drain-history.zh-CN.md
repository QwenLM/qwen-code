# S5.3：排空重试前后的工具历史

[English](managed-drain-history.md) | [简体中文](managed-drain-history.zh-CN.md)

## 缺口与范围

两个回执测试原先都在重试清理前清空事件日志，且未回读已结算的工具结果。仅增强这两个合成 H2 用例，不测试 Harness 挂接、Writer 交接或 Provider 证据过期，不改变生产行为。

## 回归与验收

运行 `RuntimeExternalWorkspaceDrainTest#restartWithCommittedReceiptMakesNoWorkerCallsAndRetriesOnlyCleanup+restartLostWithCommittedReceiptDrainsPastTheStaleSessionAndReleases`。在排空前、停止回执已提交但清理失败后、LOST 用例标记绑定后及重试后，按 ID 回读绑定和会话，按幂等键回读执行记录。原租户、工作区、会话和绑定代际必须始终关联同一成功调用，版本、结算时间和结果不变。

普通重试在关闭 Broker 前推进时钟 30 秒，LOST 分支在申请操作权前推进 120 秒。原停止回执及其时间戳必须保留。全程获取会话、执行工具和停止各一次。仅清理重试，清理完成后 Provider 仅在 RELEASED 状态下移除一次原放置记录。本用例不证明 MySQL 持久性、进程恢复或真实文件系统效果。
