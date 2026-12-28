# S5.3：排空重试前后的工具历史

[English](managed-drain-history.md) | [简体中文](managed-drain-history.zh-CN.md)

## 缺口与范围

已有回执测试检查 Broker 重启后的清理行为，但清空了事件日志，且未回读已结算的工具结果。仅增强这一合成 H2 用例，不测试 Harness 挂接、Writer 交接或 Provider 证据过期，不改变生产行为。

## 回归与验收

运行 `RuntimeExternalWorkspaceDrainTest#restartWithCommittedReceiptMakesNoWorkerCallsAndRetriesOnlyCleanup`。在排空前、停止回执已提交但清理失败后、重建 Broker 并重试后三个时点，按 ID 回读绑定和会话，按幂等键回读执行记录。租户、工作区、Harness 和 Runtime 会话 ID、绑定 ID 与代际必须始终关联同一成功调用、引用和结果。

保留完整事件日志：模拟传输层只执行一次，模拟 Provider 只停止一次。仅清理重试。回执必须匹配原绑定，且在绑定和会话释放后保留。本用例不证明 MySQL 持久性、进程恢复或真实文件系统效果。
