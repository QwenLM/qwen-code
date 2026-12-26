# Managed Web Shell Action 批量查询

[English](managed-action-query-batch.md) | [简体中文](managed-action-query-batch.zh-CN.md)

## 范围

总览需要完整待办。侧栏标志不能证明为空、给出数量或描述子会话。D2a 只减少 HTTP 往返，修改 Web Shell API、OpenAPI 和生成类型，不改 SQL、Legacy、客户端或决策。D2b 可将最多 50 个合格会话分成五次首屏请求；数据库仍逐目标查询。串行处理限制并发，但可能增加尾延迟。

## 契约

仅当 `capabilities.actionQueryBatch` 和 `actions` 均为真时使用 `POST /api/agent/web-shell/v1/actions/query-batch`。旧客户端保留 `/actions/query`；能力缺失也走原路由。传入 1–10 个不同的 `targets`（各含 `sessionId`，可选 `includeChildren` 和 `cursor`）及可选公共 `limit`，范围 1–20，默认 20。结果按序回显 `sessionId`，携带 `page` 或 `error`。每项紧凑 UTF-8 JSON 上限 256 KiB（整体低于 3 MiB）；`page_too_large` 需缩小页或使用单目标路由，不得截断。

`ManagedActionController` 在相同租户和身份下逐目标调用 `listWebShell`。保留 v1 直接子会话、真实 Action 会话 ID、包括预读行在内的逐会话读权限、授权信息、requested 状态和过期时间戳。继续由客户端过滤过期项。只对未完成页面按原作用域携带各自的不透明游标续查。不提供跨目标快照或缓存，变化后重新刷新。

批结构错误在读取前拒绝。不存在和不可读均返回 `session_not_found`；无效游标和不支持聚合保留错误码。不得暴露异常详情或将失败当空页。鉴权失败、取消和意外基础设施故障中止整批。D2b 应保留告警，不重试鉴权失败或取消。

## 验收

使用隔离 H2 和签名回环 HTTP 对照旧接口，覆盖混合分页、子会话归属与撤权、过期记录、不同身份和租户、目标缺失与游标错误。检查未签名拒绝、边界、契约漂移及生成类型。浏览器请求数和耗时在 D2b 单独度量。
