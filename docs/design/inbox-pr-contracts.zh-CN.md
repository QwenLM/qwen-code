# 收件箱 GitHub PR 契约

[English](inbox-pr-contracts.md) | [简体中文](inbox-pr-contracts.zh-CN.md)

## 范围

现有 PR 注意力记录描述会话而非投递。新增仅限运营方设置的 `serve.eventInbox.githubPrTasks`，与收件箱模型设置相互独立。任务和两种动作（`review`、`verify-pr`）默认关闭。声明可选的模型服务 ID、仓库到工作区的映射、并发数 1–16（默认 1），队列策略仅支持 `latest-head-wins`。不接入采集、调度或执行。

## 快照与验证

`pr_push`、`pr_closed`、`pr_reopened` 必须携带投递 ID、仓库、PR 编号、头提交 SHA、匹配的工作区和动作，无需工作会话。仓库拼写先统一转小写并移除 `www.`、URL 协议、尾部斜杠和 `.git`，再派生 `host/owner/repo#number:action`，让投递和头提交变化不改变任务身份。拒绝错放的载荷以及携带工作会话的 PR 记录。这些运营任务事件不得进入 Inbox Agent 的分诊候选。验证配置边界和生成的 schema，再验证快照往返保留可见性、已发布编号和历史。既有注意力与 Agent 事件规则不变。
