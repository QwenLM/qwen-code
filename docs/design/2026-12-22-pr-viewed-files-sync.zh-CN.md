# GitHub PR 文件已阅（Viewed）双向同步

- **状态**：已实现（本地分支 `feat/pr-viewed-files-sync`）
- **日期**：2026-12-22
- **语言**：[English](./2026-12-22-pr-viewed-files-sync.md) | 中文
- **相关设计**：[Web Shell PR 右侧栏](./2026-12-19-web-shell-pr-right-panel.zh-CN.md)

## 动机

Web Shell PR 右侧栏的「变更（Changes）」视图可以展示 PR 改动文件清单，但评审者无法看到自己在 GitHub 上已标记为已阅（Viewed）的文件、无法识别因后续提交而失效（`DISMISSED`）的已阅文件，也无法在 Web Shell 内直接勾选/取消已阅。

本设计在现有 GitHub PR 体系上直接对接 GitHub 原生 `viewerViewedState` 与 `markFileAsViewed` / `unmarkFileAsViewed` GraphQL 能力，实现双向同步；不引入本地 SQLite 状态表，也不引入多 Forge 抽象层。

## 设计决策与约束

### 1. Core GitHub API 层（`packages/core/src/utils/github-pr-viewed-files.ts`、`github-prs.ts`）

- **读取（`fetchGitHubPullRequestViewedFiles` / `fetchWorkspaceGitHubPullRequestViewedFiles`）**：
  - 通过 GitHub GraphQL 查询 `repository(owner, name) { pullRequest(number) { id number url headRefOid files(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { path additions deletions viewerViewedState } } } }`。
  - **分页与配额安全**：上限为 3 页 × 100 条（`GITHUB_PR_VIEWED_FILES_MAX_PAGES = 3`，与 `GITHUB_PR_FILES_MAX = 300` 对齐），拒绝空游标与重复游标，支持 `AbortSignal` 及时中止。
  - **跨主机显式传 `host`**：通过 `parseGitHubPullRequestTarget` 解析规范 PR URL，统一经 `ghHostDispatch` 显式透传 `--hostname <hostname>` 或 `GH_HOST=<host:port>`，绝不丢失 host。
  - **严格区分语义（防坑约束）**：
    - `parseGitHubFileViewedState` 仅接受精确的 `'VIEWED' | 'UNVIEWED' | 'DISMISSED'`；缺失、`null` 或未知枚举值保持 `undefined`，绝不强转为 `'UNVIEWED'` 或 `'DISMISSED'`。
    - 任一分页请求失败，或分页过程中 `headRefOid` 发生变化，均返回明确错误，绝不拼接半截状态或不同 commit 的状态。
    - `mergeGitHubPullRequestViewedFiles` 在合并前校验 `headSha` 一致性；不一致时返回 `viewedStateStatus: 'unavailable'`，不误判为 `DISMISSED` 或覆盖已阅态。
- **写入（`setGitHubPullRequestFileViewedState` 及 `markGitHubPullRequestFileAsViewed` / `unmarkGitHubPullRequestFileAsViewed`）**：
  - 调用 `markFileAsViewed` / `unmarkFileAsViewed` GraphQL mutation，且参数统一使用 `-f`（`--raw-field`）而非 `-F`，防止 `@scope/file.ts` 或 `true`/`123` 等路径触发 `gh` 的 `@file` 读取或字面量强转。
  - 未提供服务端已验 `prNodeId` 时自动按 `(owner, repo, number)` 解析 GraphQL PR ID；同时检查 GraphQL `errors` 与 `data.<mutation>.pullRequest.id` 非空，避免静默吞错。
  - 严格区分无权限/只读/认证失败（`forbidden`）、未找到（`not_found`）、路径不可处理（`unprocessable`）、限流（`rate_limited`）、超时（`timed_out`）、CLI 不可用（`cli_unavailable`）及网络/其他失败（`failed`）。

### 2. Daemon 路由与归属（`packages/serve/src/routes/`）

两条路由均归属 **`selected-runtime`**（严格经 `:workspace` 解析，要求受信任工作区运行时且 `generationGuard` 未关闭，绝不回退到主运行时）：

1. **`GET /workspaces/:workspace/github/prs/:number/files`**（扩展既有路由）：
   - 保持按 `(cwd, number, repo)` 的并发请求合并，响应中为文件附加可选 `viewedState`，并附带 `prNodeId` 与 `viewedStateStatus`（`'available' | 'partial' | 'unavailable'`）。
   - 在向解析出的主机发起 GraphQL 查询前强制校验 `isAllowedPrSelectorHost`。
   - 为基础文件读取后的可选已阅查询设置 20 秒总时限（从基础读取开始计时），通过 `AbortSignal` 中止剩余分页，确保在 SDK 默认 30 秒超时前及时返回基础文件清单；预算已耗尽时直接跳过已阅查询。
   - 服务端 PR 节点 ID 缓存按实际读取的 Git 根目录（`cwd`）落入，而非工作区根目录，避免通过 `?cwd=` 读取嵌套仓库时污染同号 PR 的工作区根写入目标。
   - 当已阅状态查询失败或超时时，文件清单仍正常返回 `200`，标记 `viewedStateStatus: 'unavailable'` 且省略 `viewedState`，绝不因读失败把文件误判为 `DISMISSED`。
2. **`POST /workspaces/:workspace/github/prs/:number/files/viewed`**（新增路由 `workspace-github-pr-viewed.ts`，经 `workspace-github-pr-bundle.ts` 注册）：
   - 通过基线 capability tag `workspace_github_pr_viewed_files` 宣告。
   - 经 `deps.mutate({ strict: true })`、受信任工作区校验与 `generationGuard` 保护。
   - 始终在 `runtime.workspaceCwd` 作用域执行（严格白名单校验请求体键，不接收也不落入已离线 worktree `cwd`）。
   - 绝不信任客户端透传的 `prNodeId`；由服务端按 `(rootKey, envFingerprint, repo, prNumber)` 维护有界缓存（由 `GET /files` 填充，缺失时服务端解析，遇 `not_found` 自动淘汰缓存并单次重查），执行前始终校验主机信任（`repoSelectorHostProblem` + `isAllowedHost`）。
   - 将节点 ID 解析与 mutation 写入拆开，在异步解析返回后、启动写入前再次校验工作区 `generationGuard`。
   - 写成功后仅失效 PR 文件在途请求（`invalidatePrFiles`），不误伤 PR 列表、决策与讨论缓存以节约配额。
   - 复用 `mapActionFailureToHttp` 统一映射错误语义（400 / 403 / 404 / 422 / 502 / 503，其中超时写操作 `retryable: false`）。

### 3. SDK 层（`packages/sdk-typescript`）

- 扩展 `DaemonGitHubPullRequestFile`（可选 `viewedState`）与 `DaemonGitHubPullRequestFiles`（可选 `prNodeId`、`viewedStateStatus`）。
- 在 `SERVE_CAPABILITY_REGISTRY` 注册 `WORKSPACE_GITHUB_PR_VIEWED_FILES_CAPABILITY`（`'workspace_github_pr_viewed_files'`），并同步更新 capability parity、测试夹具与集成测试能力清单基线。
- 暴露 `setWorkspaceGitHubPrFileViewed`、`isDaemonWorkspacePrFileViewedResult` 及 `WorkspaceDaemonClient.workspaceGitHubSetPullRequestFileViewed`。

### 4. Web Shell PR 面板（`packages/web-shell/client/components/pr-panel/`）

- 保持 `PrPanelSections.tsx` 对 `@qwen-code/sdk/daemon` 仅做 type-only 导入，确保 `managed-host` bundle 零 daemon 运行时依赖。
- **严守空间成本纪律**：不新增独立工具栏，不新增整行横条。
  - 在既有 `.filesSummary` 头部内联展示紧凑的 `{viewed}/{total}` 进度（仅当已阅数 `> 0` 时出现）；当 `hiddenCount > 0`（超过 300 个文件、尾部文件未读取已阅态）时省略分母（展示 `{viewed} viewed`），避免暗示隐藏文件未阅。
  - 当服务端宣告 `workspace_github_pr_viewed_files` 时，在每个 `.fileRow` 行首增加紧凑的 `role="checkbox"` 勾选控件（桌面 20px 视觉尺寸，手机/粗指针设备扩展至 44px 触控热区）。
  - 对 `VIEWED` 文件行降弱视觉权重（降低不透明度），对 `DISMISSED` 文件行内联展示轻量「已变更（Changed）」提示及悬浮说明。
- **乐观更新与失败回滚**：
  - 勾选时立即乐观更新行状态并仅禁用当前行的勾选控件（`pendingViewedPaths`），不阻塞其他文件并行勾选。
  - 写请求严格停留在 `workspaceCwd` 作用域（仅传 `{ repo }`，不透传 worktree `gitCwd`/`gitSessionId`）。
  - 乐观状态绝不写入已确认已阅态缓存；同一 `headSha` 刷新期间保留待处理锁与在途写入，完成时再应用确认结果或回滚（即使刷新返回 `unavailable` 或旧原始状态）；切换 PR 或 `headSha` 时丢弃旧响应并只释放当前活跃尝试的锁。
  - 写失败时精准回滚至切换前的原始状态（保留 `'DISMISSED'` 或 `undefined`，不强改为 `'UNVIEWED'`），并通过既有反馈条展示清晰错误信息。
  - 刷新返回 `viewedStateStatus === 'unavailable'` 且 `headSha` 未变时，保留已有已知的已确认已阅状态，绝不清空或误标为 `DISMISSED`。

## 验收标准

1. Core 单测覆盖分页上限、跨主机 `--hostname` / `GH_HOST` 透传、严格 `viewerViewedState` 解析、`headSha` 不一致防误判、`-f` 原始路径传递，以及 `markFileAsViewed` / `unmarkFileAsViewed` 各类错误分类。
2. Daemon 路由单测覆盖 `GET /files` 已阅态合并与失败降级（`viewedStateStatus: 'unavailable'`）、`POST /files/viewed` 工作区信任/未知工作区/关闭代际/主机白名单/请求体校验/`prNodeId` 缓存与重查/状态码映射，以及 capability parity 守卫。
3. SDK 单测覆盖请求编码、响应类型守卫与 capability 导出。
4. Web Shell 单测覆盖勾选切换、`VIEWED` 降权、`DISMISSED` 提示、乐观更新与失败回滚（含 `DISMISSED` 恢复）、`unavailable` 且同 `headSha` 保留原态、capability 门控、5 语言 i18n 守卫以及 `managed-host` 零 daemon 边界测试。
