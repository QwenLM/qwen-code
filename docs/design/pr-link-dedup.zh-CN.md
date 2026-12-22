# GitHub CI 私有投递

[English](pr-link-dedup.md) | [简体中文](pr-link-dedup.zh-CN.md)

## 问题

GitHub 适配器按消息标识绑定评论。PR Watch 按提交和检测时间标识失败跃迁。同一次失败可能触发两轮。系统已过滤未点名的 GitHub App 公告，但使用 PAT 的账号仍可按用户身份发公告。

## 决策

保留现有目标选择、watch 过滤、角色模板和私有重试路径。GitHub 适配器在发送者和路由检查通过后，只识别明确配置的 `trustedCiBotLogin` 账号发布的单条标准 Patrol v5 公告。该配置不授予访问权限。保留点名、混合批次、普通评论和无法确认的公告。匹配的私有公告不得回退到公开回复。

PR Watch 观测路径仅在验证出单个 GitHub Actions 失败时写入 `pending[].ciFailure`。字段为已验证的 `endpoint`（主机及非默认端口）、`headSha`、`runId`、`runAttempt`、`workflowName` 和 `checkName`。名称、时间或当前提交都不能证明事件身份。`parseGhPrView` 仅在状态汇总没有被丢弃的畸形条目、且最新条目中恰有一个失败项，并且该项为已完成、同协议、同主机、同仓库的 Actions `CheckRun`（具备非空 `workflowName`、非空 `name`、40 位十六进制 `headRefOid` 与安全正整数 `runId`、`jobId`）时提取 `singleActionsFailure` 候选。仅当未改名同主机 PR 出现新的已订阅 `ci_failure` 边沿时，观测路径在写锁外执行一次有界 `gh api repos/<owner>/<repo>/actions/jobs/<jobId>` 查询（遵守 `AbortSignal`、轮询截止时间与共享限流作用域），逐项核对 `id`、`run_id`、正整数 `run_attempt`、`head_sha`、`status`、`conclusion`、`name`、`workflow_name`、`html_url` 以及可选的 `url`/`run_url`，绝不猜测或默认 `runAttempt`。多失败汇总、非 Actions 检查、仓库改名、字段缺失或不匹配、或查询失败均省略 `pending[].ciFailure`，且不阻塞观测、不计入 `viewFailures`、不改动 P2 生命周期更新。

端点缺失或与接收者 URL 的端点不一致时，保留原跃迁键。仅将 `www.github.com` 视为 `github.com` 的别名。端点一致时，在线和恢复投递均使用与适配器相同的准入键，包含上述字段、主机、仓库、PR 和实际角色。会话所有者把回执限定在自己的工作区。队列结算保留原跃迁键，并保持 `ciFired` 按提交仅触发一次。不改调度或界面。

## 限制和验证

以首次成功准入的消息及其角色指令为准。同步回执检查覆盖两种到达顺序及处理中的重试。入队失败不得消耗键。回执保存在进程内（每个作用域 128 条，最多 1024 个作用域）。同一会话的私有 CI 回执与普通回执分开存放。Channel 游标和 Watch 投递历史仍负责各自的持久化重试。重启、淘汰或目标变更时，宁可重复投递也不丢事件。不保证跨进程恰好一次。

使用模拟上游 API 且不注入 `pending`，以真实的非 1 `runAttempt` 按两种到达顺序（`watch-first` 与 `worker-first`）回放，验证每个匹配会话和角色仅入队一次。验证同一运行的不同 `runAttempt` 以及多失败模糊视图各自独立投递、不误吞任一来源。检查拒绝、点名、身份缺失和零公开写入。
