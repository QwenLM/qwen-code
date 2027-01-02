# A3：LOCAL 委派续接与等待

[English](2027-01-01-a3-local-delegation.md) | [简体中文](2027-01-01-a3-local-delegation.zh-CN.md)

## 范围与契约

[A2](2027-01-01-a2-local-delegation.zh-CN.md) 可创建隔离会话但拒绝续接。沿用默认关闭开关，Hosted `create_sub_session` 接受当前 `workspace`、已挂接的 `sessionId`、`prompt` 和可选 `completion`（默认 `first-turn` 或 `sent`）。禁止名称、隔离参数和回落。复用封闭 `followUp` 信封、轮次回执及 `sent` 成功持久通知。不增加 ACP 接口，不改跨区行为，不提供 HEAD 证据（A4）。

## 准入与观察

Hosted 检查自身日志。`SessionDelegationService` 在查询目标策略前检查原始创建账本。`JdbcSessionDelegationStore` 在锁内复核归属、LOCAL 项目、READY 检出绑定和 A1 策略，再准入轮次并登记回执。普通提交路径验证检出身份。拒绝自身、嵌套、私有和缺失的目标。

`wait_sub_sessions` 接收单个不透明 `taskId` 和可选 `timeoutMs`（0–60000，默认 30000）。每次轮询复核 Hosted 权限和当前父会话的本区日志。未知与禁止任务不可区分。仅返回已记录状态，超时增加 `timedOut: true`。不派发、不取消、不消费通知。服务端授权变更需刷新 Hosted 策略才能影响日志读取。

审批预览显示任务 ID 和传入的超时时间。父会话在开始轮询等待时让出 Harness 执行名额，使只有一个名额时子任务也能运行。所有退出路径都恢复计数。快照查询和立即返回的结果继续占用原名额。

## 验收

验证重载、超时、结算、拒绝、重放及多轮共用同一独立检出。真实 Hosted 恢复与 MySQL 8.4 事务测试仍是集成门禁。
