# Managed Agent 与 Daemon 共享 GitHub PR 支持设计（Slice 1 + Slice 2）

> [English](./2026-12-19-managed-shared-github-pr.md)

## 1. 背景与目标

Daemon（`qwen serve`）已经基于 `packages/core/src/utils/github-prs.ts`、`packages/core/src/tools/shell-pr-binding.ts`、`packages/core/src/services/session-pr-service.ts` 以及 Web Shell 组件（`SessionPrBadge`、`BindSessionPrDialog`、`GitHubPrsDialog`）提供了完整的 GitHub PR 体验。此前 Managed Agent（包括本地 `qwen serve --managed` 与远端多租户 `managed-agent-server`）将全部 Workspace/Session 级 PR 能力标记为 `NO_MANAGED_EQUIVALENT`，导致 Managed 会话缺少原生 PR 绑定、徽标展示、`gh pr create` 自动捕获以及工作区 PR 浏览能力。

本设计通过**直接复用**既有 TypeScript GitHub 引擎与 Web Shell UI 组件（避免在 Java 控制面维护第二套 GitHub 实现），同时为**本地 `qwen serve --managed`** 与**远端多租户 Managed Agent** 交付 Slice 1（会话原生 PR 绑定、自动捕获与徽标）与 Slice 2（工作区只读 PR 列表、解析、文件列表与状态刷新）。

### 非目标（延后 / 边界项）

- PR 写操作（`merge`、`auto-merge`、`update-branch`、`dismiss`）、`workspace/setup-github` 与 `/autofix-pr` watch 均不在 Slice 1+2 范围内。
- 将 `pr-watch-evaluator.ts` 下沉至 `packages/core` 并统一 Daemon 与 Managed 的 PR Watch 状态机及 8 种转换词表，归入 Slice 3。

## 2. 总体架构与共享/分叉边界

```mermaid
flowchart TB
  subgraph UI["Web Shell（共享 daemon-free UI）"]
    MC["Managed 宿主<br/>ManagedSessionsPage + ManagedGitHubPrsDialog"]
    DC["Daemon 容器<br/>useWorkspace + PR 写操作/决策槽位"]
    SC["共享 Daemon-Free 组件<br/>SessionPrBadge, BindSessionPrDialogContent,<br/>GitHubPrsDialogContent, GitHubPrDetailViewContent"]
    MC --> SC
    DC --> SC
  end

  subgraph CP["Java 控制面与持久层（薄账本与鉴权）"]
    API["ManagedGitHubPrController<br/>WebShell PR / 凭据路由 + 内部 /prs:record"]
    SVC["ManagedGitHubPrService<br/>三级凭据解析（代次绑定 Channel 回退）<br/>同事务 writer 租约校验 + 并发安全刷新合并<br/>远端无凭据：HTTP 409 fail-closed"]
    WFS["WorkspaceFileStore（Java）<br/>本地 / SSH 作用域、READER / OPERATOR 权限与根身份校验"]
    CH["ManagedChannelService<br/>GitHub Channel 注册时同步代次绑定凭据"]
    DB[("零迁移 SQL<br/>ma_session_record + ma_resource（PR 绑定）<br/>ma_extension_settings（AES-GCM 加密凭据）")]
    API --> SVC
    SVC --> DB
    SVC --> WFS
    CH --> DB
  end

  subgraph EXEC["Node 执行面（直接复用 packages/core）"]
    WORKER["Node Bootstrap Worker<br/>managed-runtime-bootstrap probe.github -> managed-workspace-github<br/>主机/端口白名单、工作区 Git 根边界、隔离 GH_CONFIG_DIR"]
    TOOL["ManagedToolExecutor + Hosted Harness<br/>broker 路径与 v3 publication acceptShell"]
    CORE["共享 packages/core 引擎<br/>github-prs.ts + shell-pr-binding.ts -> gh CLI"]
    WORKER --> CORE
    TOOL --> CORE
  end

  MC -->|"WebShell REST + defaultCwdRelative / 会话级 bind(ref)"| API
  WFS -->|"通过 stdin JSON 执行读/刷新"| WORKER
  TOOL -->|"gh pr create -> createdPrs -> POST .../prs:record"| API
```

| 层次                 | 共享实现                                                                                                                                                                                                                        | 显式分叉点                                                                                                                                                                                                                                                                                                                                                    |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **GitHub / PR 引擎** | `packages/core/src/utils/github-prs.ts`、`packages/core/src/tools/shell-pr-binding.ts`、`packages/core/src/services/session-pr-service.ts`，运行于 Node 执行面（`managed-runtime-bootstrap` worker 与 `ManagedToolExecutor`）。 | 无分叉——Java 控制面不重写任何 `gh` CLI 调用或 GraphQL 解析。                                                                                                                                                                                                                                                                                                  |
| **持久化模型**       | 与 Daemon 同形的 JSON 结构（`SessionPrInfo` / `WebShellSessionPr`）。                                                                                                                                                           | Daemon 写本地 `chats/<sid>.pr.json`；Managed 落控制面 SQL（`ma_session_record` + `ma_resource`，零表结构迁移），保障多实例一致性。                                                                                                                                                                                                                            |
| **凭据与安全边界**   | 相同的 `env` 注入接口传入 `github-prs.ts`。                                                                                                                                                                                     | 远端多租户 Managed **严格仅认显式 token**（工作区显式凭据优先，其次回退到同工作区在渠道注册时同步的活跃 GitHub Channel 凭据），并隔离 `GH_CONFIG_DIR` 防止宿主机 `gh` 跨租户泄露；本地 `qwen serve --managed` 显式开启 `qwen.managed-agent.runtime-broker.local-github-auth-enabled=true`（非 `local-process` provisioner 时启动即拒）以允许回退宿主机 `gh`。 |
| **Web Shell UI**     | `SessionPrBadge`、`BindSessionPrDialogContent`、`GitHubPrsDialogContent`、`GitHubPrDetailViewContent`。                                                                                                                         | 拆分为 daemon-free `*Content.tsx` 模块（adapter 与 render-slot 驱动，供 Managed 导入以确保 `managed-host` bundle 不含 `daemon-react-sdk`）与薄 Daemon 容器封装（`BindSessionPrDialog`、`GitHubPrsDialog`、`GitHubPrDetailView`），Daemon 默认继续接线 `useWorkspace()`、行动作与决策面板，行为零回归。                                                        |

## 3. 凭据解析优先级与隔离策略

每次工作区 GitHub 操作均由 `ManagedGitHubPrService` 按严格顺序解析凭据：

1. **工作区显式 GitHub Token（最高优先）**：使用 `SecretProtector`（`AesGcmSecretProtector`）加密存入 `ma_extension_settings` 保留命名空间 `extension_id = "__qwen_workspace_github__"`（取最新 `settings_revision`）。API 永不返回明文 token，状态接口仅返回 `{ configured, source, host, localGhFallbackEnabled }`。
2. **同工作区 GitHub Channel Token 回退**：GitHub Channel 通过 `ManagedChannelControlPlane.register` 注册时携带 `{ token, host }` 凭据（保留非默认端口），`ManagedChannelService` 将其连同 `stored.accountGeneration()` 存入长度有界键 `"__qwen_ch_gh__:" + sha256(channelId)`（固定 79 字符，128 字符合法 Channel ID 也不会超 `extension_id` 列宽）。新一代无凭据注册会清空旧凭据，过期代次写入会被拒绝，且 `resolve` 严格核对 `stored.accountGeneration == channel.account_generation`，确保换代后绝不复用旧 token。
3. **宿主机 `gh` 回退（仅本地 Managed 模式）**：仅当 `qwen.managed-agent.runtime-broker.local-github-auth-enabled=true` 时允许。`ManagedAgentProperties` 启动校验强制要求仅在 `local-process` 且未启用外部/SSH provisioner 时才允许开启该开关。

显式 token 执行（`mode: "token"`）时，Node worker 仅向 `gh` 注入 `GH_TOKEN`（企业主机同时注入 `GH_HOST` / `GH_ENTERPRISE_TOKEN`），并每次调用生成一个不可预测、经 `lstat` 确认不存在的新 `GH_CONFIG_DIR` 路径（`os.tmpdir()` 下的 128 位随机名），彻底杜绝 `gh` 回读宿主机 `~/.config/gh/hosts.yml`，也不给本机用户预先投放 `config.yml`/`hosts.yml` 的机会。`local_gh` 模式还会清理影响仓库选择的环境变量（`GIT_DIR`、`GIT_WORK_TREE` 等 `GIT_*` 覆盖），确保 Git 与 `gh` 只读取 Workspace 自身检出。worker 以 `git remote -v` 报告的生效 fetch URL（与 `gh` 一致地应用 `url.*.insteadOf`）解析 remote，将每个目标 URL 或仓库 remote 的规范化主机与端口同凭据绑定端点匹配（未设 host 时默认限定 `github.com`；`local_gh` 模式核对可信 `gh` 主机），并把列表、变更文件与按编号解析固定到完整带主机的 `--repo [HOST/]OWNER/REPO`（包括 `github.com/...`），防止环境中的 `GH_HOST` 把请求导向其他主机；不匹配时直接拒绝且不调用 `gh`。同时设置 `GIT_CEILING_DIRECTORIES` 并校验解析出的 Git 根目录位于已验证 Workspace 根目录内，避免越界查询父仓库。Token 仅经 stdin JSON 传给短生命周期 worker，绝不出现在命令行参数、日志或错误文本中（报错返回前会先对 token 脱敏）。

远端模式下（`local-github-auth-enabled=false`）若前两级均无可用凭据，服务端直接 fail-closed 返回 HTTP `409`（`github_credential_required`），不拉起 `gh` 子进程。

## 4. 零迁移持久化方案

无需修改 `V1__managed_schema.sql` 或 `FROZEN_V1_SHA256`：

- **会话 PR 绑定（`JdbcManagedSessionPrStore`）**：
  - 每个会话在 `ma_session_record` 中维护一条 `record_kind = 'DOMAIN'`、`domain = 'session_pr'`、`record_id = 'bindings'` 记录，引用内联 `ma_resource`（`storage_kind = 'MYSQL_INLINE'`、`kind = 'managed-session-pr-bindings'`、`state = 'REFERENCED'`）并写入 `ma_resource_ref`（`owner_kind = 'SESSION_RECORD'`）。
  - 内容为 `{ "version": 1, "prs": [ ... ] }`，字段与 Daemon `SessionPrInfo` 对齐（`number`、`url`、`state`、`headRefName`、`baseRefName`、`isDraft`、`mergeStateStatus`、`source`、`role`、`activity`、`updatedAt`），数量上限与 `SESSION_PR_LIST_LIMIT`（10）一致。
  - `ManagedAgentService.webShellSessions` / `webShellSession` 通过单次批量查询 `findSessionPrs(tenantId, sessionIds)` 将绑定结果投影到 `WebShellSession.prs`。
- **工作区 GitHub 凭据（`JdbcWorkspaceGitHubCredentialStore`）**：
  - 使用 `SecretProtector`（AAD 绑定 `(tenantId, workspaceId, extensionId, revision)`）加密存入 `ma_extension_settings`。清除凭据时追加空对象 `{}` 的新 revision，保持单调可审计。

## 5. 共用 Node 执行通路与自动捕获

### 5.1 工作区 GitHub Worker（`managed-workspace-github.ts`）

直接复用 `WorkspaceFileStore` 的工作区作用域/挂载/路径校验（`LOCAL` 经 `LocalWorkspaceFiles.readGitHub` / `WorkspaceFileProcess`，`SSH_LOCAL` 经 `SshWorkspaceFiles.github` / `SshWorkspaceService`）进入 `managed-runtime-bootstrap.ts`（`operation: "probe"`，`request.github`）：

- 支持操作：`list`、`resolve`、`files`、`refresh`。
- 直接调用 `@qwen-code/qwen-code-core/utils/github-prs.js` 的 `fetchGitHubPullRequests`、`fetchPullRequestByReference`、`fetchGitHubPullRequestFiles`、`fetchGitHubPullRequestViewsBatch` 与 `fetchGitHubPullRequestCommentActivitiesBatch`。
- `LocalWorkspaceFiles.readGitHub` 使用独立有界输出上限（`2 MiB`）和网络超时（`30s`），避免大 PR 列表或变更文件列表触发普通文件读取的 `64 KiB` 限制。
- GitHub 操作使用独立的小并发预算（与普通工作区文件读取分离），避免慢速 GitHub 主机挤占对延迟敏感的文件读取。

### 5.2 `gh pr create` 自动捕获

- `packages/core/src/tools/shell-pr-binding.ts` 新增可选回调 `onPrCreated?: (pr: CreatedSessionPr) => Promise<void> | void`（Daemon 默认行为不变）。
- `packages/core/src/tools/shell.ts` 将 `ShellToolInvocation.execute` 单次执行选项中的 `onSessionPrCreated` 透传给 `bindGhPrCreateOutcomes`。
- `ManagedToolExecutor` 为每次 shell 调用传入收集回调，将已校验的新建 PR 放入 `ManagedToolResultPayload.createdPrs`（及 v3 `ToolResultEnvelope.createdPrs`，不进入模型侧 `managedToolDigest`）。
- `hosted-workspace-tool-turn.ts` 在 v2 broker 路径与 v3 publication `acceptShell` 路径上均使用现有 writer 凭据 best-effort 调用 `POST /internal/managed-session-store/v1/sessions/{sessionId}/prs:record`；控制面在同一个 SQL 事务内执行带锁 `authorizeOrdinary` writer 租约校验与 `JdbcManagedSessionPrStore` 落库，确保已被接管或处于 draining 的旧 writer 无法提交。
- 刷新操作不跨 GitHub 网络请求持有 SQL 锁；worker 返回后由 `JdbcManagedSessionPrStore.applyRefreshUpdates` 在会话行锁内重读并仅更新仍存在的绑定，保留并发绑定与解绑。解绑操作校验所给 URL 与编号一致，提供 URL 时要求编号与规范化完整 URL 同时匹配。

## 6. 控制面 API 清单

全部新增路由均登记至 `SurfaceRegistry` 并受租户、Actor 与工作区权限校验约束：

| 路由                                                                      | 作用域 / 鉴权 | 说明                                                                                         |
| ------------------------------------------------------------------------- | ------------- | -------------------------------------------------------------------------------------------- |
| `POST /api/agent/web-shell/v1/sessions/prs/bind`                          | 会话操作者    | 绑定 PR（完整 URL 可离线直接绑定，裸编号经共用 worker 解析）并落库。                         |
| `POST /api/agent/web-shell/v1/sessions/prs/unbind`                        | 会话操作者    | 按 `number`（及可选 `url`）解绑 PR。                                                         |
| `POST /api/agent/web-shell/v1/sessions/prs/refresh`                       | 会话读者      | 经共用 worker 刷新已绑定 PR 的最新状态、CI 与评论活动并回写。                                |
| `POST /api/agent/web-shell/v1/workspaces/github/prs/list`                 | 工作区读者    | 只读列出工作区 PR（`state`、`author`、`search`、`limit`）。                                  |
| `POST /api/agent/web-shell/v1/workspaces/github/prs/resolve`              | 工作区读者    | 按编号或 URL 解析单个 PR 详情。                                                              |
| `POST /api/agent/web-shell/v1/workspaces/github/prs/files`                | 工作区读者    | 只读获取 PR 变更文件列表及增删行数（`additions`/`deletions`）。                              |
| `POST /api/agent/web-shell/v1/workspaces/github/credentials/status`       | 工作区读者    | 返回凭据配置状态（`configured`、`source`、`host`、`localGhFallbackEnabled`），绝不返回明文。 |
| `POST /api/agent/web-shell/v1/workspaces/github/credentials/set`          | 工作区操作者  | 加密保存或清除工作区 GitHub token 及可选 host。                                              |
| `POST /internal/managed-session-store/v1/sessions/{sessionId}/prs:record` | 内部会话写者  | 接收 Hosted Harness 自动捕获的 `gh pr create` PR 绑定。                                      |

## 7. Web Shell UI 复用

- `BindSessionPrDialogContent` / `BindSessionPrDialog`：拆分为 daemon-free 内容模块（导出泛型 `useSessionPrBindController` 与 adapter 驱动的 `BindSessionPrDialog`）和薄 Daemon 容器（默认接线 `useWorkspace()`），Managed 导入内容模块并注入基于 `JavaManagedAgentClient` 的适配层：对 `#编号` 输入直接走会话级 `bindReference`（兼容独立 session worktree），对完整 URL 保留离线直接绑定。
- `GitHubPrsDialogContent` / `GitHubPrDetailViewContent` / `GitHubPrsDialog` / `GitHubPrDetailView`：拆分为 daemon-free 内容模块（通过 render-slot 注入 Daemon 独有的行动作与 PR 决策面板，并将 `useWorkspacePrSessionLinks` 隔离至 `github-prs-session-links-daemon.ts`），确保 `managed-host` bundle 不引入 `daemon-react-sdk`。Managed 从 `GitHubPrsDialogContent` 导入 `GitHubPrsContent`，注入只读适配层并透传工作区 `defaultCwdRelative`（默认 `.`），隐藏创建、autofix 与写动作，完整复用列表、筛选、搜索、共用的 PR 活动富化（冲突与验证失败徽标）、详情中的变更文件列表及增删行数统计，以及只读模式下保留的关联会话跳转（同一 PR 绑定多个会话时提供会话选择器）。
- `ManagedSessionNavigationRow`：直接复用 `SessionPrBadge` 渲染 `session.prs`。
- `ManagedSessionsPage` 与 `ManagedWorkspaceNavigation`：接入会话 PR 绑定/刷新入口、工作区 Pull Requests 只读弹窗入口（透传 `defaultCwdRelative`），以及工作区 GitHub Token 配置/状态入口。

## 8. 验收标准

1. 本地 `qwen serve --managed` 在未配置工作区 token 时可开箱复用宿主机 `gh` 登录态，配置显式工作区 token 时优先使用显式 token。
2. 远端多租户 Managed 若将 `local-github-auth-enabled=true` 与非 `local-process` provisioner 组合会在启动阶段直接拒绝；无工作区 token 且无活跃同工作区 GitHub Channel token 时 fail-closed 返回 `409 github_credential_required`。
3. 显式工作区 token 优先级高于 Channel token 回退；明文 token 永不出现在 API 响应、日志或错误消息中。
4. Managed 会话支持手动绑定（URL 离线 / 编号在线）、解绑、状态刷新及 `gh pr create` 自动捕获，并通过单次批量 SQL 投影到 `WebShellSession.prs`。
5. `BindSessionPrDialog`、`GitHubPrsDialog` 与 `SessionPrBadge` 直接复用于 Managed，不复制组件且不回归 Daemon 行为。
6. Java（`SurfaceRegistryGateTest`、`ManagedAgentPropertiesTest`、`ConfigurationReferenceGeneratorTest` 及新增 PR/凭据测试）与 TypeScript（`core`、`cli`、`web-shell`）的单测、构建、lint 与类型检查全部通过。
