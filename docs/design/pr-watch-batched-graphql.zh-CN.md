# PR Watch 批量 GraphQL 观察设计

[English](pr-watch-batched-graphql.md) | [简体中文](pr-watch-batched-graphql.zh-CN.md)

- **状态**：提案中（Daemon 第二波性能优化切片 W3）
- **关联 Issue**：`#16692`
- **日期**：2026-12-12

## 1. 问题陈述与实测证据

对线上常驻 `qwen serve` daemon 做实时 `ps` 采样，反复抓到直接子进程
`gh pr view https://github.com/<owner>/<repo>/pull/<N> --json ...`（单次调用约
`44 MiB` RSS）。

在 `packages/cli/src/serve/server/pr-watch-observation.ts` 中，
`observeWorkspacePrBindings()` 遍历轮转后的观察集合，对每个 PR 单独调用一次
`fetchGitHubPullRequestView()`（`packages/core/src/utils/github-prs.ts`），每个
工作区每轮最多触发 `PR_WATCH_VIEW_CAP = 30` 次独立 `gh pr view` 子进程 spawn。
在线上默认配置（`pr-watch-deps.ts`）下，每个 open PR 还会再触发一次
`fetchGitHubPullRequestCommentActivity()`（第二次 `gh api graphql` 子进程）。
因此观察 30 个 open PR 会产生最多 60 次 `gh` 子进程 spawn，并发出 60–120+ 次
GraphQL HTTP 请求（像 `QwenLM/qwen-code` 这类大仓库单个 PR 拥有超过 100 条
check context，`gh pr view` 内部还会继续多次分页）。

这种逐 PR 扇出带来三个问题：

- 频繁子进程启动 CPU 开销与反复 ~44 MiB RSS 内存尖刺。
- 不必要的 GitHub API 配额消耗，且显著提高触发次级限流（secondary rate limit）
  的概率。
- 扫描耗时拉长，更容易撞上每轮观察的 `deadline` 截止时间。

## 2. 目标与非目标

### 目标

- 将同 `(host, owner, repo)` 下的 PR 视图观察合并为有界分块的
  `gh api graphql` 别名查询（`pr0: pullRequest(number: N) { ... }`），在包括
  `statusCheckRollup` 归约在内的所有 `GitHubPullRequestView` 字段上与
  `parseGhPrView` 保持 100% 等价。
- 对同一分块中所有返回 `hasNextPage: true` 的 PR，将后续 `statusCheckRollup.contexts`
  翻页同样合并为批量 GraphQL 请求，确保 >100 条检查项的大仓库同时兼顾正确性与批量收益。
- 在清晰独立的分层中批量化 open PR 的评论、未解决评审线程与批准人观察，保证视图
  查询与评论查询的失败严格隔离。
- 完整保留全部既有不变量：host 白名单校验、跨工作区去重（`viewedThisTick`）、
  `PR_WATCH_VIEW_CAP = 30` 上限、`sweepStart` 轮转、逐 PR 失败退避
  （`viewFailures`）、同 `(host, env)` 限流熔断（`rateLimitedScopes`）、
  `assertGenerationOpen`、`deadline`、`AbortSignal` 与
  `terminateAndReapActiveGhSubprocesses` 进程追踪，以及既有单 PR 注入点兼容。

### 非目标

- 不修改持久化的 `PrWatchState` 结构或 `detectPrTransitions` 的状态迁移检测逻辑。
- 不替换 `gh` CLI 传输层为直连 HTTP（鉴权与企业版主机配置继续由 `gh` 承接）。
- 不修改精简列表刷新（`fetchGitHubPullRequests`）或各 Channel 适配器。

## 3. 架构与协议设计

### 3.1 Core 层（`packages/core/src/utils/github-prs.ts`）

1. **共享单源解析器**：
   - 从 `parseGhPrView()` 抽取 `parseGhPrViewEntry(entry: GhPrViewEntry)`，使单
     PR `gh pr view` 与批量 GraphQL 共用同一套 rollup 归约管线
     （`latestRollupEntries` → `aggregateLatestChecks`、失败/进行中检查命名及 20
     条展示上限）。
   - 从 `parseGhPrCommentActivity()` 抽取 `parseGhPrCommentActivityRecord(record)`，
     使单 PR 与批量评论活动共用同一份解析器。
   - 导出 `isGitHubRateLimitMessage(message: string)` 作为 `core` 与 `cli` 共用的
     单一限流判定入口，避免两侧规则漂移。

2. **批量 PR 视图查询（`fetchGitHubPullRequestViewsBatch`）**：
   - 常量约定：
     - `GITHUB_PR_VIEW_BATCH_SIZE = 20`：每批最多合并 20 个 PR（`20 × 100 = 2,000`
       个 check context 节点，远低于 GitHub 的 500,000 节点上限，并避免 502/504
       超时）。
     - `GITHUB_PR_VIEW_MAX_CONTEXT_PAGES = 10`：每批最多翻页 10 页（单 PR 最多
       1,000 条 check context；超过 10 页仍有 `hasNextPage` 的极端 PR 单独降级
       到 `fetchGitHubPullRequestView`）。
     - `GH_BATCH_TIMEOUT_MS = 20_000` ms：单次批量 `gh api graphql` 超时上限。
   - 分组与规范化：- 逐条通过 `pullRequestViewUrl()` 校验 URL；非法 URL 不启动任何子进程，直接
     返回 `not_a_pr_url`。- 通过 `viewWorkingDirectoryProblem()` 一次性校验 `cwd`。- 通过 `canonicalGhRepoHost(parsed.host)` 规范化端点主机（`www.github.com`
     折叠为 `github.com`，默认 `:443` 省略；含非默认端口通过 `GH_HOST` 传递，
     纯主机名通过 `--hostname` 传递）。- 明文 `http:` URL 不进入 GraphQL 批量路径，直接委托单 PR
     `fetchGitHubPullRequestView`，避免协议不一致。- 将 `https:` URL 按 `(endpointHost, owner.toLowerCase(),
repo.toLowerCase())` 分组，保持首次出现顺序并对同组内重复 PR 编号去重。- 长度为 1 的分组或分块直接委托 `fetchGitHubPullRequestView()`。
   - GraphQL Fragment（不查询顶层 `statusCheckRollup.state`，绝不把 `CANCELLED`
     错判为 `FAILURE`）：- 选择字段：`url`、`title`、`headRefOid`、`mergeable`、`mergeStateStatus`、
     `isDraft`、`reviewDecision`、`state`，以及 `commits(last: 1) { nodes {
commit { oid statusCheckRollup { contexts(first: 100) { nodes {
__typename ... on StatusContext { context state createdAt } ... on
CheckRun { name checkSuite { workflowRun { workflow { name } } } status
conclusion startedAt completedAt detailsUrl } } pageInfo { hasNextPage
endCursor } } } } } }`。- 仓库 `owner` 与 `repo` 通过 `-f owner=... -f repo=...` 变量传递；PR 编号
     均为校验过的正安全整数。- `CheckRun` 的 `checkSuite.workflowRun.workflow.name` 投影为 `workflowName`；
     `StatusContext` 保留 `createdAt` 供 `rollupStartTimestamp()` 解析。
   - 批量 `contexts` 分页：
     - 当分块内有 1 个或多个 PR 返回 `pageInfo.hasNextPage === true` 且具备非空
       `endCursor` 时，将所有待翻页 PR 合并进单次续页 `gh api graphql` 调用，游标
       通过独立变量（`$c0`、`$c1`……）传递。
     - 每个 PR 记录 `initialCommitOid` 与 `seenCursors`。若续页返回不同的
       `commit.oid`（翻页期间发生 force-push）、缺失/重复游标、别名级错误或第 10
       页后仍未翻完，仅将该单个 PR 降级至 `fetchGitHubPullRequestView()`，同批
       其他 PR 正常返回批量结果。

3. **批量评论活动查询（`fetchGitHubPullRequestCommentActivitiesBatch`）**：
   - 与 PR 视图保持独立分层，确保：
     - 仅 `state === 'open'` 的 PR 才产生评论/线程查询开销。
     - 评论查询失败或遭遇次级限流时，绝不丢弃已经拿到的 PR 视图数据。
     - GraphQL 节点数保持低位有界（`GITHUB_PR_COMMENT_ACTIVITY_BATCH_SIZE = 15`，
       `15 × ~441 = ~6,615` 节点，远低于 500,000 节点上限）。
   - 通过共享 fragment 复用与 `GH_PR_COMMENT_ACTIVITY_QUERY` 完全一致的字段集，并
     逐条调用 `parseGhPrCommentActivityRecord()` 解析。
   - 长度为 1 的分组/分块直接委托 `fetchGitHubPullRequestCommentActivity()`。

4. **原始子进程封装与部分错误决策树**：
   - `gh api graphql` 在批量返回 HTTP 200 且带有部分 `data` 与单条别名 `errors`
     （例如 `pr0` 成功、`pr1` 返回 `path: ["repository", "pr1"]`、`type: "NOT_FOUND"`）
     时，退出码为非零 `1`，但完整 JSON 仍在 `stdout`。
   - 基于 `execTrackedGhSubprocess()` 新增内部 `runGhRaw()`，在非零退出时保留完整
     `stdout` 与 `stderr`，同时 100% 沿用 SIGTERM→SIGKILL 升级、`AbortSignal` 与
     `terminateAndReapActiveGhSubprocesses()` 追踪机制。
   - 决策规则：1. `aborted` → 立即停止并返回已收集结果。2. `ENOENT` → 短路所有未执行分组并标记 `cli_unavailable`。3. 限流（`stderr` 或 GraphQL `errors` 含 `type === 'RATE_LIMITED'` 或命中
     `isGitHubRateLimitMessage`）→ 写入 `rateLimitedHosts.add(host)`，**绝不
     降级单 PR**，对同 host 未完成目标返回限流失败，其他 host 不受影响。4. 仓库级 `NOT_FOUND` / `FORBIDDEN`（`data.repository == null` 且错误路径为
     `["repository"]`）→ 整批直接返回终态/对应错误消息，不做逐 PR 重试。5. 单 PR 别名错误（`data.repository` 为对象、`prK` 为 `null` 且错误路径为
     `["repository", "prK"]` 的 `NOT_FOUND` / `FORBIDDEN` / `Could not
resolve to a PullRequest`）→ 仅将该条标为失败（携带原 GraphQL 消息供上层
     归类为 `terminal`），同批其余 PR 照常成功返回。6. 别名字段级错误（`path: ["repository", "prK", ...]`）、无终态错误说明的意外
     `null` 别名或单条数据解析失败 → 仅将该单个 PR 降级至单 PR 查询。7. 整批非限流失败（schema 漂移、非 JSON 502/504、网络故障、超时）→ 安全降级
     到单 PR 查询；若降级循环中单 PR 立刻遇到 `cli_unavailable`、`rate_limited`，
     或在批本身已超时的前提下首个单 PR 同样 `timed_out`，立即短路剩余条目。

### 3.2 CLI 观察层（`packages/cli/src/serve/server/pr-watch-observation.ts`）

1. **注入点兼容**：
   - `PrWatchObservationDeps` 与 `PrWatchObservationTickDeps` 新增可选字段
     `viewPullRequestsBatch` 与 `viewCommentActivitiesBatch`。
   - 当调用方传入 `deps.viewPullRequestsBatch`，或未传 `deps.viewPullRequest` /
     传入的即是 `fetchGitHubPullRequestView` 时，走批量视图路径；若调用方注入了
     自定义单 PR `deps.viewPullRequest`，自动沿用原单 PR 循环，零回归兼容全部既有
     测试与调用方。
   - 同理，当传入 `deps.viewCommentActivitiesBatch` 或
     `deps.viewCommentActivity === fetchGitHubPullRequestCommentActivity`（即
     `pr-watch-deps.ts` 的生产接线）时自动走批量评论路径；自定义单 PR
     `deps.viewCommentActivity` 沿用单 PR 路径。

2. **动态前沿窗口分批**：
   - 从 `rotated` 过滤掉当前已 `viewedThisTick`、处于 `nextRetryAt` 冷却期内或
     已进入 `rateLimitedScopes` 的条目，得到剩余待观察队列。
   - 在 `!signal?.aborted`、`consumed < PR_WATCH_VIEW_CAP` 且 `now() <= deadline`
     条件下循环：- 剔除队首已被 `viewedThisTick` 或 `rateLimitedScopes` 覆盖的条目。- 在当前剩余额度 `remainingCap = PR_WATCH_VIEW_CAP - consumed` 的前沿窗口内，
     收集最多 `GITHUB_PR_VIEW_BATCH_SIZE` 个与队首共享 `(endpointHost,
ownerLower, repoLower)` 分组键的条目组成一个分块（不可批量 / `http:` URL
     单独成块）。- 启动分块前执行 `deps.assertGenerationOpen?.()`；若抛错则记录日志、
     `failed += 1`、不增加 `consumed` 并终止循环。- 执行 `batchView`，随后按顺序使用共享辅助函数（`handleFailedPrView`、
     `validateObservedPrView`、`persistObservedPrView`）处理每条结果。若分块内
     首条限流失败触发 `rateLimitedScopes.add(scopeKey)`，同块后续同 scope 条目
     自动短路，既不污染其 `viewFailures` 也不虚增 `consumed`。- 对本块校验通过的 `open` PR，按需执行批量（或自定义单 PR）评论观察，最后在
     各自 `PathMutexRegistry` 锁下原子落盘。

## 4. 约束与风险

- **旧版 GHE 的 GraphQL Schema 漂移**：部分旧版 GitHub Enterprise Server 可能缺
  少 `mergeStateStatus` 等较新字段。通过整批非限流失败自动降级到单 PR
  `fetchGitHubPullRequestView` 兜底，零功能回退。
- **大仓库 Rollup 翻页竞态**：在 `statusCheckRollup.contexts` 第 1 页与第 2 页之
  间若发生 force-push，可能混入两个 commit 的检查记录。通过在每页校验 `commit.oid`
  并在变化时将该 PR 单独降级至单 PR 视图规避。
- **限流放大风险**：遇到主限流或次级限流时绝不能降级为逐 PR 重试。通过在任何降级
  路径前显式校验 `RATE_LIMITED` / `isGitHubRateLimitMessage` 并熔断同 host 规避。
- **断网超时放大风险**：全网不可达时若把 20 个超时 PR 逐个再跑 20 次 10s 单 PR
  超时，会放大卡顿。通过在批超时后若首个降级单 PR 也超时即短路，并在每次降级前检查
  `AbortSignal` 规避。

## 5. 验证计划与验收标准

### 单元测试

- `packages/core/src/utils/github-prs.batch.test.ts`：
  - 多仓库/多 host 分组、owner/repo 大小写归一、`www.github.com` 折叠、带端口主机
    走 `GH_HOST`、`http:` 单 PR 委托、重复 URL 去重。
  - 超过 `GITHUB_PR_VIEW_BATCH_SIZE` 的分块切分（25 与 45 个 PR）。
  - 与 `parseGhPrView` 的 100% 归约一致性（涵盖 `CheckRun` 的 `workflowName`、
    `CANCELLED`/`STALE`/`SKIPPED` 不误判为失败、重跑覆盖、失败/进行中 20 条上限与
    总数，以及 `StatusContext` 的 `createdAt` 与全部状态）。
  - 多页 `contexts` 批量分页（250 条跨 3 页）、翻页期 `commit.oid` 变更降级、重复
    游标降级与超过 10 页上限降级。
  - 单条 PR `NOT_FOUND`（退出码 1 且 `stdout` 携带完整数据）仅隔离失败条目；仓库级
    `NOT_FOUND` 不逐条重试；`rate_limited` 熔断同 host 且不降级同时放行其他 host；
    `cli_unavailable` 短路；schema 漂移 / 502 / 超时安全降级；`AbortSignal` 取消。
  - `fetchGitHubPullRequestCommentActivitiesBatch` 的 15 条分块、部分失败隔离、
    限流熔断、单 PR 委托、失败降级与 `parseGhPrCommentActivity` 一致性。
- `packages/cli/src/serve/server/pr-watch-observation.batch.test.ts`：
  - 注入真实 stub `gh` 可执行脚本，断言 20 个同仓 PR 仅 spawn 1 次 `gh`（仅视图）
    或 2 次 `gh`（视图 + 评论）。
  - 覆盖轮转、`PR_WATCH_VIEW_CAP = 30`、去重、冷却退避、同批部分 terminal 404 隔
    离、限流熔断不污染同批兄弟 PR 的 `viewFailures`、评论限流保留已拿到视图落盘、
    仓库重命名接受、host/number 不匹配丢弃、`assertGenerationOpen`、`deadline`、
    `AbortSignal` 及 `runPrWatchObservationTick`。

### 实测 A/B 验证

- 本地真实 stub `gh` 子进程 A/B 压测（20 与 30 个 PR）：对比子进程 spawn 次数、总
  墙钟耗时与累计/峰值子进程 RSS。
- 真实线上公开 PR 单轮 A/B 对比（10 个 `QwenLM/qwen-code` 公开 PR，有界单次不进
  循环）：校验批量结果与单 PR 结果逐字段 100% 一致，并将实测 spawn 次数、总耗时
  与 GraphQL 配额消耗写入 PR 正文。

### 验收标准

1. 20 个同仓 PR 观察仅触发 1 次 `gh` 视图子进程（若含 >100 check 的 PR 则仅叠加
   批量续页次数）与 1 次 `gh` 评论子进程（16–30 个 PR 为 2 次）。
2. `GitHubPullRequestView` 与 `GitHubPullRequestCommentActivity` 在合成边界矩阵
   与真实公开 PR 上均与单 PR 路径 100% 一致。
3. 全部既有与新增单测、`npm run build`、`npm run typecheck`、
   `check-core-subpath-exports.mjs`、`ts-file-size-ratchet.mjs`、
   `check-test-file-size.mjs` 及变更文件 lint/format 门禁全部通过。
