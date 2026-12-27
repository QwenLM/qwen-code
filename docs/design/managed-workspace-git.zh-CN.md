# Managed Workspace Git：只读 v1

[English](managed-workspace-git.md) | [简体中文](managed-workspace-git.zh-CN.md)

2026-12-27 · 提案见 [#22682](https://github.com/QwenLM/qwen-code/pull/22682)，尚未上线。G0 是四个并行 PR 的设计基线，冻结 HTTP 与 worker 协议、检出隔离规则和凭据边界。内部方法签名仅供实现参考。

## 范围与现状

用户需要检查所选 Managed Workspace 或 Session，无需提供凭据，也不能误读父检出。A–C 展示当前分支、状态、工作区相对 HEAD 的差异（含未跟踪文件）、单文件差异块和 HEAD 历史。Git 读取不做 clone、不访问远端、不切换分支、不写索引或仓库。D 另提供独立对话框管理现有的工作区 GitHub 令牌，只写入凭据设置。

`packages/serve/src/routes/` 下的 `workspace-git.ts`、`workspace-git-diff.ts` 和 `workspace-git-log.ts` 通过 GET `/workspace/git` 和 `/workspaces/:workspace/git` 提供状态。其他读取追加 `/diff`、`/diff/file` 或 `/log`。

这些处理器选择 daemon 运行时并使用其本地状态。Managed 必须根据持久化绑定校验租户和操作者的权限，且检出可能位于 SSH 主机。沿用 Managed 文件 API 的 POST 方式，四种操作可共用同一套范围检查。专用的 `git` worker 请求在文件所在端执行，无需启动 daemon，不共享其缓存，也不继承 GitHub 认证信息。

## 冻结的读取契约

POST `/api/agent/web-shell/v1/workspaces/git/read`，JSON 请求为 `Locator & Query`，例如 `{"sessionId":"s1","operation":"diffFile","path":"src/a.ts"}`。HTTP 200 直接返回 `Result`。使用结构类型，不新增共享包。仅通过 **type-only** 从 `@qwen-code/sdk/daemon` 导入 daemon 类型（定义见 `packages/sdk-typescript/src/daemon/types.ts`）。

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
type Status = Pick<
  DaemonWorkspaceGitStatus,
  'hasUpstream' | 'ahead' | 'behind' | 'stashCount' | 'operation' | 'computedAt'
> & {
  v: 2;
  branch: string;
  detached: boolean;
  hasHead: boolean;
  staged: number;
  unstaged: number;
  untracked: number;
  conflicted: number;
};
type Result =
  | { operation: 'status'; data: Status }
  | { operation: 'diff'; data: Public<DaemonWorkspaceGitDiff> }
  | { operation: 'diffFile'; data: Public<DaemonWorkspaceGitDiffHunks> }
  | { operation: 'log'; data: Public<DaemonGitLog> };
type GitReader = (repoRoot: string, query: Query) => Promise<Result>;
```

- 定位器必须二选一（工作区根为 `.`）；拒绝未知、混用、空值或不适用于当前操作的字段。`path` 是非空、按字面解释、以斜杠分隔的仓库相对路径，最长 1024 个 UTF-16 代码单元。拒绝绝对路径、盘符、反斜杠、控制字符、空段、`.` 或 `..` 段及符号链接逃逸。日志参数为整数：`skip` 0–10000（默认 0），`limit` 1–200（默认 50）；当 `hasMore` 且未越界时按返回条数推进。
- 响应操作必须与请求匹配。Managed 复用 SDK 数据结构，并遵循以下规则。已授权的普通目录找不到仓库时，`status`、`diff`、`diffFile` 和 `log` 均返回 HTTP 409 `workspace_git_not_repository`。这样界面可区分非仓库与没有差异的有效检出。非仓库绝不返回 `branch:null` 或 `available:false`。预期的 Session worktree 缺失属于范围错误。
- `status` 成功时必须包含 `v: 2`、非空分支名或分离状态下的短 SHA、`detached`、`hasHead` 和四项计数。仅 `Pick` 选出的六个字段可选。未知的可选值省略，拒绝额外字段。
- 其余成功响应使用 `v: 1`，保留 SDK 总数、`hiddenCount`、截断和分页语义。有效仓库尚无提交时，状态显示分支名和 `hasHead:false`，`diff`、`diffFile` 和 `log` 均不可用。合并、变基、拣选或还原操作进行中时，`diff` 和 `diffFile` 与 daemon 一样不可用。未变化、二进制或仅重命名的文件没有可用差异块。不可用表示 `available:false`、数组为空、总数为零、适用时 `hasMore:false`。执行失败不得返回成功响应。
- HTTP 错误使用 `{error:{code,message}}` 加现有追踪元数据。保留 Managed 鉴权、功能开关与范围错误（含 404 `session_not_found`、409 `workspace_file_scope_changed`）。本接口映射：400 `invalid_request`；409 `workspace_git_unsupported`（存储或能力）、`workspace_git_scope_invalid`（检出失效）、`workspace_git_not_repository`（普通非仓库）；502 `workspace_git_unavailable`（执行失败、超时、超限、响应畸形）；503 `workspace_files_busy`。诊断不得包含原始 stderr、宿主绝对路径元数据或凭据。

## A — 共享读取引擎

`packages/serve/src/workspace-git-read.ts` 导出 `Query`、`Result`、`GitReader`、`readWorkspaceGit: GitReader`。输入是已验证的检出根绝对路径，不是定位器。失败抛出带 `code` 的 `Error`（`invalid_request`、`workspace_git_not_repository`、`workspace_git_unavailable`）。安全时复用 `packages/core/src/utils/gitDiff.ts`（`getGitWorkingTreeStatus`、`fetchGitDiff`、`fetchGitDiffHunksForFile`、`fetchGitLog`）和 daemon 响应转换；否则复用解析器并限制执行环境。不启动 daemon，不改路由。

使用固定参数、字面路径、有界读取和干净环境；禁用可选锁、交互提示、惰性拉取、外部 diff、textconv、钩子和可执行过滤器。不安全配置直接拒绝，不执行辅助程序。父检出不得读取保留的 `.qwen-managed-worktrees` 内容。不接收密钥，不查询凭据。

`diffFile` 只接受当前 `path`。读取端在已验证的检出内使用与 `diff` 相同的规则识别重命名。对 `path` 和推导出的 `oldPath` 统一使用 `workspaceFilePath` 校验，并额外拒绝 `.` 和盘符前缀。两个路径均不得含有控制字符、反斜杠或任意层级的私有路径段（`.git`、`.qwen-child-workspaces`、`.qwen-managed-*`）。来源路径不合法时，将这次重命名计入 `hiddenCount`，查询目标路径时返回差异块不可用。否则将新旧两个字面路径传到 `git diff -M HEAD --` 之后。仅传新路径会让整个文件看起来都是新增内容。只返回请求文件的差异块。

复制前按 core 的 64 MiB 上限检查源索引，复制量不得超过已检查的大小，保留原索引时间戳至秒。索引超限或正在使用 split index 时返回 `workspace_git_unavailable`。即使禁用可选锁，Git 仍可能刷新共享索引的时间戳。

## B — 授权与 worker

在 `packages/managed-agent-server/` 下新增 `server` API `ManagedWorkspaceGitController` → `persistence` 的 `WorkspaceFileStore.git(String tenant, String actor, Locator locator, Map<String,Object> query)`，返回 `Map<String,Object>`（`Result`）。使用 `TenantContext`，严格校验，仿照 `github` 传输，**不调用** `ManagedGitHubPrService.buildWorkerAuth`。B 负责 `contracts/src/main/resources/openapi/managed-agent-public-api.openapi.json` 和重新生成的 Web Shell `generated/managed-agent-api.ts`。

- 在 I/O 前后分别调用 `readScope(tenant, actor, locator, true)`，I/O 在事务外。Workspace 使用 `resolveForReader`；Session 使用持久化绑定、所有者可见性、`canCreate`、代际和 SSH 访问检查。比较绑定、版本、挂载、围栏和身份；丢弃过期结果。保留 `JdbcSessionWorktreeStore.descriptor` 与 `requireReady`，通过 `sessionFileScope` 核实前缀、摘要、版本和设备号/inode。应有的描述符缺失、worktree 过期、移位或无法验证时拒绝，绝不按工作区重试。
- `LOCAL` 扩展 `LocalWorkspaceFiles` / `WorkspaceFileProcess`，`SSH_LOCAL` 扩展 `SshWorkspaceFiles`。要求 `workspaceGit: 1`；保留现有 probe 身份/标记信封，新增与其他操作互斥的 `git: {protocolVersion:1,...query}`。返回 `{qwenVersion,git:{protocolVersion:1,...result}}`，失败时同一信封内用 `git:{protocolVersion:1,error:{code}}`。校验版本、结构、操作及错误码白名单；剥离传输字段。交换限时 30 秒、输出上限 2 MiB。SSH 不回退到本地。
- `packages/serve/src/managed-workspace-git.ts` 导出 `runManagedWorkspaceGit(root: string, cwdRelative: string, rawRequest: unknown, expected: {device:string; inode:string}, sessionScope: SessionWorkspaceFileScope | undefined, read: GitReader): Promise<Record<string, unknown>>`，返回内层 `git` 对象。集成前在本地声明兼容类型。参照 `managed-workspace-github.ts` 调用 `workspaceFileDirectories`，读取后复核身份。仅在授权根内发现仓库；worktree 必须命中对应检出并验证 Git 元数据关联，绝不上溯至父仓库。除验证过的 worktree 关联外，拒绝外部 gitdir/common dir、alternates 和保留路径。只向 `read` 传检出根和已校验的查询。
- Git worker 每次只能返回一个 UTF-8 JSON 对象。拒绝任意层级的重复键和末尾多余的值。`diff` 列表的 `path`、`oldPath` 和 `diffFile` 请求使用相同的路径规则。worker 数据无效时返回 `502 workspace_git_unavailable`，请求无效时返回 `400 invalid_request`。
- 读取前后分别遍历整个公共 Git 目录，包括日志和各 worktree 的元数据。拒绝符号链接和特殊文件。比对路径与元数据签名时，跳过普通 `sharedindex.*` 文件、`worktrees` 容器目录及其他 worktree。读取 linked worktree 时还跳过主检出的索引和 HEAD 日志。worktree 指针解析出的实际路径必须与规范路径一致。
- 从公共 Git 目录第 0 层开始计算，每轮最多深入 32 层，检查 20,000 个条目。`lfs/objects` 和 `modules/` 下子模块对象库的后代条目另计，合计上限 100,000，避免大缓存占用主仓库额度。两种计数均包括文件和目录，缓存仍执行相同的深度与身份检查。超限时丢弃结果，返回 `502 workspace_git_unavailable`。

## C — Managed 界面

本节和 D 的路径均相对 `packages/web-shell/client/components/managed/`。在 `managed-workspace-git.ts` 导出 `Locator`、`Query`、`Result`；在 `java-managed-agent-client.ts` 新增 `JavaManagedAgentClient.readWorkspaceGit(request: Locator & Query, signal?: AbortSignal): Promise<Result>`，使用 `post`。在 `ManagedWorkspaceGitDialog.tsx` 导出 `ManagedWorkspaceGitDialog({client, locator, onClose})`；属性类型依次为 `Pick<JavaManagedAgentClient, 'readWorkspaceGit'>`、`Locator`、`() => void`。

使用 `../changes/GitDiffHunks.tsx`，不用含写操作的 `GitDialog`。不导入 daemon 运行时代码，不调用凭据接口，不接收绝对 cwd。展示计数、分支、文件列表、差异块、分页历史、加载、空态、截断和错误。安全渲染不可信文本。切换目标或关闭时中止请求并丢弃旧响应；Session 失败绝不改用工作区。

## D — Git HTTPS 凭据

在 `ManagedGitCredentialsDialog.tsx` 导出 `ManagedGitCredentialsDialog({client, workspaceId, onClose})`；属性类型依次为 `Pick<JavaManagedAgentClient, 'getWorkspaceGitHubCredentialStatus' | 'setWorkspaceGitHubCredential'>`、`string`、`() => void`。复用 `ManagedGitHubPrsDialog.tsx` 的凭据控件。首轮仅支持已有存储支持的 GitHub HTTPS 主机，不扩展到任意提供商。说明修改令牌也影响 GitHub PR。

复用 POST `/api/agent/web-shell/v1/workspaces/github/credentials/` + `status`（读者，`{workspaceId}`）或 `set`（操作员，保存/轮换用 `{workspaceId,token,host?}`，清除用 `{workspaceId,clear:true}`）。均返回 `ManagedWorkspaceGitHubCredentialStatus`（`workspaceId`、`configured`、`source`、`host?`、`localGhFallbackEnabled`）。沿用加密的 `JdbcWorkspaceGitHubCredentialStore` 优先级 `workspace` → `channel` → `local_gh` → `none`；清除仅移除工作区覆盖值。回退来源不等于已保存的 HTTPS 令牌。保留主机校验和已有错误。令牌不得回显、写入浏览器存储、记入日志或传给 Git 读取；提交、切换和关闭时清空输入。

## 集成与验收

各自独立构建的读取引擎、校验逻辑和界面类型可能出现偏差，这是主要风险。集成时用同一组请求和预期响应对照读取引擎、两种传输、OpenAPI 和 Web Shell 客户端。

A/B/C/D 均从 G0 分支独立构建，不导入其他并行 PR 的改动。测试替身仅限测试。接线前 B 不得宣告支持；能力缺失返回不支持。仅集成 PR 将 B 的本地类型替换为 A 的类型，在 `packages/serve/src/managed-runtime-bootstrap.ts` 绑定 `readWorkspaceGit`，前后核实 SSH 标记，宣告能力，并在 Managed 宿主挂载 C/D。禁止占位读取器、伪造成功或预埋模拟服务。

- A 使用真实仓库，在规定范围内对照 daemon，覆盖分离或无提交的 HEAD、混合变更、二进制文件、截断、分页、不安全路径及索引与引用不变。纯重命名时，`diff` 列出文件，`diffFile` 返回 `available:false` 和 `hunks:[]`。识别为重命名且替换一行时，列表与差异块均显示 `+1/-1`。
- B 检查两种传输、严格信封、派发前拒绝越权、派发后范围不符、父仓库有效但 worktree 已删除、旧 worker、超时及超大输出。断言无 `auth`、非仓库的四种操作均返回 HTTP 409 `workspace_git_not_repository`，并拒绝 v1 或缺少必填字段的状态响应。
- C/D：组件与请求测试覆盖精确请求体、过期响应、键盘访问、无 daemon 流量、读者/操作员分权、轮换、清除、回退和脱敏。
- 每个 PR 运行相关测试及仓库构建/类型检查或适用的 Java 模块检查。集成使用真实 `LOCAL` 和 `SSH_LOCAL` 检出及不同 Session 分支验证两端，有无凭据各跑一次；要求读取一致、删除 worktree 后拒绝、无 Git 外连且 daemon 行为不变。
