# PR 冲突处理事件与执行流水线改进设计（C1–C5）

[English](pr-conflict-event-pipeline-improvements.md) | [简体中文](pr-conflict-event-pipeline-improvements.zh-CN.md)

## 状态

已在集成分支 `feat/conflict-c1-c5-integrated`（PR #21946）完成实现，并已同步 `origin/main`。

## 问题背景

对本机 4170 Daemon Web Shell 一次真实 PR 冲突处理事件（会话 `67aa096f`、PR `#21894`、`qwen serve 0.31.0`）的端到端实测复盘暴露出五处叠加瓶颈：

1. **新建 worktree 默认基线陈旧**：`POST /session` 未传 `baseRef` 时直接以主工作区本地 `HEAD`（落后 `origin/main` 404 commits 的旧 `main`）创建 worktree，`WorktreeStandbyPool` 也按同一旧 `HEAD` 预热，导致新建 PR 一提交即处于 `CONFLICTING` 状态。
2. **冲突提示词四处分裂且缺少预检与浅克隆护栏**：`PrSuggestions.tsx`/`pr-messages.ts`、`inbox/plan.ts`、`autofix-central-driver.ts` 与手动派发入口各自维护泛化提示词，缺少 `baseRefName`、`headRefName`、冲突文件清单、落后提交数与 `--diff-filter=U` 约束。仓库存在浅克隆双边界 + `blob:none` 部分克隆时，`git merge origin/main` 直接报 `fatal: refusing to merge unrelated histories`（exit 128），消耗 4 轮排查；合入 404 commits 后 `git status --short` 吐出 3,588 行（248 KB）噪声，而实际冲突仅 2 个文件。
3. **冲突事件感知延迟近 10 分钟**：`PATCH /session/:id/metadata` 绑定新 PR 后未触发按需单 PR 刷新，且首轮定时扫遇到 GitHub 异步返回 `mergeable: UNKNOWN` 时未安排短退避复查，总计等待两轮 5 分钟周期（实测延迟 9 分 37 秒）。
4. **长会话切便宜模型触发手动 PR 修复缺少预压缩**：329K tokens 长会话切模型后首步 KV cache 0 命中耗时 57.3 秒，前 11 步累计消耗 3.74M prompt tokens；`autofix-round-precompress.ts` 仅覆盖中央自动修复路径，未覆盖 Web Shell 手动 PR 动作。
5. **提示词语言错位与胶囊条信息/反馈不足**：Web Shell 界面语言为 `en` 而输出语言设为 `"中文"` 时，`PrSuggestionBar` 向全中文会话注入英文 prompt；点击前看不到冲突规模摘要（`2 文件 · 落后 404` / `浅克隆`），派发后也缺少短时乐观处理态。

## 目标与范围边界

### 目标

- **C1（Worktree 默认基线新鲜度）**：在满足严格安全不变量时将干净的默认分支 worktree 自动升级至本地远端跟踪默认分支（`origin/HEAD` → `origin/main` → `origin/master`），并保持 standby 池基线同步，绝不丢弃任何本地未提交改动或未推送提交。
- **C2（统一冲突提示词与浅克隆感知预检）**：提供零 GitHub API 的 `git merge-tree` 预检并显式识别 `shallow_unrelated_histories` 与 `partialCloneFilter`；通过 workspace 作用域只读路由 `GET /workspaces/:workspace/git/conflict-preflight` 暴露；统一 Inbox、Central Driver 与 Web Shell `PrSuggestions` 的冲突提示词并注入执行护栏。
- **C3（PR 绑定快速首刷与 `unknown` 短退避复查）**：在绑定新 PR 后触发防抖单点首刷，并对 `mergeable === 'unknown'` 的 open PR 执行有界短退避重试（`20s → 60s`，单 head 最多 2 次），不缩短全局 5 分钟轮询周期。
- **C4（手动 PR 动作前 fail-open 预压缩）**：仅在 `PrSuggestions` 详情面板直接提交前复用 fail-open 预压缩（热缓存保守阈值 `0.85` 叠加 `128K` 剩余空间护栏、封顶 `0.90`，跨模型切换冷缓存阈值 `0.30`，5 分钟会话冷却，30s 超时并尽力取消 daemon 压缩 turn）；`PrSuggestionBar` 填草稿保持同步零副作用；压缩与等待派发期间在 `ComposerStatusStack` 展示带**跳过压缩，立即发送**与**取消**按钮的两阶段状态条；用户取消或人工介入时彻底撤销待发任务，并在 SDK 补齐 `compactSession` 类型化封装。
- **C5（输出语言对齐与冲突条摘要/乐观态）**：将 UI 展示语言与发给模型的 prompt 语言解耦（`resolvePrPromptLanguage`），在 `PrSuggestionBar` 单行紧凑展示冲突摘要（`2 文件 · 落后 404` / `浅克隆`），并提供随 `observedAt` 前进或冲突消失自动复位的乐观处理态。

### 非目标

- 严禁以 `git merge --allow-unrelated-histories` 兜底浅克隆无共同祖先错误。
- 严禁把全量 `git status` 或全量 diff 注入冲突 prompt。
- 严禁缩短全局 `session-pr-refresh` 定时扫间隔（保护多会话共享的 5,000/h GitHub REST core 配额）。
- 不强制改切用户所选模型，也不在解决冲突流程中自动合并 PR。

## 方案与设计决策

### C1：Worktree 默认基线新鲜度（`packages/serve/src/routes/session/worktree-default-base.ts`）

- `inspectWorktreeBaseFreshness(workspaceCwd)` 仅用本地 git 探测（`--no-optional-locks`、`NO_EXEC_CONFIG`、在环境净化之后强制 `GIT_NO_LAZY_FETCH=1`、5s 超时、fail-open）解析 `refs/remotes/origin/HEAD`（依次回退 `origin/main`、`origin/master`），计算 `behindCount` / `aheadCount`，并识别 `isShallow` / `unrelatedHistories`。旧版 Git（< 2.45）下的部分/promisor 克隆保持本地 HEAD fail-open，不执行可能读对象的保鲜探测（仍通过安全的 shallow 文件探测报告 `isShallow`）。
- `resolveDefaultWorktreeBase(args)` **仅在同时满足四条安全不变量** 时升级至 `remoteDefaultCommit`（并置 `carryDirtyState: false`）：
  1. 调用方未显式传 `worktree.baseRef` 与 `worktree.branch`。
  2. 主工作区位于默认分支（`refs/heads/<default>`）、分离检出本地默认分支顶端，或分离检出远端默认分支第一父链上不早于本地默认分支的提交。仅因侧分支已合入不足以升级。
  3. 主工作区干净（`git status --porcelain --untracked-files=normal` 为空）且索引未上锁。
  4. `HEAD` 是远端默认分支的严格祖先（`aheadCount === 0 && behindCount > 0` 且非 `unrelatedHistories`）。
- 会话分别记录原始本地分支、HEAD 和 `worktreeBase`，交还时以用户离开时的本地检出为准判断本地是否移动。
- `WorktreeStandbyPool` 的 `warm()` / `warmForWorkspace()` 支持可选 `baseCommit`，并在 `claim` 成功后沿用该目标基线补货，避免按旧本地 `HEAD` 持续预热导致 miss。

### C2：浅克隆感知预检与统一冲突提示词

- **Core 预检（`packages/core/src/utils/git-conflict-preflight.ts`）** 通过 `isSafeGitBaseRef` 校验引用后，执行 `git merge-tree --write-tree --name-only --no-messages -z <baseSha> <headSha>`。默认最多列出 30 个文件，并返回 `behindCount`、`aheadCount`、`isShallow`、`partialCloneFilter`，以及已解析远端跟踪 ref 的 `baseRef` 标签与 `baseRefRemoteName`。`GIT_NO_LAZY_FETCH=1` 在 Git >= 2.45 上禁止按需下载 blob；旧版 Git 的部分/promisor 克隆会在读取对象前 fail-closed 返回 `git_too_old`。缺少 promisor 对象时返回 `unavailable` 和 `missing_objects`，浅克隆缺少共同祖先时返回 `shallow_unrelated_histories`。`merge-tree` 路径按原始 stdout 严格 UTF-8 解析，非法路径字节 fail-closed。
- 预检通过 `GIT_CONFIG_COUNT/KEY_n/VALUE_n` 将仓库自定义的 `merge.<name>.driver` 命令中和为 `false`（包括空名称及含 `=` 的名称）；不再覆盖 `merge.default`，因为它只是驱动名而非命令。预检保留 `merge.renormalize`，使 Git 仍可执行内置的文本和换行符归一化。若 `merge-tree` 退出码为 1 且中和过任何自定义合并驱动，预检先解析冲突文件并对它们运行 `git check-attr -z merge`；仅当某个冲突路径确实解析到被中和的驱动（显式指定，或在 `merge` 属性未指定时由 `merge.default` 指定）时，才返回 `unavailable`（`error`）而不是伪造冲突；未选中被禁用驱动的真实冲突仍正常上报。它清空自定义的 `filter.*.clean`、`smudge` 和 `process` 命令，并仅在本次调用中将相应过滤器设为必需。如果 Git 需要被禁用的过滤器，直接合并原始内容可能漏报或误报冲突。此时预检返回 `unavailable` 和 `filter_unavailable`。无关过滤器不影响预检。含换行符的配置值通过 `git config --null --get-regexp` 的 NUL 定界输出读取，避免一个值伪造出额外条目。
- **共享提示词生成器（`packages/core/src/utils/pr-conflict-prompt.ts`）**：零 Node 依赖的 6 语言（`en` / `zh-CN` / `zh-TW` / `ru` / `ar` / `ja`）结构化模板，注入分支名、落后提交数、有界冲突文件清单、安全浅克隆 deepen 恢复步骤（**明令禁止 `--allow-unrelated-histories`**）、`git diff --name-only --diff-filter=U` 护栏、删除/重命名符号新增引用复核、受影响范围验证、推后回读 `mergeable` 与禁止自动合并。被 `inbox/plan.ts`、`autofix-central-driver.ts` 复用，并由 `packages/web-shell/client/components/status-actions/pr-messages.ts` 在无 Node 依赖的浏览器端直接复用 core 的六语言文案（状态栏特有顺序保留在本地）。
- **Daemon 只读路由（`packages/serve/src/routes/workspace-git-conflict-preflight.ts`）**：`GET /workspaces/:workspace/git/conflict-preflight`（`selected-runtime` 归属，严格校验 workspace 信任与 generation，绝不回落 primary runtime）。传 `sessionId` 时通过共享归属校验函数验证受控 worktree（containment + `git-common-dir` + marker + `gitdir` 反向指针，允许硬链接发布的 sidecar/marker 窗口），失败 fail-closed 返回 `400 invalid_session_worktree`。
- **SDK 与 Web Shell 贯通**：在 `WorkspaceDaemonClient` 暴露 `getGitConflictPreflight`（`packages/sdk-typescript/src/daemon/git-conflict-preflight.ts`），经 `pr-suggestion-runtime.ts`（`createWorkspaceConflictPreflightFetcher`）在 `App.tsx` 接入 `usePrSuggestions`（fail-open）。fetcher 按 PR 目标仓库匹配 Git remote 并探测 `refs/remotes/<remote>/<base>`；两端提示词只使用已解析 remote 的基线 ref，无法识别时不假设 `origin/<base>`，而是要求模型先核实 PR 目标仓库与基线。已知 PR 头提交时，检出提交必须匹配；不匹配或文件列表损坏时保留原始 PR 提示和操作，但不展示本地推测信息。状态栏预检结果按观察时间失效，旧基线摘要不会跨新观察保留；状态栏预检首次失败后采用有界指数退避（最多 3 次，2s、4s）重试，且预检目标跟随实际可见（未被忽略）的胶囊条 PR。remote 匹配忽略显式 SSH 端口，并通过 daemon 的 `effectiveFetchUrl` 解析 `url.*.insteadOf` 别名。浅克隆 deepen 提示使用已解析的基线 remote 与分支（含 `origin/release/2.0` 这类带斜杠分支，通过 `baseRefRemoteName` 传递；本地分支绝不冒充 `remote/branch`），并将加深拆成两条命令：先 `git fetch --deepen=1000 <remote> <base>` 加深基线，再 `git fetch --deepen=1000 <head-remote> <head>` 从 PR 源分支所在 remote 加深源分支（如 `git fetch --deepen=1000 <remote> <base> && git fetch --deepen=1000 <head-remote> <head>`），其中 `<head-remote>` 须替换为托管 PR 源分支的 Git remote；提示词会说明全部占位符（`<remote>`、`<base-branch>`、`<head-remote>`、`<head-branch>`、`<base-ref>`）的替换规则。这样 fork PR 的源分支不在基线 remote 上或本地源分支没有 upstream 时命令也不会失败；进度命令只插值经校验、符合分支形态且 shell 安全的 ref token。Central autofix 仅在检出提交与事件 head SHA 一致时才信任预检提示（支持 7–64 位十六进制；事件缺少 head SHA 时 fail-closed），并优先使用事件中的源分支名。Web Shell 手动派发路径复用同一套感知预检的提示词构建器：`EventInboxPrActions` 通过 workspace 作用域 fetcher 探测预检，将冲突文件、落后提交数与已解析基线 ref 带入提示词，在无害的观察刷新间保留已缓存预检（缓存键不含 `observedAt`），失败探测会在下次观察或发送时重试，并仅在 PR 目标、基/源分支或冲突前提变化或视图卸载时中止在途发送；Overview 批量冲突预设仅在候选 PR 已知 head SHA 时探测预检（`resolveOverviewBatchConflictPrompt` / `promptForCandidate`），透传取消信号，并跳过没有打开且自有 PR 的卡片（含仅 closed/merged、无 PR 以及仅 review/verify 绑定的卡片；该归属门禁仅对冲突预设生效，其他预设仍可派发这些卡片）。只有携带已校验 `baseRefRemoteName`（或自描述 `refs/remotes/` ref）的预检结果才视为已解析远端基线；本地 `refs/heads` 或 `origin/...` 分支标签会回退为要求核实 PR 目标仓库，且 `resolveBaseRef` 优先匹配 `refs/remotes/` 分支而非同名本地分支。冲突文件名与 `partialCloneFilter` 在插入提示词前会清洗并受字符/格式约束，同时保留合法空格与 sparse filter 路径。

### C3：PR 绑定快速首刷与 `unknown` 短退避复查（`packages/serve/src/server/session-pr-fast-refresh.ts`）

- `SessionPrFastRefreshScheduler` 在 `PATCH /session/:id/metadata` 与 `PATCH /workspaces/:workspace/session/:id/metadata` 持久化新绑定 PR 后调度一次防抖单 PR 刷新（`bindDelayMs = 6_000`）。
- 当单点刷新或周期观测返回 open PR 且 `mergeable === 'unknown'` 时，按 `[20_000, 60_000]` ms（每 `(workspace, sessionId, prNumber, headSha)` 最多 2 次）短退避复查；受 LRU 容量上限（`maxTrackedKeys = 512`）、generation/draining 守卫、并发去重及 `.unref()` 定时器保护，`dispose()` / `stopWatch()` 统一回收。
- 错误/限流响应不重试且不消耗 unknown 重试预算；快速刷新仅对 trusted runtime 生效（与周期扫一致）；`session-pr-refresh.ts` 拆分 `tickRunning` 与 `running`，避免快速刷新撞车时吞掉整轮周期扫；周期观测得到明确状态（非 `unknown` 或 PR 已关闭/合并）时取消仍在等待的短退避重试。

### C4：手动 PR 动作前 fail-open 预压缩（`packages/web-shell/client/utils/pr-action-precompress.ts`）

- `shouldPrecompressBeforePrAction` 将显式阈值覆盖钳制在 `[0.2, 0.95]`；未显式覆盖时热缓存默认采用 `0.85` 叠加 `128K` 剩余 token 护栏（`min(0.90, max(0.85, 1 - 128_000 / contextWindow))`），避免大窗口热缓存（如 1M 窗口下 789K / 仍余 211K）被过早驱逐。跨模型切换冷缓存仍保留 `>= 0.30` 触发（1M 窗口下 329K 会话约 0.33 触发），并遵守 5 分钟同会话冷却与空闲检查。`buildPrSuggestionPrecompressInput` 仅在 `autofixPr.autoCompressBeforeRound` 开启为 `true` 时读取 `autofixPr.autoCompressContextRatio`，避免后台 schema 默认值（`0.65`）静默压低手动操作阈值。
- `runPrActionPrecompress` 内置 30s 超时与严格 fail-open（超时、异常或客户端不支持均不阻断后续 PR 修复派发），超时时通过 `cancelSession`（`resolveDaemonPrActionCancelSession` 绑定 `client.cancel(sessionId, undefined, { cancelReason: 'interrupted' })`）尽力取消 daemon 侧残留的 `/compress` turn；若 `client.prompt('/compress')` 返回 `{ stopReason: 'cancelled' }`（用户点击停止或直接打断），则返回 `status: 'cancelled'` 且不记冷却，不再幽灵补发后续修复；已中止信号不会启动压缩。
- 鉴于 `POST /session/:id/compact` 仅用于离线 `.jsonl` 转录无损压缩（在线会话返回 `409`），在线上下文压缩默认走 `client.prompt('/compress')`，同时在 SDK 补齐类型化 `compactSession`（`packages/sdk-typescript/src/daemon/session-compact.ts`）。
- `App.tsx` 通过 `buildPrSuggestionPrecompressInput` 仅将预压缩接入 `PrSuggestions` 的**直接提交路径**（`prDetails`）；`PrSuggestionBar` 填草稿（`onFill`）保持同步零副作用，绝不触发 `/compress`。未命中预压缩阈值时直接同步提交，不进入异步队列。
- 预压缩运行及压缩后等待派发期间，`PrPrecompressStatusStrip` 挂载在 `ComposerStatusStack` 内（即使 `session.hasActivePrompt` 导致 `PrSuggestionBar` 隐藏仍持续可见），向用户说明上下文占用原因与后续目标动作，并提供**跳过压缩，立即发送**（调用 `cancelSession` 中止 `/compress` 并在空闲后立即派发）与**取消**（调用 `cancelSession` 并丢弃挂起任务）。`/compress` 运行时禁用同一会话中的其他 PR 操作，并设置 `suppressInputHistory: true`。
- 用户显式取消（状态条**取消**、daemon 返回 `stopReason: 'cancelled'`）、用户介入（`userIntervened`，如排队发送新消息）、切换会话、卸载或会话失效（归档/PR 不可读）都会中止预压缩并清空待发队列，不幽灵补发也不误弹恢复框；仅在会话目标仍活跃且无人工介入时因 `options.precompress` 临时移除而中止，才会经同一校验路径重新排队。
- 每次发送或重试前，Web Shell 都会检查最新绑定，确认 PR 仍处于打开状态，且仓库、源提交和基线分支均未变化。解决冲突的请求还要求冲突仍然存在。若目标变化，编辑器会显示尚未发送的提示词，用户可编辑后手动填入输入框，系统不会自动发送。同一冲突提交仅刷新观察时间时，仍然只发送一次。
- 输入框暂时禁止提交时，系统等待恢复，不启动计时器。提交被拒绝后采用有限次数的退避重试，随后等待新的 PR 观察结果或就绪状态变化。宿主延迟接收时，系统等待其提交回调。

### C5：Prompt 输出语言对齐与冲突条摘要/乐观态

- `resolvePrPromptLanguage`（`pr-prompt-language.ts`）从 workspace 设置读取有效 `general.outputLanguage`（以 Core `OUTPUT_LANGUAGE_TABLE` 为单一来源，支持 `.UTF-8` / `@euro` 等本地化后缀及简繁脚本，跳过 `"auto"`，并忽略畸形/非数组设置项）并在未配置时回退 UI `language`；`StatusTail` 将 `promptLanguage` 透传至 `usePrSuggestions`，保持 UI 标签按界面语言展示而模型指令与模板编辑器默认草稿按输出语言生成。`EventInboxPrActions` 与 Overview 批量冲突预设同样按 workspace 解析输出语言（Inbox 在发送时做有界设置重载，失败时 fail-open 回退 UI 语言），因此英文 UI + 中文输出配置下，胶囊条、Inbox 与批量总览路径的冲突提示词均输出中文。
- `PrSuggestionBar` 新增可选单行紧凑 `conflictSummary`（`tabular-nums`、`truncate`，零新增纵向占屏）与 `resolvingConflict` 乐观处理态，由 `usePrConflictOptimisticState` 管理（5 分钟 TTL，随 `observedAt` 前进或冲突消失自动复位；预压缩完成后的延迟派发按最新匹配的 `observedAt` 重新锚定）。窄屏下 Analyze 折叠进溢出菜单时，冲突处理期间菜单触发器仍保持可达，使 Analyze 继续可执行，同时非 Analyze 的填充、直接操作与编辑菜单项在冲突处理期间仍保持禁用。

## 约束与风险

- **文件行数棘轮**：`session.ts`、`DaemonClient.ts`、`App.tsx` 均超过 5,000 行（`+30` 行硬限）。所有新逻辑均抽至独立 `kebab-case.ts` 模块，超大文件净增全部远低于 `+30` 行。
- **浏览器端包隔离**：`packages/web-shell/client` 不得导入 `@qwen-code/qwen-code-core` 的 Node-only 模块。
- **Workspace 信任与归属边界**：`GET /workspaces/:workspace/git/conflict-preflight` 与 `POST /workspaces/:workspace/session/:id/compact` 严格遵循 trusted runtime 校验，绝不回落 primary runtime。
- **GitHub API 配额保护**：快速刷新仅针对新绑定 / `unknown` 的单个 PR，每 head 最多 2 次复查且遇限流即停。

## 验证计划与验收标准

1. **单元与跨片联调测试**：覆盖 `packages/core`、`packages/sdk-typescript`、`packages/serve`、`packages/web-shell` 全部 C1–C5 用例及新增联调测试（`PrSuggestions.integrated.test.tsx`、`pr-suggestion-runtime.test.ts`）。
2. **真实 Git 行为验证**：在真实临时仓库验证多文件 `merge-tree` 冲突预检、真实浅克隆断链（`shallow_unrelated_histories`）识别，以及干净/脏工作区/领先提交下的 worktree 基线升级不变量。
3. **构建、类型与静态门禁**：顺依赖链完成构建（`core` → `acp-bridge` → `sdk-typescript` → `cli` → `serve` → `web-shell`）、`tsc --noEmit`、`sdk-typescript` `typecheck:public-surface`、`scripts/ts-file-size-ratchet.mjs --base origin/main`、Oxlint、ESLint、Prettier 全部 0 错。
4. **核心运行态指标目标**：
   - 干净新建默认 worktree 相对 `origin/main` 落后数：`0`（原 `404`）。
   - PR 绑定到冲突事件出现延迟：`≤ 30–60s`（原 `9m 37s`）。
   - 触发冲突修复到读取首个冲突文件前置耗时：`≤ 1–2` 轮（原 `8` 轮 / `3m 28s`）。
   - 长会话手动 PR 修复上下文：仅在直接提交且超阈值（热缓存 `0.85` 叠加 `128K` 护栏封顶 `0.90` / 切模型 `0.30`）时自动 fail-open 预压缩，附带可跳过/可取消状态条，胶囊条填草稿零副作用。
   - 输出语言一致性：英文 UI + 中文输出配置下，冲突 prompt 稳定输出中文结构化指令。
