# Worktree Stat 过期索引自愈与按需 Shadow Index 缓存

[English](2026-12-21-worktree-stat-dirty-stash-recovery.md) | [简体中文](2026-12-21-worktree-stat-dirty-stash-recovery.zh-CN.md)

**状态**：提案（P0 + P1 合并为单一 PR；直接演进自 [Worktree Git Index 锁处理与无锁脏状态捕获](2026-12-14-worktree-git-index-lock-handling.zh-CN.md)，PR `#20593`）
**日期**：2026-12-21

## 1. 问题背景与根因分析

### 1.1 现场故障现象

当工作区仓库存在过期的 index stat 元数据（stat-dirty / content-clean）时，通过 `POST /session`（携带 `carryDirtyState: true`）创建 worktree 会话会失败并返回 HTTP `500`（`code: 'worktree_create_failed'`）：

```text
Failed to capture the source checkout's dirty state: Error: git exited with code 1
```

后续每一次连续重试都会确定性复现相同的 `500` 报错，直到用户在源 checkout 手动执行一次写盘的 `git status` 或 `git update-index --refresh`。此外，错误信息中还包含一层由 `simple-git` 包装普通 `Error` 产生的重复 `Error: ` 前缀。

### 1.2 上游 Git 机制（`git stash create`）

经 git `2.50.1`（`builtin/stash.c`）源码核实与实测，`git stash create` 的执行链路如下：

1. 入口先调用 `check_changes_tracked_files()`，仅对工作区文件与索引条目执行纯 stat 比对。
2. 当已跟踪文件处于 **stat 缓存过期但内容干净**（stat-dirty / content-clean）状态——例如 macOS 卷 `st_dev` 变更、元数据或备份恢复修改 `ctime`、或仅执行 `touch` 未改文件内容——`check_changes_tracked_files()` 会判定存在潜在改动并进入 `do_create_stash()`。
3. 进入 `do_create_stash()` 后，git 先调用 `repo_refresh_and_write_index()` 重新读盘算哈希并将刷新后的 stat 缓存写回 `$GIT_INDEX_FILE`。
4. 随后 git 再次调用 `check_changes()` 检查真实内容差异，发现无实际改动，返回 `ret = 1` 且 **stdout 与 stderr 均为空**。

### 1.3 三重放大效应

三项各自合理的防线叠加在一起，将上述一次性 stat 缓存失配放大为永久性失败死循环：

1. **严格的静默失败拒绝策略（`carryApplyErrorDetection`）**：`carryApplyErrorDetection` 将任何空输出的非 0 退出视为硬错误。这是 R8-6 / R13-1 的核心安全防线（防止 git `2.39.5` 等版本在 `index.lock` 被持有时静默退出 `1` 而吞掉用户未提交改动），必须原样保留。
2. **用完即弃的临时索引副本（`prepareTemporaryIndexCopy`）**：PR `#20593` 为避免争抢源仓库 `.git/index.lock`，让 `prepareTemporaryIndexCopy()` 把 `git stash create` 跑在临时副本 `GIT_INDEX_FILE=<tempIndexPath>` 上，并在 `finally` 中删除临时目录。git 刷新后的 stat 缓存只写入了 `<tempIndexPath>` 并随即销毁，源 `.git/index` 永远不被刷新，因此后续每次 `POST /session` 必然再次失败。
3. **只读无锁的 daemon 状态轮询（`--no-optional-locks`）**：daemon 的 `/workspaces/:w/git` 轮询调用 `getGitWorkingTreeStatus()`（`packages/core/src/utils/gitDiff.ts`），全程携带 `--no-optional-locks` 执行 `git status`，同样不会把刷新后的 stat 元数据写回源 `.git/index`。

### 1.4 同类盲区与大仓性能痛点

- **handoff 同类盲区**：`GitWorktreeService.createStashSnapshot()`（用于 `packages/cli/src/serve/routes/session/worktree-handoff-routes.ts` 中的 worktree→local handoff）直接调用 `simpleGit(checkoutPath, { errors: carryApplyErrorDetection }).env(gitEnv()).stash(['create'])`，未复用 `captureStashCreateSafe()`，因此同时缺失临时索引隔离与 stat 过期自愈能力。
- **大仓库性能痛点**：在数万个已跟踪文件的大型仓库（例如 `30,000–60,000` 个 stat 过期条目）中，若仅在每次请求上做一次性临时索引重试而不缓存，每次 `POST /session` 都会重新读盘计算全仓哈希，并在返回后立即丢弃刷新成果。

## 2. 现状分析

基于仓库当前 `HEAD`（`f31b757b6ec8a`，2026-12-21）源码核实：

- `packages/core/src/services/git-index-lock.ts`（`1,319` 行）：
  - `prepareTemporaryIndexCopy()` 检查 `sourceLockPath` 不存在（`ENOENT`）、校验 `sourceIndexPath` 为不超过 `MAX_TEMP_INDEX_COPY_BYTES`（`64 MiB`）的普通文件、以 `COPYFILE_EXCL` 拷贝至私有 `fs.mkdtemp` 文件并再次校验 `sourceLockPath`。
  - `captureStashCreateSafe()` 仅执行一次 `captureGit.stash(['create'])`（在临时副本路径通过 `GIT_INDEX_FILE` + `-c core.splitIndex=false` 执行，或在 `prep.kind === 'fallback'` 时回退到源索引），并在 `finally` 删除 `prep.tempDir`。当前无结构化退出观测、无有界重试，也无 shadow index 缓存。
- `packages/core/src/services/gitWorktreeService.ts`（`6,136` 行，高于 `scripts/ts-file-size-ratchet.mjs` 的 `5,000` 行硬棘轮上限）：
  - `carryApplyErrorDetection` 返回 ``new Error(message || `git exited with code ${result.exitCode}`)``。由于返回的是普通 `Error` 而非 `simple-git` 的 `GitError`，`simple-git` 在 `onFatalException()` 中会执行 `new GitError(task, String(err))`，把 `Error: ` 拼进 `error.message`（即 `Error: git exited with code 1`）。
  - `captureDirtyState()` 委托给 `captureStashCreateSafe()`；当 `captureError !== null` 时，先通过 `git ls-files -u` 检查 `unmergedIndex`，再调用 `classifyGitIndexLockFailure()`。
  - `carryDirtyStateToWorktree()` 将 `unmergedIndex` 映射为 `worktree_merge_in_progress`，将 `gitLock !== null` 映射为 `buildWorktreeGitLockedRefusal()`，其余 `captureError` 拼接为 `Failed to capture the source checkout's dirty state: ${dirtyState.captureError}`。
  - `createStashSnapshot(checkoutPath)` 绕过了 `captureStashCreateSafe()`，直接调用 `simpleGit(...).stash(['create'])`。
- `packages/cli/src/serve/routes/session.ts` 与 `packages/cli/src/serve/routes/session/worktree-handoff-routes.ts`：
  - `POST /session` 通过 `sendTypedWorktreeCreateError()` 处理有类型 worktree 错误，其余无类型捕获失败回落到 HTTP `500`（`worktree_create_failed`）。
  - worktree→local handoff 捕获 `createStashSnapshot()` 抛出的异常并返回 HTTP `409`（`code: 'handoff_carry_failed'`）。
- `packages/cli/src/serve/routes/workspace-git.ts` 与 `packages/core/src/utils/gitDiff.ts`：
  - `getGitWorkingTreeStatus()` 执行 `git --no-optional-locks status --porcelain=v1 --branch -z`。
- `packages/core/src/services/git-shadow-index-cache.ts`：
  - 当前尚未存在（本文 P1 提案新建）。

## 3. 目标与非目标

### 目标

1. **同索引单次静默 exit-1 自愈（P0）**：在 `captureStashCreateSafe()` 内部针对上游 git 的 stat 刷新静默退出 `1`，在同一份 `captureGit`（同一 `tempIndexPath` 或同一 fallback 源索引）上执行至多 1 次有界重试实现透明恢复。
2. **守住 R8-6 / R13-1 fail-closed 防线**：持续静默失败（如持有中的 `index.lock`、只读对象库、R8-6 / R13-1 静默退出 shim）仍必须拒绝，且 `worktree_merge_in_progress` 与 `worktree_git_locked` 的既有优先级不变。
3. **统一快照入口、清理错误前缀并补齐可观测性（P0）**：让 `createStashSnapshot()` 统一复用 `captureStashCreateSafe()`，消除 `simple-git` 包装引入的重复 `Error: ` 前缀，并输出结构化 debug 遥测日志。
4. **消除大型 stat 过期仓库的重复全仓哈希（P1）**：新增独立、懒触发、强指纹校验的 Shadow Index 缓存模块（`packages/core/src/services/git-shadow-index-cache.ts`），使连续 `POST /session` 与 handoff 复用已刷新索引而绝不改写源 `.git/index`。
5. **严守文件体积棘轮**：将 P0 重试与日志收敛在 `git-index-lock.ts`，P1 缓存独立在 `git-shadow-index-cache.ts`，确保 `gitWorktreeService.ts` 净增控制在 `+30` 行的硬棘轮预算内。

### 非目标

1. **绝不在后台修改或锁定源 `.git/index`**：daemon 不会对源仓后台执行 `git status` / `git update-index --refresh`，也不会将临时索引拷贝回源 `.git/index`。
2. **不在每次 `stash create` 前无条件预刷新**：stat 缓存新鲜的正常仓库必须保持零额外 git 子进程与零缓存分配开销。
3. **不放宽 R8-6 / R13-1 静默失败拒绝策略**：不得在未做同索引二次确认的情况下把空输出 exit `1` 直接当作干净树放行。
4. **不新增用户配置项或改变 HTTP 协议结构**：缓存容量上限（`16` 条）为内部常量，所有既有 `409` / `500` 路由响应契约保持兼容。

## 4. 产品化方案设计（P0 + P1 合并单 PR）

### 4.1 P0：同索引单次静默 exit-1 自愈与入口统一

#### 结构化退出观测与有界单次重试（`packages/core/src/services/git-index-lock.ts`）

在 `captureStashCreateSafe()` 中实现以下流程：

1. 包装调用方传入的 `errors` 回调（`SimpleGitOptions['errors']`），对每次尝试结构化记录 `{ exitCode: number | null; hasOutput: boolean }`，其中当 `stdOut` 或 `stdErr` 含任意非空白输出时 `hasOutput` 为 `true`。
2. 在 `captureGit` 上执行第 1 次尝试（已绑定临时副本路径的 `GIT_INDEX_FILE` 或 fallback 路径下的源索引）。
3. **当且仅当**第 1 次尝试以 `exitCode === 1 && !hasOutput && !hadPriorError` 失败时，在**同一份 `captureGit` 实例**（复用刚被 git 刷新的同一 `tempIndexPath` 或同一 fallback 源索引）上重试 `captureGit.stash(['create'])` **1 次**。
4. 遇到 `exitCode !== 1`、`hasOutput === true` 或第 2 次依然失败时，绝不再重试。

#### 双向安全性论证

| 场景                                                         | 第 1 次尝试（`captureGit`）                                  | 第 2 次尝试（同一索引）                  | 结果与安全性质                                                                               |
| ------------------------------------------------------------ | ------------------------------------------------------------ | ---------------------------------------- | -------------------------------------------------------------------------------------------- |
| stat-dirty / content-clean（无真实已跟踪改动）               | 刷新 `$GIT_INDEX_FILE` 后发现无差异，退出 `1` 且无输出       | 面对已刷新的同索引，必退出 `0` 返回 `""` | 透明自愈；`stashCommit === ""`，`captureError === null`。                                    |
| 真实已跟踪改动（含 stat 正常、混合 stat-dirty 或瞬态锁释放） | 直接产出 stash commit SHA 并退出 `0`（或瞬态锁竞争退出 `1`） | 无需重试（或瞬态锁释放后产出 SHA）       | 完整携带全部已跟踪改动，零丢改。                                                             |
| 真实静默故障（R8-6 / R13-1 shim、只读对象库、持续持有锁）    | 退出 `1` 且 stdout/stderr 为空                               | 再次非 `0` 退出                          | 保持 fail-closed；透出 `captureError` 进入 `unmergedIndex` / `classifyGitIndexLockFailure`。 |
| 非静默错误（`hasOutput === true`）或非 `1` 退出码            | 携带诊断输出或非 `1` 退出码失败                              | 不重试                                   | 立即失败；保留既有 `409` 合并/锁分类，不引入额外延迟。                                       |

#### 保留 Git 索引 mtime 时间基准

Git 的 racily-clean 校验会把索引文件自身的修改时间与每个索引条目缓存 mtime 做比较；若已跟踪文件在索引写入的同一秒内被原地改成等长内容，stat 字段仍匹配，git 只能依赖索引文件的时间戳秒级基线决定是否重算内容。把索引拷贝到临时文件会把副本 mtime 改写成「当前时间」，从而掩盖该修改。因此所有临时索引副本都必须通过 `fs.utimes` 将 mtime 恢复为源索引（或刷新后索引）的整秒：源索引到临时副本的拷贝、shadow 缓存发布以及 shadow 缓存租借克隆三条路径均如此（整秒粒度对纳秒精度与秒精度的 git 构建都是保守值）。若恢复时间戳失败，则丢弃该副本并回退到源索引（或跳过/淘汰该缓存条目），绝不把偏移后的时间基准交给 git。

#### 消除重复的 `Error: ` 前缀

在 `simple-git` 中，`errorDetectionPlugin` 对 `SimpleGitOptions['errors']` 返回的 `Buffer` 会直接构造 `new GitError(undefined, text)`；而当回调返回普通 `Error` 时，`onFatalException()` 会按 `new GitError(task, String(err))` 再包一层，使 `GitError.message` 带有前缀 `Error: `（即 `Error: git exited with code 1`）。

P0 在 `captureStashCreateSafe()` 的 `errors` 包装回调或错误提取路径中消除该重复前缀（例如将调用方 `errors` 回调返回的普通 `Error` 转为 `Buffer.from(detected.message)` 以令 `simple-git` 直接构造 `GitError`，或在提取 `captureError` 时规范化去除冗余前缀），同时保持 `carryApplyErrorDetection` 既有的 `Error` 返回契约（受 `gitWorktreeService.test.ts` 断言保护）不变。由此 `captureError` 直接为 `git exited with code 1`，`carryDirtyStateToWorktree()` 输出 `Failed to capture the source checkout's dirty state: git exited with code 1`，不再出现重复 `Error: ` 前缀。

#### 入口统一（`GitWorktreeService.createStashSnapshot`）

将 `packages/core/src/services/gitWorktreeService.ts` 中的 `GitWorktreeService.createStashSnapshot(checkoutPath)` 改为统一委托给 `captureStashCreateSafe(checkoutPath, carryApplyErrorDetection)`：

- 当 `captured.captureError !== null` 时，抛出 `new Error(captured.captureError)`，确保 worktree→local handoff（`worktree-handoff-routes.ts` 返回 HTTP `409` `handoff_carry_failed`）与 R13-1 集成测试保持完全一致的拒绝语义。
- 否则返回 `captured.stashCommit`。
- `createStashSnapshot()` 直接复用 `captureStashCreateSafe()`，在全部加固轮次后仍将 `gitWorktreeService.ts` 控制在 `+30` 行硬棘轮预算内（净增约 `+25` 行）。

#### 结构化 Debug 日志

在 `captureStashCreateSafe()` 中通过 `createDebugLogger` 在以下实际埋点输出结构化 debug 日志：

- Shadow 缓存命中（debug）：`captureStashCreateSafe shadow cache hit: ... usedTempIndex=true fromShadowCache=true retried=false exitCode=0 durationMs=... statRefreshRecovered=false`。
- stat 刷新自愈成功（info）：`captureStashCreateSafe recovered after silent exit 1: usedTempIndex=... fromShadowCache=... retried=true exitCode=0 durationMs=... statRefreshRecovered=true`。
- 重试失败（warn）：`captureStashCreateSafe retry failed: stage=stash_create usedTempIndex=... fromShadowCache=... retried=true exitCode=... durationMs=... statRefreshRecovered=false`。

普通首次成功与未重试的错误不输出日志，其结果通过 `CaptureStashCreateResult`（`stashCommit`、`captureError`、`gitLock`、`statRefreshRecovered`、`fromShadowCache`）返回给调用方。

### 4.2 P1：独立模块按需 Shadow Index 缓存（`packages/core/src/services/git-shadow-index-cache.ts`）

新建独立 `kebab-case.ts` 模块 `packages/core/src/services/git-shadow-index-cache.ts`，供 `git-index-lock.ts` 中的 `prepareTemporaryIndexCopy()` 与 `captureStashCreateSafe()` 调用。

#### 1. 懒触发（正常仓库零开销）

- **仅当** `captureStashCreateSafe()` 在临时索引副本路径（`usedTempIndex === true`）上命中 stat-dirty 自愈（`statRefreshRecovered === true`）、刷新后索引通过 stat 基线稳定性校验，且仓库信任 `ctime` 时，才写入 Shadow Index 缓存（见下文第 5 节）。
- stat 缓存新鲜的正常仓库不会触发自愈，不创建缓存目录，也不分配任何内存或磁盘条目。

#### 2. 强指纹校验（`SourceIndexFingerprint`）

以经 `path.resolve` 解析后的 `sourceIndexPath` 为键，并通过 `fs.lstat(sourceIndexPath, { bigint: true })` 读取五元组 `bigint` 指纹校验每次命中：

```ts
export interface SourceIndexFingerprint {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}
```

由于 git 更新 `.git/index` 时固定写入 `.git/index.lock` 再通过 `rename(2)` 原子替换 `.git/index`，源仓任何写入型 git 操作（`git add`、`git commit`、`git checkout`、`git reset`、写盘的 `git status` 等）都会改变 `ino`、`mtimeNs`、`ctimeNs` 和/或 `size`。下次捕获时指纹立即失配并自动淘汰陈旧缓存条目。

#### 3. 并发隔离与 TOCTOU 双检

- 缓存中的 shadow 文件**绝不**直接作为 `GIT_INDEX_FILE` 传给 git 子进程，避免并发 `POST /session` 争抢同一份 shadow 文件。
- **命中路径**：
  1. 先校验 `sourceLockPath` 不存在（`ENOENT`），并读取克隆前 `sourceIndexPath` 的 `SourceIndexFingerprint`。
  2. 按 `sourceIndexPath` 查找缓存条目，要求全部五个 `bigint` 指纹字段（`dev`、`ino`、`size`、`mtimeNs`、`ctimeNs`）严格相等。
  3. 将缓存的 shadow 文件克隆为本次调用 `fs.mkdtemp` 下的独占 `tempIndexPath`：优先使用 `COPYFILE_FICLONE`（结合 `COPYFILE_EXCL` 保证目标独占创建；在文件系统或平台不支持 reflink 时自动回退为普通 `COPYFILE_EXCL` 字节拷贝）。
  4. **克隆后双检**：再次确认 `sourceLockPath` 仍不存在（`ENOENT`），并重新读取 `sourceIndexPath` 的 `SourceIndexFingerprint`。
     - 若 `sourceLockPath` 出现（或 `lstat` 报非 `ENOENT` 错误），清理 `tempDir` 并返回 `{ kind: 'locked', lockPath: sourceLockPath }`。
     - 若克隆窗口内源索引指纹发生变化，立即淘汰失效缓存条目、清理 `tempDir`，回退至从当前 `sourceIndexPath` 普通拷贝（沿用拷贝前后锁双检），绝不使用过期快照。
  5. **内容摘要校验**：对克隆出的临时索引重新计算 SHA-256 并与发布该条目时记录的摘要比对；任何不一致（例如可解析索引中的 `CE_VALID` 位被翻转或字节被改动，而 git 原本会将其当作干净树）都会淘汰该条目、清理 `tempDir` 并返回 `{ kind: 'miss' }`，让捕获流程从源索引重建而不信任损坏的缓存文件。
  6. **时间戳恢复**：在交给 git 前将克隆文件的 mtime 恢复为缓存中刷新后索引的整秒（见 4.1）。
- **发布路径（`statRefreshRecovered === true` 之后）**：
  - 将已刷新的 `tempIndexPath` 写入 shadow 缓存前，再次校验 `sourceLockPath` 仍不存在（`ENOENT`）且 `sourceIndexPath` 的指纹仍与捕获前一致；若期间源索引已变更则跳过写入，避免缓存已被取代的快照。
  - 在缓存条目中记录刷新后索引的 SHA-256 摘要与 mtime 整秒，并在落盘副本上保留该 mtime。

#### 4. 写入原子性、有界 LRU、进程退出清理与全程 Fail-Open

- **写入原子性**：每次发布均在进程私有缓存目录下以独立唯一文件名落盘（优先 `COPYFILE_FICLONE`，不支持则回退 `COPYFILE_EXCL`），并记录其 SHA-256 摘要与刷新后 mtime 整秒，切换内存 Map 指向新条目后再删除旧 shadow 文件，确保并发读者克隆旧文件时不会读到半写或截断状态。
- **LRU 容量上限**：默认上限 `16` 条（`DEFAULT_SHADOW_INDEX_CACHE_MAX_ENTRIES = 16`）。命中时刷新最近使用顺序；超出上限时驱逐最久未用条目并尽力删除其对应的 shadow 文件。
- **进程退出清理**：在进程退出钩子中尽力同步清理本进程持有的 shadow 缓存临时目录，避免 daemon 重启后在 `os.tmpdir()` 残留孤儿文件。
- **全程 fail-open**：缓存的查找、克隆、发布、驱逐与清理全部捕获 I/O 异常（包含摘要失配与 mtime 恢复失败）并平滑回退为 `prepareTemporaryIndexCopy()` 从 `sourceIndexPath` 普通拷贝。任何缓存异常只会影响延迟，绝不影响正确性与可用性。
- **缓存路径的有界重试预算**：缓存损坏（包含租借阶段于 git 启动前识破的摘要失配）会淘汰条目并回退到源索引新鲜拷贝。对于热缓存租借上的 git 层失败，仍适用同一有界单次重试：静默 exit `1` 会在刷新后的租用副本上重试 1 次，重试成功且通过稳定基线校验后会重新发布刷新后索引；不做递归回退，因此冷、热缓存路径上的持续静默 exit `1` 都至多执行两次 `stash create`。
- **后续只读 status 复用刷新后的租借索引**：捕获后用于识别 file→directory 删除的 `git --no-optional-locks status --porcelain -z` 在 `withRefreshedShadowIndex()` 中执行，租借缓存中的刷新后 shadow 索引并在回调结束后删除临时目录。该机制同时覆盖创建 worktree 时的 `captureDirtyState()` 与 worktree→local 交接时的 `removeDeletedToDirectoryFiles()`，因此两条路径在缓存命中时都不会再用源索引重读 stat 过期文件。

#### 5. stat 基线稳定性与策略闸

- **发布时必须具备稳定基线**：写入缓存前，`analyzeIndexStatBaseline()` 扫描刷新后索引的条目（支持 v2/v3/v4 与 SHA-1 / SHA-256 `objectFormat`，校验路径 NUL 终止符、对齐与偏移边界、扩展/尾部精确边界及索引校验和，并拒绝 split-index 的 `link` 扩展或损坏缓冲）。仅当全部条目的 `ctime` 秒与 `mtime` 秒同时**严格早于**捕获扫描开始秒（在第一次 `stash create` 前记录）和刷新后索引的写入秒时才缓存该快照。扫描开始秒校验会拒绝这样的刷新：刷新在条目的当秒开始，期间被暂停（例如遇到耗时的 clean filter），等跨秒后才写入索引；否则期间发生的同秒等长覆盖会被错误缓存。仍处于扫描当秒或刷新当秒（例如刚被 `touch` 或 `cp -p`）或 `mtime` 位于未来的条目不会被缓存；跨过该秒后的下一次捕获会从源索引重新验证一次，产生时间戳严格新于这些条目的稳定快照再写入缓存。后续租借因此恢复的是非 racy 时间戳，Git 不再重读内容（clean filter 调用降为 0），而同秒修改保护在时间窗口结束前保持完整。
- **显式配置了非真值的 `core.trustctime`（例如 `false`、`00`、`0x0` 或空值）或 `core.checkStat=minimal` 时绕过缓存**：`resolveShadowCachePolicy()` 通过单次 `git config -z --includes --get-regexp` 读取 `core.trustctime`、`core.checkStat` 与 `extensions.objectFormat`（查询失败时保守绕过缓存）。`core.trustctime` 仅在生效值为 Git 明确真值拼写（`true`、`yes`、`on`、`1`）时启用缓存；其他任意显式写法（包括 Git 解析为 false 的数字零写法）均保守绕过。当仓库不信任 ctime 或禁用完整 stat 校验时，现有条目被淘汰，租借与写入均不执行，从而避免等长且保留旧 mtime 的 `cp -p` 覆盖被缓存 stat 基线误判为干净。
- **交接删除探测同样复用刷新租借索引**：`GitWorktreeService.removeDeletedToDirectoryFiles()` 用源 worktree 的 layout 索引路径将 `git --no-optional-locks status --porcelain -z` 删除探测包在 `withRefreshedShadowIndex()` 中，与 `captureDirtyState()` 保持一致。

#### 6. 端到端捕获流程

```text
captureStashCreateSafe(cwd, errors, options)
  ├── 校验 sourceLockPath (ENOENT) + lstat(sourceIndexPath, { bigint: true }) -> fingerprint
  ├── 已存在缓存条目且（core.trustctime=false 或 core.checkStat=minimal）？
  │     └── 是：淘汰条目并跳过缓存
  ├── 命中 Shadow Index 缓存（指纹完全匹配）？
  │     ├── 是：克隆 shadow -> tempIndexPath（优先 COPYFILE_FICLONE，回退 COPYFILE_EXCL）
  │     │       恢复 mtime 整秒基线 + 复检 sourceLockPath 与 fingerprint（防 TOCTOU）
  │     │       校验克隆副本 SHA-256 与发布摘要一致（失配 -> 淘汰并 miss）
  │     └── 否：拷贝 sourceIndexPath -> tempIndexPath（COPYFILE_EXCL）
  │             恢复源索引 mtime 整秒基线 + 复检 sourceLockPath（防 TOCTOU）
  ├── 执行第 1 次尝试：captureGit.stash(['create']) [观测 { exitCode, hasOutput }]
  │     ├── 成功 -> 返回 stashCommit
  │     ├── 失败且 exitCode === 1 && !hasOutput && !hadPriorError：
  │     │     └── 在同一 captureGit（同 tempIndexPath / fallback）上重试第 2 次
  │     │           ├── 成功（statRefreshRecovered = true）：
  │     │           │     ├── 若 usedTempIndex && trustctime && sourceLock 仍不存在 && 指纹未变
  │     │           │     │   且全部条目 ctime/mtime 秒 < 扫描开始秒且 < 刷新索引写入秒：
  │     │           │     │     原子发布 tempIndexPath + SHA-256 摘要 + mtime 整秒（独立文件名 + LRU）
  │     │           │     └── 返回 stashCommit（"" 或 SHA）
  │     │           └── 失败 -> 返回 captureError（fail-closed，守住 R8-6 / R13-1）
  │     └── 其他失败 -> 立即返回 captureError（进入 unmergedIndex / gitLock 分类链）
  └── finally：删除本次调用的 tempDir + 输出结构化 debug 日志

后续只读 status（captureDirtyState 与 removeDeletedToDirectoryFiles）
  └── withRefreshedShadowIndex()：trustctime 闸 -> 租借刷新后的 shadow 索引
        -> git --no-optional-locks status --porcelain -z -> 删除租借的 tempDir
```

## 5. 关键约束与被否决的替代方案（决策依据）

以下四类替代方案经核实后均被明确否决：

1. **否决：在后台对源仓库运行 `git status` 或 `git update-index --refresh`**
   - 核实上游 git 源码（`read-cache.c:repo_refresh_and_write_index` 与 `builtin/update-index.c`）：两者均**先调用 `repo_hold_locked_index()` 持有源 `.git/index.lock`**，再扫描全仓并计算哈希。在大型仓库中这会锁住源 `.git/index.lock` 数秒至十余秒，阻塞用户自身的 git 操作并引发并发 HTTP `409`（`worktree_git_locked`）锁冲突。
2. **否决：将刷新后的临时索引拷贝回源 `.git/index`**
   - 首次拷贝与写回之间存在无法闭合的 TOCTOU 窗口：期间用户在源 checkout 执行的并发 `git add`、`git reset` 或 IDE 暂存操作会被静默覆盖并丢失。
3. **否决：在每次 `git stash create` 前无条件执行 `git update-index --refresh`**
   - 会给所有 stat 缓存正常的仓库平白增加一次 git 子进程开销，拖慢常规路径。
4. **否决：放宽 R8-6 / R13-1 静默失败拒绝策略（`carryApplyErrorDetection`）**
   - 直接把空输出 exit `1` 当作干净树（`""`）吞掉会击穿 R8-6 / R13-1 防线（例如 git `2.39.5` 在 `index.lock` 被持有时静默退出 `1`），导致建 worktree 或 handoff 静默丢失用户的未提交改动。

## 6. 工程约束与风险

- **文件体积棘轮（`scripts/ts-file-size-ratchet.mjs`）**：`packages/core/src/services/gitWorktreeService.ts` 在 `f31b757b6ec8a` 基线为 `6,136` 行，已高于 `HARD_LIMIT_LINES = 5000`（允许净增 `HARD_MAX_NET_GROWTH = 30`）。将 P0 重试/日志放入 `git-index-lock.ts`、P1 缓存独立于 `git-shadow-index-cache.ts`、后续只读 status 的索引租借收敛在 `withRefreshedShadowIndex()` 中，使 `gitWorktreeService.ts` 在全部加固轮次后净增仍控制在 `+30` 行硬上限内（约 `+25` 行）。
- **大索引复制上限（`MAX_TEMP_INDEX_COPY_BYTES = 64 MiB`）**：索引超过 `64 MiB` 的超大仓库继续沿用直接源索引回退路径（`usedTempIndex === false`）；P0 的同索引单次重试仍可在 fallback 路径上完成自愈，P1 的 shadow 缓存仅在 `usedTempIndex === true` 时生效。
- **跨平台文件系统语义**：`COPYFILE_FICLONE` 在 APFS、btrfs 及支持 reflink 的 XFS 上近乎零成本写时克隆，在不支持 reflink 的文件系统或平台上透明回退为 `COPYFILE_EXCL` 字节拷贝；`bigint` `lstat` 五元组（`dev`、`ino`、`size`、`mtimeNs`、`ctimeNs`）配合 git 原子 `rename` 切换 inode，即使在粗粒度时间戳文件系统上也能可靠检测源索引变更。整秒 mtime 恢复在纳秒精度与秒精度两种 git 构建上都是保守值。
- **临时磁盘占用有界**：最多缓存 `16` 份 shadow 文件（最坏情况下单份 `<= 64 MiB`），且严格按需懒分配，仅在真正触发 stat-dirty 自愈的仓库上产生，并在驱逐与进程退出时清理。
- **有界重试与缓存完整性风险控制**：缓存损坏（包括仍可解析的位级篡改）在租借阶段就于 git 执行前被 SHA-256 校验拒绝并回退到源索引新鲜拷贝；热缓存上的 git 失败沿用同一有界单次重试（可通过稳定基线校验后重新发布刷新条目），不做递归回退，因此持续静默失败在冷、热两条路径上都至多消耗两次 `stash create`。
- **stat 基线投毒与 racy 重读控制**：缓存发布要求全部条目的 ctime/mtime 秒同时严格早于捕获扫描开始秒（在第一次 `stash create` 前记录）与刷新索引写入秒；因此在条目当秒开始、跨到下一秒才结束的刷新（例如被缓慢的 clean filter 暂停）绝不会写入缓存。仅 `core.trustctime` 的明确真值拼写才启用缓存，其他任意显式写法（如 `00`）或 `core.checkStat=minimal` 都完全绕过缓存。这些措施共同防止保留旧 mtime 的等长 `cp -p` 覆盖（包含发生在刷新进行期间的覆盖）被缓存 stat 基线掩盖，并避免同秒条目在每次租借时触发 clean filter 重读。
- **对外契约零破坏**：HTTP `409`（`worktree_git_locked`、`worktree_merge_in_progress`、`handoff_carry_failed`）与 `500`（`worktree_create_failed`）响应结构保持向后兼容，仅去除无类型失败消息中的冗余 `Error: ` 前缀。

## 7. 双向验证计划与验收标准

### 7.1 正向测试用例（自愈、入口一致与缓存生命周期）

1. **stat-dirty / content-clean 建 worktree**：在已跟踪文件 stat 过期但内容未变（如 `touch`）的仓库上调用 `createUserWorktree({ carryDirtyState: true })`，覆盖含 untracked 文件及连续多次创建 worktree 场景——全部成功且不改写源 `.git/index`。
2. **已跟踪改动叠加 stat-dirty（`tracked + stat-dirty`）**：在部分文件 stat 过期的同时修改真实已跟踪文件——`captureDirtyState()` 完整捕获并搬运全部已跟踪改动，无任何丢改。
3. **worktree→local handoff（`createStashSnapshot`）**：在 stat-dirty / content-clean 检出上调用 `createStashSnapshot()` 返回 `""`，在叠加真实已跟踪改动时返回有效 stash commit SHA。
4. **fallback 路径自愈**：在 `prepareTemporaryIndexCopy()` 返回 `{ kind: 'fallback' }`（如索引超上限或拷贝失败）的 stat-dirty 仓库上，P0 在同一 fallback `captureGit` 上重试 1 次仍可自愈。
5. **Shadow Index 缓存命中、失效、驱逐与 fail-open（`git-shadow-index-cache.test.ts` + 集成测试）**：
   - stat 新鲜的健康仓库零缓存写入（验证懒触发）；
   - 首次 stat-dirty 自愈写入缓存后，后续 `captureStashCreateSafe()` 命中缓存、通过 `COPYFILE_FICLONE`（不支持则回退 `COPYFILE_EXCL`）克隆为独占 `tempIndexPath`，第 1 次尝试即成功且 `retried: false`；
   - 源索引被修改后（`git add`、`git commit`、`git reset` 或写盘的 `git status`），`SourceIndexFingerprint` 失配并自动淘汰/替换缓存条目；
   - 克隆窗口内并发出现 `index.lock` 或源指纹漂移时安全中止/回退，绝不返回过期快照；
   - 超出 `16` 条 LRU 上限时淘汰最旧条目并删除对应文件；原子发布后删除旧 shadow 文件；模拟缓存 I/O 异常时 fail-open 回退普通临时拷贝，不中断捕获。
6. **同秒等长修改（`racily-clean` 时间基准）**：在索引条目写入的同一秒内将已跟踪文件原地改成等长内容，git 仍能识别该修改，`createStashSnapshot()` 返回包含修改后内容的 stash SHA，且不改写源 `.git/index`。
7. **后续只读 status 复用刷新租借索引**：自愈写入缓存后，`withRefreshedShadowIndex()` 租借出的刷新索引上 `diff-files` 返回干净（同时源索引仍报告该过期条目），并在回调结束后删除租借的临时目录。
8. **刷新当秒稳定性与 handoff 删除探测复用**：为 8 个跟踪文件配置透传 clean filter，在同一秒内 touch 并刷新不会发布缓存条目（`size === 0`）；跨秒后的下一次捕获重新验证一次并发布稳定条目，后续 `captureStashCreateSafe()` 与 `withRefreshedShadowIndex()` status 的 clean filter 调用均为 0。在 detached linked worktree 中，`removeDeletedToDirectoryFiles()` 同样以 0 次 clean filter 读取完成删除探测，并仍准确识别与移除被目录替换的已跟踪文件。
9. **基线解析覆盖**：`analyzeIndexStatBaseline()` 支持 v2/v3/v4 布局与 SHA-1 / SHA-256 对象长度，校验路径 NUL 终止符、对齐与偏移边界、扩展/尾部精确边界及对应算法的索引校验和，对损坏或截断缓冲以及 split-index `link` 扩展返回 `null`，从而对不支持的布局保守跳过缓存。

### 7.2 反向测试用例（Fail-Closed 安全防线与约束守卫）

1. **R8-6 / R13-1 持续静默 exit-1 shim**：构造每次 `stash create` 均空输出退出 `1` 的 git shim，`createUserWorktree({ carryDirtyState: true })` 与 `createStashSnapshot()` 在单次重试后依然 fail-closed 拒绝，绝不误判为干净树。
2. **持有中或残留 `.git/index.lock`**：预检、拷贝/克隆前后双检与 `catch` 分类均保持原行为，继续返回 `code: 'worktree_git_locked'`（HTTP `409`）。
3. **未合并索引（merge / rebase 进行中）**：继续保持最高优先级，返回 `code: 'worktree_merge_in_progress'`（HTTP `409`）。
4. **无重复 `Error: ` 前缀**：`captureStashCreateSafe()`、`carryDirtyStateToWorktree()` 与 `createStashSnapshot()` 透出的错误消息不包含冗余 `Error: ` 包装（例如 `Failed to capture the source checkout's dirty state: git exited with code 1`，而非 `: Error: git exited with code 1`）。
5. **文件体积棘轮闸**：`node scripts/ts-file-size-ratchet.mjs` 通过，且 `packages/core/src/services/gitWorktreeService.ts` 净增控制在 `+30` 行硬上限内。
6. **被篡改的缓存 shadow 索引**：在磁盘上翻转缓存 shadow 索引的比特位（包括可解析且原生 git 会当作干净树的 `CE_VALID` 翻转）会在租借阶段被 SHA-256 校验拒绝、淘汰条目并回退到源索引，仍将更新的修改正确带入工作树（通过检查目标文件内容验证）。
7. **热缓存重试预算**：在热缓存叠加持续静默 exit-1 shim 时，`captureStashCreateSafe()` 恰好调用 `stash create` 两次并返回 fail-closed 错误，不做递归回退。
8. **保留旧 mtime 的等长覆盖与 trustctime 策略**：在刷新当秒用 `cp -p` 以旧 mtime 与等长修改内容覆盖已跟踪文件不会写入缓存，后续捕获（通过 stash 内容与创建出的工作树文件内容核对）正确携带该修改；设置 `core.trustctime=false`、`core.trustctime=00` 或 `core.checkStat=minimal` 时缓存读写均被绕过（`size === 0`）且覆盖仍能被检测；缓存发布拒绝条目不早于扫描开始秒、位于刷新当秒或未来，以及损坏索引与 split-index 缓冲。
9. **跨秒刷新窗口**：刷新在起始秒扫描时被透传 clean filter 暂停到下一秒，期间在同一秒内以 `cp -p` 旧 mtime 等长覆盖已跟踪文件，该快照不会写入缓存（`size === 0`）；下一次独立捕获返回包含修改后文件内容的 stash，创建出的工作树也携带该修改。

### 7.3 验收标准

- `npm run build`、`npm run typecheck`、`node scripts/ts-file-size-ratchet.mjs` 及目标 core/cli 单元与集成测试套件（`git-index-lock.test.ts`、`git-index-lock.integ.test.ts`、`git-index-lock.review-hardening.test.ts`、`git-index-lock.stat-dirty.integ.test.ts`、`git-index-lock.stat-dirty.review.integ.test.ts`、`git-shadow-index-cache.test.ts`、`git-shadow-index-cache.review-hardening.test.ts`、`gitWorktreeService.dirty-carry.integ.test.ts` 与受影响的 serve 路由测试）全部通过。
- 上述全部正向与反向测试用例通过，且 R8-6、R13-1、`worktree_git_locked`、`worktree_merge_in_progress` 零回归。
- 评审加固回归全部通过：同秒等长修改在恢复 mtime 时间基准后仍被正确捕获；被篡改缓存索引经摘要校验拒绝后通过源索引回退携带最新文件内容；热缓存持续静默失败限定为两次 `stash create` 调用；后续 status 命令租借刷新后的 shadow 索引并清理临时目录。
- 第二轮评审加固全部通过：刷新当秒的条目不会被缓存，跨秒后重新验证一次，后续 stash、status 与 handoff 删除探测的 clean filter 读取均为 0；`cp -p` 保留旧 mtime 的等长覆盖（同秒、`core.trustctime=false` 或 `core.checkStat=minimal`）不会被缓存掩盖，最新修改内容正确进入创建出的工作树。
- 第三轮评审加固全部通过：同秒旧 mtime 覆盖发生在跨秒暂停的刷新窗口内时不会写入缓存，下一次独立捕获与创建出的工作树均携带修改后的内容；Git 解析为 false 的 `core.trustctime` 写法（如 `00`）同样绕过缓存并仍能检测覆盖。
- 第四轮评审加固全部通过：在条目路径边界截断的索引与尾部校验和损坏的索引均被基线解析器拒绝，同时真实 SHA-1 与 SHA-256 的 v2/v3/v4 索引仍可接受且缓存命中保持正常。
- 真实 git 仓库验证确认：对 stat-dirty / content-clean 仓库连续发送 `POST /session`（`carryDirtyState: true`）均成功，源 `.git/index` 未被加锁或改写，且第 2 次请求直接命中 shadow 缓存、零重试返回。
- 中英双语设计文档保持同步、通过 Prettier 格式化检查，且所有相对链接解析有效。
