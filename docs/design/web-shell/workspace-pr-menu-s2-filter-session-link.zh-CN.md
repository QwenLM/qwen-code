# Web Shell Workspace PR 菜单优化 — 切片 2：筛选与截断信号及本地 Session/Worktree 联动

[English](workspace-pr-menu-s2-filter-session-link.md) | [简体中文](workspace-pr-menu-s2-filter-session-link.zh-CN.md)

**状态：** 已实现（待评审）
**日期：** 2026-12-15

## 1. 问题背景

Web Shell 当前的 Workspace Pull Requests 标签页调用 `GET /workspaces/:workspace/github/prs` 时不带任何查询参数，后端固定执行 `gh pr list --state open --limit 30`。在活跃大仓库（存在数十至数百个 Open PR）中，用户面临四个高频痛点：

1. **30 条静默截断且缺少服务端筛选：** 用户无法判断仓库是否存在超过 30 条 PR，无法加载更多，也无法在服务端按「我的 PR（`@me`）」、已合并/已关闭状态或搜索关键词检索。
2. **缺少前端即时分诊能力：** 列表内缺少即时本地过滤、快捷视图（我的 PR / 需关注 / 草稿 / 监视中）、排序切换（需关注优先 vs. 最近更新）以及 Stacked PR 目标分支提示（`headRefName → baseRefName`）。
3. **与本地 Session / Worktree 脱节：** PR 行上无法直观看到哪些 PR 已绑定本地会话，无法在列表内直接跳转会话、绑定到当前会话或新建 Worktree 会话；而且在列表中点击启动/恢复 Watch 会强制关闭整个 `GitDialog`，打断连续批量处理多个 PR 的操作流。
4. **按编号绑定 PR 受 30 条上限限制：** `BindSessionPrDialog` 解析 `#N` 时扫描前 30 条 open PR 列表，无法解析第 30 条之后的 open PR 或已合并/已关闭的 PR，尽管 Daemon 已提供 `GET /workspaces/:workspace/github/prs/resolve` 接口。

## 2. 范围与正交边界

本切片与并行推进的 Workspace PR 菜单其他切片严格保持文件与职责正交：

- **本切片范围（Slice 2）：**
  - Core 层 `fetchGitHubPullRequests` 扩展 `state` / `author` / `search` / `limit` 选项、防旗标与控制字符注入的严格参数校验，以及 `MERGED` / `CLOSED` 状态映射核验。
  - Daemon 路由 `GET /workspaces/:workspace/github/prs` 的 query 解析与校验、组合缓存键与有界驱逐，以及 `truncated` / `limit` 响应字段。
  - TypeScript SDK 新增 `DaemonGitHubPullRequestsQuery`（前向兼容 Slice 1 的 `refresh?: boolean`）及 `DaemonGitHubPullRequestList` 的可选 `truncated` / `limit` 字段。
  - Web Shell 独立筛选排序与 Stacked PR 纯逻辑模型、筛选栏与截断「加载更多」（30 → 60 → 100）提示条、本地会话关联徽标与行内操作菜单、`GitDialog` 内启动/恢复 Watch 不再关弹窗、以及 `BindSessionPrDialog` 优先调用 resolve 接口并兼容旧 Daemon 回退。
  - 独立 5 语言（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）i18n 文案模块与 transcript 导出桩模块。
- **范围之外：**
  - `WorkspaceMenu.tsx`、`BranchPickerPopover.tsx`、`WorkspaceDetailsTooltip.tsx` 及后端 `refresh` 强制刷新缓存绕过逻辑（归属 Slice 1）。
  - 创建 PR 的 Draft 开关与 `/pr-template` 路由（归属 Slice 3）。
  - `App.tsx` 改动（保持 0 行改动，直接复用 `GitDialog` 已有 `sessionId`、`onOpenSession`、`onNewWorktreeSession` props）。

## 3. Core 与 Daemon 后端设计

### 3.1 Core：`packages/core/src/utils/github-prs.ts`

- 导出常量 `MAX_PR_LIST_LIMIT = 100`、`MAX_PR_LIST_SEARCH_LENGTH = 256` 与类型 `GitHubPullRequestListState = 'open' | 'closed' | 'merged' | 'all'`。
- 扩展 `FetchGitHubPullRequestsOptions`：`author?: string`、`search?: string`、`state?: GitHubPullRequestListState`、`limit?: number`。
- 在 `FetchGitHubPullRequestsResult` 的 `failed` 分支新增可选 `reason?: 'invalid_query'`，供路由层按机器可读字段可靠区分 400 调用方参数错误与 502 上游 `gh` 错误。
- 导出共享校验辅助函数（`isValidGitHubPrAuthor`、`isValidGitHubPrListState`、`isValidGitHubPrSearch`、`validateGitHubPrListOptions`）：
  - `state`：仅允许 `'open' | 'closed' | 'merged' | 'all'`。
  - `author`：仅允许 `'@me'` 或合法 GitHub 登录名 `/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/`。
  - `search`：禁止任何 ASCII 控制字符（`0x00–0x1F`、`0x7F`，含 NUL）、trim 后非空、长度 `<= 256` 且 trim 后不得以 `'-'` 开头；传给 `gh` 时采用 `--search=<value>` 形式提供纵深防御，彻底杜绝选项旗标注入。
  - `limit`：常规查询限定正整数 `1..100`（内部 `slim: true` 后台回填调用方如 `session-pr-refresh.ts` 保留 `1..1000` 上限，确保向后兼容）。
- 校验逻辑在查找 git root 与 spawn `gh` **之前**执行，非法查询直接返回 `{ kind: 'failed', reason: 'invalid_query', ... }`，零子进程开销。
- `parseGhPrList` 在判断 `isDraft` 之前优先处理 `MERGED` → `'merged'` 与 `CLOSED` → `'closed'`，确保已关闭的草稿 PR 不会被误映射为 `'open'` 或 `'draft'`。

### 3.2 Daemon 路由：`GET /workspaces/:workspace/github/prs`

- **所有权分类：** 选定运行时作用域（`selected-runtime`，经 `resolveWorkspaceRuntimeFromParam` 与 `requireTrustedWorkspaceRuntime` 校验）。未知或未信任工作区在参数解析与 `gh` 调用前分别返回 `400` / `403`，绝不回退到主运行时。
- **Query 参数校验：** 解析可选的 `state`、`author`、`search`、`limit`。重复数组参数、空值（如 `?author=`）、越界或非整数 `limit`（`< 1` 或 `> 100`）、未知 `state`、非法 `author`、含控制字符/前导 `-`/超长 `search` 均直接返回 `400`（`errorKind: 'parse_error'`、`code: 'invalid_pr_list_query'`），绝不触发 `gh`。未声明的扩展 query 参数（例如 Slice 1 的 `refresh`）由本切片忽略，保证并行切片合流零冲突。
- **有界组合缓存：** 按 `(workspaceId, workspaceCwd, state, author, search, limit)` 组合分键缓存，上限 `MAX_PR_LIST_CACHE_ENTRIES = 64`（路由依赖支持注入上限以便单测确定性验证）。写新键触顶时先清理已过期条目，仍满则驱逐最老条目，防止不同搜索词导致进程内存无限增长。
- **截断信号：** `200 OK` 响应在保留 `v`、`workspaceCwd`、`available`、`pullRequests` 的基础上，新增 `truncated: result.pullRequests.length >= effectiveLimit` 与 `limit: effectiveLimit`。

### 3.3 TypeScript SDK

- `DaemonGitHubPullRequestList` 新增可选 `truncated?: boolean` 与 `limit?: number`。
- 新增 `DaemonGitHubPullRequestsQuery`：`{ state?: 'open' | 'closed' | 'merged' | 'all'; author?: string; search?: string; limit?: number; refresh?: boolean }`。
- 更新 `workspaceGitHubPullRequests(query?: DaemonGitHubPullRequestsQuery)` 序列化查询参数，同时严格控制 `DaemonClient.ts` 净增 ≤ 15 行。

## 4. Web Shell 前端设计

### 4.1 纯筛选、排序与 Stacked PR 模型（`github-prs-filter-model.ts`）

- **本地即时过滤（`matchesPrLocalSearch`）：** 按空白分词执行不区分大小写的 AND 匹配，覆盖 `#number`、`number`、`title`、`headRefName`、`baseRefName` 与 `author`。
- **快捷视图：**
  - `all`：当前状态下的全部已加载 PR。
  - `mine`：触发服务端 `author: '@me'` 查询，彻底解决大仓前 30 条看不到自己 PR 的问题。
  - `attention`：`checks === 'failing' || reviewDecision === 'changes_requested'`。
  - `draft`：`state === 'draft'`。
  - `watching`：PR 规范 URL 命中 `AutofixPrContext.watchIndex` 中活跃阶段（`watching`、`fixing`、`abandonedFix`）。
- **排序切换：** `attentionFirst`（CI 失败最优先，其次需修改，再按 `updatedAt` 倒序与 PR 编号倒序）与 `updated`（仅按 `updatedAt` 倒序，相等时保留服务端顺序）。
- **Stacked PR 分支展示（`formatPrBranchDisplay`）：** 当 `baseRefName` 存在、与 `headRefName` 不同且不是常见默认分支（`main`、`master`）时，展示 `headRefName → baseRefName`。
- **服务端搜索净化（`sanitizeServerSearchQuery`）：** 仅当去除首尾空白后的输入满足后端安全校验规则时才派发服务端 `--search`；包含前导 `-` 等输入仍在本地生效而不触发 400 报错。本地专用提示仅在输入以 `-` 开头时展示，搜索输入框长度上限为 256 字符。
- **服务端搜索权威性：** 当服务端已返回当前精确已提交搜索词（净化后相同）的结果时，以其匹配集合（含标题/正文/评论等自由文本）为准，不再用较窄的本地字段匹配器二次过滤；在防抖尚未提交或本地专用（前导 `-`）查询场景下仍即时执行本地过滤。

### 4.2 筛选栏与截断提示条（`GitHubPrsFilterBar.tsx`）

- 搜索输入框支持本地即时过滤、按 Enter 立即发起服务端搜索、400ms 防抖自动服务端搜索及一键清除。
- 状态分段切换（`Open` / `Merged` / `Closed`）与排序切换（需关注优先 / 最近更新）。
- 快捷筛选芯片（全部 / 我的 PR / 需关注 / 草稿 / 监视中），客户端可判定芯片显示实时数量。
- 当 `list.truncated === true` 时展示明确提示条，并提供「加载更多」按钮将 `limit` 逐步提升（`30 → 60 → 100`）。
- 重新拉取（防抖搜索、切换状态、加载更多）期间保留已加载行继续渲染，不替换成加载占位符。

### 4.3 本地 Session 与 Worktree 联动（`github-prs-session-links.ts`、`GitHubPrRowActions.tsx`）

- 通过现有 `useWorkspace()` 读取 `actions?.listPrLinks`（不向 `@qwen-code/web-shell/daemon-react-sdk` 新增顶层 named import，完全兼容现有 partial mock 测试），并尝试用 `listWorkspaceSessions({ pageSize: 100 })` 补充可读会话标题；当 `listPrLinks` 不可用或仅返回部分数据时优雅回退至会话摘要中的 `prs` 绑定。
- 命中本地关联会话的 PR 行展示可点击会话徽标，点击后跳转到对应会话并关闭 `GitDialog`。
- 每行右侧新增基于 `components/ui/dropdown-menu`（自带 `useWebShellPortalRoot()`）的紧凑「更多操作」菜单：
  - 跳转到已关联会话（如有）。
  - 新建 Worktree 会话处理该 PR（尽力将 PR 上下文摘要写入剪贴板、调用 `onNewWorktreeSession` 并关闭弹窗）。
  - 绑定到当前会话（存在活跃 `sessionId` 且尚未绑定该 PR 时调用 `updateSessionMetadata(sessionId, { pr })`，成功后立即更新行内会话徽标并展示内联反馈）。
  - 复制 PR 链接 / 复制分支名（`headRefName`）并提供瞬时反馈。
  - 在 GitHub 打开。
- `GitDialog.tsx` 将 `sessionId`、`onOpenSession`、`onNewWorktreeSession` 传入 `GitHubPrsContent`，并移除 `onActionTriggered={onClose}`，使启动或恢复 Watch 保持弹窗打开，支持连续处理多个 PR。

### 4.4 `BindSessionPrDialog.tsx` 突破 30 条上限

- 解析裸编号（`123` 或 `#123`）时，优先调用 `client.workspaceByCwd(workspaceCwd).workspaceGitHubResolvePullRequest(String(number))`，支持任意 open / merged / closed PR。
- 解析失败使用针对解析路径的提示文案（指向 GitHub CLI / 环境，如 `gh auth status`、超时），不再误报为列表加载失败；仅旧版列表回退路径才提及 PR 列表。
- 当该方法不存在或旧版 Daemon 返回 `404` / `405` / `501` 时，静默回退至原有带缓存的 `workspaceGitHubPullRequests()` 列表查找。

### 4.5 独立 i18n 模块

- 新增独立文案模块 `workspace-prs-s2-messages.ts` 覆盖全部 5 个 locale（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`），配套 `workspace-prs-s2-messages.transcript-stub.ts` 并在 `packages/web-shell/vite.lib.config.ts` 注册别名，保证 transcript 导出包零体积增长。

## 5. 安全性、约束与风险

- **防命令与旗标注入：** `author` 限定 `'@me'` 或 GitHub 登录名字符集；`search` 拒绝控制字符/NUL、限制 256 字符、拒绝前导 `-` 并通过 `--search=<value>` 传参；HTTP 路由与 Core 层双重拦截，非法请求零子进程 spawn。
- **缓存内存有界：** 组合键缓存限制 64 条，超限先清过期再驱逐最老条目。
- **跨切片合流安全：** 零改动 `App.tsx`、`WorkspaceMenu.tsx`、`BranchPickerPopover.tsx`、`WorkspaceDetailsTooltip.tsx` 及 PR 创建路由；`DaemonClient.ts` 净增 ≤ 15 行且前向兼容 `refresh?: boolean`。
- **残余风险：** GitHub 的 `gh pr list --search` 依赖 GitHub 搜索索引，对刚创建几秒内的新 PR 可能短暂延迟；前端保留本地即时过滤可缓解感知延迟。

## 6. 验证计划与验收标准

1. **单元与组件测试：**
   - Core：`author`/`search`/`state`/`limit` 校验与 `gh` 参数拼接、非法查询零 spawn、`MERGED`/`CLOSED`（含已关闭草稿）映射。
   - CLI 路由：畸形/数组/空 query 返 400 且零 `gh` spawn、组合缓存键隔离、有界驱逐、`truncated` 与 `limit` 响应字段。
   - SDK：查询参数序列化（含 `refresh`）。
   - Web Shell：筛选/排序/Stacked PR 模型、会话联动索引与回退、`GitHubPrsDialog` 交互与截断加载、`GitDialog` 点 Watch 不关弹窗而跳转会话关弹窗、`BindSessionPrDialog` 优先 resolve 与 404 回退、5 语言 i18n 门禁与 transcript stub 校验。
2. **真实环境验证：**
   - 隔离 `HOME`/`QWEN_HOME` 启动真实 `qwen serve` + PATH 前置假 `gh`，端到端验证 `state`/`author=@me`/`search`/`limit`/`truncated` 及非法参数 400 零 `gh` spawn。
   - 真实无头 Playwright Chromium 验证筛选栏、我的 PR、Stacked PR 展示、截断提示条、会话徽标、行内操作菜单与连续 Watch 不关弹窗，并产出真实前后对照截图。
3. **静态与仓库门禁：**
   - 受影响包构建、`typecheck`、`prettier --check`、`eslint --max-warnings=0`、`scripts/ts-file-size-ratchet.mjs`、`check-i18n` 与 `web-templates` 文档包体积门禁全部通过。
