# 收件箱 PR 评审守护进程

[English](inbox-pr-daemon.md) | [简体中文](inbox-pr-daemon.zh-CN.md)

## 启用与归属

仅运营方配置层可开启 `serve.eventInbox.githubPrTasks`。只接受 `review`，仓库映射使用 `github.com/owner/repo`。托管 harness、频道禁用及执行沙箱模式不启用。全局 Qwen 目录的 `github-pr-operator.json` 必须是当前用户所有且仅所有者可访问的普通文件。不得从仓库读取密钥。

## 流程与验收

在通用 webhook 和 JSON 解析前挂载原始签名 `POST /channels/github/webhooks/pull_request`。配置的评审模型不在运营方 flash 目录中时拒绝启动。冷、热 webhook 门控都应用预鉴权 mutation 限流。投递时、派发前及每 60 秒对排队或运行中的 PR 以及 `blocked`/`guard` 行使用 `gh pr view` 核对；临时核对失败按有界退避重试，`blocked`/`guard` 行在 60 秒对账仍读到同 head 处于 open 时回到排队，而关闭或合并会永久取消它且绝不复活。调度器维护 `github-pr-tasks.json`，Docker 在 `github-pr-usage/` 计量。仅当会话归属有效、可信代次仍为当前、PR 仍打开且头提交匹配时，才以 `0600` 独占创建已校验的 `github-pr-reports/<sessionId>.json`。关闭时停止轮询、中止读取并等待工作任务退出。使用临时目录、本地签名请求、模拟上游和私有 Docker 验证。不发布，不接查询或设置 API、SDK、UI。
