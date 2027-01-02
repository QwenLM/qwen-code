# Worktree 会话打开性能优化：`initialWorkingDir` 直达恢复、同目录跳过与仓库根目录缓存

[English](session-open-worktree-load-initial-cwd.md) | [简体中文](session-open-worktree-load-initial-cwd.zh-CN.md)

- **状态：** 已实现（本地切片 S1）
- **日期：** 2026-12-19

## 问题陈述

通过 `POST /session/:id/load`（或 `/resume`）打开已有的 worktree 绑定会话时，每次恢复在关键路径上存在三处重复开销：

1. **冷恢复 worktree 会话重复执行完整 `Config` 初始化：** `packages/cli/src/acp-integration/initial-cwd.ts` 与 `acpAgent.ts` 的 `newSessionConfig` 已支持通过已校验的 `initialWorkingDir` 直接在目标目录初始化会话（已在 `newSession` 接入，同时保持会话存储锚定在 `workspaceCwd`）。但 `loadSession` 与 `resumeSession` 从未透传 `initialWorkingDir`，导致每次冷恢复都先在主仓 `workspaceCwd` 完整跑一遍 `loadCliConfig` + `config.initialize()`，随后再被 `reconcileRestoredSessionWorktree` 调用 `changeSessionCwd`（`relocateWorkingDirectory`），二次重刷 `hookSystem`、`refreshHierarchicalMemory()`、`waitForMcpReady()` 与 `refreshMcpServers()`。
2. **已在目标目录时仍发送冗余 `changeSessionCwd` RPC：** 在 `reconcileRestoredSessionWorktree` 中，空闲会话（`!session.hasActivePrompt`）无论 `session.currentCwd` 是否已等于 `realTarget`（包括直达 `initialWorkingDir` 的冷恢复以及热 `attached` 会话），都会无条件发送跨进程 `runtime.bridge.changeSessionCwd(...)` RPC。
3. **每次恢复重复 spawn `git rev-parse --show-toplevel` 子进程：** `session-restore.ts` 在每次恢复时直接调用 `new GitWorktreeService(realWorkspace).getRepoTopLevel()`，即便工作区所属 Git 仓库根目录未发生变化，也持续在关键路径派生 `git` 子进程。

## 目标

- 沿 `session-restore.ts` → `acp-bridge`（`loadSession` / `resumeSession`）→ `acpAgent.ts`（`loadSession` / `resumeSession`）复用现有 `SESSION_INITIAL_CWD_META_KEY` 协议透传经完整前置校验的 `initialCwd`（`{ path, allowedRoots }`），使 worktree 冷恢复一步到位直接初始化在目标 worktree 中。
- 在 `reconcileRestoredSessionWorktree` 中，只要规范路径 `session.currentCwd === realTarget`，直接跳过 `runtime.bridge.changeSessionCwd(...)` 跨进程 RPC，同时完整保留 strict sidecar 重校验、`Worktree sidecar changed during restore`、归属锁与 `hasActivePrompt` 围栏。
- 新增 `repo-top-level-cache.ts`，按规范化 `realWorkspace` 用有界 LRU 缓存 `GitWorktreeService.getRepoTopLevel()` 结果，通过轻量 `.git` 与目录 `lstat` 签名校验叠加 TTL 兜底，消除每请求 `git` 子进程开销。
- 与不支持恢复期 `SESSION_INITIAL_CWD_META_KEY` 的旧版 ACP 子进程保持完全向后兼容。

## 非目标与边界

- 不触碰 `acp-bridge` 中的 `session-detached-retention.ts`、`refreshedReplayFieldsFor` 或 `attached` replay 分支。
- 不触碰 `run-qwen-serve.ts`、`routes/session.ts`、`transcript-routes.ts`、`packages/core/**`、`packages/sdk-typescript/**` 与 `packages/web-shell/**`。
- 绝不放宽 symlink 逃逸包含检查、folder trust、归档状态、归属 marker 校验或 worktree reset/transfer 串行锁围栏。

## 方案设计

### 1. `session-restore.ts` 的前置 Opt-In 严格校验

在 `restoreSessionCore` 获取 worktree 归属锁（`acquireWorktreeOwnershipOp`）并在锁内读出权威 strict Part 4A sidecar（`sidecarUnderLock`）后，调用 `resolveInitialWorktreeCwdForRestore(...)`。

`resolveInitialWorktreeCwdForRestore` 严格采用 fail-closed opt-in 策略：任何校验不通过均返回 `undefined`（永不抛错，从而 100% 保持现有 HTTP 错误码、非 Channel 恢复缺失 marker 的子进程自愈逻辑以及 detach/kill 清理语义）：

- 要求 `runtime.trusted === true`、`runtime.provenance !== 'live-conversation'`，且恢复来源不属于 standalone 或 `agent-host`。
- 要求为严格 Part 4A sidecar（`workspaceCwd !== undefined`、`supersededBy === undefined`、`worktreeRemoved === undefined`）并已持有 `heldWorktreeOwnershipLockKey`。
- 校验 `fs.realpathSync(sidecar.workspaceCwd) === realWorkspace`、`fs.realpathSync(sidecar.originalCwd)` 位于 `workspaceRoots`（`[realWorkspace, realRepoTop?]`）内，且 `realTarget === heldWorktreeOwnershipLockKey`。
- 对每个候选 `baseDir` 单独调用 `isWorktreePathInManagedRoots(realTarget, [baseDir], parsedWorktreeRoot)` 构建 `allowedRoots`，确保只透传通过包含与 symlink/junction 围栏校验的规范化托管根目录。
- 通过 `fs.promises.lstat(realTarget)` 确认目标为磁盘上的真实目录（`lstat` 的 `isDirectory()`，同步拒绝符号链接与非目录），避免普通文件或已删除路径进入 ACP `initial-cwd` 路径。
- 通过 `readWorktreeSessionMarkerStrict(realTarget)` 确认归属 marker 为 `{ state: 'valid', sessionId: restoredStorageSessionId }`。若 marker 缺失（例如非 Channel 恢复等待子进程补写自愈）或归属其他会话，则省略 `initialCwd`，回退到既有恢复后对账路径。

当 `initialCwd` 校验通过后，随 `deferAutomaticWorkUntilCwdRestore: true` 一并传给 `runtime.bridge.loadSession(...)` 与 `runtime.bridge.resumeSession(...)`。

### 2. `packages/acp-bridge` 协议透传

- 在 `packages/acp-bridge/src/bridgeTypes.ts` 的 `BridgeRestoreSessionRequest` 中新增可选字段 `initialCwd?: { path: string; allowedRoots?: string[] }`（并在 `BridgeStandaloneRestoreSessionRequest` 中显式 `Omit`）。
- 在 `packages/acp-bridge/src/session-control-plane.ts`（`doLoadSession` 与 `doResumeSession` 共用的 `restoreSession`）中：
  - 仅在 `engine !== 'managed'` 时透传 `initialCwd`（managed 引擎永不透传）。
  - 在 ACP 请求 `_meta` 中附带 `SESSION_INITIAL_CWD_META_KEY`。
  - 通过 `harness.extractAppliedInitialCwd(state, restoreInitialCwd)` 从子进程响应 `_meta` 提取已落地路径并传入 `createSessionEntry(..., { effectiveCwd })`。
  - 在冷恢复返回对象 `restored` 中，当 `entry.effectiveCwd !== entry.workspaceCwd` 时同步返回 `currentCwd: entry.effectiveCwd`。
  - 若旧版 ACP 子进程未回传 `_meta[SESSION_INITIAL_CWD_META_KEY]`（或回传非法/未经请求的值），`extractAppliedInitialCwd` 返回 `undefined`，`effectiveCwd` 保持 `workspaceCwd` 且 `restored.currentCwd` 为 `undefined`。

### 3. `packages/cli/src/acp-integration` 直接初始化与延迟自动任务协调

- 在 `packages/cli/src/acp-integration/initial-cwd.ts` 新增 `resolveRestoreCwd(...)` 与 `withMeta(...)`，直接复用 `resolveInitialSessionWorkingDir(...)` 与 `responseMeta(config, initialWorkingDir)`。
- 在 `packages/cli/src/acp-integration/acpAgent.ts`（`loadSessionWithProfiler` 与 `resumeSessionWithProfiler`）中：
  - 在确认 `persistedSessionId` 存在之后、`adoptRequestSettings` 与 `newSessionConfig` 之前调用 `initialCwd.resolveRestoreCwd(...)`。
  - 将 `initialWorkingDir` 直接传入 `this.newSessionConfig(...)`（其内部已执行 `initialCwd.assertConfigAllowed(config, initialWorkingDir)`，并保持 `SessionService` 锚定于 `params.cwd`）。
  - 向 `createAndStoreSession(...)` 传递 `deferAutomaticWorkUntilCwdRestore: deferAutomaticWorkUntilCwdRestore && !initialWorkingDir`。
  - 通过 `initialCwd.withMeta(...)` 将 `_meta[SESSION_INITIAL_CWD_META_KEY]` 合并进响应（`loadSession` 中位于 `assertLoadResponseFitsFrame` 之前）。

### 4. `reconcileRestoredSessionWorktree` 同目录跳过 `changeSessionCwd`

- 在 `reconcileRestoredSessionWorktree` 中：
  - 严格 sidecar 重读（`Worktree sidecar changed during restore`）、归属锁键核对、workspace/originalCwd 核对、包含校验、marker 校验与 `hasActivePrompt` 检查全部无条件照常执行。
  - 空闲 strict Part 4A 分支将 `runtime.bridge.changeSessionCwd(...)` 收敛为 `else if (session.currentCwd !== realTarget)`：当 `session.currentCwd === realTarget`（冷恢复 `initialWorkingDir` 一步到位或热 `attached` 已在目标目录）时直接跳过 RPC，但照常执行 `setSessionWorktree`、`assertRuntimeGenerationOpen?.()`、`session.worktree` 与 `session.worktreeState = 'persisted-v1'`。
  - legacy 工具 worktree 分支同样改为 `!session.hasActivePrompt && session.currentCwd !== worktree.path`。
  - 当 `session.currentCwd !== realTarget`（旧版 ACP 子进程、非 Channel 补写 marker、非信任 runtime 或目录漂移）时无缝回退执行原有的 `changeSessionCwd`。

### 5. 有界仓库根目录缓存（`packages/cli/src/serve/server/repo-top-level-cache.ts`）

- 按规范化 `realWorkspace` 作为键存入有界 LRU Map（默认 `maxEntries = 128`、`ttlMs = 60_000`）。
- **失效签名机制：**
  - 正向命中（`repoTop !== null`）记录从 `realWorkspace` 上溯至 `repoTop` 每一级目录的 `lstat`（`dev:ino`，拒绝 symlink 与非目录）及 `.git` 的 `lstat` 签名：
    - `.git` 目录：记录 `dev:ino:mode` 及 `.git/HEAD` 存在性与类型（切换分支重写 `HEAD` 不误失效；删除 `.git` 或 `.git/HEAD` 立即失效）。
    - `.git` 普通文件（worktree/submodule gitfile，≤ 4 KiB）：记录 `lstat` 字段、文件原始内容，以及解析出的 `gitdir:` 目标目录的 `lstat` 与 `HEAD` 类型。
    - `.git` 符号链接：记录 `lstat` 字段、`readlink` 目标以及目标 `stat`。
  - 工作区普通文件增删改不改变目录 `dev:ino` 与 `.git`，保持缓存命中。
  - 在 `realWorkspace` 或任意中间祖先目录执行 `git init` 会把该层 `.git` 从 `absent` 变为存在，立即失效。
  - 负向结果（`null`）仅在完整扫描至文件系统根目录且全链路无 `.git` 时缓存；存在 `.git` 时的瞬态 `null` 与 loader 抛错绝不缓存。
  - 无法验证或包含符号链接祖先的路径直接绕过缓存。
  - 调用前后双快照比对，避免 `git` 执行期间发生并发目录变更时缓存脏值。

## 设计决策与依据

1. **为何请求侧仍同时发送 `deferAutomaticWorkUntilCwdRestore: true` 与 `initialCwd`，并由子进程按 `!initialWorkingDir` 解除？**
   旧版 ACP 子进程会忽略恢复请求的 `SESSION_INITIAL_CWD_META_KEY`，但仍识别 `DAEMON_DEFER_AUTOMATIC_WORK_UNTIL_CWD_RESTORE_META_KEY`。保留该标志可确保旧子进程在 `changeSessionCwd` 回退前仍暂挂自动任务；而支持 `initialWorkingDir` 的新子进程在构造期即已落位到 worktree，解除 `cwdRestorePending` 可避免跳过 `changeSessionCwd` 后永远无法调用 `releaseAutomaticWorkAfterCwdRestore()` 而锁死后续 prompt 与定时任务。同时 daemon 侧 `automaticWorkDeferred` 仍保持为 `true`，确保恢复中途 sidecar 变更仍触发 `Worktree sidecar changed during restore` fail-closed 清理。
2. **为何前置透传 `initialCwd` 前必须执行真实目录 `lstat` 与 marker 归属校验？**
   若跳过 marker 校验，未获归属授权的 worktree 会在 `reconcileRestoredSessionWorktree` 拒签前先执行 `config.initialize()`；要求 `lstat(realTarget).isDirectory()` 可防止普通文件或已删除目录在 ACP 侧返回带宿主机绝对路径的 `directory_not_found`，维持脱敏后的 409 错误语义，同时也避免对非磁盘合成路径做多余 marker 读取。
3. **为何保持 `acpAgent.ts` 与 `session-control-plane.ts` 改动极简？**
   两文件均超过 5,000 行并受仓内 TypeScript 体积棘轮（`scripts/ts-file-size-ratchet.mjs`）保护。将核心逻辑沉淀至 `initial-cwd.ts` 与 `repo-top-level-cache.ts`，使两个超大文件净增严格控制在 ≤ +25 行以内。

## 约束、风险与缓解

- **前置校验与子进程 `loadSession` 之间的 TOCTOU：** 通过全程持有 `acquireWorktreeOwnershipOp` 锁、子进程侧 `initial-cwd.ts` 独立复核 `fs.realpath` / `allowedRoots` / folder trust，以及恢复后 `reconcileRestoredSessionWorktree` 二次重读 sidecar 与 marker 形成多层纵深防御。
- **Managed / standalone / agent-host 会话：** 在 daemon（`session-restore.ts` / `acp-bridge`）与子进程（`initial-cwd.ts`）双侧显式拦截排除。
- **体积棘轮与文件边界：** 通过 `node scripts/ts-file-size-ratchet.mjs --base 202fdcdb5a0a3278b4c82d34c6e287ff00ccc0b5` 强制门禁校验。

## 验证计划与验收标准

1. 合法 Part 4A worktree 会话冷 `load` / `resume` 透传 `initialCwd`、`loadCliConfig` 直接收到 `initialWorkingDir`、响应回传 `_meta[SESSION_INITIAL_CWD_META_KEY]`、不锁死 `cwdRestorePending`、`changeSessionCwd` 调用 0 次，且 `GitWorktreeService.getRepoTopLevel` 跨前置校验、对账与二次打开仅触发 1 次。
2. 旧版 ACP 子进程不回传 `_meta[SESSION_INITIAL_CWD_META_KEY]` 时无缝回退至 `changeSessionCwd`（1 次），且保留 `deferAutomaticWorkUntilCwdRestore` 行为。
3. 热 `attached` 会话已在 `realTarget` 时，strict Part 4A 与 legacy sidecar 路径均跳过 `changeSessionCwd`（0 次），同时保留全部严格校验。
4. 对抗 fail-closed 用例全部通过：symlink 逃逸 `allowedRoots`、未信任 folder trust、受限沙箱、他人归属 marker、Channel 与非 Channel 缺失 marker、普通文件目标、非信任 runtime、外工作区 sidecar、已 superseded sidecar 以及恢复中途删除 sidecar。
5. `repo-top-level-cache` 单测覆盖缓存命中、`.git` 目录/HEAD/gitfile/gitdir 目标失效、子目录嵌套 `git init` 失效、非 git 目录 `null` 缓存与 `git init` 失效、瞬态异常不缓存、有界 LRU 淘汰与 TTL 过期。
6. 受影响包构建、typecheck、既有与新增聚焦 vitest、ESLint/Oxlint/Prettier 与 `ts-file-size-ratchet.mjs` 全部退出码 0。
