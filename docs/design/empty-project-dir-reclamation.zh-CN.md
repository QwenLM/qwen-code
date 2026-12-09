# 空项目目录与临时目录回收设计

[English](empty-project-dir-reclamation.md) | [简体中文](empty-project-dir-reclamation.zh-CN.md)

**状态：** 已实现（Issue #19600）

## 问题背景

在长期活跃使用的开发机上，`<runtimeBaseDir>/projects/`（默认 `~/.qwen/projects/`）会无界增长：临时工作区、测试沙箱和已删除的 worktree 会遗留大量底层完全没有文件的空目录壳（例如仅含空 `chats/` 或空 `workflows/` 子目录）。所有遍历 `projects/` 的全局功能（如用量历史重建、`/insight` 以及跨项目运行时状态查询）都会为数千个无效目录承担线性扫描开销。

同样地，`<runtimeBaseDir>/tmp/`（默认 `~/.qwen/tmp/`）也会持续累积空的 64 位 SHA-256 项目哈希目录，原因是 `cleanupOldToolResults` 仅删除 `<hash>/tool-results/` 和 `<hash>/*.output` 中的过期文件，从未移除删除后遗留的空目录。

在触发 issue #19600 的主机上于 2026-12-09 进行的只读统计显示：

- `~/.qwen/projects/` 下共有 `10,461` 个目录，其中 `6,184` 个（`59.1%`）整个子树下**没有任何文件**（`6,137` 个仅含空 `chats/` 目录，`47` 个仅含空 `workflows/` 目录）。
- `~/.qwen/tmp/` 下共有 `663` 个 SHA-256 哈希目录，其中 `546` 个（`82.4%`）完全为空。

## 目标

1. 在零静默数据丢失风险的前提下，安全、确定性地回收 `<runtimeBaseDir>/projects/` 下的空项目目录树。
2. 在 `<runtimeBaseDir>/tmp/` 中回收空的 `tool-results/` 与空的 SHA-256 `<hash>/` 目录，并同时统计 `bytesFreed`（释放字节数）与 `dirsRemoved`（移除目录数）。
3. 将空项目目录回收接入现有后台 housekeeping 管道，不新增用户配置项或 CLI 子命令。
4. 保持每次扫描在并发度、子树深度、节点数与单轮条目上限方面有界，并支持通过 `AbortSignal` 干净中止。

## 非目标与范围边界

- **不删除任何非空项目目录：** 只要项目目录子树内存在任意文件、符号链接、FIFO、socket 或元数据文件（如 `.jsonl` 转录、`meta.json`、`extract-cursor.json`、`session-transcript-cursor-key`、`*.runtime.json`、`workflows/*.json`），一律不删除。清理非空转录或元数据需要显式用户命令与保留策略，不在本次范围内。
- **不反向解析目录 slug：** `sanitizeCwd()` 是有损且非单射编码；清理逻辑绝不解析目录名去猜测源工作区路径。
- **不对 `/tmp` 前缀做区别对待：** 用户的真实工作区也可能位于 `/tmp/...` 下。所有项目目录按统一规则评估，不按路径前缀区分。
- **不在 `usageHistoryService` 中按目录 `mtime` 剪枝：** 在 POSIX 文件系统上，向已有 `.jsonl` 转录文件追加写入只会更新文件自身的 `mtime`，不会更新父目录 `chats/` 的 `mtime`。按目录 `mtime` 跳过非空项目目录会静默漏掉被恢复续写的历史会话用量。

## 方案设计

### 1. 核心空项目目录回收器（`packages/core/src/services/project-dir-cleanup.ts`）

在 `packages/core/src/config/storage.ts` 中新增 `Storage.getProjectsDir()`，并在 `packages/core/src/services/project-dir-cleanup.ts` 中提供 `cleanupEmptyProjectDirs(options)`（通过 `@qwen-code/qwen-code-core/services/project-dir-cleanup.js` 及 core 包入口导出）。

安全性与有界性不变量：

- **严格零文件约束：** 只有当 `projectsDir` 下某顶层目录的整个子树全部由真实目录构成（不存在任何普通文件、符号链接、FIFO、socket 或未知条目类型）时，才允许回收。
- **全子树 `mtime` 年龄检查与硬性保护下限：** 空子树中的每一个目录（包括 `<projectDir>` 本身及所有嵌套空子目录）都必须满足 `lstat.mtimeMs < effectiveCutoffMs`。默认保留窗口为 `DEFAULT_EMPTY_PROJECT_DIR_MAX_AGE_MS = 24 * 60 * 60 * 1000`（24 小时），且 `effectiveCutoffMs` 始终被钳制在不晚于 `now - MIN_EMPTY_PROJECT_DIR_AGE_MS`（`1 小时`），确保即使调用方传入更晚的截止时间也不会误扫刚初始化的会话目录。
- **活跃会话与工作区保护：**
  - `excludeProjectDirs` 保护显式传入的项目目录路径（同时兼容 `<projectsDir>/<slug>/chats` 等嵌套路径，并在存在时结合 `path.resolve` 与 `fs.realpath` 归一）。
  - `excludeProjectRoots` 同时保护 `sanitizeCwd(root)` 与 `getProjectKey(root)`（及其可解析的 `realpath` 变体）。
  - 当 `excludeLiveSessions` 启用时（默认 `true`），通过 `listLiveSessions()` 读取活跃会话并排除对应的 `sanitizeCwd(cwd)` 与 `getProjectKey(cwd)`，避免干扰活跃会话的 `fs.watch` 句柄与缓存的 `chatsDirEnsured` 状态。
- **仅使用自底向上的原子 `rmdir`：** 删除路径绝不调用 `fs.unlink` 或 `fs.rm({ recursive: true })`。先按最深子目录优先的顺序逐级调用 `fs.rmdir()`，最后移除 `<projectDir>`。如果扫描与删除之间有并发写入方新建了文件或子目录，内核会原子返回 `ENOTEMPTY`/`EEXIST`/`EBUSY`，清理立即中止该项目的删除且零数据丢失。
- **符号链接安全：** 全程使用 `dirent.isDirectory()` 与 `fs.lstat()`；遇到符号链接一律视为非空目录，绝不跟随、绝不删除。
- **有界遍历：** 限制 `MAX_SUBTREE_DEPTH = 4`、`MAX_SUBTREE_DIRS = 32` 与 `SWEEP_CONCURRENCY = 20`，通过 `fs.opendir()` 读取顶层条目（设置可选 `maxEntries` 时提前停止）并在执行任何 `rmdir` 之前关闭目录句柄，避免在目录迭代期间并发修改目录。返回 `{ scanned, removed, skipped, errors, completed }`，仅在未中止、未触发 `maxEntries` 上限且 `errors === 0` 时 `completed` 才为 `true`。

### 2. `~/.qwen/tmp` 空哈希目录回收与字节统计（`packages/core/src/utils/toolResultCleanup.ts`）

扩展 `cleanupOldToolResults(globalTempDir, maxAgeMs, options?)`：

- 在 `CleanupResult` 中新增 `dirsRemoved: number`，与既有 `filesDeleted`、`bytesFreed`、`errors` 一并统计，并在产生清理时同时记录 `bytesFreed` 与 `dirsRemoved`。
- 对非法 `maxAgeMs`（`!Number.isFinite(maxAgeMs) || maxAgeMs < 0`）执行 fail-closed 直接返回。
- 在删除过期文件**之前**先通过 `lstat` 记录 `<hash>/` 与 `<hash>/tool-results/` 的年龄，确保本轮因删除过期文件而变空的旧目录即使父目录 `mtime` 被刷新也能在同轮被回收，同时未超过 `maxAgeMs` 的新目录绝不被删除。
- 仅对空的 `tool-results/` 与 64 位小写十六进制 SHA-256 目录（`/^[0-9a-f]{64}$/`）尝试原子 `fs.rmdir()`，完整保留非哈希目录（`clipboard`、`gh-pr-watch`、`session-writer-locks` 等）以及匹配可选 `options.excludeProjectTempDir` 的目录。
- 绝不跟随指向外部的符号链接 `tool-results/` 目录。

### 3. 后台 Housekeeping 集成（`packages/cli/src/services/housekeeping/scheduler.ts`）

在 `packages/cli/src/services/housekeeping/scheduler.ts` 的串行 `runHousekeeping` 管道中接入 `empty-projects-cleanup`：

- 通过 `runThrottledOnce` 按 `projectsDir` 维度每 24 小时最多执行一次，节流标记文件位于 `Storage.getGlobalQwenDir()` 下，命名为 `.empty-projects-cleanup-<sha256-16>`。
- 将该标记纳入 `getFirstPassDelay()` 追赶检测列表，使已有积压的主机在启动后 60 秒即可触发首次清理，而不必等待 10 分钟。
- 截止时间取 `new Date(Math.max(cutoffDate.getTime(), Date.now() - DEFAULT_EMPTY_PROJECT_DIR_MAX_AGE_MS))`：默认 `cleanupPeriodDays = 30` 时回收超过 24 小时的零文件空目录，而 `cleanupPeriodDays = 0` 时钳制为 1 小时。
- 自动排除当前会话的 `storage.getProjectDir()`、`projectRoot` / `workingDir` 以及所有活跃会话。当 `!result.completed` 时返回 `false`，不写入节流标记以便下次继续。

## 风险与缓解措施

| 风险                                                                     | 缓解措施                                                                                                                          |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| TOCTOU 竞态：扫描判空后、删除前有会话写入新文件                          | 删除全程仅调用自底向上 `fs.rmdir()`；任何新文件都会使内核原子返回 `ENOTEMPTY`/`EEXIST` 并立即放弃该目录。                         |
| 误删活跃会话正在监听（`fs.watch` / `chatsDirEnsured`）的空 `chats/` 目录 | 同时排除当前会话目录/根路径与 `session-registry` 中全部活跃会话，并强制执行 ≥ 1 小时（默认 24 小时）全子树 `mtime` 下限。         |
| 符号链接越界逃逸出 `projects/` 或 `tmp/`                                 | 所有条目均经 `dirent.isDirectory()` 与 `fs.lstat()` 核验；符号链接一律按非空处理，不跟随也不删除。                                |
| 误删 `~/.qwen/tmp/` 下的非项目目录                                       | 仅允许对匹配 `/^[0-9a-f]{64}$/` 的哈希目录尝试空目录 `rmdir`。                                                                    |
| 面对万级目录时阻塞事件循环或耗尽文件描述符                               | 异步有界并发池（`SWEEP_CONCURRENCY = 20`）、`rmdir` 前关闭 `fs.opendir()` 句柄、可选 `maxEntries` 单轮上限与 `AbortSignal` 支持。 |

## 验证计划与验收标准

- `packages/core/src/services/project-dir-cleanup.test.ts` 覆盖：空目录与嵌套空子目录（`chats/`、`workflows/`、`chats/archive/`）回收、对 `/tmp` 与非 `/tmp` 名称一视同仁、含任意文件/隐藏文件/元数据/符号链接/近期子目录/超深目录树/显式排除目录/排除工作区根/活跃会话目录时的完整保留、1 小时硬下限钳制、非法日期或 `maxEntries` 的 fail-closed、`maxEntries` 分批（`completed: false`）、`AbortSignal` 中止，以及并发 `ENOTEMPTY` 竞态安全。
- `packages/core/src/utils/toolResultCleanup.test.ts` 覆盖：`bytesFreed` 与 `dirsRemoved` 统计、回收既有过期空哈希目录与本轮清空的哈希目录、保留近期哈希目录、保留含 `checkpoints`/`shell_history`/未过期文件的非空哈希目录、保留非哈希目录（`clipboard`/`gh-pr-watch`）、`excludeProjectTempDir`、符号链接安全以及非法 `maxAgeMs`。
- `packages/core/src/config/storage.test.ts` 补充 `Storage.getProjectsDir()` 单测。
- `packages/cli/src/services/housekeeping/scheduler.test.ts` 覆盖空项目目录后台清理执行、当前项目保护、按运行目录独立节流、追赶延迟触发，以及 `cleanupPeriodDays = 0` 与默认配置行为。
- 在隔离临时 `QWEN_HOME`/`QWEN_RUNTIME_DIR` 中完成端到端实测验证，确认空项目目录与空临时哈希目录被安全回收，非空项目目录与释放字节统计完好无损。
