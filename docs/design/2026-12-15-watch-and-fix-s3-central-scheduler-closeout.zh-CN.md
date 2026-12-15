# Watch and Fix 优化 — Slice 3：Daemon 集中式 PR Watch 调度驱动、全局并发闸门与合入后安全收尾

[English](./2026-12-15-watch-and-fix-s3-central-scheduler-closeout.md)

- **状态：** 进行中
- **日期：** 2026-12-15
- **范围：** Web Shell Watch and Fix 优化系列 Slice 3（Daemon 侧集中式调度驱动、全局修复并发闸门、PR 合入后安全收尾引擎以及进程级机群控制 REST 路由）

---

## 1. 问题背景

在高并发本机 Daemon 实测中（多工作区、20–30 个并发 OPEN PR），现有 `/autofix-pr --watch` 机制存在三类结构性瓶颈：

1. **常驻会话钉死与重复轮询：** 每个 `/autofix-pr --watch` 都在对应会话内创建一条每 2 分钟运行的 `durable` cron。`scheduled-task-keepalive` 会把每个受监视会话永久钉死在内存中（无法被 idle reaper 回收），撞上单会话 1 任务硬限制（`session_already_bound`），并与 Daemon 自身已有的批量 GraphQL PR 观察器（`pr-watch-observation.ts` + `pr-watch-drain.ts`）重复消耗 GitHub API 配额。
2. **修复并发无全局上限：** 上游 `main` 推进或 CI 抖动时，几十路 PR 会同时启动重型 TypeScript 构建、Vitest 套件或 Docker 容器，瞬间打爆本机 CPU 与 Linux 默认 `8192` 的 `inotify` 监控上限。
3. **PR 合入后收尾不完整：** PR 转为 `merged` 后当前仅做停止监视清理，既不会重枚举合入前几十秒新落地的未解决评审线程，也不会立即将持久化 PR 绑定状态同步为 `merged`，更不会对干净的专属 linked worktree 执行安全 detach。

---

## 2. 目标与非目标

### 目标

- 新增进程级 **全局修复并发闸门**（`autofix-concurrency-gate.ts`）：支持可配置并发上限（`serve.autofixPr.maxConcurrentRounds`，整数 `1..16`，默认 `2`）、运行中/排队中按 `prKey` 去重合并、全局暂停/恢复开关，以及超时/异常安全的幂等释放。
- 新增 **Daemon 集中式 PR Watch 驱动器**（`autofix-central-driver.ts`），接入既有 `pr-watch-observation` / `pr-watch-drain` 事件流（由 `serve.autofixPr.centralDriver` 控制，默认 `false` 保持保守演进）：
  - 由已配置的集中驱动器观察到的安静 PR 占用 **0 个常驻 ACP 会话**；本切片不移除 `/autofix-pr --watch` 创建的旧版每会话持久化 watch cron（由 Slice 1 & 2 负责），运维同时启用 `centralDriver` 与旧版 cron 时须单独关闭这些 cron。
  - 仅在观察到可操作 PR 变更（`ci_failure`、`merge_conflict`、`head_change`、`review_change`、`state_change`）时申请并发名额、严格校验工作区信任边界与活跃代际、按需唤醒/恢复归属会话（遵守 `wakeDormant`）、幂等投递 autofix 轮次 prompt、在准入落定前将 pending 条目保持为延后状态，并在该轮 turn 结束（或异常/超时）后安全释放名额。
- 新增 **PR 合入后安全收尾引擎**（`autofix-post-merge-closeout.ts`），受 `serve.autofixPr.onMerged`（`'notify_only' | 'safe_closeout'`，默认 `'notify_only'`）控制：
  - 通过 GitHub GraphQL 重枚举未解决 `reviewThreads`（失败时显式记录错误，绝不把枚举失败伪装成 `0`）。
  - 同步更新对应会话 `.pr.json` 中的绑定状态为 `merged`，并刷新工作区会话列表缓存。
  - 仅在 `safe_closeout` 模式且通过全部机械校验确认目标目录为干净的专属 linked worktree（绝不碰脏树、绝不碰主检出、绝不碰基线分支或不匹配分支）时，执行 `git checkout --detach refs/remotes/origin/<base>` 并输出分支清理建议（或在显式开启 `deleteMergedBranch` 时以 OID 钉住的 `git update-ref -d` 单步删除本地分支并复核，并在 `origin` 同名分支仍指向同一 OID 时以 `--force-with-lease` 删除远端分支并复核）。
- 提供与 Slice 4 Web Shell 约定对齐的 **进程级机群控制 REST 路由**（`autofix-pr-fleet.ts`）：
  - `GET /autofix-pr/fleet`
  - `POST /autofix-pr/fleet/pause`
  - `POST /autofix-pr/fleet/resume`

### 非目标

- 不触碰 `/autofix-pr` CLI 命令与技能文件（`packages/cli/src/commands/autofix-pr/**`、`packages/core/src/tools/autofix-pr.ts`、`SKILL.md`），留给 Slice 1 & 2。
- 不触碰 `packages/cli/src/serve/routes/autofix-pr-watches.ts`，避开开放 PR `#20495`。
- 不触碰 `packages/web-shell/**` 及 `SERVE_CAPABILITY_REGISTRY`（`packages/web-shell/client/daemon/chat-capabilities.ts` 对 `ServeFeature` 做了编译期穷举检查），能力声明与 Web Shell UI 消费由 Slice 4 承接。

---

## 3. 配置契约（`serve.autofixPr`）

`serve.autofixPr` 为 **仅限运维/用户作用域（operator-only）** 配置（纳入 `WORKSPACE_RESTRICTED_SETTINGS` 并在 `fast-path-settings.ts` 中忽略工作区层覆盖）。不可信仓库的 `.qwen/settings.json` 绝不允许擅自拉高宿主并发、开启集中式自动修复或启用 worktree detach/删分支。

| 配置项                                | 类型    | 默认值          | 合法范围 / 取值                    | 说明                                                                                                                                                                      |
| ------------------------------------- | ------- | --------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `serve.autofixPr.maxConcurrentRounds` | integer | `2`             | `1..16`                            | 非整数或越界时告警并回退为 `2`。                                                                                                                                          |
| `serve.autofixPr.centralDriver`       | boolean | `false`         | `true \| false`                    | 保守默认关闭；开启后由 Daemon 集中驱动器承接 PR 观察事件并执行有界修复轮次。不移除旧版每会话持久化 watch cron（由 Slice 1 & 2 负责）。                                    |
| `serve.autofixPr.onMerged`            | string  | `'notify_only'` | `'notify_only' \| 'safe_closeout'` | 保守默认仅通知与同步状态（重枚举线程、同步绑定状态并向归属会话投递通知）；`'safe_closeout'` 额外启用干净专属 worktree 的安全 detach。                                     |
| `serve.autofixPr.deleteMergedBranch`  | boolean | `false`         | `true \| false`                    | 仅在 `onMerged === 'safe_closeout'` 时生效；detach 复核通过后按钉住 OID 删除本地已合入分支，并在 `origin` 同名分支仍指向同一 OID 时以 `--force-with-lease` 删除远端分支。 |

Schema 定义抽离在 `packages/cli/src/config/serve-autofix-pr-schema.ts` 并由 `settingsSchema.ts` 引用，以保证 `settingsSchema.ts` 严格满足文件体积棘轮上限。当运维从未提供 `serve.autofixPr` 对象时，`resolveAutofixPrConfig` 返回 `configured: false`，不会构造中央驱动器，因此未配置的 Daemon 不会产生任何新的收尾流量或自主调度。`maxConcurrentRounds` 在生成的 settings schema 中声明为 `integer` 且 `minimum: 1`、`maximum: 16`。

---

## 4. 架构与模块设计

### 4.1 全局修复并发闸门（`packages/cli/src/serve/server/autofix-concurrency-gate.ts`）

- 在 Daemon 进程内维护运行中租约表（`running`）与 FIFO 等待队列（`queued`），统一按规范化 `prKey`（`host/owner/repo#number`）索引。
- **去重合并：** 同一 `prKey` 已在 `running` 或 `queued` 中时原地去重，不重复入队；排队项保留原始 FIFO 位次，同时刷新最新原因与执行回调。
- **暂停 / 恢复：**
  - `pause()` 幂等置 `paused = true`，已运行中的轮次正常跑完并释放，暂停期间不派发任何新排队项。
  - `resume()` 幂等置 `paused = false`，立即按 FIFO 顺序在 `maxConcurrentRounds - running.size` 空余槽位内依次排空等待队列。
- **超时与异常安全释放：** 每条运行租约拥有唯一 `leaseToken` 与 `.unref()` 兜底超时定时器（`leaseTimeoutMs`，默认 30 分钟）。`release()` 严格幂等并校验 token，重复释放或过期回调绝不会误删同名后继租约；同步抛出或异步 reject 均在 `finally` 中释放并触发队列派发。**租约超时权衡：** 若安全租约到期而病态超长轮次仍在运行，名额会被释放并推进等待队列，峰值并发可能短暂超过 `maxConcurrentRounds`、机群快照也会少报该孤儿轮次；过期会经 `onLeaseExpired` 输出到 Daemon stderr 日志。这是有意权衡 —— 名额永久卡死比有界短暂超限更糟。另设独立的 per-`prKey` runner 去重栅栏，在孤儿 runner 自身 `finally` 落定前继续对同一 PR 的请求去重，避免原轮次仍活跃时启动第二个并发轮次。
- **快照（`getSnapshot()`）：** 返回深拷贝快照，直接对应 `GET /autofix-pr/fleet` 契约（`v: 1`、`paused`、`maxConcurrentRounds`、`centralDriverEnabled`、`running[]`、`queued[]`）。

### 4.2 Daemon 集中式 PR Watch 驱动器（`packages/cli/src/serve/server/autofix-central-driver.ts`）

- 通过 `PrWatchDrainDeps` 上的轻量可选回调接入现有 `pr-watch-drain.ts` 事件流。
- **安静 PR 零常驻会话：** 无可操作变更时不触发 `wakeSession`、不唤醒 ACP、不创建持久化 cron 保活。
- **可操作事件类型：**
  - 来自 `pr-watch-observation` 的 `ci_failure`、`merge_conflict`、`head_change`、`state_change`；
  - `review_change` 仅由实质性评审变化驱动：`reviewDecision` 变为 `changes_requested`，或在两次观测都拥有已知正整数未解决线程计数时 `unresolvedReviewThreads` 严格增加。持久化游标为二值（已知正数 vs 缺失/未知，存储层对观测到的 0 也持久化为缺失），因此首次读到的既有正数或 0→1 跃迁只会静默播种游标而不会触发轮次；它并刻意忽略 `latestComment.id` / `commentsChangedAt`，使本轮自己发的评论或不稳定时间戳不会自激触发。游标仅在 prompt 投递成功或永久拒绝后推进，瞬态失败会重试而不丢失。pending 条目同样保持延后直至准入真正落定（唤醒不可用/gone/瞬态拒绝会在后续 tick 重试）；gone 会话会记忆一小时，使下一个 drain tick 重新解析至下一个 binder。
- **幂等投递与轮次结算：** 通过有界内存去重环 `(prKey, sessionId, fingerprint)` 结合 `admitSessionPrompt` 的确定性 `idempotencyKey` 保证幂等；并发租约持续持有到 `admission.settled` 落定（并受 `leaseTimeoutMs` 兜底），从而真正限流完整构建/测试轮次。投递完成后立即调用 `wakeSession` 返回的 `release()` 解除临时 client 挂接，使 turn 结束后会话可被 idle reaper 正常回收。唤醒后会再次断言代际：运行时在唤醒期间退役则放弃该轮并释放名额，不投递 prompt。
- **工作区信任边界与运行时隔离（fail-closed）：**
  - 按精确工作区路径/选择器在 `WorkspaceRegistry` 中查找目标工作区，**绝不回退到 `registry.primary`**。
  - 在 **入队前** 与 **获取名额后执行前** 双重拦截 `unknown`（`workspace_not_found`）、`untrusted`（`workspace_untrusted`）、`draining`/`transitioning`/`blocked`（`workspace_draining` / `workspace_runtime_unavailable`）、`removed`（`workspace_removed`），以及 `wakeDormant: false` 时的 `session_dormant` 状态。
  - 在唤醒会话与投递 prompt 前均断言 `runtime.generationGuard?.assertOpen()`。
- **不阻塞 drain tick 的合入处理：** 收尾异步派发（`handlePrWatchState` 从不内联等待），慢 GitHub/git 收尾不会卡住 drain tick 的其他 PR。`centralDriver: true` 且 `onMerged: 'notify_only'` 时不会吞掉 merged `state_change`：驱动器先跑收尾，再向归属会话投递一条带有限未解决线程详情的通知 prompt，且仅在该准入落定后才把 pending 条目标记 handled。安全收尾模式下 merged `state_change` 条目保持延后直至收尾 memo 提交；含 `error` 子结果的收尾报告不写入 memo，后续 tick 会重试。
- **最小接线（`pr-watch-deps.ts` 与 `pr-watch-drain.ts`）：**
  - 开启 `centralDriver` 时，`pr-watch-deps.ts` 自动启用 `drainEnabled` 并确保 4 类核心跃迁处于观察中（即使 `serve.sessionPrWatch.events` 为空），pending 条目统一由集中驱动器接管；仅在扫描完整且驱动器确实运行的 tick 上，未能分类的条目才会丢弃而不回退 legacy；扫描 `partial` 或所有 binder 均被 gone/rejoin 窗口排除时，条目保持 pending 以防工作区或 binder 返回前丢失跃迁。
  - 未开启 `centralDriver` 但开启 `onMerged === 'safe_closeout'` 时，同样保留 `state_change` 观察与 drain 触发收尾；drain 会核对实际订阅，强制观察但未订阅的事件会被丢弃而非落入 legacy single-winner 投递，真正订阅的 `state_change` 条目仍照常投递。
  - **默认路径范围：** 未配置 `serve.autofixPr`（`configured: false`）时不构造驱动器，drain 行为与事件集合完全保持旧版订阅。显式配置 `serve.autofixPr`（`centralDriver: false`、`onMerged: 'notify_only'`）时，自主修复轮次与 worktree detach/分支删除保持关闭；若 Daemon 的 PR watch drain 原本已启用，merged 跃迁会执行保守的仅通知收尾 —— GraphQL 未解决评审线程重枚举、`.pr.json` 绑定状态同步为 `merged`，并在 `centralDriver: true` 时投递带线程详情的通知 prompt。
  - **单一所有者 watch 目录：** 启用 `centralDriver` 或 `safe_closeout` 会把观察/drain 切到共享全局 `pr-watch` 目录（每 `$HOME` 一个 owner 记录），因此同一 `$HOME` 下只能有一个持有者 Daemon 观察并排空这些 PR 跃迁；`createPrWatchDeps` 会打印一次启动告警说明该要求。

### 4.3 PR 合入后安全收尾引擎（`packages/cli/src/serve/server/autofix-post-merge-closeout.ts`）

当集中式驱动或 `state_change` 观察到 PR 转为 `merged` 时执行（按 `(prKey, workspaceCwd)` 去重）：

1. **重枚举未解决评审线程：** 使用 `execTrackedGhSubprocess` + 工作区 `ghEnv(env)` 分页查询 GitHub GraphQL `reviewThreads`（每页 100 条、最多 10 页，跳过 `PENDING` 草稿评审与已解决线程）。缺失 `pageInfo` 或非布尔 `hasNextPage` 显式报错；`hasNextPage` 但缺 `endCursor` 标记 `truncated: true`。非零退出会优先提取 stdout 中的 GraphQL `errors[].message`，超时报告 15 秒 `gh` 预算。任何查询异常显式记录 `unresolvedThreadsStatus: 'error'`，绝不静默归零。
2. **同步会话 PR 绑定状态为 `merged`：** 在 `assertGenerationOpen()` 与可选 `archiveCoordinator.runSharedMany([sessionId], ...)` 保护下，通过 `updateSessionPrStates` 将 `.pr.json` 更新为 `state: 'merged'` 且 `activity: null`（清除过期评论/检查活动，不复活已消失的 sidecar），成功后失效工作区会话列表缓存并通知 `runtime.bridge.markSessionCatalogChanged()`。收尾详情（有限未解决线程行与建议清理命令）会经 `onCloseoutComplete` 记日志并写进 `notify_only` 通知 prompt。含任何 `error` 子结果（`unresolvedThreadsStatus`、`bindingSync`、`worktreeCloseout` 或 `branchCleanup`）的报告不写入 memo，后续 tick 会重试；被拒绝的收尾（如 `dirty_worktree`、`main_checkout_refused`、`pr_head_sha_missing`）在 Daemon 生命周期内记为终态，避免无界重试。
3. **专属 linked worktree 安全 detach（仅 `safe_closeout` 模式）：**
   - 校验工作区运行时活跃、受信任且代际开放。收尾按 `(prKey, workspaceCwd)` 去重（同一合入 PR 在同一工作区的第二个会话不会重复执行破坏性收尾）。
   - 从调用方显式路径解析目标 worktree；若会话处于休眠/归档，则回退读取持久化的 `<sessionId>.worktree.json` sidecar（sidecar 记录的 workspace 与运行时工作区不匹配时忽略）；`pr-watch-deps` 的 `resolveSessionWorktreePath` 也接入了同一持久化回退。
   - 核验目标目录为 worktree 根且是 **专属 linked worktree**、**绝非主检出**：`git rev-parse --show-prefix` 必须为空，且通过核心 `listGitWorktrees` 辅助函数执行 NUL 分隔的 `git worktree list --porcelain -z`（换行路径无法伪造记录），要求目标列为非主条目。
   - 通过 `git symbolic-ref --quiet --short HEAD` 核验当前分支：已 detached 则跳过（`already_detached`）；位于 `baseRefName` / `main` / `master` 则拒绝（`protected_base_branch`）；已知 `headRefName` 且不匹配则拒绝（`branch_mismatch`）。
   - 在 detach 前通过 `git rev-parse --verify refs/heads/<branch>` 钉住分支 OID，并要求其等于观测到的合入 PR head SHA（`expectedHeadSha`，来自 `PrWatchState.headSha`）。缺少 SHA 拒绝为 `pr_head_sha_missing`；分支已领先合入提交则拒绝为 `branch_not_at_merged_head`，发生在任何 checkout/ref 删除之前。
   - 通过 `git --no-optional-locks status --porcelain=v1 --untracked-files=all` 核验绝对干净工作树：任何修改、暂存、冲突或未跟踪文件一律拒绝触碰（`dirty_worktree`）。
   - 通过 `git check-ref-format --branch` 校验 `baseRefName`，以显式目标 refspec（`+refs/heads/<base>:refs/remotes/origin/<base>`）fetch，使单分支/收窄 clone 也能生成跟踪引用，并将 fetch 失败显式记为 `error`（`base_fetch_failed`），不再静默 detach 到陈旧本地跟踪引用；随后核验 `refs/remotes/origin/<baseRefName>` 存在（不存在则 fail-closed），在独立代际复核（失败明确返回 `workspace_generation_closed` 拒绝而非 git checkout 错误）后执行 `git checkout --detach <baseOid>`（钉住解析出的 OID），并复核 `HEAD` 已处于 detached 且指向该 OID。
   - 记录分支清理建议（`status: 'advised'`、`pinnedOid`、建议命令）；仅当显式开启 `deleteMergedBranch === true` 时，先再次断言代际开放，再通过 `-z` worktree 列表独立核验无任何 worktree 占用该分支、复核分支 OID 仍等于 `pinnedOid`，以 `git update-ref -d refs/heads/<branch> <pinnedOid>` 单步删除本地分支并复核，若 `origin` 远端仍保留同名分支且 OID 等于 `pinnedOid`（再次断言代际后），再单步执行 `git push --no-verify origin --force-with-lease=refs/heads/<branch>:<pinnedOid> :refs/heads/<branch>` 并通过 `git ls-remote` 独立复核。

### 4.4 进程级机群控制 REST 路由（`packages/cli/src/serve/routes/autofix-pr-fleet.ts`）

| 路由                            | 归属作用域       | 限流档位   | 响应契约                                                                                                          |
| ------------------------------- | ---------------- | ---------- | ----------------------------------------------------------------------------------------------------------------- |
| `GET /autofix-pr/fleet`         | `process-global` | `read`     | `200` `{ v: 1, paused, maxConcurrentRounds, centralDriverEnabled, running, queued }`（`Cache-Control: no-store`） |
| `POST /autofix-pr/fleet/pause`  | `process-global` | `mutation` | `200` `{ ok: true, paused: true }`                                                                                |
| `POST /autofix-pr/fleet/resume` | `process-global` | `mutation` | `200` `{ ok: true, paused: false }`                                                                               |

- 挂载于 `createServeApp` 的 `bearerAuth` 之后，继承 Daemon 鉴权与 CORS 保护；**仅当**调用方注入共享机群控制器（`deps.autofixFleet`）时才注册。未注入的 `createServeApp` 调用方（如 joined runtime 宿主）不会暴露未接线的空壳路由（请求返回 `404`）。
- 在 `packages/cli/src/serve/server/telemetry.ts` 中登记归一化路由标签，供慢路由遥测准确归因。
- 在 `docs/developers/qwen-serve-protocol.md` 正文段补充协议与 `process-global` 归属说明，保持 OpenAPI SDK 绑定合同测试绿色。

---

## 5. 安全与信任边界

- **仅限运维/用户层配置：** `serve.autofixPr` 在 `WORKSPACE_RESTRICTED_SETTINGS` 与 `fast-path-settings.ts` 中对工作区层严格屏蔽。
- **Serve 层禁止裸读 `process.env`：** 所有新建模块均通过依赖注入接收 `env`，满足 `process-env-guard.test.ts`。
- **禁止回退主运行时：** unknown、untrusted、draining、transitioning、blocked 与 removed 工作区均按明确错误码 fail-closed 拒绝，绝不回退 `registry.primary`。
- **安全 Git 执行：** 全部 `git` 子进程均通过 `execFile`（无 shell 拼接）、`NO_EXEC_CONFIG`、显式超时、完整 ref 前缀（`refs/heads/...`、`refs/remotes/origin/...`）与 `gitEnv` / `gitRemoteEnv` 运行。

---

## 6. 验收标准

1. `maxConcurrentRounds = 2` 且 6 个 PR 同时触发时，`GET /autofix-pr/fleet` 严格返回 `running.length === 2`、`queued.length === 4`。
2. 对正在运行或排队中的同一 `prKey` 重复触发时去重合并，不出现重复条目。
3. `POST /autofix-pr/fleet/pause` 立即冻结后续派发且不中断已运行轮次；`POST /autofix-pr/fleet/resume` 按并发上限有序排空等待队列。
4. 由已配置的集中驱动器观察到的安静 PR 触发 0 次会话恢复且不持有常驻会话；旧版每会话 watch cron 由 Slice 1 & 2 负责，不在本切片范围。
5. unknown、untrusted、draining 与 removed 工作区全部 fail-closed 拒绝，绝不触碰 `registry.primary`。
6. `safe_closeout` 模式下 PR 合入后：head SHA 缺失或不匹配在变更前拒绝、完成未解决评审线程重枚举、更新 `.pr.json` 为 `merged` 并清除过期 activity、干净专属 linked worktree（含换行路径或休眠会话 sidecar 目标）安全 detach 到钉住的 `origin/<base>` OID、脏 worktree 与主检出被拒绝且毫发无损。
7. 未配置 `serve.autofixPr` 时不构造中央驱动器、不产生新收尾流量；`centralDriver: true` 且 `onMerged: 'notify_only'` 时，合入 PR 会投递一条带未解决线程详情的通知 prompt 且仅投递成功后才把 pending 条目标记 handled；pending 条目在唤醒失败期间保持延后，gone binder 会解析到下一个 binder。
8. 全部新增与受影响单测、`npm run build`、`npm run typecheck`、ESLint、Prettier、settings schema 校验与文件体积棘轮全部通过。
