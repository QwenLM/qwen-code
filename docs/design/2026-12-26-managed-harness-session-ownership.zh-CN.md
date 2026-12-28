# Managed 共享 Harness 池的会话归属

[English](2026-12-26-managed-harness-session-ownership.md) | [简体中文](2026-12-26-managed-harness-session-ownership.zh-CN.md)

**S3 · 2026-12-27 · 部分实现。** 下文的整体验收标准仍是目标，不是验证结果。

## 已实现切片：驻留连接

[Hosted 会话打开路径](../../packages/serve/src/hosted-harness-session/session-open.ts)用路由 ID 定位驻留会话，不将其当作身份证明。复用或因新调度代际驱逐驻留会话前，将会话头的 `sessionId` 与路由 ID 核对，将 `tenantId`、`workspaceId` 与本次解析的 Store 描述及初始化时保存的描述核对。被动和主动恢复加载、MCP 管理、取消、清理和生命周期连接使用同一判断。保留各分支的 `409` 错误、Store 地址检查及生命周期路径更严格的完整描述比较。兼容的被动重连返回原客户端 ID，不替换写入者。

本片只核对本地一致性。会话 ID 与初始化作用域核对属于防御性检查：正常创建路径从同一请求构造这些值，因此不一致意味着本地驻留状态不再与日志会话头或初始化时保存的描述一致，并不据此声称存在已观测的线上故障类型。`workspaceId` 是 Store 命名空间，不证明注册绑定。不新增 Store 读取、连接器缓存校验或冷恢复校验，不改授权、租约、协议、数据库结构或部署方式。历史记录与混合版本仍待决。

## 决策与范围

会话可以比写入者存续更久。连接、恢复和替换写入者时，会话所属租户及适用的工作区保持不变。当前写入者能否提交要单独判断。这两项判断都不授予用户操作权限。

沿用 [S0 多租安全基线](2026-12-26-managed-multi-tenant-security.zh-CN.md)，保留共享拉取式 Harness 池。注册租户不预留 Harness 工作进程。不设租户独占的 Harness 池，不为每个会话启动独立 Harness 进程，不做 Harness 容量采样，不新增常驻 Harness 资源。此契约不提供 Runtime 隔离，也不替代 [Runtime Broker](../../packages/managed-agent-server/docs/runtime-broker.md) 的绑定校验。S0–S5 切片编号属于本安全提案系列，区别于 [2026-12-19 状态设计的切片](2026-12-19-managed-multi-tenant-status.zh-CN.md)。

## 既有契约（`a44af87b62482`）

- [数据库基线](../../packages/managed-agent-server/persistence/src/main/resources/db/managed-schema/V1__managed_schema.sql)中，`ma_session` 以 `(tenant_id, session_id)` 为业务键，为已绑定会话记录 `workspace_id`、`workspace_generation` 和 `workspace_storage_id`。`ma_session_head` 包含租户、工作区和会话字段，以及 `writer_id`、`writer_generation` 和 `writer_lease_until`。两者是不同记录，字段存在不证明每条路径都做了比对。
- [HarnessPoolConnector](../../packages/managed-agent-server/adapters/src/main/java/com/alibaba/qwen/code/managedagent/harness/HarnessPoolConnector.java) 签发凭据时使用调度记录中的工作区；该值为空时使用配置的 Store 工作区。仅凭 Store 命名空间不能认定会话绑定了已注册工作区。
- [部署指南](../../packages/managed-agent-server/README.md)区分严格创建（私有会话已存在时返回 `409`）与加载（不存在时返回 `404`，绝不初始化）。新绑定遇到冲突或创建结果不确定时可以转为加载；已知绑定只加载。冷加载从限定作用域的 Store 重建状态。[跨实例设计](2026-11-26-managed-control-plane-attachments.zh-CN.md)描述了如何被动加载兼容的驻留会话，而不准入新轮次。
- Java 连接器按 `(tenantId, sessionId, placementEpoch)` 缓存连接；Harness 驻留会话的内存查找使用 `sessionId`。普通驻留会话加载时，服务端比较驻留会话头的租户及工作区与调用方的 Store 描述，不一致返回 `409 hosted_session_already_attached`；Store 基础地址不一致返回 `409 hosted_session_store_mismatch`；其他驻留分支可能返回不同错误码。这些校验比较调用方描述与驻留会话头，本身不能证明持久化的会话归属。部署指南的连接摘要仍只描述写入者代际校验；以上驻留比较是当前代码行为。服务端还会核对传入的 `writerId` 与进程启动 ID，[Hosted 契约](../../packages/serve/src/hosted-harness-contract.ts)另行检查 `X-Qwen-Harness-Boot-Id`（启动代际变化时返回 `409 hosted_harness_generation_mismatch`）。这些代际校验不能证明会话归属或当前日志写租约有效。指南将 `managed_session_store_conflict` 列为目标，并非已交付保证。

## 拟议职责

S2 提供操作所需的已认证作用域。控制面解析租户，按操作要求校验用户身份和当前工作区授权，另行认证内部服务。租户头选择作用域，服务身份不授予用户权限。仅有 S2 提供的请求上下文还不能决定各项操作的授权。

1. **创建。** 控制面在调度前记录授权范围内的租户、会话及适用的工作区绑定。在对应作用域内初始化私有 Store。明确区分未绑定工作区和绑定信息不完整。不得从目录或 Store 默认值推断已注册工作区。重试转为加载时，执行与其他加载相同的校验。
2. **连接。** 连接器传递已授权作用域和当前调度归属。返回引用前，将该作用域与持久化归属核对；复用驻留会话时，Harness 还要核对初始化时确定的归属。缓存命中、另一副本接入和被动加载遵循相同判断。缓存只能定位引用，不能授权。被动连接不转移写入权。
3. **恢复。** 从持久化会话而非本地状态重建预期作用域。先核对对应 Store 的权威记录，再恢复已提交历史。核验当前调度归属和启动代际，继续写入前要求写入者代际及租约有效。需要新写入者时走下述替换流程。缺少权威记录不代表允许创建。保留现有恢复资格和轮次准入规则。
4. **替换写入者。** 按现有接管规则，Store 以预期前态为条件推进写入者代际并授予新租约。调度归属和启动代际可以分别变化。会话归属、固定的工作区身份和已提交历史保持不变。Store 在提交时校验当前写入者、代际和租约；先前连接成功不能授权迟到的写入。工作区代际标识绑定，不标识写入者。

缺少必要归属证据、证据不一致或操作依赖过期代际时，拒绝该操作，不返回会话数据、不改变会话状态、不调度工作。不得切换作用域重试。另行授权的接管不属于旧写入者重试。

## 后续实现的验收标准

使用两个合成租户、同一租户下两个工作区、一个明确未绑定的会话，以及共享池和 Store 的两个连接器。逐项对比操作前后的持久化归属、写入者状态、日志修订号和调度次数，不只看响应码。

- **创建：** 已绑定和未绑定会话均保留预期作用域。创建重试定位到原权威记录，不二次初始化。加载缺失状态不创建记录。
- **连接：** 合法热连接和被动连接均到达原会话。被动加载不准入新轮次、不改变写入者。租户或适用的工作区不一致时，冷热路径均拒绝。
- **恢复：** 支持的冷恢复能还原此前已提交的上下文，并将下一个获授权轮次完成一次。绑定证据不完整时不得按未绑定会话处理。
- **替换：** 新写入者能在原归属下提交，过期写入者不能推进日志。对上述每项拒绝，以该请求发起前一刻为基准，确认不返回会话数据、会话状态不变且新增调度为零。

## 实施前待决事项

- 完成 S2 的操作分类。逐条明确连接路径中预期作用域的认证来源，以及连接器、驻留 Harness 和 Store 各自可用的独立证据。
- 确定如何区分明确未绑定的会话与 Store 命名空间，以及如何核对历史记录、处理混合版本。在证据未明确前，不宣称兼容，也不对这些路径启用更严格的准入；切换前应安排排空受影响的会话。
