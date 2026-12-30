# `/autofix-pr` 性能优化 —— 切片 1：GitHub API 减负与防限流

[English](2026-12-13-autofix-pr-slice1-api-budget.md) | [简体中文](2026-12-13-autofix-pr-slice1-api-budget.zh-CN.md)

**状态：** 已实现（分支 `perf/autofix-pr-slice1-api-budget`）
**日期：** 2026-12-13

## 1. 问题背景

长时间运行的 `/autofix-pr` 监视任务会高频轮询 GitHub，并在每轮修复中调用多个 CLI 助手。当前存在三类不必要的 GitHub API 放大器，持续消耗 REST/GraphQL 配额并增加延迟：

1. **热路径上无条件的 `gh auth status` 网络校验：** 每个 `autofix-pr` 子命令（`snapshot` 含每 2 分钟一次的 `--gate`、`prepare`、`push`、`sync`、`reply`、`rerun`、`ci-log`）都会调用 `ensureAuthenticated()`，执行无 `--hostname`、无缓存的 `gh auth status`，每次执行都会对 `gh` 配置中的所有主机发起一次或多次实时网络请求。
2. **`snapshot --gate` 每次全量拉取且无空闲退避：** `runGate()` 无论 PR 是否变化、是否等待人工处理，固定每 2 分钟直接执行全量 `PR_QUERY`（100 checks + 100 checkSuites + 100 reviewThreads × 100 comments + 100 reviews + 100 issue comments，外加最多 10 + 5 + 10 页串行分页）。
3. **`reply` 重复拉取全量 checks/suites 且串行重检待 resolve 线程：** `runReply()` 开头调用完整 `fetchPrData()`（即使 `plan.handledChecks` 为空也拉取 100+ checks 和 checkSuites），随后对 `N` 个 `resolve: true` 候选线程逐条串行发起 `N` 次 `node(id: $id)` GraphQL 查询。

## 2. 目标与范围边界

### 目标

- 消除 `autofix-pr` 热路径上的全部 `gh auth status` 网络请求，同时保留清晰的 `gh auth login` 提示，并保持 `ensureAuthenticated()` 对 `review` 及其他调用方的完全兼容。
- 为 `snapshot --gate` 引入覆盖 `buildGateSnapshot` 全部可行动状态转换且 fail-closed 的两阶段轻量探测（`GATE_PROBE_QUERY`，单次仅 1 点 GraphQL 消耗）与阶梯空闲退避（`2m -> 4m -> 8m` 上限），同时正确维护 `checkedPath`（`checkedRecently`），避免 `status` 和 Web Shell 将退避中的活跃 watch 误判为 `idle` / 超期。
- 去除 `reply` 在无需校验实时 checks 时的 checks/suites 拉取与分页，并将 resolve 前的多线程重检合并为 GraphQL `nodes(ids: [...])` 批量查询，同时严格保留逐线程 fail-closed 守卫隔离与单次重试安全语义。

### 非目标（留待切片 2/3）

- 修改 `cron` 注册周期或调度器语义。
- 修改 `review` 子命令的认证校验行为（`ensureAuthenticated()` 保持不变）。
- 重写 `snapshot` 回合逻辑、git worktree 缓存或修复代理提示词。

## 3. 方案设计

### 3.1 零网络本地认证检查（`ensureLocalAuth` + 认证错误映射）

在 `packages/cli/src/commands/review/lib/gh.ts` 中：

- 保持 `ensureAuthenticated()` 原样不变，确保 `review` 与既有单测零回归。
- 新增 `ensureLocalAuth()`：
  1. 解析规范化目标主机（`getGhHost() ?? process.env['GH_HOST']?.trim() || 'github.com'`）。
  2. 环境变量快路径（0 子进程、0 网络）：面向 `github.com` 或 `*.ghe.com` 时识别非空 `GH_TOKEN`/`GITHUB_TOKEN`，面向 GitHub Enterprise Server 主机时识别非空 `GH_ENTERPRISE_TOKEN`/`GITHUB_ENTERPRISE_TOKEN`（与 `gh help environment` 规则严格一致）。
  3. 本地凭据回退（0 网络）：调用 `gh auth token --hostname <host>`，并使用 `stdio: ['ignore', 'ignore', 'pipe']` 将 stdout 直接丢弃到 `/dev/null`，确保原始 token 永不进入 Node 内存或日志；保留 1 次瞬时系统钥匙串解锁重试（`ENOENT` 不重试），失败时抛出 `GH_NOT_AUTHENTICATED_MESSAGE`。
- 导出 `isGhAuthError(err)`，用于识别本地有 token 但已过期/吊销时真实 `gh` 调用返回的 HTTP 401 / `Bad credentials` / `gh auth login` / `no oauth token found` 错误。
- 在 `packages/cli/src/commands/autofix-pr/refusal.ts` 的 `refusalOf()` 中，对非 `AutofixPrRefusal` 的 `isGhAuthError` 映射为清晰的 `gh auth login` 提示。
- 将 `autofix-pr` 全部 9 处调用点（`snapshot.ts`、`prepare.ts`、`push.ts`、`reply.ts`、`rerun.ts`、`ci-log.ts`）从 `ensureAuthenticated()` 切换为 `ensureLocalAuth()`。

### 3.2 `snapshot --gate` 两阶段轻量探测与空闲退避

新增独立模块 `packages/cli/src/commands/autofix-pr/gate-probe.ts`，并在保持 `version: 1` 向后兼容的前提下为 `AutofixPrGateCursor` 扩展可选字段 `probeFingerprint?: string` 与 `backoff?: { quietStreak: number; nextRemoteCheckAt: string; stateSig?: string }`。

#### 阶段 0：空闲退避（仅限定时 watch tick）

在所有权/任务失效检查与 `fixInFlight` 检查**之后**、`ensureLocalAuth()` 与任何 GitHub 调用**之前**判定：

- 仅当以下条件**全部**满足时允许跳过远端查询：
  - `session !== ''`（定时 watch tick；无 `--session` 的手动探测/刷新永远直连 GitHub 并重置退避）；
  - watch `state` 存在，且没有未上报的 `abandonedFix` 标记；
  - `cursor` 同时包含 `probeFingerprint` 与 `backoff`，且 `cursor.backoff.stateSig === gateStateSig(state)`（本地 `sync`/`push`/`reply`/`schedule` 任意状态变化会立即重置退避）；
  - `remaining = Date.parse(cursor.backoff.nextRemoteCheckAt) - now` 满足 `remaining > graceMs && remaining <= MAX_IDLE_BACKOFF_MS`，其中 `MAX_IDLE_BACKOFF_MS = 8 * 60_000`，`graceMs = Math.min(15_000, Math.floor(everyMs / 4))`（防止 cron 轻微提前触发导致多跳一拍，同时防御系统时钟回拨）。
- 跳过时：**0 次 `gh` 调用**、**0 次 cursor 磁盘重写**，仍调用 `markChecked(paths.checkedPath)` 刷新时间戳，确保 `status` 与 Web Shell 的 `checkedRecently`（`now - lastCheck < 2 * every`）持续为 `true`。

#### 阶段 1：1 点消耗的极简 GraphQL 探测（`GATE_PROBE_QUERY`）

当 `cursor?.probeFingerprint` 存在且无未上报 `abandonedFix` 时，先执行 `GATE_PROBE_QUERY`（真实 GitHub 实测 `rateLimit.cost = 1`）：

- 规范化 SHA-256 指纹覆盖字段（`PR_QUERY` 与 `GATE_PROBE_QUERY` 共用同一序列化器，从结构上杜绝漂移）：
  - `state`、`updatedAt`、`headRefOid`、`mergeable`
  - `commits(last: 1).nodes[0].commit`：
    - `oid`
    - `statusCheckRollup { state contexts { totalCount checkRunCountsByState { state count } statusContextCountsByState { state count } } }`
    - `checkSuites(last: 100) { totalCount pageInfo { hasPreviousPage } nodes { databaseId status conclusion updatedAt } }`
    - `status { contexts { context state createdAt } }`（捕获传统 `StatusContext` 以新 `createdAt` 重报失败）
  - `reviewThreads(first: 100) { totalCount pageInfo { hasNextPage } nodes { id isResolved comments(last: 1) { totalCount nodes { id state } } } }`（纳入评论 `state`，使草稿评论 `PENDING -> SUBMITTED` 转换无需依赖 `PR.updatedAt` 即可触发指纹变化）
  - `reviews(last: 1) { totalCount nodes { id state } }`
  - `comments(last: 1) { totalCount nodes { id } }`
  - 本地延迟/重跑签名（`deferredRuns` + `heldChecks` + `rerunChecks`），防止新增 deferred/rerun 状态被旧指纹掩盖。
- 对已关闭/已合并 PR（`state !== 'OPEN'`），指纹收敛为关闭态（`closed:<STATE>`），使 PR 被重新打开（`OPEN`）时立即失配回退阶段 2，同时超过 100 条线程的已关闭 PR 也能安全短路。
- **Fail-closed 条件（绝不短路，必须进入阶段 2）：**
  - `reviewThreads.pageInfo.hasNextPage === true` 或 `checkSuites.pageInfo.hasPreviousPage === true`（超过 100 条线程或超过 100 个 suites）；
  - 上一次阶段 2 拉取存在 `partial !== undefined`、`hasUnknownReplies === true`、`snapshot.deferred > 0` 或 `page1Probeable === false`（写入 `probeFingerprint: undefined`）；
  - 探测查询返回 GraphQL 不支持字段错误（旧版 GHES 自动降级：阶段 2 直接改用 `PR_QUERY_LEGACY` 并在游标持久化 `legacySchema: true`，后续拍跳过阶段 1 且零被拒调用）；
  - 指纹不一致，或存在未上报 `abandonedFix`。
- **短路命中（远端无变化）：**
  - 复核任务所有权与 `fixInFlight`（与阶段 2 保持同等 TOCTOU 防护）。
  - 计算 `settled`：`probe.state !== 'OPEN'`，或同时满足 `probe.mergeable !== 'UNKNOWN'`、无进行中 `CheckRun`/`StatusContext`/`CheckSuite`、无 `deferredRuns`。
  - 当 CI 仍在运行（`!settled`）时，保持清除 `backoff`（按原 `every` 周期每拍 1 点探测，CI 一旦失败立刻唤醒）。
  - 当状态稳定且为定时 tick（`session !== ''`）时：
    - 普通空闲（`every = 2m`）：第 1 次无变化 → 保持 `2m`（确认连续无变化前不跳过），第 2 次 → `4m`（跳过 1 拍），第 3 次及以上 → `8m` 上限（跳过 3 拍）。
    - 等待人工处理（`state.needsHuman.length > 0` 或 `cursor.stopped !== null`）：第 1 次无变化 → `4m`，第 2 次及以上 → `8m` 上限（有意识的延迟/API 权衡：退避窗口内的人工回复会在 4m/8m 窗口到期时被捕获，或通过手动刷新立即发现）。
  - 调用 `markChecked(paths.checkedPath)` 后安静退出，完全跳过阶段 2。

#### 阶段 2：全量 `PR_QUERY` 回退（及旧版 GHES `PR_QUERY_LEGACY`）

在冷启动（`cursor === null`）、探测指纹失配、超大 PR 不可探测（>100 threads/suites）、旧版 GHES 字段不兼容或待上报 `abandonedFix` 时执行。在 `PR_QUERY` 中增加零额外点数开销的元数据字段（`updatedAt`、`totalCount`、`checkRunCountsByState`、`statusContextCountsByState`、`checkSuites.status/updatedAt`、`commit.status`），使阶段 2 直接从自身响应计算 `probeFingerprint`（0 次额外请求）。若旧版 GHES 拒绝这些新增字段，`fetchPrData` 会自动使用与改前完全一致的 `PR_QUERY_LEGACY` 重试一次，清除 `probeFingerprint` 并在门禁游标持久化 `legacySchema: true`，确保后续拍按基线成本直接成功且零被拒请求；同时 `PR_REPLY_QUERY` 与所有第 2 页及以上的分页查询（`SUITES_PAGE_QUERY`、`THREADS_PAGE_QUERY`）直接保持旧字段集，在旧版 GHES 上首调即中、零被拒请求。缺少 `updatedAt` 的既有单测 mock 会得到 `probeFingerprint: undefined`，保持 100% 兼容。

### 3.3 `reply.ts` 轻量查询与批量重检待 resolve 线程

1. **按需拉取 checks/suites：**
   - 为 `fetchPrData(target, replyCheck, deadline, { includeChecks })`（默认 `includeChecks: true`）新增 `PR_REPLY_QUERY`，完全省略 `commits(last: 1) { ... statusCheckRollup ... checkSuites ... }` 并跳过所有 checks/suites 分页循环。
   - 在 `replyLocked()` 中计算 `needsChecks = plan.handledChecks.some((k) => keyHead(k) === head && !knownChecks.has(k))`。
   - 将 `{ includeChecks: needsChecks }` 传入 `fetchPrData()`，并仅在 `needsChecks` 为真时计算 `heldKeys(pr, state)`。
   - 当 `plan.handledChecks` 为空（或仅含旧 head / 已处理 / 非法格式 key）时，`reply` 彻底省去 checks/suites 拉取与分页，同时保证所有校验分支（key 格式校验、head 失配 `ignoredChecks`、`handledConflict`、`pendingPosts`、`offer.threads/comments/untrusted`）语义零变化。
2. **`nodes(ids: [...])` 批量重检待 resolve 线程：**
   - 当 `resolveCandidates` 包含多条具有有效初始线程 ID 的候选时，按每批最多 50 条调用 `RECHECK_REVIEW_THREADS_QUERY`（`query($ids: [ID!]!) { nodes(ids: $ids) { ... on PullRequestReviewThread { ... } } }`），通过 `gh('api', 'graphql', '-f', ..., '-f', 'ids[]=...')` 一次拉回实时快照。
   - 单线程计划继续沿用单节点 `fetchLiveThread(id)`。
   - **逐线程 fail-closed 隔离：**
     - 批量响应正常（无 `errors` 且 `nodes.length === ids.length`）时，每条线程独立执行完全相同的实时守卫函数（`evaluateLiveThreadGuards`：ID/PR/仓库/根评论校验、`OPEN`、`headRefOid === head`、`!isResolved`、`!hasPreviousPage`、自身回复 `bodyHash` 校验、无新增未处理可信评论）。
     - 出现单节点查找类 GraphQL 错误（如批量中某条线程被删导致 GitHub 在 `path: ["nodes", idx]` 返回 `NOT_FOUND` 并使 `gh api graphql` 退出码为 1）时，仅对该批回退为逐线程 `fetchLiveThread(id)`，保证单条异常线程不会阻塞同批其他有效线程。
     - 出现全局 GraphQL 错误（`RATE_LIMITED`、`INTERNAL`）或纯传输错误时，整批 fail-closed 记为 `recheck_failed`，不将限流或网络故障放大为 `N` 次重试风暴。
     - 若某条线程在执行 `resolveReviewThread` mutation 时遇到瞬时错误（如 HTTP 502），最多重试一次，且重试前必须单独重跑一次单线程 `fetchLiveThread(id)` 与全部实时守卫。

## 4. 设计决策与依据

- **选用 1 点 GraphQL 探测而非 REST `/pulls/{n}` ETag：** GitHub REST `/repos/{o}/{r}/pulls/{n}` 的 ETag 与 `updated_at` **不会**反映 check run / check suite 完成、check suite `STARTUP_FAILURE` 或 review thread 的 resolve/unresolve 翻转。单次 1 点的 `GATE_PROBE_QUERY` 可在一次往返内完整覆盖 PR 状态、可合并性、全部检查状态计数、checkSuites、传统 commit status 的 `createdAt`、最多 100 条评审线程、最新 review 与最新 issue comment。
- **采用基于时间戳的退避（`nextRemoteCheckAt`）而非跳拍计数器：** 笔记本休眠或 cron 漏拍后，只要退避窗口已过立即恢复探测，不会白白继续跳过；配合 cron 抖动宽限（`15s`，上限 `every / 4`）避免轻微提前触发导致多跳一拍。
- **`PR_QUERY` 与 `GATE_PROBE_QUERY` 共享单一指纹序列化器：** 冷启动无需多发一次探测请求，且从结构上杜绝两条查询的指纹漂移。
- **使用 `gh` 的 `-f ids[]=...` 分批调用 `nodes(ids: [...])`：** 将只读重检保留在带 5xx 自动重试的 `gh()` 通道上，与不自动重试的写操作 `ghWithInput()` 清晰分离，并以每批 50 个 ID 稳妥低于 GitHub 100 节点上限。

## 5. 约束、风险与缓解措施

| 风险                                                                     | 缓解措施                                                                                                              |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| 第 1 个 CI 已失败时漏报第 2 个新失败                                     | `checkRunCountsByState` / `statusContextCountsByState` 精确记录各状态计数（`FAILURE: 1 -> 2`、`IN_PROGRESS: 1 -> 0`） |
| 2 分钟内快速重跑再次失败或 `STARTUP_FAILURE` 漏报                        | `checkSuites(last: 100)` 指纹包含 `(databaseId, status, conclusion, updatedAt)`                                       |
| 传统 `StatusContext` 以新 `createdAt` 重报失败                           | `commit.status.contexts` 指纹包含 `(context, state, createdAt)`                                                       |
| 评审线程被 unresolve 或评论被删后新增（总数不变）                        | `reviewThreads` 指纹含 `(id, isResolved, totalCount, lastCommentId)`；`reviews`/`comments` 含 `(totalCount, lastId)`  |
| PR 超过 100 条评审线程或 100 个 checkSuites                              | Fail-closed：`pageInfo.hasNextPage` / `hasPreviousPage` 禁用短路并回退阶段 2                                          |
| Gate 输出被延迟（`shown.deferred > 0`）或存在 `replyUnknown` / `partial` | 清除 `probeFingerprint`，确保下一拍进入阶段 2 补报                                                                    |
| `status` / Web Shell 将退避中的 watch 误标为 `idle`                      | 跳过远端拉取时仍执行 `markChecked(paths.checkedPath)`                                                                 |
| 批量 `nodes(ids: [...])` 中单条已删线程拖垮同批其他线程                  | 仅单节点查找错误（`NOT_FOUND`）按逐线程 `fetchLiveThread` 隔离；全局 `RATE_LIMITED`/传输故障整批 fail-closed          |
| `gh auth token` 泄露 token                                               | `stdio: ['ignore', 'ignore', 'pipe']` 直接丢弃 stdout 至 `/dev/null`                                                  |

## 6. 验证计划与验收标准

- **单元测试：**
  - `gh.test.ts`：覆盖 `ensureLocalAuth` 环境变量快路径（`github.com`、`*.ghe.com`、GHE Server）、`gh auth token --hostname <host>` 本地校验（`stdout: 'ignore'` 与钥匙串重试）、`ENOENT` 不重试、`isGhAuthError`，以及 `ensureAuthenticated` 既有行为不变。
  - `gate-probe.test.ts`：覆盖 `PR_QUERY` 与 `GATE_PROBE_QUERY` 指纹字节级等价；每一类 PR/CI/线程/评论/状态变更的零漏报敏感性；fail-closed 边界（>100 threads/suites、`partial`、`deferred`、`replyUnknown`、不支持字段降级）；空闲退避阶梯（`2m -> 4m -> 8m` 上限）、`needsHuman` 加速、pending CI 抑制退避、cron 抖动宽限、时钟回拨保护、状态变更与手动探测即时重置、跳过拍仍更新 `checkedPath`。
  - `reply.batch.test.ts`：覆盖 `includeChecks: false/true` 路由、5 条线程批量 1 次 `nodes(ids: [...])` 重检、逐线程独立守卫、部分 `NOT_FOUND` 降级隔离、纯传输故障 fail-closed、超 50 线程分批、以及 502 重试时单线程实时重检。
- **集成测试（`fake-gh.mjs` + 真实 git）：**
  - 既有 `chain.integration.test.ts` 全绿且全程 0 次 `gh auth status`。
  - 新增 `api-budget.integration.test.ts` 定量断言：
    - 全流程 0 次 `auth status` 调用；
    - 无变化 gate 拍仅发 1 次 `GATE_PROBE_QUERY`（0 次全量 `PR_QUERY`）；
    - 空闲退避跳拍期间 0 次 `gh` 调用且 `status` 持续返回 `checkedRecently: true`；
    - `reply` 在 `handledChecks` 为空时不查 `commits`/`statusCheckRollup`/`checkSuites`，多线程 resolve 合并为 1 次 `nodes(ids: [...])` 调用。
- **构建与静态检查：** `npm run build`、`npm run typecheck`、ESLint、Prettier、TS 文件体积棘轮与测试文件体积门禁全部通过。
