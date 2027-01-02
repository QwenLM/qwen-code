# 托管 Git D74：`switchBranch` 计划守卫与本地 Runner 能力门控

语言：[English](managed-git-d74-switch-runner.md) | 中文

## 概述

Phase 3 切片 **D74** 在 `packages/managed-agent-server` 持久层为 `switchBranch` 做好安全的计划守卫与受控派发准备，同时保持 `switchBranch` **在生产默认配置下不可达**。

D74 具体完成四项工作：

1. 在 `WorkspaceGitMutationsWire.checkPlan` 中校验完整六字段快照（`head`、`symbolicRef`、`index`、`files`、`refs`、`config`），并对其中四个字段收紧 `switchBranch` 计划守卫。
2. 在不扩大 `WorkspaceGitLocalRunner.REF_WRITES` 的前提下，扩展 `WorkspaceGitLocalRunner` 通过 `gitPlan` + `gitRefs`（`REFS`）受控派发 `switchBranch`，并增加独立的 Worker 能力位 `workspaceGitSwitchPlan: 1` 校验（缺位 fail-closed 拒绝）。
3. 核查并补测试钉死会话工作区（linked session worktree）拒绝 `switchBranch` 的全部路径，覆盖 `WorkspaceGitAccess`、`WorkspaceGitMutations` 与 `WorkspaceGitLocalRunner`。
4. 只读调查后续 **S3** 开放生产装配前「工作区默认检出无并发活跃会话/回合」的并发安全风险，作为 S3 前置门控写入本文档。

## 非目标与范围边界

本切片严格**不修改**：

- OpenAPI（`openapi.json`）或生成的 TypeScript 类型。
- `WorkspaceGitCapabilities.ALLOWED_OPERATIONS`。
- `ManagedLocalGitConfiguration`、`WorkspaceGitService` 或 `ManagedWorkspaceGitConfiguration`。
- `WorkspaceGitLocalRunner.REF_WRITES`（保持为 `["createBranch", "addRemote", "setRemote", "removeRemote"]`）。
- `packages/serve` 或 `packages/web-shell`。

因此在生产装配下仍拒绝 `switchBranch`：一旦配置允许该操作，`ManagedLocalGitConfiguration.Scope.from` 会返回 `null`（这会让整个 LOCAL git witness 失效，而不只是该操作），`WorkspaceGitService.handle` 则返回 `409 workspace_git_unsupported`。

## 设计决策

### 1. `switchBranch` 六字段计划守卫（`WorkspaceGitMutationsWire.checkPlan`）

此前 `WorkspaceGitMutationsWire.checkPlan` 对 `switchBranch` 仅检查了 `!before.symbolicRef.equals(intended.symbolicRef)`，未在计划守卫中约束 `refs`/`config`/`files` 不变，也未在 `checkPlan` 内直接校验前后快照的六字段合法性。

D74 将 `checkPlan` 收紧为：

1. 校验 `plan`、`plan.before()`、`plan.intended()` 非空及 `isolationId` 合法，并对 `plan.before()` 与 `plan.intended()` 调用 `checkActual(...)`，确保六字段（`head`、`symbolicRef`、`index`、`files`、`refs`、`config`）齐全且分别符合 `OID` / `HASH` 格式。
2. 校验 `input.expectedHead.equals(before.head)`。
3. 对 `switchBranch` 严格要求五项不变式同时成立：
   - `!before.symbolicRef.equals(intended.symbolicRef)` —— 禁止无变化的分支切换；
   - `before.refs.equals(intended.refs)` —— 禁止修改任何 refs；
   - `before.config.equals(intended.config)` —— 禁止修改 git config；
   - `before.files.equals(intended.files)` —— 要求计划不得改变 Worker 提供的工作区摘要。该值由 Worker 计算：现网 `refs.ts` 目前摘要的是常量（`hash('[]')`），因此本条款只能禁止计划改动该字段，并不能自行证明工作树干净；派发时的工作树清洁由 Worker 的 `git status --porcelain=v1 -z --untracked-files=all --ignore-submodules=none` 检查把关，宿主若要获得独立证据须由 D73 摘要真实工作树（参见缺口 5）。
   - `DigestUtils.sha256Hex("refs/heads/" + input.name).equals(intended.symbolicRef)` —— 计划的目标必须是请求中指定的那条分支；切到别的分支或 detached `HEAD`（Worker 会把字面量 `HEAD` 哈希后作为 symbolicRef）一律拒绝。
4. 允许 `head` 与 `index` 各自独立变化或保持不变：
   - 同一 commit / 同一树的两条分支切换：`head` 与 `index` 合法保持不变；
   - 不同 commit / 同一树：`head` 变化、`index` 合法保持不变；
   - 不同 commit / 不同树：`head` 与 `index` 均合法变化。
   - 守卫把 `head` 与 `index` 当作互相独立的字段，因此也放行「`head` 不变而 `index` 变化」这一物理上不可能的组合。该宽松是有意为之——派发时的实际校验仍以 Worker 为准——并由 `switchBranchPlanChecksAllSixSnapshotFields` 钉住。

任一违规都会在 `isolationId` 写入 journal 之前失败，触发 `WorkspaceGitMutations.reject` -> `runner.cancel(start)` -> 核验 `notDispatched` 证明 -> journal 落终态 `failed` -> 释放围栏 -> 返回 `409 workspace_git_conflict`。当被拒计划本身是一对合法快照时，`failed` 行还会把它记在 `rejectedBefore`/`rejectedIntended` 下供对账；这两个键只是**未经校验**的诊断信息，绝不写入 `proof`，计划形状非法时则省略——释放围栏与写入在同一事务内，不可入库的快照绝不能进入该事务。能力缺失导致的拒绝只带 `{proof}`。由于这对快照未经校验，因与已准入的 `expectedHead` 不一致而被拒的计划也会把这份不一致原样存下，对账时绝不可把它们当作已批准的目标。

### 2. `switchBranch` 受控派发与 `workspaceGitSwitchPlan: 1` 门控（`WorkspaceGitLocalRunner`）

- **保持 `REF_WRITES` 不变**：`WorkspaceGitLocalRunner.REF_WRITES` 被 `ManagedLocalGitConfiguration` 与 `WorkspaceGitService` 用于限定当前已放开生产的 refs 写操作。D74 绝不扩大 `REF_WRITES`，而是在 `WorkspaceGitLocalRunner` 内部以 `usesRefs(operation)`（`REF_WRITES.contains(operation) || "switchBranch".equals(operation)`）统一区分路由，从而保证生产配置和 `ManagedLocalGitConfigurationTest` 既有断言完全不受影响。
- **能力校验重载**：
  - 保留双参签名 `requireCapabilities(byte[] bytes, boolean refs)`（委托给 `requireCapabilities(bytes, refs, false)`），保持 `ManagedLocalGitConfiguration` 与 `inspect("refs")` 对现有 Worker 的兼容；
  - 新增三参重载 `requireCapabilities(byte[] bytes, boolean refs, boolean switchBranch)`：当 `switchBranch` 为 `true` 时，强制要求以下五个能力位全部精确等于整数 `1`：
    - `workspaceGitIndex: 1`
    - `workspaceGitPlan: 1`
    - `workspaceGitRefs: 1`
    - `workspaceGitRefsPlan: 1`
    - `workspaceGitSwitchPlan: 1`
  - 缺失、`null`、`0`、`2`、字符串 `"1"`、布尔值 `true`、重复 JSON 键或 `null`/空字节数组一律 fail-closed 抛出 `503 workspace_git_unavailable`。
- **`switchBranch` 规划前与预留前双重能力校验**：
  - 现网没有任何 Worker 实现只读的 `switchBranch` 计划：`managed-workspace-git.ts:412-413` 在变更入口直接拒绝该操作，`refs.ts:192-196` 对 `switchBranch` 的任何 `phase` 也直接拒绝。这两处正是 D73（#23730）在宣告 `workspaceGitSwitchPlan: 1` 时要放开的两道门。由于 `inspect("refs")` 只检查 `protocolVersion`、`workspaceGitIndex`/`workspaceGitPlan` 与两个 refs 能力位，**不检查** `workspaceGitSwitchPlan`，宿主若擅自向 `switchBranch` 发起 `gitPlan` `prepare` 探针，就是在信任一条没有任何 Worker 验证过的路径；因此 `WorkspaceGitLocalRunner.prepare` 对 `switchBranch` 会在发起 `gitPlan`（`phase: "prepare"`）的 `supervisor.read(...)` **之前**即执行 `requireCapabilities(supervisor.capabilities(), true, true)`，并在 `claim.attempt.reserve(root)` **之前**再次复核，确保未宣告该能力位的 Worker 既不会被探针、也不会被预留。
  - 缺少 `workspaceGitSwitchPlan: 1` 的旧 Worker 既不会收到 `switchBranch` 的 `gitPlan` `prepare` 探针，也不会进入隔离域预留。
  - 其余写操作保持原有在 `reserve` 前单次复核的行为不变。
- **路由行为**：
  - `prepare` 接纳 `switchBranch` 且不注入 `commitTime`；
  - `run` 将 `switchBranch` 路由至 `REFS`（`"gitRefs"`），绝不走 `INDEX`（`"gitIndex"`）；
  - `actual` 通过 `gitPlan`（`phase: "actual"`）回读终态快照。

### 3. 会话工作区拒绝 `switchBranch` 路径审计

全面核查链接会话工作区（`.qwen-managed-worktrees/<worktreeId>`，`scope.sessionFileScope() != null`）尝试触发 `switchBranch` 的所有入口：

| 层级                                           | 保护行为                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WorkspaceGitAccess.checkout`（第 225 行）     | 只要 `scope.sessionFileScope() != null`，对 `"switchBranch".equals(operation)` 一律抛出 `409 workspace_git_scope_invalid`，同时覆盖 `resolve`、`recheck` 与 `recheckHeld`。                                                                                                                                                                                         |
| `WorkspaceGitAccess.checkout`（第 241 行）     | 若直接传工作区定位器指向 `.qwen-managed-*` 目录，`WorkspaceGitProtocol.path(cwd)` 拒绝并抛出 `409 workspace_git_scope_invalid`。                                                                                                                                                                                                                                    |
| `WorkspaceGitMutations.handle`（第 82、87 行） | 先执行 `access.resolve(..., "switchBranch")`（在写入 journal 和调用 runner 前即抛 `409 workspace_git_scope_invalid`）；第 87 行亦对 `.qwen-managed-worktrees/` 统一返回 `409 workspace_git_unsupported`。                                                                                                                                                           |
| `WorkspaceGitLocalRunner`（D74 纵深防御）      | `inspect` 只允许 `preview`/`refs`（传入 `switchBranch` 抛 `503`）；`inspect` 与 `begin` 同时新增 `ordinaryCheckout(target)` 校验（`target.binding() != null` 时要求 `cwd` 为 `"."` 或通过 `WorkspaceGitProtocol.path(cwd)`），在接触 supervisor 前即 fail-closed 抛 `503`；此外 `request(...)` 仍独立校验 `root.resolve(".git")` 物理标识等于 `target.commonId()`。 |

结论：不存在绕过链接会话工作区拒绝 `switchBranch` 的路径。

## S3 并发活跃会话风险调查与前置门控（只读记录）

在后续 **S3** 于 `ManagedLocalGitConfiguration` / `WorkspaceGitService` / `WorkspaceGitCapabilities` 开放 `switchBranch` 生产装配之前，针对工作区**默认检出**上的并发活跃会话/回合行为完成了源码级核查。

### 现有架构已提供的保护

1. **在跑回合（`ACCEPTED`、`RUNNING`、`CANCELLING`）已被围栏拦截**：
   - `WorkspaceGitFence.requireIdle`（`WorkspaceGitFence.java:117-119`）在获取物理围栏时已查询 `ma_turn JOIN ma_session`（匹配 `s.workspace_storage_id = storage` 且 `t.status IN ('ACCEPTED', 'RUNNING', 'CANCELLING')`），存在任一在跑回合即抛 `409 workspace_busy`。
2. **与并发新回合 / 用户 Shell / Runtime / 文件上传的双向互斥已成立**：
   - `WorkspaceGitFence.acquire`（`WorkspaceGitFence.java:64-70`）在 `ma_storage_owner` 行锁下原子占有 `holder_id = workspace-git:...`，要求 `member_count = 0`、`holder_id IS NULL`、`maintenance_id IS NULL`、`binding_id IS NULL`、`runtime_generation IS NULL`、`runtime_session_id IS NULL`。
   - `AgentSessionCommands.insertTurnCommand`（`AgentSessionCommands.java:113`）与 `UserShellAdmission.requireIdleForUserShell`（`UserShellAdmission.java:26`）均调用 `WorkspaceMigrationAdmission.requireOpenForAdmission(...)`，对 `ma_storage_owner` 加锁并通过 `StorageOwnerMembership.rejectGitHolder(...)`（`WorkspaceMigrationAdmission.java:118-120`）拒绝新准入。
   - `RuntimeAdmissionFences`（`RuntimeAdmissionFences.java:128, 170`）在 Runtime 绑定、会话与工具执行准入时同样调用 `StorageOwnerMembership.rejectGitHolder(...)`。
   - `WorkspaceFileUploadStore`（`WorkspaceFileUploadStore.java:309`）校验 `StorageOwnerMembership.membersAllowed(...)` 并维护 `member_count`。
3. **活跃 Runtime 会话、未结工具执行、控制派发、子工作区及工作树切换状态均已受控**：
   - `WorkspaceGitFence.requireIdle`（`WorkspaceGitFence.java:112-126`）同时拒绝未丢弃的 `CHILD_GIT` 子工作区、`ma_operation_work` 中的 `CONTROL_DISPATCH`、未释放的 `ma_runtime_session`（`session_state NOT IN ('RELEASED', 'FAILED')` 或 `mount_operation_id IS NOT NULL` 或 `execution_storage_id = physical`）以及未结算的 `ma_tool_execution`（`execution_state NOT IN ('SETTLED', 'ABANDONED')`）。
   - `WorkspaceGitFence.verifyRepository`（`WorkspaceGitFence.java:135-207`）锁定全部非 `REMOVED` 的 `ma_session_worktree` 行并要求处于 `READY`（拦截 `PREPARING`/`REMOVING`/`BLOCKED`）。

### 面向 `switchBranch` 仍存在的缺口（S3 强制前置门控）

与不改写工作区文件的 `stage` / `unstage` / `commit` / `createBranch` / `*Remote` 不同，**`switchBranch` 会原地改写工作区默认检出的工作树文件与 `HEAD`**。S3 开放装配前必须关闭以下五类缺口或完成显式决策：

1. **缺口 1 — 准入前 `workspace_busy` 快速拒绝与避免残留 `pending` journal 行（`WorkspaceGitAccess` / `WorkspaceGitMutations`）**：
   - 当前 `WorkspaceGitAccess` 不检查在跑回合；`WorkspaceGitMutations.handle`（`WorkspaceGitMutations.java:97-116`）会先将 `beforeAdmission` 置为 `false` 并执行 `journal.admit(...)` 写入 `pending` 行，**之后**才在 `fence.acquire(...)` 中触发 `requireIdle(...)`。
   - 当存在在跑回合导致 `fence.acquire` 抛出可重试 `RuntimeBrokerException(409, "workspace_busy")` 时，`handle` 因 `beforeAdmission == false` 将其折叠为泛化的 `409 workspace_git_conflict`，并在 `ma_workspace_git_journal` 中留下绑定该 `requestId` 的 `pending` 行。
   - **S3 建议**：在 `WorkspaceGitAccess`（或 `ManagedLocalGitConfiguration` 传入的准入谓词 / `WorkspaceGitMutations` 准入前守卫）为 `switchBranch` 增加「默认检出无在跑会话回合」前置检查，以便在 `journal.admit(...)` 之前干净返回 `409 workspace_busy`。**必须注意**：准入前检查只能作为体验与 journal 卫生优化，**绝不能替代** `WorkspaceGitFence.requireIdle` 在 `ma_storage_owner` `FOR UPDATE` 事务内的权威校验，以防 TOCTOU 竞态。

2. **缺口 2 — `WorkspaceGitFence.requireIdle` 尚未拦截的未结算会话态工作（`WorkspaceGitFence.java:117-119`）**：
   - `WorkspaceGitFence.requireIdle` 目前仅检查 `ma_turn.status IN ('ACCEPTED', 'RUNNING', 'CANCELLING')`，尚未覆盖：
     - `ma_turn.status = 'RECOVERY_BLOCKED'`（暂停等待恢复的回合，恢复后仍会作用于默认检出；参见 `ManagedStatusQueryStore.java:143`、`ContextCompressionAdmission.java:32`、`UserShellAdmission.java:33`）；
     - `ma_user_message.state IN ('queued', 'claimed', 'recovery_blocked')`（用户在旧分支下已排队的输入消息，Git 围栏释放后会立刻被调度器在新分支上启动；参见 `UserShellAdmission.java:31`、`IdleBindingCheck.java:63`）；
     - `ma_session_record` 中未过期且待审批的 `ACTION` 记录（`record_kind = 'ACTION' AND state = 'requested'`；参见 `WorkspaceMigrationStore.java:408-411`）；
     - `ma_session.status = 'IMPORTING'`、未结会话操作（`CLOSE`、`ARCHIVE`、`DELETE`、`ACTION_RESPONSE`、`CWD_CHANGE`、`TASK_CANCEL`）或未结 `SESSION_COMMAND` 回执（参见 `WorkspaceMigrationStore.java:373-389`）。
   - **S3 建议**：扩展 `WorkspaceGitFence.requireIdle`（至少针对改写工作树的 `switchBranch`），对共享该存储（尤其是未绑定 `READY` `ma_session_worktree`、直接使用默认检出）的会话，一并拦截 `RECOVERY_BLOCKED` 回合、待消费 `ma_user_message`、未过期 `ACTION` 审批与未结会话操作。

3. **缺口 3 — 回合间隙中处于空闲态的 `ACTIVE` 会话（产品策略门控）**：
   - 当默认检出上的会话完成上一回合且其 `ma_runtime_session` 与温热 `ma_runtime_binding` 已释放 `ma_storage_owner.binding_id` 后，`ACTIVE` 会话本身不会阻塞 `WorkspaceGitFence.acquire`。
   - 此时执行 `switchBranch` 会改变默认检出工作树，使该空闲会话历史上下文与磁盘分支不一致，其下一回合将在新分支上运行。
   - **S3 建议**：在 S3 开放前明确产品策略——允许在默认检出会话处于回合间隙空闲态时切换分支（对齐本地 IDE 体验，并在 Web Shell 检测到共享默认检出的其他活跃会话时给出提示），或要求默认检出无其他活跃会话。

4. **缺口 4 — 监督写域把检出目录保持为只读（`LinuxGitSupervisor.java:122-125`）**：
   - 写域把整个检出以 `--ro-bind` 挂载，只把 `.git` 重新 bind 为可写。需要改写工作树文件的 `git switch` 因此会以 `EROFS` 失败；目前被 Worker 自身对 `switchBranch` 的拒绝掩盖。
   - `WorkspaceGitMutations.dispatch` 会把 `runner.run` 开始之后的任何失败置为 `blocked`（`error: reconciliation_required`），且**刻意不释放**物理围栏（`WorkspaceGitMutations.java:222-224`），所以该失败模式会让 `ma_storage_owner.holder_id` 一直占用到人工对账为止。
   - **S3 建议**：先决策并实现「可切换的写域如何暴露工作树」（只对 `switchBranch` 把检出 bind 为可写，或新增专用的工作树写域），同时重新评审现有「写域只修改 `.git`」不变式，并把 `blocked` 行的对账入口写进文档。

5. **缺口 5 — S3 装配与 Worker 就绪核对清单**：
   - Worker 侧（`packages/serve`）必须先放开两处 `switchBranch` 门（`managed-workspace-git.ts:412-413`、`refs.ts:192-196`），实现严格**只读**的 `switchBranch` `gitPlan` `prepare`，并仅在该规划器既只读又精确之后才宣告 `workspaceGitSwitchPlan: 1`。
   - D73 不得只依赖 `refs.ts:192-196` 的 phase 门：`switchBranch` 分支没有只读早退，一旦该门被放开，`prepare` 会真的执行 `git switch`；而现有 worker 测试是因子目标被占用才通过，与该门无关。必须让 `prepare` 在任何副作用之前返回计划，并补一条「删除 phase 门即变红」的测试。
   - D73 还必须自行固定 `symbolicRef` 的编码——`sha256("refs/heads/<name>")`，detached 时为 `sha256("HEAD")`——用字面摘要或 `packages/serve/src/contracts/` 下的共享 fixture 断言。目前 `packages/serve` 中没有任何断言校验该值，因此 Worker 侧一旦改动（短名、`rev-parse --abbrev-ref`、保留换行），所有真实计划都会在 `checkPlan` 处失败，而两侧测试仍全绿。
   - 该规划器必须精确预测 `intended`：`actual` 要求六字段全部等于 `intended`，其中包括切换后的 `index` 摘要（例如把目标树写入临时 index 再摘要）；若宿主需要独立证据证明工作树干净，`files` 也必须改为真实工作树摘要而不是常量 `hash('[]')`。
   - `ManagedLocalGitConfiguration.Scope.from` 目前对 `"switchBranch"` **没有任何** `"refs"` 联动：它唯一的 refs 闸门来自 `REF_WRITES`，而 `switchBranch` 不在其中，因此 S3 必须补上显式联动及其测试。`workspaceGitWitness` 还必须改调三参 `WorkspaceGitLocalRunner.requireCapabilities(supervisor.capabilities(), needsRefs, needsSwitch)`。
   - 每次能力探测都会新起一个沙箱 Worker（`LinuxGitSupervisor.capabilities()`），一次 `switchBranch` 请求共探测三次（refs 检查、规划前、预留前）；S3 应决定是否按请求缓存能力字节，或接受这些额外进程。
   - 把 `intended.head` 绑定到同一次 `inspect("refs")` 快照（`checkVersion` 已在用）中目标分支的 `oid`，让错误的头预测在破坏性的 `git switch` **之前**就被拒绝，而不是等切换完成后只能落 `blocked` 并继续占用围栏。
   - 在 journal 行（intent 或 evidence）里持久化请求的分支名。当前 `intent` 只有 locator/physicalId/commonId/worktreeId/expectedHead/refsVersion，`blocked` 的切换无法在不知道分支名的情况下对账（只能拿 `intended.symbolicRef` 逐个哈希去猜）。
   - 把 `response("refs", ...)` 接受的分支名口径与 `switchBranch` 请求的正则对齐，或在投影里标注不可切换的分支，避免 UI 列出请求必然 `400` 的分支。
   - 给 `createBranch` 补上同类的 `name` 到 `refs` 绑定。它已通过 `REF_WRITES` 生产接线，但其计划只要求 `refs` 变化，并未要求新建的 ref 就是 `refs/heads/<name>`。
   - `WorkspaceGitCapabilities.ALLOWED_OPERATIONS` 与 `WorkspaceGitService.OPERATIONS` / `authorized(...)` 须以「仅工作区级（禁 `sessionId`）的 refs 家族写操作」口径接入 `switchBranch`。

## 验收标准

1. `WorkspaceGitMutationsWire.checkPlan` 校验 `before` 与 `intended` 均为合法六字段快照，并对 `switchBranch` 严格要求 `symbolicRef` 必变且 `intended.symbolicRef` 指向请求的分支、`refs`/`config`/`files` 不变、`head`/`index` 各自允许变化或不变。
2. `WorkspaceGitLocalRunner.REF_WRITES` 保持 `createBranch`/`addRemote`/`setRemote`/`removeRemote` 不变。
3. `WorkspaceGitLocalRunner` 将 `switchBranch` 路由至 `gitPlan`（`prepare`/`actual`）与 `gitRefs`（`run`），在 `gitPlan` `prepare` 之前及 `reserve` 之前强制校验 `workspaceGitSwitchPlan: 1`（连同既有四项能力位），旧 Worker 缺位时在 runner 层 fail-closed 抛 `503 workspace_git_unavailable`（经编排器收敛为 `409 workspace_git_conflict`），且绝不触发 `gitPlan` 读取或隔离域预留。
4. 链接会话工作区在 `WorkspaceGitAccess`（`resolve`/`recheck`/`recheckHeld`）、`WorkspaceGitMutations` 与 `WorkspaceGitLocalRunner`（`inspect`/`begin`）上均拒绝 `switchBranch`，无任何 supervisor 调用与 journal 写入。
5. `ManagedLocalGitConfigurationTest` 与 `ManagedWorkspaceGitConfigurationTest` 断言不受影响，生产配置默认仍拒绝 `switchBranch`。
6. 在 `WorkspaceGitMutationsTest`、`WorkspaceGitJournalTest`、`WorkspaceGitLocalRunnerTest` 与 `WorkspaceGitAccessTest` 中补齐上述全部场景的聚焦回归测试。
7. 被拒计划只有在两份快照都通过与线上一致的六字段格式校验时才写入 `failed` 行的 `rejectedBefore`/`rejectedIntended`；绝不写入 `proof`，计划形状非法或为 clone job 时省略，且一旦该计划已作为获批计划落库即清空。
