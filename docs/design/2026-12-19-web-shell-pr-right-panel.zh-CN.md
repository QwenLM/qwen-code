# Web Shell 右侧栏 PR 面板、完整讨论时间线、按文件 Diff 浏览与行内互动（S1–S4）

[English Version](./2026-12-19-web-shell-pr-right-panel.md)

状态：S1–S3 已合入 `main`（PR #21477、#21655、#21660）；S4 行内评审线程回复、解决/重开与表情回应已在本地分支 `feat/web-shell-pr-right-panel-s4` 完成实现。

## 背景与动机

Web Shell 现已具备右侧多标签栏壳体（`RightPanelShell` / `ArtifactPanel`，桌面 `>=1001px` 停靠分栏、窄屏自动切为 vaul 抽屉）以及工作区级 PR 决策与维护者动作后端（`workspace_github_pr_decision`、`workspace_github_pr_actions`，PR #21073）。但在日常审 PR 与手机端一站式决策中仍存在两处核心摩擦：

1. **PR 详情被锁在模态弹窗内**：`GitHubPrDetailView` / `PrDecisionConsole` 仅存在于 `GitHubPrsDialog` 中，打开即遮挡对话，无法实现类似 Codex App 的“左聊右看”。
2. **讨论信息截断且缺乏回流对话通道**：`github-pr-decision.ts` 仅返回最多 10 条纯文本节选（`<=400` 字符），不渲染 Markdown、不展示行内 `reviewThreads`、不支持原地发表评论，也无法一键将评论或自动化报告引用回左侧输入框。

## 目标（S1–S4）

- **S1（右侧栏 `pr` 标签页与多入口唤起）**：
  - 在 `ArtifactPanel` 中新增可去重、可持久化的 `kind: 'pr'` 标签页，复用 `RightPanelShell` 同时获得桌面停靠分栏与手机抽屉体验。
  - 提供紧凑吸顶头部（`Summary` / `Changes` 分段切换、刷新、复制链接、GitHub 外链、`Review` 与 `Merge` 主入口、次级维护动作溢出菜单）。
  - 在交互式聊天消息（`MarkdownLink`、`LinkifiedText`）中拦截未按修饰键的 GitHub PR 链接点击，直接在右侧栏打开；保留原生 `<a href>` 语义（`Cmd/Ctrl+Click`、中键、右键复制、只读 transcript 回退与 Managed 模式零 daemon 隔离）。
  - 在 `SessionDetailsTooltip`（顶栏与侧栏 PR 行）和 `GitHubPrDetailView` 增加一键“在右侧栏打开”入口。
- **S2（完整讨论流、评审线程、原地评论与 `Add to chat`）**：
  - 新增守护进程能力 `workspace_github_pr_discussion`，提供两个工作区级路由：
    - `GET /workspaces/:workspace/github/prs/:number/discussion` — 单次有界 GraphQL 查询，返回完整 Markdown 正文（上限 64 KiB）、分页 issue comments（`last: 50` + `before` 游标）、reviews（`last: 50`）与 `reviewThreads`（`last: 50`、`comments(first: 20)`），带 30 秒有界 LRU 缓存、并发请求合并与断连中止。
    - `POST /workspaces/:workspace/github/prs/:number/comments` — 严格 JSON 键白名单校验，经 `gh api --method POST ... -f body=...` 安全提交评论，成功后同步失效 discussion、decision、report 与 PR 列表缓存。
  - 在 `PrDiscussionTimeline` 中支持 Markdown 渲染、长评默认折叠（`>10` 行或 `>650` 字符）+ `展开/收起`、筛选胶囊（`全部` / `未解决讨论` / `评论与评审`）、`#fragment` 自动展开高亮、加载更早评论、底部评论框（`Cmd/Ctrl+Enter`）以及旧版守护进程下的摘要节选降级。
  - 在 PR 描述、评论、评审线程、自动化报告和变更文件行提供 **`加入对话`（Add to chat）** 按钮，向左侧输入框插入有界 Markdown 引用并自动聚焦（桌面停靠态退出全屏、移动端抽屉自动收起）。
- **S3（`Changes` 页签按文件展开 unified diff 浏览）**：
  - 新增守护进程能力 `workspace_github_pr_file_diff` 与工作区级路由 `GET /workspaces/:workspace/github/prs/:number/files/diff?path=<repo-relative-path>[&headSha=...][&refresh=1][&repo=...][&cwd=...][&sessionId=...]`，经由有界分页 GitHub REST `/repos/{owner}/{repo}/pulls/{number}/files`（上限 10 页 / 1,000 文件）按需获取单个变更文件的有界 unified diff patch（单文件上限 128 KiB，按完整行边界截断）。
  - 保持 `Changes` 初始文件清单轻量，不预先打包全部 patch；服务端对同 PR 分页结果提供有界 LRU + 总字节预算缓存（60 秒 TTL、上限 16 个 PR、总计 4 MiB、单 PR 1.5 MiB），支持并发请求合并、客户端断连中止，并在 `invalidatePrsCache`、PR 变更操作、`refresh=1` 或 `headSha` 变化时同步失效。
  - 在 `PrPanelFileDiff` 中复用 `parseUnifiedDiff` 渲染可展开的 unified diff，保留原有状态徽章、路径、`+N −M`、搜索过滤以及独立兄弟按钮 `加入对话`（点击 `加入对话` 不误触展开/收起）；长行横向滚动严格收敛在 diff 容器内部（桌面停靠与 390px 移动端均保持 0px 整页横向溢出）；清晰呈现二进制/空文件、纯重命名无改动、GitHub 省略或服务端截断的大 diff（附安全 GitHub 外链）、错误重试与 `headSha` 失配保护。
  - 老版本守护进程缺少 `workspace_github_pr_file_diff` 能力时优雅降级为既有纯文件清单，不发出 404 请求。
- **S4（行内评审线程回复、Resolve/Unresolve 与评论表情回应）**：
  - 向后兼容地扩展 `GET /workspaces/:workspace/github/prs/:number/discussion`，增量返回可选 PR 节点 `id`、PR 正文/评论/评审/线程评论上的非空 `reactionGroups`，以及评审线程的 GitHub 权限位（`viewerCanReply`、`viewerCanResolve`、`viewerCanUnresolve`）。
  - 新增守护进程能力 `workspace_github_pr_discussion_actions` 与三条 `selected-runtime` 作用域写路由：
    - `POST /workspaces/:workspace/github/prs/:number/review-threads/:threadId/replies` — 经 GraphQL `addPullRequestReviewThreadReply` 发表行内回复，返回新评论并同步失效 discussion/decision 缓存。
    - `POST /workspaces/:workspace/github/prs/:number/review-threads/:threadId/resolution` — 经 `resolveReviewThread` / `unresolveReviewThread` 切换线程解决状态（`resolved: boolean`），返回最新 `isResolved` 与权限位并失效 discussion/decision 缓存。
    - `POST /workspaces/:workspace/github/prs/:number/reactions` — 对 PR、评论、评审或线程评论增删 GitHub 8 种标准表情回应（`action: 'add' | 'remove'`），返回服务端权威 `reactionGroups` 并失效 discussion 缓存。
  - 所有 S4 写操作执行前均做 GraphQL `node(id)` 归属校验，若目标节点不属于当前 PR 或仓库则 fail-closed 返回 `not_found`，绝不跨 PR 篡改 GitHub 状态。
  - 前端提供紧凑表情回应条与按需展开的 8 表情选择器（`PrReactionBar`）、默认折叠的行内回复表单（点击回复后展开以保持界面紧凑），以及受 capability 与 `viewerCan*` 权限位共同控制的 `标记已解决`/`重新打开` 按钮；通过跨面板实例共享的单调序号对账：序号在写入真正完成时分配、讨论 GET 启动时同源取号，因此面板关闭期间完成的写入不会覆盖重新打开后获取的更新状态，而 GET 先启动、写入后完成时仍保留随后成功的写入；旧版守护进程缺能力时隐藏交互按钮且零 404 请求。
  - 超过首屏数量的长线程额外查询 `latestComments: comments(last: 5)` 与首屏的 `totalCount`；解析器在首屏评论之后追加未见的最新回复，使新发回复在刷新后仍然可见并保留开头上下文，并且仅当合并后仍有缺口时才标记 `commentsTruncated`（21–25 条已完整的线程不再误报省略提示）。
  - 每条 S4 写路由在归属校验完成后、真正发起 mutation 前会再次检查捕获的运行时 generation（请求期间 generation 关闭则返回 503）。前端输入区把底部评论、行内回复、展开的回复表单草稿以及在途提交状态保存在可订阅的内存 store 中，按稳定 PR 身份（工作区 + 仓库 + 编号）隔离并跨桌面停靠/移动抽屉重挂载存活：发送中的表单重挂载后保持禁用，成功时仅清除对应提交版本的草稿（基于最新状态的函数式更新保证并发线程完成不互相覆盖），失败时保留原文；已完成的 S4 写操作结果（回复、评论、线程解决状态、表情回应）、在途状态与表单错误会按同一 PR 身份交付给当前挂载的面板实例（成功时直接合并服务端结果，无需额外请求；失败时在对应表单或表情栏展示错误）。表情开关在面板层按 PR 与 `subjectId` 串行（子组件重挂载后仍显示忙碌态），表情选择器注册为 `popup` 浮层使 Esc 只关闭选择器并把焦点还给触发按钮，降级评论保持只读，空正文也仍渲染表情回应栏。

## 架构与关键决策

1. **共享对话层的零 daemon 隔离**：
   - `pr-link.ts`、`pr-tab-persistence.ts`、`pr-add-to-chat.ts`、`pr-panel-drafts.ts`、`pr-file-diff-types.ts`、`PrPanelFileDiff.tsx`、`pr-discussion-reconcile.ts`、`PrReactionBar.tsx` 不依赖 `@qwen-code/sdk/daemon` 或 `daemon-react-sdk`，确保 `managed-host` 与只读 transcript 产物零 daemon 泄漏。
   - `pr-panel-messages.ts` 完整覆盖 6 种语言（`en`、`ja`、`zh-CN`、`zh-TW`、`ru`、`ar`），配套 `pr-panel-messages.transcript-stub.ts` 并在 `vite.lib.config.ts` 中注册替换。
2. **文件体积棘轮约束**：
   - `App.tsx` 与 `ArtifactPanel.tsx` 均超过 5,000 行硬上限（净增必须 `<= +30` 行），`packages/core/src/utils/github-prs.ts` 亦接近 5,000 行。全部宿主接线、状态同步、分区组件、S3 diff 拉取与渲染以及 S4 讨论写操作/状态对账/表情栏均放在独立兄弟模块（`packages/core/src/utils/github-pr-file-diff.ts`、`packages/core/src/utils/github-pr-discussion-actions.ts`、`packages/serve/src/routes/workspace-github-pr-file-diff.ts`、`packages/serve/src/routes/workspace-github-pr-discussion-actions.ts`、`packages/sdk-typescript/src/daemon/workspace-pr-file-diff*.ts`、`packages/web-shell/client/components/pr-panel/PrPanelFileDiff.tsx`、`PrReactionBar.tsx`、`pr-discussion-reconcile.ts`），宿主净增极小且新增生产文件全部远低于 2,000 行。
3. **GitHub API 配额保护**：
   - 对话中出现的 PR 链接零预取；仅在用户打开右侧 PR 标签时拉取讨论，仅在切换到 `Changes` 时按需拉取变更文件清单，仅在点击展开单个文件行时拉取该文件 diff（同 PR 后续展开位于已缓存 REST 页内的文件直接命中服务端有界分页缓存，零额外 GitHub API 调用；位于后续分页的文件从已缓存的分页前沿继续翻页，仍受最多 10 页上限约束）。
   - 跨仓库 PR 链接自动解析 `[host/]owner/repo` 并透传至 `decision`、`discussion`、`comments`、`review-threads/*`、`reactions`、`files`、`files/diff` 与全部维护动作，受工作区主机白名单（`isAllowedPrSelectorHost`）约束。
4. **路由归属与信任边界**：
   - 新增的所有 PR 讨论、讨论写操作与单文件 diff 守护进程路由均严格属于 `selected-runtime` 作用域（`resolveWorkspaceRuntimeFromParam` + `requireTrustedWorkspaceRuntime` + `generationGuard?.assertOpen()`），绝不回退到主运行时。
   - `workspace_github_pr_discussion`、`workspace_github_pr_discussion_actions` 与 `workspace_github_pr_file_diff` 在 `capability-parity.ts` 中均登记为 `NO_MANAGED_EQUIVALENT`。

## 非目标（延后范围）

- 在 `Changes` 的单行 diff 上新建全新的行内代码评审线程（继续经既有 `Review` 对话框或 GitHub 完成）。
- 在右侧栏编辑或删除已有 GitHub 评论。

## 验收标准

- 在交互式对话中直接点击 GitHub PR 链接可在右侧栏打开 PR 而不离开对话；`Cmd/Ctrl+Click`、只读 transcript 模式和 Managed 模式保持普通外链行为。
- 重复打开同一 PR 按 `(repo, number)` 去重并原地更新分区与锚点；实时 PR 标题与状态自动同步到右侧栏标签页。
- `摘要` 展示完整 Markdown 评论（长评默认折叠并可展开）、未解决评审线程、自动化报告与底部发表评论框；旧版守护进程自动降级为 `decision` 节选。
- `加入对话` 在桌面停靠与手机抽屉两种形态下均能正确插入有界引用并聚焦输入框；文件行上的 `加入对话` 不会误触发 diff 展开或收起。
- `变更` 在切入前不请求文件清单，展开文件前不请求 diff，跨仓库 PR 正确透传 `repo` 与 `headSha`，刷新/`headSha` 变更/变更操作后缓存同步失效不展示旧 head diff，长行横向滚动严格收敛在 diff 容器内部（桌面与 390px 移动端均为 0px 页面横向溢出），旧版守护进程缺能力时平滑降级且无 404 请求。
- 行内评审线程回复、解决/重开切换与表情回应在桌面和 390px 移动端均可端到端工作（整页 0px 横向溢出），写操作前严格校验目标 PR 归属，立即更新界面且不被并发旧刷新覆盖，面板关闭期间完成的写入不覆盖重新打开后获取的更新状态、GET 先启动时仍保留随后成功的写入，遵循 `viewerCan*` 权限位，旧版守护进程缺 `workspace_github_pr_discussion_actions` 时平滑隐藏交互按钮且无 404 请求。
- 全仓构建、类型检查、lint、`ts-file-size-ratchet.mjs`、managed-host / transcript 隔离校验、单元测试及真实 Chromium 浏览器 E2E 全部通过。
