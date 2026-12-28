# Inbox Agent 第一阶段：任务日志（S3）

[English](inbox-agent-phase1-s3.md) | [简体中文](inbox-agent-phase1-s3.zh-CN.md)

## 缺口与范围

事件快照无法证明工作是否已接纳。在 `serve/inbox/case-store.ts` 实现 [S0](inbox-agent-phase1.zh-CN.md) 任务契约，在 `serve/routes/inbox-agent-cases.ts` 提供三个进程全局处理器。由 V1 注册，本片不改 SDK、执行器或服务器。

## 持久化与归属

每个 daemon 独占一个注入的私有文件。S2 提供已核实的工作区与仓库/PR 或会话/轮次身份、不透明版本及脱敏摘要，不传转录或凭据。即使任务结束也忽略已见版本对；执行仅引用各信号当前版本。归属缺失或冲突由上游交人判断。单写者同步串行变更：同目录 0600 文件刷盘后重命名，再发布。状态不可读时关闭接纳。快照大小和写入成本随历史增长，本片不处理清理和多进程写入。

## 接纳与恢复

检查实时可见性、设置修订号、任务修订号和提案 id。批准登记新的 ready 修订号并要求当前设置修订号，过期批准会被拒绝。核验可见性与任务修订号后，即使设置已变更或规划失败使任务在没有决定的情况下等待，仍可取消或显式重试；存在未确认投递时拒绝重试。重定向需要合格会话并重新规划。S6 持锁核验策略、证据和目标后登记意图。只有首次登记允许发送。执行中新证据要求复核，不再次派发。重启将中断的分析退回 pending，缺回执则隔离等待对账。回执绑定跟踪，不代表完成。仅当前验收能关闭执行中的工作。取消停止调度，不终止会话。

## 接线

`createInboxCaseStore({file, visible, settingsRevision, canRedirect})` 要求同步实时检查。将单例与 `strictGate`、`runtimeToken` 传给 `registerInboxAgentCaseRoutes`。`ingest` 使用 `source: {repository: 'github.com/owner/repo', pr: 7}` 或 `{sessionId, turnId}`。轮次归属不明返回 409 时保留等待对账，写失败不能确认接收。`analyze` 与 `propose` 后用当前 ready 修订号和决策 id 调用 `reserve`。重复键返回 `fresh: false`。投递不明调用 `uncertain`，有持久证据则调用 `acknowledge`（派发和恢复会话要求 `turnId`）。每个任务只创建绑定一次，之后须重新决策。`journal` 为私有接口；`recordUndo` 记录已确认的归档恢复，不发起撤销。拒绝或延后的提案可纠正或取消，不可批准。

## 验收

用临时文件和隔离 HTTP 测试，验证同 PR 合并、跨仓隔离、终态重放、设置过期与双端竞态、过期批准拒绝与取消/重试恢复（含无决定的等待任务）、未确认投递时禁止重试、撤销可见性、写失败不发布、回执落盘前后重启不重复接纳。V1 须提供实时授权，自动执行前 S6 须证明下游回执。
