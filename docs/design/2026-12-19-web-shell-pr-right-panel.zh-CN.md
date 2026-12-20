# Web Shell 右侧栏 PR 面板与完整讨论时间线（S1–S2）

[English Version](./2026-12-19-web-shell-pr-right-panel.md)

状态：已在本地分支 `feat/web-shell-pr-right-panel` 完成实现（S1 + S2；S3 文件 diff 浏览留作后续切片）。

## 背景与动机

Web Shell 现已具备右侧多标签栏壳体（`RightPanelShell` / `ArtifactPanel`，桌面 `>=1001px` 停靠分栏、窄屏自动切为 vaul 抽屉）以及工作区级 PR 决策与维护者动作后端（`workspace_github_pr_decision`、`workspace_github_pr_actions`，PR #21073）。但在日常审 PR 与手机端一站式决策中仍存在两处核心摩擦：

1. **PR 详情被锁在模态弹窗内**：`GitHubPrDetailView` / `PrDecisionConsole` 仅存在于 `GitHubPrsDialog` 中，打开即遮挡对话，无法实现类似 Codex App 的“左聊右看”。
2. **讨论信息截断且缺乏回流对话通道**：`github-pr-decision.ts` 仅返回最多 10 条纯文本节选（`<=400` 字符），不渲染 Markdown、不展示行内 `reviewThreads`、不支持原地发表评论，也无法一键将评论或自动化报告引用回左侧输入框。

## 目标（S1 + S2）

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

## 架构与关键决策

1. **共享对话层的零 daemon 隔离**：
   - `pr-link.ts`、`pr-tab-persistence.ts`、`pr-add-to-chat.ts` 不依赖 `@qwen-code/sdk/daemon` 或 `daemon-react-sdk`，确保 `managed-host` 与只读 transcript 产物零 daemon 泄漏。
   - `pr-panel-messages.ts` 完整覆盖 5 种语言（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`），配套 `pr-panel-messages.transcript-stub.ts` 并在 `vite.lib.config.ts` 中注册替换。
2. **文件体积棘轮约束**：
   - `App.tsx` 与 `ArtifactPanel.tsx` 均超过 5,000 行硬上限（净增必须 `<= +30` 行）。全部宿主接线、状态同步与分区组件下沉到 `packages/web-shell/client/components/pr-panel/`（`PrPanelTabHost.tsx`、`use-pr-panel-integration.tsx`、`PrPanelSections.tsx`），两处宿主净增均严格低于门禁，新增生产文件全部低于 2,000 行。
3. **GitHub API 配额保护**：
   - 对话中出现的 PR 链接零预取；仅在用户打开右侧 PR 标签时拉取讨论，仅在切换到 `Changes` 时按需拉取变更文件清单。
   - 跨仓库 PR 链接自动解析 `[host/]owner/repo` 并透传至 `decision`、`discussion`、`comments`、`files` 与全部维护动作，受工作区主机白名单（`isAllowedPrSelectorHost`）约束。
4. **路由归属与信任边界**：
   - 新增两个守护进程路由均严格属于 `selected-runtime` 作用域（`resolveWorkspaceRuntimeFromParam` + `requireTrustedWorkspaceRuntime` + `generationGuard?.assertOpen()`），绝不回退到主运行时。
   - `workspace_github_pr_discussion` 在 `capability-parity.ts` 中登记为 `NO_MANAGED_EQUIVALENT`。

## 非目标（延后范围）

- **S3**：`Changes` 标签内的单文件 unified diff patch 按需加载与渲染（当前 S1+S2 提供延迟加载的变更文件清单、搜索过滤与 `加入对话`）。
- **S4**：评论表情 Reaction、行内评审线程回复与 Resolve 操作。

## 验收标准

- 在交互式对话中直接点击 GitHub PR 链接可在右侧栏打开 PR 而不离开对话；`Cmd/Ctrl+Click`、只读 transcript 模式和 Managed 模式保持普通外链行为。
- 重复打开同一 PR 按 `(repo, number)` 去重并原地更新分区与锚点；实时 PR 标题与状态自动同步到右侧栏标签页。
- `摘要` 展示完整 Markdown 评论（长评默认折叠并可展开）、未解决评审线程、自动化报告与底部发表评论框；旧版守护进程自动降级为 `decision` 节选。
- `加入对话` 在桌面停靠与手机抽屉两种形态下均能正确插入有界引用并聚焦输入框。
- `变更` 在切入前不请求文件接口，且跨仓库 PR 正确透传 `repo`。
- 全仓构建、类型检查、lint、`ts-file-size-ratchet.mjs`、managed-host / transcript 隔离校验、单元测试及真实 Chromium 浏览器 E2E 全部通过。
