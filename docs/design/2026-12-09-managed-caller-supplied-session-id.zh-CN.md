# 调用方自带 Managed Session ID

[English](2026-12-09-managed-caller-supplied-session-id.md) | [简体中文](2026-12-09-managed-caller-supplied-session-id.zh-CN.md)

状态：针对 [#19726](https://github.com/QwenLM/qwen-code/issues/19726) 的提案。

## 问题与现状

嵌入宿主可以在创建 Managed Agent Session 之前先分配自己的业务会话 ID。
但准入总会再生成一个 UUID，宿主因此需要额外维护一层映射，才能把页面或请求与
Managed Agent 事件、OpenTelemetry span 关联起来。

Session 标识按租户隔离。`ma_session` 以 `(tenant_id, session_id)` 为主键，
通过 session store 写入的 CONTROL 行可以在多个租户中使用同一个 ID；
`ManagedSchemaTest` 固定了这一契约。但 Hosted Harness 只按 ID 索引 Session，
因此放置时会拒绝被多个租户使用的 ID（`harness_session_scope_ambiguous`）。

## 提议行为

Java 创建入口 `ManagedAgentService.createWorkspaceSession` 新增一个末尾带
`sessionId` 参数的重载。传 null 时保持现在的随机 UUID。传入的 ID 成为
Session ID，在创建回执中返回，之后的读取和事件都使用这个 ID。

| 请求                                 | 结果                       |
| ------------------------------------ | -------------------------- |
| 不传 ID                              | 生成 UUID；摘要不变        |
| 新的合法 ID                          | 用该 ID 创建 Session       |
| 同一幂等键、同一 ID                  | 重放原 Session             |
| 同一幂等键，ID 被修改、新增或去掉    | `409 idempotency_conflict` |
| 新幂等键，ID 已被任意租户使用        | `409 session_id_conflict`  |
| ID 不是小写的 RFC 4122 版本 1-5 UUID | `400 invalid_session_id`   |

无论 ID 被哪个租户占用，冲突响应都相同，已有 Session 不受影响。

## 设计决策

- **格式。** 只接受小写的 RFC 4122 版本 1-5 UUID。Managed Session ID 同时也是
  Hosted Harness Session ID，而 Harness 恰好只接受这种形式。大写输入直接拒绝
  而不转换，保证宿主拿到的 ID 逐字节相同。
- **幂等。** 只有传入时 `sessionId` 才计入请求摘要，已有请求的摘要和回执保持有效。
  同一幂等键下修改 ID 表现为摘要不一致。
- **唯一性。** 租户内的冲突（包括并发占用）由现有主键判定。准入还会拒绝任意租户
  已在使用的 ID，因为这样的 Session 永远无法被放置。不修改 schema：全局唯一键会
  破坏按租户隔离的 session store 契约，而且在 MySQL 上
  `ToolPublicationRetentionStore` 的 CONTROL upsert 会改写其他租户的行。
- **冲突映射。** 创建时遇到重复键，现有逻辑会回退为幂等重放。传入 ID 时，如果该
  幂等键没有回执，则报告 `session_id_conflict`，而不是
  `idempotency_conflict: The creation command is missing.`
- **范围。** 只有通过 Java API 的 Workspace 绑定创建接受该 ID。公开 HTTP 路由、
  WebShell、ACP `session/new`、子 Session、team-lead Session 和不绑定 Workspace
  的创建仍由服务端生成 ID。

## 约束与风险

- 跨租户检查不是原子的。两个租户并发用同一 ID 创建时可能都成功；之后放置会拒绝
  两者，与现在对有歧义的 CONTROL ID 的处理一致。另一个租户必须在宿主提交前就知道
  这个 ID，随机 UUID 在实践中保证了这一点。
- `ma_session` 没有以 `session_id` 开头的索引，因此该检查的读取方式与现有放置检查
  `requireUnambiguous` 相同，而后者每次首次放置都会执行。该检查只在传入 ID 时运行。

## 验证计划

- `ManagedCallerSessionIdTest`（H2）覆盖：传入 ID 经 get 和 events 读取、不传 ID、
  重放、幂等冲突、同租户与跨租户 ID 冲突且已有 Session 不变、非法格式，以及同一
  租户内经不同 Workspace 的四路并发占用。另用桩 store 固定重复键的映射：该幂等键没有
  回执时为 `session_id_conflict`，有回执时为重放。
- `ManagedCallerSessionIdMySqlIT` 在 MySQL 8.4 上运行相同用例。
- `SessionCreationCommandContractTest` 覆盖新的命令字段。

## 验收标准

- 行为表中每一行在 H2 和 MySQL 上都成立。
- 同一租户内的并发占用只准入一个 Session；其余以 `session_id_conflict` 或锁失败
  结束，绝不会出现第二次准入。
- 不传 ID 的请求，行为和摘要都与之前完全相同。

## 后续工作

如果 HTTP 调用方需要，再在公开 HTTP 路由上开放该字段（在 `CreateSessionRequest`
中加入 `session_id`，并同步 OpenAPI 契约和 `SurfaceRegistry`）。
