# 空项目目录与临时目录回收设计

[English](empty-project-dir-reclamation.md) | [简体中文](empty-project-dir-reclamation.zh-CN.md)

**状态：** 已实现（Issue #19600；由 #19614 合入）

## 问题背景

在长期活跃使用的开发机上，`<runtimeBaseDir>/projects/`（默认 `~/.qwen/projects/`）会无界增长：临时工作区、测试沙箱和已删除的 worktree 会遗留大量底层完全没有文件的空目录壳（例如仅含空 `chats/` 或空 `workflows/` 子目录）。所有遍历 `projects/` 的全局功能（如用量历史重建、`/insight` 以及跨项目运行时状态查询）都会为数千个无效目录承担线性扫描开销。

同样地，`<runtimeBaseDir>/tmp/`（默认 `~/.qwen/tmp/`）也会持续累积空的 64 位 SHA-256 项目哈希目录，原因是 `cleanupOldToolResults` 仅删除 `<hash>/tool-results/` 和 `<hash>/*.output` 中的过期文件，从未移除删除后遗留的空目录。

在触发 issue #19600 的主机上于 2026-12-09 进行的只读统计显示：

- `~/.qwen/projects/` 下共有 `10,461` 个目录，其中 `6,184` 个（`59.1%`）整个子树下**没有任何文件**（`6,137` 个仅含空 `chats/` 目录，`47` 个仅含空 `workflows/` 目录）。
- `~/.qwen/tmp/` 下共有 `663` 个 SHA-256 哈希目录，其中 `546` 个（`82.4%`）完全为空。

## 目标

1. 在零静默数据丢失风险的前提下，安全、确定性地回收 `<runtimeBaseDir>/projects/` 下的空项目目录树。
2. 在 `<runtimeBaseDir>/tmp/` 中回收空的 `tool-results/` 与空的 SHA-256 `<hash>/` 目录，并同时统计 `bytesFreed`（释放字节数）与 `dirsRemoved`（移除目录数）。
3. 将空项目目录回收接入后台 housekeeping 自动执行，不新增用户配置项或 CLI 子命令。当前存在两个触发面：交互式 `startBackgroundHousekeeping` 管道，以及 serve daemon 自身的 housekeeping/cleanup 轮次。
4. 保持每次扫描在并发度、子树深度与单项目子树节点数方面有界。

## 非目标与范围边界

- **触发面（本设计落地后已更新）：** 最初的切片只接入交互式 `startBackgroundHousekeeping` 管道，它受 `config.isInteractive()` 门控（与 `file-history`、`debug-logs`、`subagents` 一致）。此后 daemon 侧的 housekeeping 与 cleanup 已独立落地并调用同样这两个入口，因此仅 serve 主机现已被覆盖：`packages/cli/src/serve/daemon-housekeeping.ts` 调用 `cleanupEmptyProjectDirs()`（传入 `AbortSignal`，使退出能在后续检查或删除之前停止本轮扫描），`packages/cli/src/serve/daemon-cleanup.ts` 调用 `cleanupOldToolResults()`，后者另支持 `dryRun` 预览并用 `completed` 报告枚举失败。这些调用方侧能力归 daemon housekeeping 工作所有，不属本回收设计；此处记录它们以保持范围声明准确。
- **不删除任何非空项目目录：** 只要项目目录子树内存在任意文件、符号链接、FIFO、socket 或元数据文件（如 `.jsonl` 转录、`meta.json`、`extract-cursor.json`、`session-transcript-cursor-key`、`*.runtime.json`、`workflows/*.json`），一律不删除。清理非空转录或元数据需要显式用户命令与保留策略，不在本次范围内。
- **不反向解析目录 slug：** `sanitizeCwd()` 是有损且非单射编码；清理逻辑绝不解析目录名去猜测源工作区路径。
- **不对 `/tmp` 前缀做区别对待：** 用户的真实工作区也可能位于 `/tmp/...` 下。所有项目目录按统一规则评估，不按路径前缀区分。
- **不在 `usageHistoryService` 中按目录 `mtime` 剪枝：** 在 POSIX 文件系统上，向已有 `.jsonl` 转录文件追加写入只会更新文件自身的 `mtime`，不会更新父目录 `chats/` 的 `mtime`。按目录 `mtime` 跳过非空项目目录会静默漏掉被恢复续写的历史会话用量。

## 方案设计

### 1. 核心空项目目录回收器（`packages/core/src/services/project-dir-cleanup.ts`）

在 `packages/core/src/config/storage.ts` 中新增 `Storage.getProjectsDir()`，在 `packages/core/src/utils/errors.ts` 中与 `isNodeError()` 并列提供共享的 `getErrnoCode()`，在 `packages/core/src/utils/fs-safety.ts` 中提供共享的删除守卫 `safeRealpath()` 与 `verifyNoSymlinkAncestors()` 供两个清理模块统一导入，在 `session-registry.ts` 中发布存储锚点 `projectRoot`（`config.storage.getProjectRoot()`）并新增只读 fail-closed 读取函数 `listSessionStorageRoots()`，为 `ChatRecordingService` 补充 `ENOENT` 目录自愈，并在 `packages/core/src/services/project-dir-cleanup.ts` 中提供 `cleanupEmptyProjectDirs(options)`（仅通过 `@qwen-code/qwen-code-core/services/project-dir-cleanup.js` 子路径导出）。

安全性与有界性不变量：

- **严格零文件约束：** 只有当 `projectsDir` 下某顶层目录的整个子树全部由真实目录构成（不存在任何普通文件、符号链接、FIFO、socket 或未知条目类型）时，才允许回收。
- **全子树 `mtime` 年龄检查与硬性保护下限：** 空子树中的每一个目录（包括 `<projectDir>` 本身及所有嵌套空子目录）都必须满足 `lstat.mtimeMs < effectiveCutoffMs`。默认保留窗口为 `DEFAULT_EMPTY_PROJECT_DIR_MAX_AGE_MS = 24 * 60 * 60 * 1000`（24 小时），且 `effectiveCutoffMs` 始终被钳制在不晚于 `now - MIN_EMPTY_PROJECT_DIR_AGE_MS`（`1 小时`），确保即使调用方传入更晚的截止时间也不会误扫刚初始化的会话目录。
- **已注册会话、存储锚点与未注册写入方保护：**
  - `excludeProjectDirs` 保护显式传入的项目目录路径（同时兼容 `<projectsDir>/<slug>/chats` 等嵌套路径，并在存在时结合 `path.resolve` 与 `fs.realpath` 归一）。
  - `excludeProjectRoots` 同时保护 `sanitizeCwd(root)` 与 `getProjectKey(root)`（及其可解析的 `realpath` 变体）。
  - `listSessionStorageRoots()` 以纯只读方式读取 `<QWEN_HOME>/sessions/`（不执行清理），仅跳过已消失的 `missing`（`ENOENT`）记录，排除所有本机活跃会话（含同进程 peer `'own'` 槽位与 worktree 存储锚点 `projectRoot`）以及全部跨 PID namespace 与跨 boot 记录（共享 `$HOME` / 容器场景）对应的 `cwd` 与 `projectRoot`；遇到任意非 `ENOENT` 目录读取错误、单条记录 `read-error`、存在但损坏的 `unreadable` 记录或未知更高版本 schema 时直接**抛错**，使 `cleanupEmptyProjectDirs` 严格 fail-closed（`completed: false` 且零删除）。
  - 对于不会出现在本机注册表中的写入方（headless、关闭跨会话消息的 ACP、尚未完成注册或使用不同运行目录的会话），`ChatRecordingService` 在 `ensureChatsDir()` 中复核 `fs.existsSync(chatsDir)`，并在 `createConversationFile()` 遇到 `ENOENT` 时通过 `fs.mkdirSync(..., { recursive: true })` 重建并重试一次，避免即使旧空 `chats/` 被回收也不会静默丢弃转录。
- **仅使用自底向上的原子 `rmdir`：** 删除路径绝不调用 `fs.unlink` 或 `fs.rm({ recursive: true })`。先按最深子目录优先的顺序逐级调用 `fs.rmdir()`，最后移除 `<projectDir>`。如果扫描与删除之间有并发写入方新建了文件或子目录，内核会原子返回 `ENOTEMPTY`/`EEXIST`/`EBUSY`，清理立即中止该项目的删除且零数据丢失。
- **符号链接安全：** 全程使用 `dirent.isDirectory()` 与 `fs.lstat()`，并在每次 `fs.rmdir()` 前调用 `packages/core/src/utils/fs-safety.ts` 中共享的 `verifyNoSymlinkAncestors()` 逐级重验受管根到目标路径的所有分量（并校核父目录 `realpath` 归属，其语义由 `packages/core/src/utils/paths.ts` 中既有的 `isSubpath()` helper 统一拥有），阻断 `readdir`→`lstat` 以及扫描→`rmdir` 之间的中间路径软链替换。归属检查绝不被静默跳过：受管根无法解析时守卫返回 `'error'`，且当 `safeRealpath(root)` 得到 `undefined` 时两个清理流程都在根级失败关闭（零删除、`completed: false`）。由于 Node.js 未暴露 `unlinkat(AT_REMOVEDIR)`，单次 POSIX `rmdir(path)` 系统调用窗口内的同用户并发替换属于已接受的平台限制（且仅影响空目录）。
- **有界遍历与完成语义：** 限制 `MAX_SUBTREE_DEPTH = 4`（项目根目录深度为 0）、`MAX_SUBTREE_DIRS = 32`（包含项目根目录自身计为 1，最多允许 31 个嵌套子目录）与 `SWEEP_CONCURRENCY = 20`，通过 `fs.opendir()` 读取顶层条目并在执行任何 `rmdir` 之前关闭目录句柄，避免在目录迭代期间并发修改目录。返回 `{ scanned, removed, skipped, errors, completed }`：仅在根级失败（非法 `cutoffDate`、无法读取 `projectsDir` 或会话注册表不可读/schema 过高）时 `completed` 为 `false`，遍历完目录后 `completed` 为 `true`，避免单个持续 `EACCES` 目录永久抑制 24 小时节流标记。

### 2. `~/.qwen/tmp` 空哈希目录回收与字节统计（`packages/core/src/utils/toolResultCleanup.ts`）

扩展 `cleanupOldToolResults(globalTempDir, maxAgeMs)`（daemon 调用方此后新增了携带 `dryRun` 的第三个 `options` 参数，见上文触发面说明）：

- 在 `CleanupResult` 中新增 `dirsRemoved: number`，与既有 `filesDeleted`、`bytesFreed`、`errors` 一并统计，并在产生清理时同时记录 `bytesFreed` 与 `dirsRemoved`。
- 对非法 `maxAgeMs`（`!Number.isFinite(maxAgeMs) || maxAgeMs < 0`）执行 fail-closed 直接返回。
- 在删除过期文件**之前**先通过 `lstat` 记录 `<hash>/` 与 `<hash>/tool-results/` 的年龄，确保本轮因删除过期文件而变空的旧目录即使父目录 `mtime` 被刷新也能在同轮被回收，同时未超过 `maxAgeMs` 的新目录绝不被删除。
- 仅对空的 `tool-results/` 与 64 位小写十六进制 SHA-256 目录（`/^[0-9a-f]{64}$/`）尝试原子 `fs.rmdir()`，完整保留非哈希目录（`clipboard`、`gh-pr-watch`、`session-writer-locks` 等）。各写入方均按需 `mkdir(..., { recursive: true })` 重建 `<hash>/`。
- 绝不跟随指向外部的符号链接 `tool-results/` 目录，并在每次 `fs.rmdir()` 前调用同一个共享 `verifyNoSymlinkAncestors()` 逐级重验 `globalTempDir` 到目标路径的所有分量及父目录 `realpath` 归属。

### 3. 后台 Housekeeping 集成（`packages/cli/src/services/housekeeping/scheduler.ts`）

在 `packages/cli/src/services/housekeeping/scheduler.ts` 的交互式串行 `runHousekeeping` 管道中接入 `empty-projects-cleanup`：

- 本管道仅在交互式会话中运行（`startBackgroundHousekeeping` 受 `config.isInteractive()` 门控，与 `file-history`、`debug-logs`、`subagents` 一致）。非交互覆盖来自上文所述的独立 daemon housekeeping/cleanup 调用方，而非本管道。
- 通过 `runThrottledOnce` 按 `projectsDir` 维度每 24 小时最多执行一次，节流标记文件位于 `Storage.getGlobalQwenDir()` 下，命名为 `.empty-projects-cleanup-<sha256-16>`。
- 将该标记纳入 `getFirstPassDelay()` 追赶检测列表，使已有积压的主机在启动后 60 秒即可触发首次清理，而不必等待 10 分钟。
- 截止时间取 `new Date(Math.max(cutoffDate.getTime(), Date.now() - DEFAULT_EMPTY_PROJECT_DIR_MAX_AGE_MS))`：默认 `cleanupPeriodDays = 30` 时回收超过 24 小时的零文件空目录，而 `cleanupPeriodDays = 0` 时钳制为 1 小时。
- 自动排除当前会话的 `storage.getProjectDir()`、`projectRoot` 与 `workingDir` 以及全部已注册会话存储根。仅在 `!result.completed`（根级失败）时返回 `false`，避免单个目录持续 `EACCES` 导致节流标记永远写不进去。

## 风险与缓解措施

| 风险                                                                                                                        | 缓解措施                                                                                                                                                                                          |
| --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TOCTOU 竞态：扫描判空后、删除前有会话写入新文件                                                                             | 删除全程仅调用自底向上 `fs.rmdir()`；任何新文件都会使内核原子返回 `ENOTEMPTY`/`EEXIST` 并立即放弃该目录。                                                                                         |
| 误删其他已注册会话（含 peer 槽位、worktree 会话或容器/NFS 同宿会话）的空 `chats/` 目录                                      | `listSessionStorageRoots()` 同时排除全部本机活跃会话与跨 `pidNs`/跨 boot 记录的 `cwd` 与 `projectRoot`，并在注册表或任意记录不可读或遇到更高 schema 版本时 fail-closed。                          |
| 未注册会话（headless、关闭跨会话消息的 ACP、注册完成前或独立运行目录）的空 `chats/` 超过 ≥ 1 小时下限（默认 24 小时）被回收 | `ChatRecordingService.ensureChatsDir()` 复核 `fs.existsSync(chatsDir)`，且 `createConversationFile()` 在 `ENOENT` 时 `mkdirSync(..., { recursive: true })` 重建并重试一次，确保转录不会静默失败。 |
| 符号链接越界逃逸出 `projects/` 或 `tmp/`                                                                                    | 所有条目均经 `dirent.isDirectory()` 与 `fs.lstat()` 核验；符号链接（含 `readdir`→`lstat` 替换竞态）一律按非空处理，不跟随也不删除。                                                               |
| 误删 `~/.qwen/tmp/` 下的非项目目录                                                                                          | 仅允许对匹配 `/^[0-9a-f]{64}$/` 的哈希目录尝试空目录 `rmdir`。                                                                                                                                    |
| 面对万级目录时阻塞事件循环、耗尽 fd 或因单条目持续 `EACCES` 反复重扫                                                        | 异步有界并发池（`SWEEP_CONCURRENCY = 20`）、`rmdir` 前关闭 `fs.opendir()` 句柄，且单条目错误不抑制 24 小时节流标记。                                                                              |

## 验证计划与验收标准

- `packages/core/src/services/project-dir-cleanup.test.ts` 覆盖：空目录与嵌套空子目录（`chats/`、`workflows/`、`chats/archive/`）回收、对 `/tmp` 与非 `/tmp` 名称一视同仁、含任意文件/隐藏文件/元数据/符号链接（含 `Dirent`→`lstat` 与扫描→`rmdir` 中间路径软链替换，且分别指向外部目录树与 `projectsDir` 内部的诱饵目录，使软链子句独立于 `realpath` 归属子句被钉住）/近期子目录/超深超宽目录树/显式排除目录/排除工作区根时的完整保留、本机活跃会话 + worktree `projectRoot` + 跨 `pidNs` + 跨 `bootId` 保护、`EACCES`（注册表目录与单条记录 `chmod 000` `read-error`）、损坏 JSON（`unreadable`）与高版本 schema 注册表 fail-closed、1 小时硬下限钳制、非法日期或根路径 fail-closed、单条目 `EACCES` 不阻断本轮完成，以及并发 `ENOTEMPTY` 竞态安全。
- `packages/core/src/services/chatRecordingService.chatsDirRecovery.test.ts` 覆盖 `chats/` 被删后直接调用 `ensureChatsDir()` 的独立恢复、`chatsDirEnsured` 置位后写入消息的自动重建，以及 `createConversationFile` 遇 `ENOENT` 的单次重试。
- `packages/core/src/utils/toolResultCleanup.test.ts` 覆盖：真实写入并整体老化超 24 小时的 `bytesFreed` 与 `dirsRemoved` 统计、回收既有过期空哈希目录、保留近期哈希目录、保留含 `checkpoints/`、`shell_history` 与未过期文件的非空哈希目录、保留非哈希目录（`clipboard`、`gh-pr-watch`）、符号链接安全（含扫描→`rmdir` 中间哈希目录软链替换），以及在含真实过期文件夹具上验证非法 `maxAgeMs`（`NaN`、`-1`）的 fail-closed。
- `packages/core/src/utils/fs-safety.test.ts` 直接覆盖共享守卫：真实嵌套目录与 `..` 前缀合法子目录名判 `ok`；根自身、父级逃逸、根外绝对路径、末段与中间软链、非目录分量、解析后父目录越出解析后受管根判 `unsafe`；`ENOENT` 判 `missing`；非 `ENOENT` 的 `lstat` 失败判 `error`；并覆盖 `safeRealpath` 的解析与失败返回 `undefined`。
- `startInteractiveUI.test.tsx`、`start-opentui-ui.test.tsx`、`acpAgent.test.ts` 与 `config.test.ts` 覆盖 `projectRoot`（`storage.getProjectRoot()`）注册载荷发布。
- `packages/core/src/config/storage.test.ts` 补充 `Storage.getProjectsDir()` 单测。
- `packages/cli/src/services/housekeeping/scheduler.test.ts` 覆盖空项目目录后台清理执行、当前项目与 `projectRoot` 保护、按运行目录独立节流、追赶延迟触发、`cleanupPeriodDays = 0` 与默认配置行为、根级失败跳过写标记，以及单条目 `EACCES` 仍写标记并恢复 10 分钟正常延迟。
- 在隔离临时 `QWEN_HOME`/`QWEN_RUNTIME_DIR` 中完成端到端实测验证，确认空项目目录与空临时哈希目录被安全回收，非空项目目录、已注册会话与释放字节统计完好无损。
