# Web Shell Workspace PR 菜单优化 — Slice 1：直达入口、刷新与错误恢复、缓存与取消加固及移动端排版

[English](workspace-pr-menu-s1-entries-refresh.md) | [简体中文](workspace-pr-menu-s1-entries-refresh.zh-CN.md)

状态：已实现（共 3 切片中的第 1 切片，已与 Slice 2/3 集成）
日期：2026-12-15

## 1. 问题背景与现状

Web Shell 已在 `GitDialog` 中提供 Pull Requests 标签页，后端由 `GET /workspaces/:workspace/github/prs` 与 `POST /workspaces/:workspace/github/prs/create` 支撑。但在多工作区和高频移动端使用中仍存在四类明显痛点：

1. **入口隐蔽**：用户只能通过 `/prs` 命令或先打开其他 Git 视图再切换标签间接访问工作区 PR 列表；侧边栏 `WorkspaceMenu` 与 `BranchPickerPopover` 均缺少 `Pull requests` 直达入口，且 `GitDialog` 副标题不标识当前查看的工作区。
2. **数据陈旧且错误不可诊断**：`GitHubPrsContent` 仅在挂载时拉取一次，缺少最后更新时间、手动刷新按钮和失败重试入口；后端返回的脱敏诊断信息 `error.body.error` 在前端被统一吞成一句笼统的失败提示。
3. **后端缓存、失效与取消链路不完整**：
   - `GET /workspaces/:workspace/github/prs` 直接以原始 `workspaceCwd` 作为缓存键，同一 Git 仓库的不同子目录/检出无法复用缓存，浪费共享的 `gh` 配额。
   - 响应缺少 `fetchedAt` 时间戳，也不支持 `?refresh=1` 强制绕过 TTL 缓存。
   - `POST /workspaces/:workspace/github/prs/create` 创建 PR 成功后未失效列表缓存，导致新 PR 在 TTL 过期前不可见。
   - `GET /workspaces/:workspace/github/prs` 未校验 `runtime.generationGuard?.assertOpen()`，也未将客户端断连取消信号（`AbortSignal`）传播至 `fetchGitHubPullRequests`。
4. **窄屏与触屏体验不佳**：在 375px 手机视口下，`.prRow` 将链接与右侧按钮硬排在一行且 `.prTitle` 强制 `white-space: nowrap`，导致标题被挤成寥寥数字符；在 `pointer: coarse` 触屏环境下，`GitDialog` 标签页、刷新/重试按钮及 PR 行操作热区存在低于 44px 渲染高度的问题。

## 2. 目标与非目标

### 目标（Slice 1）

- 为 `WorkspaceMenu`（桌面与触屏）及 `BranchPickerPopover`（覆盖 `WorkspaceDetailsTooltip`、`EnvironmentPanel`、`ChatEditor`）补齐受 `workspace_github_prs` capability 门控的 `Pull requests` 直达入口，经 `WorkspaceSection`、`WebShellSidebar`、`App` 薄透传至 `setGitDialog({ workspaceCwd, view: 'prs' })`。
- 在 `GitDialog` 的 `DialogShell` `subtitle` 中拼接经 `disambiguateWorkspaceLabels` 消歧后的当前工作区标签（基于非 live 的能力工作区列表），让多工作区场景一眼辨识目标仓库。
- 加固 `GET /workspaces/:workspace/github/prs` 与 `POST /workspaces/:workspace/github/prs/create`：
  - 通过 `findGitRoot(workspaceCwd) ?? workspaceCwd` 归一化缓存键。
  - 在 `ok` 响应中携带 `fetchedAt`（epoch 毫秒）。
  - 支持 `?refresh=1`（及 `?refresh=true`）绕过已有 TTL 缓存，同时保留并发请求的单飞去重。
  - `POST /create` 成功时立即清除 `workspaceCwd` 与 `cwd` 对应 gitRoot 的列表缓存。
  - 在异步请求前后检查 `runtime.generationGuard?.assertOpen()` 并交由 `sendGenerationClosedError` 处理。
  - 引入带引用计数保护的 `AbortController` 取消传播：仅当共享同一次 in-flight 请求的**全部** HTTP 订阅者断开（`res.on('close')` 且 `!res.writableEnded`）时才 `abort()`，绝不因客户端 A 关闭弹窗而中止客户端 B 正在等待的共享请求。
- 扩展 SDK：`DaemonGitHubPullRequestList` 增加 `fetchedAt?: number`，`DaemonGitHubPullRequestsQuery` / `workspaceGitHubPullRequests` 在保留 Slice 2 既有 `state`/`author`/`search`/`limit` 查询字段的基础上增加 `refresh?: boolean` 与 `signal?: AbortSignal`。
- 新建轻量辅助模块 `GitHubPrsToolbar`：提供相对更新时间与定时刷新、手动刷新按钮（刷新期间保留已有列表不白屏）、刷新失败顶部非阻断式提示条（含脱敏错误与重试），以及首次加载失败的脱敏错误诊断（透传 `error.body.error`）与重试按钮。
- 适配移动端窄屏（`max-width: 640px`）换行与 2 行标题截断，确保粗指针（`pointer: coarse`）下标签页、刷新/重试按钮与 PR 行操作热区渲染高度 ≥ 44px。
- 新增独立且配置 transcript stub 的 5 语种 i18n 模块（`workspace-prs-s1-messages.ts`，覆盖 `en`、`zh-CN`、`zh-TW`、`ru`、`ar`），使文案目录不进入导出 HTML 文档渲染器，同时保持文档渲染器体积在门禁预算内。

### 非目标与正交边界

- **Slice 2（筛选与查询）**：不添加 `state`、`author`、`search`、`limit` 等查询参数和前端筛选控件；保留 `GitHubPrsContent` 工具栏下方结构清晰，便于 Slice 2 独立接入。
- **Slice 3（创建 PR 表单优化）**：不修改 `GitDialog.tsx` 的 Create PR 表单（如 `draft`、PR 模板及 `/pr-template` 路由）。
- 严控超大文件净增：`App.tsx` 与 `WebShellSidebar.tsx` 净增严格 `≤ 20` 行，`DaemonClient.ts` 净增严格 `≤ 10` 行，遵守 `scripts/ts-file-size-ratchet.mjs`。

**合并后集成说明**：Slice 2 与 Slice 3 已合入 `main`。本分支保留了 Slice 2 的筛选/搜索/排序/Session 联动控件，以及 Slice 3 的站内 PR 详情页与 `+ New PR` 快捷入口。`+ New PR` 按钮通过 `GitHubPrsToolbar` 的可选 `leadingAction` 槽位挂载；点击 PR 行进入站内详情，而行内外部链接按钮仍保留直接打开 GitHub 的行为。

## 3. 总体设计与关键决策

### 3.1 前端直达入口与副标题

- `WorkspaceMenu`：`WorkspaceMenuActions` 增加可选 `openPullRequests?: () => void`，并在 `hasWorkspaceMenuActions` 中计入；在主操作分组中以 `GitPullRequestIcon` + `t('githubPrs.title')` 渲染入口。桌面下拉菜单与触屏抽屉共用同一分组构造，触屏模式自动应用 `min-h-11`（≥ 44px）。
- `BranchPickerPopover`：增加可选 `onOpenPrs?: () => void`，在操作区紧邻 `View changes` / `History` 渲染 `Pull requests` 按钮（`data-testid="branch-picker-prs"`、`GitPullRequestIcon`），点击后调用 `onOpenPrs()` 并 `onOpenChange(false)`。触屏 sheet 样式已为 `.actionItem` 设定 `min-height: 44px`。
- 极薄透传链：
  - `WorkspaceDetailsTooltip`：`gitActions` 增加可选 `onOpenPrs`，透传给 `BranchPickerPopover`。
  - `WorkspaceSection`：增加可选 `onOpenGitPrs?: (workspaceCwd: string) => void`，接入 `gitActions.onOpenPrs`。
  - `WebShellSidebar`：增加可选 `onOpenGitPrs?: (workspaceCwd: string) => void`，按 `projectFeaturesEnabled` 且 workspace 或 connection capability 含 `workspace_github_prs` 门控，传给 `WorkspaceSection`，并在 `ws.trusted && realPath && !ws.ssh` 时挂入 `menuActions.openPullRequests`（移动端打开时同时收起抽屉 `onMobileClose?.()`）。
  - `EnvironmentPanel` 与 `ChatEditor`：增加可选 `onOpenGitPrs` / `onOpenPrs`，透传至 `BranchPickerPopover`。
  - `App`：提供引用稳定的 `handleOpenPrs`（保留 `gitCwd: sessionWorktree?.path`，以便切换到 Changes/History 标签页时维持 worktree 上下文），分别接线到 `WebShellSidebar`、`EnvironmentPanel` 与 `ChatEditor`，并让本地 `/prs` 命令复用 `handleOpenPrs()`，使所有入口共享同一 worktree 感知的 `gitCwd`。
- `GitDialog`：基于非 live 的 `capabilities.workspaces` 用 `disambiguateWorkspaceLabels` 计算消歧后的工作区标签（与侧边栏一致，未命中时回退到 `workspaceBasename(workspaceCwd)`），向 `DialogShell` 传入 `subtitle={subtitle ? `${workspaceLabelText} · ${subtitle}` : workspaceLabelText}`。

### 3.2 后端缓存、刷新、失效与引用计数取消

在 `packages/cli/src/serve/routes/workspace-github-prs.ts` 中：

- **缓存键归一化**：`resolvePrCacheKey(cwd: string): string` 返回 `findGitRoot(cwd) ?? cwd`，其中 `findGitRoot` 从 `@qwen-code/qwen-code-core/utils/gitUtils.js` 引入。
- **缓存条目结构**：

  ```ts
  interface CachedPrsOutcome {
    result: FetchGitHubPullRequestsResult;
    fetchedAt: number;
  }

  interface PrsCacheEntry {
    promise: Promise<CachedPrsOutcome>;
    settled: boolean;
    settledAt: number | null;
    abortController: AbortController;
    activeSubscribers: number;
  }
  ```

- **强制刷新与单飞去重语义**：
  - `refresh = req.query.refresh === '1' || req.query.refresh === 'true'`。
  - 若 `existing` 存在且 `!existing.settled`（已有请求在途），无论是普通请求还是 `?refresh=1` 均复用 `existing` 实现单飞去重。
  - 若 `existing` 存在且 `existing.settledAt !== null`：
    - 非强制刷新且 `now - existing.settledAt < ttlMs` 时直接命中缓存返回，无需注册取消订阅。
    - 强制刷新或缓存过期时创建新的在途 `PrsCacheEntry` 并写入 `cache.set(cacheKey, entry)`。
  - 在 `entry.promise` 链内等待 `fetchGitHubPullRequests(workspaceCwd, env, { signal: abortController.signal })` 返回后：
    - 记录 `const fetchedAt = Date.now()`。
    - 仅当 `result.kind === 'ok'` 且 `cache.get(cacheKey) === entry` 时回填 `entry.settledAt = fetchedAt`。
    - 否则若仍是当前条目则立即 `cache.delete(cacheKey)`，不缓存失败或 `not_a_repo` 结果。
    - 返回 `{ result, fetchedAt }`。
- **引用计数订阅取消**：
  - 当 HTTP 请求挂载到在途条目（`!entry.settled`）时，递增 `entry.activeSubscribers` 并注册 `res.on('close', onClose)`。
  - 通过幂等的一次性 `releaseSubscriber(disconnected: boolean)` 防止重复递减：
    - `res.on('close')` 触发且 `!res.writableEnded` 时调用 `releaseSubscriber(true)`。
    - `finally` 中调用 `releaseSubscriber(false)`。
    - 仅当 `disconnected && !entry.settled && entry.activeSubscribers === 0` 时，同步从 `cache` 移除该条目并调用 `entry.abortController.abort()`。
  - 先同步删缓存再 `abort()`，保证随后立刻到达的新请求不会误挂到已中止的旧条目上。
  - 若订阅者 A 断开时订阅者 B 仍在等待，`activeSubscribers` 从 `2` 降至 `1`，不会触发 `abort()`，订阅者 B 正常收到 `200 OK`。
- **Generation 守卫与响应写入安全**：
  - 在进入 `getPullRequests` 前及 `await entry.promise` 返回后均调用 `runtime.generationGuard?.assertOpen()`，异常由 `sendGenerationClosedError(res, err)` 统一处理。
  - `await` 返回后若 `res.writableEnded || res.destroyed` 直接静默返回，不向已断开响应写入。
- **创建 PR 后失效缓存**：
  - `POST /workspaces/:workspace/github/prs/create` 在 `result.kind === 'ok'` 时，对 `runtime.workspaceCwd` 与（若不同）`cwd` 均调用 `invalidatePrsCache`，删除所有归一化 git root 命中上述任一根路径的缓存查询变体。
  - 若创建期间有更早发起的在途 `GET` 尚未落定，其完成时的 `cache.get(cacheKey) !== entry` 校验会阻止旧数据回写缓存。

### 3.3 SDK 扩展

- `packages/sdk-typescript/src/daemon/types.ts`：`DaemonGitHubPullRequestList` 增加可选字段 `fetchedAt?: number`；`DaemonGitHubPullRequestsQuery` 在保留 Slice 2 的 `state`/`author`/`search`/`limit` 字段基础上增加 `refresh?: boolean` / `signal?: AbortSignal`。
- `packages/sdk-typescript/src/daemon/DaemonClient.ts`：`workspaceGitHubPullRequests(query?: DaemonGitHubPullRequestsQuery)` 在 `query?.refresh` 为真时请求 `/github/prs?refresh=1`，并将 `query?.signal` 透传给 `workspaceJsonRequest`。
- 在服务端能力注册表（`packages/sdk-typescript/src/daemon/capabilities.ts`）登记 `workspace_github_prs_refresh`，并同步 CLI parity 表、Web Shell chat-capability 映射、server 单测清单、集成能力信封与协议文档，供客户端在发送刷新参数或展示刷新入口前预检。

### 3.4 前端顶部工具栏、无白屏刷新、错误诊断与移动端排版

- 新建 `packages/web-shell/client/components/dialogs/GitHubPrsToolbar.tsx`：
  - `GitHubPrsToolbar`：展示基于 `fetchedAt` 的相对更新时间（`timeAgo(fetchedAt / 1000, nowSec, language)`，每 30 秒刷新并在 `fetchedAt` 变化时立即同步）和手动「刷新」按钮（仅在 workspace 声明 `workspace_github_prs_refresh` 时显示；`aria-busy={refreshing || undefined}`，刷新中图标旋转），并在存在 `refreshError` 时于列表顶部展示非阻断式 `role="alert"` 错误条（含脱敏详情与「重试」按钮）。可选 `leadingAction` 槽位用于承载合并后的 Slice 3 `+ New PR` 按钮；旧版 daemon 既无该能力也无 `fetchedAt` 且无前置操作时省略空的工具栏条。
  - `GitHubPrsErrorState`：用于首次加载失败态，区分 `github_cli_unavailable` 引导文案与 `github_prs_failed` 标题，透传展示后端已脱敏的 `error.body.error` 纯文本（若旧版后端附带与本地化引导重复的固定英文句则予以抑制，避免同一提示出现两次），并提供「重试」按钮。
- 更新 `GitHubPrsDialog.tsx` 中的 `GitHubPrsContent`：
  - 区分首次 `loading` 与增量 `refreshing`、首次 `error` 与刷新 `refreshError`，保证刷新期间保留已有列表不白屏。
  - 每次请求维护递增序号与独立 `AbortController`，组件卸载或 `workspaceCwd` 切换时主动 `abort()`，将取消传播至后端并防止乱序覆盖。
  - 点击「刷新」调用 `workspaceGitHubPullRequests({ refresh: true, signal })` 并保持 `list` 在屏幕上继续渲染；若能力列表不含 `workspace_github_prs_refresh` 则隐藏刷新按钮且重试请求不携带 `refresh` 参数。
  - 只要 `list?.available === true`（包括空列表）均展示工具栏，方便用户随时手动刷新。
- 移动端样式（`GitHubPrsDialog.module.css` & `GitDialog.module.css`）：
  - `@media (max-width: 640px)`：`.prRow` 转为纵向布局（`flex-direction: column; align-items: stretch`），`.prTitle` 支持最多 2 行截断（`-webkit-line-clamp: 2`），工具栏与错误条允许自然折行，右侧按钮装入 `.prRowActions` 独立换行，不再挤压标题。
  - `@media (pointer: coarse)`：`GitDialog` 的 `.tab`、刷新/重试按钮及 `.prMain` 均强制 `min-height: 44px`。

### 3.5 独立 i18n 模块

- 新增 `packages/web-shell/client/components/dialogs/workspace-prs-s1-messages.ts` 及 `workspace-prs-s1-messages.transcript-stub.ts`，导出 `WORKSPACE_PRS_S1_MESSAGES_{EN,ZH,ZH_TW,RU,AR}`，包含 5 个 key：
  - `githubPrs.refresh`
  - `githubPrs.refreshing`
  - `githubPrs.retry`
  - `githubPrs.updatedAt`
  - `githubPrs.refreshFailed`
- 在 `i18n.tsx`、`i18n-zh-cn.ts`、`i18n-zh-tw.ts`、`i18n-ru.ts`、`i18n-ar.ts` 与 `vite.lib.config.ts`（`TRANSCRIPT_STUBS`）中完成注册，并补充 `workspace-prs-s1-messages.test.ts` 校验全部 5 语种键集合一致与渲染非空。

## 4. 约束、风险与缓解

- **共享 `gh` 配额保护**：通过 gitRoot 共享缓存键与并发 `?refresh=1` 单飞去重避免重复拉起 `gh`。
- **防止误杀共享订阅者**：引用计数确保仅在 `activeSubscribers === 0` 且请求未落定时触发 `abort()`。
- **错误信息安全脱敏**：前端仅展示后端 `GET /workspaces/:workspace/github/prs` 内联构造的脱敏 `error.body.error`——依次经 `redactKnownValue`（脱敏已知 `gh` 二进制）、`sanitizeMessage`（脱敏 workspaceCwd 与 gitRoot）、`sweepAbsolutePaths`（清扫残余绝对路径）并按 `GITHUB_PR_ERROR_MESSAGE_MAX` 截断后再经 HTTP 返回，前端以纯文本节点渲染。
- **文件体积棘轮约束**：`App.tsx`、`WebShellSidebar.tsx`、`DaemonClient.ts` 严格控制在预算内；后端新增测试按主题拆分至独立兄弟测试文件，避免触发 `.github/scripts/check-test-file-size.mjs`。
- **文档导出体积门禁**：通过 `vite.lib.config.ts` 的 `TRANSCRIPT_STUBS` 对新文案模块进行 stub，使其文案目录不进入 `packages/web-templates` 文档导出渲染器并保持体积门禁通过（空的 transcript stub 仅带来可忽略的模块开销，处于预算余量内）。

## 5. 验证计划与验收标准

1. **静态检查与构建门禁**：
   - 受影响包（`@qwen-code/sdk`、`@qwen-code/web-shell`、`@qwen-code/web-templates`、`@qwen-code/qwen-code`）的 `build` 与 `typecheck`。
   - `prettier --check`、`eslint --max-warnings=0`、`node scripts/ts-file-size-ratchet.mjs`、`node .github/scripts/check-test-file-size.mjs`、`npm run check-i18n`。
2. **单元测试**：
   - CLI 路由单测：`fetchedAt` 返回与缓存命中一致性、同仓不同子目录共享缓存键、`?refresh=1` 强制刷新与并发单飞、`POST /create` 清除 `workspaceCwd` 和 `cwd` 缓存、`generationGuard` 前后拦截、单订阅者断开触发 `AbortSignal`、双订阅者仅断开 A 不杀 B、双订阅者均断开触发 `AbortSignal`。
   - SDK `DaemonClient` 单测：默认路径、`{ refresh: true }` 携带 `?refresh=1`、`{ signal }` 透传及 `fetchedAt` 类型。
   - Web Shell 单测：`WorkspaceMenu`（桌面与触屏）、`BranchPickerPopover`、`WorkspaceDetailsTooltip`、`GitDialog` 工作区副标题、`GitHubPrsDialog`（更新时间、无白屏刷新、刷新失败提示条与重试、首次脱敏错误与重试、卸载取消）及 `workspace-prs-s1-messages.test.ts`（全部 5 语种）。
3. **真实环境验证**：
   - 使用隔离 `HOME`/`QWEN_HOME` 启动真实 `packages/cli/dist/index.js serve` 与 PATH 前置假 `gh`，实测 HTTP 契约（`fetchedAt`、`?refresh=1`、缓存共享、`/create` 失效、真实 TCP 断开取消与共享订阅者保护）。
   - 使用真实 Playwright Chromium 在桌面与 375px 触屏手机视口下验证直达入口、刷新、错误恢复、窄屏 2 行标题排版及 `pointer: coarse` ≥ 44px 渲染盒高度，并截取真实前后对比图用于 PR 正文。
