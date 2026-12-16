# Daemon 0.30.0 性能优化（切片 E）：Watches 校验降本、Git 缓存优化、Live-State 单发收敛与 Generation 取消日志降噪

[English](2026-12-14-daemon-0300-poll-git-watches-trim.md) | [简体中文](2026-12-14-daemon-0300-poll-git-watches-trim.zh-CN.md)

状态：已实现并合入 [#20495](https://github.com/QwenLM/qwen-code/pull/20495)（`ef1ea8aed4ac`）。
日期：2026-12-14
基线：`d5c5d3df46279bb0c850eea74b6e5ce154845d1e`

## 问题陈述

对 0.30.0 `qwen serve` daemon 在 23 个 workspace、数百个关联 git worktree 场景下的 7.24 小时线上剖析暴露了四类彼此正交的额外延迟、子进程抖动、重复请求与日志噪声来源：

1. **`POST /autofix-pr/watches` 多 worktree 校验扇出**：340 次调用，总耗时 `106.3s`，均值 `312ms`，p95 `1,102ms`，最大值 `4,706ms`。尽管 `cloneWatchesCache` 已将扫描快照缓存 `300s`，但每次命中仍需对 clone 下所有 worktree（`qwen-code` 上超过 400 个）执行 `readdir(<worktree>/.qwen/tmp)` 并扫描数千个无关临时文件名；缓存未命中时，`vouchedScanRootsAsync` 仍对全部 worktree 执行校验（`lstat` + 读 `.git` + 两次 `realpath`），即使仅有极少数目录存在 watch 文件；此外并发调用未对缓存校验或 `git worktree list` 去重。
2. **Workspace Git 路由 TTL 过短与串行 ref 枚举**：
   - `GET /workspaces/:workspace/git`（90 次，均值 `421ms`，p50 `428ms`，最大值 `2,734ms`）：关联 worktree 的 `worktreeStatusCache` 仅缓存 `WORKTREE_GIT_CACHE_TTL_MS = 2_000`，且缺少 git 元数据指纹校验与写操作失效，导致绝大多数请求仍冷跑 `git status`。
   - `POST /workspaces/:workspace/git/check-ignore`（107 次，均值 `385ms`，p95 `1,640ms`，最大值 `3,246ms`）：`git-ignored.ts` 每次命中已完整校验仓库、配置图、`index`、`HEAD` 与祖先 `.gitignore` 指纹，但 TTL 仅 `GIT_IGNORED_CACHE_TTL_MS = 10_000`，且缺少并发未命中的 single-flight 去重。
   - `GET /workspaces/:workspace/git/branches`（4 次，均值 `3,042ms`）：`git-branches-cache.ts` 每次命中已完整校验 refs/`HEAD`/配置指纹并在写操作时失效，但 TTL 同样只有 `GIT_BRANCHES_CACHE_TTL_MS = 10_000`；冷未命中时单条串行 `git for-each-ref` 遍历 `refs/heads/`、`refs/remotes/`、`refs/tags/`（`qwen-code` 上超过 15,000 个 ref），同时对所有远程分支和 tag 评估上游/推送追踪字段，单次耗时约 2.6 秒。
3. **`POST /sessions/live-state` 同毫秒双发**：7.24 小时调用 7,300 次（全部路由第一名），每 5 秒轮询周期都在数毫秒内连发两笔请求。服务端 `POST /sessions/live-state`（`MAX_BATCH_WORKSPACES = 20`）与 Web Shell 的 `workspace-session-live-state.ts`（`SESSION_LIVE_STATE_BATCH_MAX_WORKSPACES = 20`）均将单批上限固定为 20，23 个 workspace 的 daemon 每次轮询必拆为 20 + 3 两笔同步 POST。
4. **`generation/start` 预期取消产生多行 WARN 堆栈**：在 `daemon.log` 中制造了 38 条多行 `[WARN]` 堆栈（全部 WARN 榜首）。当 `qwen/control/session/generation/cancel`（或 `workspace/generation/cancel`）取消在途的 `generation/start` 时，`acpAgent.ts` 将 `AbortError` 直接抛出 `extMethod`，`@agentclientprotocol/sdk` 的 `Connection.#processMessage` 捕获后向子进程 stderr 打印 `console.error("Error handling request", message, response.error)`，随后被 `spawnChannel.ts` 以 `[WARN]` 逐行转发进 `daemon.log`。

## 目标

- 将多 worktree 场景下 `POST /autofix-pr/watches` 的稳定命中延迟压低至 `30ms` 以内，同时严格保留 watch 增删改立即可见性、无关 `.qwen/tmp` 临时文件免疫以及跨 clone 安全不变量。
- 减少 `GET /workspaces/:workspace/git`、`POST /workspaces/:workspace/git/check-ignore` 与 `GET /workspaces/:workspace/git/branches` 在无变更时的重复 `git` 子进程 spawn，并将冷路径 `fetchGitBranches` 端到端耗时降低 50% 以上且返回结构完全不变。
- 使超过 20 个 workspace 的 daemon 上 `POST /sessions/live-state` 每周期请求数减半（单批上限提升至 100，23 个 workspace 由 2 次降为 1 次），同时完全向后兼容上限为 20 的旧版 daemon。
- 消除客户端主动取消 `session/generation/start` 与 `workspace/generation/start` 时的多行 `[WARN]` 堆栈，将其降级为 `DEBUG` 日志，同时保留超时与真实失败的错误抛出与告警。

## 范围与正交边界

本切片范围（切片 E）：

- `packages/cli/src/serve/routes/autofix-pr-watches.ts`、`packages/cli/src/commands/autofix-pr/state.ts`
- `packages/cli/src/serve/routes/workspace-git.ts`、新增 `packages/cli/src/serve/routes/worktree-git-cache.ts`、`packages/cli/src/serve/routes/workspace-git-branches.ts`、`packages/cli/src/serve/server/git-ignored.ts`、`packages/cli/src/serve/routes/git-branches-cache.ts`、`packages/core/src/utils/git-branches.ts`
- `packages/cli/src/serve/workspace-route-runtime.ts`、`packages/cli/src/serve/routes/session.ts`（仅 `POST /sessions/live-state` 校验上限）、`packages/cli/src/serve/routes/capabilities.ts`、`packages/cli/src/serve/types.ts`、`packages/sdk-typescript/src/daemon/capabilities-types.ts`、`packages/web-shell/client/session-catalog/workspace-session-live-state.ts`、`packages/web-shell/client/session-catalog/use-app-workspace-live-state.ts`、`packages/web-shell/client/components/sidebar/WebShellSidebar.tsx`、`packages/web-shell/client/components/SessionOverviewPanel.tsx`
- `packages/cli/src/acp-integration/acpAgent.ts`、新增 `packages/cli/src/acp-integration/generation-cancel.ts`、`packages/acp-bridge/src/session-control-plane.ts`

严格禁止触碰（归属兄弟切片）：

- 切片 A：`session-list*`、`session-catalog.ts`、`acp-bridge` live timestamp、Web Shell 侧栏 `/sessions/catalog` 合并。
- 切片 B：`packages/core/vendor/session-scan/`。
- 切片 C：`session-restart-recovery*`、`turns/:turnId/hooks`。
- 切片 D：`acpAgent.ts` 中的 `newSession` / hibernation。

## 方案设计

### 1. `POST /autofix-pr/watches` 多 Worktree 校验降本

1. **带 racy-mtime 保护的 `stat` 前置校验（`RACY_TMP_DIR_WINDOW_MS = 2_000`）**：
   - 扫描阶段在 `readdir(tmpPath)` **之前**先执行 `stat(tmpPath)`，确保记录的目录指纹（`ino:size:mtimeMs:ctimeMs`）与 `dirLatestMs = mtimeMs` 不会掩盖扫描期间的并发写入。
   - 缓存命中校验时先执行 `stat(tmpPath)`：
     - 目录不存在（`ENOENT`/`ENOTDIR`）或为普通文件且与 `TMP_DIR_ABSENT` 匹配时，单次 `stat` 即通过，零 `readdir`。
     - 目录存在、指纹未变且已越过 2 秒 racy-mtime 窗口（`observedAtMs - dirLatestMs >= 2_000`）时，单次 `stat` 即通过，零 `readdir`、零 `getdents`、零文件名正则扫描与数组分配。签名相等与年龄守卫两项各自有独立提交测试钉住。
     - 目录指纹变化或处于 2 秒 racy 窗口内时，回退至 `observeTmpWatchNames(tmpPath)`：若 watch 文件名集合未变（无关临时文件写入），原地刷新 `dirSig`/`dirLatestMs`/`observedAtMs` 并保持缓存命中；若 watch 文件名集合变化则立即失效。
2. **按克隆维度的单飞去重（single-flight）**：
   - 为并发缓存命中校验新增按缓存条目键控的 `WeakMap` 单飞合并（`inFlightCloneValidations`），与现有冷扫描单飞（`inFlightCloneScans`）及批量克隆分组合并协同工作。
   - 每个调用方仍独立执行各自的 workspace generation 校验、worktree 包含性校验（`isPathWithinOrEqual`）与最新时间投影刷新。
3. **冷扫描仅对含 watch 的 worktree 执行 vouch**：
   - 为 `packages/cli/src/commands/autofix-pr/state.ts` 中的 `vouchedScanRootsAsync` 增加可选参数 `onlyRoots?: ReadonlySet<string>`。
   - `filterNonNestedRoots` 仍基于完整 `worktrees` 列表执行（纯内存路径检查），完整保留嵌套 worktree 伪造防护；文件系统 vouch（`lstat`/`readFile`/`realpath`）仅针对主 worktree 与已发现 watch 文件的兄弟 worktree 执行。
4. **已确认非 git 工作区的现场校验负缓存**：
   - 当 `resolveGitCommonDirAsync` 沿祖先链干净遍历至 `/`（或未设 `GIT_DISCOVERY_ACROSS_FILESYSTEM` 时的挂载点边界）确认全程无 `.git` 且非裸仓（`definitelyNotRepo: true`），且首次 `cloneWorktreesOf` 也确认返回空数组时，将 `realCwd` 记入有界 LRU（`nonGitWorkspaceCache`，上限 128、TTL 300s）。
   - 后续轮询仍现场执行 `resolveGitCommonDirAsync`，仅当再次确认 `definitelyNotRepo: true` 时跳过 `git worktree list`，因此任意目录或祖先执行 `git init` 后立即可见、零陈旧窗口。

### 2. Workspace Git、Check-Ignore 与 Branches 缓存优化

1. **关联 worktree Git 状态缓存（`worktree-git-cache.ts` + `workspace-git.ts`）**：
   - 将 `WORKTREE_GIT_CACHE_TTL_MS` 从 `2_000` 提升至 `10_000`，并为 `isBranchWorktreeCreationSupported` 单独引入 `WORKTREE_SUPPORT_CACHE_TTL_MS = 30_000`。
   - 抽离 `packages/cli/src/serve/routes/worktree-git-cache.ts`，使用全异步、`O_NOFOLLOW | O_NONBLOCK` 有界读取计算 git 元数据指纹，覆盖 `<gitDir>/HEAD`、`<gitDir>/index`、`<gitDir>/logs/HEAD`、`<commonDir>/packed-refs`、`<commonDir>/refs/stash`、`<commonDir>/config`、`<gitDir>/config.worktree`、`<commonDir>/info/exclude`、`<commonDir>/reftable/tables.list`、`<gitDir>/reftable/tables.list`、当前分支 ref、经 git 配置 `branch.<name>.remote/merge` 解析出的 upstream 远程跟踪 ref，以及进行中操作标记（`MERGE_HEAD`、`REBASE_HEAD`、`CHERRY_PICK_HEAD`、`REVERT_HEAD`、`BISECT_LOG`）。
   - 解析出的 upstream ref 路径按 `(commonDir, gitDir, headRef)` 并以两个 config 文件的 `statSigAsync` 签名为键做 memo，热命中不再重读或重解析 git 配置，每次轮询只保留 upstream ref 的 stat。配置解析对齐 Git：section 名大小写不敏感、subsection 大小写敏感、兼容旧式 `[branch.x]`、first `branch.<name>.merge` 生效、剥离未加引号的行内注释、支持 `remote = .` 本地 upstream 与 per-worktree `config.worktree`。
   - 在调用 `getGitWorkingTreeStatus(gitCwd)` **之前**采样指纹，防止探测期间的并发变更污染缓存。10 秒 TTL 窗口内一旦元数据指纹变化（包括后台 fetch 推进 upstream 远程跟踪 ref）立即失效；`wait=1` 始终强制跳过缓存。
   - 导出 `invalidateWorktreeGitCache(cwd)`，并在 `workspace-git-branches.ts` 全部 git 写操作路由（checkout、建分支、push、pull、commit）中与 `invalidateGitBranchesCache(cwd)` 同步调用。
2. **`git-ignored.ts`（`POST /workspaces/:ws/git/check-ignore`）**：
   - 将 `GIT_IGNORED_CACHE_TTL_MS` 从 `10_000` 提升至 `300_000`（5 分钟），与 `AUTOFIX_PR_WATCHES_CACHE_TTL_MS` 对齐；每次命中均校验完整的仓库/配置图/`index`/`HEAD`/祖先 `.gitignore` 指纹，保证任何变更立即可见。
   - 为并发相同的未命中 `git check-ignore` 查询增加带引用计数取消控制的 single-flight 去重：仅当所有等待方都 abort 时才中止底层子进程，且绝不缓存被中止的结果。
3. **`git-branches-cache.ts` 与 `packages/core/src/utils/git-branches.ts`（`GET /workspaces/:ws/git/branches`）**：
   - 将 `GIT_BRANCHES_CACHE_TTL_MS` 从 `10_000` 提升至 `300_000`（5 分钟），依托已有的全量 refs/`HEAD`/配置指纹校验与写操作失效机制。
   - 将 `fetchGitBranches` 拆分为两条并行 `git for-each-ref` 并与 `git reflog` 并发执行：
     - `refs/heads/` 使用包含分支与 upstream/push 追踪字段的完整格式。
     - `refs/remotes/` 与 `refs/tags/` 使用轻量格式，省略在 Git 中恒为空的 `%(HEAD)`、`%(upstream:*)` 与 `%(push:*)`。
   - 解析结果与原实现完全一致，大仓冷查询端到端耗时降低一半以上。

### 3. `POST /sessions/live-state` 单发批量收敛

1. **独立的 live-state 批量上限（`MAX_SESSION_LIVE_STATE_BATCH_WORKSPACES = 100`）**：
   - 在 `packages/cli/src/serve/workspace-route-runtime.ts` 新增 `MAX_SESSION_LIVE_STATE_BATCH_WORKSPACES = 100`（与 `MAX_AUTOFIX_PR_WATCHES_BATCH_WORKSPACES = 100` 对齐），保持 `MAX_BATCH_WORKSPACES = 20` 原样不动以严格隔离 `POST /sessions/catalog` 与 `POST /sessions/restart-recovery`。
   - `packages/cli/src/serve/routes/session.ts` 的 `POST /sessions/live-state` 校验改用 `MAX_SESSION_LIVE_STATE_BATCH_WORKSPACES`。
   - 通过 `GET /capabilities` 广播 `limits.maxSessionLiveStateBatchWorkspaces`（同步更新 `capabilities.ts`、`serve/types.ts`、`sdk-typescript/src/daemon/capabilities-types.ts`、协议文档与契约测试）。
2. **Web Shell 基于 capabilities 的自适应分块与安全降级**：
   - 为 `useWorkspaceSessionLiveState` 增加可选参数 `maxBatchWorkspaces?: number`，并在 `WebShellSidebar.tsx`、`use-app-workspace-live-state.ts` 与 `SessionOverviewPanel.tsx` 透传 `capabilities?.limits?.maxSessionLiveStateBatchWorkspaces`。任意 `>= 1` 的配置值都会生效（`1` 表示禁用批量、改用单工作区读取）。
   - 该字段缺失时默认回退至 `SESSION_LIVE_STATE_BATCH_MAX_WORKSPACES = 20`，确保连接旧版 daemon 零 400 报错。
   - 若超过 20 个 workspace 的批次意外收到 HTTP 400 `invalid_session_live_state_batch_request`，运行时自动将有效分块上限降级为 20 并拆分重试，不中断轮询周期。

### 4. `generation/start` 预期取消日志降级

1. 新增独立小模块 `packages/cli/src/acp-integration/generation-cancel.ts`，导出 `isExpectedGenerationAbort(controllerSignal, error)` 与 `CLIENT_GENERATION_CANCEL_REASON`：
   - 取消 RPC 处理器使用冻结的 `CLIENT_GENERATION_CANCEL_REASON` 标记中止 generation controller；teardown 中止（`beginManagedShutdown`/`closeSession`/`disposeSessions`）保留原 reason 且不带该标记。
   - **仅当** `controllerSignal.aborted === true` 且 `controllerSignal.reason === CLIENT_GENERATION_CANCEL_REASON`（客户端/会话显式取消，不包含 `AbortSignal.timeout` 超时与 teardown）**且**错误匹配 `controllerSignal.reason`、`isAbortError(error)` 或有界深度（4 层）`.cause` 链中的中止错误时返回 `true`。
2. 在 `acpAgent.ts` 的 `sessionGenerationStart` 与 `workspaceGenerationStart` 中：
   - 命中 `isExpectedGenerationAbort(controller.signal, err)` 时，仅通过 `debugLogger.debug(...)` 记录调试日志，并正常返回 `{ sessionId, requestId, cancelled: true }` / `{ requestId, cancelled: true }`，避免向 `@agentclientprotocol/sdk` 抛错触发 `console.error("Error handling request", ...)`。
   - 超时（`controller.signal.aborted === false`）及其他所有非中止异常仍按原样抛出并记录告警/错误。
3. 在 `packages/acp-bridge/src/session-control-plane.ts` 的 `startSessionGeneration` 与 `generateWorkspaceContent` 中：
   - 若未结算响应包含 `cancelled === true`，直接正常关闭队列，不抛出各自分支的畸形完成错误（会话侧为 `Malformed generation completion`，workspace 侧为 `Malformed workspace generation completion`）。

## 设计决策与依据

- **对 `autofix-pr-watches` 采用 racy-mtime 保护的 `stat` 前置而非盲目短信任窗**：盲目短信任窗（如 2–5s）会破坏外部 CLI 写后立即可见契约，且在 Web Shell 15s/60s 轮询间隔下几乎无命中收益；带 2 秒 racy-mtime 保护的 `stat` 前置在稳态 worktree 上完全消除 `readdir`，同时保持写后 0ms 可见与无关临时文件免疫。
- **不在数百个 worktree 上挂 `fs.watch`**：为 400+ worktree 挂 watcher 会消耗大量 Linux `inotify` 句柄，存在打爆宿主 `fs.inotify.max_user_watches` 上限的风险。
- **单独定义 `MAX_SESSION_LIVE_STATE_BATCH_WORKSPACES` 而不改动 `MAX_BATCH_WORKSPACES`**：严格保持与切片 A（`/sessions/catalog`）和切片 C（`/sessions/restart-recovery`）的正交边界，磁盘扫描类批量接口维持 20 上限，纯内存读接口提升至 100。
- **在 `acpAgent.ts` 源头收敛预期取消而非在 `spawnChannel.ts` 过滤 stderr**：`@agentclientprotocol/sdk` 的 `console.error` 输出多行 `util.inspect` 文本而 `spawnChannel.ts` 逐行转发，在源头返回规范取消结果可根除多行噪声且不存在误吞真实异常的风险。

## 约束与风险

- **TS 文件体积门禁**：`session.ts`、`acpAgent.ts` 与 `session-control-plane.ts` 贴近 diff-scoped TS 文件体积门禁上限、余量极小。新增逻辑必须外提独立小模块（`worktree-git-cache.ts`、`generation-cancel.ts`），新增测试按主题拆分独立测试文件。
- **关联 worktree 仅工作区未暂存编辑**：`WORKTREE_GIT_CACHE_TTL_MS` 由 2s 调整为 10s 后，仅修改工作区文件而不触碰 `.git/index` 或 `.git/HEAD` 的变更在非强制 `GET /workspaces/:ws/git` 下最多延迟 10s 可见；`wait=1` 及一切 git 元数据操作（`add`/`commit`/`checkout`/`stash`）保持立即可见。
- **upstream 派生配置覆盖边界**：解析 upstream ref 路径时不展开 `include.path`，也不按自定义 `remote.<name>.fetch` refspec 映射，因此经由它们产生的后台 fetch 最多延迟同样的 10s TTL 上限；标准配置形态（引号与旧式 section、大小写变体 section 名、行内注释、`remote = .`、per-worktree `config.worktree`、first `merge` 生效）均有测试覆盖。
- **跨版本混连兼容**：旧版 daemon 不广播 `limits.maxSessionLiveStateBatchWorkspaces`，Web Shell 自动按 20 分块并在收到 400 `invalid_session_live_state_batch_request` 时动态降级。

## 验证计划

1. **单元与契约测试**：覆盖 `autofix-pr-watches`（`stat` 前置与 racy 窗口、单飞去重、仅含 watch 校验）、`worktree-git-cache`、`workspace-git`、`workspace-git-ignored`、`git-branches-cache`、`git-branches`、`workspace-session-live-state`、`capabilities`、`multi-workspace-sessions`、`rest-integration-docs-contract`、`generation-cancel`、`acpAgent` 与 `session-control-plane`。
2. **真实进程交错 A/B 实测**（隔离 `HOME` + 临时端口，严禁触碰本机常驻 daemon）：在真实多 worktree git 夹具上交错测量基线 `d5c5d3df4627` 与改后的路由延迟、`git` 子进程 spawn 次数、Web Shell 23 workspace `POST /sessions/live-state` 请求次数与 `generation/start` 取消 WARN 计数，并执行变异见证。
3. **仓库门禁**：`npm run build && npm run typecheck`、相关 vitest 套件、`scripts/tests/ts-file-size-ratchet.test.js`、`eslint` 与 `prettier` 全绿。

## 验收标准

- 多 worktree 下 `POST /autofix-pr/watches` 稳定命中对静默 `.qwen/tmp` 零 `readdir` 且延迟 `<30ms`，同时保持 watch 增删改立即可见与跨 clone 安全边界。
- `GET /workspaces/:ws/git`、`POST /workspaces/:ws/git/check-ignore` 与 `GET /workspaces/:ws/git/branches` 在稳态轮询下命中指纹校验缓存、零冗余 `git` spawn，变更与写操作后立即失效，冷 `fetchGitBranches` 并行执行且输出与改前完全一致。
- Web Shell 在 23 workspace 且服务端广播 `maxSessionLiveStateBatchWorkspaces: 100` 时每周期仅发 1 笔 `POST /sessions/live-state`（较 2 笔减半），连接旧版 daemon 自动回退 20。
- 客户端取消 `session/generation/start` 与 `workspace/generation/start` 产生 0 条 `[WARN]` / `console.error("Error handling request", ...)` 日志并记录 `DEBUG`，超时与真实异常继续按原样抛错与告警。
- 全部单测、契约测试、棘轮门禁、lint、typecheck 与构建均通过。
