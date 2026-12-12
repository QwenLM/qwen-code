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
  - 保持 `startWorktreeRetention(runtime, registry, coordinator, intervalMs?)` 导出签名与 `WorktreeRetentionController` 契约不变，使 `server.ts`（行数卡在棘轮上限 `5001`）与既有生命周期测试无需改签且零增长。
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

## 4. 约束、风险与缓解

| 风险                                                                                            | 缓解措施                                                                                                                                                                                               |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 降级到旧版二进制后遇到 v3 增量快照                                                              | Schema 版本升至 `3`，旧版本显式拒绝未知版本而非误校验；新版本同时支持 v2 与 v3。                                                                                                                       |
| 增量快照依赖的 detached 提交被 `git gc` 回收                                                    | 删 checkout 前为不可达 detached `headCommit` 写入 `refs/qwen-worktree-snapshots/<sessionId>` 锚点，删会话/修剪快照时同步移除。                                                                         |
| 强制 `git add -f` 的忽略文件（如 `dist/forced.txt`）恢复后重新被忽略                            | 增量校验除 `git status` 外，还会直接按磁盘核对 `known.files` 与 `known.directories` 内全部路径。                                                                                                       |
| 快照修剪误删刚创建的孤儿文件或进行中抓包                                                        | 以文件 `mtimeMs`（非文件名时间戳）结合 10 分钟安全宽限窗过滤，保护测试夹具与并发抓包。                                                                                                                 |
| `ts-file-size-ratchet` 对 `gitWorktreeService.ts`（`6079`）与 `server.ts`（`5001`）的上限       | 可再生路径判定独立成 `worktree-disposable-paths.ts`，共享调度封装在 `worktree-retention.ts`，确保 `gitWorktreeService.ts <= 6079`、`server.ts <= 5001`、`sessionService.ts <= 7548`。                  |
| 归档触发回收与 `SessionArchiveCoordinator` / worktree 锁产生锁序死锁（切片 2）                  | 仅在 `archiveDaemonSessions` 释放全部归档锁与 worktree 锁后异步唤醒共享调度器（`coordinatorLockHeld` 时以 `setImmediate` 延后），完全复用调度器既有 `worktree -> coordinator` 锁序。                   |
| 损坏 `.pr.json` 或含未提交改动的已合并 PR 破坏活跃池淘汰（切片 2）                              | `.pr.json` 读取 fail-open（畸形/不可读视为无 PR），`worktreeHasWork` 检测 fail-closed（报错或脏区保留在标准活跃层级 `1`），且仅在 `active.length > limit` 时触发。                                     |
| 协调共享根清扫期间发生兄弟退出、opt-out 或跨区所有权竞态（切片 2）                              | 要求同根全部持有者以 `limit > 0` 注册在共享调度器、同仓全兄弟 `active`/`trusted`/配置合法且 `chats/` 互不重叠，结合合并预检与加锁新鲜全盘复核以及 `verifyCoordinatedSharedRootUnchanged`。             |
| `ts-file-size-ratchet` 对 `worktree-retention.ts` 与 `session-archive.ts` 1500 行上限（切片 2） | 将切片 2 核心逻辑抽离至 `worktree-retention-priority.ts` 与 `worktree-retention-shared-root.ts`，确保 `worktree-retention.ts` 与 `session-archive.ts` 均低于 `1500` 行，且不修改 `routes/session.ts`。 |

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
      读取或恢复失败进入有界的保锚诊断或类型化部分剪枝错误，不伪称回收完成。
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
    不报告虚假成功，并保留 committed-removal 的重试上下文。此内存重试标记不承诺 daemon
    重启后的 quarantine 恢复。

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

    剪枝产生的聚合错误及其 `WorktreeSnapshotPruneError.cause` 都会逐 ref 保存类型化恢复失败，
    包括仓库、会话、ref 和先前对象。即使历史未知，下一次 membership 也会在记录消费者或发布 runtime
    之前处理已欠下的恢复。未知历史禁止新的撤锚，但不能抹掉已有的恢复义务。原始剪枝错误及部分文件
    计数仍原样向外传递；多个并发 ref 错误不会退化为任意第一项错误或未经类型化的 Git 异常。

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
