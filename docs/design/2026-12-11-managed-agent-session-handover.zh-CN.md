# Managed Agent 会话移交

[English](2026-12-11-managed-agent-session-handover.md) | [简体中文](2026-12-11-managed-agent-session-handover.zh-CN.md)

状态：草案。关联 [#13617](https://github.com/QwenLM/qwen-code/issues/13617)。源码基线为 `4aba9aa91956de8bbda9a9996f70081e7a68b5c5`。

## 问题与现有行为

用户需要把已有的 Workspace 绑定会话交给同一租户中的另一位 actor。`ma_session` 已分别记录 `owner_actor_key` 和 `creator_actor_key`。会话生命周期校验可以解析记录的 owner。新 Turn 准入和本地执行仍会检查根会话创建者的 Workspace 权限。外部执行在查询 actor 时已优先使用记录的 owner。因此，只更新 owner 可能会让合格的接收人在旧创建者失去 `OPERATOR` 后无法继续执行 Turn。

## 首版范围

先支持本地 Workspace 中处于活跃、空闲状态的共享公开根会话。接收人必须已具备该 Workspace 的 `OPERATOR` 或 `OWNER`。当前 owner 才能发起移交，只有旧数据缺少 owner 时才回退到记录的 creator。两者都查不到的会话不可移交。移交保留原 Session ID、Workspace 绑定和 creator 记录，移交不会授予任何 Workspace 角色。

首版排除子会话、已有子会话的根会话、`owner-only` 会话、绑定个人记忆、仍有生效的定时任务或尚未完成触发结果核对的会话、配置了 MCP 服务器或已固定用户指令的会话、使用前台 Shell 工具配置的会话，以及外部和 SSH Workspace。移交前检查排队输入、准备中或运行中的侧查询、未完成的审批或操作，以及仍保留的运行时。现有存储无法证明安全边界时，应在交付前进一步缩小支持范围。首版入口是 Managed Agent 公共 HTTP API，WebShell UI 和 ACP 入口可独立推进。

已就绪的会话工作树在同一事务中随会话一起移交。尚未移除且不处于就绪态的工作树会阻止会话移交。清理工作树仍须满足现有 Git 安全检查，且会话已结束、新 owner 具备当前有效的 Workspace 写权限。

## 命令与事务

- 建议使用 `POST /v1/agents/sessions/{sessionId}/handover`，请求带 `recipient_actor_id` 和现有的 `Idempotency-Key` 请求头。成功返回空的 `204`，重试可重放该结果而无需读取更新后的会话状态。不可见会话沿用 `404`，可见但权限不足时拒绝，不满足状态条件或同一 key 用于不同输入时返回冲突。
- 调用者来自请求认证上下文，并且当前必须能看到会话。先按同一租户、会话、发起 actor、key 和请求摘要查找已完成回执，再检查当前 owner。旧 owner 仍有可见权限时，可重放自己的原结果。其他 actor 和不同请求体无法重放该回执。重放不会再次改 owner 或记录第二条审计。请求摘要覆盖会话和接收人。
- 复用现有按 actor 约束的生命周期幂等模式及持久化操作或命令回执。与 Turn 准入使用同一把 Session 行锁。锁内重查 owner、会话状态和未完成工作，并按现有加锁顺序核验接收人的有效 Workspace 权限。在同一个事务内持久化 owner 更新、完成回执和审计记录。Turn 若先拿到锁，移交必须观察到这项工作并拒绝。移交若先拿到锁，Turn 准入提交前要在锁内重查相关权限。
- 完成的内部 `HANDOVER_SESSION` 回执记录发起者、会话 ID 和时间。所有权变化时，回执的结果记录 `session.ownership.changed` 审计事件和新旧 owner。接收人为当前 owner 时仅记录幂等结果。

## 执行身份

首版采用的规则是，符合范围的根会话移交后，新 Turn 使用新 owner 当时有效的 Workspace 授权来执行。维护者欢迎提交 PR，并未确认具体执行语义。请求发起人仍须通过自己的 `OPERATOR` 检查。旧 owner 如果仍具备普通 Workspace operator 权限，可保留这些权限，但失去以会话 owner 身份发起新移交的资格。用 `execution_actor_key` 持久化移交后的执行身份。creator 字段和历史创建回执继续用于记录原始创建者。未设置执行身份的会话继续依据 creator 授权。

让 `AgentSessionQueries` 的准入与能力读取、带锁命令准入及 `WorkspaceAttachmentAuthorizer` 的实际执行使用同一条根会话执行身份规则。保留现有 Workspace 绑定和 generation 校验。提交 Turn 和重命名都要求调用者仍是 Workspace operator，且当前执行身份仍有执行权限。已有 CWD 操作在结算时重查执行身份和操作发起者的权限。取消 Turn 保留调用者的 operator 检查，使执行身份被撤权后仍可停止已受理的 Turn。生命周期与自动化操作按当前 owner 校验。保留共享 Workspace 指令，下次创建 Harness 时解析接收人的用户指令，Action 应答沿用现有的 Workspace operator 规则。撤销新 owner 的授权后，新 Turn 的准入和执行都必须失败。需验证空闲、可复用的 Hosted 运行时不会继续保留旧 actor 的凭据。首版在运行时 attachment 尚未释放时拒绝移交。后续版本可以在验证绑定可安全复用、或先隔离并替换绑定后，再支持这类移交。修改共享执行校验前要检查现有调用方，以免改变其他路径的行为。

回放提交、取消和重命名命令时，调用者仍须通过 Workspace 可见性和角色校验。无论命令记录于移交前还是移交后，原请求记录者或会话当前所有者均可回放。因此，原所有者仍能重试自己的请求。创建和移交回执各自沿用独立的回放规则。

新固定的租户默认指令使用独立的资源 ID 前缀。无法确认来源的旧用户指令仍会阻止移交。自动化请求的认领窗口过期后保留幂等绑定。延迟到达的定时任务在写入时持有会话锁，并核对请求者与移交后的执行身份。

## 文件与验证

- API 与服务层涉及 `PublicAgentController`、`ManagedAgentService`、公共 OpenAPI 和 `SurfaceRegistry`。遵循仓库的契约和 WebShell 类型生成流程。
- 持久化和执行涉及 Session 命令或生命周期路径、`ManagedReceipts` 或现有生命周期操作账本、会话事件日志、`AgentSessionQueries` 及 `WorkspaceAttachmentAuthorizer`。现有存储能承载回执和审计契约时优先复用。
- 验证 A 能移交给 B，A 失去 `OPERATOR` 后，B 依然能在同一会话提交并实际执行 Turn。还要覆盖旧 owner 重试、actor 或 key 不匹配、跨租户和只读接收人、旧数据缺失 owner、权限撤销、活跃工作、审计写失败时回滚，以及移交之间和移交与 Turn 准入之间的并发。用聚焦的 API 和 H2 测试、一次独立 MySQL 集成验证来检验加锁及审计原子性，并通过 Hosted 执行用例确认实际使用的身份。

## 待确认问题

1. 新 Turn 使用新 owner 授权执行是否符合产品契约，包括由另一位 Workspace operator 发起的情况？
2. 本地空闲的 Hosted 绑定在 owner 移交后能否安全复用？哪些绑定 actor 的会话类型需要在首版明确拒绝？
