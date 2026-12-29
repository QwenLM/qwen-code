# `/autofix-pr` 性能优化 — 切片 2：消除双倍子进程冷启动与串行 I/O 延迟

[English Version](2026-12-13-autofix-pr-slice2-latency.md)

**状态：** 已实现  
**日期：** 2026-12-13  
**关联文档：** [Autofix PR 命令设计](2026-10-21-autofix-pr-command.zh-CN.md)、[Worktree 根存储](2026-10-29-autofix-pr-worktree-rooted-storage.zh-CN.md)、[原地协作模式（In-Place）](2026-10-30-autofix-pr-in-place-copilot.zh-CN.md)

## 概述

在 `/autofix-pr` 轮询与修复链路中，存在三处显著的延迟放大器：

1. **`autofix_pr` 工具层每次权限检查触发双倍 Node CLI 冷启动：** 在非 YOLO / 非 PLAN 模式下，`AutofixPrInvocation.getDefaultPermission()` 调用 `stillPrepared()` 以及 `checkUnattendedWatch()` 调用 `listedWatches()` 时，每次都会额外冷启动一个完整的 `qwen autofix-pr status <pr> --no-work` Node 子进程（约 300–500 ms），随后才启动真正执行命令的第二个 Node 子进程；对 `sync` / `push` 还会每次额外串行 spawn 2 次 `git` 检查 `core.hooksPath`。
2. **`prepare.ts` 中的串行 `gh` 调用：** `prepare`（新建 worktree、`--in-place` 以及 resume）串行执行 `gh pr view`、`gh repo view` 与 `currentUser()`（`gh api user`），叠加多次进程启动和网络往返。
3. **`ci-log.ts` 的全量分页与串行日志下载：** `ci-log` 每次都会先 `gh api --paginate repos/<repo>/actions/runs/<runId>/jobs?per_page=30` 全量分页拉取整个 workflow run 的所有 jobs（大仓单个 run 可能上百个 job），再通过 `execFileSync` 逐个串行下载失败 job 日志。

切片 2 在严格维持所有 fail-closed 安全不变量与完全向后兼容的前提下，消除这三处冗余子进程与串行 I/O 延迟。

## 目标

- 在进程内直接校验 watch 状态文件与外部 git 信任锚点（新增 `packages/core/src/tools/autofix-pr-watch-check.ts`），彻底移除 `stillPrepared()` 和 `checkUnattendedWatch()` 的额外 `qwen autofix-pr status <pr> --no-work` Node CLI 冷启动。
- 为 `hooksMayRunPrCode(worktree)` 增加基于环境变量、`.git` 与 git 配置文件 `lstat` 指纹及短时 TTL 的配置解析缓存，同时对 hooks 目录与 4 个钩子文件始终实时检查，变更即时生效且 fail-closed。
- 将 `prepare.ts` 的只读查询（`pr view`、`repo view`、`api user`）合并为单次 `gh api graphql` 调用（覆盖 fresh、`--in-place` 与 resume 三条路径），继续遵循 `REVIEW_IDENTITY_ENV` 优先语义，并在 PR 作者与当前 viewer 一致（大小写不敏感）时跳过 REST collaborator 权限查询。
- 在 `snapshot.ts` 的 GitHub Actions `ci_failed` 事件中暴露 `jobId`（`CheckRun.databaseId`），为 `ci-log.ts` 与 `autofix_pr` 工具新增可选 `--job-ids` / `job_ids` 直拉能力（缺省时 100% 回退现有 `runs/<runId>/jobs` 分页逻辑），并将失败 job 日志下载改为有限并发异步执行（`CI_LOG_CONCURRENCY = 4`）。

## 非目标

- 不改变显式 `command: "status"` 的执行逻辑（用户或 skill 显式调用 `status` 仍走 CLI 子进程以获取完整状态字段）。
- 不放宽任何权限规则、信任边界或自动放行策略。
- 不越界处理其他优化切片（例如 daemon 轮询或 snapshot GraphQL 重构）。

## 详细设计

### 1. 进程内 Watch 状态校验与 Hooks 配置缓存

新增模块：`packages/core/src/tools/autofix-pr-watch-check.ts`，由 `packages/core/src/tools/autofix-pr.ts` 消费。

#### `inspectConfirmedWatch(config, prepared, signal, options)`

替代 `stillPrepared()` 与 `checkUnattendedWatch()` 中的 `listedWatches()`，逐条严格对齐 `status.ts`、`state.ts` 与 `worktree.ts` 的 fail-closed 语义：

1. **取消与克隆目录核对：** 若 `signal.aborted` 或 `canonicalWorktreePath(config.getTargetDir()) !== canonicalWorktreePath(prepared.targetDir)`，立即失败返回。
2. **受信任扫描根（Vouched Scan Roots）：** 在净化后的 git 环境下（剔除 `GIT_DIR`、`GIT_CONFIG_*`、`GIT_SSH*`、`XDG_CONFIG_HOME` 等重定向/配置注入变量）执行 `git -C <targetDir> worktree list --porcelain -z`（旧版 git 回退 `--porcelain`），过滤嵌套在任意 `.qwen/tmp` 下的根，并校验非主 worktree 的 `.git` 双向指针均指向主 clone 的公共 `worktrees/` 目录。
3. **防符号链接状态定位与读取：** 检查 `redirectedAncestor(statePath, root) === null`（拒绝任意软链 `.qwen`、`.qwen/tmp` 或 state 文件），按与 `status.ts` 相同的活 worktree 优先级选定根目录。以 `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` 打开状态文件并校验 `fstatSync(fd).isFile()` 与 16 MiB 上限，防止符号链接穿越或 FIFO 阻塞。
4. **归属与字段核对：** 解析 JSON 并强制校验 `version === 1`、`prNumber` 一致、不区分大小写的 `owner/repo`、规范化后的 `host`（若已记录）、`sessionId === config.getSessionId()`、`preparedAt` 一致、`ended === null`、`inPlace` 一致，以及 `forUnattended` 拒绝 in-place watch；校验 `actualWorktreePath` 为真实存在的非软链目录、无重定向祖先，且与 `state.worktreePath`、`prepared.worktree` 一致。
5. **外部信任锚点与 git 目录信任校验：** 在 `QWEN_AUTOFIX_ANCHOR_DIR`（默认 `~/.qwen/autofix-anchors`）按规范化 repo slug 与 `cloneRoot` 的 SHA-256 前缀定位锚点文件。**先规范化配置的存储根**（`realpathSync.native`）：它是用户自己的布局——dotfiles 管理的 `~/.qwen`、被移到另一卷的存储——CLI 的 `readAnchor` 本就穿过它读取；若拒绝它就成了**永久拒绝**，而「重跑 prepare」的补救又写回同一条软链。祖先检查随后从存储内部起步，仍要求 `redirectedAncestor(anchorFile, resolvedStoreRoot) === null`，因此根以下被换成软链的 slug 目录或锚点文件依旧拒绝。读取使用 `O_NOFOLLOW | O_NONBLOCK` 并验证 `sameRepository(anchor, state)`；随后在净化环境下运行 `git -C <trustRoot> rev-parse --git-common-dir`，执行 `.git` 校验（in-place 走 `untrustedCheckoutGit`，linked worktree 走 `untrustedGitfile`）与嵌套子模块递归检查（`git ls-files --stage -z`，最大深度 8，严格 UTF-8 解码，要求每个已检出子模块的 `.git` 普通文件指向 `resolvedCommon` 严格内部）。
6. **默认 fail-closed：** 任意 I/O 异常、JSON 解析失败、锚点缺失、符号链接或 git 校验失败均返回 `{ ok: false, reason }`，在 `stillPrepared()` 中映射为 `watch:unconfirmed`，在 `checkUnattendedWatch()` 中直接拒绝。
7. **两种拒绝口径：** 锚点缺失、不可读、不可解析、指向别的仓库，或其 `trustRoot` 已无法解析，都属**克隆未确认**，沿用 CLI `trustAnchor()` 的可执行提示（「重跑 `qwen autofix-pr prepare <n>`」）；只有 worktree／子模块的 `.git` 确实被 PR 树控制时才报「遭篡改」。清空锚点目录或换了 `HOME` 不得被读成篡改。

#### `hooksMayRunPrCode(worktree, signal)`

- **与它所放行的命令使用同一套环境。** `push`/`sync` 跑在 `networkGitEnv()` 下，因此本探测也构造 `sanitizedGitEnv()` 再加回 `USER_TRANSPORT_ENV`（`GIT_SSH_COMMAND`、`GIT_SSH`、`GIT_ASKPASS`、`GIT_PROXY_COMMAND`、`GIT_CONFIG_GLOBAL`、`XDG_CONFIG_HOME`）与 `GIT_TERMINAL_PROMPT=0`，随后删除已废弃的 `GIT_CONFIG`——`git config` 会遵从该文件，而 `git push` 解析钩子时不看它。若原样透传 `process.env`，导出的 `GIT_DIR` 会让它去**另一个仓库**解析 `core.hooksPath`，从而对「PR 自己写了 `pre-push`」的 worktree 回答「无 PR 钩子」。
- 缓存未命中时，并行执行 `git -C <worktree> rev-parse --git-dir --git-common-dir` 与 `git -C <worktree> config --show-origin --null --get core.hooksPath`（冷路径耗时直接减半）。
- **签名先于它所担保的探测采集。** 先对 `.git` 与由文件系统推导（`localGitDirs`）的配置候选取 `lstat`；探测返回后，只有当 git 自己给出的 `gitDir`/`commonDir`/来源文件全部被这份前置快照覆盖、且每个签名都未变化时才写入缓存。若改为事后采集，就会把「写入后的签名」与「写入前的答案」配成一对，并在整个 TTL 内维持该答案。
- 按规范化 worktree 路径缓存 `(hooksDir, configured)`（最多 64 条、10 s TTL），且**仅在同时满足以下条件时才写入缓存**：
  - 生效环境中未设置 `GIT_CONFIG`、`GIT_CONFIG_COUNT` 或 `GIT_CONFIG_PARAMETERS`；
  - 配置来源为空或 `file:`（非 `command line:` / `blob:` / `stdin:`）；
  - `.git` 与所有候选 git 配置文件（`<commonDir>/config`、`<gitDir>/config.worktree`、来源文件、global/XDG 配置、系统配置）均为非软链普通文件（或 `ENOENT`）、大小 ≤ 256 KiB 且不含 `[include]` / `[includeIf]` 段。
- 命中校验检查 TTL、环境变量指纹、`.git` 的 `lstat` 指纹（`dev:ino:size:mtimeMs:ctimeMs`）以及所有受监控配置文件的 `lstat` 指纹。由于 `git config` 采用锁文件 + 原子 rename 更新，配置改动会立即失效。
- **每次调用均实时检查钩子目录：** 即使命中缓存，仍会实时判断已配置的 `hooksDir`（或软链形态的默认 `hooksDir`）是否解析到 `worktree` 内部，并实时对 4 个 `PUSH_SYNC_HOOKS`（`pre-push`、`post-checkout`、`post-merge`、`reference-transaction`）执行 `statSync`（遇到非 `ENOENT`/`ENOTDIR` 错误一律 fail-closed 返回 `true`）。增删钩子文件即时可见且 0 次 git spawn。

### 2. `prepare.ts` 合并单次 GraphQL 查询

- 从 `packages/cli/src/commands/review/lib/gh.ts` 导出 `configuredReviewIdentity()`。
- 在 `runInPlacePrepare` 与 `runPrepare`（fresh 与 resume 路径）中，用单次 `gh api graphql` 调用（`fetchPrepareContext` 用于完整 prepare，`fetchResumeContext` 用于 resume 最小字段集）替代原本串行的 `gh pr view` + `gh repo view` + `currentUser()`。
- 若设置了 `REVIEW_IDENTITY_ENV`，GraphQL 查询省略 `viewer { login }` 字段（避免 GitHub Actions 下只读 `GITHUB_TOKEN` 查询 `viewer` 报 403 / integration 错误），直接使用配置身份。
- 响应若包含非空 `errors` 或缺失 `repository` / `pullRequest` / `viewer`，一律 fail-closed 抛错且不落盘任何分支、worktree、状态文件或锚点。真实 `gh api graphql` 会把该信封打到 stdout **并以 1 退出**，因此也从抛出错误的 stdout 中解析诊断；非零退出但不带信封时保留原始错误。
- `eligibilityError()`（head 仓库 owner）、`authorCanPush()`（PR 作者）与 `isOwnReply()`（本 watch 自己的回复）**三处**都做大小写不敏感比较，避免混合大小写的 viewer 把自己的回复读成他人的，作者与当前用户一致时免去 REST collaborator 权限查询。只折叠后者会在 GitHub 返回大小写不同的登录名时，把用户自己的 fork 误判为「不允许维护者编辑」而拒绝。

### 3. `ci-log.ts` 按 `job_ids` 直拉与有限并发异步下载

- **Snapshot 暴露 `jobId`：** `packages/cli/src/commands/autofix-pr/snapshot.ts` 在 `ci_failed` 事件中，当 `runId !== null` 且 `CheckRun.databaseId` 为正安全整数时附加 `jobId: ctx.databaseId`。
- **工具与 CLI 契约：**
  - `AutofixPrParams`（`packages/core/src/tools/autofix-pr.ts`）新增可选 `job_ids?: number[]`（仅允许 `command: 'ci-log'`，校验正安全整数数组，按**去重后**的 100 个上限判定——与 CLI 去重后再比较的口径一致——随后去重保序并序列化为 `--job-ids=<csv>`）。
  - `ciLogCommand`（`packages/cli/src/commands/autofix-pr/ci-log.ts`）新增 `--job-ids`，由 `parseJobIdsOption()` 严格校验（`/^[1-9]\d*$/`、安全正整数、去重保序、上限 100）。
  - 空的 `--job-ids=` 表示「没有 id」，不是畸形列表：与省略该 flag 完全一样地回退；非空列表内部夹带空 token 仍然拒绝。
  - 未传 `--job-ids` 或为空时，`runCiLog` 完全回退到现有 `repos/${repo}/actions/runs/${runId}/jobs?per_page=30` 分页逻辑，保持 100% 向后兼容。
  - 传入 `--job-ids` 时跳过 `runs/<runId>/jobs` 全量分页，从本轮同 `headSha` 与同 `runId` 的 `autofix-pr-<pr>-snapshot.json` 还原 check 名称，直接拉取受信任 `owner/repo` 下的 `repos/${repo}/actions/jobs/${id}/logs`。整段快照读取——`isRegularFile`、`readRegularFile` 与形状校验——都在同一个「只作参考」的 `try` 内：检查与打开之间被换成 FIFO/软链或变得不可读，只损失名称（回退 `job-<id>`），绝不损失本轮日志。
  - skill 只传自身事件 `runId` 与该次调用一致的 id，最多 100 个不同 id，且**仅当该 run 的每个 `ci_failed` 事件都带 `jobId`** 时才传。`--job-ids` 会替换整个 run 的列举，因此只要有一个缺 id 的失败，就会静默丢掉那个检查的日志；id 更多、或任一事件缺 id 时，省略 `--job-ids`，交给没有该上限的列举流程读取整个 run。
- **有限并发与预算控制：**
  - 在 `packages/cli/src/commands/review/lib/gh.ts` 新增异步 `ghAsync(args, { timeoutMs })`，基于 `execFile` 实现与 `gh()` 一致的瞬态 5xx 重试并严守截止时间预算。
  - `runCiLog` 改为 `async`（`withRefusals` 原生支持 `await`），以 `CI_LOG_CONCURRENCY = 4` 并发下载失败 job 日志。
  - 每个 worker 下载完即刻调用 `tailJob()` 截断以控制峰值内存，并按原始索引槽位写回以保证输出顺序稳定；每个 worker 严守 `CI_LOG_BUDGET_MS` 预算，遇到 404/HTTP 错误或空/全空白日志（如运行中未完成 job）写入 `log unavailable: ...` 而不影响其他 job。

## 子进程与接口调用次数对比

| 热点路径                                                                                    | 改前（main）                                                         | 改后（切片 2）                                                       |
| ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `autofix_pr` 权限检查（`snapshot` / `ci-log` / `reply` / `rerun` / `schedule` / `cleanup`） | 1 次完整 `qwen autofix-pr status` Node CLI 冷启动（含内部 git 扫描） | **0** 次 Node CLI 冷启动（进程内 fs + 锚点 + git 校验）              |
| `autofix_pr` 权限检查（`sync` / `push`，hooks 缓存命中）                                    | 1 次 Node CLI 冷启动 + 2 次串行 `git` spawn                          | **0** 次 Node CLI 冷启动 + **0** 次 `git` spawn（仅实时 `statSync`） |
| `checkUnattendedWatch` / 后台修复启动复验                                                   | 1 次完整 `qwen autofix-pr status` Node CLI 冷启动                    | **0** 次 Node CLI 冷启动                                             |
| `prepare`（fresh / `--in-place`，本人 PR）                                                  | 4 次 `gh`（`auth status` + `pr view` + `repo view` + `api user`）    | **2** 次 `gh`（`auth status` + 1 次 `api graphql`）                  |
| `prepare`（resume，本人 PR）                                                                | 3 次 `gh`（`auth status` + `pr view` + `api user`）                  | **2** 次 `gh`（`auth status` + 1 次精简 `api graphql`）              |
| `ci-log`（`N` 个失败 job + `--job-ids`）                                                    | `ceil(totalJobs / 30)` 次分页 + `N` 次串行 `gh`                      | **0** 次列表分页 + `N` 次 `gh`（并发度 `min(4, N)`）                 |

## 安全不变量保障

- 所有符号链接防护（`O_NOFOLLOW`、`O_NONBLOCK`、`redirectedAncestor`）与外部信任锚点校验（`QWEN_AUTOFIX_ANCHOR_DIR`、`sameRepository`、`untrustedGitfile`、`untrustedCheckoutGit`、`untrustedSubmodules`）在进程内 100% 对齐且遇到任何不确定情况一律 fail-closed。
- `hooksMayRunPrCode()` 在检测到 `[include]`/`[includeIf]`、`GIT_CONFIG`/`GIT_CONFIG_COUNT`/`GIT_CONFIG_PARAMETERS` 或软链配置时自动禁用缓存，且每次调用始终实时检查钩子文件。
- `--job-ids` 仅接受正安全整数（上限 100），且仅请求当前受信任 `owner/repo` 的 `actions/jobs/${id}/logs`。
- `prepare.ts` 遇到任何 GraphQL `errors` 均 fail-closed 抛错，不落盘任何本地分支、worktree、状态文件或信任锚点。

## 验证与实测结果

以下证据测于本分支已合入 `main`（切片 1 已落地）之后；上游新增用例会顶掉这些计数，换基线后请重跑而不是直接引用。

- 单元测试与集成测试：core 侧 `autofix-pr` 工具、进程内 watch 门禁、内置 skill 与 tool-surface-budget 四个套件 **278 / 278 通过**；`packages/cli/src/commands/autofix-pr/` 全部套件加 `packages/cli/src/commands/review/lib/gh.test.ts` 共 **27 个文件、786 通过、1 项既有 skip、0 失败**。
- 测试布局：新增套件放在同目录 sibling —— `autofix-pr-watch-check.test.ts`、`prepare.graphql.test.ts`、`watch-state-roundtrip.test.ts` —— 共享 `autofix-pr.test-helpers.ts`，因此 `node .github/scripts/check-test-file-size.mjs` 无需 `large-test-approved` 旁路即通过。往返套件用真实 CLI 的 `writeState`/`writeAnchor` 喂给 core 读取器，单侧字段改名会直接失败，而不是让所有 watch 静默变成 `unconfirmed`。
- 本地实测（基于构建产物 dist）：`status <pr> --no-work` 子进程冷启动平均 `867.11 ms` vs 进程内 `inspectConfirmedWatch` 平均 `40.66 ms`（**21.3x 加速**）；`hooksMayRunPrCode` 冷启动 `14.50 ms` vs 缓存命中 `0.21 ms`（**0 次 git spawn**）。
- 变异见证：11 条定向臂——hooks 闸门原样透传 `process.env`、签名改到探测之后、锚点缺失报成篡改、去重前判上限、eligibility 精确大小写、非零退出不做诊断、快照读取移出参考块、去掉单次超时、删掉一个查询字段、链接 gitfile 不校验、状态字段改名——每条都能让对应用例变红，并逐字节还原。 早先的 `.qwen/tmp` 软链、信任锚点、串行下载、忽略 GraphQL 错误四臂同样仍能击杀。
- 如实披露的冗余：对 in-place 输入，`.git` 信任分支被克隆身份检查（`git worktree list` → 状态发现 → 锚点）遮蔽。该结论由探针实测得出，因此 in-place 用例钉住的是这些更早的守卫，不对被遮蔽的分支声称覆盖。
- 全仓 `npm run build`、`npm run typecheck`、ESLint、Prettier 与 `scripts/ts-file-size-ratchet.mjs` 全部通过；`node .github/scripts/check-test-file-size.mjs` 亦通过（red 桶为空）。
