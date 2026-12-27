# Managed Workspace Git：只读 v1

[English](managed-workspace-git.md) | [简体中文](managed-workspace-git.zh-CN.md)

G0 · 2026-12-27 · 提案，已为并行 PR 冻结接口；尚未上线。

## 范围与现状

为 Managed Workspace 或 Session 展示当前分支、状态、工作区相对 HEAD 的差异（含未跟踪文件）、单文件差异块和 HEAD 历史。不做 clone、联网 Git、切换分支、写索引或写仓库。凭据管理独立于读取。

`packages/serve/src/routes/` 下的 `workspace-git.ts`、`workspace-git-diff.ts` 和 `workspace-git-log.ts` 通过 GET `/workspace/git` 和 `/workspaces/:workspace/git` 提供状态；其他读取追加 `/diff`、`/diff/file` 或 `/log`。复用数据，不复用其运行时选择、缓存或 HTTP 处理器。Managed 必须先对所选目标授权，再在文件所在端运行 Git。

## 冻结的读取契约

POST `/api/agent/web-shell/v1/workspaces/git/read`，JSON 请求为 `Locator & Query`；HTTP 200 直接返回 `Result`。示例：`{"sessionId":"s1","operation":"diffFile","path":"src/a.ts"}`。以下是结构契约，不新增共享包。仅通过 **type-only** 从 `@qwen-code/sdk/daemon` 导入 daemon 类型（定义见 `packages/sdk-typescript/src/daemon/types.ts`）。

```ts
type Locator =
  | { sessionId: string }
  | { workspaceId: string; cwdRelative: string };
type Query =
  | { operation: 'status' }
  | { operation: 'diff' }
  | { operation: 'diffFile'; path: string }
  | { operation: 'log'; skip?: number; limit?: number };
type Public<T> = Omit<T, 'workspaceCwd' | 'worktreeSupported'>;
type Result =
  | { operation: 'status'; data: Public<DaemonWorkspaceGitStatus> }
  | { operation: 'diff'; data: Public<DaemonWorkspaceGitDiff> }
  | { operation: 'diffFile'; data: Public<DaemonWorkspaceGitDiffHunks> }
  | { operation: 'log'; data: Public<DaemonGitLog> };
type GitReader = (repoRoot: string, query: Query) => Promise<Result>;
```

- 定位器必须二选一（工作区根为 `.`）；拒绝未知、混用、空值或不适用于当前操作的字段。`path` 是非空、按字面解释、以斜杠分隔的仓库相对路径；拒绝绝对路径、盘符、反斜杠、NUL、空段、`.` 或 `..` 段及符号链接逃逸。日志参数为整数：`skip` 0–10000（默认 0），`limit` 1–200（默认 50）；当 `hasMore` 且未越界时按返回条数推进。
- 响应操作必须匹配。状态 `v: 2`：必填 `branch`、`detached`、`hasHead`、`staged`、`unstaged`、`untracked`、`conflicted`；分离时显示短 SHA。其余 `v: 1`：保留 SDK 总数、`hiddenCount`、截断和分页语义。尚无提交：显示分支名，`hasHead:false`，差异和日志均不可用。不可用表示 `available:false`、数组为空、总数为零、适用时 `hasMore:false`；未变化或二进制文件的差异块也如此。失败不得伪装成干净状态。
- HTTP 错误使用 `{error:{code,message}}` 加现有追踪元数据。保留 Managed 鉴权、功能开关与范围错误（含 404 `session_not_found`、409 `workspace_file_scope_changed`）。本接口映射：400 `invalid_request`；409 `workspace_git_unsupported`（存储或能力）、`workspace_git_scope_invalid`（检出失效）、`workspace_git_not_repository`（普通非仓库）；502 `workspace_git_unavailable`（执行失败、超时、超限、响应畸形）；503 `workspace_files_busy`。诊断不得包含原始 stderr、宿主绝对路径元数据或凭据。

## A — 共享读取引擎

`packages/serve/src/workspace-git-read.ts` 导出 `Query`、`Result`、`GitReader`、`readWorkspaceGit: GitReader`。输入是已验证的检出根绝对路径，不是定位器。失败抛出带 `code` 的 `Error`（`invalid_request`、`workspace_git_not_repository`、`workspace_git_unavailable`）。安全时复用 `packages/core/src/utils/gitDiff.ts`（`getGitWorkingTreeStatus`、`fetchGitDiff`、`fetchGitDiffHunksForFile`、`fetchGitLog`）和 daemon 响应转换；否则复用解析器并限制执行环境。不启动 daemon，不改路由。

使用固定参数、字面路径、有界读取和干净环境；禁用可选锁、交互提示、惰性拉取、外部 diff、textconv、钩子和可执行过滤器。不安全配置直接拒绝，不执行辅助程序。父检出不得读取保留的 `.qwen-managed-worktrees` 内容。不接收密钥，不查询凭据。

## B — 授权与 worker

在 `packages/managed-agent-server/` 下新增 `server` API `ManagedWorkspaceGitController` → `persistence` 的 `WorkspaceFileStore.git(String tenant, String actor, Locator locator, Map<String,Object> query)`，返回 `Map<String,Object>`（`Result`）。使用 `TenantContext`，严格校验，仿照 `github` 传输，**不调用** `ManagedGitHubPrService.buildWorkerAuth`。B 负责 `contracts/src/main/resources/openapi/managed-agent-public-api.openapi.json` 和重新生成的 Web Shell `generated/managed-agent-api.ts`。

- 在 I/O 前后分别调用 `readScope(tenant, actor, locator, true)`，I/O 在事务外。Workspace 使用 `resolveForReader`；Session 使用持久化绑定、所有者可见性、`canCreate`、代际和 SSH 访问检查。比较绑定、版本、挂载、围栏和身份；丢弃过期结果。保留 `JdbcSessionWorktreeStore.descriptor` 与 `requireReady`，通过 `sessionFileScope` 核实前缀、摘要、版本和设备号/inode。应有的描述符缺失、worktree 过期、移位或无法验证时拒绝，绝不按工作区重试。
- `LOCAL` 扩展 `LocalWorkspaceFiles` / `WorkspaceFileProcess`，`SSH_LOCAL` 扩展 `SshWorkspaceFiles`。要求 `workspaceGit: 1`；保留现有 probe 身份/标记信封，新增与其他操作互斥的 `git: {protocolVersion:1,...query}`。返回 `{qwenVersion,git:{protocolVersion:1,...result}}`，失败时同一信封内用 `git:{protocolVersion:1,error:{code}}`。校验版本、结构、操作及错误码白名单；剥离传输字段。交换限时 30 秒、输出上限 2 MiB。SSH 不回退到本地。
- `packages/serve/src/managed-workspace-git.ts` 导出 `runManagedWorkspaceGit(root: string, cwdRelative: string, rawRequest: unknown, expected: {device:string; inode:string}, sessionScope: SessionWorkspaceFileScope | undefined, read: GitReader): Promise<Record<string, unknown>>`，返回内层 `git` 对象。集成前在本地声明兼容类型。参照 `managed-workspace-github.ts` 调用 `workspaceFileDirectories`，读取后复核身份。仅在授权根内发现仓库；worktree 必须命中对应检出并验证 Git 元数据关联，绝不上溯至父仓库。除验证过的 worktree 关联外，拒绝外部 gitdir/common dir、alternates 和保留路径。只向 `read` 传检出根和已校验的查询。

## C — Managed 界面

本节和 D 的路径均相对 `packages/web-shell/client/components/managed/`。在 `managed-workspace-git.ts` 导出 `Locator`、`Query`、`Result`；在 `java-managed-agent-client.ts` 新增 `JavaManagedAgentClient.readWorkspaceGit(request: Locator & Query, signal?: AbortSignal): Promise<Result>`，使用 `post`。在 `ManagedWorkspaceGitDialog.tsx` 导出 `ManagedWorkspaceGitDialog({client, locator, onClose})`；属性类型依次为 `Pick<JavaManagedAgentClient, 'readWorkspaceGit'>`、`Locator`、`() => void`。

使用 `../changes/GitDiffHunks.tsx`，不用含写操作的 `GitDialog`。不导入 daemon 运行时代码，不调用凭据接口，不接收绝对 cwd。展示计数、分支、文件列表、差异块、分页历史、加载、空态、截断和错误。安全渲染不可信文本。切换目标或关闭时中止请求并丢弃旧响应；Session 失败绝不改用工作区。

## D — Git HTTPS 凭据

在 `ManagedGitCredentialsDialog.tsx` 导出 `ManagedGitCredentialsDialog({client, workspaceId, onClose})`；属性类型依次为 `Pick<JavaManagedAgentClient, 'getWorkspaceGitHubCredentialStatus' | 'setWorkspaceGitHubCredential'>`、`string`、`() => void`。复用 `ManagedGitHubPrsDialog.tsx` 的凭据控件。首轮仅支持已有存储支持的 GitHub HTTPS 主机，不扩展到任意提供商。说明修改令牌也影响 GitHub PR。

复用 POST `/api/agent/web-shell/v1/workspaces/github/credentials/` + `status`（读者，`{workspaceId}`）或 `set`（操作员，保存/轮换用 `{workspaceId,token,host?}`，清除用 `{workspaceId,clear:true}`）。均返回 `ManagedWorkspaceGitHubCredentialStatus`（`workspaceId`、`configured`、`source`、`host?`、`localGhFallbackEnabled`）。沿用加密的 `JdbcWorkspaceGitHubCredentialStore` 优先级 `workspace` → `channel` → `local_gh` → `none`；清除仅移除工作区覆盖值。回退来源不等于已保存的 HTTPS 令牌。保留主机校验和已有错误。令牌不得回显、写入浏览器存储、记入日志或传给 Git 读取；提交、切换和关闭时清空输入。

## 集成与验收

A/B/C/D 均从 G0 分支独立构建，不导入其他并行 PR 的改动。测试替身仅限测试。接线前 B 不得宣告支持；能力缺失返回不支持。仅集成 PR 将 B 的本地类型替换为 A 的类型，在 `packages/serve/src/managed-runtime-bootstrap.ts` 绑定 `readWorkspaceGit`，前后核实 SSH 标记，宣告能力，并在 Managed 宿主挂载 C/D。禁止占位读取器、伪造成功或预埋模拟服务。

- A：真实仓库、与 daemon 对拍、分离/无提交、混合变更、二进制、重命名、截断、分页、不安全路径及索引/引用不变。
- B：两种传输、严格信封、派发前拒绝越权、派发后范围不符、父仓库有效但 worktree 已删除、旧 worker、超时及超大输出。断言无 `auth`。
- C/D：组件与请求测试覆盖精确请求体、过期响应、键盘访问、无 daemon 流量、读者/操作员分权、轮换、清除、回退和脱敏。
- 每个 PR 运行相关测试及仓库构建/类型检查或适用的 Java 模块检查。集成使用真实 `LOCAL` 和 `SSH_LOCAL` 检出及不同 Session 分支验证两端，有无凭据各跑一次；要求读取一致、删除 worktree 后拒绝、无 Git 外连且 daemon 行为不变。
