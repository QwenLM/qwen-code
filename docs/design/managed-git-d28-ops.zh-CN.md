# D28：带围栏的工作区 Git 操作

[English](managed-git-d28-ops.md) | [简体中文](managed-git-d28-ops.zh-CN.md)

## 缺口与范围

[D20](managed-git-d20-fence.zh-CN.md) 排除其他写入者，[D21](managed-git-d21-access.zh-CN.md) 授权检出。两者都不能证明 Worker 实际改动。D28 仅增加持久层内部编排：preview、refs、stage、unstage、commit、创建和切换分支、添加、替换和移除远端。不涉及路由、Worker 实现、克隆、迁移或自动恢复。

## 决策

`WorkspaceGitMutationsWire` 校验封闭的请求与响应，由调用方计算规范输入摘要，调用 Worker 前剥离路由字段。读取时 `Runner.inspect` 明确抛出的不支持拒绝（409）保持 `409 workspace_git_unsupported`；畸形响应和其他 Runner 异常仍为 503。`WorkspaceGitMutations` 在 V15 准入前授权，重放也不例外。读取在返回目标前复核。准入前和读取复核时保留 `workspace_busy` 等可重试的授权拒绝。重放遇忙不释放被隔离操作的围栏，也不重新派发。写入意图绑定物理存储、公共仓库和工作树。成功重放的数据仅含版本和 head；摘要改变不可复用请求 ID。

获取围栏前，`Runner.begin(operationId, generation, host, target)` 建立新的线程绑定见证。校验操作、代次、主机及启动标识、见证器签发的 32 位小写十六进制执行 ID，并确认尚未绑定隔离域。日志、派发和停止证明只使用该执行身份。不得根据持久化数据重建见证。独立围栏令牌仅用于持有者复核和释放。任何派发前拒绝都先调用 `Runner.cancel(start)` 取消原线程见证，使后续预留或派发不可能发生，并让真实停止验证器接受 `notDispatched`；随后才读取并核验证明、原子结算为失败。派发后绝不调用取消，`proof` 内部也不得做取消。`end` 必须在同一线程关闭原尝试且不抛异常。适配器把 Worker 的 `{protocolVersion:1, operation, data}` 映射为 `{operation, data}`，Worker 不支持错误映射为抛出的 409 `workspace_git_unsupported`。适配器须核验匹配的索引/引用与计划能力，在 commit 的计划和实际状态查询中把同一个 `commitTime` 放在 `gitPlan` 信封顶层（`input` 之外），在执行的 `input` 内部以 `commitTime` 传入，并在同一 executionId 的三者间复用同一值。

认领与获取围栏共用事务。即使校验或提交失败，也必须在同一线程结束原见证。回滚后日志仍为 pending，再次认领须建立新见证；提交成功但确认丢失时，保留 running 记录及围栏，不派发。在 SQL 事务外精确核对持有者并检查版本。持久化只读预测的 before/intended，复核授权并记录隔离域后仅派发一次。计划只能改变本操作拥有的快照字段：stage/unstage 仅改 `index`，commit 改 `head` 和 `refs`，createBranch 改 `refs`，远端写入改 `config`；`switchBranch` 要求符号引用变化（D74 起还会把目标引用绑定到请求的分支名，并要求 `refs`、`config`、`files` 不变；见 [D74](managed-git-d74-switch-runner.md)）。越界计划在派发前以已验证的未派发证明失败结束。可信 Runner 必须在预留前复核能力、在写入时复核版本。

响应不能证明进程停止。提前失败前须由日志独立验证 `notDispatched`，观测实际状态前须验证封闭进程树的 `exited`。观测前后复核持有者。只有成功且符合预期，或明确拒绝且状态未变，才允许原子结算并释放。结果不明时保留排他，即使持久化失败、记录仍在运行中也一样。这可能需要人工核对。围栏获取前准入或见证建立失败留下的 pending 行不持有围栏；只有携带相同 requestId 的授权客户端重放才能认领执行，后台扫描绝不自动派发。畸形或非规范 `cwdRelative`（如 `./src` 或超过 1,024 码点）统一返回 `400 invalid_request`。

## 协议与集成

准入和 Worker 响应校验与 D23 一致。提交消息（8,192）、身份名称（128）和索引路径（1,024）按 Unicode 码点计数。preview、stage、unstage 与日志准入共用 `indexPath`；原 Git 读取仍按 UTF-16 单元计数。拒绝畸形字符串及纯空白的提交消息、分支名和上游名，空白包括不换行空格和 BOM。仅 refs 读取允许最长 254 字符、不含 `..` 的带点远端名；远端写入保留严格的 64 字符规则。

D20 和 D21 绑定相同的上下文摘要、物理存储、公共仓库、检出目录、操作、代次及围栏令牌。准入前的暂时性访问失败可重试；认领后不得绕过停止证明。D29b 不派发 `switchBranch`，派发后 Worker 返回冲突按结果未知处理。生产装配必须提供排他写入检查和独立停止验证器。

## 验收

在 H2 和 MySQL 8.4 上运行 `WorkspaceGitMutationsTest` 和 `WorkspaceGitMutationsMySqlIT`。验证单次派发、撤权后拒绝重放、计划顺序、无证明不观测、丢失响应后保留所有权。D29/D30 提供真实适配器；D32 须单独验证进程隔离。无待定表结构决策。
