# Managed Agent 请求身份契约

[English](2026-12-26-managed-identity-contract.md) | [简体中文](2026-12-26-managed-identity-contract.zh-CN.md)

## S2.1 范围

建立租户上下文不等于授予用户权限。本片只记录既有行为并扩展 `TenantContextFilterTest`，不改变认证配置、公开协议、工作区授权、全局角色或 Harness 行为。

## 主体责任

- **租户：** 对 `TenantContextFilter` 处理的请求，可信上游提供 `X-Qwen-Tenant-Id`。过滤器先检查其格式（400 `invalid_tenant`）。该请求头选择租户范围，不认证发送方。允许匿名 actor 的租户级操作可以在没有用户身份时继续。
- **用户：** 可信适配器提供 `AuthenticatedTenantActor`。其 `tenantId()` 必须与请求头完全一致，`actorId()` 必须通过 `WorkspaceActor` 校验。此主体缺少 ID 属于无效声明，不是匿名请求。本层不从 `Principal.getName()` 或原始 actor 请求头取 ID。用户操作调用 `TenantContext.requireActorId()`，且仍须满足相应的资源授权要求。
- **服务：** 内部调用方遵循各服务边界的认证要求。例如，生产环境的会话存储要求 mTLS 或等效服务认证；租户和写入者请求头表达作用域与写入者隔离条件，不代表服务身份。仅凭服务凭据不获得用户权限。参见[部署指南](../../packages/managed-agent-server/README.md)。

## 验收

使用合成 Servlet 请求运行 `TenantContextFilterTest`。让主体名称与 actor ID 不同，以便匹配用例证明传入过滤链的是哪个字段。无主体时传递 actor 为 null 的租户上下文，只有要求提供 actor 时才抛出 401 `actor_required`。租户不匹配或 actor 无效（包括 ID 为 null）时，应返回 403 `actor_scope_mismatch`，不向新请求写入上下文，也不调用后续过滤链。这些断言不证明下游存储或调度行为。

## S3 交接

后续 S2 仍须按所需身份逐项划分操作。修改 Harness 前，先确认创建时在哪里记录租户及适用的工作区，连接和恢复时在哪里将该归属与已认证的作用域核对。单独校验写入者代际：替换写入者必须保持归属不变。S3 应验证合法恢复成功，归属不一致或代际过期时会话状态不变。各连接路径的归属证据来源仍待确认；连接器缓存不能代替授权。
