# A5：LOCAL 堆叠工作树创建

[English](2027-01-01-a5-local-stacked-creation.md) | [简体中文](2027-01-01-a5-local-stacked-creation.zh-CN.md)

## 边界

在 [A2](2027-01-01-a2-local-delegation.zh-CN.md) 显式 LOCAL 独立工作树创建（`create_sub_session` 且 `isolation: "worktree"`）上增加可选 `baseSessionId` 与 `dependsOnSessionIds`，消费 [A4](2027-01-01-a4-local-delivery.zh-CN.md) 的已确认交付，同时完整保留既有跨工作区委派、普通 A2 从已提交 HEAD 的隔离创建，以及 [A3](2027-01-01-a3-local-delegation.zh-CN.md) 续接与等待。

不新增开关、权限、数据库迁移或公开 REST/WebShell/ACP 接口。`dependsOnSessionIds` 仅作为元数据持久化，不等待、不派发、不合并。

## 封闭输入投影

仅 LOCAL 独立工作树创建允许传入 `baseSessionId` 与 `dependsOnSessionIds`。跨工作区新建的信封顶层必须且只能包含五个字段（值为 1 的 `schemaVersion`、`sourcePromptId`、`targetWorkspaceId`、`name` 和 `prompt`，其中 `name` 可为 null）。同工作区与跨工作区续接的信封顶层都必须且只能包含四个字段（值为 1 的 `schemaVersion`、`sourcePromptId`、`targetWorkspaceId` 和 `followUp`）。其中 `followUp` 必须且只能包含 `targetSessionId` 与 `prompt`。

- 每个 ID 须为 1–256 字符字符串，禁止首尾空白、ISO 控制字符，且不得等于调用方父会话或新建目标会话。
- 传入 `dependsOnSessionIds` 时须为 1–16 个合法 ID 的非空数组。
- 生效依赖按输入顺序去重并纳入显式 `baseSessionId`，合并后超过 16 个即拒绝。
- 仅传 `dependsOnSessionIds` 而不传 `baseSessionId` 时，沿用 A2 默认已提交 HEAD 基点，但仍校验每个依赖的已确认交付与本地提交对象。
- `managed-input` 启动信封（`worktree` 对象）与 `SessionDelegationService` 均执行封闭键集校验（`isolation`、`prompt`，可选 `baseSessionId`、`dependsOnSessionIds`）。普通 A2 信封保持逐字节不变；旧端遇到堆叠信封直接拒绝，不会静默回退到实时 HEAD。

旧版 Hosted 也声明了 `same-workspace-worktree-delegation/1` 能力，但在生成结果通知时无法解析堆叠信封。发送堆叠请求前应先升级所有读取信封的 Hosted 实例。回滚前应先处理完所有待送达的堆叠 `sent` 通知。

## 权威准入、冻结与重放

- 对每个去重后的引用 ID，`JdbcLocalDelivery.resolveAll` 与 `current` 共用 `currentReceipt` 校验，选取原父授权范围内、同工作区代次、同仓（`commonDirectory` 与 `commonIdentity`）且唯一的当前已确认交付。
- 父会话在预检与准入之间读取通知后，已完成的交付仍可作为基点。记录资源 ID 变化时，准入事务在持锁期间校验新旧资源，仅接受同一已结算子运行从 `accepted` 到 `consumed` 的合法转换。证据缺失或损坏时拒绝创建。冻结的 SHA、授权和身份复核规则保持不变。
- 因 A4 仅消费目标最新准入轮次上以 `completion: "sent"` 结算的交付，`first-turn`（`completion: "tool"`）、未确认轮次、被新轮次遮蔽的历史交付、跨仓或跨区会话、自身引用、歧义链接与失证均统一拒绝为 `delegation_base_unavailable`。
- `SessionWorktreeGit.sourceForStack` 核验源仓身份，并校验所有引用交付 OID（以及显式指定 `baseSessionId` 时的 `baseCommit`）均是本仓存在的完整 40/64 位小写十六进制 `commit` 对象（`rev-parse --verify <oid>^{object}` 精确等于 `<oid>` 且 `cat-file -t` 为 `commit`），绝不读取实时 `HEAD` 兜底，拒绝分支、标签、tree、blob 或缺失对象。
- 在会话创建 SQL 事务内（`AgentSessionAdmissions` / `JdbcSessionDelegationStore`），所有委派创建都在检查创建回执前对 `{parent} ∪ dependsOnSessionIds` 按字典序加 `ma_session FOR UPDATE` 锁，使同一委派的并发回执插入串行执行；逐项复验预解析回执（`JdbcLocalDelivery.verifyFrozen`）仍匹配当前最新轮次、锁、参与者授权、物理工作树身份与 `ma_session_record.record_resource_id`；保留原始 `Plan.source()` 与 `Plan.baseRef() == null`；并将冻结堆叠元数据（`baseSessionId`、原始依赖输入、`dependsOnSessionIds`、`baseCommit` 与回执列表）随 `ma_operation.result_json`（`local.stack`）和 `ma_session_worktree` 原子持久化。持久化提交前任何失败均回滚，不留冻结记录。
- 重放时（`SessionDelegationService.settle`），已落账的堆叠记录绝不再调用 `JdbcLocalDelivery.current`：只基于已存冻结证据重新校验输入未变、当前参与者授权、源仓身份以及冻结 `baseCommit` 与所有回执提交对象仍存在，通过后返回原目标，即使基点会话此后已交付 `A3` 或产生脏文件也不重选。输入变化、权限被撤、仓身份变化或对象缺失均拒绝为 `delegation_base_unavailable`，绝不回退读取实时 `HEAD`。重放不读取实时 Harness 能力，因此 Harness 瞬态不可达不会把已有终态结果变成拒绝；运维开关关闭同区工作树委派时仍会拒绝重放。

## 验收

- 准入期间消费通知后，基点提交与重放目标保持不变。新记录摘要损坏时拒绝创建。跨区续接在 `followUp` 中夹带任一堆叠字段都不会新增轮次，普通续接仍准确新增一个轮次。跨区普通创建携带未知顶层信封字段时拒绝且不创建目标；Harness 能力读取瞬态返回 false 不改变已答堆叠委派的重放结果。
- `packages/core` 与 `packages/serve` 单元测试覆盖工具 schema、封闭参数校验、信封编解码/拒绝以及 Hosted 重放一致性。
- `SessionDelegationDispatchTest`（被 `SessionDelegationDispatchMySqlIT` 继承）中的 H2 与 MySQL 8.4 共用真实 Git 回归覆盖：`baseSessionId` 堆叠创建、仅 `dependsOnSessionIds` 元数据创建（含去重与保留 HEAD）、链式堆叠（`A -> B -> C`）、后续 `A3` 交付/脏文件后的重放稳定性、`first-turn` 拒绝、自身/跨仓/缺对象/权限变化/输入篡改拒绝，以及既有普通 A2 与跨区委派回归。
