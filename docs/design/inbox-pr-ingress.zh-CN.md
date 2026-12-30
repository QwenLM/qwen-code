# Inbox GitHub PR 入口

[English](inbox-pr-ingress.md) | [简体中文](inbox-pr-ingress.zh-CN.md)

## 边界

Wave 1 定义了任务，但没有可信观测入口。未挂载的 `routes/inbox-github-pr.ts` 仅接受不超过 1 MiB 的未压缩 JSON，解析前对原始字节做 HMAC-SHA256 验签。`inbox/github-pr-ingress.ts` 校验投递 UUID、事件动作、目标仓库、PR 编号、状态和 SHA。只投影 `kind`、`deliveryId`、`repository`、`prNumber` 和 `headSha`，不由发送方指定工作区或任务动作。不接入 daemon，不启动自动任务。

## 对账与验证

`inbox/github-pr-reconcile.ts` 检查仓库白名单，为 webhook 和轮询候选读取权威状态。投递 ID 不在签名范围内，4096 项投递缓存仅合并重试。独立的 4096 项 PR 缓存抑制状态和 SHA 均未变化的观测，但重开后收到的推送除外。被拒的 webhook 会拦截指向其他 head 的旧读取，不会吞掉匹配的推送，也不能推翻已接纳的较新关闭或 head。显式重开和轮询发现的重开只解除关闭。新推送经权威确认开放且 SHA 匹配后，即使重启也会入队该 head：调度器先检查投递重放，再解除关闭，与入队一起持久化。合并仍为终态。两个缓存重启后均失效，持久防重放由下游负责。用 Supertest 和注入的读取函数验证：错误签名和超限请求在读取前拒绝，接纳失败可重试，忽略迟到的开放状态，关闭或合并无需等待推送，关闭后即使 SHA 相同也发出 `pr_reopened`。
