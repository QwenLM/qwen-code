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
- **输入校验：** 要求 `ref` 为单个非空字符串，仅接受正整数（`/^[1-9]\d{0,8}$/`）、`#<正安全整数>`（规范化为纯数字字符串），或经 `pullRequestViewUrl(ref)` 规范化且通过 `isValidSessionPrUrl(canonical)` 校验的 `http(s)` PR URL。任何其他输入（包括 `--help` 类参数注入、前导零、仅含凭据的 URL、重复 query 参数）均在检查 `cwd` 或拉起 `gh` 之前返回 HTTP `400`（`code: 'invalid_pr_reference'`）。
- **Worktree 目录解析：** 复用 `resolveSessionManagedGitCwdForRoute`（与 `GET /workspaces/:workspace/github/prs/:number/files` 一致），确保运行在托管 git worktree 中的会话按 worktree 仓库解析纯数字 PR。
- **响应格式（`200 OK`）：**
  - 解析成功：`{ v: 1, workspaceCwd, status: 'pr', number, url, state }`（再次校验 `number` 为正安全整数且 `url` 满足 `isValidSessionPrUrl`）。
  - `gh` 失败/不可用/超时：`{ v: 1, workspaceCwd, status: 'error', reason: 'unavailable' | 'timeout' | 'failed' }`（不透出原始 stderr 或宿主机路径）。
- **Capability 声明：** 在 `SERVE_CAPABILITY_REGISTRY`（`packages/sdk-typescript/src/daemon/capabilities.ts`）注册无条件基线能力 `workspace_github_pr_resolve: { since: 'v1' }`，在 `packages/cli/src/serve/capability-parity.ts` 标记 `NO_MANAGED_EQUIVALENT`，并在 `packages/web-shell/client/daemon/chat-capabilities.ts` 中补齐映射。

### 3. TypeScript SDK（`packages/sdk-typescript`）

- 在 `packages/sdk-typescript/src/daemon/types.ts` 和 `index.ts` 导出 `DaemonGitHubPullRequestResolution`。
- 在 `DaemonWorkspaceClient` 新增 `workspaceGitHubResolvePullRequest(ref, options?)`，调用 `GET /workspaces/:workspace/github/prs/resolve`。

### 4. Web Shell 直通执行（`packages/web-shell`）

新增共享模块 `packages/web-shell/client/utils/pr-command.ts`，同时供 `App.tsx` 与 `ChatPane.tsx` 调用：

- **自定义命令避让（`isBuiltinPrCommand`）：** 当 `connection.commands` 中存在名为 `pr` 且 `source !== 'builtin-command'` 的条目时，不拦截，交由常规命令发送流程处理。
- **Workspace 与活跃会话守卫：** 在 `App.tsx` 的 `NON_WORKSPACE_BLOCKED_COMMANDS` 中加入 `'pr'`（与 `'prs'`、`'diff'`、`'log'`、`'branch'` 一致）。`App.tsx` 与 `ChatPane.tsx` 执行 `/pr` 前均要求当前已连接活跃 workspace 会话。
- **裸 `/pr`：** 直接调用 `client.sessionStatus(sessionId, clientId)`（非阻塞的 `GET /session/:id/status`，会从 sidecar 回填持久化 PR 绑定）并渲染已绑定 PR 列表与用法提示。
- **`/pr <number | url>`：**
  - 本地按与 `pr-command.ts` 相同的规则校验并规范化输入。
  - 尽力读取当前会话状态（在未单独维护 worktree 状态的 `ChatPane.tsx` 中同时取回 `summary.worktree?.path`），用于判断目标 PR 是否已绑定及传递 worktree `cwd`/`sessionId`。
  - 当 daemon 声明 `workspace_github_pr_resolve` 时调用 `workspaceGitHubResolvePullRequest`；若返回 `status: 'error'`，完整规范化 URL 仍不带 `state` 直接绑定，纯数字则区分 `failed` 与 `unavailable`/`timeout` 报错。
  - 面对未声明 `workspace_github_pr_resolve` 的旧版 daemon：完整 URL 仍直接通过 `bindSessionPr` 绑定；纯数字在具备 `workspace_github_prs` 时尝试匹配 open PR 列表，否则提示粘贴完整 URL。
  - 通过 `actions.bindSessionPr(binding)`（非阻塞 `PATCH /session/:id/metadata`）写入绑定，随后更新 `currentSessionSummary` 并刷新当前 workspace 会话目录。
- **流式安全渲染：** 只要会话存在活跃回合（`streamingState !== 'idle'` 或 `sessionHasActivePrompt`，包括静默工具调用空档）即跳过本地 user 消息回显（避免 `applyTurnCollapse` 切分活跃回合），并以 `clearActiveText: false` 派发状态块（避免提前截断流式 assistant 文本块），同时用 `sessionOwnerGuard` 屏蔽切换会话后的过期异步回调。

## 风险与缓解措施

- **回合中写入 transcript 破坏流式消息：** 流式期间跳过 `appendLocalUserMessage`，且所有状态块统一携带 `clearActiveText: false`。
- **向 `gh` 注入参数或凭据：** 客户端与服务端双重校验 `ref` 并使用 `pullRequestViewUrl` + `isValidSessionPrUrl` 重建干净 URL。
- **切换会话后异步结果回写错位：** 发起前捕获 `sessionOwnerGuard`，回调时校验 owner 仍匹配当前会话才写入 UI 状态。
- **误拦用户自定义 `/pr` 命令：** 仅当 `connection.commands` 中 `pr` 未被非内置命令覆盖时才本地直通。

## 验证计划

1. `packages/core/src/utils/github-prs.test.ts`：验证 `fetchPullRequestByReference` 正确透传自定义 `env`。
2. `packages/cli/src/serve/routes/workspace-github-prs.test.ts`、`capability-parity.test.ts`、`server.test.ts`：覆盖 `ref` 校验、参数注入拒绝、worktree `cwd`、`effectiveEnv`、错误映射、未信任/未知/generation 关闭 fail-closed 及 capability 基线断言。
3. `packages/sdk-typescript/src/daemon/DaemonClient.test.ts`：覆盖 `workspaceGitHubResolvePullRequest` 请求路径、query 参数与响应解析。
4. `packages/web-shell/client/utils/pr-command.test.ts`、`i18n.test.ts`、`App.test.tsx`、`ChatPane.test.tsx`：验证回合流式期间免排队直通、裸 `/pr`、纯数字（含 merged/closed）、URL 降级绑定、已绑定与新绑定文案区分、worktree 透传、旧版 daemon 降级、自定义 `/pr` 避让以及 `clearActiveText: false`。
5. 执行 `npm run build && npm run typecheck`、ESLint/Prettier 检查以及各受影响包的定向 Vitest 测试。
