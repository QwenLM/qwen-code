# Inbox PR Flash 预算

[English](inbox-pr-flash-budget.md) | [简体中文](inbox-pr-flash-budget.zh-CN.md)

## 范围

Serve 需要为每次评审限定模型和耗用。本切片仅提供独立 Unix 套接字监听器，不接入 daemon。调用方提供私有目录、未使用的记录路径和可信 HTTPS 端点。

## 设计决策

- `github-pr-flash.ts`：`listenPrFlash` 仅接受 `POST /v1/chat/completions` 上的指定模型，拒绝替代路由，要求流式响应返回用量。成功响应原样透传。只有在连接探测确认无活跃监听者后才清理残留 `model.sock`；活跃占用仍被拒绝。每个获准请求有期限（`requestTimeoutMs`，默认 `300000` ms）；到期会中止上游请求并销毁客户端响应。
- `github-pr-usage.ts`：一次只放行一个请求。计入 JSON 用量或最后一个 SSE 用量帧，不累加中间值；空用量帧和超长 SSE 行不会抹掉先前已计量的帧。缓存命中优先读取嵌套 `prompt_tokens_details.cached_tokens`，缺失时回退顶层 `cached_tokens`。独占创建 `0600` 私有 JSONL 文件，追加计数、限额与耗时，不记录内容或凭据。
- 总量未知或达到限额时，下次请求返回 429 并回调原因。并发请求返回 429 但不触发该回调。单次响应可能超过剩余 token 额度。
- 上游非 2xx 响应会释放名额，追加一条单次 token 字段为 null、累计值不变的拒绝记录，并返回不含响应体的上游状态。它不会把用量标为未知或阻止重试；请求限额仍计入该次尝试。
- 用量写入失败时，为运维输出包含文件系统错误的告警，立即且仅一次通知 `usage_unknown` 以停止租约，并永久拒绝后续请求。只有记录成功才正常结束 HTTP 响应；写失败时若尚未发送响应头则返回空体 502，否则中断响应，不暴露文件系统错误。

## 验收

在 Serve 包运行模拟 fetch 的 `github-pr-flash.test.ts`，验证模型锁定与 `stream_options` 结构合并、两种顺序的跨块及超长 SSE 行、空用量帧、顶层 cached tokens、JSON 汇总、上游拒绝、用量缺失或中止、超时背压、两类限额、并发拒绝、残留 socket 恢复与活跃占用拒绝，以及私有文件创建不覆盖和写失败告警。
