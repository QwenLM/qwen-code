# Daemon Worktree 保留加固与会话回收设计

[English](2026-12-10-worktree-retention-and-session-reclaim.md) | [简体中文](2026-12-10-worktree-retention-and-session-reclaim.zh-CN.md)

- **日期：** 2026-12-10
- **状态：** 切片 1（`#19834`，`Fixes #18489`）与切片 2（归档释放 worktree、PR/归档分层淘汰排序、多工作区共享仓库协调）已实施；切片 3 独立推进
- **关联：** `#18489`、`#17237`、`#19834`、`2026-11-14-web-shell-codex-worktree-parity.zh-CN.md`、`2026-11-17-worktree-retention-snapshots.zh-CN.md`、`2026-11-21-web-shell-worktree-retention-restore.zh-CN.md`

## 1. 问题背景

`worktree.defaultForNewSessions` 默认开启（`true`）后，受信任 Git 工作区中的每个新建 Web Shell 会话在发送首条消息时都会创建独立 worktree。虽然 `worktree-retention.ts`（`#18009`）及后续修复（`#18494`、`#19215`）已建立按数量保留清扫（`worktree.maxRetained`，默认 `15`），生产环境仍存在四类明显缺口：

1. **全树无界打包与 `.qwen/` 归档膨胀（`#18489` 缺陷 2）：**
   - `captureWorktreeSnapshot` 即使在 0 个 tracked 文件改动时也会将整个仓库工作树打成全量 `.tar.gz`，且单次淘汰最多执行三次全树哈希与解包校验。
   - `DISPOSABLE_IGNORED_ROOTS` 仅排除 `node_modules`、`dist`、`coverage`。被忽略的 `.qwen/worktrees/`、`.qwen/tmp/`、`.qwen/cache/` 及常见可再生构建缓存（`.next`、`.venv`、`__pycache__`、`target/debug`、`target/release` 等）被全量打包，真实宿主机上产生单包 1.8 GiB / 30 万文件的归档。
   - 打包前缺少文件数与总字节上限保护，无法防止失控的未跟踪目录树拖垮 Daemon 事件循环与磁盘空间。
2. **每工作区独立 30 秒定时器导致 `W²` 扇出与 `O(E × S)` sidecar 扫盘（`#18489` 缺陷 3）：**
   - `server.ts` 为每个受信任工作区独立启动一个 30 秒 `setInterval`。每次 tick 都会对全部 `W` 个已注册工作区跑一遍 `loadScopes`（产生 `O(W²)` 次 `git rev-parse` 子进程与每 30 秒刷屏的 `retention scopes=` 日志），且多个工作区会并发执行重抓包争抢主线程。
   - `collectEligible` 对每个候选调用 `verifyWorktreeCleanupOwnership`，后者重复读取 `chats/` 与 `chats/archive/` 下全部 `.worktree.json`（形成 `O(E × S)` 磁盘读放大，随历史已淘汰 sidecar 累积持续恶化）。
3. **快照只生不死，磁盘永久泄漏：**
   - 显式删除会话（`SessionService.removeSession`）只删 `.worktree.json`，不删 `<sessionId>.*.worktree-snapshot.{tar.gz,json}` 快照对，留下永久孤儿文件。
   - 已落盘快照没有任何保留天数或总容量上限，长期运行无限增长。
4. **后续缺口（切片 2 与切片 3）：**
   - 归档会话（`archiveDaemonSessions`）仅将记录搬到 `chats/archive/` 而不回收 checkout，导致已归档会话继续与活跃会话争夺 `worktree.maxRetained` 配额；多工作区共享同一仓库时整仓停摆；纯 `qwen serve` Daemon 进程不会执行 `startBackgroundHousekeeping`。

## 2. 目标与范围边界

改造拆分为三个可独立交付、依次合入的 PR 切片：

- **切片 1（本 PR，`Fixes #18489`）：**
  1. Daemon 全局单保留调度器（每个 `WorkspaceRegistry` 仅维护一个定时器、单轮 `O(W)` 全局 scope 发现、跨工作区抓包全局串行化 `concurrency = 1`、仅在 scope 变化时打印 `retention scopes=` 日志）以及 `collectEligible` 内的 `O(S)` 内存所有权预检索引。
  2. Schema v3 增量快照（`WORKTREE_SNAPSHOT_SCHEMA_VERSION = 3`），完整向下兼容历史 v2 全树快照的读取、恢复与校验。干净 worktree 仅生成 ~74 字节的空根 `.tar.gz`；脏 worktree 仅打包变更/新增/未跟踪/非可再生忽略文件及空目录。
  3. 扩充可再生忽略路径判定（`DISPOSABLE_IGNORED_ROOTS` + `DISPOSABLE_IGNORED_SUBPATHS`，涵盖 `.qwen/worktrees`、`.qwen/tmp`、`.qwen/cache`、自定义 `worktree.root`、`target/debug`、`target/release`），并由 `worktreeHasWork` 与 `readSnapshotExclusions` 共享同一几何判定（严格保持 R6-1 不变量）。
  4. 打包前显式预算上限（`DEFAULT_SNAPSHOT_MAX_FILES = 25_000`、`DEFAULT_SNAPSHOT_MAX_BYTES = 512 MiB`）与目录扫描/校验中的周期性事件循环让出，确保后台回收永不饿死 `/health`。
  5. 快照生命周期回收：`SessionService.removeSession` 同步清理该会话已有的快照对（同时保留 `deleteDaemonSessions` 在删除仍有脏改动会话后写入的抢救快照）；按工作区低频执行按龄/按量快照修剪（默认保留 `30 天`、每工作区总上限 `1 GiB`、`10 分钟` 安全宽限窗）。
  6. 对增量快照依赖的不可达 detached HEAD 提交做 best-effort git ref 锚定（`refs/qwen-worktree-snapshots/<sessionId>`），防 `git gc` 回收；删除会话或清理快照时同步清除该 ref。
- **切片 2（后续 PR）：** 归档触发 worktree 回收、分层淘汰优先级（已合并 PR → 已归档 → 活跃）、以及多工作区共享仓库的统一协调回收。
- **切片 3（后续 PR）：** 将每日 `startBackgroundHousekeeping` 接入 `qwen serve` Daemon 生命周期、`maxSessions` 触顶前对零订阅空闲会话执行 LRU 驱逐，以及无损冷会话分层。

**切片 1 非目标：**

- 不变更磁盘快照对命名契约（`<sessionId>.<createdAt>.<pid>.worktree-snapshot.{tar.gz,json}`）与 `WorktreeRemovalState.archiveKey` 格式，确保 `session-list-etag.ts`、`session-list.ts`、`worktree-snapshot-pairs.ts`、`worktree-snapshot-binding.ts` 与 Web Shell UI 协议零破坏。
- 不自动删除用户会话转录文件（`.jsonl`）。
- 不削弱任何 fail-closed 所有权、软链越界防护、hidden index bit、submodule 或挂起 git 操作守卫。

## 3. 技术方案（切片 1）

### 3.1 共享可再生忽略路径几何判定（`worktree-disposable-paths.ts`）

将可再生忽略路径判定抽取至 `packages/core/src/services/worktree-disposable-paths.ts`（并从 `gitWorktreeService.ts` re-export 保持向后兼容）：

- **`DISPOSABLE_IGNORED_ROOTS`：** `node_modules`、`dist`、`coverage`、`.next`、`.nuxt`、`.vite`、`.parcel-cache`、`__pycache__`、`.pytest_cache`、`.mypy_cache`、`.ruff_cache`、`.venv`、`.gradle`。
- **`DISPOSABLE_IGNORED_SUBPATHS`：** `.qwen/worktrees`、`.qwen/tmp`、`.qwen/cache`、`target/debug`、`target/release`，以及传入的规范化自定义 `worktreeRoot`。
- **折叠忽略祖先目录处理：** 当 `.gitignore` 整目录忽略 `.qwen/` 或 `target/` 时，`git status --porcelain --ignored=matching -z` 仅输出单条折叠项 `!! .qwen/`。`worktreeHasWork` 与 `readSnapshotExclusions` 采用完全一致的展开判定：
  - `readSnapshotExclusions` 将该折叠忽略目录下的可再生子路径加入 `matcher.dirs`，同时保留同级非可再生忽略文件（如 `.qwen/settings.local.json`）正常入包。
  - `worktreeHasWork` 仅在该折叠忽略目录下所有直接子项均为可再生子路径/根目录或软链接时才豁免（遇到读取错误或未识别兄弟项一律 fail-closed 视为有工作）。
  - 任何已跟踪或强制 `git add -f` 的文件不会以 `!!` 出现，绝不会被排除。

### 3.2 Schema v3 增量快照与捕获边界（`worktree-snapshot-service.ts`）

- **Schema 版本：** 将 `WORKTREE_SNAPSHOT_SCHEMA_VERSION` 从 `2` 升级为 `3`。
  - `readWorktreeSnapshotMeta` 同时接受 `version === 2`（历史全树快照）与 `version === 3`（增量快照）。旧版本程序遇到 `version: 3` 会明确拒绝，不会把增量归档误当全树校验。
  - `restoreWorktreeSnapshot` 恢复算法保持不变：调用方先通过 `git worktree add` 检出 `meta.headCommit`（或 `meta.branch`），随后 `restoreWorktreeSnapshot` 清理冲突的 HEAD 目标、应用纯删除列表 `meta.dirty.deleted` 及空未归档祖先目录清理、解压归档成员并重建硬链接与软链接。
- **捕获路径（v3 增量）：**
  1. 校验 `.git` 存在，读取 `matcher` 与 `git status --porcelain --untracked-files=all --ignored=matching -z`。
  2. 异步遍历非排除目录（每处理 `1000` 个条目通过 `setImmediate` 让出事件循环），收集空目录（自动抑制因排除整目录折叠或逐文件 `/**` glob 可再生子路径而产生的空祖先目录），并检查非普通文件（FIFO/socket/设备文件）、磁盘现存保护路径大小写变体（`.git`、`.qwen-session`）与非 UTF-8 软链接目标；对 `.git`、`.qwen-session` 与 `matcher.dirs` 直接 `O(1)` 跳过。
  3. 构造精确增量清单：磁盘上存在的已修改/新增/重命名/类型变更 tracked 文件、未跟踪文件/软链接（不含 `.qwen-session`）、非可再生忽略文件/软链接、非排除空目录及其父目录。
  4. 在调用 `tar.create` 前强制检查捕获预算：
     - `DEFAULT_SNAPSHOT_MAX_FILES = 25_000`（增量文件 + 软链接 + 空目录数）
     - `DEFAULT_SNAPSHOT_MAX_BYTES = 512 * 1024 * 1024`（512 MiB，按设备/inode 去重避免硬链接重复计费）
     - 任一超限时在写临时文件前直接抛出 `WorktreeSnapshotBoundExceededError`，保留调度器保留 checkout 并进入既有指数退避。
  5. 调用 `tar.create({ cwd, file: tmp, gzip: true, portable: true, noMtime: true, jobs: 1, noDirRecurse: true }, ['.', ...sortedDeltaEntries])`。干净 worktree 仅传 `['.']`，产出合法的 74 字节 `.tar.gz`。
- **校验路径（`checkoutMatchesCapture` / `verifyRestoredWorktreeSnapshot`）：**
  - `meta.version === 3`：校验 `HEAD`、`branch`、增量 tar 内全部成员（文件 blob 哈希与可执行位、软链接目标、硬链接、目录）、当前 `git status` 的脏/未跟踪/非可再生忽略集合、`known.files` 与 `known.directories`（保持强制加入忽略文件与滞后 FIFO 检查）、纯删除集合（`meta.dirty.deleted` 减去已归档成员）及空目录集合。
  - `meta.version === 2` 或未提供 `version`：保留既有全树校验逻辑不变。
- **Detached 提交防 GC 锚定：** `worktree-orphan-cleanup.ts` 为 detached worktree 抓包时，若 `headCommit` 无法从任何本地/远端分支或 tag 到达，则 best-effort 写入 `refs/qwen-worktree-snapshots/<sessionId>`，防止 `git gc` 回收增量恢复所需的提交；删除会话或修剪快照时同步清理该 ref。

### 3.3 Daemon 全局保留调度器与 `O(S)` 所有权索引（`worktree-retention.ts`）

- **按 `WorkspaceRegistry` 共享单一调度器：**
  - 保持 `startWorktreeRetention(runtime, registry, coordinator, intervalMs?)` 导出签名与 `WorktreeRetentionController` 契约不变，使 `server.ts`（行数卡在棘轮上限 `4962`）与既有生命周期测试无需改签且零增长。
  - 内部通过 `WeakMap<WorkspaceRegistry, SharedRetentionScheduler>` 归口：每个 registry 仅维护 **1 个**定时器、每轮仅执行 **1 次**全局 scope 发现（`O(W)` 而非 `O(W²)`）、跨工作区清扫全局串行执行（`concurrency = 1`），最后一个工作区停止时自动销毁定时器。
  - 对 `qwen serve: retention scopes=...` 日志做签名去重，仅在 scope 摘要发生变化时输出。
- **`collectEligible` 内的 `O(S)` 预检：**
  - 每轮清扫仅遍历 `chats/` 与 `chats/archive/` 下全部 `.worktree.json` 一次，建立内存态规范路径属主索引（`ownersByPath`、`invalidSidecars`）。
  - 候选筛选阶段以 `O(1)` 判定路径冲突，不再在循环内重复调用全盘 `verifyWorktreeCleanupOwnership`。
  - 真正执行物理删除前，仍保留加锁后的完整磁盘 `verifyWorktreeCleanupOwnership` 复核。

### 3.4 快照生命周期回收

1. **删除会话同步清快照（`SessionService.removeWorktreeSidecars`）：**
   - 删除 `<sessionId>.worktree.json` 时，在 `chats/` 与 `chats/archive/` 同步调用 `removeWorktreeSnapshotsForSessionSync(chatsDir, sessionId)`。
   - 由于 `deleteDaemonSessions` 先执行 `service.removeSession` **再执行** `executeWorktreeCleanup(cleanupPlan)`：删除此前已被保留清扫淘汰的会话会彻底清掉旧快照，而删除仍有未提交改动的会话会清掉陈旧历史快照并照常写入最新抢救快照。
2. **低频快照配额修剪（`pruneWorktreeSnapshots`）：**
   - 保留调度期间按工作区每小时最多扫描一次 `chats/` 与 `chats/archive/`。
   - 严格保护 `mtimeMs` 落在 `10 分钟`安全宽限窗（`DEFAULT_SNAPSHOT_PRUNE_GRACE_MS = 10 * 60 * 1000`）内的快照，避免误伤进行中的抓包、并发恢复及刚生成的抢救快照。
   - 清理 `mtimeMs` 超过 `30 天`（`DEFAULT_SNAPSHOT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000`）的快照对或残缺孤儿文件。
   - 强制每工作区 `1 GiB` 总容量上限（`DEFAULT_SNAPSHOT_MAX_TOTAL_BYTES = 1024 * 1024 * 1024`），超限时按最旧 `mtimeMs` 依次淘汰（优先未引用孤儿快照，其次已归档会话，最后最旧活跃会话）直至回到预算内。

## 3.5 技术方案（切片 2）

### 3.5.1 归档触发 worktree 回收与活跃配额解耦

- **归档池与活跃池解耦（`worktree-retention-priority.ts`）：**
  - 当 `worktree.maxRetained > 0` 时，`selectWorktreeEvictionOrder` 将通过全部安全校验的候选拆分为 `archived`（`chats/archive/`）与 `active`（`chats/`）两个池子，不再让已归档会话占用 `active` 会话的 `maxRetained` 名额。
  - 所有通过所有权、活跃桥接、退役围栏、pin、cron 绑定、嵌套工作区、外部活进程及退避校验的 `archived` 候选，均优先于超额 `active` 候选（按最旧优先、规范路径决胜）通过既有 snapshot-then-delete 路径回收（复用 v3 增量快照，干净目录仅 ~74 字节）。
  - 取消归档时，`unarchiveDaemonSessions` 会将 `.worktree.json` 与快照对一并搬回 `chats/`，用户仍可通过 `restoreWorktreeFromSessionSnapshot` 无损重建工作树。
  - 当 `worktree.maxRetained === 0` 时，自动保留对活跃与已归档会话一律继续保持完全关闭。
- **归档后异步唤醒共享调度器（`worktree-retention-scheduler.ts`、`session-archive.ts`）：**
  - 共享调度器暴露 `triggerWorktreeRetentionSweep(registry)`（以及内部按 `coordinator` 关联的 `triggerWorktreeRetentionSweepForCoordinator(coordinator)`）；若已有周期在途，触发时置 `rerunRequested = true`，在当前周期结束后立即合并执行一轮跟进清扫。
  - `archiveDaemonSessions` 在释放全部归档锁与 worktree 锁之后，只要本次新归档的会话中至少有一条带有 worktree sidecar（`!areWorktreeSidecarsAbsent(service, sessionId)`），即异步唤醒共享调度器（显式传入 `workspaceRegistry` 时优先按 registry 触发，否则在 Daemon 模式下自动按 `coordinator` 关联触发；当 `coordinatorLockHeld === true` 时通过 `setImmediate().unref()` 延后到外层锁退出后触发）。
  - 归档不含 worktree 的普通会话，或未启动保留调度器直接调用 `archiveDaemonSessions` 时均为严格 no-op，完整保持 `session-archive.test.ts` 既有契约并避免锁序反转。

### 3.5.2 活跃池智能淘汰优先级（终态且干净 PR 优先出列）

- 在 `active` 候选池中（`worktree-retention-priority.ts`）：
  - 当 `active.length <= limit` 时，不淘汰任何活跃会话，且不读取 `.pr.json` 也不调用 `worktreeHasWork`（零额外磁盘与 git 开销）。
  - 仅当 `active.length > limit` 时，`selectWorktreeEvictionOrder` 才通过 `readSessionPrsDetailed` 只读检查 `<sessionId>.pr.json`（fail-open：缺失、畸形或不可读一律当作无 PR 信息，绝不中断清扫）。
  - 活跃候选仅在**同时满足**以下两项条件时降入较低保留层级（`0`，优先于进行中活跃层级 `1` 被淘汰出超限名额）：
    1. 至少绑定 1 条 PR（`prs.length > 0`），且**所有**关联 PR 均处于终态（`merged` 或 `closed`）；
    2. 工作区干净（`!(await worktreeHasWork(plan.lockKey, undefined, { worktreeRoot: plan.worktreeRoot }))`；检测抛错时 fail-closed 视为有工作，保留在层级 `1`）。
  - 无 PR、存在任一 `open` 或状态未知 PR、或存在未提交改动的工作区均保持在标准活跃层级 `1`，严格延续原有 recency + 规范路径决胜排序。

### 3.5.3 多工作区共享仓库的统一协调清扫

- **单工作区直调与共享调度器协调的明确边界（`worktree-retention-shared-root.ts`、`worktree-retention-scheduler.ts`）：**
  - 不经共享调度器协调、直接单工作区调用 `sweepWorktreeRetentionOnce(runtime, registry, coordinator)` 时，保持原有单工作区保守 fail-closed 语义（只要 `holders.length !== 1` 一律返回 `management root is shared`，完整保留 `refuses a shared root when the other limit is 0/1` 等既有安全契约）。
  - 在共享保留调度器（`startWorktreeRetention`）中，同属一个 `repoTop` 的已注册工作区按 `repoTop` 连续分组并在同一份新鲜 scope 快照下全局串行清扫（`concurrency = 1`）。
  - 共享同一管理根（`holders.length > 1` 且指向同一规范 `scope.root`）**仅当以下全部 fail-closed 前提同时成立**才准入协调清扫：
    1. 同 `repoTop` 下的全部兄弟工作区均为 `active`（不存在 `draining`、`transitioning` 或 `blocked` 兄弟）、`trusted === true`、配置合法（`settingsError === undefined`）且具备有效已认证的 `root`。
    2. 共享同一 `scope.root` 的全部持有者均满足 `limit > 0`（任一兄弟配置 `maxRetained === 0` 即否决该共享根）且均已在共享调度器中注册且未停止。
    3. 同 `repoTop` 下全部兄弟工作区的规范 `active` 与 `archived` `chats/` 存储目录两两互不重叠（`hasDistinctWorkspaceChatsDirs`）。
    4. 同仓各工作区若配置了互不重叠的自定义 `worktree.root`，在满足仓级信任/状态/配置不变量的前提下仍各自按独享根独立清扫。
  - **跨工作区所有权与存活围栏：**
    - 每个参与协调的工作区仍按自身 `workspaceCwd` 归属维护各自的 `maxRetained` 配额，绝不越权淘汰兄弟工作区的会话。
    - `collectEligible` 一次性建立覆盖本工作区与同仓全部兄弟 `chats/` + `chats/archive/` 的合并 `O(S_total)` `WorktreeSidecarIndex`，并跨同仓全部兄弟检查活跃桥接、退役围栏、pin 与 cron 绑定（每个兄弟均在 `runWithWorkspaceRuntimeStorage(sibling.runtime, ...)` 内隔离读取）。
    - `verifyWorktreeCleanupOwnership` 与 `assertNoConflictingWorktreeOwners` 支持 `additionalSidecarDirs`：任一兄弟工作区中指向同一 checkout 的 sidecar（包括带 `supersededBy` 的 tombstone，因为 reset 绝不跨工作区移交所有权）或任一不可读/畸形兄弟 `.worktree.json` 均 fail-closed 保留 checkout。
    - 物理删除前（`beforePhysicalRemoval`）重新执行全局 scope 发现，通过 `verifyCoordinatedSharedRootUnchanged` 校验同仓兄弟与共享根持有者集合（runtime 实例身份、信任态、配置、`limit > 0`、独立 `chats/` 目录及调度器活跃注册态）毫发未变，并执行无索引的新鲜磁盘全扫 `verifyWorktreeCleanupOwnership` 及新鲜跨兄弟 live/pin/cron 复核；任何漂移立即中止删除并按既有冲突/无冲突快照规则收尾。

### 3.5.4 合入后评审跟进加固

在切片 2 合入之后独立落地，闭合该 PR 提出的六条非阻塞评审意见：

- **独享根路径的同仓信任否决：** `evaluateSharedRootCoordination` 在返回 `unique` 之前，只要同 `repoTop` 存在任一 untrusted 兄弟即拒绝。兄弟失去信任后会丢弃 workspace 设置层，其有效根可能掉回默认根，使剩下那个受信任持有者成为自定义根的唯一持有者，而该 untrusted 兄弟的 sidecar 仍可指向该自定义根下的 checkout。此举让 §3.5.3 第 4 点声称的仓级信任不变量在独立清扫路径上真正生效，而不再只在协调分支中成立。
- **共享 fail-closed 谓词单点化：** `repoSiblingsSweepable` 与 `rootHoldersSweepable` 成为唯一的围栏定义，由调度器预计算（`computeCoordinatedSharedRoots`）、逐 scope 评估（`evaluateSharedRootCoordination`）、删除前复核（`verifyCoordinatedSharedRootUnchanged`）以及 `removeRetainedCheckout` 中加锁的抓包前兄弟复核四处共同委托。抓包前复核经 `refreshSiblingRetentionSettings` 重读兄弟配置并套用完整围栏，因此准入之后兄弟失去信任会在**花费抓包之前**否决删除，而不只是在绑定后的物理删除门才拦下。
- **独享根的兄弟生命周期与清理：** 每个 scope 都保留准入时同 `repoTop` 的兄弟描述符。独享根物理门会否决任何准入 workspaceId 集合漂移，包括兄弟经 `completeDrain` 被移除；同时计算准入时与重新发现的 active/archived `chats/` 目录并集。最终所有权扫描与后续的拒绝绑定/冗余快照清理都使用同一并集，因此竞争兄弟记录会同时保住 checkout 与本次快照对；无竞争否决仍只丢弃冗余快照对。
- **每次删除只建一个 pinned checker：** `removeRetainedCheckout` 只构造一次 `createPinnedAcrossHoldersChecker(effectiveHolders)`，并在入口、`beforeRemoval`、`beforePhysicalRemoval` 三处复用；一次性包装 `isSessionPinnedAcrossHolders` 已移除。新鲜度不变，因为 `isSessionPinnedStrict` 每次调用都会重读状态。
- **调度器符号单一导入路径：** 从 `worktree-retention.ts` 移除 `getActiveRetentionSchedulerCountForTesting` / `triggerWorktreeRetentionSweep` 的 re-export 块；测试改从 `worktree-retention-scheduler.js` 导入，与生产归档路径一致。
- **探针契约由测试钉住：** 未超限用例现在对 `readSessionPrsDetailed` 与 `worktreeHasWork` 埋 spy 并断言两者均未被调用（§3.5.2 的零探针契约）；另新增一条用例让脏检测探针对干净终态 PR 候选抛错，钉住 fail-closed 分区：该候选留在活跃层级、清扫以 `issues: []` 继续、更早的活跃会话仍被淘汰。
- **修掉已合入切片带来的棘轮回归：** 已合入切片把 `sessionService.ts` 推过它此前恰好达标的上限两行，使 `main` 上的 `ts-file-size-ratchet` 门禁转红。现把两态 worktree sidecar 清理体搬入本就负责快照生命周期回收的 `worktree-snapshot-prune.ts`，导出 `removeWorktreeSidecarsAndSnapshotsSync`，会话服务只留一次委托调用。行为保持不变（缺失 sidecar 静默、其它 unlink 失败仅告警不中止、仍按每态清理快照对）。同一跟进把 `sessionService.ts` 的上限从 `7339` 下调到 `7324`，避免刚回收的余量被静默重新吃掉；`804ea8b5` 的树实测 `7321` 行，低于该 `7324` pin；`85143a62` 实测 `7323` 行（在 `7321` 上增 1 行到 `7322` 仍可通过，越过 pin 到 `7325` 行会让 `node scripts/ts-file-size-ratchet.mjs` 失败）。在 `804ea8b5` 上通过门禁，共测量 `4213` 个生产文件、`35` 个 pin；`85143a62` 在合入 main 血缘后测得 `4245` 个文件（§5.10），最新快照（§5.11）测得同样的 `4245` 个文件与 `35` 个 pin。

### 3.5.6 工作区移除后的持久所有权

仅靠准入时的兄弟列表是不够的：`completeDrain` 会从 registry 删除工作区，但有意保留其 transcript 与 worktree sidecar。下一轮 sweep，以及 daemon 重启后只剩幸存工作区的 registry，可能因此遗忘已移除工作区的 `chats/` 目录，删除仍被其引用的 checkout。进程内缓存无法覆盖这两个窗口。

1. **持久 claim 格式。** 工作区移除完成之前，daemon 扫描其 active 与 archived 两种严格 worktree 记录。对每个仍存在的被引用 checkout，写入有版本的 `<checkoutGitDir>/qwen-retention-claims/<sha256(workspaceCwd + NUL + sessionId + NUL + nonce)>-<sha256(sidecarDirs.join(NUL))>.json`——第二个哈希绑定有序的来源 sidecar 目录列表，`readClaim` 会拒绝任何两段重算不匹配的 basename——其中包含来源 workspace、session id、规范 checkout 路径、两个来源 `chats/` 目录与本次 drain nonce。该文件位于每个 worktree 的 Git 管理目录，不进入 tracked work tree：不会令 checkout 变脏，并随成功物理删除一起消失。采集使用有界的乐观稳定性围栏：写入读取到的快照后重新读取两个归档态，对任何集合或内容变化重试（最多三次）；持续变化的记录会阻止移除，绝不因归档移动静默漏掉 claim。
2. **移除事务与回滚。** 普通动态移除在准入/忙碌检查之后、注销 workspace 之前完成写入；managed quarantine 在 dispose/completeDrain 前写入。忘记一个可移除活跃 runtime 的 persisted registration 时，**不会**冻结、卸载或终止 runtime 或会话：先登记初始 claim，再忘记 persistence，并保持该 runtime 在公开协议承诺的范围内可用、可访问，直到重启。已经提交的 forget 也会留下 pending-shutdown 标记。Daemon drain 中，等所有 bridge 都关闭之后，`flushPersistedForgetClaims()` 在重启前再做一次稳定快照；采集失败会进入生命周期聚合错误，不能静默地以丢失归属完成重启。存储删除失败或返回 404 时，只回滚本次写入的 nonce，不触碰仍活跃的 runtime，也不需打开 drain 状态。nonce 同时存在于 claim 文件名与内容中，所以重复 forget 或普通 runtime 移除永远不会把先前 committed claim 原子替换掉，只会产生新的 nonce 路径，失败回滚也只可能删除该写者自己的文件。显式 runtime `DELETE` 仍进行自己的正常 drain 与快照采集；失败重试保留 pending-forget 标记与其他全部 committed nonce 文件。claim 目录必须是已解析 checkout gitdir 下的真实目录；JSON 必须小、是普通单链接文件、no-follow、以 `0600` 模式原子替换，并在读取时再次验证。写入或验证失败会阻止逻辑移除完成。取消/失败的 drain 只清理携带本次 drain nonce 的 claim；不会误删稍后的合法写者或旧 claim，而回滚失败时保留保守保护而非放松删除。
3. **读取侧所有权。** 每次 ownership 验证（包括 advisory 候选门与两道最终物理门）都从 checkout gitdir 读取 claim。可读的活 claim 即使当前 registry 已无兄弟条目，或在重启后构造了全新 registry，也仍然保留 checkout。claim 目录不存在表示没有历史；gitdir、claim、路径、读取或来源 sidecar 不可读时，一律保留，绝不把未知当作空历史。
4. **stale claim 释放。** claim 不会永久钉住 checkout。读取方重新建立来源 active/archived sidecar 索引。对于未按 §3.5.7 的存活来源规则延迟激活的 claim，每条来源记录对候选 workspace 而言都是外部记录，因此其中的 supersession tombstone 也继续构成归属证据，不适用直接 predecessor/liveness 折价。仅当没有来源记录（包括此类 tombstone）仍指向该 checkout 时，才允许 unlink claim 并让会话重新符合淘汰条件；无法删除 stale 文件或替代关系有歧义时继续保留。
5. **抓包前失败与快照保留。** 独享根把准入与 fresh 兄弟目录同时传入失败尝试的清理，而且必须早于任何物理门早退。每次物理门都以 `unread` 开始，因此确定的 controller stop 仍遵循既有回滚规则。实际调用 discovery 之前置为 `uncertain`，清空前一轮成功的 `fresh`，只有这时缺少结果或抛出异常才会同时阻止独享与协调路径的拒绝绑定和快照清理。异常以 `failed` 进入 failure backoff，干净拒绝则为 `skipped`；成功结果才转为 `complete` 并允许正常清理。未知的竞争者不能成为丢弃快照对的理由，异常也不会被吞成静默跳过。`beginDrain`/`sharedWithNonActive` 因而与 `completeDrain` 一样保留竞争记录的快照对；无竞争拒绝仍只丢弃冗余快照对。
6. **升级边界。** 持久写入保护的是新版本执行的工作区移除。若旧版本已经移除 workspace，且 registry 与持久 claim 均无历史，就无法凭空重建曾经的目录。此类遗留 checkout 在首次升级后 sweep 之前需要显式复核归属；不会凭空制造 tombstone，既存会话记录格式保持不变。

### 3.5.7 存活来源延迟、文件系统完整性与宿主收尾

初版持久化 claim 仍留下几个窗口：活跃 workspace 被自己的 pending claim 自钉、ACP 调用方缺少存活来源谓词、pending 移除重试绕过 admission 门、以及两个独立的关闭所有者。本轮在保留原有“无主 workspace / 外部 workspace”保护的前提下闭合这些转换：

1. **激活按范围判定，而非路径名巧合。** 仅当 claim 的规范来源 workspace 与候选的规范所有者 workspace 相同，且*当前* registry 仍将该来源解析为活跃时，claim 才延迟接管归属。外部、未知、draining、transitioning、blocked 或已移除来源继续保护 checkout。这避免活跃 workspace 自钉而阻止自身保留。真实 HTTP 会话删除传入 registry 支撑的探针；ACP mount 也提供探针，secondary mount 还要求当前 runtime 对象而非过期代际。primary 退役走 generation replacement，而不是非法的 primary `beginDrain`。最后一次持久注册 forget 保留 `restartRequired: true` 与活跃 runtime 直到重启；若仍有另一活跃注册，删除别名不会产生 removed-workspace claim，也不进入 pending 最终 drain。
2. **写入是稳定的事实，而非进程内缓存。** writer 捕获 active/archived 严格 worktree 记录，按规范路径顺序获取所有涉及 checkout 的 ownership 锁，把带版本、nonce 键控的 claim 写入真实 checkout gitdir，并在锁内重读两侧 sidecar 状态，要求一致后才返回。记录集合、内容、归档移动或结果不稳定都会在至多三次尝试后中止移除。只有属于该 writer nonce 的路径可回滚；已提交的更早 claim 不会被连带删除。这些锁同步协作的进程内清理与归档操作，并不声称对任意编辑 Git 状态的主机构成跨进程互斥。
3. **读取同时证明身份与包含关系。** claim 必须具有两个绝对 sidecar 路径、绝对 workspace 与 checkout 路径、与当前候选一致的规范 checkout，且其 workspace/session/nonce 元组**以及有序 sidecar 目录列表**共同哈希到实际文件名。非法类型、超大数据、符号链接、硬链接 claim、跨 checkout claim 或父目录身份变化都 fail-closed。目录枚举在 Linux 上通过 `/proc/self/fd` 绑定到已打开目录，其他平台做常规身份比对。首次打开时不存在的目录表示没有历史 claim；已打开后消失或身份变化的目录（包括空替换）视为不安全。Linux 上基于描述符的文件操作可防止被改名的名义目录或替换符号链接把写入、回滚或 stale unlink 重定向到另一目录。其他平台只有身份检查，不具备同等描述符相对保证，也不声称覆盖相同竞态。
4. **清理在物理移除边界复检。** 显式会话删除在 `executeWorktreeCleanup.beforePhysicalRemoval` 做最终归属检查，位于快照捕获与仓库/workspace 资格检查之后。post-delete 模式仅允许被显式删除会话自身的 sidecar 与 marker 缺失；仍拒绝竞争 marker、损坏/不可读记录、活跃/pinned 会话、外部与未知 claim、非法 root 以及已注册的嵌套 workspace。该模式不是忽略另一个现已拥有该 checkout 的会话的许可。REST 与 ACP 会话删除都走同一最终门，因此 advisory 读取之后发布的外部 claim 不会被后续物理移除截断。claim 文件 open 为非阻塞：在 `lstat` 与 `open` 之间换入的 FIFO 会被已打开描述符的类型/身份检查拒绝，而不是挂起会话删除、retention drain 或更新重启。
5. **移除与重试保留逻辑归属。** 普通移除与 pending-forget 重试在捕获失败后保留 pending 成员身份，并在提交前重新执行所有幂等 admission 门。registry 已处于 `draining` 只能证明这是续跑，不能证明 controller 或 ACP mount 已真正 drain。初次尝试或 pending-forget 重试中失败的门只取消已成功进入的门。托管 quarantine 在 registry-generation 提交后、dispose/complete-drain 前标记 claim 已提交；一旦该代际不可逆关闭，后续 dispose 失败不能再成为删除唯一持久保护并假装 workspace 仍活跃的理由。聚合失败只在在途清理（包括仍允许的回滚）之后报告。fresh sibling 发现仅合并当前 `repoTop` 的 active/历史目录，因此无关仓库的损坏 sidecar 不能在此否决清理；活跃晚到 sibling 也对 coordinated 拒绝尝试的快照清理可见。
6. **单一宿主拥有 bridge 关闭，finalization 紧随其后。** serve host 以 `daemon_shutdown` dispose workspace bridge runtime，等待剩余 bridge/process-registry 关闭，然后才携带 bridge 相关关闭错误调用 workspace-management finalizer。`finishDrain({ bridgeShutdownErrors })` 刻意不做第二次 bridge shutdown；它冲刷最终 pending registration-forget claim 并保留未知关闭拒绝语义。默认 server-managed lifecycle 保留其直接 shutdown 路径。外部 lifecycle 所有者必须在自身 bridge disposal 之后调用该 finalizer，而不是收到隐式第二次 close。由于 finalizer 现在位于 process-registry 等待之后，它不会在这些进程仍在拆除时拍摄记录。pending-flush 隔离失败或未解决的 bridge/pending-workspace 关闭会成为 `WorktreeRetentionFlushError`，按需嵌套进普通 lifecycle 聚合，并阻止 best-effort 更新重启 fallback。别名-only forget、成功的最终捕获、或该 pending 集合之外的普通可容忍失败不会获得新的致命重启门。
7. **注册发布与 checkout 清理串行化。** 发布 workspace 会为其 cwd 的每个严格 worktree-marker 祖先按排序获取同一规范 checkout ownership op，然后在 `registry.add` 前复查 workspace 目录仍存在。显式会话删除也在归属门查询 registry 的嵌套 workspace 包含关系，因此即使没有 claim 或 sibling sidecar 命名它，持有另一已注册 workspace 的 checkout 也会被保留。输给已完成清理的注册会失败，而不是发布幽灵 root。
8. **快照 prune 重读存活绑定。** prune 前从当前 active/archived sidecar 重建 `worktreeRemoved.archiveKey` 引用集合，并与调用方提供的引用取并集。因此本轮写入的绑定不会因为调用方捕获前集合过期而被当作 orphan。不可读 sidecar 会中止 prune，而不是静默丢弃未知引用。
9. **普通关闭可重试失败的最终捕获。** 当 pending registration-forget 最终捕获失败时，host 拒绝在途 close promise（而不是任其挂起），保持 listener 可用，并不退出。后续信号或更新重启尝试会进入全新 drain，并可在存储故障修复后成功。真实 daemon rig 验证：第一次 SIGTERM 保留 listener/checkout，修复后第二次 SIGTERM 持久化 claim，重启后的 daemon 仍保留该 checkout。

claim 载荷模式与配置的保留层级保持不变；claim 文件名现在是两段拼接 `<sha256(workspaceCwd + NUL + sessionId + NUL + nonce)>-<sha256(sidecarDirs.join(NUL))>.json`，即把有序 sidecar 目录列表作为第二个哈希分量绑定，而不是折进第一个哈希。严格读取器接受本分支已写出的合法带版本、nonce claim；writer 从未合法产生的畸形数据会被保留而非静默丢弃。在持久化 claim 存在之前就已移除 workspace 的旧安装仍需显式归属审查，不会收到虚构 tombstone。

### 3.5.8 R3/R4 评审闭合

持久所有权评审与跟进验证留下六个可达缺口，现已在不放松 fail-closed 方向的前提下全部闭合：

1. **quarantine 采集失败在提交前可回退。** managed quarantine 在 `commitDrain` 之前采集 claim 失败时取消 registry drain；只有已提交的代际才会在后续 dispose 失败时继续保留其 claim。
2. **显式删除不会被自己的 sidecar 自钉。** claim 读取端对 `currentWorkspaceCwd` 做规范化、豁免正在删除的确切 sidecar 路径，且 stale claim 只有在按逆序目录顺序（先 `[active, archived]`、再 `[archived, active]`）完成的第二次确认扫描后才退役。这闭合了单次归档/解档迁移窗口，但不声称对外部进程在多次扫描间持续高速往复重命名具备内核原子锁。
3. **重新注册会退役被 forget 的 claim。** 发布或提升 workspace 会取消其 pending-forget 标记，并在按排序获取 ownership 锁后移除其自身的 removed-workspace claim，因此 forget 后在重启前重新注册不会锁存保护。
4. **仅在准入拓扑未变时由确定性 opt-out 清除被拒绑定。** `admittedRuntimes` 在 scope 准入时（获取 cleanup lock 之前）捕获。绑定后 `maxRetained` 变为 0 且当前 registry 全部条目仍为 `active` 并与 `admittedRuntimes` 完全一致时，清除被拒尝试绑定并保留尝试快照对；自准入以来有任何 workspace 新增、替换、draining 或离场，discovery 都保持 `uncertain` 并同时保护绑定与竞争快照对。
5. **pending-forget 重试保留标记并回滚。** `beginDrain` 被拒或存储写入失败会保留 pending 标记、回滚本次尝试打开的 drain，并在重试时重放 admission 门，runtime 回到 active，不会陷入永久 409。
6. **按 app 实例隔离 pending-forget 状态并抽离关停收口。** `persistedForgetAwaitingRestart` 改为 `registerWorkspaceManagementRoutes` 实例内局部 `Set` 而非模块级全局状态，消除不同 serve app 实例间对 `hasPendingForgetClaims()` 与 `finishDrain()` 的跨实例污染；宿主 bridge 关闭与 retention drain 收口抽离至 `workspace-shutdown.ts`，使合并 `origin/main` 后的 `run-qwen-serve.ts` 保持在棘轮上限以下。

### 3.5.9 R5 评审闭合

跟进评审（`6311835568`）与沙箱验证暴露了四处 Critical 缺陷与九项加固，本轮全部闭合：

1. **锁内重读的 sidecar 真正传递给破坏性清理阶段（R4-1）。** 删除 `verifyWorktreeCleanupOwnership` 中锁内重读后的遮蔽声明 `const current = sidecar`，使 `plan.sidecar = current` 将锁内重读到的 `worktreeBase`、`carriedEntries` 等字段带入快照捕获与清理元数据。
2. **注册后写 stderr 日志失败不再中止发布（R4-2）。** 在 `retireForgottenWorkspaceClaims` 的 `catch` 中包裹 `writeStderrLine`，避免 EPIPE 或关闭的 stderr 令已注册的 `publishOwnedRuntime` 拒绝或跳过 `runtimeAdded`。
3. **注册包含串行化闭合标记先删与目录消失竞态（R4-3）。** 从 `worktree-ownership-op.ts` 导出 `listActiveWorktreeOwnershipRoots()`，`withWorkspaceRegistrationContainment` 结合 `canonicalizeExistingAncestor` 对 `(marker 祖先) ∪ (覆盖 canonicalCwd 的活跃 ownership 根)` 收敛加锁，并在持锁后无条件执行 `fs.stat(canonicalCwd)` 目录存在性检查。并发清理先删除 `.qwen-session` 再删子目录仍会串行并拒绝已消失目录，而存在的无标记目录照常发布。
4. **快照剪枝容忍良性 `nlink === 2` 崩溃残留与并发消失（R4-4）。** `readCurrentReferencedArchiveKeys` 改用宽容读取器 `readWorktreeSession` 并配 `onInvalid`，在 `nlink === 2` 的 link-then-unlink 崩溃残留上照常保留 `worktreeRemoved.archiveKey` 引用而不瘫痪剪枝，对真正损坏或不可读 sidecar 仍附带完整 `sidecarPath` 报错中止。
5. **读取端 fd 清理、采集瞬态重试与干净重试语义（R4-8、R4-10、R4-12）。** 将 `claimDirectory.entries()` 移入关闭 `claimDirectory` 的 `try/finally` 内；在 `readStableSnapshotCandidates` 中为非永久性严格读失败加入 `[5, 10, 20]` ms 退避重试（共用下沉至无环 `worktree-sidecar-index.ts` 的 `PERMANENT_SIDECAR_CORRUPTION_REASONS`）并在错误中附带 `sidecarPath`；移除 `DELETE /workspaces/:workspace` 失败路径中三处无意义的 `persistedForgetAwaitingRestart.add(runtime)`（因入口在 `convergeCommittedRemoval` 前本就从未删除标记）。

### 3.5.10 R6 评审闭合

第 5 轮沙箱验证（head `804ea8b5`）实测出 1 条新 High 发现、1 个抖动的改动测试文件与 2 条证据更正，本轮全部闭合；另闭合本轮 CI 归因暴露的 1 条回归：

1. **良性崩溃残留不再中断持久 claim 采集（Verify Finding 1）。** R4-4 让快照剪枝容忍有文档依据的 `nlink === 2` link-then-unlink 残留，但 claim 采集仍走 `readWorktreeSessionStrict` 并抛 `unsafe sidecar file type`，导致 `DELETE /workspaces/:id` 返回 500、关停 flush 为该工作区一条 claim 都写不出。重试循环与残留回退现统一收敛到 `worktree-sidecar-index.ts` 的共享 `readSidecarForDaemonDecision`：瞬时 strict 读取态按 `[5, 10, 20]` ms 重试，重试后仍存在的残留改由宽容 `readWorktreeSession` 读取——它自身仍 `lstat` 路径并拒绝符号链接与非常规文件。因此回退施加的是宽容读取器的契约（内容有效的常规文件），而不是恰好 `nlink === 2` 的上限：有文档依据的崩溃形态是动机案例，而链接数更高但内容有效同样安全，因为身份会被重新围栏、破坏性决策会重新校验归属。该 helper 保持 strict 读取器的全函数契约：宽容读取器的 I/O 与 identity-inconclusive 抛错被转成具名 `invalid` 记录，不再逃进那些「筛状态而非 catch」的调用方。claim 采集、清理预分类、锁内归属重读、兄弟扫描与兄弟索引全部改用它，因此一次崩溃的会话创建不再让整个工作区的回收瘫痪。归档移动锁刻意保留自己的 strict、仅重试的检查：记录变更必须在 sidecar 不安全时 fail-closed 而不是继续，且已有提交用例对 `nlink === 2` 钉住了这一点，因此残留容忍只施加于「良性残留否则会永久瘫痪该决策」的那些决策点。
2. **并发发布夹具变确定（抖动门）。** containment 串行化用例断言固定的 `first, second` 发布顺序，但同时启动的两个发布会在各自的异步 marker 遍历中竞态，到达 FIFO ownership 尾部的顺序并不确定：在上一 head 重复 200 对得到 193 次 `first,second` 与 7 次 `second,first`，锁泄漏为零。夹具改为透明的 `importOriginal` 包装观察到第一个调用方同步入队后才启动第二个发布，顺序断言原样保留且确定（200/200 一致，泄漏仍为零）。
3. **drain 之后的 busy 拒绝有了自己的见证（Verify「未覆盖」）。** 既有 pending-forget busy 用例是被 drain 之前的准入门拒绝的，从未到达「registry/controller drain 已启动之后」那个 `workspace_busy` 分支。新用例让活动量只在两道门之间出现，钉住这次可逆拒绝会回滚 drain、保持 runtime active，并保留 pending-forget 标记以便重试成功。
4. **worktree containment 不再作用于虚拟 Conversations 根（CI 回归，A/B 归因）。** `Linux unit tests (shard 2/2)` 红在 `server.test.ts > passes the boot-resolved export channel (desktop)`，503 而非 200。本地 A/B：head 臂两个变体都复现，并打出 `Conversations runtime boot failed … <- workspace directory vanished before registration`；把本 PR 修改过的 CLI 生产文件回退到 merge base 后通过，且该行零次。R4-3 的存在性门被施加到 `publishOwnedRuntime` 的所有 provenance，包括 daemon 自有的 `live-conversation` 根——它不是 worktree checkout，其完整性已由 `revalidate()` 的 device+inode 身份钉住（`createConversationRootIdentity` 在发布前就 mkdir 并校验）。该调用点现对 `live-conversation` 跳过 worktree containment，与同函数已有的两处 provenance 豁免一致；containment 函数自身的契约与其余注册路径均未改动。
5. **证据更正。** 21 文件矩阵总数为 621 例，其中平台门控的 `preserves a hidden sparse deletion with non-UTF-8 directory bytes` 在拒绝非 UTF-8 目录字节（`EILSEQ`/`EINVAL`/`ENOTSUP`）的文件系统上会跳过：本机 tmpfs 车道实跑该例（621 通过、0 跳过），验证车道测得 620 通过、1 跳过。棘轮的生产文件计数是在 PR head 的 merge base 上测的（4213）；base tip 更新的车道会测到更多 main 血缘文件（4216），这不是本 PR 的增量。

### 3.5.11 R7 评审闭合

第 6 轮评审提出十五条发现（3 Critical、12 Suggestion）。除一处公开的见证缺口外，本轮全部处理。

1. **中止的更新重启保留监听。** `closeDaemonForUpdateRestart` 接收并转发 `deferCloseUntilDrain`，宿主传入与 SIGTERM 路径相同的 pending-forget 谓词。此前中止分支在 `closeListener()` 已于同一 `Promise.allSettled` 中启动之后才抛错，留下既不重启也不可达的 daemon，而客户端已收到 202。成功 flush 仍在 `execve()` 前关闭监听。
2. **描述符相对的 claim 遍历仅限 Linux。** 删除 darwin/BSD 的 `/dev/fd/<fd>` 分支：fdesc 只在挂载根解析纯数字项，并把解析出的 vnode 绑定到错误，因此尽管单独打开描述符会成功，任何子路径都打不开。这些平台走基于路径的回退，`assertIntact()` 仍围栏 dev/ino 身份。回退是降级而非抛错。
3. **git spawn 失败不等于 checkout 已消失。** claim 采集改为对 checkout 本身 `lstat` 来判定跳过，仅 `ENOENT`/`ENOTDIR` 才 continue，其余 `resolveCheckoutGitDir` 失败一律中止采集。daemon `PATH` 缺少 git 此前会产生与已移除 worktree 相同的 `ENOENT`，使采集以空 claim 集「成功」返回、移除照常提交却毫无保护。
4. **claim 评估不会逃逸归属闸门。** 调用点把拒绝转成阻塞性原因，绝不返回 `undefined`，因此本函数声明「绝不阻断」的会话记录删除保持不被阻断。
5. **常见情形下 gitdir 解析纯文件系统。** linked worktree 的 `.git` 文件（`gitdir: <path>`）或主仓的 `.git` 目录即可证明根，无需 spawn git；`runGit` 仅作回退并仍拒绝非根路径。快路径只在解析出的目录带有 regular-file `HEAD`（用 `lstat`，因此软链 HEAD 形态仍走回退）——git 自身要求的签名——时才短路，因此指向非仓库的陈旧或伪造指针会回退给 git 判定，而不是把 claim 发布进无关目录。它不复刻 git 配置覆盖：每工作树 `core.worktree` 指向另一目录的情形只由回退捕获（§5.11）。归属与退役两条路径的每 checkout 两条 `rev-parse` 均被消除；退役对无法解析的 checkout 静默视为「此处无可退役」，响亮失败只保留给存在但读不出的 claim 目录。
6. **disabled opt-out 回收自己的快照对。** 保留关闭后不会有 sweep 来 prune，因此 `disabled` 分支按与通用路径相同的顺序（先清 binding 再丢快照对）走同一重新证明归属的丢弃门。
7. **disabled 分类对照注册表条目而非 scope。** retention scope 会跳过无 Git 根的工作区，因此普通目录工作区会让拓扑等式永假并困住 attempt binding。比较改用准入时捕获的 `workspaceId → runtime` 映射。
8. **fresh 发现对兄弟目录取并集而非替换**，使准入时的非活跃兄弟保留在治理最终权威归属扫描的集合中，符合 §3.5.4。承重的纳入是 `mergeRepoSiblingDirs` 收集 fresh scopes 的 `nonActiveRepoSiblings`：去掉它会让五条既有具名用例转红。并集项本身、`freshUniqueSiblingSidecars` 的内层 merge、以及 `collectRepoHistorySidecarDirs` 的准入侧纳入各自的变异都存活，因为 fresh 侧 merge 会把同一批目录重新加回；它们按设计契约与该赋值处的局部纵深防御保留，不作为独立承重机制（§5.11）。
9. **夹具诚实性。** late-sibling 的状态断言移出 capture mock（其拒绝会被生产吞掉），containment 用例按 ownership 模块要求用 `fs.realpathSync` 生成持锁 key，软链 `TMPDIR` 不再绕过被测的串行化。
10. **接线见证。** REST 会话删除新增路由级用例断言两个归属闸门都被传入且是活的；daemon close 路径新增用例断言 deferral 已转发、保留 flush 拒绝会上浮且不强制退出。双次 SIGTERM 重试仍由真实 `--retry-signal` daemon 链覆盖而非进程内，因为生命周期控制器会短路重复 close。
11. **结果等价的容忍读点被回退。** `ownSidecarRemoved` 站点保留 strict 检查：调用方已 unlink 自己的 sidecar，因此仍存在的记录是竞态而非良性崩溃形态，容忍读只改变拒绝措辞。
12. **双语文档更正。** claim 文件名配方改为 writer 实际写出、`readClaim` 实际校验的两段哈希拼接；R6 变异账本改为十一条新增（12 + 1 + 11 = 24）；残留回退描述为宽容读取器的常规文件契约，而非恰好 `nlink === 2` 的上限。

## 4. 约束、风险与缓解

| 风险                                                                                       | 缓解措施                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 降级到旧版二进制后遇到 v3 增量快照                                                         | Schema 版本升至 `3`，旧版本显式拒绝未知版本而非误校验；新版本同时支持 v2 与 v3。                                                                                                                                                                                                                         |
| 增量快照依赖的 detached 提交被 `git gc` 回收                                               | 删 checkout 前为不可达 detached `headCommit` 写入 `refs/qwen-worktree-snapshots/<sessionId>` 锚点，删会话/修剪快照时同步移除。                                                                                                                                                                           |
| 强制 `git add -f` 的忽略文件（如 `dist/forced.txt`）恢复后重新被忽略                       | 增量校验除 `git status` 外，还会直接按磁盘核对 `known.files` 与 `known.directories` 内全部路径。                                                                                                                                                                                                         |
| 快照修剪误删刚创建的孤儿文件或进行中抓包                                                   | 以文件 `mtimeMs`（非文件名时间戳）结合 10 分钟安全宽限窗过滤，保护测试夹具与并发抓包。                                                                                                                                                                                                                   |
| `ts-file-size-ratchet` 对 `gitWorktreeService.ts`（`6079`）与 `server.ts`（`4962`）的上限  | 可再生路径判定独立成 `worktree-disposable-paths.ts`，共享调度封装在 `worktree-retention.ts`，确保 `gitWorktreeService.ts <= 6079`、`server.ts <= 4962`、`sessionService.ts <= 7324`。                                                                                                                    |
| 归档触发回收与 `SessionArchiveCoordinator` / worktree 锁产生锁序死锁（切片 2）             | 仅在 `archiveDaemonSessions` 释放全部归档锁与 worktree 锁后异步唤醒共享调度器（`coordinatorLockHeld` 时以 `setImmediate` 延后），完全复用调度器既有 `worktree -> coordinator` 锁序。                                                                                                                     |
| 损坏 `.pr.json` 或含未提交改动的已合并 PR 破坏活跃池淘汰（切片 2）                         | `.pr.json` 读取 fail-open（畸形/不可读视为无 PR），`worktreeHasWork` 检测 fail-closed（报错或脏区保留在标准活跃层级 `1`），且仅在 `active.length > limit` 时触发。                                                                                                                                       |
| 协调共享根清扫期间发生兄弟退出、opt-out 或跨区所有权竞态（切片 2）                         | 要求同根全部持有者以 `limit > 0` 注册在共享调度器、同仓全兄弟 `active`/`trusted`/配置合法且 `chats/` 互不重叠，结合合并预检与加锁新鲜全盘复核以及 `verifyCoordinatedSharedRootUnchanged`。                                                                                                               |
| `ts-file-size-ratchet` 对 `worktree-retention.ts` 与 `session-archive.ts` 的增长（切片 2） | 将切片 2 核心逻辑抽离至 `worktree-retention-priority.ts` 与 `worktree-retention-shared-root.ts`；`804ea8b5` 的树实测 `worktree-retention.ts` 为 `1536` 行、`session-archive.ts` 为 `1609` 行（`85143a62` 实测 `1567` 与 `1609`，§5.11 的 head 未变），均低于全局棘轮阈值，且不修改 `routes/session.ts`。 |

## 5. 验证计划与验收标准

### 5.1 切片 1 验证

1. **Core 单元测试（`packages/core`）：**
   - 既有 `worktree-snapshot-service.test.ts` 与 `worktreeCleanup.test.ts` 全部通过（涵盖 v2 兼容、硬链接、软链接、tracked 删除、强制加入忽略文件、空目录、保护路径变体、A/B/A 竞态检测与解压缩比例限制）。
   - 新增测试验证：
     - 干净 checkout 的 v3 快照仅含 `./`（体积 < 512 字节）且可完整恢复与校验；
     - 脏 v3 快照不含未改动 tracked 文件、排除 `.qwen/worktrees/`、`.qwen/tmp/`、`.qwen/cache/`（含整目录折叠 `!! .qwen/` 情形），同时保留 `.qwen/settings.local.json`；
     - 历史 v2 全树快照仍可正常读取、恢复与校验；
     - 超出 `maxFiles` / `maxTotalBytes` 预算在创建归档前即被拒绝；
     - `removeWorktreeSnapshotsForSessionSync` 正确清理所属快照，`pruneWorktreeSnapshots` 严格遵守安全宽限窗、保留天数与总量上限（孤儿优先）。
2. **CLI / Serve 单元测试（`packages/cli`）：**
   - 既有 `worktree-retention.test.ts`、`worktree-orphan-cleanup.test.ts`、`session-worktree-restore.test.ts`、`session-archive.test.ts` 与 `server-workspace-service.test.ts` 全部通过。
   - 新增测试验证：
     - 同一 `WorkspaceRegistry` 注册 `W` 个工作区时仅创建 1 个定时器、每轮仅做 1 次 `O(W)` scope 发现（而非 `O(W²)`）、跨工作区抓包串行化、scope 未变时不重复刷屏日志；
     - 删除已淘汰会话同步清理其快照对；删除有脏 worktree 的会话仍正常落盘抢救快照；
     - 领先 base 的 detached 提交在 `git gc --prune=now` 后仍可成功恢复。
3. **全仓门禁：**
   - `npm run build && npm run typecheck` 通过。
   - `scripts/tests/ts-file-size-ratchet.test.js` 通过。
   - 在真实 2.1 万文件 worktree 上实测对比干净/小脏快照的耗时与体积数量级下降。

### 5.2 切片 2 验证

1. **归档解耦与 PR 优先级单元测试（`worktree-retention-priority.test.ts`）：**
   - 已归档会话不再占用 `maxRetained` 活跃名额并优先于超额活跃会话回收（即使归档会话时间戳最新或总会话数远低于 `maxRetained`），同时 `maxRetained === 0`、pin 与 cron 绑定仍继续保护已归档 checkout。
   - `archiveDaemonSessions` 归档含 worktree 的会话后异步唤醒共享调度器，在 `chats/archive/` 落盘 v3 快照并释放 checkout，且经 `unarchiveDaemonSessions` → `restoreWorktreeFromSessionSnapshot` 完整逐字节还原脏改动；归档非 worktree 会话不唤醒调度器；在途周期内到达的触发请求自动合并为紧随其后的重跑。
   - 活跃池超限时，所有关联 PR 均为 `merged`/`closed` 且工作区干净的活跃会话优先于更早的进行中会话出列；脏工作区、混合 `merged`+`open` PR、未知状态 PR、畸形/不可读 `.pr.json` 以及未超限会话均保持受保护，且同层级同时间戳的规范路径决胜顺序不变。
2. **多工作区共享仓库协调单元测试（`worktree-retention-shared-root.test.ts`）：**
   - 同一 monorepo 下两个 `active` + `trusted` 子目录工作区共用默认 `.qwen/worktrees` 时，经共享调度器按各自正整数 `maxRetained` 配额串行协调回收；而未纳入协调的单工作区直调及仅部分注册的场景仍 fail-closed 返回 `management root is shared`。
   - 全部 fail-closed 安全围栏在协调模式下均有效：兄弟 `maxRetained = 0`、`untrusted`、`draining`/`transitioning`/`blocked`、兄弟配置畸形、软链共享 `chats/` 存储目录、跨区竞争 sidecar / 跨区 tombstone / 损坏兄弟 sidecar、跨区 live / pin / cron 占用、checkout 内嵌套已注册工作区，以及抓包中途兄弟停服 / 写入竞争 sidecar / 新注册同仓兄弟工作区。
3. **回归与全仓门禁：**
   - 既有保留、调度器、恢复、孤儿清理、自定义 root、工作区服务及会话归档全部测试套件保持全绿，零安全契约削弱。
   - `npm run build && npm run typecheck`、ESLint、Prettier 及 `node scripts/ts-file-size-ratchet.mjs`（所有改动/新增文件 0 违规）全部通过。

### 5.3 合入后跟进验证

仅覆盖 §3.5.4 这次跟进改动，尚未纳入工作区移除后的持久 claim；上文切片 1 与切片 2 的计数保持为各自改动当时的记录值，§3.5.6 的执行总数另记于 §5.4。

1. **最初判别用例（4 条）：** 同仓兄弟失去信任后独享自定义根被拒绝；准入之后兄弟失去信任时在抓包前否决协调删除；未超限清扫零 PR sidecar 与 git 状态探针；脏检测探针抛错时干净终态 PR 候选留在活跃层级且清扫继续。`worktree-retention-priority.test.ts` 保持 15/15。
2. **补充共享根判别用例（10 条，使 `worktree-retention-shared-root.test.ts` 达到 24 条执行用例）：** 准入后兄弟配置畸形时产生干净的 `report.skipped` 记录，`report.issues` 为空且不抓包；不持有该根的同仓兄弟失去信任；独享根兄弟在抓包中失去信任且其 sidecar 仍指向该 checkout；受信任兄弟在抓包中改指向其它根且其 sidecar 仍指向该 checkout；独享根兄弟在抓包中失去信任且无任何兄弟记录指向该 checkout；以及三条独立准入后持有者用例，分别让兄弟转为非活跃、把上限调为 0、或在替换 runtime 的同时 opt-out；另有两种 `completeDrain` 在抓包前移除已准入兄弟的形态，分别覆盖仍有兄弟记录指向 checkout 与无任何此类记录。
3. **变异见证（逐条还原并校验哈希）：** 最初四条保留为其早前验证点的记录——撤回独享根信任否决会淘汰 checkout；把抓包前复核退回仅查持有者 `limit === 0` 的旧形态会抓包 1 次；把层级排序提到未超限早退之前会调用 `readSessionPrsDetailed` 2 次；把脏探针 catch 改为重抛会产出非空 `issues`。本轮八条变异也全部击杀：删除配置刷新 catch 会把干净跳过变成 issue；用准入描述符替代 live 兄弟否决后会在兄弟转非活跃时抓包；删除持有者上限分支后会在 opt-out 时抓包；把持有者 workspaceId 匹配换成 runtime 对象身份后会在「替换并 opt-out」时抓包；屏蔽独享根物理信任门后，即使没有兄弟记录指向 checkout 也会将其删除；切断 fresh 目录向清理阶段的传递后，checkout 虽保留但竞争快照对被误删；删除准入 workspaceId 集合检查后，无兄弟记录的 `completeDrain` 会放行删除；把 `sessionService.ts` 从 7324 行 pin 增长到 7325 行会使棘轮失败。
4. **套件与门禁（历史快照）：** 在该跟进点 `worktree-retention-priority.test.ts` 15/15、`worktree-retention-shared-root.test.ts` 24/24 全绿，另加完整九套件保留/归档/恢复集合、`npm run build`、`npm run typecheck`、ESLint、Prettier 及 TS 行数棘轮（4125 个生产文件、35 个 pin）。共享根套件现在执行 34 条用例；当前测量另记于 §5.8。

### 5.4 工作区移除持久 claim 验证

覆盖 §3.5.6，不重复改写先前的持久化前总数。

1. **持久生命周期用例（`worktree-retention-claims.test.ts`，历史 7/7；当前 20/20 见 §5.8）：** 对已有外部 sidecar 的工作区执行移除后，checkout 在重启前得到保留，换用新建 registry 后仍得到保留；删除来源记录会 unlink stale claim，使后续清扫可以正常回收，同时保住最新 checkout。另有独立用例证明：claim JSON 损坏时保持 fail-closed；即便 claim 目录是指向完全有效内容的 symlink 也保持 fail-closed；连续两个写者只回滚各自的 nonce；不安全的 claim 目录会在写入穿透前使 drain 失败。跨 workspace 的 supersession tombstone 也持续受保护，不按 predecessor 折价；枚举中真实发生 archived→active 的 sidecar 移动时，则重读快照直到 claim 写入与复读一致。
2. **早退清理用例（`worktree-retention-shared-root.test.ts`，历史 29/29；当前 34/34 见 §5.8）：** `completeDrain` 有遗留记录、`completeDrain` 无遗留记录、抓包中 `beginDrain` 是三组独立场景。两条携带记录的场景都保留两份快照文件；无记录场景仍拒绝准入 id 集合漂移，但丢弃无竞争的快照对。后加入兄弟再遇上 fresh discovery 失败，也会保留其竞争快照对。
3. **变异见证（持久化各增量共 14/14 全部击杀，按字节恢复并校验 SHA-256）：** 前四条分别删除 claim ownership 检查、强制非 stale 结果、失效 nonce 匹配、切断未匹配快照清理。后五条证明：折价跨区 tombstone 会删除 checkout；跳过快照复读会漏掉被移动目标的 claim 而保留无关 probe 的 claim；忽略 fresh discovery 不可用会丢弃竞争快照对；直接传播 rollback 失败会让 `sealAndWait` 超时；跳过 registration-forget rollback 会在 404 与存储抛错两种情况下都遗留 claim。最后的兼容性变异还证明：从 marker 文件名删除 nonce 会覆盖前代 claim；把第二次失败 discovery 当作完成会清掉竞争快照对；将 discovery 异常降为纯跳过会丢掉 backoff；截断 quarantine 输入错误会丢掉 rollback 成员；在 forget 时 drain 活跃 runtime 会破坏 active-until-restart 公开契约。
4. **相关套件与门禁（历史快照）：** 该合并树上十四组保留/优先级/调度器/共享根/持久 claim/恢复/归档/注册/ownership/workspace-management 套件共 592/592 全绿，包含 registration-forget 回滚与 managed quarantine 生命周期见证；合并后的 core sessionService/search 两套件当时共 356/356。当前棘轮、文件行数、扩展 CLI 矩阵与 core prune 计数另记于 §5.8。

### 5.5 跟进闭合验证（§3.5.7）

在合入前的跟进工作树上测量，不属于较早的 §5.4 基线：

- 扩展 CLI daemon/retention 矩阵：20 个文件，601 通过，0 失败。
- core 快照 prune 套件（`worktree-snapshot-delta-prune.test.ts`）：17 通过，含当前绑定保留与不可读 sidecar 中止。
- 真实隔离 daemon rig：默认持久化链与 `--retry-signal` 链均以 0 退出；恢复链证明第一次 SIGTERM 在捕获被阻断时保留 listener/checkout，修复后第二次 SIGTERM 持久化 claim，重启后仍保留 checkout。
- `npm run lint`、workspace `typecheck` 与 TypeScript 文件大小棘轮均通过。

平台边界：基于描述符的 claim I/O 在 Linux 上实测。macOS/BSD 使用 `/dev/fd` 但此处未做真机验证；其他平台回退到身份检查，不声称具备相同竞态覆盖。

### 5.6 R3 闭合验证（`29cf3dd4` 历史快照）

在合并 `origin/main` `f197feea` 后、R4 审计跟进前的树上测量：

- 扩展 CLI daemon/retention 矩阵：20 个文件，606 通过，0 失败（shared-root 34/34、持久 claim 15/15、quarantine 2/2、pending-delete 4/4、registration-forget 6/6、drain-rollback 4/4、flush-isolation 2/2）。
- core 快照 prune 套件（`worktree-snapshot-delta-prune.test.ts`）：17 通过。
- 变异见证：6/6 击杀，逐条按字节还原并校验 SHA-256。
- 该 head 棘轮：4168 个生产文件、35 个 pin；`server.ts` 4957 <= 4962，`sessionService.ts` 7322 <= 7324，`worktree-retention.ts` 1535，`session-archive.ts` 1609。

### 5.7 R4 审计与上游同步验证（`79178f70` 历史快照）

在合并 `origin/main` `7f3d5d9e73a` 后的 `79178f70` 上测量：

- 扩展 CLI daemon/retention 矩阵：20 个文件，608 通过，0 失败，0 跳过。
- core 快照 prune 套件：`packages/core/src/services/worktree-snapshot-delta-prune.test.ts` — 17 通过，0 失败。
- 变异见证：8/8 击杀（M1–M8），逐条按字节还原并校验 SHA-256。
- 真实隔离 `qwen serve` daemon rig：3 条链（默认持久链、`--retry-signal`、`--reregister`）均以 0 退出。
- 该 head 棘轮：4197 个生产文件、35 个 pin（`run-qwen-serve.ts` 11840 <= 11878，`server.ts` 4909 <= 4962，`sessionService.ts` 7321 <= 7324，`worktree-retention.ts` 1536，`session-archive.ts` 1609）。

### 5.8 R5 评审闭合验证（`804ea8b5` 历史快照）

在 `804ea8b5`（merge base 为 `origin/main` `3f693f4d2b4`）上测量：

- **精确 21 文件 CLI daemon/retention 矩阵（621 通过，0 失败，0 跳过）：**
  - `src/serve/acp-http/worktree-claim-liveness.test.ts`：2
  - `src/serve/daemon-update-restart.flush-claims.test.ts`：3
  - `src/serve/routes/workspace-management.drain-rollback.test.ts`：4
  - `src/serve/routes/workspace-management.flush-isolation.test.ts`：3
  - `src/serve/routes/workspace-management.forget-claims.test.ts`：7
  - `src/serve/routes/workspace-management.pending-delete.test.ts`：5
  - `src/serve/routes/workspace-management.quarantine-claims.test.ts`：2
  - `src/serve/routes/workspace-management.test.ts`：169
  - `src/serve/serve-app-lifecycle.test.ts`：18
  - `src/serve/server-workspace-service.test.ts`：10
  - `src/serve/server/session-archive.test.ts`：170
  - `src/serve/server/workspace-shutdown.test.ts`：3
  - `src/serve/server/worktree-orphan-cleanup.test.ts`：43
  - `src/serve/server/worktree-registration-containment.test.ts`：4
  - `src/serve/server/worktree-retention-claim-directory.test.ts`：11
  - `src/serve/server/worktree-retention-claims.test.ts`：20
  - `src/serve/server/worktree-retention-priority.test.ts`：15
  - `src/serve/server/worktree-retention-scheduler.test.ts`：7
  - `src/serve/server/worktree-retention-shared-root.test.ts`：34
  - `src/serve/server/worktree-retention.test.ts`：90
  - `src/serve/server/worktree-sibling-scope-filter.test.ts`：1
- **core 快照 prune 套件：** `packages/core/src/services/worktree-snapshot-delta-prune.test.ts` — 18 通过，0 失败（含 `nlink === 2` 硬链崩溃残留容忍与引用快照保留，以及完整 `sidecarPath` 报错诊断）。
- **R5 变异见证（原实现全绿基线上 12/12 击杀，逐条按字节还原并校验 SHA-256）：** 锁内重读遮蔽（R4-1）、`retireForgottenWorkspaceClaims` 未保护 stderr（R4-2）、移除注册包含中的活跃 ownership 根（R4-3a）、把无条件 `fs.stat` 重新 gate 在 `heldRoots.size > 0`（R4-3b）、剪枝回退到 `readWorktreeSessionStrict`（R4-4）、移除注册包含加锁（R4-6）、移除 active-self-claim 豁免（R4-7）、把 `claimDirectory.entries()` 移出 `try/finally`（R4-8）、删除 `persistedRegistrationRemoved` 中的 `|| continuePersistedDrain`（R4-11）、禁用 claim 捕获瞬态重试（R4-12）、把确认扫描从逆序改回正序（Verify F5）、移除 `clearRemovedWorkspaceRetentionClaimsForWorkspace` 中的排序 ownership 锁（Verify F6）。
- **真实隔离 `qwen serve` daemon rig（针对最新构建的 `packages/cli/dist/index.js` 共 3 条链，均以 0 退出）：**
  1. 默认持久闭环链：registration forget → forget 后新建活跃会话 → 重复 forget 保留原 nonce → bridge shutdown 固化 post-forget claim → 重启保留外部 claim checkout → 删除来源记录后 stale claim 回收 → 不安全 claim 目录拒删且不丢 workspace → 修复后重试成功。
  2. `--retry-signal` 恢复链：首次 SIGTERM 在捕获被阻断时保留 listener 与 checkout → 修复存储后二次 SIGTERM 持久化 claim → 重启保留 checkout。
  3. `--reregister` 重注册退役链：forget 写出 claim → 重新注册立刻退役自身 claim → SIGTERM shutdown flush 不复活已退役 claim → 重启后重注册 workspace 存活且无 stale claim。
- **全仓门禁：** `npm run build`、`npm run typecheck`、ESLint、Prettier、diff-scoped `check-test-file-size`（0 red；`workspace-management.test.ts` +27 <= +30）与 `node scripts/ts-file-size-ratchet.mjs` 均通过（**4213** 个生产文件、**35** 个 pin）。当前行数：`run-qwen-serve.ts` **11840** <= 11878，`server.ts` **4909** <= 4962，`sessionService.ts` **7321** <= 7324，`worktree-retention.ts` **1536**，`session-archive.ts` **1609**。

平台边界与 §5.5 相同（Linux 描述符相对 claim I/O 已实测；macOS/BSD `/dev/fd` 与 Windows 交由 CI）。

### 5.9 R6 评审闭合验证（`1250d7a250c` 历史快照）

在 `1250d7a250c`（merge base 为 `origin/main` `3f693f4d2b4`）上测量：

- **精确 23 文件 CLI daemon/retention 矩阵 — 23 个文件，633 通过，0 失败，0 跳过（共 633 例）：** 即 §5.8 的 21 个文件，加上 `src/serve/routes/workspace-management.owned-containment.test.ts`（3）与 `src/serve/server/worktree-sidecar-residue.test.ts`（7）；`worktree-retention-claims.test.ts` 由 20 增至 21，`workspace-management.pending-delete.test.ts` 由 5 增至 6。
- **逐文件计数（按 junit 枚举）：**
  - `src/serve/daemon-update-restart.flush-claims.test.ts`: 3
  - `src/serve/serve-app-lifecycle.test.ts`: 18
  - `src/serve/server-workspace-service.test.ts`: 10
  - `src/serve/acp-http/worktree-claim-liveness.test.ts`: 2
  - `src/serve/routes/workspace-management.drain-rollback.test.ts`: 4
  - `src/serve/routes/workspace-management.flush-isolation.test.ts`: 3
  - `src/serve/routes/workspace-management.forget-claims.test.ts`: 7
  - `src/serve/routes/workspace-management.owned-containment.test.ts`: 3
  - `src/serve/routes/workspace-management.pending-delete.test.ts`: 6
  - `src/serve/routes/workspace-management.quarantine-claims.test.ts`: 2
  - `src/serve/routes/workspace-management.test.ts`: 169
  - `src/serve/server/session-archive.test.ts`: 170
  - `src/serve/server/workspace-shutdown.test.ts`: 3
  - `src/serve/server/worktree-orphan-cleanup.test.ts`: 43
  - `src/serve/server/worktree-registration-containment.test.ts`: 4
  - `src/serve/server/worktree-retention-claim-directory.test.ts`: 11
  - `src/serve/server/worktree-retention-claims.test.ts`: 21
  - `src/serve/server/worktree-retention-priority.test.ts`: 15
  - `src/serve/server/worktree-retention-scheduler.test.ts`: 7
  - `src/serve/server/worktree-retention-shared-root.test.ts`: 34
  - `src/serve/server/worktree-retention.test.ts`: 90
  - `src/serve/server/worktree-sibling-scope-filter.test.ts`: 1
  - `src/serve/server/worktree-sidecar-residue.test.ts`: 7
- **平台门控跳过：** `preserves a hidden sparse deletion with non-UTF-8 directory bytes` 在本机 tmpfs 车道实跑，在拒绝非 UTF-8 目录字节（`EILSEQ`/`EINVAL`/`ENOTSUP`）的文件系统上跳过。因此 §5.8 的 21 文件子集在本机测得 621 通过 / 0 跳过，在验证车道测得 620 通过 / 1 跳过；上面 23 文件总数在本机为 633。
- **core 快照剪枝套件：** `packages/core/src/services/worktree-snapshot-delta-prune.test.ts` — 18 通过、0 失败。
- **R6 变异见证 — 24/24 在原实现全绿基线上击杀，逐字节还原并 SHA-256 校验：** R5 的十二条在本 head 重跑（R4-1、R4-2、R4-3a、R4-3b、R4-4、R4-6、R4-7、R4-8、R4-11、R4-12 重定向到共享 helper、Verify F5、Verify F6），另加 R4-10b（早期 busy 分支删标记），以及十一条新增（12 + 1 + 11 = 24）：移除残留回退（R6-1）、回退吞掉不安全形态（R6-1b）、让 claim 采集重新对残留致命（R6-1c）、宽容读取器抛错逃出 helper（R6-1d）、drain 后 busy 分支删标记（R6-2）、移除 `live-conversation` containment 豁免（R6-5）与把豁免扩大到所有 provenance（R6-5b），把每个新容忍的读点单独退回 strict 读取器——预分类（R6-3a）、锁内校验（R6-3c）、兄弟索引（R6-3d）——以及让归档锁容忍残留（R6-3b），后者同时打红既有 fail-closed 用例与新增的豁免见证。
- **抖动门闭合：** 在 `804ea8b5` 重复 200 对并发发布得到 193 次 `first,second` 与 7 次 `second,first`，锁泄漏为零；夹具改为按入队到达门控后，200/200 均为 `first,second` 且泄漏为零，containment 文件重复运行全绿。
- **真实隔离 `qwen serve` daemon rig（4 条链，均对新建 `packages/cli/dist/index.js` 以 exit 0 结束）：** §5.8 的三条链（默认持久生命周期、`--retry-signal` SIGTERM 恢复、`--reregister` claim 退役），加新增 `--residue` 链：把一条存活 sidecar 硬链接到 `nlink === 2`，在 forget 采集与关停 flush 之前都断言残留仍在盘上，forget 注册（写出 claim），创建并归档 forget 之后的工作，SIGTERM（flush 穿过残留写出 claim），重启，并断言外来 claim 的 checkout 与最新 checkout 都挺过一次保留 tick。这把第 5 轮报告只能推断的关停后果做成了端到端实证。
- **残留修复的执行层真实环境 A/B：** 在 daemon 实际加载的构建产物 `packages/cli/dist/src/serve/server/worktree-sidecar-index.js` 中禁用回退后，`--residue` 链在真实 HTTP 边界失败——`DELETE /workspace-registrations/<id>` 返回 500 `workspace_registration_store_error`，exit 1、零 PASS。逐字节还原（前后校验 SHA-256 `568b45f2…`）后同一条链 exit 0 且三条 PASS 齐全。判定：DISCRIMINATING。
- **CI 回归 A/B（`804ea8b5` 的 `Linux unit tests (shard 2/2)`）：** 唯一失败用例 `server.test.ts > passes the boot-resolved export channel (desktop)`（503 而非 200）用三臂归因——merge-base 的 CLI 生产文件通过；本 PR head 两个 `it.each` 变体都失败并两次打出 `Conversations runtime boot failed … <- workspace directory vanished before registration`；provenance 收窄后两个变体都通过。`Test (ubuntu-latest, Node 22.x)` 是派生聚合门（`BUILD_RESULT=success && SHARDS_RESULT=failure`），十一条 `route` 红是 Qwen Autofix 并发取消。
- **仓库门禁：** `npm run build`、`npm run typecheck`、对每个改动文件跑 ESLint（用 `--format json` 的逐文件条目核对非空跑）、Prettier、diff-scoped `check-test-file-size`（**0 red**；`workspace-management.test.ts` 仍为 +27 <= +30，因为新见证落在新的主题文件里），以及 `node scripts/ts-file-size-ratchet.mjs`（本 merge base 上 **4213** 个生产文件、**35** 个 pin；base tip 更新的车道测得 4216 个 main 血缘文件）。当前行数：`run-qwen-serve.ts` **11840** <= 11878、`server.ts` **4909** <= 4962、`sessionService.ts` **7321** <= 7324、`worktree-retention.ts` **1536**、`session-archive.ts` **1609**、`worktree-orphan-cleanup.ts` **1169**、`worktree-sidecar-index.ts` **158**。

平台边界与 §5.5 一致（已实跑 Linux 描述符相对 claim I/O；macOS/BSD `/dev/fd` 与 Windows 留给 CI）。`listActiveWorktreeOwnershipRoots()` 仍是进程全局，因此不声称跨进程 containment。

### 5.10 R7 评审闭合验证（`85143a62` 历史快照）

在 `85143a62`（merge base `01c3f7fa17b2`）上测量；§5.9 为 R6 历史快照，§5.11 为最新快照。

- **精确 26 文件 CLI daemon/retention 矩阵 — 26 个文件，650 通过，0 失败，0 跳过（共 650 例）：** 即 §5.9 的 23 个文件，加上 `worktree-retention-disabled-scope.test.ts`（2）、`run-qwen-serve.retention-close.test.ts`（1）与 `session-worktree-custom-root.test.ts`（6）。平台门控的非 UTF-8 稀疏删除用例在本机 tmpfs 车道实跑，在拒绝这些字节的文件系统上跳过。
- **core 快照剪枝套件：** 18 通过、0 失败。
- **变异见证 — 34/34 在原实现全绿基线上击杀，逐字节还原并 SHA-256 校验，锚点均唯一：** R6 的 24 条在本树重跑（24/24），另加十条 R7 见证——去掉更新重启 deferral（R7-C1）、恢复 darwin `/dev/fd` 分支（R7-C2）、恢复 ENOENT 跳过（R7-C3）、claim 评估去保护（R7-S4）、去掉 gitdir 快路径（R7-S5）、disabled 保留快照对（R7-S6）、恢复 scope 集合比较（R7-S7）、late-sibling 转换改空操作（R7-S9）、去掉 REST 闸门（R7-S13）、去掉 close deferral（R7-S12）。全部为断言级失败而非编译错。
- **本轮新增的非空转对照：** disabled-scope 用例断言关闭保留的那一刻快照对确实存在（`pairAtDisable === 2`）——此前一版在清理锁上阻塞的夹具被发现是在 capture **之前**暂停，已替换；late-sibling 的状态断言改到 sweep 之后，不再位于被吞掉的 capture mock 内。
- **真实隔离 `qwen serve` daemon rig：** 4 条链均对重建后的最终 `packages/cli/dist/index.js` 以 exit 0 结束——默认持久生命周期、`--retry-signal` SIGTERM 恢复、`--reregister` claim 退役、`--residue`（claim 穿过良性 `nlink === 2` 残留写出、关停时 flush、重启后保留）。
- **仓库门禁：** 全仓 build、cli 与 core 的 `tsc --noEmit`（均 exit 0）、对每个改动文件跑 ESLint、Prettier、diff-scoped `check-test-file-size`（**0 red**）、TS 行数棘轮（本树实测 **4245** 个生产文件、**35** 个 pin）。
- **公开缺口：** 兄弟目录并集（§3.5.11 第 8 条）在本树无可达夹具，仅由契约支撑；双次 SIGTERM 重试由真实 `--retry-signal` 链覆盖而非进程内，因为生命周期控制器短路重复 close；macOS/BSD `/dev/fd` 行为由 fdesc 源码定性并在此以平台注入验证，未在 darwin 主机实跑；Windows 与跨进程 containment 仍如既往不在范围内。

### 5.11 R9 合并 main 与遗留意见闭合（`86d15fbf654b` 历史快照）

在 `86d15fbf654b`（merge base 为 `origin/main` `8b7c0261e223`）上测量；§5.10 为 R7 历史快照。

- **冲突解决：** 与上游五个 main 提交唯一重叠的文件是 `scripts/tests/hosted-process-ci.test.js`——#20236 落了与本 PR 已有的同一行 build 调用 pin。解决保留本 PR 的超集（该行、两条注释与 `QWEN_CI_TEST_TREE: '1'` 取值 pin），并对被 #20236 重写的合并后 `scripts/ci-build-cache.mjs` 重新核对三条 pin 均成立。套件 103/103。
- **gitdir 快路径与 git 自身的拒绝对齐（round-8 Finding 1，先复现再修）：** linked worktree 的 `.git` 文件指向一个存在但非仓库的目录时，纯文件系统快路径会接受，而 `git rev-parse --absolute-git-dir` 以 128 退出，于是 claim 被发布进无关目录。现快路径只在解析出的 gitdir 带有 regular-file `HEAD` 时短路（用 `lstat`，因此软链 HEAD 形态仍交给 git 回退判定）；其余一律走未改动的 `runGit` 回退，后者仍拒绝非根路径。没有删除任何守卫，也没有新增 git 之外的拒绝。两条新用例分别钉住两个臂（`R9-1` 指针→非仓库、`R9-2` 空 `.git` 目录），第三条钉住软链 HEAD 形态（`R9-4`）。
- **删除后严格读已钉住（round-8 Finding 4 / round-6 Suggestion 1）：** `R9-3` 构造代码注释所述状态——调用方已 unlink 自己的 sidecar，竞争发布留下 `nlink === 2` 的完整记录——并断言拒绝理由是 `unreadable sidecar (unsafe sidecar file type)` 而非 `sidecar reappeared after delete`。两种读法都拒绝、checkout 都保留；pin 落在诊断保真上。
- **R5-15 承重站点已定位：** 在五个兄弟/共享根套件（59 例）上跑四行变异，把机制与其冗余再断言分开。从 `mergeRepoSiblingDirs` 去掉 fresh scopes 的 `nonActiveRepoSiblings` 被五条既有具名用例杀死；去掉外层并集项、`freshUniqueSiblingSidecars` 的内层 merge、或 `collectRepoHistorySidecarDirs` 的准入侧纳入则各自存活，因为 fresh 侧 merge 会把同一批目录重新加回。并集按 §3.5.4 契约与该赋值处的局部纵深防御保留，不声称其独立承重；未删除任何既有机制。
- **精确 26 文件 CLI daemon/retention 矩阵 — 26 个文件，655 通过，0 失败，0 跳过（共 655 例）：** 沿用 §5.10 的文件集，`worktree-retention-claims.test.ts` 23 → 27、`worktree-sidecar-residue.test.ts` 7 → 8。
- **core 快照清理套件：** 18 通过、0 失败。
- **变异见证 — 绿基线上 11 行中 8 行击杀，每行按字节还原并校验 SHA-256，每个锚点唯一：** 六行 gitdir（两臂同时去守卫、仅文件臂、仅目录臂、helper 恒真、helper 恒假——由零 spawn 契约 `R7-S5` + `R9-5` 杀死、`lstat` 换回跟随软链的 `stat`——仅由 `R9-4` 杀死）、own-sidecar 换宽松读一行（仅由 `R9-3` 杀死，residue + orphan-cleanup 两套件其余 50 例全绿），以及上述四行兄弟目录变异（`N3` 被五条具名用例杀死；`N1`/`N2`/`N4` 作为已披露的冗余再断言存活）。逐臂逐子句行点名各自夹具，因此没有哪个调用点只靠兄弟站点被钉住。
- **真实隔离 `qwen serve` daemon rig：** 四条链全部 exit 0，跑在由已提交源码重建的 `packages/cli/dist/index.js` 上，跑链前已确认修复存在于该产物（`hasGitHead` 与 `lstat` HEAD 检查）——默认持久生命周期、`--retry-signal` SIGTERM 恢复、`--reregister` claim 退役、`--residue` 良性 `nlink === 2` 捕获。
- **暴露并消除一处 rig 竞态（未改产品代码）：** 第一遍 `--reregister` 失败，因为 rig 先归档会话再期望 checkout 撑过 forget → re-register，而 `selectWorktreeEvictionOrder` 对 archived 候选一律淘汰、与 `maxRetained` 无关（切片 2 的「归档释放 worktree」契约）。落在该窗口内的一次调度 tick 会合法释放 checkout，rig 下一次 `git -C <cwd>` 便以 `spawnSync git ENOENT` 失败。归因：本轮唯一生产文件是 `worktree-retention-claims.ts`，上游 main 提交未碰任何 worktree/retention/archive 文件，且 `git diff 85143a6282b6..HEAD` 对 `worktree-retention-priority.ts`、`worktree-retention.ts`、`worktree-orphan-cleanup.ts`、`session-archive.ts` 为空——淘汰策略与四链曾全绿的 head 逐字节相同。对重建产物再跑一整遍四链全过。该场景现保持会话 active（发 prompt、不归档），于是 `active.length <= maxRetained` 不产生淘汰，断言观察退役而非与释放赛跑；确定化后的 rig 重跑四条链并另加三次 `--reregister` 重复，全部 exit 0。
- **全仓门禁：** 全仓 `npm run build` 与 `npm run typecheck`（均 exit 0）、三个改动 TS 文件的 ESLint 逐文件 JSON 条目（0 error、0 warning）、六个改动文件 Prettier 全清、diff-scoped `check-test-file-size`（**red = []**；三条既有 >1000 行 yellow 咨询项，本轮无新增）、`node scripts/ts-file-size-ratchet.mjs`（**4245** 个生产文件、**35** 个 pin），以及 `scripts/tests/hosted-process-ci.test.js` 对合并后被重写的 build-cache 脚本 **103/103**。全量 `npm run test:scripts:unit`：6265 通过 / 32 失败 / 22 跳过，32 红与合并前 `85143a6282b6` 那次逐文件一一对应——属本机环境限制（五个 `verify-pr-vm-*` 套件需要比本机 3.6 更新的 Python、Node 26 的 `MODULE_TYPELESS_PACKAGE_JSON` 撞上断言空 stderr、本机 git `pre-push` hook 输出与负载下的 `spawnSync bash ETIMEDOUT`），不是本 PR 回归。
- **残余（公开披露）：** 快路径不复刻 git 配置覆盖。当 `extensions.worktreeConfig=true` 且每工作树 `core.worktree` 指向另一目录时，`git rev-parse --show-toplevel` 报告那个目录而 `--absolute-git-dir` 不变，因此回退的根校验会拒绝、快路径会接受。已用真实 git 复现；后果有界：写入方与所有读取方共用同一解析器（claim 保护内部自洽），且真正的工作树位于配置指向的目录而非被移除的 checkout。触达它需要手改每工作树配置，`git worktree add` 不会写入该配置。在快路径里复刻 git 的配置语义（include、extensions、环境变量）会引入比它省下的两次 `rev-parse` 更大的正确性面，因此选择记录该分歧而不是解析绕过。macOS/BSD 的 `/dev/fd` 行为、Windows 与跨进程 containment 仍如前不在范围内；双 SIGTERM 重试仍由真实 `--retry-signal` 链覆盖而非进程内用例。

### 5.12 R9 内的第二次 main 同步（`63c8a45bc232` 历史快照）

在 `63c8a45bc232`（把 `origin/main` `e851b1a341d3` 合并进 R9 树）上测量。`origin/main` 已越过 `8b7c0261e223` 前进六个提交，其中两个碰到本 PR 也改动的文件（`routes/session.ts`、`run-qwen-serve.ts`），因此本次同步按语义交互审计，而不是因文本合并干净就假定安全。

- **合并：** 无冲突。相对新 base 的三点净增量仍是完全相同的 50 个文件，未丢弃或回退任何上游内容。
- **已审计的交互——#19848（切片 3 housekeeping + LRU 空闲淘汰）：** 上游把 `serveAppLifecycle` 传入 `attachServeDaemonHousekeeping`，并在关机序列加入 `stopSafely('daemon housekeeping', …)`。housekeeping 对该控制器的唯一用法是 `addAppDrain(stop)`（`daemon-housekeeping.ts:594,611`）——它注册排空回调、从不调用 `close`，因此运行在最终 pending-forget 捕获所遵循的既有排空顺序之内，无法绕过 `deferCloseUntilDrain` 延迟。`run-qwen-serve.ts` 的两处 deferral 接线与 `routes/session.ts` 的 `isClaimWorkspaceActive` / `workspaceRegistry` 参数在合并后原样保留。上游未新增任何 `serveAppLifecycle.close()` 站点。其 `empty-projects` 清扫也与持久所有权兼容：`project-dir-cleanup.ts` 只回收整棵子树为空且早于有效截止时间的目录，并明确保留 peer slot 与 worktree `projectRoot` 存储锚，因此不会删掉 claim 仍依赖的 sidecar。
- **全仓门禁：** 全仓 `npm run build` 与 `npm run typecheck` 均 exit 0；`node scripts/ts-file-size-ratchet.mjs` 通过，**4273** 个生产文件、**35** 个 pin（由 4245 上升，因上游提交新增 28 个生产文件）；上游接入 housekeeping 后 `run-qwen-serve.ts` **11822** <= 11878，`server.ts` 4905、`sessionService.ts` 7323、`worktree-retention.ts` 1567、`dispatch.ts` 6732；diff-scoped `check-test-file-size` **red = []**；`scripts/tests/hosted-process-ci.test.js` **103/103**。本 PR 自己的 `maxSessions` 夹具用整数（20 与 1），因此上游 `assertSessionCap` 的收紧不触及它们。
- **精确 26 文件矩阵：** 26 个文件，655 通过，0 失败，0 跳过——与 §5.11 一致，说明上游六个提交（含切片 3 的 housekeeping 与 LRU 空闲淘汰）未扰动本 PR 的套件。
- **真实隔离 `qwen serve` rig：** 四条链全部 exit 0，跑在合并树重建的 `packages/cli/dist/index.js` 上，且 housekeeping 已挂载（默认 profile 不是 `hosted-harness`）（确定化场景集；reregister 场景保持会话 active，见 §5.11）。
- **生产闭合：** 本 PR 的生产与测试文件在 `86d15fbf654b` 之后未再改动；其后两个提交是双语 §5.11 快照及其标签锚定，本提交是合并加 §5.12。因此 §5.11 的每一行变异与 rig 观测仍描述已交付的生产代码。

### 5.13 R10 — 快路径改为证明 git 的结构规则，而不只是 HEAD（`65bd1d08ac8d` 历史快照）

第 12 轮沙箱验证在 `557e1bc8` 报出一条非阻断 Suggestion，用真实 git 2.39.5 对真实采集入口实测：R9 的守卫 `hasGitHead` 只要求「HEAD 是常规文件」，比 git 的接受规则**更宽**。三个兄弟形状仍被接受并拿到持久 claim——`.git` 文件指向只含常规 `HEAD` 的目录、`.git` 目录被替换成这样的目录、以及指向带 `HEAD` + `objects/` + `refs/` 但 `HEAD` 内容非法的目录。git 对三者均以 128 退出。报告还直接实测了接受边界：只有 HEAD 128、HEAD+objects 128、HEAD+refs 128、HEAD+objects+refs 0、非法 HEAD+objects+refs 128。

- **修法：** `hasGitHead` 换成 `isProvableGitDir`——git 规则的保守子集，绝不超出它：常规文件 `HEAD`（`lstat`）且内容为 `ref: refs/…` 或 40/64 位十六进制对象 id，再加上**公共** gitdir 中的 `objects/` 与 `refs/` 目录（linked worktree 经 `commondir` 解析到达）。凡不能证明的一律落到未改动的 `runGit` 回退，由 git 保持权威——因此误判只多付两次 `rev-parse`，绝不会产生错误接受。真实主仓与 linked worktree 的零 spawn 快路径保留。
- **三条新永久夹具**钉住报告的形状：`R9-6`（文件臂 → 只有 HEAD 的目录）、`R9-7`（目录臂 → 只有 HEAD 的目录）、`R9-8`（`objects/` 与 `refs/` 齐备但 HEAD 内容非法）。每条都断言真实 git 拒绝、采集拒绝、且不发布任何 claim 目录。
- **变异见证 — 8 行全部击杀：** 绿基线九例上跑八行，每行字节还原并校验 SHA-256。第一个驱动的 `P1`/`P3` 只替换了结构判定的 `return`，留下其 `lstat(objects/refs)` 抛错进 `catch`——那不是被建模的缺陷，`P3` 因此存活。修正版整块替换结构半部；P1 于是精确打红 R9-6/R9-7/R9-8，P3 精确打红 R9-6/R9-7；P2 隔离子句为内容校验（仅 R9-8）、P4 为 commondir（零 spawn 契约 R7-S5/R9-5）、P5 为 lstat（仅 R9-4）、P7 为文件臂（R9-1/R9-4/R9-6/R9-8）、P8 为目录臂（R9-2/R9-7）。
- **套件：** claims 30/30、residue 8/8、orphan-cleanup 42 通过 / 1 平台门控跳过——合计 81 通过，良性行为不变。
- **门禁与 rig：** 全仓 build 与 typecheck exit 0；精确 26 文件矩阵 **658 通过 / 0 失败 / 0 跳过**（claims 27 → 30）；真实隔离 `qwen serve` rig 在重建 dist 上 **4/4 链 exit 0**，且跑前已确认新谓词存在于产物；棘轮 **4278 生产文件 / 35 pin**；diff-scoped `check-test-file-size` **red = []**；两个改动文件 Prettier 与 ESLint 均净；`hosted-process-ci.test.js` **103/103**。第三次 main 同步（`origin/main` `c25990053efc`，11 提交 / 140 文件）合并干净，委托与 `7339 → 7324` pin 编辑完整、hunk 不相交。**零余量披露**：合并树上 `sessionService.ts` 实测 **7324** 行对 **7324** pin——通过但无余量，因上游自 R9 测量（7323）后又加一行。本 PR 在缩减该文件，不是成因；但合入前上游再加一行会让合并引用棘轮独立于本 PR 转红。
- **报告未重测的遗留行：** round-12 表把 R5-14 与 R5-15 列为「推断」/「无 pin」，因为该轮是承接；§5.11 记录了取代这些标签的实测（`R9-5` 钉住退役与评估的零 spawn；`N3` 为承重的兄弟纳入打红五条具名用例）。R5-12 的双 SIGTERM 重试仍由真实 `--retry-signal` 链覆盖而非进程内；§5.11 的 `core.worktree` 残余不变——新谓词证明的是仓库结构，不是 git 配置语义。

### 5.14 R10 补记 — 谓词自身的 trim 是一处过度接受（`19a3e1b0de22` 历史快照）

对 §5.13 的修复做对抗审计时发现：采纳的谓词用 `.trim()` 读 `HEAD` 与 `commondir`，而 git 对两者都从偏移 0 读。在真实 linked worktree 上用真实 git 探九种形态，只隔离出唯一一处错误接受：带前导空白的 `HEAD` 内容（`  ref: refs/heads/main`）被 git 以 128 拒绝，却被 trim 后的匹配接受。大写 sha 的分歧属安全方向（拒绝 → 回退给 git）。`commondir` 有同样暴露，因为 git 也把它当从偏移 0 起的路径读。

- **修法：** 两处读取只剥尾部 `\r?\n`。不接受任何不能证明的形态；权威的 `runGit` 回退未改动，因此唯一的过度拒绝只多付两次 `rev-parse`。
- **两条新夹具：** `R9-9`（结构完整、HEAD 带前导空白）与 `R9-10`（结构完整、commondir 带前导空白），各断言真实 git 拒绝、采集拒绝、不发布 claim 目录。claims 32/32；claims + residue + orphan-cleanup 83 passed (claims 32, residue 8, orphan-cleanup 43 on this tmpfs lane; the verification lane measures 42 + 1 platform-gated skip for the same file)。
- **变异见证 — 最终代码上 10 行全部击杀**，逐行字节还原并校验 SHA-256：§5.13 的八行加 `Q1`（HEAD 读取还原 `.trim()` → 仅 R9-9）与 `Q2`（commondir 读取还原 `.trim()` → 仅 R9-10）。逐子句归属：P2 → R9-8/R9-9，P3 → R9-6/R9-7/R9-10，P4 → R7-S5/R9-5，P5 → R9-4，P7 → 六个文件臂夹具，P8 → R9-2/R9-7。
- **门禁与 rig：** 全仓 build 与 typecheck exit 0；精确 26 文件矩阵 **660 通过 / 0 失败 / 0 跳过**；真实隔离 `qwen serve` rig 在重建 dist 上 **4/4 链 exit 0**，跑前已确认 `isProvableGitDir` 存在；棘轮 **4278 生产文件 / 35 pin**；diff-scoped `check-test-file-size` **red = []**；两个改动文件 Prettier 与 ESLint 均净；`hosted-process-ci.test.js` **103/103**。§5.13 的 `sessionService.ts` 零余量状态不变（7324 对 7324 pin）。
- **残余不变：** §5.11 的 `core.worktree` 配置覆盖分歧仍成立（谓词证明的是仓库结构，不是 git 配置语义）；R5-12 的双 SIGTERM 重试仍由真实 `--retry-signal` 链覆盖。

### 5.15 R11 — commondir 的有效性改为证明而非猜测（`7217f3320436` 历史快照）

沙箱验证第 13、14 轮实测了同一快路径的 `commondir` 维度。第 13 轮（`36496608`）报出三种形态——`commondir` 为空文件、纯空白值、以及 `commondir` 是目录；§5.14 的「只剥尾部换行」修复闭合了空白那一种。第 14 轮（`2619d590`）重测确认另两种仍在 git 以 128 拒绝时发布 claim，因为 `catch` 把**任何**读取失败都当成「没有 commondir 文件」，而空值会落到 `common = gitDir`。

- **修法：** `commondir` 改为证明而非猜测。`lstat` 必须是常规文件；读取错误**只有** `ENOENT` 才视为「主仓、无 commondir」；去尾部换行后的值必须非空且不含前后空白。其余一律返回 `false` 并落到权威的 `runGit`，因此谓词只会过度拒绝。
- **四条新夹具：** `R9-11`（空 `commondir` 文件，目录臂）、`R9-12`（`commondir` 是目录，目录臂）、`R9-13`（纯空白值，文件臂）、`R9-14`（完整外观 `.git` 目录上不可读的 `commondir`，按权限位门控）。各断言 git 拒绝或指向别的 gitdir、采集拒绝、不发布 claim 目录。claims 套件 **36/36**。
- **变异见证 — 15 行，14 杀，一处冗余公开：** §5.14 的十行在本代码重跑，另加 `F1`（还原 round-14 缺陷 → R9-11/R9-12）、`F2`（吞掉 commondir 读取错误 → R9-14）、`F3`（去掉内容校验 → R9-11）、`F4`（去掉 `isFile` 检查 → **存活**）、`F5`（两个 commondir 守卫都去 → R9-12/R9-14）。`F4` 与「只认 ENOENT」的严格 catch 互为冗余：commondir 非常规时 `readFile` 自身就以 `EISDIR`/`ENOENT` 失败，任一守卫单独即可拒绝。`F5` 证明析取已被钉住。`isFile` 守卫作为对意图的显式、廉价陈述保留，并公开其不独立承重。
- **夹具忠实性更正（公开）：** 第一版 `R9-14` 用真实 linked worktree 的 gitdir，它本身没有 `objects/`/`refs/`，结构校验先拒绝，被吞掉的读取错误无从体现，`F2` 因此存活。改成「完整外观 `.git` 目录 + 不可读 commondir」后该子句被隔离，`F2` 精确打红 R9-14。
- **门禁与 rig：** 全仓 build 与 typecheck exit 0；精确 26 文件矩阵 **664 通过 / 0 失败 / 0 跳过**（claims 32 → 36）；真实隔离 `qwen serve` rig 在重建 dist 上 **4/4 链 exit 0**，跑前已确认 `isProvableGitDir` 存在；棘轮 **4278 生产文件 / 35 pin**；diff-scoped `check-test-file-size` **red = []**；两个改动文件 Prettier 与 ESLint 均净；`hosted-process-ci.test.js` **103/103**。
- **残余不变：** `core.worktree` 配置覆盖分歧（§5.11）与 R5-12 仅由真实链覆盖的双 SIGTERM 重试仍成立；`sessionService.ts` 零余量状态（§5.13）不变。

### 5.16 R12 — commondir 空白子句获得自己的判别夹具（`d470deb91026` 历史快照）

第 15 轮验证（`bff2f310`）实测出的是覆盖缺口而非行为缺陷：`commondir !== commondir.trim()` 子句承重但未被钉住。其两项测量在此复现：只去掉该子句时 36 条 claims 用例全绿，而一个 git 拒绝的形状翻转为「接受并发布 claim」；且 `R9-10`/`R9-13` 在还原对照谓词上同样通过——因为在**真实 linked worktree** 的 gitdir 上，每工作树目录没有 `objects/`/`refs/`，结构校验先回退给 git，拒绝来自另一个理由。

- **夹具：** `R9-15` 构造判别形状——`.git` **目录**带合法 `HEAD`、`objects/`、`refs/`，以及**带空白**的 `commondir`（`" ../..\n"`），其归一化目标解析回同一个 gitdir。结构校验与 git 向上查找都不会拒绝它，只有空白子句会。断言 git 拒绝或指向别的 gitdir、采集拒绝、不发布 claim 目录。claims 套件 **37/37**。
- **子句隔离，三行全杀：** `G1` 只去 trim 比较 → **仅 R9-15**；`G2` 只去非空检查 → **仅 R9-11**；`G3` 去掉整个内容检查 → R9-11 与 R9-15。逐行字节还原并校验 SHA-256。§5.15 只点名 `isFile` 冗余的披露据此扩展：内容检查的两个子句现各自独立被见证。
- **门禁：** 精确 26 文件矩阵 **665 通过 / 0 失败 / 0 跳过**（claims 36 → 37）；`check:serve-boundary` **PASS**（58 导入 / 58 allowlist）；棘轮 **4278 文件 / 35 pin**；diff-scoped `check-test-file-size` **red = []**；Prettier 净。 生产代码自 `7217f3320436` 未变，故 §5.15 的 rig 与变异证据仍描述已交付谓词；本轮只新增测试。
- **本轮同时闭合：** `bff2f310` 上自引的 `check:serve-boundary` 红——R9-14 从 `cli/src/test-utils` 导入 `arePermissionBitsEnforced`，被 #19476 边界门禁禁止于 serve 侧。现改从兄弟 residue 套件已在用的 `@qwen-code/serve/support/test-utils/permission-bits.js` 导入，未扩 allowlist。

### 5.17 第四次 main 同步 — 上游迁移中保住 deferral 接线，并以抽取清棘轮（`010ac55bd62b` 历史快照）

`origin/main` 前进到 `68d0b1e9109a`，与本 PR 重叠十一个文件。合并有一处文本冲突与一处静默丢失风险，均显式处理。

- **抓到的静默丢失：** 上游 `#19907` 把 `restartForUpdate` 的构造从启动路径移入懒加载工厂。Git 把旧位置标为冲突、且上游侧为空；若只取该侧，就会丢掉本 PR 的 `deferCloseUntilDrain` 接线，而新位置又没有它。现删除旧块并在新位置补回接线——该处 `runtimeApp`/`runtimeAppForCleanup` 在作用域内（同一工厂已在读它们），`hasPendingForgetClaimsForApp` 已导入。合并后两处 deferral 均在。
- **棘轮：** 合并树以 `routes/session.ts` 14217 对上限 14212 失败。实测归因：上游 `#19907`（`36e6088dffe2`）把该文件从 14200 增到 14214，已超 main 自身上限两行，本 PR 的三行门参数使其超五行。按门禁自身指引（「上限只降不升；改为抽取 helper 模块」），把内聚的媒体块校验组——`isSvgMimeType`、`MediaBlockParseResult`、`parseMediaContentBlock`、`mediaBlockParseError`，共 78 行——逐字抽到 `routes/session-media-block.ts`。与上游原文做归一化比对，确认除新增 `export` 关键字外文本完全相同。合并后该文件 **14143** 行，低于上限 69 行；棘轮通过，**4301** 个生产文件、**35** 个 pin。`sessionService.ts` 经上游 `#20147` 降到 7322，§5.13 的零余量状态解除。
- **度量假象公开：** 合并提交前，diff 级测试体积门曾报 `core/client.test.ts` +51 行。那是运行器的 `merge-base HEAD origin/main` 仍指向合并前 base，diff 因而带上上游自身的增长。提交合并后该门报 **red = []**；本 PR 没有测试文件跨过硬门。
- **净增量：** 51 个文件——原 50 个加新 helper 模块；无丢失。
- **门禁与 rig：** 全仓 build 与 typecheck exit 0；精确 26 文件矩阵 **665 通过 / 0 失败 / 0 跳过**；真实隔离 `qwen serve` rig 在合并树上 **4/4 链 exit 0**；棘轮 **4301 生产文件 / 35 pin**，`routes/session.ts` **14143** 对上限 14212；`check:serve-boundary` **PASS**；diff-scoped `check-test-file-size` **red = []**；三个改动文件 Prettier 与 ESLint 均净。

### 5.18 R13 — 两条评审 Critical 闭合，并退役重复抽取（`e65155aa5011` 历史快照）

第 6 轮评审提出两条 Critical，均在此以判别夹具修复；第五次 main 同步同时退役了本分支的重复抽取。

- **R5-5 — disabled 分支遗留捕获窗口的快照对。** 配对在首次守卫 pass 内捕获，早于 `beforeRemoval` 赋值 `attemptSnapshot`，因此要求绑定（`attemptSnapshot !== undefined && …`）使 `cleared` 恰在最关键的窗口恒为 false；保留关闭后没有任何后续 sweep 会清理它。现把「尚未写绑定」视为已清理。未删除任何守卫：`discardPreservedAttemptSnapshot` 仍重分类、拒绝带 `worktreeRemoved` 的 sidecar、重验归属，并只删本次 attempt 的精确对。夹具 `R13-1` 在 `captureWorktreeSnapshot` 内翻转 `maxRetained`（配对已写、绑定未写），变异 `H1`（还原绑定要求）**仅**打红 R13-1，R7-S6/R7-S7 保持绿——早先夹具在绑定之后翻转，故从未覆盖该窗口。
- **R6-1 — 保留中止重试无法收敛。** `ProcessRegistry.shutdown()` 会把 rejection 缓存到实例生命周期结束，因此当中止的失败输入是 teardown rejection 时重试永远重放它，而 `shuttingDown = false` 的重置又让强制退出分支不可达。现将「合成」的 teardown 派生错误标为独立子类 `WorktreeRetentionUncertainTeardownError`，信号处理器在该子类中止过 close 时把下次信号升级到强制路径。真实 flush 失败仍可重试，因为存储故障可修复——这正是真实 `--retry-signal` 链所演练的情形。合成本身未改，更新重启路径保留其 fail-closed 的不确定性。变异 `I1`（去掉升级条件）与 `I2`（去掉标志赋值）打红 `R13-2`；`I3`（在合成站点还原子类）打红钉住合成类型的 flush-isolation 断言。
- **夹具忠实性更正（公开）。** `R13-2` 的两个早期版本是空转的，如实记录：发出真实 `process.emit('SIGTERM')` 会同时触发 vitest/tinypool 自身的处理器并拆掉 worker，故改为捕获处理器直接调用；而**返回**错误的 drain mock 走 `finish()`，它保持 `shuttingDown` 为 true，重复信号本就会强制退出——可重试的中止是**抛错**路径，故 mock 改为抛错。第三个版本断言 `killAllSync`，但首次 close 已释放运行时 bridges，该量不可观测；判别点改为强制路径自身的 `forcing exit` 告警。
- **第五次 main 同步 — 退役重复抽取。** 上游把同一组 media-block 抽到 `routes/session-media-blocks.ts` 并新增 `MEDIA_CONTENT_MAX_BLOCKS`。归一化比对表明两次抽取完全相同，故本分支采用上游模块、删除自己的 `session-media-block.ts`，并保留新的块数上限。棘轮通过，**4329** 个生产文件 / **35** 个 pin。
- **门禁与 rig：** 全仓 build 与 typecheck exit 0；精确 26 文件矩阵 **668 通过 / 0 失败 / 0 跳过**；真实隔离 `qwen serve` rig **4/4 链 exit 0**；棘轮 **4329 生产文件 / 35 pin**；`check:serve-boundary` **PASS**；diff-scoped `check-test-file-size` **red = []**；四个改动生产/测试文件 ESLint 0 error / 0 warning；Prettier 净。本树变异见证：`H1` 仅打红 R13-1；`I1`/`I2` 打红 R13-2；`I3` 打红 flush-isolation 的合成断言。升级夹具采用延迟运行时，以在并行矩阵负载下保持确定性——早先急切启动版本单独跑绿但在完整矩阵中走了优雅路径，该脆性如实记录而非掩盖。

### 5.19 R14 — 升级判定递归穿透错误包装（`1137b37924dd` 历史快照）

第 17 轮验证返回 **✅ merge-ready、无新发现**（11/11 脚本断言、544 定向门禁例），确认第 6 轮两条 Critical 均已修复且见证被变异杀死，并判第五次同步的合并解法保真。它记录了一条**推断残余、非当前 head 的缺陷**：升级判定用裸 `instanceof WorktreeRetentionUncertainTeardownError`，不像 `isWorktreeRetentionFlushError` 那样递归穿透 `AggregateError` 包装。当前唯一生产者直接抛出该子类，故真实路径上标志会置位——但未来若加包装会静默失效。

- **加固：** `isWorktreeRetentionUncertainTeardownError` 镜像 flush 谓词的递归，信号路径改用它。此为纯增量：未删任何守卫，真实 flush 的重试不变。
- **夹具：** `R13-4` 抛出被 `AggregateError` 包装的子类，断言下次信号仍强制退出。retention-close 套件 **4/4**。
- **变异：** `J2` 仅去掉谓词中的递归子句，**仅**打红 R13-4。早先的 `J1` 把调用点换成裸 `instanceof`，导致类未导入而运行时报错——属不忠实变异，已丢弃并记录而非声称。
- **门禁：** 全仓 build 与 typecheck exit 0；精确 26 文件矩阵 **669 通过 / 0 失败 / 0 跳过**；真实隔离 `qwen serve` rig 确定化集 **4/4 链 exit 0**；棘轮 **4329 生产文件 / 35 pin**；`check:serve-boundary` **PASS**；diff-scoped `check-test-file-size` **red = []**；三个改动文件 ESLint 0 error / 0 warning；Prettier 净。
- **同类第二处 rig 竞态，公开并消除。** 默认链的 post-forget 会话被归档，使其在 shutdown flush 写入 claim 之前的窗口内可被淘汰；该窗口内的一次 sweep tick 合法删除了 checkout（`retention candidates … count=1` → `worktree cleanup snapshotted checkout action=delete`），rig 下一次 `git -C <cwd>` 以 `spawnSync git ENOENT` 失败。与 §5.11 的 reregister 竞态同根因：`selectWorktreeEvictionOrder` 对 archived 候选一律淘汰、与 `maxRetained` 无关。该场景现保持会话 active（发 prompt、不归档）；确定化后重跑 **4/4 exit 0**。未因此改动产品代码——淘汰策略文件本轮未被触及。

### 5.20 跟进 PR #20406 — 两个保留谓词共用同一次遍历（一致性加固，非缺陷修复）

§5.19 的加固是在 `#19873` 已合入之后才推送的，因此从当前 `main` 单独交付。triage 独立走通了链路，确认上文记录的判断：唯一生产者把该子类直接放进 drain 错误列表，drain helper 原样抛出该元素，而信号处理器就挂在这个 rejection 上。当前 head 上，**升级判定自己的输入**没有被包装，故本 diff 在今天不改变任何可观测行为。范围要说清：`ServeAppLifecycleController` 确实会包装——两个及以上 drain 同时拒绝时其 `throwErrors` 构造普通 `AggregateError`——但那是外层 `handle.close()` 的 rejection，而信号处理器挂在 host drain 上，后者的 rejection 由 drain helper 原样抛出该元素。若那层外层 aggregate 将来抵达升级判定，递归谓词正是保持其正确的东西。因此本 PR 的定性是一致性加固，而非对已观测失败的修复；没有可关联的复现，也不声称有。

- **共用遍历（R1-1）：** 两个谓词改为调用同一个 `containsError(error, matches)` helper，不再各自持有一份同形递归。升级所依赖的不变式——`uncertain ⇒ flush`，因为信号路径先过 flush 谓词那道门——从此由结构保证，而非靠注释。求值顺序不变：先 `matches`，再 `AggregateError.errors.some(…)`。
- **独立判据（R1-2）：** retention-close helper 改为断言 `rejects.toBe(error)`，不再用 `rejects.toSatisfy(isWorktreeRetentionFlushError)`，前置条件不再与它所监督的谓词同步漂移。该处恰有一次 drain 拒绝，且重抛是原样的。
- **遍历夹具（R1-3）：** 新增谓词单测，覆盖子类直接抛出、不在 index 0、两层 aggregate 深度、三层深度，并配负例（普通 flush 错误、无关 aggregate、`undefined`）与 `uncertain ⇒ flush` 不变式。`R13-4` 现包装两个元素，子类不在 index 0。第三层由本轮无方向审计补上：用例名为「any aggregate depth」却只钉到两层，而深度保护正是 R1-1 点名的漂移之一。
- **变异见证，以及哪条夹具杀哪个变异。** 六个变异全部 **KILLED**，字节级还原经 SHA-256 校验，但判别夹具取决于变异面。`N4`/`N5` **只**退化子类谓词——即 R1-1 描述的漂移——flush 门仍通过、中止仍可重试：`N4`（只看 `errors[0]`）打红 **R13-4 与新增单测**，`N5`（只递归一层）仅打红单测，因为两元素夹具一层即可命中。`N1`/`N2`/`N3`/`N7` 退化的是**共享遍历**，flush 门也随之失败，错误走 `finish()`，它保持 `shuttingDown` 为 true，下次信号无论如何都强制退出：此时 R13-4 照绿，判别者是**新增单测**（`N3` 额外打红 flush 重抛断言；`N7` 把遍历上限设为两层 aggregate，被三层用例杀死）。`N7` 是本轮的深度上限变异；沙箱 verify 报告用 `N6` 指另一个变异（调用点升级被禁用），故编号刻意区分。本轮中途曾把 `N1`/`N2` 归给 R13-4，那是错的，此处更正。第 1 轮的 `J2` 是另一个变异——它整个去掉子类谓词的下降，确实会打红 R13-4——故 §5.19 无需更正。
- **首次信号存活性钉子（R2-1）。** 共享的 retention-close helper 断言了 rejection 与 drain 次数，却从未断言首次 close 之后进程仍存活，因此「处理器内立即强制退出」的回归不可见：后续信号本就会强制退出，所有用例照绿。helper 现在在 drain 计数之后断言 `expect(exitSpy).not.toHaveBeenCalled()`。两臂均实测：带该断言时「处理器内强制退出」变异 **KILLED**（`expected "spy" to not be called at all, but actually been called 1 times`）；去掉该断言后同一变异 **SURVIVED**（4/4）；仅在未改动源码上加该断言为 8/8 绿。本轮变异对两种保留形态都退出，故也打红 R13-3——比评审只针对 teardown 的变体更宽，如实披露而非等同。该变异的早先草稿删掉了 `rej(err)`，使 close promise 永不落定、以 60 秒超时而非断言杀死用例；该不忠实形态已丢弃并重跑。
- **第二次信号的效果 oracle（R4-1）。** `R13-3` 原先只以「无 `forcing exit` 警告」为判据来钉「真实 flush 失败不强制退出」，因此删掉 `onSignal` catch 里 `isWorktreeRetentionFlushError` 提前返回的回归会落到 `process.exit(1)`——既不 SIGKILL 清扫 `qwen --acp` 子进程、也不打该警告——用例却照绿。该用例现在在第二次信号后另断言 `expect(exitSpy).not.toHaveBeenCalled()`。在 retention-close 套件上实测（删掉提前返回块，`-214` 字节，SHA-256 校验字节级还原）：带新断言时变异 **KILLED**（`expected "spy" to not be called at all, but actually been called 1 times`，spy 以 `1` 被调用而 `forcedExitLogged()` 仍为 false）；仅用原断言时同一变异 **SURVIVED**（4/4）；仅在未改动源码上加该断言为 4/4 绿。优雅重入本身仍如旧由真实 `--retry-signal` daemon 链钉住。
- **深处的负例。** 每个 teardown 错误同时也是 flush 错误，因此「内层递归误用 flush 类」仍能满足全部正例。谓词用例现在另断言：纯 flush 错误被包装一层与两层时**都不是**该子类。两臂实测：带这些负例时「内层递归匹配 flush」变异 **KILLED**；去掉后 **SURVIVED**（8/8）；仅在未改动源码上加这些负例为 8/8 绿。
- **生产者构造不出环状 aggregate。** 合成站点先 `new WorktreeRetentionUncertainTeardownError(errors)` 再向 `errors` push；该受守卫的数组在构造时已持有至少一个元素。`AggregateError` 在构造时快照其可迭代对象，因此快照冻结的是 push 前的元素、永不含错误自身，故该路径不会让遍历遇到环。遍历没有环保护，与本改动前完全一致。
- **本树门禁：** 全仓 build 与 typecheck exit 0；触及这两个分类器的五个套件 **33 通过 / 0 失败**，更大范围三文件 daemon 运行 **600 通过 / 0 失败**；真实隔离 `qwen serve` rig **4/4 链 exit 0**（默认持久生命周期、`--retry-signal`、`--reregister`、`--residue`）；仓库级 TS 文件体积棘轮已被上游改为 diff-scoped 门禁（`#20461`），故旧计数仅作带标签的观测保留——`03de4cc` 为 **4350** 个生产文件、`1ddb29cb9f43` 为 **4364**、再下一次同步 main 后为 **4374**，pin 恒为 **35**，每棵树该门均绿；当前门禁在显式给 base（`--base origin/main --head HEAD`）时对本 PR 的**两个**改动生产文件通过，若缺 `BASE_SHA` 则会报「0 个改动生产文件」的空跑绿；`check:serve-boundary` **PASS**；diff-scoped `check-test-file-size` **red = []**；四个改动 TypeScript 文件（两生产两测试）ESLint 0 error；Prettier 净。
- **真实源码 A/B，零 mock。** 探针分别 import 两臂真实的 `workspace-shutdown.ts`，并用各臂自己的类构造错误（跨臂共用同一个类会让所有 `instanceof` 恒 false——初稿正是如此，作为夹具缺陷记录在案）。在当前唯一生产者会抛出的直接子类形态上，main 的裸调用点判定与本分支谓词都触发；在「子类不在 index 0 的包装」与「两层包装」上，main 不触发而本分支触发；在真实 flush 失败上两者都不触发，可修复的重试得以保留。

## 6. 合入后的回归加固

已合入 `#19834` 的跟进修复补齐新增的修剪、恢复和锚点生命周期边界，不
改变既有保留配置或快照格式：

1. **修剪记账：** `freedBytes` 报告实际成功的 unlink 字节数，容量计算同时
   计入因 `ENOENT` 已不存在的文件字节。部分删除失败的组仍保留锚点，只有
   文件已全部消失的组才可撤锚。两个 400 字节组、500 字节上限及一次注入消失
   的用例必须保留后续被引用的活跃快照对，而不是把它当作超额文件淘汰。
2. **旧快照校验：** 旧版 v3 归档中已经记录、而现在因可再生目录抑制而消失的
   空祖先目录，在幸存原 checkout 上允许匹配。豁免仅限实际观测到的这些被抑制
   目录；其他空目录漂移、额外文件、非普通文件及保护路径大小写变体仍然
   fail-closed。新创建的 detached restore 作为正对照仍须校验通过。
3. **删除与锚点：** 会话记录删除与 worktree 清理之后，仅当 active/archive
   目录还留有 core 解析器认可的普通快照文件，或扫描无法证明文件已全部
   消失时，才保留 detached 锚点。即使 ownership 被拒绝，记录删除也会移除
   可删的快照文件；该拒绝本身不能让已无消费者的 ref 永久钉住 Git 对象树。
   真实抢救快照或无法读取的快照目录仍须保留对应锚点。cleanup-plan 分支仅由
   显式 runtime 提供工作区上下文，沿用原有 preclassification containment
   对 `originalCwd` 的约束后撤锚。省略 runtime 时，该分支不从 sidecar 坐标演绎
   仓库身份，也不撤锚，不引入第二套仓库身份规则。已拥有、干净且显式提供 runtime
   的会话仍可释放锚点。缺失或损坏 sidecar 的快速 fallback 保持既有行为，不在此
   泛化宣称已修复。
4. **调度器与索引契约：** 同步注册突发仍须合并，发现过程中新增的工作区须在
   新鲜发现轮中清扫，不能先用不含它的旧 scopes 执行；全部注册禁用后清空 scope
   日志签名，重新启用时只新增一次观测。即使归档目录尚不存在，也必须继续使用
   sidecar 所有权索引。
5. **本轮实测：** 500 字节独立竞态探针从修复前误删被引用活跃快照对，变为修复
   后保留它并报告实际释放 200 字节；无注入对照始终为 400 字节。旧归档在幸存
   原 checkout 与新 restore 上的校验均通过。两个真实裸仓库的双空根校验以及
   同仓 marker 缺失的 ownership 拒绝，也分别有独立用例和变异见证。真实双
   工作区 daemon 还验证激进 GC
   后恢复（先 `load` 409、再恢复 200）、脏内容逐字一致、仅含 `./` 的 74 字节
   干净归档、显式删除后快照文件为 0、ownership 失败时保守保留锚点、干净已拥有
   会话删除时撤锚，以及仅一条共享 scope 日志。直接平台验证仅覆盖 Linux，不声称
   Windows 或 macOS 行为已有变化。
6. **评审驱动的锚点回收修正：** 后续评审区分了无消费者的 ref 与实际抢救
   文件仍依赖的锚点。真实归档会话、orphan base 和清理生成的快照对证实：
   ownership 拒绝且两份快照文件均被删除后，应释放锚点。另一条真实抓包在
   锚定之后注入异常，证明幸存文件仍使 ref 保留。独立目录读取故障注入证明：
   快照状态未知不能作为撤锚依据。后续范围复核删除了省略 runtime 的可选仓库
   探测分支：缺失 runtime 时不能授权 cleanup-plan 撤锚，即使 linked-worktree 坐标
   看似同仓也保守保留。显式运行 cwd 沿用原有 preclassification containment，
   仍断言真实撤锚及清理完成后没有额外根探测。首个加固 head（`94a2c415`）的两个
   重点套件通过 **178/178**，其中锚点生命周期为 **8/8**，调度器另为 **7/7**。
   GC 与逐字恢复
   断言均保留，最终显式删除还要求第二次抢救快照对与 ref 同时消失。旧的
   ownership 失败即保留分支在两条真实文件场景中都失败；六组定向回退也全部被
   杀死。目录故障明确属于测试注入，不混称为无 mock 的 daemon 验证。此前披露的
   legacy fallback 与非 Linux 平台仍不泛化宣称已经修复或验证。
7. **评审第二轮的快照归属与调用边界统一：** 存活快照扫描改用 core 的
   `isWorktreeSnapshotFileForSessionSync`，CLI 与修剪共享同一文件名解析和普通
   文件判定。名为 `<sessionId>.notes.worktree-snapshot.json` 的普通文件以及形状像
   快照归档的目录仍留在磁盘，却不能钉住无消费者 ref。core 的定向用例核实精确
   会话匹配、错误 stem、缺失文件、目录及非 ENOENT 错误传播。真实 archived 抓包在
   `chats/archive` 生成快照对，抓包后失败的注入同时保留该文件对与实际 orphan ref，
   而不是只验证 unanchor spy 未被调用。真实 ownership 拒绝的用例现在断言所有权判定
   本身确实为 false，而不只检查 mock 收到的坐标。原先省略 runtime 的仓库探测分支
   已删除，不再形成另一套身份规则；cleanup-plan 在缺失 runtime 时不撤锚，两个真实
   daemon 调用入口的显式 runtime 则保持原有 containment。此前披露的 sidecar 缺失或
   损坏快速路径仍是独立的 legacy 边界，不冒充本修订已覆盖该路径。CLI 重点
   套件通过 **188/188**（170 条 session-archive、11 条锚点生命周期及 7 条调度器），
   两个完整 core 快照套件共通过 **105/105**。真实 production daemon 在激进 GC 后逐字恢复，在 archived 快照对删除后释放 orphan 锚点，并在误导性命名文件和目录形状仍留在磁盘时释放 owned-clean ref。删除 archived 目录扫描、恢复前缀后缀
   匹配、去掉显式 runtime 要求，均产生预期的真实断言失败。完整构建、bundle 以及
   含 integration 的根类型检查均通过。
8. **旧式归档保留、诊断与删除成本的边界：** 剪枝语法仍只识别数字 generation stem，但恢复选择器同时接受 `older` 这类合法的非数字 stem。删除会话锚点前，异步检查 active 与 archive 两个目录。保留由既有剪枝谓词识别的 regular 成员、不能被当成无意义 metadata 的实际 regular archive、以及未知快照状态对应的 ref。单独的误导性 notes JSON、快照形状目录或 symlink 不单独钉住 ref；仅有名字前缀相同并不构成可恢复性证明。未知目录状态现在通过既有 preserve 通道并明确以 snapshot anchor 为 subject，记录 session ID、经过现有长度限制的 directory 表示与错误；目录和错误分别有界，避免合并到单个通用 reason 后截掉实际错误。形成 cleanup plan 时若省略 runtime，也记录 runtime 不可用而保锚的决定。原 checkout 保留日志不变，也不扩大全局日志长度。一份删除前实际存在且可被选择的 legacy 快照对，在删除后仍可选择，并在激进 Git GC 后逐字恢复。移除新的保锚判断会让同一个真实 ref 断言重新失败，而非只观察 mock 调用。

   新增 cleanup 后扫描先按 sessionId 精确前缀缩小候选；目录枚举和 legacy archive 的 lstat 异步执行，每个候选的归属 stat 仍同步执行，但受过滤后的候选数量限制。干净删除回归断言不会新增仓库根探测。既有 core sidecar 删除路径自己的同步目录读取仍然存在，不能宣称一并消除；也不使用 cleanup 前的旧缓存证明 cleanup 未产生新的归档。普通 archive 归属和 symlink 拒绝均由独立的真实文件系统夹具验证。重点 CLI 套件通过 **189/189**，两个 core 快照套件通过 **106/106**；新增判断落地前，legacy 用例确实产生了真实 ref 缺失。保锚测试在删除前用真实 capture API 创建快照对，并在激进 GC 后验证 tracked 修改、tracked 删除和 untracked 二进制内容。目录读取失败是往异步 fs 边界注入的故障，不冒充操作系统权限故障实测。平台执行仅覆盖 Linux；文件系统 symlink 用例在 Windows 上跳过。

9. **删除与剪枝的完整锚生命周期：** 后续对抗审查确认，只保护已经形成
   cleanup-plan 的分支并不充分。每条成功删除会话记录的路径现在都统一检查
   active/archive 的快照后再释放锚点，包括无 sidecar 的快路径和无法形成
   cleanup plan 的回退路径；此前披露的快路径无消费者 ref 遗留也一并闭合。
   无 sidecar 快路径与无 cleanup plan 回退路径同样必须给出显式 runtime
   才能删除 ref，不能回退到
   service 推导的仓库根来取得授权。形成 plan 的既有 containment 规则不变。

   共享谓词由 core 负责，识别既有数字成员和普通 legacy archive；prune 的
   删除语法仍限于数字 stem。未知普通 archive，包括损坏或缺 metadata 的
   legacy artifact，是刻意 fail-closed 的保锚理由，并不证明它可恢复，也不证明
   可以安全丢弃它的基座。单独的误导性 notes metadata、目录和 symlink 仍不
   钉住锚点。删除符合条件的数字快照组后，prune 的删除后检查对每个配置目录
   读取一次，而非每个被删 session 一次。这样，与已剪枝数字快照并存的 legacy
   快照对仍保留其基座 ref。目录或成员读取发生非 ENOENT 错误时，prune 拒绝
   继续并经由既有 `snapshot prune failed` 维护问题上报；初次扫描和删除后扫描
   都不能把这种错误当成空存储。既有部分 unlink 失败的记账逻辑保持不变。

   形成 plan 的路径会在既有 worktree 锁内等待保锚检查与释放完成。回归用例
   观察到异步扫描让出时清理锁仍未释放，去掉这个等待必须击中锁生命周期断言。
   在前一个 head 上，扩充后的 CLI、core 定向套件各自先复现了三处失败，再完成
   上述修正。CLI 覆盖无 cleanup plan 的 legacy 快照对、无法删除的数字 archive
   以及无 sidecar 回收；core 使用真实 detached capture，证明混合 stem 保留后
   仍可选择并在激进 GC 后恢复，而删除后的 `readdir`、`lstat` 两类失败均保留
   幸存 legacy artifact 及其 ref。CLI 的未知目录状态通过用普通文件替换快照
   目录制造真实读取失败，不把它表述成 mock 的权限错误。平台执行仍仅覆盖 Linux。

10. **精确 sibling 归属与部分剪枝一致性：** legacy 兜底排除所有可解析为
    数字快照的文件名。因此带点的 session 前缀不能借用另一个 session 的
    numeric archive：`foo.bar.2.1` 属于 `foo.bar` 而非 `foo`，同时该文件对其
    精确 owner 仍会被识别。无法解析的非数字普通 archive 继续遵循有意
    fail-closed 的保锚策略。

    删除后扫描失败现在携带实际 unlink 的组数、文件数与字节数，保留原始错误
    原因和 errno，并报告实际部分剪枝的结果，而不冒充全量成功。retention 消费
    这个类型化错误，记录真实计数，使 active/archived 的 workspace 会话目录
    缓存失效，并通知 bridge 目录已变化。更早发生且没有部分清理的扫描失败不
    冒充产生了这些效果。定向回归只有在过期数字快照对确实已消失后才触发读取
    失败，再断言幸存 legacy 文件及 ref、单条 issue、真实 unlink 记账和缓存
    通知。sibling 回归分别验证精确 owner 与无关前缀，并以合法 legacy 保锚作为
    正对照。

    本轮四个受影响 CLI 套件通过 **284/284**，两个完整 core 快照
    套件通过 **110/110**。锁见证在保留等待时通过，去掉等待的变异被杀死，
    临时修改的生产源码逐字还原。

11. **共享消费者、顺序化 ref 操作与重试生命周期：** 撤除锚点前，coordinator
    检查当前 workspace 的 active/archive chats、同一仓库可定位的
    active/draining workspace，以及已移除 workspace 留下的持久化快照消费者
    目录。沿用现有 workspace registration store，并按 daemon primary owner
    隔离其作用域，只记录 Git common-dir key 和 active/archive 目录对，不保存
    存活 bridge 或激活权限。注册写入与读取侧锚点操作按 registry/common-dir
    串行协调。协调器在旧 runtime 被构建失败或释放之前捕获 store，并在首次
    应用快照之前登记当时的 active/archive 消费者目录。这样即使重试换用了
    不同的 session runtime base directory，旧目录中的恢复证据仍会被检查。
    primary 替换不依赖 transitioning 或 blocked 状态下不可用的活动 getter。旧 JSON 或未知配置没有完整历史证明，
    不能授权撤锚；resolver 缺失、blocked/transitioning、目录读取失败或无法确定
    registry/拓扑状态同样必须保锚。
    - capture、prune、archive move 的锚点检查、写入和删除按 common-dir key
      进入同一个进程内串行队列。成员变更先持久化消费者目录，再改变活动状态。
      intent 在整个 mutation 完成或失败前始终存在，因此已到达的注册不会被
      较早的目录扫描遮住。Git 后端不可用是未知状态，而非确认非 Git，需标记
      历史不完整。以上仍只是进程内协调，不冒充跨 daemon 文件锁。
    - 在允许撤锚前保存 ref 当前的 object name。如果异步 `update-ref -d`
      期间出现新的成员 intent，就在离开成员队列前把原对象写回；后续注册只有
      在恢复证据再次存在后才开始。没有保存 object name 就没有无依据的删除。
      清理包装层处理普通保留错误时，已经欠下的恢复本身也可能失败。这个类型化的
      `SnapshotAnchorRestoreError` 必须越过包装层向外传播，不能被当作记录日志后的保留结果吞掉；
      只有这样才能进入 membership 队列等待下一次操作重试。其他不可读状态错误仍保持尽力保留语义，
      不得误报为已完成清理。
    - age 阶段只删除部分成员的 group，仍可能占用后续 size 阶段的预算。
      按实际仍存活的成员重新计算文件和字节，只在首次真正 unlink 成功时
      计数一次 group，并把共享目录发现失败纳入类型化的部分剪枝报告。
      部分失败重试和临时 `ENOENT` 都不能使真实释放量或计数翻倍。共享目录
      检查不把其他 workspace 的字节纳入本 workspace 的容量预算。
    - 删除失败但已经证明 checkout 仍完整时，本次快照对是冗余的。只有两个
      显式 unlink 都成功后，才通过共享消费者检查释放刚创建的 detached 锚点。
      orphan 回滚入口传入所选 runtime 的 CWD，不从 service root 或未经核验
      的 sidecar 坐标推导撤锚权限。

    linked-workspace 回归把有效的 legacy 快照对放在另一注册 runtime 的归档
    目录。只检查本地目录的对照会丢失 ref，而基于 registry 的检查保锚，并在
    激进 Git GC 后逐字恢复 tracked 修改、tracked 删除和 untracked 二进制内容。
    core 的 legacy-prune/GC 用例同样只通过 `withSnapshotConsumers` 才能定位幸存
    快照对。注册在真实 Git 删除进行中到来时，先保存旧 object name，并在
    该注册向消费者发布之前恢复它，再核查后续 GC 恢复。失败删除回归分别验证没有幸存者时释放 ref，以及 legacy 幸存者仍在
    时保留 ref。本增量下两个完整 core 快照套件通过 **114/114**。单测故障注入
    不冒充真实操作系统权限拒绝或跨 daemon 同步；绑定最终 head 的 daemon 验证
    仍是独立的执行要求。

12. **恢复记账与信任隔离分离：** 无法持久化初始消费者目录，不能在已经
    确定降权时继续保留旧 trusted runtime。需在内存中将该 registry 的历史标为
    不可用，尽力持久化 `complete:false` 并报告原始错误。后续策略应用允许执行
    已确定的降权隔离，但不允许信任提升。blocked 重试和替换激活仍需要可用的
    成员历史存储；持续写入失败应令其保持 blocked 且没有 current runtime，不能
    绕过登记，也不能继续保留旧权限。历史不可用时，若激活前最新策略 revision
    已变化，应携带新 revision 重新规划，但先中止本次 replacement 并保持 blocked，
    不能按新决策继续构建 trusted candidate。历史已知时仍保留原重试和重规划行为。
    不宣称不完整历史会自动变为完整。

    quarantine 已经释放资源后，adapter 的 `completeDrain` 失败单独记录，不能
    阻止 registry 的 `completeDrain` 和移除通知；汇总结果仍报告 adapter 失败。
    回归先移除这个 catch，确认 registry 回调消失，再用修复后的实现验证两项
    独立收尾均已完成。

    两项评审覆盖缺口均有负向见证：capture 中的不可豁免空目录被删除，以及
    capture 之外新增的空目录，都必须使 delta 验证失败；不变 checkout 使用 capture
    中记录的真实分支，并要求正对照通过。整组快照在扫描与 unlink 之间消失时，
    只计入容量抵扣，不计入实际 unlink 或已删除组数；后续被引用的快照对仍保留，
    并直接查询确认 detached ref 已释放。测试适配器先真实删除文件，再返回 ENOENT，
    不会让仍留在盘上的文件在删除后扫描中伪造保锚理由。这些是确定性的文件系统
    故障适配，不冒充真实跨进程竞态、跨 daemon 同步或操作系统权限拒绝。

13. **后续生命周期加固：** 注册在 canonicalize 各自仓库之后、创建 runtime、
    写入注册状态或等待发布校验之前，即建立 pending consumer intent。此 intent 在
    Git 确定 common directory 前属于未解析状态；解析后只保护同一个 common directory。
    对未解析 intent，撤锚流程可以先谨慎保锚，但会先释放当前锁和 anchor 操作再等待。
    归属解析后，会按已确定的仓库重新评估撤锚，不再仅因无关仓库忙碌就永久保留 ref。
    这是进程内协调，不冒充多 daemon 或跨文件系统互斥锁。

    初始化写入成功本身不证明消费者历史完整。信任协调器随后读取持久化完整性：
    历史不可用或不完整时禁止提升权限，但已确定的安全降权仍会 drain/dispose 旧 runtime。
    缺少可选 `effectiveEnv` 的 `parent-process` runtime 使用实际进程环境；缺少该字段的
    overlay 不继承宿主路径。非 Git workspace 不可能持有快照 ref，不产生虚假的保锚告警。
    没有 worktree 快照副作用的 archive/unarchive 移动，在 Git 可执行文件缺失时也照常
    完成；真正的 ref 或存储错误仍保锚或返回类型化部分剪枝错误。

    既有 ref 恢复失败按 registry、common directory 和 ref 留存。下一次 membership
    操作在记录消费者或发布 runtime 之前，先重试恢复。不同、过期或失败的注册不能在旧
    ref 缺失时发布。runtime 已处置而消费者记录失败时，quarantine 在进程内保留已处置
    标记，并只针对 registry 中同一 runtime 实例重试收尾；workspace 删除则向外报告错误，
    不报告虚假成功，并保留 committed-removal 的重试上下文。重试该已提交删除会复用待处理
    上下文，只重试消费者持久化，不重复已完成的 drain/移除通知。待恢复的 compare-and-swap
    失败时会重读 ref；已有更新的锚点即视为恢复义务已满足，不保留过期恢复。已消失的
    workspace 目录走仓库本地安静路径，不持久化 registry 全局历史不可用，但其已知 chats
    目录仍作为每个仓库扫描的保守消费者。待恢复对象已不存在时，本次报告一次不可重试失败，
    不永久重新入队。重试已提交移除不会把已经持久化为不完整的完整性标记重建为完整。此内存
    重试标记不承诺 daemon 重启后的 quarantine 恢复。

    注册回归分别覆盖等待发布校验、无关仓库的已知 intent，以及未解析 intent 变成已知。
    观察的是激进 Git GC 前后的真实 ref 和 detached 对象，而非只数回调。恢复失败对照还
    通过真实临时 Git 可执行文件验证。去掉排队恢复后，相同见证在发布前观察到 ref 缺失。
    这些路由与文件系统见证是补充，不替代最终提交上真实构建 daemon 的 HTTP、重启与恢复
    验证。多进程互斥、非 Linux 原生行为以及未知归档或不完整历史的可恢复性不在承诺内。

14. **注册失败与历史持久性：** intent 探测失败且拒绝注册时，必须释放未解析或已绑定
    仓库的 intent。HTTP 注册收尾覆盖 intent 获取、runtime 创建和发布，使失败探测不会
    永久占用该 workspace 的在途操作或 daemon 的活动操作计数。其他 Git 错误拒绝请求，
    但不能泄漏状态。已确认的非 Git 后端可立即释放 intent；Git 可执行文件确实缺失时，
    则在 runtime 创建和发布期间保留未解析 intent，本次尝试由 HTTP 收尾释放，安全退化
    同时记录不完整历史。

    历史存储文件不存在不等于消费者集合为空。公开读取结果必须是不完整历史，包括此前
    写过的存储文件丢失后的情况。在存储写锁内，新存储仅在 mutation 实际写入注册存储时记录
    `pending` 初始化来源，使空 no-op 不丧失首次记录资格。已存在但没有消费者历史的存储记录
    `legacy`。pending 期间存储丢失，或即使内容不变也显式声明历史不可用，都将其终结为 legacy。
    普通注册可以保留 pending，随后的首次显式消费者记录可建立完整初始历史并将其消费为
    `recorded`，因此存储丢失后不能重放首次初始化。
    legacy、recorded、缺失历史字段或不可用标记均不授权重新初始化；普通更新也不能消费
    pending 或宣称丢失的历史完整。即使无关注册或排序写入了新目录项，重建存储仍保持不完整。
    标记只用于防止假定丢失的历史为空，不承诺遗失历史可以重建。历史未知时，已移除消费者的
    锚点必须在删除和激进 GC 后仍可恢复，并在显式重新注册后重新可定位、恢复。

    workspace 的持久化删除一旦提交，在 committed-removal 收尾完成之前，runtime promotion
    不能重新创建该注册。冲突必须报告 removal in progress。重试删除保留已提交上下文，
    完成尚缺的收尾，不再产生新的注册 addition。

    覆盖使用真实损坏的 Git 配置及其修复后的成功重试、HTTP 删除失败 / promotion / 删除重试
    序列，以及删除存储后的真实 ref、激进 GC 和重新注册后的恢复。这些见证不推导跨进程原子性，
    也不声称可以恢复未知归档。这些场景都先有完整的快照对和 detached 锚点，不承诺捕获文件
    创建与 Git ref 创建的原子性，不证明锚点写入前的崩溃恢复，也不协调独立进程调用的 `git gc`。

15. **后端分类、ref 恢复与批次清理：** 已确认不是 Git 仓库的 workspace 不可能持有快照 ref，
    走仓库本地的静默路径。目录仍存在但 Git 可执行文件不可用时，状态必须是 unknown：仅文件的
    注册、归档和删除仍可完成，但消费者历史必须退化为不完整，不能声称已确认不是 Git，也不能让陈旧
    的完整历史继续授权释放其他消费者的 ref。其他 Git 发现错误仍然是失败，不可据此推断任一状态。

    消费者历史写入失败会将进程内历史标记为 unknown，默认不把已注册成功的 runtime 变成“仍留在
    registry、却已被销毁”的 runtime。常规注册和 scratch 路径继续完成，但不凭空拼凑完整消费者列表。
    committed removal 与 quarantine 显式选择在 mutation 完成后抛出：drain 收尾和移除通知先执行，
    随后再报告原存储错误。此策略只针对历史写入路径，其他校验或 runtime 失败仍沿用原错误处理。
    无法持久化的 unknown 标记不承诺崩溃原子性，也不承诺 daemon 重启后重建已丢失的历史。

    初始消费者历史登记失败后可以重试，不能因为缓存了一次失败就永久禁止信任提升：
    初始探测失败只保留在进程内，不写入持久化不完整标记，而注册与移除 mutation 继续保留
    fail-closed 的持久标记。从未建立过 store 的写入失败不凭空制造 legacy 初始化标记；
    首次历史标记只在它描述的 store 写入成功之后才落盘，因此首次 store 写入失败不会消耗
    该作用域唯一的初始化机会。记录前会按解析端规则校验 active/archive 目录对，并把目录
    列表限制在 workspace 上限内；溢出时丢弃未注册及更旧条目，并在同一次 mutation 置
    `complete:false`，解析端也拒绝超限列表。后续真实登记成功时只清除
    进程内的 unavailable 标记，信任协调器仍在允许提升前重读持久化完整性。已有的 legacy
    或不完整历史继续 fail-closed，不能通过清除内存标志把它提升为完整。信任降低已经销毁
    旧 candidate 时，激活仍在 history mutation 后抛出存储错误，禁止带着不可用历史继续激活。
    registration containment 仍负责实际 registry add 的 ownership 校验，consumer-history
    mutation 只包住这次 add，不包住先前的校验等待。

    剪枝产生的聚合错误及其 `WorktreeSnapshotPruneError.cause` 都会逐 ref 保存类型化恢复失败，
    包括仓库、会话、ref 和先前对象。即使历史未知，下一次 membership 也会在记录消费者或发布 runtime
    之前处理已欠下的恢复。未知历史禁止新的撤锚，但不能抹掉已有的恢复义务。原始剪枝错误及部分文件
    计数仍原样向外传递；多个并发 ref 错误不会退化为任意第一项错误或未经类型化的 Git 异常。
    恢复会递归遍历 prune wrapper 与嵌套 `AggregateError.errors`，因此批量聚合包含
    `WorktreeSnapshotPruneError` 时，不会把类型化的 ref 恢复义务漏在外层包装之后。原始聚合错误及
    部分文件计数仍原样向外传递。

    批次释放只在单次请求内按解析得到的 Git common directory 分组，无法解析的仓库保持分离，不使用
    无限期的仓库根缓存。仓库身份探测失败时，即使稍后内层检查解析到 Git common directory，该组也
    仍视为身份未确认，不得把此结果当作放行依据。每组共享一次消费者操作及该仓库的目录项缓存。原先每个会话清理时取得的
    ownership lock 会一直保持到该组的检查与恢复完成，所有延后释放都在 `finally` 中执行。未通过 ownership
    核验的路径不进入延后阶段，直接释放原锁。记录删除与各组撤锚都先落定，再向外传播批次失败，draining
    或其他清理错误不会遗留未释放的 ownership lock。分组时捕获的 common directory 会在取得仓库锁后再次
    验证；若身份已变化，该组不得对另一个仓库执行释放。目录读取只在
    一次消费者操作内缓存；因未决 membership intent 重试时会清空并重新读取，避免用旧目录项删除新捕获
    快照仍需要的 ref。每个 ref 仍分别核对当前快照成员和 membership guard。这些保证约束协作中的 daemon
    操作，不覆盖其他 daemon 的任意写入器，也不协调独立进程的外部 GC。

    创建必需的 detached 锚点是破坏性清理的安全前提，而不是可以吞错的最佳努力装饰。锚点写入失败会在
    `removeUserWorktree` 之前向外传播，保留 checkout 与救援快照。新增真实 Git 见证覆盖锚点写入失败、
    实际 ref 删除后类型化恢复失败，以及重试期间到达的新捕获。它们与真实存储写入、ownership 检查及
    最终构建 daemon 验证互补，不承诺捕获与 ref 创建的原子性，也不承诺未知归档的可恢复性。

    尝试 generation commit 之前，前置失败仍可 cancel drain 并回滚已捕获 claims。
    一旦该 commit 可能已经关闭 generation guard，entry 必须保持 draining 并保留 durable claims，
    直至 registry removal 真正完成；cancel 与 rollback 不能重建不可证明的生命周期。
    blocked entry 根据保留的 runtime 重新计算 containment 决策，不能固定为 `decrease=false`。
    无关的历史写入失败不得阻止已确定的信任降级或其 disposal containment 重试。
    激活时使用实际 candidate 的 `trusted` 值决定历史持久化严格程度，因此已确定降级之外的
    非受信 fallback 可以在未知历史下继续完成，而不是反过来销毁自己并使工作区阻塞。

    欠下的 ref 恢复绝不覆盖已经存在的 ref，包括同 session id 的新捕获。ref 不存在时，
    Git `update-ref` 将原对象作为新值、零对象名作为期望旧值执行原子 compare-and-swap，
    即使检查存在性后才发布另一个捕获，也不会覆盖它。期间发布的新捕获取代了旧的待恢复义务；
    不得强制把陈旧对象写回 ref，使新对象变为可被 GC 回收。

    快照注册 store 沿用普通 store 自己的 `resolveConfigPathLite(qwenHome)` 归一化，不把相对
    `QWEN_HOME` 再从 workspace 内重新解释。相对目录因而与普通注册 store 及其既有 legacy 文件
    使用同一 current-process base 解析，不能再从 workspace 本身派生另一份历史位置。
    `HOME` 中的空路径分量会被忽略，不会当作进程工作目录。提示捕获时显式指定的 worktree
    配置会覆盖该 home；其 legacy 列表是权威来源，条目缺失时不会回退到 `QWEN_HOME`。

    每次激活 trusted runtime 前，还要重新读取持久化历史完整性。`initializedConsumers` 曾成功，
    不能替代 activation 时的检查，更不能在写入已使 store 不完整后充当长期授权。普通目录记录，
    包括重复目录或不再抛错的写入，不能被提升为完整性证明。`false` 仍拒绝提升；`undefined` 仅保留
    既有 non-Git 或已删除根的安静路径。可用的非受信 fallback 不证明后续 grant 可以绕过该检查。

    **首次注册持久化失败。** 首次注册持久化早于消费者目录写入。非 committed 失败发生时，
    必须保留候选工作区原有的 repository-scoped intent，以精确的 workspace CWD 和 Git common directory
    为键，只在同一工作区完成目录记录和注册发布后才释放。不能把这个失败升级成整个 registry 的
    history 不可用：无关仓库仍须可以正常回收。无法确定仓库身份时，继续采用全局 fail-closed，不得
    授权移除。除两类容忍错误之外的直接 Git 发现错误仍是失败；共享锚点操作包装层对
    非基础设施的探测失败会不加锁执行纯文件操作，而不是跳过操作，也不据此分类 workspace。
    批量删除在聚合错误之前优先传播 `DaemonDrainingError`，并把每个仓库组的释放失败按
    参与会话报告，同时在结果中保留成功的移除。已提交注册和 runtime 发布仍走既有完成路径，
    顺序不变。
