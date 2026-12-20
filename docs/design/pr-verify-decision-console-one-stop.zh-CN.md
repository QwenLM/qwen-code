# Web Shell PR 验证结论与决策台一站式闭环（第一批：V1 + V2）

[English](pr-verify-decision-console-one-stop.md) | [简体中文](pr-verify-decision-console-one-stop.zh-CN.md)

**状态：** 已在本地分支 `feat/pr-verify-one-stop-v1-v2` 完成实现（第一批：V1 + V2）；第二批（V3 + V4）列入后续计划。

## 问题陈述

在 Qwen Code Daemon Web Shell（桌面端与移动端）管理 PR 时，用户经常仅仅为了查看 GitHub 上的沙箱验证评论是否已达到 `passed:merge_ready`，以及顺手完成 Approve / Merge，而被迫点击链接跳转到 GitHub。尽管代码库中已经存在基于评论的验证结论解析（`packages/core/src/utils/pr-comment-insights.ts`）以及支持 Approve、Merge、Auto-merge、Dismiss、Update Branch、重跑失败 CI 的应用内 PR 决策台（`PrDecisionConsole.tsx`），第一批仍有两处核心断层逼着用户跳出 Web Shell：

1. **会话内点击 PR 链接仍直跳 GitHub，无法一键进入应用内决策台。** 侧栏徽章、会话顶栏、会话详情弹层、移动端 ActionSheet PR 行、会话总览、事件收件箱、会话选择器行和 Watch 行上的 PR 入口要么直接外链打开，要么无法直达 `GitDialog` 中的目标 PR。
2. **PR 决策台未展示结构化验证结论与完整验证报告正文。** `fetchWorkspaceGitHubPullRequestDecision` 原先仅查询 `comments(last: 10)` 且仅在 `recentComments` 保留短摘录；同时 `PrDecisionConsole` 在工作区未配置 `.qwen/pr-automation-reports.json` 时默认不展示自动化报告区域。

## 目标

- **V1 — PR 决策台一键直达：** 在桌面端和移动端的 Web Shell 会话相关 PR 入口，普通单击原地打开 `GitDialog` 并直达该 PR 的 `GitHubPrDetailView` 与 `PrDecisionConsole`；同时保留明确的外链小图标以及修饰键/中键点击（`Cmd`/`Ctrl`/`Shift`/`Alt` 或鼠标中键）在新标签页打开 GitHub。
- **V2 — 决策台贯通结构化验证结论与完整报告正文：** 在 `fetchWorkspaceGitHubPullRequestDecision` 中解析受信任发布者的验证评论，经 Daemon 路由与 TypeScript SDK 暴露 `decision.verification`；在 `PrDecisionConsole` 顶部呈现紧凑验证卡片，清晰区分 `Merge Ready` / `Failed` / `Running` / `Stale` 状态并支持默认折叠、按需展开完整报告正文；对同源自动化报告去重；同时为本仓补齐 `.qwen/pr-automation-reports.json` 规则并保持机制对其他仓库通用。

## 范围边界

### 本批包含（第一批：V1 + V2）

- 在 `SessionPrBadge.tsx` 导出共享 `PrConsoleOpenerContext`，并在 `App.tsx` 根部接入 `GitDialog`（`view: 'prs'`，传入 `initialPrNumber` 与 `initialPrUrl`）。
- 接入 `SessionPrHeaderStatus`、`SessionPrBadge`（侧栏桌面/移动端、`SessionOverviewPanel`、`OverviewMobileList`、`OverviewSideSessionPane`、`EventInboxPanel`、`EventInboxSidePane`、`SessionRow`）、`SessionDetailsTooltip`（悬停弹层与移动端 ActionSheet 详情区）、`WatchCompactRow` 与 `PrLinkGroup`。
- `GitHubPrsDialog` / `GitHubPrDetailView` 支持目标 PR 即时直达，并通过透传 `repo`（`[host/]owner/repo`）到 `/decision`、`/files` 及全部 PR 写操作路由保证跨仓库安全。
- 核心验证解析（`github-pr-decision-verification.ts` + `github-pr-decision.ts`）、SDK 类型校验（`DaemonGitHubPrVerification`）、`PrDecisionConsole` 验证卡 + 可展开正文 + 去重、本仓 `.qwen/pr-automation-reports.json`（及 `.gitignore` 唯一例外 `!.qwen/pr-automation-reports.json`）以及五语言文案（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）。

### 本批不包含（延后至第二批或明确不做）

- **V3（第二批）：** 在侧栏/会话顶栏主注意槽位直接呈现绿态「Verify 就绪」，以及对齐 Watch Fleet `ready_to_merge` 桶与验证门禁语义（延后以便与并行在途的 `watch-fleet-model.ts` 改动协调）。
- **V4（第二批）：** 新增 `POST /workspaces/:workspace/github/prs/:number/comment` 路由支持原地评论与一键触发 `/verify-pr`，以及在 `GitHubPrsDialog` 增加「Verify 就绪」快捷筛选。
- **明确不做：** 将完整的 GitHub 评论时间线或逐行 Diff 评审编辑器搬进 Web Shell；在侧栏会话行常驻文字版验证标签；以牺牲通用声明式规则为代价把 `qwen-triage:verify` 写死为仅服务本仓。

## 方案与设计决策

### 1. 基于 Context 的打开器与入口兼容性（V1）

- `SessionPrBadge.tsx` 导出 `PrConsoleOpenerContext`、`usePrConsoleOpener` 与 `PrConsoleOpenRequest`（`number`、`url`、`workspaceCwd`、`gitCwd`、`gitSessionId`）。回调返回 `false` 时显式回退到打开外部 GitHub URL。
- `App.tsx` 在靠近根节点处统一提供 `PrConsoleOpenerContext.Provider`，避免层层透传 props，并将 `App.tsx` 的净增行数控制在仓库文件体积棘轮内（+29 行）。
- **移动端行为保持与焦点交接：** 当传入 `onActivate`（移动端侧栏 compact 徽章及顶栏 compact 摘要）时，点击仍打开移动端 ActionSheet（保留 `aria-expanded`），用户在其 PR 详情行单击即可原地打开 `PrDecisionConsole`，并保留 44px 触摸热区的外链图标。`SidebarActionSheet` 向其 `details` 渲染函数提供 `dismissForHandoff`（经 `SessionActionSheet` 传给 `SessionDetailsContent`），交接给新对话框时抑制将焦点归还给背景触发按钮。
- **悬停弹层收起：** 在桌面端点击徽章或顶栏 PR 按钮时主动关闭当前悬停 Tooltip/Popover（`dismissSelf` / `dismissSessionDetailsHover`），避免浮层盖在 `GitDialog` 之上。
- **侧栏零额外占宽：** 侧栏会话行维持原有紧凑徽章宽度，不新增文字；无 `workspaceCwd` 的 standalone 会话保持外链回退。

### 2. 目标 PR 即时直达与跨仓库安全（V1）

- 给 `GitHubPrsContent` 传入 `initialPrNumber` / `initialPrUrl` 时，若列表已加载且严格匹配则直接选中，否则立即构造轻量占位 PR 挂载 `GitHubPrDetailView` 并发起 `/decision` 与 `/files` 请求，不再串行等待列表返回或触发 `gh pr list --search=<url>`（GitHub Search 对完整 URL 恒 0 命中，且消耗每分钟 30 次的 Search API 配额）。
- `extractRepoSlugFromPrUrl` 从 `initialPrUrl` 解析可选 `repo`（`github.com` 为 `owner/repo`，企业版为 `<host>/owner/repo`）。它读取 URL 的 `host` 而非 `hostname`，因此非默认端口会被保留（`ghe.corp.example:8443/owner/repo`），默认 `:443`/`:80` 则被省略——与后端 `canonicalGhRepoHost` 比较的端点拼写一致，避免非默认端口的企业版 PR 被 host 白名单拒绝。`matchesTargetPullRequest` 同时校验 PR 编号与所属仓库，防止跨仓 PR 与当前工作区同编号 PR 撞号误开。
- `repo` 经由 `PrDecisionConsole` 的 `selector` 透传至 `workspaceGitHubPullRequestFiles`、`fetchWorkspaceGitHubPrDecision` 和所有 PR 写操作。`liveDecision` 返回后，`GitHubPrDetailView` 自动回填权威标题、状态、分支、作者、CI 与 URL；后台并发加载的列表在点击「返回」时即可浏览。

### 3. 受信任验证结论解析与决策台渲染（V2）

- `fetchWorkspaceGitHubPullRequestDecision` 将 GraphQL 评论窗口扩展为 `comments(last: 100)` 并索取 `totalCount` 与 `pageInfo { hasPreviousPage startCursor }`。评论数 ≤ 100 的 PR 只发单次请求；超出窗口时按需补取 `earlyComments: comments(first: 100)`；若头尾之间仍有未合拢的中间缺口（未重叠且累计唯一评论 ID 未覆盖 `totalCount`），再按 `comments(last: 100, before: $before)` 倒序分页最多 `DECISION_MIDDLE_COMMENTS_PAGE_MAX`（8）页直至与早期页重叠或累计唯一 ID 覆盖 `totalCount`（最多覆盖 1,000 条评论零缺口：300 条仅需 3 次请求、1,000 条无截断、1,001 条标截断）。任何 `pullRequest.number` 与目标 PR 不符的补充页一律拒绝合并；若早期/中间页失败、中止或超过页数上限仍未合拢，则置 `decision.verificationWindowTruncated: true`，`PrDecisionConsole` 将采样到的结论（含 `running`）以及在无结构化 `verification` 时 `source === 'bot_comment'` 且声明 `sandboxedVerification` 的自动化报告一并降为中性并提示「可能已被覆盖」，杜绝过时假绿。评论按 ID 去重；`recentComments` 维持按 `createdAt` 排序（上限 10 条），同时按最近更新时间（`updatedAt ?? createdAt`）排序后喂给 `parseDecisionVerification`（`packages/core/src/utils/github-pr-decision-verification.ts`）。
- `parseDecisionVerification` 直接复用 `pr-comment-insights.ts` 的 `parseSandboxedVerificationFromComments` 与 `extractSandboxedVerificationReportBody`，完整继承受信任发布者白名单与伪造评论 fail-closed 拒绝语义，不重复维护解析正则。
- 报告正文剥离头部 HTML 注释标记后经清洗（保留 `\n` 与 `\t`，剔除控制字符和双向覆盖字符），长度上限为 `16,000` 个 UTF-16 码元，超长截断并标记 `bodyTruncated: true`。
- 在 `DaemonGitHubPrDecision` 上新增向后兼容的可选字段 `verification?: DaemonGitHubPrVerification`，并在 `packages/sdk-typescript/src/daemon/workspace-pr-decision-types.ts` 中做严格运行时校验（闭合状态/原因枚举、SHA 格式、`assertionsPassed + assertionsFailed === assertionsTotal`、必填布尔 `isStale`）。CLI 路由层原样透传并缓存，无需分支改造。
- **杜绝无 `headSha` 或 head 不一致的假绿：** `PrDecisionConsole` 只有在 `verification.headSha` 与 `decision.headSha` 同时存在、结论非 stale、**且两个 head 指向同一提交**时（`isCurrentHeadVerification`）才呈现绿色 `success` 与绿色 `Merge Ready` 徽章。head 同一性沿用会话侧 `prAttention.ts` 的 `verificationMatchesHead` 口径：大小写不敏感，短 SHA 只要互为前缀即视为同一提交。载荷即使声称 `isStale: false`，只要 head 不一致就降级为中性色；`running` 维持 `info` 态，stale 态以中性色提示 `Stale · built on <7位旧SHA>`。
- **去重与通用规则：** 本仓新增 `.qwen/pr-automation-reports.json` 声明式 `bot_comment` 规则（`qwen-triage-verify`）。`PrDecisionConsole` 在三种情形下抑制重复的 `bot_comment` 报告：规则声明了 `sandboxedVerification` 元数据、报告指向与结构化验证相同的评论 URL、或正文与 `updatedAt` 完全相同——不按字面报告 id 匹配，因此机制对其他仓库保持通用。

## 约束与风险

- **文件体积与产物预算：** `App.tsx`（+29）与 `WebShellSidebar.tsx`（+30）需守住 5,000+ 行文件净增 ≤ +30 行的硬门禁；验证提取已抽入 `github-pr-decision-verification.ts`，使 `github-pr-decision.ts` 低于 2,000 行软目标；文档导出渲染 JS（`packages/web-templates`）实测 `2,176,343` 字节，低于警告阈值 `2,176,543` 字节。
- **本机运行版 Daemon 滞后：** 若本机运行的打包 Daemon 版本早于 #20280 与 `PrDecisionConsole`（如构建于 12 月 10 日的 `0.30.6`），需升级/切换到含本变更的构建后方可见效。
- **不可信正文渲染安全：** 完整验证报告正文经控制字符与 bidi 字符清洗后，一律以纯文本渲染在 `<pre>` 中（绝不使用 `dangerouslySetInnerHTML`）。
- **跨主机 PR 安全：** 后端路由对传入的 `repo` 统一执行 `isAllowedPrSelectorHost` 白名单校验，按 `canonicalGhRepoHost` 的端点拼写比较（小写、省略默认端口、保留非默认端口、仅对 `github.com` 折叠 `www.`），干净地拒绝未配置主机。

## 验证计划与验收标准

1. **单元与契约测试：**
   - Core（`github-pr-decision`、`github-pr-automation-reports`、`pr-comment-insights`）：受信任/伪造作者、`running`/`passed`/`passed_with_findings`/`failed`/`incomplete`、当前/过期 head、原地编辑评论按 `updatedAt` 优先、100 条评论窗口边界（窗口内单次查询、超出窗口按需取早期页、早期页应答其他 PR 时拒绝合并、早期页取失败时回退最新窗口结论）、正文清洗与 16,000 字符截断、工作区规则加载。
   - CLI（`workspace-github-pr-decision`）：`verification` 字段透传、缓存命中、刷新更新与错误路径。
   - SDK（`workspace-pr-decision-types`、`workspace-pr-decision`）：合法与异常 `verification` 对象的严格运行时校验。
   - Web Shell：全部入口（顶栏、侧栏桌面/移动端、详情弹层/ActionSheet、总览、收件箱、选择器行、Watch 行、链接组）单击原地打开且修饰键/中键/外链图标维持跳 GitHub；`GitHubPrsContent` 即时直达并透传 `repo` 防跨仓撞号，且在 `/files` 选择器与 `/decision` 查询中保留企业版非默认端口、省略默认 `:443`/`:80`；`PrDecisionConsole` 覆盖 `Merge Ready`、stale SHA、缺 SHA 中性降级、**`isStale: false` 但 head 不一致时同样中性降级**、大小写不敏感与短 SHA 前缀匹配、正文展开/收起、同源报告去重及五语言文案 parity。
2. **构建、类型检查与门禁：** 整仓 `npm run build`、`npm run typecheck`、`scripts/ts-file-size-ratchet.mjs`、`scripts/tests/document-export-budget.test.ts` 与 Prettier/ESLint/Oxlint 全净。
3. **真实打包环境浏览器验收：** 启动隔离打包的 `qwen serve` 并配合真实 PR/验证夹具，在无头 Chromium 的桌面端（`1280×800`）与移动端（`390×844`）视口下从会话界面直接点击进入 `PrDecisionConsole`，核实 `Merge Ready` 标识、展开完整 verify 报告正文，并逐张目视检查截图。

## 待定问题与后续计划

- 第二批（`V3` + `V4`）：确定侧栏/顶栏主视图上当前 head `Verify 就绪` 的极简图标形态，以及原地快捷评论指令（如 `/verify-pr`、`/triage`）是否作为声明式字段合入 `.qwen/pr-automation-reports.json`。
