# Inbox PR Flash 预算

[English](inbox-pr-flash-budget.md) | [简体中文](inbox-pr-flash-budget.zh-CN.md)

## 范围

Serve 需要为每次评审限定模型和耗用。本切片仅提供独立 Unix 套接字监听器，不接入 daemon。调用方提供私有目录、未使用的记录路径和可信 HTTPS 端点。

## 设计决策

- `github-pr-flash.ts`：`listenPrFlash` 仅接受 `POST /v1/chat/completions` 上的指定模型，拒绝替代路由，要求流式响应返回用量。响应原样透传。
- `github-pr-usage.ts`：一次只放行一个请求。计入 JSON 用量或最后一个 SSE 用量帧，不累加中间值。独占创建 `0600` 私有 JSONL 文件，追加计数、限额与耗时，不记录内容或凭据。
- 总量未知或达到限额时，下次请求返回 429 并回调原因。并发请求返回 429 但不触发该回调。单次响应可能超过剩余 token 额度。
- 用量写入失败时，立即且仅一次通知 `usage_unknown` 以停止租约，并永久拒绝后续请求。只有记录成功才正常结束 HTTP 响应；写失败时若尚未发送响应头则返回空体 502，否则中断响应，不暴露文件系统错误。

## 验收

在 Serve 包运行模拟 fetch 的 `github-pr-flash.test.ts`，验证模型锁定、跨块及超长 SSE 行、JSON 汇总、用量缺失或中止、两类限额、并发拒绝和私有文件创建不覆盖。
