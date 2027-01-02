# 托管 Git D76：`switchBranch` 显式装配、双隔离模式与未结算会话围栏

> Languages: [English](managed-git-d76-switch-wiring.md) | **中文**

## 状态

- 阶段：Phase 3 — 本地工作区检出 `switchBranch` 装配（切片 D76）
- 基线为 D74（`6c1cd0ec24d`），OpenAPI 版本为 `1.199.0`。
- 默认状态：**默认关闭**（须由运维显式 opt-in 开启；绝不向会话工作区开放）

## 背景与动机

切片 D74 已在 `WorkspaceGitMutations` 与 `WorkspaceGitLocalRunner` 中落地了 `switchBranch` 的计划校验不变量（`refs`/`config`/`files` 不可变、`symbolicRef` 必须变更）以及 `workspaceGitSwitchPlan: 1` 执行器能力门控。在允许运维显式为本地工作区默认检出开启纯离线 `switchBranch` 之前，还存在三处服务端装配缺口：

1. **Linux 沙箱隔离（`runtime-local`）**：`LinuxGitSupervisor` 此前对所有检出均采用 `--ro-bind /checkout` 叠加仅 `--bind /checkout/.git` 可写。该约束对既有 9 项操作（`preview`、`stage`、`unstage`、`commit`、`refs`、`createBranch`、`addRemote`、`setRemote`、`removeRemote`）完全必要（它们不改写工作树文件），但会阻断 `git switch` / `git checkout` 在跨树提交切换时更新工作树跟踪文件。
2. **回合间隙并发策略与准入前卫生（`persistence`）**：既定并发策略为**允许回合间隙干净即切**——工作区默认检出无在跑回合、无未结算会话态且工作树干净时允许切换分支，无需关闭空闲 `ACTIVE` 会话。此前存在两点不足：
   - `WorkspaceGitFence.requireIdle` 仅拦截 `ACCEPTED`/`RUNNING`/`CANCELLING` 回合及活跃运行时/工具执行，未拦截 `ma_turn.status = 'RECOVERY_BLOCKED'`、未结算用户消息 `ma_user_message.state IN ('queued','claimed','recovery_blocked')`、未过期待审批动作 `ma_session_record`（`record_kind = 'ACTION' AND state = 'requested'`）、`ma_session.status = 'IMPORTING'` 以及未结 `SESSION_COMMAND` 收据（`ma_request_receipt`）。
   - `WorkspaceGitMutations.handle` 在调用 `fence.acquire(...)` 之前即向 `ma_workspace_git_journal` 写入 `pending` 行，导致在跑回合或未结算态下请求先写 `pending` 脏行，且可重试的 `workspace_busy` 被折叠成泛化的 `409 workspace_git_conflict`。
3. **显式 opt-in 装配与 OpenAPI 能力投影（`contracts`、`server`、`web-shell`）**：`WorkspaceGitCapabilities.ALLOWED_OPERATIONS`、`ManagedLocalGitConfiguration`、`WorkspaceGitService` 与 OpenAPI `WebShellGitOperations` 尚未允许工作区级显式 opt-in `switchBranch`，也未在启动装配 witness 时按需校验 `workspaceGitSwitchPlan: 1`。

## 目标与非目标

### 目标

- 既有 9 项 Git 操作严格保持 `--ro-bind /checkout` + 仅 `/checkout/.git` 可写（只读操作保持纯 `--ro-bind /checkout`），绝不放宽。
- 在 `LinuxGitSupervisor` 中为纯离线 `gitRefs` + `operation == "switchBranch"` 写阶段引入受限的可写 `/checkout` 隔离模式，同时保证只读 `gitPlan`（`prepare`/`actual`）即使对 `switchBranch` 也严格保持 `--ro-bind /checkout` 只读。
- 在 `WorkspaceGitFence` 中落实回合间隙干净即切策略：拦截全部未结算会话态，同时放行空闲 `ACTIVE` 会话。
- 在 `WorkspaceGitMutations.handle` 写入 `pending` journal 行之前增加轻量空闲预检，避免写入脏行并直接透传可重试 `workspace_busy`，同时严格保留 `WorkspaceGitFence.acquire` 在 `ma_storage_owner FOR UPDATE` 事务内的权威 `requireIdle` 防 TOCTOU。
- 允许 `git-index-operations` 显式 opt-in `switchBranch`（须同时包含 `preview` 与 `refs`，默认关闭），启用时按需校验 `workspaceGitSwitchPlan: 1`，仅按工作区维度投影 `switchBranch`（严禁在 `session` 投影暴露），并同步更新 OpenAPI `WebShellGitOperations`（`1.200.0`）及 Web Shell 生成类型。

### 非目标

- 默认开启 `switchBranch`，或向会话工作区（`sessionId` / `session` 投影）开放 `switchBranch`。
- 联网 Git 操作（`fetch`、`pull`、`push`、`setUpstream`、`createPr`）或出口套接字装配（由远端同步切片独立处理）。
- 数据库表结构迁移（全部涉及表与索引均已存在于 `V1__managed_schema.sql`）。

## 设计决策

### 1. `LocalGitSupervisor` / `LinuxGitSupervisor` 双隔离模式

- **向后兼容接口（`LocalGitSupervisor`）**：保持 `Domain reserve(Path checkout)` 签名与语义不变，继续服务既有 9 项操作；新增默认失效关闭方法 `default Domain reserveSwitchBranch(Path checkout)`（未实现时抛出 `IllegalStateException`）。
- **见证与执行器路由（`WorkspaceGitWitness`、`WorkspaceGitLocalRunner`）**：
  - `WorkspaceGitWitness.Attempt` 保留 `reserve(Path root)` 并新增 `reserveSwitchBranch(Path root)`（返回 `null` 时按 `503 workspace_git_unavailable` 失效关闭）。
  - `WorkspaceGitLocalRunner.prepare` 在 `operation == "switchBranch"` 时调用 `claim.attempt.reserveSwitchBranch(root)`，其余写操作继续调用 `claim.attempt.reserve(root)`。
  - `prepare` 与 `actual` 阶段的 `gitPlan` 继续走 `supervisor.read(root, request)`，恒定使用 `AccessMode.READ_ONLY`（严格 `--ro-bind /checkout`，无 `--bind`）。
- **受限可写检出模式（`LinuxGitSupervisor`）**：
  - `AccessMode.CAPABILITIES`：不挂载检出目录，仅执行 `--help`。
  - `AccessMode.READ_ONLY`：仅 `--ro-bind checkout /checkout`（覆盖 `preview`、`refs` 以及含 `switchBranch` 在内的全部 `gitPlan` `prepare`/`actual`）。
  - `AccessMode.GIT_DIR_WRITE`（`reserve`）：`--ro-bind checkout /checkout` + `--bind checkout/.git /checkout/.git`。
  - `AccessMode.SWITCH_BRANCH_CHECKOUT`（`reserveSwitchBranch`）：`--bind checkout /checkout`，同时保持 `--unshare-net`、`--cap-drop ALL`、`--ro-bind image /`、`--tmpfs /tmp`、符号链接/链接工作树 `.git` 文件拒绝以及零出口套接字。
  - **派发载荷守卫**：在 `SWITCH_BRANCH_CHECKOUT` 模式下，`Unit.dispatch` 在拉起 `bwrap` 之前使用开启 `STRICT_DUPLICATE_DETECTION` 与 `FAIL_ON_TRAILING_TOKENS` 的严格 JSON 解析校验请求体，要求：
    - 顶层键严格限定于离线 probe 信封白名单（`protocolVersion`、`operation`、`nodeId`、`stateDirectory`、`root`、`allowedRoots`、`cwdRelative`、`localRootIdentity`、`gitRefs`），直接拒绝 `gitPlan`、`gitIndex`、`gitClone`、`git`、`sessionFileScope`、`egressSocket` 及任意未知字段；
    - 存在时须满足 `operation == "probe"`、`root == "/checkout"`、`cwdRelative == "."`、`allowedRoots == ["/checkout"]`；
    - `gitRefs` 必须为对象且 `operation == "switchBranch"`，内部键严格限定于 `protocolVersion`、`operation`、`name`、`expectedHead`、`refsVersion`；
    - 任意违规均立即消费单次域并抛出 `IllegalStateException`，绝不启动 `bwrap`。

### 2. 未结算会话态围栏与准入前快速空闲预检

- **扩展 `WorkspaceGitFence.requireIdle`**：在既有子工作区、控制派发、活跃回合、运行时会话、挂载操作与工具执行检查基础上，对共享同一 `(tenant_id, workspace_storage_id)` 的会话补充拦截（抛出可重试 `workspace_busy`）：
  - `ma_session.status = 'IMPORTING'`；
  - `ma_turn.status = 'RECOVERY_BLOCKED'`（与 `ACCEPTED`、`RUNNING`、`CANCELLING` 并列；生产把 parked 回合写成 `RUNNING` + `*_recovery_blocked` 错误码，该状态属额外防御）；
  - `ma_user_message.state IN ('queued', 'claimed', 'recovery_blocked')`；
  - 未过期待审批 `ma_session_record`（`record_kind = 'ACTION' AND state = 'requested'`），以数据库时钟 `ManagedSchemaTime.SQL_NOW` 判定 `options_json.expiresAt > now`（缺失、非整型或畸形 JSON 一律失效关闭拦截；已过期 `expiresAt <= now` 或已结算动作放行）；
  - `ma_operation` 里的会话操作尚未进入 `COMPLETED` 或 `FAILED`，包括没有命令回执的 `CLOSE`。
  - 未结 `SESSION_COMMAND`（`ma_request_receipt` 中 `namespace = 'SESSION_COMMAND' AND state = 'PENDING'`）。
- 新提交的工作区消息在幂等重放检查后、入队事务内取得存储所有者共享锁。Git 先持锁时，提交返回 `workspace_busy`。消息先提交时，Git 取得锁后能看到队列并拒绝切换。重放已有回执无需重新入队。
- **放行空闲 `ACTIVE` 会话**：当 `ACTIVE` 会话仅存在终态回合（`COMPLETED`/`FAILED`/`CANCELLED`）、已消费/撤回用户消息（`consumed`/`withdrawn`）、已过期或已结算动作、已结 `SESSION_COMMAND` 且无活跃运行时会话/工具执行时，允许切换分支。
- **准入前轻量预检（`WorkspaceGitFence.checkIdle` + `WorkspaceGitMutations.handle`）**：
  - `WorkspaceGitMutations.handle` 在写变更将 `beforeAdmission` 置为 `false` 并调用 `journal.admit(...)` 之前调用 `fence.checkIdle(target.binding(), target.physicalId())`（只读 `preview`/`refs` 不受影响）。
  - 工作区繁忙或存在未结算会话态时直接抛出可重试的 `RuntimeBrokerException("workspace_busy")`，既不在 `ma_workspace_git_journal` 留下 `pending` 脏行，也不会被折叠为 `409 workspace_git_conflict`。
  - 已准入的同一 `requestId` 会跳过该预检（`WorkspaceGitJournal.admitted`）并直接重放已记录结果：响应丢失后在新回合运行期间重试，仍返回缓存结果而非 `workspace_busy`。
  - 预检是尽力而为：若回合在预检与 `acquire` 之间启动，仍会以 `409 workspace_git_conflict` 失败，并只留下可由同一 `requestId` 重放恢复的 `pending` 行。
  - `WorkspaceGitFence.acquire(...)` 内持有 `ma_storage_owner FOR UPDATE` 行锁的权威 `requireIdle` 完整保留，彻底防止预检与加锁之间的 TOCTOU 竞态。
  - 该预检与扩大的未结算态拦截覆盖所有 LOCAL 写操作；只读 `preview`/`refs` 不经过围栏。

### 3. 显式 opt-in 装配、能力投影与 OpenAPI 契约

- **`WorkspaceGitCapabilities`**：
  - `ALLOWED_OPERATIONS` 新增 `"switchBranch"`。
  - 在 `WorkspaceGitCapabilities.project(...)` 中显式过滤 `"switchBranch"`，确保即使自定义实现试图在 `session(...)` 返回 `"switchBranch"` 也绝不会泄漏到会话投影。
- **`WorkspaceGitService`**：
  - `OPERATIONS` 采用与 OpenAPI `WebShellGitOperations` 一致的确定性顺序，并由 `ALLOWED_OPERATION_ORDER` 派生。
  - 仅在 `workspace(...)` 按工作区维度暴露已同时授权 `preview`、`refs` 与 `switchBranch` 的能力；`session(...)` 恒定返回空列表，`handle(...)` 恒定拒绝携带 `sessionId` 的请求。
  - 能力投影与直接请求均要求解析后的检出目录为已创建 LOCAL 工作区的默认根目录 `.`。即使显式授权了子目录仓库的上下文，也不能在该目录切换分支。
- **`ManagedLocalGitConfiguration`**：
  - `Scope.from(...)` 允许在 `git-index-operations` 中显式配置 `switchBranch`，但必须同时包含 `preview` 与 `refs`（默认关闭；联网操作继续拒绝）。
  - `workspaceGitWitness`（通过包级 `createWitness(Scope, LocalGitSupervisor)`）改用 D74 三参 `WorkspaceGitLocalRunner.requireCapabilities(capabilities, needsRefs, needsSwitch)`：仅当显式开启 `switchBranch` 时强制要求 `workspaceGitSwitchPlan: 1`，未开启时兼容既有 worker。
- **OpenAPI 与 Web Shell 生成类型**：
  - `managed-agent-public-api.openapi.json` 的 `WebShellGitOperations` 枚举新增 `"switchBranch"`，`info.version` 从 `1.199.0` 升至 `1.200.0`。文件仍小于 1 MiB，`managed-surface.txt` 路径不变。
  - 同步更新 `packages/web-shell/client/components/managed/generated/managed-agent-api.ts` 中 `WebShellGitOperations` 单处枚举定义。
  - 会话作用域的 `WebShellWorkspaceGitMutateRequest` 变体收窄为 `["createBranch"]`，仅在 workspace 变体保留 `["createBranch", "switchBranch"]`。

## 约束与不变量

- `switchBranch` 默认关闭，必须通过 `git-index-operations` 显式配置（且同时包含 `preview` 与 `refs`）才可启用。
- 原有 9 项操作永不获得可写 `/checkout` 挂载；只读 `gitPlan`（`prepare`/`actual`）始终运行在 `--ro-bind /checkout` 下。
- 会话工作区与 `session` 能力投影永不暴露、也永不执行 `switchBranch`。
- 运行时依赖：D73（#23730）提供的 Worker 宣告 `workspaceGitSwitchPlan: 1`；在其合入前，显式 opt-in 会失效关闭并禁用本地 Git witness（影响全部 LOCAL Git 操作，而不只是 `switchBranch`）。
- 启用前须部署包含路径深度检查的 #23730 worker。准备阶段应拒绝达到 128 段（含文件名）的目标路径，在释放存储所有者锁后保持原分支不变。127 段仍允许切换。Java 的写后遍历检查保留。
- 空闲切换假设部署在回合之间释放 runtime 会话；若某部署跨回合保活 runtime 会话，该 `ACTIVE` 会话整个生命周期都会报告 `workspace_busy`。
- Harness 铸造的 `expiresAt` 与围栏使用的数据库时钟必须保持同步；偏差过大会让未过期的审批被当作已过期。
- 符号链接目标：D73（#23730）Worker 在 `gitPlan` `prepare` 阶段直接拒绝目标树含跟踪符号链接（`120000`）的 `switchBranch`；此时围栏已取得，但尚未记录任何 `isolationId`、也未启动可写 `/checkout` 绑定，拒绝会释放围栏且不留下 `blocked` 行。若绕过或 Worker 回归导致 `run` 后仍出现符号链接，`WorkspaceGitAccess.checkTree` 会失效关闭：请求返回 `409 workspace_git_conflict`，journal 保持 `blocked`，`ma_storage_owner.holder_id` 保持占用直至人工对账；`checkTree` 永不放宽。
- 不引入数据库迁移、不新增对外 HTTP 路径；OpenAPI 文档严格小于 `1,048,576` 字节。

## 验收标准

1. `LinuxGitSupervisorTest` 覆盖：`read`（含 `switchBranch` `gitPlan`）仅 `--ro-bind /checkout`、`reserve` 维持 `--ro-bind /checkout` + `--bind /checkout/.git`、所有模式均保留 `--unshare-net`、且仅 `reserveSwitchBranch` 对合法离线 `gitRefs`/`switchBranch` 请求启用 `--bind /checkout`，非法/混入 `gitPlan`/`sessionFileScope`/出口字段/重复键载荷在 `bwrap` 启动前被拒绝，以及 `LocalGitSupervisor.reserveSwitchBranch` 默认失效关闭。
2. `WorkspaceGitWitnessTest` 与 `WorkspaceGitLocalRunnerTest` 覆盖：`switchBranch` 走 `reserveSwitchBranch`（绝不走 `reserve`），其余写操作走 `reserve`（绝不走 `reserveSwitchBranch`）。
3. `WorkspaceGitFenceTest`（及 `WorkspaceGitFenceMySqlIT`）覆盖：`checkIdle` 与 `acquire` 均拦截 `RECOVERY_BLOCKED` 回合、`queued`/`claimed`/`recovery_blocked` 用户消息、未过期/畸形 `ACTION`、`IMPORTING` 会话及 `PENDING` `SESSION_COMMAND`，并放行空闲 `ACTIVE` 会话与已过期动作。
4. `WorkspaceGitMutationsTest` 覆盖：未结算会话态在写 journal 前即返回可重试 `workspace_busy` 且 `ma_workspace_git_journal` 零脏行；工作区繁忙时只读 `preview`/`refs` 仍成功；空闲 `ACTIVE` 会话可顺利完成 `switchBranch`；并覆盖 Worker 在 `prepare` 拒绝符号链接目标时 journal 为 `failed` 且无 owner holder，而 `run` 后遗留符号链接使 journal 变为 `blocked` 并保持 `ma_storage_owner.holder_id` 占用。
5. `ManagedLocalGitConfigurationTest`、`ManagedWorkspaceGitConfigurationTest`、`WorkspaceGitProjectionTest` 与 `ManagedAgentApiContractTest` 覆盖：显式 opt-in（`preview` + `refs` + `switchBranch`）、缺 `workspaceGitSwitchPlan: 1` 启动拒绝、仅工作区投影暴露（`session` 投影永不含 `switchBranch`）、OpenAPI 枚举一致与 `< 1 MiB` 体积门禁。
