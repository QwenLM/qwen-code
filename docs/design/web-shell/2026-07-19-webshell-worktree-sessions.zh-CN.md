# Web Shell Worktree 隔离会话

[English](2026-07-19-webshell-worktree-sessions.md) | [简体中文](2026-07-19-webshell-worktree-sessions.zh-CN.md)

## 背景

当前 Web Shell 的一个 workspace 同一时间只能有效地跑一个任务：所有 session 共享同一个 working tree，agent 的文件编辑、`git add`、`git checkout` 等操作直接作用于主目录。如果用户想同时推进两个独立任务（比如"修 bug A"和"实现 feature B"），两个 session 会互相踩踏——一个改了 `foo.ts`，另一个也在改 `foo.ts`，结果不可预测。

CLI 侧已有 worktree 基础设施：

- `enter_worktree` / `exit_worktree` 工具：agent 可以在会话中手动创建和退出 worktree，但这是 **tool 级别** 的——需要 agent 自己调用，且 worktree 内的 cwd 切换靠 model 记住路径前缀，不是真正的会话级 cwd。
- `GitWorktreeService`（`packages/core/src/services/gitWorktreeService.ts`）：成熟的 worktree 生命周期管理——创建（`createUserWorktree`）、slug 生成与校验、分支命名（`worktree-<slug>`）、session marker、symlink 目录、目录清理（`removeWorktree(worktreePath, signal?)` 仅删目录，`removeUserWorktree(slug, { deleteBranch: true })` 同时删 worktree 与分支）、启动时孤儿扫描（`cleanupStaleAgentWorktrees`）。
- agent 工具的 `isolation: "worktree"`：子 agent 可以在隔离 worktree 中运行，结果通过 branch 返回。

但这些都是 **会话内** 或 **子 agent** 级别的。用户想要的是：**创建 session 时自动隔离**——点"新建会话"，session 直接在自己的 worktree 里工作，主目录干净，多个 session 可以真正并行。

## 目标

- 创建 session 时可选"worktree 隔离"：daemon 自动创建 git worktree，并让会话一步直接在经过校验的目标 worktree 目录中初始化，同时将工作区级持久化与策略状态继续锚定在主 workspace 上。
- 同一 workspace 的多个 worktree session 可以真正并行，互不干扰。
- 主目录保持干净——agent 的所有文件操作发生在 worktree 里。
- 复用 `GitWorktreeService` 已有能力，不重新实现 worktree 管理。
- session 列表和 git chip 能区分 worktree session 和普通 session。
- worktree 生命周期与 session 绑定：session 结束时提示清理或保留。
- 向后兼容：不传 worktree 参数时行为完全不变；旧版 ACP 子进程自动回退到 spawn 后 `changeSessionCwd`。

## 非目标

- 不做 merge-back UI（worktree 的改动合回主分支）。agent 可以在终端里做 `git merge` / `git rebase`，UI 层面的合并工作流属于后续增量。
- 不做 worktree 之间的文件对比或冲突解决。
- 不改变 `enter_worktree` / `exit_worktree` 工具的行为——它们继续作为会话内的手动 worktree 管理工具。
- 不在非 git 仓库下提供 worktree 隔离（worktree 是 git 概念）。
- 不做 worktree 的远程同步（push/pull）。

## 现状链路

### session 创建

```text
Web Shell UI (createSession)
  → SDK DaemonClient.createSession({ workspaceCwd, ... })
  → POST /session  (routes/session.ts)
  → resolveRuntimeForSessionCreation(body)
      → workspaceRegistry 解析 workspace runtime
  → bridge.spawnOrAttach({ workspaceCwd, ... })
  → spawnChannel: spawn(cliEntry, { cwd: workspaceCwd })
      → ACP 子进程以 workspaceCwd 为进程 cwd 启动
```

关键约束：`workspaceCwd` 必须是 `workspaceRegistry` 中已注册的 workspace。worktree 路径（如 `<repo>/.qwen/worktrees/my-task/`）不在注册表中，不能替代 `workspaceCwd` 作为通道子进程的启动目录或会话存储根。

### worktree 基础设施

- `GitWorktreeService.createUserWorktree(slug, baseBranch?, opts?)`：创建 worktree（`detached: true` 时以 detached HEAD 创建并返回 `branch: ''`，否则建分支 `worktree-<slug>`），返回 `{ success, worktree: { path, branch } }`。
- 默认 worktree 存放路径：`<repoRoot>/.qwen/worktrees/<slug>/`（或自定义 `worktree.root`）。
- `writeWorktreeSessionMarker(path, sessionId)`：写入 `.qwen-session` 属主标记。
- `GitWorktreeService.removeWorktree(worktreePath, signal?)` 仅删除 worktree 目录且不删分支；`GitWorktreeService.removeUserWorktree(slug, { deleteBranch: true })` 同时删除用户命名的 worktree 及其分支。
- `GitWorktreeService.cleanupStaleAgentWorktrees()`：启动孤儿扫描仅匹配超过 30 天的 `^agent-[0-9a-f]{7}$` slug（`worktreeCleanup.ts`）；`POST /session`（使用 `generateAutoSlug()` 且显式拒绝 agent 形状 slug）创建的用户命名 worktree 由按数量有界回收的 retention sweeper 管理（`worktree.maxRetained`，默认 `DEFAULT_RETENTION_COUNT = 15`，`worktree-retention.ts`）。
- `WorktreeSession` sidecar（`worktreeSessionService.ts`）：`{ slug, worktreePath, worktreeBranch, originalCwd, workspaceCwd?, originalBranch, originalHeadCommit, worktreeBase?, carriedEntries? }`，存于 `<chatsDir>/<sessionId>.worktree.json`，用于 `--resume` / reload 恢复上下文。
- `Config.relocateWorkingDirectory(newDir)`：运行时切换 cwd 的方法（ACP 模式跳过 `process.chdir` 并通过 `skipArtifactMigration: true` 把 `Storage` 留在主 workspace），保留为旧版 ACP 子进程的回退路径。

### git 状态绑定

- `WorkspaceGitState`（daemon，`workspace-git-state.ts`）：每个 workspace 一个 entry，用 `watchRepoBranch(workspaceCwd)` 监听 branch 变化。
- Web Shell 的 `/diff` 通过 `gitDiffWorkspaceCwd`（主 workspace）配合 `gitCwd: sessionWorktree?.path`（`App.tsx`）接线，而不改变 `WorkspaceGitState` 自身。

## 方案

### 核心思路

在 `POST /session` 增加可选的 `worktree` 参数。daemon 在 spawn 会话之前创建 detached git worktree（`detached: true`；若工作区控制通道为冷态，则在调用 `createUserWorktree()` 的同时并发触发 `bridge.preheat()` 重叠冷启动），计算规范化的允许 worktree 根目录列表，并在 `BridgeSpawnRequest` 上传递 `initialCwd: { path, allowedRoots }`，同时保持 ACP 子进程的操作系统启动目录（`spawnChannel`）固定在 `workspaceCwd`。

bridge 通过 `session/new` 的 `_meta["qwen.session.initialCwd"]`（`SESSION_INITIAL_CWD_META_KEY`，同时附带 `WORKTREE_MCP_DEFER_META_KEY` 作为旧版子进程的降级提示）将 `initialCwd` 传给 ACP 子进程。ACP 子进程在初始化会话之前，使用与 `qwen/control/session/cd` 相同的核心校验：可信托管父进程校验、`stat`/`realpath`、`allowedRoots` 包含校验、folder trust、restrictive sandbox 与远程执行环境（shell sandbox 会话在 ACP 构造阶段即被拒绝）。校验通过后，子进程直接以 `targetDir = cwd = canonicalWorktreePath`、`storageTargetDir = workspaceCwd` 构造 `Config`，跳过延迟 MCP 重定位，并在 `session/new` 响应中回传 `_meta["qwen.session.initialCwd"] = canonicalWorktreePath` 回执。

将 `storageTargetDir` 锚定在 `workspaceCwd` 可使全部工作区级持久化与策略状态留在准入工作区（`Storage`、转录文件、sidecar、`SessionService`、`CronScheduler` 持久化任务存储、`plansDir` / `getPlansAnchorTargetDir`、`ExtensionManager` 的 `workspaceDir` 激活键、`outputStyleCatalog`、工作区设置、目录信任准入与 MCP 审批归属），同时工作树相关状态（`targetDir`、`cwd`、`WorkspaceContext`、`FileDiscoveryService`、技能、钩子与后台 MCP 运行目录）在 worktree checkout 中仅初始化一次。

> **为什么不用 `--worktree` CLI 参数？** CLI 的 `--worktree` 启动参数（`worktreeStartup.ts`）在 ACP 模式下被显式拒绝（`"--worktree cannot be combined with --acp"`），因为 ACP host 负责管理按会话隔离的 cwd 并在同一工作区的会话间复用单个子进程。保持 `spawnChannel` 锚定在 `workspaceCwd` 并通过 `session/new` `_meta` 传入会话级 `initialCwd`，既保留了共享通道复用，又保留了工作区级存储锚定。

```text
POST /session { cwd: "/repo", worktree: { slug?: "my-task" } }
  │
  ├─ resolveRuntimeForSessionCreation  (仍用 /repo 解析 runtime)
  │
  ├─ 冷通道重叠 + 创建 worktree
  │   若 workspace-control 通道为冷态：并发触发 bridge.preheat()
  │   GitWorktreeService("/repo").createUserWorktree("my-task", currentBranch)
  │   → /repo/.qwen/worktrees/my-task/  (detached 或 branch: worktree-my-task)
  │   (若在 spawnOrAttach 前创建失败，回收未使用的预热通道)
  │
  ├─ bridge.spawnOrAttach({
  │     workspaceCwd: "/repo",          ← workspace 注册 / 通道进程 cwd / storageTargetDir
  │     worktree: { slug, path, branch },
  │     initialCwd: {
  │       path: "/repo/.qwen/worktrees/my-task",
  │       allowedRoots: ["/repo/.qwen/worktrees"],
  │     },
  │     onFailedSpawnTeardown,          ← 失败回滚以确定性清理为门控
  │   })
  │   └─ ACP session/new { cwd: "/repo", _meta: { "qwen.session.initialCwd": { path, allowedRoots }, "qwen.session.deferMcpDiscovery": true } }
  │
  ├─ ACP 子进程（进程 cwd 保持 "/repo"）
  │   ├─ 校验 initialCwd（可信父进程 → stat/realpath → allowedRoots → folderTrust → sandbox）
  │   ├─ 以 targetDir/cwd = 规范化 worktree、storageTargetDir = "/repo" 构造 Config
  │   ├─ 在 worktree 中一步完成初始化（后台 MCP、技能、记忆、可用命令）
  │   └─ 响应回传 _meta["qwen.session.initialCwd"] = 规范化 worktree 路径
  │
  └─ Daemon 路由校对回执
      ├─ 回执命中 realpath(worktree.path) → 跳过 spawn 后 changeSessionCwd
      └─ 旧版子进程未回传回执 → 自动回退到 changeSessionCwd(worktree.path, allowedRoots)
```

### 数据流变更

```text
SDK CreateSessionRequest
  + worktree?: { slug?: string }                         [新增]

BridgeSpawnRequest
  + initialCwd?: { path: string; allowedRoots?: string[] } [新增] 经校验的会话初始工作目录
  + onFailedSpawnTeardown?: (s: Promise<boolean>) => void  [新增] 失败 spawn 清理观测回调
  + worktree?: {                                           [新增] worktree 元数据
      slug: string;
      path: string;
      branch: string;
      baseCommit?: string;
      baseBranch?: string;
    }

ACP session/new _meta（请求与响应）
  + "qwen.session.initialCwd" (SESSION_INITIAL_CWD_META_KEY)
      request:  { path: string; allowedRoots?: string[] }
      response: string（生效后的规范化路径回执）

Core ConfigParameters / CLI loadCliConfig hostPolicy
  + ConfigParameters.storageTargetDir?: string            [新增] 锚定 Storage、plansDir、ExtensionManager
  + hostPolicy.initialWorkingDir?: string                 [新增] 设定 workingDir 同时保持主工作区归属

BridgeSession
  + currentCwd?: string                                   [一步初始化回执生效时设置]
  + worktree?: { slug, path, branch, ... }                [返回给调用方]

DaemonSessionSummary (SSE / REST)
  + worktree?: { slug, path, branch }                     [session 列表展示]
```

### daemon 侧

#### `POST /session`、`POST /session/:id/worktree-reset` 与 `create_sub_session`（`isolation: 'worktree'`）

- 在创建 checkout 之前完成 git 仓库、worktree 根、slug、runtime 代际与过载准入校验。
- 对 `POST /session` 与 `POST /session/:id/worktree-reset`，当工作区控制通道（`isWorkspaceControlLive?.() ?? isChannelLive?.()`）为冷态时，与 `createUserWorktree()` 并发触发 `bridge.preheat()`。若 worktree 创建在进入 `spawnOrAttach` 之前失败，则通过 `getIdleChannelCandidate()` + `reclaimIdleChannel()` 回收本次新预热的空闲通道，避免 `channelIdleTimeoutMs` 为 `0` 时留下常驻无会话子进程。`create_sub_session`（`isolation: 'worktree'`）目前不带这一预热重叠。
- 向 `bridge.spawnOrAttach(...)` 传入 `initialCwd: { path, allowedRoots }` 与 `onFailedSpawnTeardown`（覆盖 `POST /session`、带 `isolation: 'worktree'` 的 `create_sub_session`，以及 `worktree-reset` 替换会话的 `initialCwd`）。
- `spawnOrAttach` 返回后核对 `session.currentCwd` 是否已落位在 `realpathSync(worktree.path)`：命中则跳过 `changeSessionCwd`；若 `currentCwd` 未设置或仍为 `workspaceCwd`（旧版 ACP 子进程或测试桩），则回退调用 `changeSessionCwd`；若返回非预期路径，则 fail-closed（`POST /session` 返回 `500 worktree_relocate_failed`，`create_sub_session` 拒绝并回滚子会话与 worktree）。
- 在全部 spawn 后与失败 spawn 回滚路径（`session_id_not_honored`、代际关闭、重定位失败、持久化失败、超时/放弃的 `newSession`、未登记会话清理、`startup_config_rejected`、`approvalMode` 失败）统一执行同一条属主规则：一旦子进程可能已进入 worktree，仅在确认会话/通道已确定性清理后才删除 checkout；清理结果不确定时保留 checkout 并记录日志。

#### ACP 子进程与 Config 锚定

- `spawnChannel` 继续固定以 `cwd: workspaceCwd` 启动 ACP 子进程（不做修改）。
- `resolveInitialSessionWorkingDir` 仅在 `isTrustedManagedParent()` 为真时校验 `_meta["qwen.session.initialCwd"]`；非托管父进程传入的值会被静默忽略。
- `initialWorkingDir` 生效时关闭 `deferMcpDiscovery`，使 MCP 发现在后台以 worktree 为执行目录异步启动一次，而 MCP 审批查询与工作区设置仍锚定在 `workspaceCwd`。
- `Config` 将 `Storage`、`CronScheduler` 持久化任务存储、`plansDir`、`getPlansAnchorTargetDir()`、`ExtensionManager`（`workspaceDir`）及孤儿 worktree 扫描根锚定在 `storageTargetDir ?? targetDir`，`loadCliConfig` 将 `loadOutputStyleCatalog` 保持在准入 `cwd`。

#### worktree 清理与保留策略

`POST /session` 创建的用户命名 worktree 由 daemon 按数量有界回收的 retention sweeper 统一管理（`worktree.maxRetained`，默认 `DEFAULT_RETENTION_COUNT = 15`，`packages/cli/src/serve/server/worktree-retention.ts`），删除前先为 checkout 制作快照使会话保持可恢复（`worktreeRemoved` / `canRestore`）。独立的启动孤儿扫描（`cleanupStaleAgentWorktrees`，`worktreeCleanup.ts`）仅覆盖超过 30 天的 `^agent-[0-9a-f]{7}$` slug。

### SDK 侧

```ts
// DaemonClient.ts
export interface CreateSessionRequest {
  // ... 现有字段
  /** 创建 worktree 隔离会话。slug 可选，不传则自动生成。 */
  worktree?: { slug?: string };
}

// DaemonWorktreeInfo (session 列表 / SSE 事件)
export interface DaemonWorktreeInfo {
  slug: string;
  path: string;
  branch: string;
  baseCommit?: string;
  baseBranch?: string;
  worktreeRemoved?: boolean;
  canRestore?: boolean;
}
```

### Web Shell 侧

_（既有 Web Shell 表面；一步初始化 daemon PR 不改动 Web Shell 代码。）_

#### 新建会话 UI

Web Shell 的 session 创建是**懒加载**的：点"新建会话"只清前端状态（`clearSession`），daemon session 在第一次提交 prompt 时才创建（`ensureSessionForPrompt` → `createAndAttachSessionForPrompt` → `sessionActions.createSession`）。worktree 参数需要穿透这条路径：`createNewSession` 时记住"下一个 session 要 worktree 隔离"，`ensureSessionForPrompt` 时把 `worktree` 参数传给 `createSession`。

在"新建会话"按钮旁增加 worktree 选项。两种形态：

**最小方案（推荐先做）**：新建会话时，如果当前 workspace 是 git 仓库，在会话创建请求中自动带 `worktree: {}`（自动 slug）。用户无需额外操作，每个新 session 天然隔离。

**可选方案**：在"新建会话"按钮旁加一个下拉/开关，让用户选择"普通会话"或"worktree 隔离会话"。适合不想每次都隔离的用户。

先做最小方案，通过 settings 或 workspace 级开关控制是否默认启用。

#### session 列表

worktree session 在会话列表中显示 worktree 标记（`POST /session` 创建 detached checkout 且 `branch: ''`，直到显式调用 `POST /session/:id/worktree-branch` 建分支，因此徽标默认回退到 slug 或短 SHA）：

```text
┌─────────────────────────────────────────┐
│ 💬 Fix login bug                        │  ← 普通 session
│    main                                 │
├─────────────────────────────────────────┤
│ 💬 Add dark mode  ⑂ add-dark-mode       │  ← detached worktree session（slug / 短 SHA）
│    add-dark-mode                        │
└─────────────────────────────────────────┘
```

#### git chip

worktree session 的 git chip 在 detached 状态下回退显示 worktree slug 或短 SHA（显式建分支后显示分支名），并通过 `gitCwd: sessionWorktree?.path` 查询 worktree 的 git 状态，同时 `WorkspaceGitState`（`workspace-git-state.ts`）继续监听 `watchRepoBranch(workspaceCwd)`。

> **已有基础**：daemon 也提供 `POST /session/:id/cd` 路由和 `session_cwd_changed` 事件（`bridge.changeSessionCwd`），Web Shell 的 mappers 未消费该事件。采用一步 `initialCwd` 后，worktree session 不再需要 spawn 后 cd 事件；创建响应直接返回 `worktree.path` 与 `currentCwd`，Web Shell 用它替代 `connection.workspaceCwd` 拉取 git 状态。

#### `/diff`

worktree session 中 `/diff` 将 `gitDiffWorkspaceCwd` 保留为主 workspace 并传入 `gitCwd: sessionWorktree?.path`（`App.tsx`），使 diff 视图展示 worktree 而非主目录。

### 刷新策略

worktree session 的 git 状态刷新与普通 session 一致（focus / branch 变化 / 30s 轮询），查询时传入 `gitCwd: sessionWorktree?.path`，同时 `workspace-git-state.ts` 监听 `watchRepoBranch(workspaceCwd)`（worktree 共享 `.git` 的 reflog 更新）。

## 兼容性

- **旧 daemon + 新 client**：client 传 `worktree` 参数，旧 daemon 忽略未知字段，创建普通 session。行为退化但不报错。
- **新 daemon + 旧 client**：不传 `worktree`，行为完全不变。
- **新 daemon + 旧 ACP 子进程**：旧子进程忽略 `SESSION_INITIAL_CWD_META_KEY`、保留 `WORKTREE_MCP_DEFER_META_KEY` 且不返回回执，daemon 自动回退到 spawn 后 `changeSessionCwd`。
- **非 git 仓库**：传 `worktree` 时返回 `400 worktree_not_git_repo`，client 应捕获并提示用户。
- **worktree 创建失败**（磁盘满、权限、分支冲突、合并进行中）：返回 `400`/`409`/`500`，session 不创建，并回收为该请求预热的空闲通道。
- **session 异常退出**（daemon 崩溃、kill -9）：用户命名的 worktree 保留在 `.qwen/worktrees/` 下，待按数量有界的 retention sweeper（`worktree.maxRetained`，默认 `15`）回收；`cleanupStaleAgentWorktrees` 仅在 30 天后清理 `^agent-[0-9a-f]{7}$` slug。

## 关键修改点

| 操作        | 文件                                                                                             | 说明                                                                                                                                                                                                                                             |
| ----------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 修改        | `packages/core/src/config/config.ts`                                                             | 新增 `storageTargetDir`，在 `targetDir`/`cwd` 指向 worktree 时将 `Storage`、`plansDir`、`getPlansAnchorTargetDir`、`ExtensionManager` 与孤儿 worktree 扫描锚定在主工作区                                                                         |
| 修改        | `packages/cli/src/config/config.ts`                                                              | 新增 `hostPolicy.initialWorkingDir`，设置 `workingDir`（`targetDir`、`cwd`、`FileDiscoveryService`），同时保持 `storageTargetDir`、`outputStyleCatalog`、配置、信任与 MCP 审批在准入 `cwd`                                                       |
| 修改        | `packages/acp-bridge/src/bridgeTypes.ts`                                                         | 新增 `SESSION_INITIAL_CWD_META_KEY`、`BridgeSpawnRequest.initialCwd`（`{ path, allowedRoots? }`）、`onFailedSpawnTeardown` 与 `worktree`                                                                                                         |
| 修改        | `packages/acp-bridge/src/channel-harness.ts` 与 `session-control-plane.ts`                       | 在 `session/new` `_meta` 透传 `initialCwd`、解析规范化回执写入 `effectiveCwd`/`currentCwd`、保持 `spawnChannel` 在 `workspaceCwd`，并在异步/未决失败时通知 `onFailedSpawnTeardown`                                                               |
| 新增 / 修改 | `packages/cli/src/acp-integration/initial-cwd.ts` 与 `acpAgent.ts`                               | 仅对可信托管父进程校验 `initialCwd`（镜像 `session/cd`）、向 `loadCliConfig` 传入 `initialWorkingDir`、关闭 `deferMcpDiscovery` 并在 `NewSessionResponse._meta` 回传规范化路径                                                                   |
| 新增 / 修改 | `packages/cli/src/serve/routes/worktree-initial-cwd.ts`、`session.ts` 与 `create-sub-session.ts` | 在 `POST /session`、`POST /session/:id/worktree-reset` 与 worktree 子会话创建落地一步 `initialCwd`（含 `changeSessionCwd` 回退）、统一的确定性删除回滚，以及（仅 `POST /session` / `worktree-reset`）冷工作区控制通道 `preheat()` 重叠及失败回收 |
| 修改        | `packages/sdk-typescript/src/daemon/DaemonClient.ts`                                             | `CreateSessionRequest` 加 `worktree`                                                                                                                                                                                                             |
| 修改        | `packages/sdk-typescript/src/daemon/types.ts`                                                    | `DaemonSessionSummary` 加 `worktree`                                                                                                                                                                                                             |
| 修改        | `packages/web-shell/client/App.tsx`                                                              | `createSession` 传 worktree 参数；git 状态跟随 session cwd                                                                                                                                                                                       |
| 修改        | session 列表与 git chip 组件                                                                     | 显示 worktree 标记（detached 状态下回退显示 slug / 短 SHA）并跟随 session 实际 cwd                                                                                                                                                               |

## 测试计划

### Unit tests

- Core `Config` 与 CLI `loadCliConfig`：`storageTargetDir` / `hostPolicy.initialWorkingDir` 使 `targetDir`/`cwd`/`WorkspaceContext`/`FileDiscoveryService` 指向 worktree，同时将 `Storage`、`SessionService`、`plansDir`（含工作区内绝对路径 `plansDirectory`）、`ExtensionManager` 激活覆盖与 `outputStyleCatalog` 锚定在主工作区；`provisionalWorkspace`、`agentHostReadOnly` 与 SSH 工作区均抑制 `initialWorkingDir`。
- ACP `initial-cwd` 与 `acpAgent`：覆盖可信父进程门控、symlink `path`/`allowedRoots`、包含性校验（`rel !== '..'` 与符号链接逃逸）、`directory_not_found`、`folderTrust`、`restrictive_sandbox`、远程执行环境、跳过 `deferMcpDiscovery` 与规范化回执。
- `acp-bridge`（`channel-harness` 与 `session-control-plane`）：同时发送 `SESSION_INITIAL_CWD_META_KEY` 与 `WORKTREE_MCP_DEFER_META_KEY`、按回执记录 `currentCwd`、旧子进程忽略时保持未设置、并通过 `onFailedSpawnTeardown` 报告异步清理结果。
- `POST /session`、`POST /session/:id/worktree-reset` 与 `create_sub_session`（`isolation: 'worktree'`）：一步初始化跳过 `changeSessionCwd`、旧桩自动回退、非预期 `currentCwd` fail-closed 并回滚、以及失败 spawn / 代际关闭 / `session_id_not_honored` / `startupConfig` 回滚严格遵循确定性删除规则。冷 `isWorkspaceControlLive() === false` 与 `createUserWorktree()` 并发重叠 `preheat()` 并在 spawn 前失败时回收通道（覆盖 `POST /session` 与 `worktree-reset`；`create_sub_session` 尚无预热重叠）。
- `GitWorktreeService.createUserWorktree`、SDK `createSession({ worktree })` 与 Web Shell `createSession`：保留既有覆盖。

### Integration / browser verification

- 创建 worktree session → 在 worktree 中一步初始化（1 次 `available_commands_update`、0 次 `session_cwd_changed`、MCP 在 worktree cwd 仅启动 1 次）→ 主目录无变化，transcript/sidecar/plans/扩展禁用覆盖仍锚定主工作区，重启后 `POST /session/:id/load` 在 worktree 中恢复。
- 同时创建两个 worktree session → 各自独立，互不影响。
- 重置 worktree session（`POST /session/:id/worktree-reset`）→ 一步初始化并立即包含 worktree 独占技能。
- 冷二级工作区 worktree `POST /session` → `preheat()` 与 `git worktree add` 重叠，冷启动耗时可测降低。
- session 结束 → 无改动时 worktree 自动清理；有改动时保留并提示。
- git chip 与 `/diff` 显示 worktree 分支与 diff。
- 非 git 仓库下返回清晰 `400` 错误；daemon 重启扫描清理孤儿 `agent-*` worktree。

## 风险和控制

- **风险**：worktree 创建与冷子进程启动增加 `POST /session` 延迟。**控制**：通过 `SESSION_INITIAL_CWD_META_KEY` 在 worktree 中一步初始化（消除双次初始化与 spawn 后同步 MCP 重定位），并在冷工作区将工作区控制通道 `preheat()` 与 `createUserWorktree()` 并行重叠（spawn 前失败时自动回收未使用通道）。
- **风险**：在 spawn 期将 `targetDir` 指向 worktree 可能意外移动工作区级状态，或在回滚时误删仍被活/放弃子进程占用的 checkout。**控制**：将 `Storage`、`plansDir`、`ExtensionManager`、`outputStyleCatalog`、设置、信任与 MCP 审批锚定在准入工作区（`storageTargetDir` / `cwd`），并让全部 worktree 回滚删除以确定性会话/通道清理为前提（保留时输出告警日志）。
- **风险**：worktree 残留占用磁盘。**控制**：`POST /session` 创建的用户命名 worktree 由按数量有界的 retention sweeper 回收（`worktree.maxRetained`，默认 `DEFAULT_RETENTION_COUNT = 15`，`worktree-retention.ts`，删除前制作快照以维持 `worktreeRemoved`/`canRestore` 可恢复）；`cleanupStaleAgentWorktrees` 在 30 天后清理 `^agent-[0-9a-f]{7}$` slug。
- **风险**：worktree 内的 branch 与主目录 branch 冲突。**控制**：`POST /session` 始终传入 `detached: true`（`createUserWorktree` 返回 `branch: ''`），在用户显式调用 `POST /session/:id/worktree-branch` 之前避免分支冲突。
- **风险**：用户在 worktree session 里做的改动"找不到"。**控制**：session 摘要与 session 列表显示 worktree slug/路径元数据（显式建分支后同时显示分支名）。
- **风险**：`sessionScope: 'single'` 下同一 workspace 的第二次 `POST /session` 会 attach 到主目录已有 session 而忽略 `worktree`。**控制**：worktree session 强制 `sessionScope: 'thread'`。

## 实施分步

### Phase 1：daemon + SDK（核心链路）

1. 在 `core` 新增 `storageTargetDir`、`cli` 新增 `hostPolicy.initialWorkingDir`、`acp-bridge` 新增 `SESSION_INITIAL_CWD_META_KEY` / `BridgeSpawnRequest.initialCwd` / `onFailedSpawnTeardown`、`acp-integration` 新增 `initial-cwd` 校验。
2. 在 `POST /session` 与 `POST /session/:id/worktree-reset` 接入一步 `initialCwd`（含 `changeSessionCwd` 回退）、冷工作区控制通道 `preheat()` 重叠与失败回收、以及统一回滚守卫。
3. SDK `CreateSessionRequest` 与 `DaemonSessionSummary` 加 `worktree`。
4. 单元测试与端到端验证。

### Phase 2：Web Shell UI

1. `createSession` 传 worktree 参数。
2. git chip / `/diff` 跟随 session 实际 cwd。
3. session 列表显示 worktree 标记。
4. 浏览器验收。

### Phase 3：生命周期管理（后续增量）

1. session 结束时 worktree 清理策略。
2. 残留 worktree 列表和手动清理 UI。
3. worktree session 的 merge-back 辅助（agent 侧）。
