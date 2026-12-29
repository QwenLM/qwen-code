# Workspace PR 菜单切片 3：站内 PR 详情预览与 Create PR 增强

[English](workspace-pr-menu-s3-detail-create.md) | [简体中文](workspace-pr-menu-s3-detail-create.zh-CN.md)

状态：已实现  
日期：2026-12-15

## 1. 问题背景

`GitDialog` 中的 Workspace Pull Requests 标签页目前存在两处显著体验缺口，在手机端通过 Web Shell 审阅与交付 PR 时尤为突出：

1. **缺少站内 PR 详情预览**：点击 PR 列表行会直接外跳 GitHub 新标签页。用户无法在 Web Shell 内查看完整不截断的标题、分支流向、Review/CI 状态，也无法按需预览改动文件清单与变更规模——尽管守护进程已经提供了 `GET /workspaces/:workspace/github/prs/:number/files` 路由。
2. **`Create PR` 入口隐蔽且耦合特定仓库模板**：
   - 创建 PR 需要先进入 Commit 视图再点击次级按钮，在 Pull Requests 标签页没有直接的 `+ New PR` 快捷入口。
   - 不支持创建 Draft PR（`gh pr create --draft`）。
   - 自动生成 PR 描述的提示词把 `QwenLM/qwen-code` 专属模板（包含 `<details><summary>中文说明</summary>` 与 OS 测试矩阵）硬编码给了所有仓库，没有探测当前工作区仓库自身的 GitHub PR 模板。
   - PR 创建表单状态与 `BranchSelect` 全量内联在 `GitDialog.tsx`（超过 1,000 行）中，维护与测试成本较高。

## 2. 目标与范围边界

### 目标

- 在 Pull Requests 标签页内新增站内 PR 详情视图（`GitHubPrDetailView`），展示完整状态元信息，并按需调用既有 `workspaceGitHubPullRequestFiles(pr.number, gitCwd, gitSessionId)` 加载改动文件列表。
- 在列表行内保留显眼的外链小图标按钮，并在详情页顶部提供「在 GitHub 打开」主外链按钮，兼容浏览器原生链接与 Tauri 桌面外链打开器。
- 全链路支持可选 `draft?: boolean`：Core（`runGhPrCreate` 追加 `--draft`）、CLI（`POST /workspaces/:workspace/github/prs/create`）、TypeScript SDK 与 Web Shell UI。
- 在守护进程侧安全探测仓库 GitHub PR 模板（`GET /workspaces/:workspace/github/pr-template`），前端展示「已加载仓库 PR 模板」轻提示，并按仓库模板（或在无模板/旧守护进程 404 时按简洁通用 Markdown 结构）驱动 PR 描述生成。
- 在 Pull Requests 标签页提供 `+ New PR` 快捷按钮：点击直接切换至创建 PR 视图并自动展开表单，同时完全兼容从 Commit 视图进入的既有流程。
- 将 PR 创建表单与 `BranchSelect` 抽取到 `GitPrCreateForm.tsx` 与 `git-pr-create-prompt.ts`，显著瘦身 `GitDialog.tsx`。
- 所有新增 UI 文案放入独立模块化 i18n 文件 `workspace-prs-s3-messages.ts` 并配套 transcript stub，覆盖全部 5 个 locale（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`），确保不影响 `/export html` 文档包体积门禁。

### 非目标与切片正交边界

- **不修改** `GET /workspaces/:workspace/github/prs` 的缓存与刷新语义（归属 Slice 1），也不修改列表筛选与排序（归属 Slice 2）。
- **不重复实现**在途 PR #20346（Update Branch / Dismiss Requested Changes）或 #20282（Discussion / Sandbox Verify）的后端路由；仅在 `GitHubPrDetailView` 预留清晰的可选扩展槽（`extraActions`、`extraSections`），便于后续无缝挂载。
- **不修改** `packages/web-shell/client/App.tsx`。

## 3. 架构与详细设计

### 3.1 Core（`packages/core/src/utils/github-prs.ts` 与 `github-pr-template.ts`）

1. **Draft 支持**（`github-prs.ts`）：
   - `CreateGitHubPullRequestOptions` 新增 `draft?: boolean`。
   - `runGhPrCreate` 仅在 `opts.draft === true` 时追加 `'--draft'`。
2. **安全读取仓库 PR 模板**（独立于 `github-pr-template.ts`，并由 `github-prs.ts` 重新导出）：
   - 常量：
     - `GITHUB_PR_TEMPLATE_MAX_BYTES = 16 * 1024`
     - 按 GitHub 约定顺序探测 `GITHUB_PR_TEMPLATE_CANDIDATES`：
       1. `.github/pull_request_template.md`
       2. `.github/PULL_REQUEST_TEMPLATE.md`
       3. `pull_request_template.md`
       4. `PULL_REQUEST_TEMPLATE.md`
       5. `docs/pull_request_template.md`
       6. `docs/PULL_REQUEST_TEMPLATE.md`
   - 安全不变量：
     - 通过 `findGitRoot(cwd)` 定位仓库根并 `realpath` 规范化为 `realGitRoot`，非仓库返回 `null`。
     - 对子目录候选路径（`.github/`、`docs/`），先对父目录执行 `lstat` 拒绝符号链接与非目录，并校验 `realpath` 严格位于 `realGitRoot` 之内。
     - 通过仓库共享的 `openNoFollowWithParentIdentity(target, { nonBlocking: true })` 打开目标文件：先记录父目录的 `lstat` 身份，再经 `openNoFollow` 打开（在支持的平台应用 `O_NOFOLLOW | O_NONBLOCK`，无 `O_NOFOLLOW` 时回退为 `lstat` → `open` → `fstat` 的 dev/ino 一致性校验），打开后复核父目录身份，以拒绝在校验与打开之间被替换为符号链接的中间目录；随后对同一文件句柄执行 `await fh.stat()` 校验 `isFile()`（拒绝目录、FIFO、socket 与设备文件，包括存在写者的 FIFO）。
     - 严格通过已打开的句柄 `fh` 读取至多 `GITHUB_PR_TEMPLATE_MAX_BYTES` 字节；若在字节上限处截断，回退剥离尾部不完整的 UTF-8 多字节序列；`finally` 中通过 `.catch(() => {})` 尽力关闭句柄，不因关闭异常掩盖成功读取；打开助手拒绝路径（包括 inode 为 0 的不可验证卷与被替换的父目录）时继续尝试下一个候选。
     - 跳过不存在、不可读、非常规、符号链接或全空白的候选并按序回退，全部未命中返回 `null`，绝不向调用方泄漏宿主机路径。

### 3.2 CLI 守护进程路由（`packages/cli/src/serve/routes/workspace-github-prs.ts`）

1. **`POST /workspaces/:workspace/github/prs/create`**（workspace 作用域，受信任 runtime + generation guard + `mutate({ strict: true })`）：
   - 校验可选 `body['draft']`：当 `body['draft'] !== undefined && typeof body['draft'] !== 'boolean'` 时返回 `400 { error: 'draft must be a boolean' }`。
   - 定义时将 `draft` 透传给 `createGitHubPullRequest`。
2. **`GET /workspaces/:workspace/github/pr-template`**（workspace 作用域，selected-runtime / 受管 worktree `cwd` 感知只读路由）：
   - 经 `resolveWorkspaceRuntimeFromParam`、`requireTrustedWorkspaceRuntime`、异步前后双次 `runtime.generationGuard?.assertOpen()`，以及 `resolveSessionManagedGitCwdForRoute` 解析可选 `cwd`/`sessionId`。
   - 应用 `applyReadHeaders` 并返回 `200 { v: 1, workspaceCwd: runtime.workspaceCwd, template: string | null }`。
   - 在 `packages/cli/src/serve/server.ts` 的懒路由匹配正则中纳入 `pr-template`，确保 `createServeApp` 按需挂载 `workspace-github-prs.ts` 而不会落入 Express 404。

### 3.3 TypeScript SDK（`packages/sdk-typescript/src/daemon/`）

- `types.ts`：
  - `DaemonGitHubPullRequest` 补齐可选 `baseRefName?: string`，并将 `state` 扩展为 `'open' | 'draft' | 'merged' | 'closed'`，与后端 `GitHubPullRequest` 载荷一致。
  - 新增 `DaemonGitHubPullRequestTemplate { v: 1; workspaceCwd: string; template: string | null }`。
- `index.ts`：导出 `DaemonGitHubPullRequestTemplate`。
- `DaemonClient.ts`（严控净增 <= 15 行）：
  - `workspaceGitHubCreatePullRequest` 的 `opts` 新增 `draft?: boolean`。
  - 新增 `workspaceGitHubPullRequestTemplate(cwd?: string, sessionId?: string)`。

### 3.4 Web Shell 前端（`packages/web-shell/client/components/dialogs/`）

1. **`GitHubPrDetailView.tsx` 与 `GitHubPrDetailView.module.css`**：
   - 在 `GitHubPrsDialog.tsx` 点击 PR 行主体后展开，不离开弹窗且返回时保留已加载列表。
   - 顶部栏：返回按钮（`>= 44px` 触摸热区）、`#number`、完整不截断的多行标题（`overflow-wrap: anywhere`）、「在 GitHub 打开」外链主按钮（`>= 44px` 触摸热区）、`AutofixPrActionButton`，以及可选 `extraActions` 扩展槽。
   - 状态元信息区：Open / Draft / Merged / Closed 状态徽标、`headRefName`（存在 `baseRefName` 时显示 `headRefName → baseRefName`）、作者、相对更新时间、Review 决定徽标、CI 聚合状态徽标。
   - 改动文件区：
     - 按需调用 `workspaceGitHubPullRequestFiles(pr.number, gitCwd, gitSessionId)`，卸载或切换 PR 时取消挂起更新，支持手动重试。
     - 展示总计修改文件数（`files.length + hiddenCount`）、PR 级 `+additions / -deletions` 与 7 位 `headSha` 短哈希。
     - 文件列表非空时提供不区分大小写的路径过滤框（含清空按钮与匹配计数）；当 `hiddenCount > 0` 时，匹配计数与无匹配文案明确限定为已加载文件范围。
     - 文件行展示行变更状态徽标（`+` 仅新增行、`−` 仅删除行、`±` 增删改动、`•` 零行差，诚实反映 `gh pr view --json files` 实际提供的字段）、安全折行的文件路径与 `tabular-nums` `+N / -M`。
     - 当 `hiddenCount > 0` 时展示截断提示。
     - 完整覆盖加载态、不可用态（`available: false`）、`github_cli_unavailable` 与通用错误态（纯文本展示脱敏错误与「重试」按钮）。
   - 底部预留 `extraSections` 扩展槽，供后续挂载 Discussion / Verify 面板。
   - 键盘与可访问性：打开详情视图时焦点移至返回按钮，点击返回后回到原 PR 行；PR 行主体与「+ 新建 PR」按钮的无障碍名称包含其可见文案。
   - 移动端（`375px`）：单栏流式布局、顶部动作栏自动换行、返回与外链按钮满足 `>= 44px` 触摸热区、超长文件路径安全折行不撑破视口。

2. **`GitHubPrsDialog.tsx` 与 `GitHubPrsDialog.module.css`**：
   - PR 行主体改为 `<button>` 打开站内 `GitHubPrDetailView`；行内保留独立的外链图标按钮 `<a aria-label={t('githubPrs.open', { number })} ...>`，确保浏览器原生新标签页和 Tauri 桌面打开器均一键可达。
   - 当传入 `onCreatePr` 且工作区为有效 git 仓库（包含空 PR 列表态）时，在顶部工具栏展示 `+ New PR` 按钮。

3. **`git-pr-create-prompt.ts`、`GitPrCreateForm.tsx` 与 `GitDialog.tsx` 瘦身**：
   - `buildPrCreatePrompt`：命中仓库模板时，将模板放在显式非信任边界内指示模型严格按其章节骨架填充；未命中或旧守护进程返回 404 时，降级为简洁通用的 Markdown 结构（`## Summary`、`## Changes`、`## Verification`）。
   - `GitPrCreateForm.tsx`：承载全部 PR 表单状态、目标分支选择器（`BranchSelect`）、仓库模板探测（`workspaceGitHubPullRequestTemplate` 失败静默降级）、Draft PR 复选框、模板已加载轻提示以及 PR 提交（仅勾选时发送 `draft: true`、Draft 创建成功文案标注、会话 PR 绑定）。
   - `GitDialog.tsx`：连接 `GitHubPrsContent` 的 `onCreatePr`，直接切至创建 PR 视图并自动展开 PR 表单，且从 `+ New PR` 进入时跳过冗余的 commit message 自动生成；从 Commit 视图（`initialView="commit"`）进入的既有流程保持不变。

4. **独立 i18n 模块（`workspace-prs-s3-messages.ts` 与 transcript stub）**：
   - 完整覆盖全部 5 个 locale（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`），包含俄语/阿拉伯语 CLDR 复数规则与 `zh-TW` 台湾正体词形校验。
   - 在全部 5 份语言目录及 `packages/web-shell/vite.lib.config.ts` 的 `TRANSCRIPT_STUBS` 中完成注册。

## 4. 约束、安全性与风险

- **文件体积棘轮**：`DaemonClient.ts`（>11k 行）与 `types.ts`（>6.7k 行）位于 5,000 行硬上限之上，净增必须远低于 `+30` 行（目标 `<= 15` 行）；`github-prs.ts`（3,700 行）净增控制在 `< 80` 行；`GitDialog.tsx` 净行数大幅下降。
- **软链与 FIFO 防护**：`readGitHubPullRequestTemplate` 拒绝目录/文件软链逃逸，通过共享 `openNoFollowWithParentIdentity`（叶子节点 `openNoFollow` 及无 `O_NOFOLLOW` 时的 lstat/open/fstat 回退校验，外加有界父目录身份复核以关闭中间目录替换窗口）与同柄 `fh.stat().isFile()` 拦截目录及有/无写者 FIFO，读取严格限定在同一句柄且上限 16 KiB，异常不暴露宿主机路径。
- **旧版守护进程兼容**：`GET /pr-template` 返回 404 或失败时静默降级为通用模板；未勾选 Draft 时省略 `draft` 字段以保持请求体兼容。
- **提示词注入防护**：仓库模板来自工作区文件，`buildPrCreatePrompt` 在分隔边界内明确限定仅复用章节结构、不执行模板中的任何指令性文本。

## 5. 验证计划与验收标准

- **Core 单测**：覆盖 `--draft` 透传与省略；`readGitHubPullRequestTemplate` 6 处候选优先级、非仓库返回 `null`、空模板跳过、16 KiB 截断（含 UTF-8 边界）、文件/目录软链拒绝、打开前中间目录被替换为软链的拒绝、有写者与无写者 FIFO（不阻塞）、`fstat().isFile()` 非常规句柄拒绝、打开后同柄读取与 `close` 异常容错。
- **CLI 路由单测**：覆盖 `POST /create` 的 `draft` 非布尔 400 校验、透传与省略；`GET /pr-template` 的受信任/非受信任/未知工作区门控、读取前与读取中 generation guard 503、受管 worktree `cwd`/`sessionId` 作用域与字符串/`null` 响应。
- **SDK 单测**：覆盖 `workspaceGitHubCreatePullRequest` 传 `draft: true` 及 `workspaceGitHubPullRequestTemplate` 的 REST 路径与查询参数。
- **Web Shell 单测**：
  - `workspace-prs-s3-messages.test.ts`（5 locale 键一致、`zh-TW` 字形门禁、`ru`/`ar` 复数、`TRANSCRIPT_STUBS` 注册）。
  - `git-pr-create-prompt.test.ts`（仓库模板与通用模板回退，确认无硬编码 `QwenLM/qwen-code` 模板）。
  - `GitHubPrDetailView.test.tsx`（元信息状态、文件列表加载/过滤/截断/空态/不可用/错误与重试、外链、返回、扩展槽）。
  - `GitHubPrsDialog.test.tsx`（行点击进站内详情、外链图标保留、`+ New PR` 入口）。
  - `GitDialog.test.tsx`（从 PR Tab 点 `+ New PR` 自动展开表单、Draft 勾选提交与提示、仓库模板提示与生成、既有 Commit 流程回归）。
- **真实环境验证**：
  - 隔离 `HOME`/`QWEN_HOME` 启动真实 `packages/cli/dist/index.js serve` + PATH 前置假 `gh`，实测 `GET /pr-template`、`POST /create`（`draft: true`）与 `GET /prs/:number/files`。
  - 真实 Playwright Chromium 桌面与手机端（`375px`）实测点击 PR 打开站内详情、过滤改动文件、外链打开、从 PR Tab 点 `+ New PR` 勾选 Draft 与模板提示，并产出真实前后对照截图。
- **静态与体积门禁**：`build`、`typecheck`、`eslint --max-warnings=0`、`prettier --check`、`node scripts/ts-file-size-ratchet.mjs`、`check-i18n` 与 `packages/web-templates` 文档包构建全绿。
