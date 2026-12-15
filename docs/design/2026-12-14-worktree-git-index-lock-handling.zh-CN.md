# Worktree Git Index 锁处理与无锁脏状态捕获

[English](2026-12-14-worktree-git-index-lock-handling.md) | [简体中文](2026-12-14-worktree-git-index-lock-handling.zh-CN.md)

**状态**：提案（对应 Issue `#20546`）  
**日期**：2026-12-14

## 1. 问题陈述

当工作区仓库存在 `.git/index.lock` 文件时，创建 worktree 会话（携带 `worktree` 的 `POST /session`、切往 `worktree` 的 `POST /session/:id/worktree-handoff`、或携带 `worktree` 的 `POST /session/:id/branch`）会失败并返回无类型的 HTTP `500`（`code: 'worktree_create_failed'`）。

这带来四个运维与体验问题：

1. **工作区静默卡死**：一次被打断的 git 操作留下的 0 字节残留 `.git/index.lock`，会导致该工作区后续每一次 worktree 创建请求无限期返回 HTTP `500`。在 `#20546` 的现场记录中，连续两次 `POST /session` 各自耗时 `4,089 ms` 与 `3,204 ms` 检出完整 worktree，在 `captureDirtyState()` 失败后删除 worktree，再返回 HTTP `500`。
2. **未区分活锁与残留锁**：被运行中 git 进程持有的 `.git/index.lock` 应等待并重试；无持有者的遗留锁需要用户确认无 git 进程后删除该锁文件。当前两者都返回同一个无类型 `500`。
3. **宿主机路径泄漏与 UI 反馈缺失**：当前 `500` 直接透传 git 原始 stderr（`Unable to create '<absolute-path>/.git/index.lock': File exists`），违背了 `packages/cli/src/serve/routes/workspace-git-branches.ts` 建立的路径脱敏纪律。用户在 Web Shell 中只看到笼统的技术报错，无法获知具体阻塞文件及恢复步骤。
4. **正常路径下不必要的锁竞争**：`captureDirtyState()` 直接对源 checkout 的 `.git/index` 执行 `git stash create`。在现代 git 版本（本机实测 git `2.54.0`）上，即使传入 `--no-optional-locks`，`git stash create` 仍会获取 `.git/index.lock`。同一脏工作区上的并发 worktree 建会话请求会互相争抢锁，且一旦 daemon 子进程被中断，还可能在用户源仓库留下残留 `.git/index.lock`。

## 2. 现状分析

- `packages/core/src/services/gitWorktreeService.ts`：
  - `createUserWorktree()` 先执行 `git worktree add`、配置 hooks 与符号链接，之后才在 `carryDirtyState === true` 时调用 `captureDirtyState()`。
  - `captureDirtyState()` 使用 `carryApplyErrorDetection` 执行 `git stash create`。失败时通过 `git ls-files -u` 检测未合并索引并设置 `unmergedIndex`。
  - 当 `dirtyState.unmergedIndex` 为真时，`createUserWorktree()` 返回 `{ success: false, code: 'worktree_merge_in_progress', error }`。
  - 对于其余抓取失败（包括活跃或残留的 `.git/index.lock`），`createUserWorktree()` 仅返回无类型的 `{ success: false, error }` 拒绝。
- `packages/cli/src/serve/routes/session.ts`：
  - 三条 worktree 创建路由（`POST /session`、`POST /session/:id/worktree-handoff`、`POST /session/:id/branch`）将 `invalid_worktree_root` 映射为 `400`，将 `worktree_merge_in_progress` 映射为 `409`，其余无类型失败均回落到 `500`（`worktree_create_failed`）。
- `packages/web-shell/client/`：
  - `daemon/session/actions.ts`（`dispatchActionError`）仅识别 `session_limit_exceeded`、`system_overloaded` 和 `acp_child_capacity_exhausted`，worktree 锁失败落入通用 `daemon.<op>.failed` 通知。
  - `App.tsx` 直接把原始通知文案显示为 toast，没有面向用户的多语言可操作指引。

## 3. 目标与非目标

### 目标

1. **无锁时消除锁竞争**：当源仓库不存在 `index.lock` 时，在 `captureDirtyState()` 中使用源索引的私有临时副本（`GIT_INDEX_FILE` + `-c core.splitIndex=false`）执行 `git stash create`。
2. **源仓库已上锁时快速失败**：在 `carryDirtyState === true` 时，于 `git worktree add` 之前探测源 checkout 的 `index.lock`，避免浪费数秒全量检出后再回滚删除。同时在 `captureDirtyState()` 的 `catch` 分支保留锁分类，兜底竞争窗口（TOCTOU）及静默非零退出（例如 git `2.39.5`）。
3. **保守区分活锁与残留锁**：仅当全部保守检查均成立时才将锁判定为 `stale: true`；对不确定、刚创建、非空、被持有或已消散的锁统一判为 `stale: false`。
4. **返回有类型且脱敏的 HTTP `409` 响应**：在全部三条 worktree 创建路由上统一返回 `code: 'worktree_git_locked'` 及 `{ error, code, stale, lockPath, ageMs? }`，响应体仅暴露相对仓库的安全 `lockPath`（如 `.git/index.lock`），绝对路径仅记录于服务端日志。
5. **在 Web Shell 呈现多语言可操作提示**：在全部五种 Web Shell 语言（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）中清晰区分活锁（“等待完成后重试”）与残留锁（“确认无 git 进程后删除锁文件并重试”）。

### 非目标

1. **不自动删除 `.git/index.lock`**：daemon 绝不自动删除用户的 `.git/index.lock`。Git 锁文件不记录持有者 PID，外部工具、IDE、hook、其他 UID 进程或共享存储对端都可能正在持有或写入该锁。返回可操作的 `409` 即可消除静默卡死，同时守住不破坏源仓库索引的安全红线。
2. **不新增用户配置项**：残留锁年龄阈值（`5` 分钟）作为内部保守常量，不暴露为设置项。
3. **不修改 `DaemonClient.ts` 传输方法**：`DaemonHttpError` 已透出 `status` 与解析后的 JSON `body`。

## 4. 方案设计

### 4.1 Core 锁探测与分类模块（`packages/core/src/services/git-index-lock.ts`）

将新增逻辑抽离为独立 `kebab-case.ts` 模块，使超过 5,000 行棘轮上限的 `gitWorktreeService.ts` 保持在净增预算内。

#### 锁路径解析与脱敏

- 通过 `git rev-parse --git-path index` 解析源 checkout 的索引路径（并取 `${indexPath}.lock`，相对 `cwd` 解析）。该方式兼容主仓库、子目录、linked worktree（`.git/worktrees/<name>/index.lock`）和 submodule（`.git/modules/<name>/index.lock`），且不依赖 `--path-format=absolute`（兼容 git `< 2.31`）。
- 同时从 git 报错文本中解析 `Unable to create '<path>': File exists`（当 `<path>` 以 `index.lock` 结尾，兼容 POSIX `/` 与 Windows `\`），确保在 `lstat` 前瞬态消散的锁竞争也能准确分类。
- 生成面向客户端的安全 `lockPath`（`formatSafeGitLockPath`）：
  - 统一分隔符为 `/`；
  - 若路径包含 `/.git/` 段（或以 `.git/` 开头），截取自 `.git/` 起的部分（例如 `.git/index.lock` 或 `.git/worktrees/<name>/index.lock`）；
  - 否则回退为 `index.lock`；展示不带目录前缀的裸文件名时，文案会明确提示完整路径位于 daemon 日志中，避免误导用户前往工作区根目录查找不存在的文件。
  - HTTP 响应绝不暴露宿主机绝对路径前缀；完整路径保存在 `absoluteLockPath` 中，仅供服务端 `daemonLog` 使用。

#### 保守的活锁 vs 残留锁判定

`inspectGitIndexLock()` 依次执行五道门禁：

| 条件                                                                                                                                                                                                                            | 判定（`stale`） | 说明                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| git 报锁错后锁已消散（`ENOENT`）                                                                                                                                                                                                | `false`         | 瞬态竞争；`ageMs: 0`。                                                                                                                                                                                                                                                          |
| 非普通文件（符号链接、目录等）                                                                                                                                                                                                  | `false`         | 绝不建议删除异常文件对象。                                                                                                                                                                                                                                                      |
| `sizeBytes !== 0`                                                                                                                                                                                                               | `false`         | 仅 0 字节锁符合 `#20546` 界定的中断残留特征。                                                                                                                                                                                                                                   |
| `ageMs < 300_000`（5 分钟）或负值时钟回拨（`mtimeMs > now`）                                                                                                                                                                    | `false`         | 快速路径：跳过 `lsof`/`ps` 子进程；未来时间戳将 `ageMs` 夹持为 `0`。                                                                                                                                                                                                            |
| 检测到打开文件句柄（`lsof -F p -- <lockPath>` 退出 `0` 且含 `p<pid>`）                                                                                                                                                          | `false`         | 确证存在活跃持有者（涵盖 libgit2/IDE 等非 git 进程）。                                                                                                                                                                                                                          |
| 检测到相关活跃 git 进程（Linux `/proc/<pid>/{cmdline,environ,cwd}`；macOS/BSD `ps -eo pid=,comm=` + `ps -eo pid=,args=` + `ps -E` + `lsof -a -d cwd`；Windows PowerShell CIM `Win32_Process` `CommandLine` 及 `tasklist` 回退） | `false`         | 排除已知不锁索引的长驻守护进程（`fsmonitor--daemon`、`credential-*`）以及确证操作 `repoTop` 之外独立仓库的 git 进程；遇到 `GIT_DIR`/`GIT_INDEX_FILE`、`--git-dir`、`git worktree`、无法解析的参数或元数据（含 Windows 无 `-C` 或无可读 `CommandLine` 的 `git.exe`）时保守拦截。 |
| 进程探测不可用或失败（无法确证无活跃 git 进程）                                                                                                                                                                                 | `false`         | 保守回落。                                                                                                                                                                                                                                                                      |
| 普通文件、`0` 字节、`ageMs >= 5 分钟`、未检测到打开句柄（`lsof` 确认无句柄或在 Windows/精简容器中不可用），且进程探测确证零相关活跃 git 进程                                                                                    | `true`          | 归类为残留锁。                                                                                                                                                                                                                                                                  |

#### `CreateWorktreeResult` 结构化字段

在 `packages/core/src/services/gitWorktreeService.ts` 扩展 `CreateWorktreeResult`：

```ts
export interface WorktreeGitLockDetails {
  /** 面向客户端的安全相对锁路径（例如 `.git/index.lock`）。 */
  lockPath: string;
  /** 仅供服务端日志使用的绝对路径；路由不得将其写入 HTTP 响应。 */
  absoluteLockPath?: string;
  /** 仅当全部保守检查均确认锁已残留时为 true。 */
  stale: boolean;
  /** 探测时的锁龄（毫秒），可用时返回。 */
  ageMs?: number;
}
```

在 `CreateWorktreeResult` 增加 `gitLock?: WorktreeGitLockDetails`。返回 `code: 'worktree_git_locked'` 时填充 `gitLock`，并将 `error` 设为脱敏且可操作的提示文案：

- 活锁（`stale: false`）：
  `Git index lock (<lockPath>) is currently held by another git operation. Wait for it to finish, then try again.`
- 残留锁（`stale: true`）：
  `Git index lock (<locator>, <age> old) appears to be stale and is blocking worktree creation. Verify no git process or other tool is using it, remove the lock file, and try again.`（当 `<lockPath>` 含目录前缀时 `<locator>` 为 `<lockPath>`，为裸文件名时为 `index.lock (see daemon log for full path)`）。

### 4.2 无锁脏状态捕获与快速失败（`packages/core/src/services/gitWorktreeService.ts`）

1. **`git worktree add` 之前预检**（仅当 `options?.carryDirtyState === true`）：
   - 对脏状态来源 checkout（`options.dirtyStateSource ?? this.sourceRepoPath`）调用 `probeExistingGitIndexLock()`。
   - 当不存在 `index.lock` 时，仅执行一次 `lstat()`（`ENOENT`），耗时 `< 1 ms`（当 `dirtyStateSource` 等于 `this.sourceRepoPath` 时复用已查得的 `rawGitDir`）。
   - 当存在 `index.lock` 时，先执行只读无锁的 `git ls-files -u` 检查，确保合并/变基冲突仍优先返回 `worktree_merge_in_progress`；否则直接返回 `{ success: false, code: 'worktree_git_locked', gitLock, error }`，不再创建并回滚删除 worktree。
   - 关于干净工作区的刻意取舍：当 `carryDirtyState === true` 时，只要源仓库存在 `index.lock` 即快速拒绝（即便工作区看似干净），因为活跃写入期间读取替换前的旧索引无法证明不存在待暂存改动，且不同 git 版本（如 `2.39.5` 与 `2.54.0`）行为不一致。`carryDirtyState: false` 的普通建 worktree、子会话与恢复路径不受源 `index.lock` 阻塞。
2. **`captureDirtyState()` 使用临时 `GIT_INDEX_FILE` 副本**：
   - 当源 `index` 为普通文件、体积不超过 `MAX_TEMP_INDEX_COPY_BYTES`（`64 MiB`）且源 `index.lock` 不存在时：
     - 将源 `index` 拷贝到私有 `fs.mkdtemp` 目录下的临时文件（`COPYFILE_EXCL`）。
     - 拷贝完成后再次 `lstat(sourceIndexLockPath)`；若并发写入者在拷贝窗口内获取了锁，则中止捕获并返回锁信息，避免基于竞争中的索引快照建 worktree。
     - 通过 `simpleGit` 传入 `config: ['core.splitIndex=false']`、`allowConfig: ['core.splitIndex']`、`allowEnvironment: ['GIT_INDEX_FILE']` 及 `.env({ ...gitEnv(), GIT_INDEX_FILE: tempIndex })` 执行 `git stash create`。
     - 在 `finally` 中删除临时目录。
   - 传入 `-c core.splitIndex=false` 可防止在启用 `core.splitIndex` 的仓库中向源 `$GIT_DIR` 写入孤儿 `sharedindex.*` 文件（已在 git `2.54.0` 实测验证）。
   - 若无法解析源索引路径、源索引非普通文件、超过 `MAX_TEMP_INDEX_COPY_BYTES`（`64 MiB`）或拷贝失败（以及 mock `simpleGit` 的单元测试），则回退至对源索引直接执行原有的 `captureGit.stash(['create'])` 路径。
3. **`catch` 路径锁分类兜底**：
   - 只要 `captureError !== null` 即优先检查 `git ls-files -u` 保持 `worktree_merge_in_progress` 优先级；仅当 `unmergedIndex` 为假且 `gitLock` 为空时，再调用 `classifyGitIndexLockFailure(sourceRepoPath, captureError)` 兜底 TOCTOU 竞争与静默非零退出。

### 4.3 Serve 路由映射（`packages/cli/src/serve/routes/session-worktree-create-error.ts`）

抽取公共辅助函数 `sendTypedWorktreeCreateError()`，收口 `packages/cli/src/serve/routes/session.ts` 中三处重复的 `invalid_worktree_root` / `worktree_merge_in_progress` 映射分支：

- `POST /session`
- `POST /session/:id/worktree-handoff`（附带 `sessionId`）
- `POST /session/:id/branch`

`code === 'worktree_git_locked'` 的响应契约：

- HTTP 状态码：`409 Conflict`
- JSON 响应体：
  ```json
  {
    "error": "Git index lock (.git/index.lock, 45h old) appears to be stale and is blocking worktree creation. Verify no git process is running, remove the lock file, and try again.",
    "code": "worktree_git_locked",
    "stale": true,
    "lockPath": ".git/index.lock",
    "ageMs": 162000000
  }
  ```
  （`POST /session/:id/worktree-handoff` 响应附带 `sessionId`，与 `worktree_merge_in_progress` 及 `invalid_worktree_root` 保持一致。）
- 服务端日志（`daemonLog?.warn`）：记录 `route`、`workspaceCwd`、`slug`、`code`、`stale`、`lockPath: absoluteLockPath ?? lockPath` 与 `ageMs`。
- `packages/cli/src/serve/routes/session.ts` 净行数减少。

### 4.4 Web Shell UI 呈现

- `packages/web-shell/client/daemon/session/httpErrors.ts`：新增 `getWorktreeGitLockedError(error)`，从 `409` `DaemonHttpError`（`code === 'worktree_git_locked'`）提取 `{ stale, lockPath, ageMs? }`。
- `packages/web-shell/client/daemon/session/types.ts`：为 `DaemonSessionNotice` 增加可选 `gitLock` 元数据。
- `packages/web-shell/client/daemon/session/actions.ts`：在 `dispatchActionError()` 中统一调用 `buildWorktreeGitLockedNoticeOverride(error)`，使 `createSession`、`branchSession`、`handoffWorktree` 三条路径均发出 `code: 'worktree_git_locked'`、`gitLock` 及 `severity: gitLock.stale ? 'error' : 'warning'`。
- `packages/web-shell/client/daemon/session/worktree-lock-error.ts`：新增 `buildWorktreeGitLockedNoticeOverride(error)` 与 `formatWorktreeGitLockedMessage(t, gitLock)`，格式化多语言恢复提示与紧凑锁龄（`<1m`、`Nm`、`Nh`、`Nd`）。
- `packages/web-shell/client/App.tsx`：在 notice 转 toast 副作用及 `reportError()` 中调用 `formatWorktreeGitLockedMessage(t, gitLock)`。
- 在独立的仅交互式多语言模块（`packages/web-shell/client/components/dialogs/worktree-lock-messages.ts`，位于 `client/daemon/**` 之外以满足 managed-host 边界守卫，并在 `packages/web-shell/vite.lib.config.ts` 映射 `worktree-lock-messages.transcript-stub.ts` 使离线导出渲染器仅保留空 stub 展开）中定义全部五种语言的文案键，展开至五个 Web Shell 语言包（`i18n.tsx`、`i18n-zh-cn.ts`、`i18n-zh-tw.ts`、`i18n-ru.ts`、`i18n-ar.ts`），并在 `worktree-lock-error.test.ts` 锁定五语言 parity 与 `zh-TW` 繁体字形守卫：
  - `daemon.worktree.gitLockPathInDaemonLog`
  - `daemon.worktree.gitLockedLive`
  - `daemon.worktree.gitLockedStale`
  - `daemon.worktree.gitLockedStaleWithAge`

## 5. 设计决策与权衡

1. **为何不自动删除残留 `.git/index.lock`？**
   与内部 daemon 锁（`autofix-pr` 状态锁、`supervisor.lock`）不同，`.git/index.lock` 由外部用户工具共享且不携带持有者 PID。自动删除存在破坏其他用户、容器或长耗时进程正在写入的索引的风险。保守分类配合可操作的 `409` 既能消除静默卡死，又能确保仓库绝对安全。
2. **为何将临时 `GIT_INDEX_FILE` 与预检及 `catch` 分类结合？**
   预检与 `catch` 分类处理外部工具或先前崩溃遗留的锁；当使用临时 `GIT_INDEX_FILE` 副本路径时（源索引为不超过 `64 MiB` 的普通文件且拷贝成功），并发 `POST /session` 不会争抢 `.git/index.lock`，且 daemon 子进程被终止也不会在用户源仓库留下残留 `.git/index.lock`（无法使用临时副本时的回退路径见 §6）。
3. **为何将进程探测限定在目标仓库（精确 `argv`、`-C` 与进程 `cwd`）？**
   macOS 与并行测试 worker 实测显示，后台 IDE、宿主机 daemon 及其他测试 worker 会在无关仓库并发执行 `git` 命令（既有带 `-C <other-repo>` 也有不带 `-C` 的调用）。Linux 直接读取 NUL 分隔的 `/proc/<pid>/cmdline`、`/proc/<pid>/environ` 与 `/proc/<pid>/cwd`，彻底规避空白切分；macOS/BSD 结合 `ps -eo pid=,comm=`、`ps -eo pid=,args=`、`ps -E` 与 `lsof -a -d cwd`（保留部分 PID 退出时的部分 stdout），正确处理含空格可执行路径并排除无关仓库，同时在遇到 `GIT_DIR`/`GIT_INDEX_FILE`、`--git-dir`、`git worktree`、异常参数或不可读元数据时保守拦截；Windows 优先用 PowerShell CIM `Win32_Process` `CommandLine` 按 `-C` 限定范围，无法限定或不可用时保守回退（含 `tasklist` 兜底）。
4. **为何在 HTTP 响应中脱敏 `lockPath`？**
   延续 `packages/cli/src/serve/routes/workspace-git-branches.ts` 的纪律，避免向远程浏览器客户端暴露宿主机绝对路径前缀，同时 `.git/index.lock` 或 `.git/worktrees/<name>/index.lock` 已足够向用户指明仓库内的确切位置。

## 6. 约束与风险

- **文件体积棘轮（`scripts/ts-file-size-ratchet.mjs`）**：`gitWorktreeService.ts`、`session.ts` 与 `App.tsx` 均超过 5,000 行硬上限（允许净增 `<= +30` 行）。通过抽离 `git-index-lock.ts`、`session-worktree-create-error.ts` 和 `worktree-lock-error.ts` 确保净增极小或为负。
- **静态 `process.env` 守卫（`packages/cli/src/serve/process-env-guard.test.ts`）**：新增 serve 辅助模块不得直接读取 `process.env`。
- **Web Shell 五语言一致与繁体字形检查**：新增 i18n 键须在全部五个语言包齐备，且 `zh-TW` 不得包含仅简体字形。
- **大仓库索引拷贝**：限制复制上限为 `64 MiB`（在约 23,000 文件的 `qwen-code` 仓库中，索引约 `2–3 MiB`，拷贝耗时约 `5 ms`）。超出上限时优雅回退至原生 `stash create`，并继续享有预检与 `catch` 分类保护。

## 7. 验证计划与验收标准

### 单元与集成测试

1. **Core（`git-index-lock.test.ts` + `git-index-lock.integ.test.ts`）**：
   - 路径解析（POSIX、Windows、忽略非 `index.lock` 锁）与路径脱敏（主仓、linked worktree、submodule、剥离宿主机前缀）。
   - 活锁与残留锁分类：新锁（`< 5m`）、未来 mtime、非 0 字节锁、符号链接、打开句柄持有者、同仓活跃 git 进程、无关 `-C <other>` git 进程、忽略 `fsmonitor--daemon`、探测不可用保守回落、锁消散（`ENOENT`）返回 `stale: false`。
   - 真实 git 仓库集成测试：残留 `index.lock` 返回 `worktree_git_locked`（`stale: true`，快速失败且无残留 worktree）；新锁/被持有锁返回 `worktree_git_locked`（`stale: false`）；删除锁后立即恢复成功；并发 `createUserWorktree({ carryDirtyState: true })` 调用无 `.git/index.lock` 冲突。
2. **CLI/Serve（`session-worktree-create-error.test.ts` + 路由测试）**：
   - `POST /session`、`POST /session/:id/worktree-handoff`、`POST /session/:id/branch` 返回 `409` 及 `{ error, code: 'worktree_git_locked', stale, lockPath, ageMs? }`（handoff 附带 `sessionId`），且绝不泄露宿主机绝对路径。
3. **Web Shell（`httpErrors.test.ts`、`worktree-lock-error.test.ts`、`actions.worktree-lock.test.ts`、`App.worktree-lock.test.tsx`、`i18n.test.ts`）**：
   - 结构化错误解析、notice 分发（残留锁 `error`、活锁 `warning`）、`App` 中多语言展示，以及五语言 parity 校验。

### 本机真实 Daemon 端到端实测

在 `.qwen/tmp/` 下的临时 git 仓库启动隔离 `HOME` 的真实 `qwen serve`：

1. 构造 0 字节且 mtime 回拨 `> 5` 分钟的 `.git/index.lock` → 发 `POST /session`（`worktree: {}`）返回 `409`、`code: 'worktree_git_locked'`、`stale: true`、脱敏 `lockPath: '.git/index.lock'`、`ageMs > 0` 及可操作恢复提示。
2. 构造新创建 / 活跃打开句柄持有的 `.git/index.lock` → 发 `POST /session` 返回 `409`、`code: 'worktree_git_locked'`、`stale: false` 及等待重试提示。
3. 删除 `.git/index.lock` → 不重启 daemon 直接重发 `POST /session`，立即返回 `200`。

### 验收标准

- `npm run build`、`npm run typecheck`、`node scripts/ts-file-size-ratchet.mjs`、`process-env-guard.test.ts` 及全部目标 core/cli/web-shell 单元测试通过。
- 既有 dirty-carry、未合并索引（`worktree_merge_in_progress`）与自定义 `worktree.root` 测试零回归。
- 真实 daemon 端到端探针验证 `409`（`stale: true`）、`409`（`stale: false`）与 `200` 恢复。
