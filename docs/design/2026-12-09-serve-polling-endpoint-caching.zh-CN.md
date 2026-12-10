# `qwen serve` 高频轮询端点缓存与非阻塞执行设计

[English](2026-12-09-serve-polling-endpoint-caching.md) | [简体中文](2026-12-09-serve-polling-endpoint-caching.zh-CN.md)

- **状态：** 已由 [#19609](https://github.com/QwenLM/qwen-code/pull/19609)（`4de99ef4384`）及其评审跟进 [#19670](https://github.com/QwenLM/qwen-code/pull/19670)（`7c23b8ea28d`）合入 `main`。独立会话列表切片仍延后。
- **日期：** 2026-12-09
- **跟踪 Issue：** [#19597](https://github.com/QwenLM/qwen-code/issues/19597)
- **相关路由 / 模块：**
  - `POST /workspaces/:workspace/git/check-ignore` — `packages/cli/src/serve/server/git-ignored.ts`
  - `GET /session/:id/stats` — `packages/acp-bridge/src/session-stats-cache.ts`, `packages/acp-bridge/src/session-control-plane.ts`
  - `GET /autofix-pr/watches`, `POST /autofix-pr/watches` — `packages/cli/src/commands/autofix-pr/{state,fix,status}.ts`, `packages/cli/src/serve/routes/autofix-pr-watches.ts`

## 问题背景

对生产环境 daemon 持续 40 小时的访问日志（约 71 万次请求、覆盖 23 个工作区，即使空闲也有约 6 req/s 的持续轮询）进行普查发现，三个无在途 PR 冲突的高频轮询/查询端点在每次请求时都在重复执行昂贵的子进程、跨进程 RPC 或同步磁盘 I/O：

1. **Git 忽略批量查询（`POST /workspaces/:workspace/git/check-ignore`）**：599 次调用，平均 97 ms，最高 900 ms。即使忽略规则与暂存区索引未变化、且请求路径高度重叠，每次请求仍会新起 `git check-ignore -z --stdin` 子进程。
2. **活跃会话统计轮询（`GET /session/:id/stats`）**：3,588 次调用，在 agent 子进程繁忙或 GC 时峰值达到 10.0 s HTTP 500 超时。`TokenUsagePanel`（2 s 周期）、`ComposerUsageStats`（`refreshSignal` 最小间隔 1 s、运行中 5 s 周期）及多标签页并发发出未合并的跨进程 `qwen/status/session/stats` RPC。
3. **Autofix PR 监视状态列表（`GET/POST /autofix-pr/watches`）**：580 次调用，平均 194–209 ms，最高 6.4 s。每次非并发轮询都会重新执行 `git worktree list --porcelain -z`、逐个校验所有兄弟 worktree、扫描 `.qwen/tmp`，并在 daemon 主事件循环线程上使用同步 `fs.*Sync` 读取状态/游标/修复标记文件。

## 范围与非目标

- **本次范围**：
  1. 为 `getGitIgnoredPaths` 增加逐路径、带完整指纹校验的缓存。
  2. 为 `getSessionStatsStatus` 增加按 `SessionEntry` 作用域的短 TTL 缓存、单飞合并与回合/任务结束主动失效机制。
  3. 为 `autofix-pr-watches` 实现全异步状态文件读取（`runStatusAsync`）与带目录/文件指纹校验的 clone 监视缓存。
- **不在本次范围 / 延后**：
  - `GET /standalone/sessions` 的 ETag / `304 Not Modified` 与列表并发化（`packages/cli/src/serve/conversations/standalone-session-service.ts`、`packages/cli/src/serve/routes/standalone-sessions.ts`）：按跟踪 issue 备注与 `qwen-triage` 意见刻意延后，避免与开放中的 PR #19539 冲突。
  - 不变更 REST 协议契约、不引入新外部依赖、保留 `GET /session/:id/stats` 的 `Cache-Control: no-store` 响应头。

## 方案设计与失效策略

### 1. Git 忽略批量查询缓存（`packages/cli/src/serve/server/git-ignored.ts`）

- **缓存粒度**：按 `(repo, cwd, env)` 分桶保存逐路径结论（`path -> { ignored, dirGitignoreSig }`）。重叠批次（如先查 `[a.ts]` 再查 `[a.ts, b.log]`）可直接命中已缓存路径，仅对未命中子集启动 `git check-ignore`，并按原输入顺序去重返回。
- **缓存键**：规范化的 `(realCwd, gitDir, commonDir, envKey)`，其中 `envKey` 隔离 `HOME`（Windows 含 `USERPROFILE`）与 `PATH`——这是 `gitEnv()` 清洗 `XDG_CONFIG_HOME` 与 `GIT_*` 后唯一影响 `git check-ignore` 的环境变量。
- **失效策略**：
  - **仓库与全局指纹（`repoFingerprint`）**：通过异步 `statSigAsync`（`ino:size:mtimeMs:ctimeMs` 或 `'missing'`）覆盖：
    - `<gitDir>/index`（不带 `--no-index` 的 `git check-ignore` 不会将已跟踪文件判为忽略，因此 `git add` / `git rm` / `git checkout` 变更须立即失效）以及 `<gitDir>/HEAD`（即使 `git symbolic-ref HEAD` 这类不重写 index 的纯 HEAD 切换也能使 `[includeIf "onbranch:..."]` 翻转立即失效）。
    - `<commonDir>/info/exclude`、`<commonDir>/info/sparse-checkout`、`<commonDir>/config`、`<gitDir>/config.worktree`（主 worktree 与 linked worktree 均无条件包含，因为开启 `extensions.worktreeConfig=true` 后 Git 在主 worktree 也会读取 `.git/config.worktree`）；当 `gitDir !== commonDir` 时额外覆盖 `<gitDir>/info/exclude` 与 `<gitDir>/info/sparse-checkout`。
    - 系统与全局配置/忽略文件：`/etc/gitconfig`（POSIX）、`<effectiveHome>/.gitconfig`、`<effectiveHome>/.config/git/config`、`<effectiveHome>/.config/git/ignore`。
    - 从上述所有存在的配置文件中解析显式 `core.excludesFile`，并对 `[include]` / `[includeIf]` 的 `path` 进行有界展开（最大深度 2、最多 16 个文件、单文件不超过 64 KiB、以 `O_NONBLOCK` 非阻塞打开加 `handle.stat().isFile()` 校验以兼容软链 dotfiles，而 `.git` 与 `commondir` 指针使用 `lstat` + `O_NOFOLLOW` 拒绝软链）。解析后的配置图按 `(repoRoot, realCwd, gitDir, commonDir, effectiveHome)` 做有界 LRU（64）记忆，所有配置文件 `statSig` 未变时热路径零 `open`/`read`/解析开销；所有被包含配置文件及解析出的 `core.excludesFile` 目标文件均计入 `repoFingerprint`，遇到不可读、超限或过深嵌套时 fail-open 跳过缓存。
  - **逐路径嵌套 `.gitignore` 指纹（`dirGitignoreSig`）**：收集从 `repoRoot` 到 `realCwd` 及每条待查路径父目录的唯一祖先目录集合（上限 `MAX_ANCESTOR_GITIGNORE_STATS = 128`，超限 fail-open 跳过缓存），对每个祖先目录的 `<dir>/.gitignore` 执行不跟随软链的 `statSigAsync(..., false)`。根或任意嵌套 `.gitignore` 的新建、编辑、删除都会立即使受影响路径失效。
  - **TTL 与内存上限**：`GIT_IGNORED_CACHE_TTL_MS = 10_000`（兜底不触发 `.gitignore` 与 `<gitDir>/index` 变化的罕见拓扑变更，如目录转为软链/子模块或新建同名目录），最多缓存 64 个仓库桶（LRU）、每桶最多 1,024 条路径（LRU）。
  - **不完整结果绝不写入缓存**：请求被中止、非 Git 目录（`resolveGitDirsAsync` 返回 `null`）或二分排查触及 32 次探测上限时，均不写入缓存。

### 2. 活跃会话统计快照缓存（`packages/acp-bridge/src/session-stats-cache.ts`、`session-control-plane.ts`）

- **缓存作用域与生命周期**：每个 control-plane 实例独享一个 `SessionStatsCache`，通过 `WeakMap<object, SessionStatsCacheState>` 绑定到活跃 `SessionEntry` 对象身份；会话关闭或重建后旧状态自动失效并可被 GC 回收。
- **先验活再读缓存**：`getSessionStatsStatus(sessionId)` 在查缓存 _之前_ 执行与原先完全一致的 `byId.get(sessionId)` 与 `!info || info.harness.isDying` 校验，已关闭或正在退出的会话仍立即抛出 `SessionNotFoundError`。
- **短 TTL 与卡死子进程暴露上限**：
  - `SESSION_STATS_CACHE_TTL_MS = 2_000`——等于 `TokenUsagePanel` 的 `POLL_INTERVAL_MS`（2,000 ms），且严格小于 `ComposerUsageStats` 的 `RUNNING_POLL_MS`（5,000 ms）。
  - 因此真正卡死的 agent 子进程 **绝不会被缓存掩盖超过客户端最短轮询间隔（2,000 ms）**：2 s 后的下一次轮询会直接探测子进程并如实抛出 `BridgeTimeoutError` 或传输错误，且错误绝不缓存。
- **单飞合并与代际失效**：
  - 同一 `generation` 下的并发 `getSessionStatsStatus` 调用合并共享一次在途 `qwen/status/session/stats` RPC。
  - 在所有工作结清边界调用 `sessionStatsCache.invalidate(entry)` 递增 `generation` 并清除 `snapshot` 与可合入的 `inFlight` 引用：prompt 槽位释放（`releasePromptSlot`）、旁路请求结束（`beginSideRequest`）、自动/目标回合结清、`child_idle` 活跃工作归零转换、以及两条 rewind 结清路径。
  - 这确保回合结束后的读方（如 `packages/cli/src/serve/session-agents/adapters/qwen-acp.ts` 的 `tokensAfter` 与回合结束后的 `/stats` 命令）绝不会读到回合前缓存或合入回合前发起的陈旧在途 RPC。

### 3. Autofix PR 监视列表异步 I/O 与指纹缓存

- **全异步状态文件读取（`packages/cli/src/commands/autofix-pr/{state,fix,status}.ts`）**：
  - 抽取纯函数 `parseStateJson` 与 `parseGateCursorJson`，由同步（`readState`、`readGateCursor`）与新增异步（`readStateAsync`、`readGateCursorAsync`）读取器共享，消除校验逻辑漂移。
  - 新增 `readRegularFileAsync`，通过 `fs.promises.open` 搭配 `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`、`handle.stat().isFile()` 与 `handle.readFile('utf8')` 实现异步读取，在移出主事件循环的同时完整保留防 FIFO 阻塞与防软链跟随保护。
  - 新增 `readFixMarkerAsync` 与 `runStatusAsync`（服务于 daemon `git: false` 列表路径），在读取时同步记录观测到的文件签名以及动态时间字段所需输入（`every`、`lastCheck`、`fixMarker`）。
  - 严格遵守 `scripts/serve-boundary-allowlist.json`，`serve/` 仅从 `commands/autofix-pr/state.ts` 与 `commands/autofix-pr/status.ts` 导入（不从 `serve/` 直接导入 `fix.ts`）。
- **指纹校验 clone 监视缓存（`packages/cli/src/serve/routes/autofix-pr-watches.ts`）**：
  - 按规范化 `commonDir` 索引（LRU 上限 64 个 clone，`AUTOFIX_PR_WATCHES_CACHE_TTL_MS = 10_000`）。
  - **失效策略**：
    - 对请求的 `realCwd` 返回缓存命中前，依次校验：
      1. `realCwd` 位于已缓存 `realWorktrees` 之内（保持 clone 成员归属校验）。
      2. `statSigAsync(join(commonDir, 'worktrees'), false)` 未变化（立即捕获 `git worktree add/remove/prune`）。
      3. 每个已缓存 worktree 的 `statSigAsync(join(wt, '.qwen', 'tmp'), true)` 未变化（有界并发 16；立即捕获任意兄弟 worktree 中监视文件的新增、删除、重命名，含软链 `.qwen/tmp`）。
      4. 每条已发现 watch 的 `statePath`、`gatePath`、`checkedPath`、`fixPath`（`lstat` 不跟随软链）以及 `snapshotPath`、`fixSnapshotPath`、`worktreePath`（跟随 `stat`，与各自读取器语义一致）签名均未变化。
    - 任意一项不匹配或出现非 `ENOENT` 错误时 fail-open 回退全量异步扫描。
    - **写入期 TOCTOU 与跨仓库防护**：在 `cloneWorktreesOf` 前捕获 `worktreesDirSig`、在 `readdir` 前捕获 `tmpDirSigs`、在读取各 watch 文件前捕获其文件签名，且写入缓存前二次核对 `worktrees[0]` 仍解析回同一 `commonDir`，确保并发变更或 `.git` 切换绝不会污染克隆缓存。
    - **命中时动态刷新时间字段**：基于缓存的时间输入按当前 `Date.now()` 重算 `now`、`checkedRecently` 与 `fix.fresh`，无需触碰磁盘。
    - **代际与信任边界**：`listAutofixPrWatches` 在入口、缓存命中返回前以及未命中路径的 `cloneWorktreesOf`/`coalesceCloneScan` 之后执行 `assertGenerationOpen()`；`POST /autofix-pr/watches` 在查缓存前后对每个成员执行工作区有效性（currency）与可信度（trust）校验。

## 约束与风险

- **粗粒度文件系统时间戳**：同一毫秒内同 inode 且同字节长度的原地覆盖由 10 s TTL 上限兜底（与 `git-branches-cache.ts`、`session-list-etag.ts` 一致）。
- **`git worktree move`**：若仅修改 `.git/worktrees/<name>/gitdir` 而未改变 `.git/worktrees` 目录 mtime，变更由 10 s TTL 上限兜底。
- **TS 文件行数棘轮**：`packages/acp-bridge/src/session-control-plane.ts` 上限钉死在 18,364 行；将统计缓存实现独立放在 `packages/acp-bridge/src/session-stats-cache.ts` 将 control-plane 净增控制在 +21 行（18,307 / 18,364）。

## 验证计划与验收标准

1. **单元测试**：
   - `packages/acp-bridge/src/session-stats-cache.test.ts`（含单元测试与真实 `createAcpSessionBridge` 集成用例）：验证 TTL 命中与过期、2 s 后卡死子进程错误暴露、单飞合并、错误不缓存、prompt/旁路请求/rewind 结束时的代际失效（不合入陈旧在途 RPC）、已关闭/退出中会话立即抛 `SessionNotFoundError`。
   - `packages/cli/src/serve/routes/workspace-git-ignored.test.ts`：验证缓存命中零 `execFile`、部分批次命中/未命中、根 `.gitignore` / 嵌套 `.gitignore` / `git add -f`（`<gitDir>/index`）/ `.git/info/exclude` / `.git/info/sparse-checkout` / `core.excludesFile` / `[include]` 目标 / worktree `config.worktree` 的即时失效、`HOME` 环境隔离、中断与截断批次不入缓存、TTL 过期重扫。
   - `packages/cli/src/serve/routes/autofix-pr-watches.test.ts` 及 `packages/cli/src/commands/autofix-pr/status.test.ts`：验证 `runStatusAsync` 与 `runStatus` 行为一致（含 FIFO/软链拒绝与不可读条目）、daemon 路径零 `fs.*Sync` 调用、连续轮询命中缓存零 `git worktree list` 与零 `vouchedScanRootsAsync`、新建/修改/删除监视文件与 `git worktree add/remove` 及 `worktreePath` 增删时的即时失效、缓存命中时 `now`/`checkedRecently`/`fix.fresh` 动态更新、TTL 过期、以及缓存命中路径上的代际关闭拦截。
2. **静态门禁**：
   - `npm run build && npm run typecheck`
   - `node scripts/check-serve-boundary.mjs`
   - `node scripts/ts-file-size-ratchet.mjs`
   - `packages/cli/src/serve/process-env-guard.test.ts`
   - 全部改动文件的 ESLint 与 Prettier 检查。
3. **真实环境基准 / 行为验证**：
   - 在真实 `qwen-code` 仓库（含活跃 worktree）上实测 `getGitIgnoredPaths` 与 `listAutofixPrWatches` 的冷/热耗时与子进程调用次数，并实测 `getSessionStatsStatus` 并发轮询的 RPC 合并与失效效果。

## 实测验证结果（Linux x64 本机 `qwen-code` 仓库，337 个活跃 worktree）

| 端点 / 模块                                        | 冷路径 / 未缓存 | 热路径 / 命中缓存 | 加速比 / 削减 | 一致性 / 备注                                   |
| -------------------------------------------------- | --------------: | ----------------: | ------------: | ----------------------------------------------- |
| `getGitIgnoredPaths`（9 条真实仓库路径）           |        50.49 ms |           2.54 ms |         19.9x | 结果完全一致（4/4 忽略），热命中零 `git` 子进程 |
| `listAutofixPrWatches`（337 个活跃 worktree）      |        67.31 ms |           6.48 ms |         10.4x | 结果完全一致（1 条 watch），热命中零 `git`/同步 |
| `SessionStatsCache`（20 次并发 + 20 次热命中调用） |     预计 40 RPC |             1 RPC |         40.0x | 20 次热命中总耗时 `0.05 ms`                     |
