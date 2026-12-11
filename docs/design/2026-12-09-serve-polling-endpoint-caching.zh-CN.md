# `qwen serve` 高频轮询端点缓存与非阻塞执行设计

[English](2026-12-09-serve-polling-endpoint-caching.md) | [简体中文](2026-12-09-serve-polling-endpoint-caching.zh-CN.md)

- **状态：** 已由 [#19609](https://github.com/QwenLM/qwen-code/pull/19609)（`4de99ef4384`）及其评审跟进 [#19670](https://github.com/QwenLM/qwen-code/pull/19670)（`7c23b8ea28d`）合入 `main`。监视缓存的周期对齐与抗无关写入跟进（[#19754](https://github.com/QwenLM/qwen-code/issues/19754)）见下方第 4 节，它取代第 3 节中的 TTL 与目录签名两条。独立会话列表切片仍延后。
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
  - 按规范化 `commonDir` 索引（LRU 上限 64 个 clone，`AUTOFIX_PR_WATCHES_CACHE_TTL_MS = 10_000` —— 已由第 4 节取代）。
  - **失效策略**：
    - 对请求的 `realCwd` 返回缓存命中前，依次校验：
      1. `realCwd` 位于已缓存 `realWorktrees` 之内（保持 clone 成员归属校验）。
      2. `statSigAsync(join(commonDir, 'worktrees'), false)` 未变化（立即捕获 `git worktree add/remove/prune`）。
      3. 每个已缓存 worktree 的 `statSigAsync(join(wt, '.qwen', 'tmp'), true)` 未变化（有界并发 16；立即捕获任意兄弟 worktree 中监视文件的新增、删除、重命名，含软链 `.qwen/tmp`）—— 已由第 4 节取代，改为比对监视状态文件名而非目录签名。
      4. 每条已发现 watch 的 `statePath`、`gatePath`、`checkedPath`、`fixPath`（`lstat` 不跟随软链）以及 `snapshotPath`、`fixSnapshotPath`、`worktreePath`（跟随 `stat`，与各自读取器语义一致）签名均未变化。
    - 任意一项不匹配或出现非 `ENOENT` 错误时 fail-open 回退全量异步扫描。
    - **写入期 TOCTOU 与跨仓库防护**：在 `cloneWorktreesOf` 前捕获 `worktreesDirSig`、在 `readdir` 前捕获 `tmpDirSigs`（已由第 4 节取代，改为在该处捕获 `tmpWatchNames`）、在读取各 watch 文件前捕获其文件签名，且写入缓存前二次核对 `worktrees[0]` 仍解析回同一 `commonDir`，确保并发变更或 `.git` 切换绝不会污染克隆缓存。
    - **命中时动态刷新时间字段**：基于缓存的时间输入按当前 `Date.now()` 重算 `now`、`checkedRecently` 与 `fix.fresh`，无需触碰磁盘。
    - **代际与信任边界**：`listAutofixPrWatches` 在入口、缓存命中返回前以及未命中路径的 `cloneWorktreesOf`/`coalesceCloneScan` 之后执行 `assertGenerationOpen()`；`POST /autofix-pr/watches` 在查缓存前后对每个成员执行工作区有效性（currency）与可信度（trust）校验。

### 4. 监视缓存的周期对齐与抗无关写入（`#19754` 跟进）

第 3 节交付的缓存，稳态 Web Shell 轮询一次也命中不了。两个独立成因，均已在真实共享仓上实测（357 个 worktree，其中 51 个含 `.qwen/tmp`，1 个持有监视状态）：

1. **TTL 短于轮询周期。** `AUTOFIX_PR_WATCHES_CACHE_TTL_MS = 10_000` 在任何签名校验之前先按 `now >= entry.expiresAt` 判断，而 `touchLru` 只重排 LRU、不延长 `expiresAt`。Web Shell 环境轮询为 60 s（`AUTOFIX_PR_WATCHES_BACKGROUND_RELOAD_MS`），PR Watches 页可见时为 15 s（`AUTOFIX_PR_WATCHES_RELOAD_MS`），且都在上一次请求完成后才排下一次。两个间隔都严格大于 10 s，因此两种周期下稳态命中率都是 **0%**，每次轮询都付全量冷扫描（实测 15 s 均值 55.5 ms、60 s 均值 52.1 ms，各拉起一次 `git worktree list`；见下方结果表）。
2. **目录签名校验并不针对监视文件。** 共享仓的兄弟 worktree 会往自己的 `.qwen/tmp` 写无关临时文件。任何这类写入都会改动该目录 mtime，而第 3 节把它当作监视变更，以整仓重扫回应。已直接复现：往某兄弟的 `.qwen/tmp` 写一个无关文件，下一次轮询就重新拉起 `git worktree list`。

**改动：**

- **TTL 对齐周期。** `AUTOFIX_PR_WATCHES_CACHE_TTL_MS = 300_000` —— 最慢环境周期的 5 倍，使稳态轮询落在窗口内而不是每次都过期。它仍是从写入时刻起算的硬上限（非滑动窗口），也仍然只是兜底：每次命中都会重新校验 clone 成员归属、每个 worktree 的监视状态文件名，以及每个监视文件的 stat 签名。
- **以监视状态文件名取代目录签名。** `observeTmpWatchNames(tmpPath)` 读一次目录，返回按 `STATE_FILE_RE` 过滤后排序、以 `\0` 连接的文件名；`ENOENT`/`ENOTDIR` 读作一个独立的 `TMP_DIR_ABSENT` 哨兵值，其它 `readdir` 错误若该路径仍能 stat 为目录则读作无名字。「不存在」与「存在但无 watch」不可塌缩：`git worktree move` 只改写 admin 条目的 `gitdir`，不改动 admin 目录自身的签名，因此 worktree 目录消失是缓存成员列表过期的唯一信号。扫描在 vouch 与读取之前为每个 worktree 捕获这些名字（与原先相同的扫描前 TOCTOU 防护），存为 `tmpWatchNames`，并直接复用它挑出值得读取的兄弟目录——取代原先单独的 `hasWatch` `readdir` 遍。命中时重读名字并比对。无关临时文件不再触发失效；任意兄弟目录中监视状态文件的新增、消失或重命名仍立即失效，软链 `.qwen/tmp` 亦然。可 `stat` 但不可列出的目录（权限 `0300`、只给 search 的 ACL、网络后端目录）同样读作无名字——这本来就是列表能从它读到的全部内容，`runStatusAsync` 对无法列出的非主根直接跳过——因此共享仓里存在这样一个兄弟不会让整个 clone 的缓存失效。只有连 `stat` 都失败的路径（例如自引用软链）才算不可观测（`null`），并拒绝把扫描结果入缓存。
- **选中却列举失败的根拒绝入缓存。** 名字校验不再看目录的 `ctime`，而目录签名原本能捕获它：某兄弟在预扫描时可列出、因而被选中读取，却在 `runStatusAsync` 运行期间消失或变为不可列出，则它既不贡献 watch 也不贡献文件签名，下一次轮询会看到名字未变且无可比对项，把该 watch 隐藏到上限为止。现在 `runStatusAsync` 在交给它的非主根列举失败时（含 `ENOENT` 在内的任何原因）把快照标记为不可缓存——非主根之所以被交进来，正是因为调用方在那里看到了监视状态。预扫描时就不可读的根根本不会被选中，因此不触发这一条。把拒绝判据键于「列举失败」本身而非「零签名贡献」是承重的：选择侧只匹配文件名，读取侧还要求 PR 号是安全整数，因此只持有被读取侧过滤掉的名字的兄弟会被成功读取且合法地零贡献——按贡献判定的规则会让该 clone 的缓存永久失效。
- **扫描前记下、但本次读取未返回的名字会带一个 `missing` 签名。** 上面那条列举失败标记只覆盖「整个目录无法列出」且只针对非主根。有两形会绕过它：主根目录在读取中途消失（主根是无条件交入的，而它常规的 `ENOENT`——从未存在 `.qwen/tmp`——必须保持可缓存），以及目录仍可列出时单个状态文件消失。两形下扫描前的名字被存下却没有对应签名，因此以同名重建后校验通过，把该 watch 隐藏到上限为止。为此扫描把扫描前名字以 `preScanNames` 传给 `runStatusAsync`，读取器对其中每一个「自身列举未返回」的名字直接写入 `missing` 哨兵而不重 `lstat`——若重 `lstat`，当文件在 `readdir` 与 `lstat` 之间恢复（或二者瞬态分歧）时会存下当前存在的真实签名，把该 watch 隐藏到上限为止。该规则严格键于「列举中缺失的名字」，绝不退化为「未贡献签名」，因此上面那条被过滤名字的兄弟仍可入缓存。
- **保持不变。** 单次 `git worktree list`、`vouchedScanRootsAsync`、realpath 扇出、写入侧防护、动态时间重算，以及全部代际/信任校验都按第 3 节保留。它们现在只在真正的成员或监视变更时运行，而不是每次轮询。

**改动后的开销形态。** 稳态轮询是一次缓存命中：无 `git` 子进程、无 vouch、无 realpath 扇出。校验仍是 O(worktree) —— 每个 worktree 一次 `readdir`，对数百个不含 `.qwen/tmp` 的目录以 `ENOENT` 失败——因为监视可能出现在原本没有的兄弟目录里，而只有该目录自身能揭示这一点。不读取该目录就想发现这种情形，等于用即时性保证换延迟，本改动不做这种交换。

**仍会触发冷扫描的情形。** 正在运行的 watch 会在自己的回合里重写 state、gate 游标、checked 与 fix 文件，而每次命中都会重新校验这些文件的 stat 签名，因此落在这类写入之后的轮询会未命中并重扫。这是正确的——列表内容确实变了——也是冷路径仍按轮询节奏运行的唯一情形。目录时间戳已完全不参与，所以兄弟 `.qwen/tmp` 中的无关临时文件不会把它带回来。

## 约束与风险

- **粗粒度文件系统时间戳**：同一毫秒内同 inode 且同字节长度的原地覆盖由 TTL 上限兜底。第 3 节设为 10 s（与 `git-branches-cache.ts`、`session-list-etag.ts` 一致）；第 4 节为覆盖 60 s 轮询周期放宽到 300 s，因此在时间戳粗粒度的文件系统上，这类编辑最长可能 5 分钟不可见，而不是 10 秒。纳秒时间戳的文件系统（ext4、XFS、Btrfs、APFS）实际不受影响，其它所有变更类别仍由下一次轮询的签名校验立即捕获。
- **`git worktree move`**：仅修改 `.git/worktrees/<name>/gitdir` 而不改变 `.git/worktrees` 目录 mtime 时，成员签名不变——已实测：`git worktree move` 前后 admin 目录的 `ino:size:mtimeMs:ctimeMs` 逐字节相同。第 4 节关闭了被移动 worktree 原本持有 `.qwen/tmp` 的两形：持有监视（名字集合缩小）与只持有临时文件（存在但空 → 不存在）。剩余一形是从未有过 `.qwen/tmp` 的 worktree 被移动：不存在仍是不存在，因此在新路径起的监视最长一个上限内不可见。目录签名版本对这一形同样盲；变化在于 10 s 上限低于所有轮询周期使其实际不可观测，而 300 s 上限加真实命中则不然。
- **命中不重跑 vouching**：快照写入后，某兄弟的 `.git` 指针被改写到另一个仓库，它仍会被列出直到上限——成员签名、监视状态名字、监视文件签名都不因此变化。这是既有行为（目录签名版本命中时同样不重跑 vouching），放宽的上限使它从只在 10 s 窗口内可达变为稳态可达。
- **扫描时被 vouching 丢弃的持有监视的兄弟**：上一条的镜像形。扫描前名字对每个 worktree 都会捕获，但只有 vouch 通过的子集会被交给读取器，因此某兄弟在 repair 或 NFS 抖动期间读 `.git` 指针瞬态 `EACCES`/`ESTALE` 而 vouch 失败时，它既不贡献 watch 也不触发拒绝——列举失败标记只对读取器真正收到的根生效。它存下的名字仍能校验通过，于是列表最长一个上限内漏掉该 watch，而片刻后的冷扫描会列出它。同因既有；要闭合需要一条键于「有名字却被 vouching 丢弃」的拒绝，且不得对 `filterNonNestedRoots` 有意丢弃的嵌套根同样触发，否则这类 clone 将永不入缓存。
- **连 stat 都失败的兄弟会拒绝每一次写入**：位于他人私有 home 下的 worktree、不可搜索的祖先目录、或返回 `ESTALE` 的 NFS 挂载，会让 `readdir` 与 `stat` 双双失败，扫描不可观测因而永不入缓存——实测每次轮询持续 1 次 `git` 子进程。列表仍正确，损失的只是缓存收益。这是既有且未变的行为：目录签名版本的 `statSigAsync` 在同样路径上抛错并以同样方式拒存。它是多用户 clone 上缓存的覆盖缺口，不是回归；此处有意保持 fail-closed 而不塌缩为「无名字」，因为既有的不可观测目录用例正钉住该拒绝。
- **git 层失败对命中校验不可见**：命中不跑任何 git 命令，因此让 git 自身拒绝该仓的变化——对 `.git` 做 `chown` 触发 dubious-ownership、git 二进制被移除或损坏——不改动任何已记录签名，会继续端出缓存列表直到上限，而冷扫描会答 `available: false`。既有类别，由上限兜底；300 s 上限把它从 10 s 放宽。
- **瞬时读取失败被当作持久的 `unreadable` 条目入缓存**：`recordSig` 已成功 lstat 状态文件，随后真正的读取可能瞬时失败（fd 压力下的 `EMFILE`/`ENFILE`、`EIO`、NFS `ESTALE`）。`readStateAsync` 把所有读取错误吞成同一句「不是普通文件」，读取器的 catch 只写 `unreadable` 而不改 `cacheable`，于是快照照常入缓存。压力消退后该文件的 inode、大小、mtime、ctime 全程未动，此后每次命中都校验通过并继续端出这条虚假 `unreadable`——把该 watch 隐藏并给出破坏性的 cleanup 提示——最长一个上限。这与粗粒度时间戳盲区不同：那里是内容变了而签名没变，这里是签名正确地没变而**观测**是瞬时的。既有形态，窗口由 10 s 放宽。要闭合需让 `readStateAsync`/`cursorOfAsync` 区分「文件形态拒绝」与「瞬时 I/O errno」并只把后者标记为不可缓存；把全部 `unreadable` 都标记不可缓存反而会让一个真正损坏的状态文件永久禁用该 clone 的缓存。
- **TS 文件行数棘轮**：`packages/acp-bridge/src/session-control-plane.ts` 上限钉死在 18,364 行；将统计缓存实现独立放在 `packages/acp-bridge/src/session-stats-cache.ts` 将 control-plane 净增控制在 +21 行（18,307 / 18,364）。

## 验证计划与验收标准

1. **单元测试**：
   - `packages/acp-bridge/src/session-stats-cache.test.ts`（含单元测试与真实 `createAcpSessionBridge` 集成用例）：验证 TTL 命中与过期、2 s 后卡死子进程错误暴露、单飞合并、错误不缓存、prompt/旁路请求/rewind 结束时的代际失效（不合入陈旧在途 RPC）、已关闭/退出中会话立即抛 `SessionNotFoundError`。
   - `packages/cli/src/serve/routes/workspace-git-ignored.test.ts`：验证缓存命中零 `execFile`、部分批次命中/未命中、根 `.gitignore` / 嵌套 `.gitignore` / `git add -f`（`<gitDir>/index`）/ `.git/info/exclude` / `.git/info/sparse-checkout` / `core.excludesFile` / `[include]` 目标 / worktree `config.worktree` 的即时失效、`HOME` 环境隔离、中断与截断批次不入缓存、TTL 过期重扫。
   - `packages/cli/src/serve/routes/autofix-pr-watches.test.ts` 及 `packages/cli/src/commands/autofix-pr/status.test.ts`：验证 `runStatusAsync` 与 `runStatus` 行为一致（含 FIFO/软链拒绝与不可读条目）、daemon 路径零 `fs.*Sync` 调用、连续轮询命中缓存零 `git worktree list` 与零 `vouchedScanRootsAsync`、新建/修改/删除监视文件与 `git worktree add/remove` 及 `worktreePath` 增删时的即时失效、缓存命中时 `now`/`checkedRecently`/`fix.fresh` 动态更新、TTL 过期、以及缓存命中路径上的代际关闭拦截。第 4 节新增：兄弟 worktree `.qwen/tmp` 中的无关临时写入不击穿缓存，而同一目录中监视状态文件的出现与消失仍立即失效；可 `stat` 但不可列出的兄弟目录仍允许入缓存；被选中读取却在读取中途变为不可列出或消失的兄弟会拒绝入缓存，并在下一次轮询被列出；对只持有临时文件的兄弟做 `git worktree move` 会失效，且新路径起的监视会被列出；只持有被读取侧过滤掉的状态文件名的兄弟仍允许入缓存；`.qwen/tmp` 是普通文件的兄弟仍允许入缓存；主根目录在读取中途消失、单个状态文件在读取中途消失、兄弟目录中两个状态文件消失其一、以及扫描前状态文件在磁盘仍在时被本次 `readdir` 遗漏，各自以 `missing` 签名入缓存并在下一次轮询失效、随即被列出；目录列举顺序被反转后仍命中；二十个兄弟（超过一个 `WORKTREE_SCAN_CONCURRENCY` 批次）的 clone 忽略中间兄弟的无关写入、且仍能看到最后一个兄弟中的监视；镜像的客户端周期与上限关系会对照从源码读出的 hook 导出字面量校验；两种 Web Shell 周期（15 s 与 60 s）各以固定间隔跨满一个上限窗口重放，全程只有一次冷扫描，并在绝对上限时刻（而非命中刷新后的时刻）过期。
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

## 第 4 节实测结果（`#19754`，Linux x64，同一共享仓，357 个活跃 worktree）

在真实共享仓上对构建后的路由模块测量：用 `PATH` 垫片统计真实 `git` 子进程数（不使用模块 mock），并在两次调用之间推进 `Date.now` 来模拟各轮询周期，因此 60 s 周期的 12 次轮询无需真等 12 分钟。两臂都在同一 worktree、同一 `origin/main`（`70bd0f9087c`）上构建并前后紧接测量，基线臂通过临时还原改动前的路由源码得到。该 clone 与其它活跃会话共用，绝对耗时随负载波动；命中率与子进程计数是确定性的，也是承重证据。

| 臂     | 周期 |    命中率 | 每 12 次轮询的 `git` 子进程 |     均值 |      p50 |       p95 |
| ------ | ---: | --------: | --------------------------: | -------: | -------: | --------: |
| 改动前 | 15 s |        0% |                          12 | 55.48 ms | 55.05 ms |  65.05 ms |
| 改动后 | 15 s |  **100%** |                       **0** | 10.08 ms |  9.84 ms |  13.72 ms |
| 改动前 | 60 s |        0% |                          12 | 52.06 ms | 51.75 ms |  55.86 ms |
| 改动后 | 60 s | **83.3%** |                       **2** | 35.71 ms | 14.64 ms | 178.29 ms |

- 这些命中率是 12 次轮询的窗口产物，不是稳态上限。硬上限为环境周期五倍时，渐近命中率为 1 − 周期/上限：15 s 下 95%、60 s 下 80%。相位不同的窗口会测得更低——一轮独立验证在 60 s 下测得 75%——因此 15 s 行的「100%」指该窗口内每次轮询都命中，而非该路由永不重扫。
- 负载较轻时重跑改动后臂：15 s 均值 8.91 ms / p50 7.61 ms，60 s 均值 16.10 ms / p50 7.58 ms，命中率与子进程数不变（100% / 83.3%，0 / 2）。60 s 的 p95 就是每个 TTL 上限周期里仍付冷扫描的那一次轮询；负载高时这一次可能超过改动前臂的 p95——这是保留硬上限而非滑动窗口的真实代价。
- 抗无关写入的测量方式：在两次轮询之间往某兄弟 worktree 的 `.qwen/tmp` 写一个无关文件，改动前的下一次轮询拉起 `git` 并重扫（64.44 ms）；改动后仍是缓存命中、0 子进程（6.66 ms）。
- 一致性：各臂都返回同一条 watch 且 `available: true`；合并树上 `autofix-pr-watches.test.ts` 的 47 条与 `commands/autofix-pr/status.test.ts` 的 25 条用例全绿，含既有的全部失效、TOCTOU、目录不可观测与代际关闭臂。
- 变异见证（每条均已还原并复跑全绿）：去掉 `observeTmpWatchNames` 中的 `STATE_FILE_RE` 过滤会让抗无关写入臂失败（`parseWorktreePaths` 实际 2 次、期望 1 次）；把 `AUTOFIX_PR_WATCHES_CACHE_TTL_MS` 还原为 `10_000`、以及把上限缩到 `90_000`，都会让两条周期臂在所声明的关系上失败（分别为 `expected 10000 to be greater than or equal to 300000` 与 `expected 90000 to be greater than or equal to 300000`）；命中时刷新 `expiresAt`（滑动窗口）会让两条周期臂在绝对过期步失败（`parseWorktreePaths` 实际 1 次、期望 2 次）；把「可 stat 但不可列出」的兄弟当作不可观测，会让不可列出兄弟臂失败（`parseWorktreePaths` 实际 2 次、期望 1 次）；去掉「选中根列举失败即标记不可缓存」会让两条读取中途臂在直接的读取层断言上失败（`expected true to be false`）——正是这条直接断言让该标记独立承重，而不被「下一次轮询由 `missing` 哨兵覆盖同样情形」所掩盖；把 `TMP_DIR_ABSENT` 塌缩回空串会让 `git worktree move` 臂以同样方式失败；把拒绝判据改回「零签名贡献」而非「列举失败」会让被过滤名字臂失败（`parseWorktreePaths` 实际 2 次、期望 1 次）——这正是选择该判据所要避免的回归；去掉「为读取未返回的扫描前名字补 `missing` 签名」会让主根消失臂（`expected [] to deeply equal [ 7 ]`）与状态文件消失臂（`expected [ 7 ] to deeply equal [ 7, 42 ]`）失败，而兄弟目录臂仍绿（列举失败标记覆盖该形）；去掉 `ENOTDIR` 分支会让普通文件臂失败（`parseWorktreePaths` 实际 2 次、期望 1 次）；去掉名字的 `.sort()` 会让列举顺序臂失败——这是两 worktree 夹具抓不到的；把缺失名字改回经 `recordSig` 重 `lstat` 而非直接写 `missing` 哨兵会让 `readdir` 遗漏臂失败（`expected [ 7 ] to deeply equal [ 7, 42 ]`）；把缺失名字检查弱化成 `names.length === 0` 会让双文件部分消失臂失败（`expected [ 7, 43 ] to deeply equal [ 7, 42, 43 ]`）；只校验 `tmpWatchNames` 的前 `WORKTREE_SCAN_CONCURRENCY` 项会让二十兄弟臂失败（`expected [ 7 ] to deeply equal [ 7, 42 ]`）——该变异在十兄弟夹具下存活，在二十个未补零命名的兄弟下同样存活，因为 git 按字典序列出 worktree，未补零的 `-19` 排到第 11 位、仍在首批之内；把 hook 的环境周期改成 `120_000` 会让源码平价臂失败（`expected 120000 to be 60000`）。
