# Inbox PR Flash 预算

[English](inbox-pr-flash-budget.md) | [简体中文](inbox-pr-flash-budget.zh-CN.md)

## 范围

Serve 需要为每次评审限定模型和耗用。本切片仅提供独立 Unix 套接字监听器，不接入 daemon。调用方提供私有目录、未使用的记录路径和可信 HTTPS 端点。

## 设计决策

- `github-pr-flash.ts`：`listenPrFlash` 仅接受 `POST /v1/chat/completions` 上的指定模型，并按显式顶层 Chat Completions 请求字段白名单转发；未知或路由字段一律 403。成功响应原样透传并保留上游 content-type；计量模式跟随该 content-type，缺失时回退客户端 `stream` 标志。每个获准请求有期限（`requestTimeoutMs`，默认 `300000` ms；无效值回退默认），请求体另有独立上限和 408/销毁守卫；监听器显式设置 headers 与 request 超时。
- socket 发布使用独占启动锁、每次启动私有的 socket 目标与相对 `model.sock` 符号链接；仅在探测确认无活跃监听者后才清理残留 socket，并发启动只有一个胜者，超过保守 Unix 上限的路径会被拒绝，`stop()` 只清理自己的链接与目标。`maxConnections` 为 256，让并发拒绝仍由预算门禁处理。
- `github-pr-usage.ts`：一次只放行一个请求。计入 JSON 用量或最后一个 SSE 用量帧，不累加中间值，并将不完整帧合并进先前完整帧；空用量帧和超长 SSE 行不会抹掉先前已计量的帧，中止时仅在存在未完成行时丢弃。单字段未上报时每请求列保持 null，一旦上报过，后续缺失按 0 累计；未上报的 `cached_tokens` 保持 null，已上报值按 `prompt_tokens` 裁剪。独占创建 `0600` 私有 JSONL 文件，追加计数、限额与耗时，不记录内容或凭据。
- 总量未知或达到限额时，下次请求返回 429 并回调原因。并发请求返回 429 但不触发该回调。单次响应可能超过剩余 token 额度。
- 上游非 2xx 响应或无响应体的 2xx 响应会释放名额，追加一条单次 token 字段为 null、累计值不变的拒绝记录，并返回不含响应体的上游状态（无响应体时返回 502）。它不会把用量标为未知或阻止重试；请求限额仍计入该次尝试。
- 用量写入失败时，为运维输出包含文件系统错误的告警，立即且仅一次通知 `usage_unknown` 以停止租约，并永久拒绝后续请求。只有记录成功才正常结束 HTTP 响应；写失败时若尚未发送响应头则返回空体 502，否则中断响应，不暴露文件系统错误。

## 验收

在 Serve 包运行模拟 fetch 的 `github-pr-flash.test.ts` 与 `github-pr-flash.r2.test.ts`，验证白名单路由拒绝与端点/请求头断言、模型锁定与 `stream_options` 结构合并、两种顺序的跨块及超长 SSE 行、空用量帧、部分帧合并与累计列、`cached_tokens` 裁剪/回退、JSON 汇总、上游拒绝与无体拒绝、用量缺失或中止、超时校验/背压/请求体守卫、两类限额、并发连接、残留 socket 恢复与并发单胜出启动、超长路径拒绝、后继 socket 安全的 stop，以及私有文件创建不覆盖和写失败告警。
