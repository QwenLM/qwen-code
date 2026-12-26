# Managed Web Shell Action 批量查询

[English](managed-action-query-batch.md) | [简体中文](managed-action-query-batch.zh-CN.md)

## 范围

总览需要完整待办。侧栏标志不能证明为空、给出数量或描述子会话。D2a 只减少 HTTP 往返，修改 Web Shell API、OpenAPI 和生成类型，不改 SQL、Legacy、客户端或决策。D2b 可将最多 50 个合格会话分成五次首屏请求；数据库仍逐目标查询。串行处理限制并发，但可能增加尾延迟。

## 契约

仅当 `capabilities.actionQueryBatch` 和 `actions` 均为真时使用 `POST /api/agent/web-shell/v1/actions/query-batch`。旧客户端保留 `/actions/query`；能力缺失也走原路由。传入 1–10 个不同的 `targets`（各含 `sessionId`，可选 `includeChildren` 和 `cursor`）及可选公共 `limit`，范围 1–20，默认 20。结果按序回显 `sessionId`，携带 `page` 或 `error`。每项紧凑 UTF-8 JSON 上限 256 KiB（整体低于 3 MiB）；`page_too_large` 需缩小页或使用单目标路由，不得截断。

`ManagedActionController` 在相同租户和身份下逐目标调用 `listWebShell`。保留 v1 直接子会话、真实 Action 会话 ID、包括预读行在内的逐会话读权限、授权信息、requested 状态和过期时间戳。继续由客户端过滤过期项。只对未完成页面按原作用域携带各自的不透明游标续查。不提供跨目标快照或缓存，变化后重新刷新。

批结构错误在读取前拒绝。不存在和不可读均返回 `session_not_found`；无效游标和不支持聚合保留错误码。不得暴露异常详情或将失败当空页。鉴权失败、取消和意外基础设施故障中止整批。D2b 应保留告警，不重试鉴权失败或取消。

## D2b：总览读取

Java Web Shell 客户端按生成契约发送请求。Provider 暴露可选批读方法；Fleet adapter 在同一并发上限内调度双能力目标（每组最多 10 个）及其他已开启 Action 的单目标。SQL、Legacy、聊天和侧栏不变。状态仅在同一 Provider 的一次刷新内使用。

消费页面前按序核对身份。各目标独立维护范围、游标历史和去重后的 Action，每次取 20 条。仅 `page_too_large` 可让该目标从当前游标起在本次刷新剩余页改走串行单查。仅发布完整目标，失败告警，传播取消，不重试鉴权错误。沿用过期、归属和排序逻辑。

对照新旧 HTTP 流量和 Chromium 界面，覆盖 50 个单页会话（Action 请求 50 → 5）、分页、清除、权限和取消。单独度量延迟：请求减少不代表耗时必然下降。

## 验收

使用隔离 H2 和签名回环 HTTP 对照旧接口，覆盖混合分页、子会话归属与撤权、过期记录、不同身份和租户、目标缺失与游标错误。检查未签名拒绝、边界、契约漂移及生成类型。浏览器请求数和耗时在 D2b 单独度量。
