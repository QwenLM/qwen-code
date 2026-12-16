# Web Shell `/pr` 命令免排队直接执行设计

[English](2026-11-30-web-shell-direct-pr-command.md) | [简体中文](2026-11-30-web-shell-direct-pr-command.zh-CN.md)

状态：已实现  
日期：2026-11-30

## 问题背景

目前 Web Shell 并未在本地拦截 `/pr` 命令。用户输入 `/pr` 或 `/pr <number | url>` 后，会落入通用斜杠命令转发分支（`POST /session/:id/prompt`）。当当前会话正在执行回合（或处于 Goal 占用状态）时，Web Shell 会将 `/pr` 放入待发队列（`enqueueBlockedCommand` / `enqueuePrompt`），直到当前回合结束才执行。

但 `/pr` 本质上是纯粹的会话元数据操作：它只读取或更新会话的 PR 绑定（`<sessionId>.pr.json`），既不发起模型回合，也不修改活跃回合拥有的对话状态。daemon 已经将 `PATCH /session/:id/metadata` 和 `GET /session/:id/status` 置于 per-session prompt 队列之外，Web Shell 的 `BindSessionPrDialog` 也能在回合运行中直接绑定 PR。

## 目标

- 在 Web Shell 主对话视图（`App.tsx`）与分屏/侧任务面板（`ChatPane.tsx`）中，让 `/pr`（列出已绑定 PR）和 `/pr <number | url>`（绑定 PR）立即执行，在回合运行或 Goal 运行期间无需排队。
- 与 CLI `/pr` 命令（`packages/cli/src/ui/commands/pr-command.ts`）保持语义一致：
  - 裸 `/pr` 列出当前会话已绑定的 PR 及用法提示。
  - 支持纯数字（`123`）、`#123` 与完整 PR URL（`https://<host>/<owner>/<repo>/pull/<n>...`）；非法输入本地立即报错，不发请求也不排队。
  - 纯数字与 `#N` 通过 `gh pr view` 在会话对应 workspace 或托管 git worktree 仓库中解析，覆盖 open / merged / closed 状态。
  - 传入完整 PR URL 时，即使 `gh` 不可用、超时或失败，仍按规范化 URL 完成绑定，由 daemon 刷新任务后续补齐 `state`。
  - 区分首次绑定与重复绑定提示文案，并即时刷新侧栏/会话元数据。
- 流式响应期间输出 `/pr` 状态反馈时，绝不切分正在生成的活跃回合。
- 尊重用户/项目/扩展定义的同名自定义 `/pr` 命令、宿主 `onSlashCommand` / `hiddenCommands`、非 workspace 会话限制，以及尚未声明新解析路由的旧版 daemon。

## 非目标

- 不修改 CLI 交互模式下 `/pr` 或 `/model` 的流式调度策略。
- 不改动 `BindSessionPrDialog` 的交互流程。
- 不在 Managed Agent Server 侧新增等价路由（`workspace_github_pr_resolve` 仅属 daemon 能力，与 `workspace_github_prs`、`workspace_github_pr_files` 一致）。

## 设计方案

### 1. Core 辅助函数（`packages/core`）

在 `packages/core/src/utils/github-prs.ts` 中，为 `fetchPullRequestByReference(cwd, reference, env?)` 增加可选的第三个参数 `env?: Readonly<Record<string, string | undefined>>` 并透传给 `ghEnv(env)`。既有调用方保持不变；workspace 路由透传 `runtime.env.effectiveEnv`。

### 2. Daemon 控制面路由（`packages/cli/src/serve`）

在 `packages/cli/src/serve/routes/workspace-github-prs.ts` 新增一条 workspace 级只读路由：

- **接口路径：** `GET /workspaces/:workspace/github/prs/resolve?ref=<number | url>[&cwd=<path>][&sessionId=<id>]`
- **路由归属：** `selected-runtime`（workspace 级只读路由）。
- **信任与运行时边界：** 通过 `resolveWorkspaceRuntimeFromParam` 与 `requireTrustedWorkspaceRuntime` 解析目标运行时，并在异步执行前后校验 `runtime.generationGuard?.assertOpen()`。对未知、未信任、歧义、启动中、排空中或已移除的 workspace 严格 fail-closed，绝不回落到 primary runtime。
- **输入校验与主机白名单：** 要求 `ref` 为单个非空字符串，仅接受正整数（`/^[1-9]\d{0,8}$/`）、`#<正安全整数>`（规范化为纯数字字符串），或经 `pullRequestViewUrl(ref)` 规范化且通过 `isValidSessionPrUrl(canonical)` 校验的 `http(s)` PR URL。对于 URL 引用，进一步校验主机（含显式端口，精确匹配）必须为 `github.com`，或已通过 `ghEnv(runtime.env.effectiveEnv)` 中的 `GH_HOST`、`gh` 的 `hosts.yml`（`readGhConfiguredHosts(..., { keepPort: true })`）或当前仓库的 git remote（`fetchRemoteWebUrl`）配置。任何非法语法或未配置主机/端口（包括 `--help` 类参数注入、前导零、云元数据 IP、`github.com:8443` 类非默认端口、重复 query 参数）均在拉起 `gh` 之前返回 HTTP `400`（`code: 'invalid_pr_reference'`）。
- **Worktree 目录解析：** 复用 `resolveSessionManagedGitCwdForRoute`（与 `GET /workspaces/:workspace/github/prs/:number/files` 一致），确保运行在托管 git worktree 中的会话按 worktree 仓库解析纯数字 PR。
- **响应格式（`200 OK`）：**
  - 解析成功：`{ v: 1, workspaceCwd, status: 'pr', number, url, state }`（再次校验 `number` 为正安全整数且 `url` 满足 `isValidSessionPrUrl`）。
  - `gh` 失败/不可用/超时：`{ v: 1, workspaceCwd, status: 'error', reason: 'unavailable' | 'timeout' | 'failed' }`（不透出原始 stderr 或宿主机路径）。
- **Capability 声明：** 在 `SERVE_CAPABILITY_REGISTRY`（`packages/sdk-typescript/src/daemon/capabilities.ts`）注册无条件基线能力 `workspace_github_pr_resolve: { since: 'v1' }`，在 `packages/cli/src/serve/capability-parity.ts` 标记 `NO_MANAGED_EQUIVALENT`，并在 `packages/web-shell/client/daemon/chat-capabilities.ts` 中补齐映射。

### 3. TypeScript SDK（`packages/sdk-typescript`）

- 在 `packages/sdk-typescript/src/daemon/types.ts` 和 `index.ts` 导出 `DaemonGitHubPullRequestResolution`。
- 在 `WorkspaceDaemonClient`（由 `client.workspaceByCwd(cwd)` 返回）新增 `workspaceGitHubResolvePullRequest(ref, cwd?, sessionId?)`，调用 `GET /workspaces/:workspace/github/prs/resolve`。

### 4. Web Shell 直通执行（`packages/web-shell`）

新增共享模块 `packages/web-shell/client/utils/pr-command.ts`，同时供 `App.tsx` 与 `ChatPane.tsx` 调用：

- **共享准入门禁（`canRunDirectPrCommand` + 活跃会话）：** 仅当已存在活跃 workspace 会话（已建立 `connection.sessionId` 与 `workspaceCwd`）且有正面证据表明 `/pr` 为当前启用的内置命令（`connection.commands` 包含 `source === 'builtin-command'` 的 `pr`）时才进入直通快路径；尚未建会话的新建草稿、standalone 会话、Live 会话、被 `slashCommands.disabled` 禁用的 `/pr` 以及自定义 `/pr` 命令均不拦截，继续走既有 daemon prompt 路径。携带图片、文件或输入标注的提交返回 `false` 并提示 `prCommand.attachmentsUnsupported`，避免静默丢弃附件。
- **裸 `/pr`：** 直接调用 `client.sessionStatus(sessionId, clientId)`（非阻塞 `GET /session/:id/status`，经 `readSessionPrsDetailed` 回填持久化 PR 绑定，并在 sidecar 损坏/不可读且无内存绑定时返回 `prsUnreadable: true`）；若 `prsUnreadable` 为真则显示 `prCommand.readFailed`，否则渲染已绑定 PR 列表与用法提示。
- **`/pr <number | url>`：**
  - 本地按与 `pr-command.ts` 相同的规则校验并规范化输入（与 `BindSessionPrDialog` 共享同一实现）。
  - 尽力读取当前会话状态（在未单独维护 worktree 状态的 `ChatPane.tsx` 中同时取回 `summary.worktree?.path`），用于判断目标 PR 是否已绑定（与 core `canonicalSessionPrUrl` 一致，对 `origin + pathname` 整体小写并去尾部斜杠比对）及传递 worktree `cwd`/`sessionId`。与裸 `/pr` 不同，带参 `/pr <number | url>` 在 `status?.prsUnreadable` 为真时仍继续解析并写入（与 CLI `/pr` 和 `BindSessionPrDialog` 保持一致），让显式绑定可以自助恢复损坏的 sidecar 而不陷入死锁；真实的非 ENOENT 磁盘 I/O 错误仍由服务端 metadata PATCH 路由中的 `upsertSessionPr` 拒绝。
  - 当 daemon 声明 `workspace_github_pr_resolve` 时调用 `workspaceGitHubResolvePullRequest`；若返回 `status: 'error'` 或非 2xx 失败，完整规范化 URL 仍不带 `state` 直接绑定，纯数字则区分 `failed` 与 `unavailable`/`timeout` 报错。
  - 面对未声明 `workspace_github_pr_resolve` 的旧版 daemon：完整 URL 仍直接绑定；纯数字在具备 `workspace_github_prs` 时尝试匹配 open PR 列表（从 `DaemonHttpError.body.code` 识别 `github_cli_unavailable`），否则提示粘贴完整 URL。
  - 按显式捕获的 `sessionId` 调用 `client.workspaceByCwd(workspaceCwd).updateSessionMetadata(sessionId, { pr }, clientId)`（非阻塞 `PATCH /workspaces/:workspace/session/:id/metadata`）写入绑定，即使在 `gh` 执行期间切换会话也不会错写到其他会话，并刷新工作区会话目录。
- **流式安全渲染：** 只要会话存在活跃回合（`streamingState !== 'idle'` 或 `sessionHasActivePrompt`，包括静默工具调用空档）即跳过本地 user 消息回显（避免 `applyTurnCollapse` 切分活跃回合），并以 `clearActiveText: false` 派发状态块（避免提前截断流式 assistant 文本块），同时用 `sessionOwnerGuard` 屏蔽切换会话后的过期异步回调。

## 风险与缓解措施

- **回合中写入 transcript 破坏流式消息：** 只要会话有活跃回合即跳过 `appendLocalUserMessage`，且所有状态块统一携带 `clearActiveText: false`。
- **向 `gh` 注入参数、凭据或任意主机：** 客户端与服务端双重校验 `ref`，以 `pullRequestViewUrl` + `isValidSessionPrUrl` 重建干净 URL，并按工作区 GitHub 主机白名单（`github.com`、`GH_HOST`、`gh` `hosts.yml` 或仓库 git remote）过滤主机。
- **切换会话后错写目标会话：** 按显式捕获的 `sessionId` 调用 `updateSessionMetadata(sessionId, { pr }, clientId)`，并用 `sessionOwnerGuard` 屏蔽切换会话后的 UI 回写。
- **误拦自定义 `/pr` 命令或回退 standalone/Live 行为：** `App.tsx` 与 `ChatPane.tsx` 统一经由 `canRunDirectPrCommand` 门控，standalone、Live 与自定义 `/pr` 命令一律直通既有路径。

## 验证计划

1. `packages/core/src/utils/github-prs.test.ts`：验证 `fetchPullRequestByReference` 正确透传自定义 `env`。
2. `packages/cli/src/serve/routes/workspace-github-prs.test.ts`、`capability-parity.test.ts`、`server.test.ts` 与 `integration-tests/cli/qwen-serve-routes.test.ts`：覆盖 `ref` 校验、主机白名单、worktree/子目录 `cwd`、`effectiveEnv`、错误映射、未信任/未知/generation（含 `gh` 期间）关闭 fail-closed 及 capability 基线断言。
3. `packages/sdk-typescript/test/unit/DaemonClient.test.ts`：覆盖 `workspaceGitHubResolvePullRequest` 请求路径、query 参数与响应解析。
4. `packages/web-shell/client/utils/pr-command.test.ts`、`i18n.test.ts`、`App.test.tsx`、`ChatPane.test.tsx`：验证回合流式期间免排队直通、裸 `/pr`、纯数字（含 merged/closed）、URL 降级绑定、大小写不敏感已绑定判定、切会话不跨会话错写、worktree 透传、旧版 daemon（含 `DaemonHttpError.body.code`）降级、standalone/Live/自定义命令避让以及 `clearActiveText: false`。
5. 执行 `npm run build && npm run typecheck`、ESLint/Prettier 检查、各受影响包的定向 Vitest 测试，以及本机真实 `qwen serve` + 真实 git 仓库/worktree + Chromium 端到端验证。
