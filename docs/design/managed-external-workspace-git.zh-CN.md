# 托管 EXTERNAL 工作区只读 Git 能力支持

[English](managed-external-workspace-git.md) | [简体中文](managed-external-workspace-git.zh-CN.md)

## 1. 背景

托管工作区（Managed Workspace）通过统一接口 `POST /api/agent/web-shell/v1/workspaces/git/read`（`capabilities`、`status`、`diff`、`diffFile`、`log`）提供只读 Git 能力，并由 Web Shell 的按需探测机制（`discoverWorkspaceGit: true`）驱动工作区侧栏 Git 菜单和会话级 Git 菜单。

此前，`WorkspaceGitInspector` 与 `WorkspaceFileStore` 仅支持 `LOCAL` 与 `SSH_LOCAL` 两种存储类型。凡是 `storage_kind = 'EXTERNAL'` 的托管工作区（包括经 `worker-gateway` 挂载的 Personal Worker 工作区）及其关联会话，在调用 `workspaces/git/read` 时一律 fail-closed 返回 HTTP `409 workspace_git_unsupported`，导致工作区与会话均无法显示 Git 菜单。

## 2. 目标与非目标

### 目标

- 通过现有 `POST /api/agent/web-shell/v1/workspaces/git/read` 接口，为 `EXTERNAL` 工作区及其关联会话补齐完整的只读 Git v1 能力（`capabilities`、`status`、`diff`、`diffFile`、`log`，支持子目录 `cwdRelative`），对齐 `SSH_LOCAL` 能力面。
- 复用现有 Web Shell 按需探测和 UI（`useManagedGitDialog`、`ManagedWorkspaceNavigation`、`ManagedSessionActions`、`ManagedWorkspaceGitDialog`），不引入第二套平行 Git UI 或私有响应格式。
- 在 `ExternalRuntimeClient` / `ExternalHttpRuntimeClient` 上定义清晰的 Provider 面契约（`POST /workspace-git`），并在 `worker-gateway` 与 Personal Worker CLI 代理（宣告能力 `workspace/git/1`）上完成端到端实现。
- 严格保持 fail-closed：未启用外部工作区、旧版 External Provider、未宣告 `workspace/git/1` 的旧版 Personal Worker、离线 Worker、失效节点、其他用户的私有 `EXTERNAL` 工作区、非 Git 目录均按明确语义拒绝，不误报也不静默放宽。
- 兼容真实 Personal Worker 开发者仓库（如超过 20,000 个 `.git` 条目的大型仓库、Husky 写入的 `core.hooksPath`、离线 partial clone），且不放松 `LOCAL`/`SSH_LOCAL` 原有严格校验。

### 非目标

- 不为 `EXTERNAL` 工作区开放 Git 写操作（`preview`、`stage`、`unstage`、`commit`、分支/远端写操作、clone）。
- 不为 `EXTERNAL` 工作区引入 Session Worktree（`ma_session_worktree`）或 `POST /api/agent/web-shell/v1/workspaces/git/inspect`（`gitInspect` 保持 `false`，与 `SSH_LOCAL` 一致）。
- 不通过该契约开放通用文件读写能力。

## 3. 架构设计

```text
Web Shell (discoverWorkspaceGit: true)
  │ POST /api/agent/web-shell/v1/workspaces/git/read
  ▼
Java ManagedWorkspaceGitController -> WorkspaceFileStore -> WorkspaceGitInspector
  │ (resolveScope + ExternalPrivateWorkspaceGuard + ExternalStorageRegistry 前后校验)
  ▼ ExternalWorkspaceGit SPI -> ExternalWorkspaceGitService -> ExternalRuntimeClient.workspaceGit
  │ POST <externalProviderUrl>/workspace-git (Bearer externalProviderToken，响应上限 2 MiB)
  ▼
worker-gateway (providerServer -> ProviderService.workspaceGit)
  │ (校验 tenant/workspace/storage 注册一致性 + 节点 ACTIVE/在线 + 能力 "workspace/git/1")
  ▼ RelayCoordinator -> WORKSPACE_GIT
Personal Worker Agent (#handleWorkspaceGit -> runPersonalWorkerWorkspaceGit)
  │ (前后校验 allowedRoots + cwdRelative + .git 目录结构安全)
  ▼ readWorkspaceGit (status v2 / diff v1 / diffFile v1 / log v1，禁用 hooks 与网络拉取)
```

### 3.1 Java `managed-agent-server`

- **`contracts` 模块**：
  - 在 `ExternalRuntimeClient` 增加默认方法 `default CompletionStage<Map<String, Object>> workspaceGit(Map<String, Object> request)`（默认返回失败 Future `409 workspace_files_unsupported`，保持向后兼容与 fail-closed）。
  - 在 `com.alibaba.qwen.code.runtimebroker.spi` 增加 `ExternalRuntimeSupport`（`createClient(ManagedAgentSettings)`），与 `SshRuntimeSupport` 对称。
  - 在 `com.alibaba.qwen.code.managedagent.contracts.workspace` 增加 `ExternalWorkspaceGit`（`git(ContextBinding, RegisteredExternalStorage, Map<String, Object>)`），与 `SshWorkspaceFiles` 对称。
- **`runtime-external` 模块**：
  - 在 `ExternalHttpRuntimeClient` 实现 `workspaceGit(Map<String, Object>)`：调用 `POST /workspace-git`，请求体上限 64 KiB，响应体上限 **2 MiB**（`2 * 1024 * 1024` 字节），保持 `Redirect.NEVER` 与 `externalRequestTimeout` 超时约束。
  - 状态码映射：
    - `200`：解析有界 JSON 对象。
    - `404` / `405` / `501`：fail-closed 映射为 `409 workspace_files_unsupported`（若 JSON 明确返回 `external_storage_registration_not_found`，则映射为 `409 workspace_git_scope_invalid`）。
    - `400`：`400 invalid_request`。
    - `409`：对于注册/作用域漂移或节点失活（`external_storage_registration_mismatch`、`external_storage_scope_mismatch`、`personal_worker_inactive`）映射为 `409 workspace_git_scope_invalid`；其余 `409` 映射为 `409 workspace_files_unsupported`。
    - `408` / `429` / `5xx` / 超时 / 超限 / 非法 JSON：映射为可重试的 `502`/`503 runtime_external_provider_failed`。
  - `ExternalRuntimeProviderFactory` 实现 `ExternalRuntimeSupport`。
- **`control-plane` 模块**：
  - 新增 `ExternalWorkspaceGitService` 实现 `ExternalWorkspaceGit` 与 `AutoCloseable`。禁止在活跃 SQL 事务内调用，严格基于 Java 侧已校验的 `ContextBinding` 与 `RegisteredExternalStorage` 构造 Provider 请求，调用 `ExternalRuntimeClient.workspaceGit` 并受 `externalRequestTimeout` 限制。
- **`persistence` 模块**：
  - 通过 `@Autowired(required = false)` setter 将可选的 `ExternalWorkspaceGit` 与 `ExternalStorageRegistry` 注入 `WorkspaceFileStore`（并将 `git()` 分发下沉至 `WorkspaceGitInspector`，使 `WorkspaceFileStore` 行数保持在 `ClassSizeRatchetTest` 795 行上限之内）。
  - 在 `discoverCapabilities` 与读操作（`status`、`diff`、`diffFile`、`log`）中处理 `storage_kind = "EXTERNAL"`：
    - 若缺少 `externalGit`/`externalStorage`、存在 `sessionFileScope`、`ExternalWorkspaceSessionPolicies.externalExecutionAllowedOrRefuse` 未通过，或 `ExternalStorageRegistry.find(tenant, storageId)` 未返回匹配 `externalProviderId`、`binding.getWorkspaceId()` 与私有所有者 `actor` 的 `REGISTERED` `EXTERNAL` 注册记录，一律拒绝为 `409 workspace_git_unsupported`。
    - 远程调用结束后重新解析 `gitScope` 并重读 `ExternalStorageRegistry`，若期间发生任何绑定或注册变更，抛出 `409 workspace_file_scope_changed`。
    - `capabilities` 通过 `WorkspaceGitProtocol.capabilities(..., inspect = false)` 校验（`gitInspect` 固定为 `false`）；读操作通过 `WorkspaceGitProtocol.result(...)` 复用全部 schema 与错误码校验。
- **`server` 模块**：
  - 在 `RuntimeProviderRegistry` 新增 `external()`（与 `ssh()` 对称）。
  - 在 `ManagedAgentConfiguration` 注册 `ExternalWorkspaceGit` Bean：若存在外部注入的 `ExternalRuntimeClient` Bean 则直接复用（不负责关闭）；否则在 `RuntimeBackendSelection` 包含 `EXTERNAL_WORKSPACE` 时通过 `RuntimeProviderRegistry.external().createClient(properties)` 创建并在关闭时释放。

### 3.2 Provider 面协议契约（`POST /workspace-git`）

请求体（JSON，最大 64 KiB）：

```json
{
  "protocolVersion": 1,
  "scope": {
    "tenantId": "<tenant>",
    "workspaceId": "<workspaceId>",
    "cwdRelative": "."
  },
  "storage": {
    "providerId": "worker-gateway",
    "physicalKey": "pwk_...",
    "registrationRevision": 1,
    "mountRoot": "/personal/pw_..."
  },
  "git": {
    "protocolVersion": 1,
    "operation": "capabilities | status | diff | diffFile | log",
    "path": "...",
    "skip": 0,
    "limit": 50
  }
}
```

响应体（HTTP `200`，JSON，最大 2 MiB）：

- `operation: "capabilities"`：
  ```json
  { "workspaceGit": 1 }
  ```
- `status`、`diff`、`diffFile`、`log`：
  ```json
  {
    "qwenVersion": "0.35.1",
    "git": {
      "protocolVersion": 1,
      "operation": "status",
      "data": { "v": 2, ... }
    }
  }
  ```
  或领域错误信封（由 `WorkspaceGitProtocol.result` 统一校验）：
  ```json
  {
    "qwenVersion": "0.35.1",
    "git": {
      "protocolVersion": 1,
      "error": { "code": "workspace_git_not_repository" }
    }
  }
  ```

### 3.3 `packages/worker-gateway`

- 在 `providerServer`（Bearer `providerToken` 鉴权）新增 `POST /workspace-git` 路由。
- 在 `ProviderService.workspaceGit` 中：
  - 校验 `protocolVersion === 1`、`scope`（`tenantId`、`workspaceId`、合法 `cwdRelative`）、`storage`（`providerId`、`physicalKey`、正整数 `registrationRevision`、`mountRoot`）与 `git` 参数。
  - 查找 `personal_workspaces` 记录，严格比对 `workspaceId`、`physicalKey`、`providerId`、`registrationRevision` 与 `virtualMountRoot === storage.mountRoot`。
  - 校验所属节点状态为 `ACTIVE`、归属 `workspace.actorId`、在线，且已宣告能力 `"workspace/git/1"`（缺少能力返回 `409 workspace_git_unsupported`，失活返回 `409 personal_worker_inactive`，离线返回 `503 personal_worker_offline`）。
  - 通过 `RelayCoordinator` 向目标 Worker 下发 `WORKSPACE_GIT` 请求（负载 `{ protocolVersion: 1, canonicalRoot: workspace.canonicalRoot, cwdRelative, git }`）。
  - 中继返回后再次核对工作区注册与节点激活状态，确保未发生并发漂移。

### 3.4 Personal Worker CLI（`packages/cli/src/worker/`）与 `@qwen-code/serve`

- 在 `PersonalWorkerAgent.capabilities()` 中宣告 `"workspace/git/1"`（不受 `--no-shell` 禁用，因为只读 Git 使用固定参数的安全读取引擎，不执行任意 Shell 命令）。
- 在 `PersonalWorkerAgent` 新增 `WORKSPACE_GIT`（`/workspace-git`）分发，由独立模块 `packages/cli/src/worker/personal-worker-git.ts` 实现：
  - 限制单 Worker 并发 Git 读取数（`MAX_CONCURRENT_GIT_READS = 4`）与 22 秒执行截止时间。
  - 执行前后均通过 `evaluateDirectoryAccess` 校验 `canonicalRoot` 位于 `allowedRoots` 之内。
  - 执行前后均通过 `workspaceFileDirectories` 校验 `cwdRelative`（绑定根 `dev`/`ino`、防止符号链接与路径穿越）。
  - `capabilities`：校验 `cwdRelative` 可访问且本机 `git --version` 可执行后，返回 `{ workspaceGit: 1 }`。
  - `status` / `diff` / `diffFile` / `log`：
    - 从 `cwd` 向上查找到 `canonicalRoot` 边界寻找 `.git`（未找到返回 `workspace_git_not_repository`）。
    - 校验 `.git` 为真实目录（拒绝符号链接或外部 `gitdir:` 指针），检查 `objects`/`refs`/`HEAD`、拒绝 `commondir`/`alternates`/`http-alternates`、校验 `reftable/tables.list`，并在执行前后校验关键元数据文件结构身份（不遍历全部松散对象，避免在大型开发者仓库中因 >20,000 条目误失败）。
    - 仅当 reftable 布局校验通过时，允许 Git 在 `refs/heads` 使用普通占位文件。在复制索引前和读取结束后比对 HEAD 实际指向的提交及 `HEAD`、`index`、`reftable/tables.list` 的文件签名。若发生变化，返回 `workspace_git_unavailable`，便于重试并读取一致的仓库状态。
    - 复用 `@qwen-code/serve/workspace-git-read.js` 的 `readWorkspaceGit`，并传入显式只读选项 `{ allowOverriddenHooksPath: true, allowOfflinePartialClone: true, verifyHeadAndIndex: true }`。所有危险配置项（`filter.*`、`include.*`、`includeIf.*`、`core.worktree`、`core.attributesfile`、`core.excludesfile`、`core.fsmonitor`、`diff.external`、`diff.orderfile`、`diff.*.command`、`diff.*.textconv`、`merge.*.driver`）仍严格拒绝；`core.hooksPath` 由命令行 `-c core.hooksPath=<devNull>` 中和，partial clone 懒拉取由 `GIT_NO_LAZY_FETCH=1` + `GIT_ALLOW_PROTOCOL=""` 中和。`LOCAL`/`SSH_LOCAL` 的默认严格策略保持不变。

## 4. 安全与失败语义

| 场景                                                                     | Provider / Worker 响应                                              | Java HTTP 响应                                                     | Web Shell 表现                  |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------- |
| 在线活跃 Worker 且含 `workspace/git/1`                                   | `200 { workspaceGit: 1 }`                                           | `200` `gitRead: true, gitInspect: false`                           | 工作区与会话 Git 菜单同时启用   |
| 旧版 External Provider（无 `/workspace-git`）                            | `404`                                                               | `409 workspace_git_unsupported`                                    | 隐藏 Git 菜单（不重试）         |
| 旧版 Worker（未宣告 `workspace/git/1`）                                  | `409 workspace_git_unsupported`                                     | `409 workspace_git_unsupported`                                    | 隐藏 Git 菜单（不重试）         |
| Worker 离线                                                              | `503 personal_worker_offline`                                       | `502 workspace_git_unavailable`                                    | 暂不显示，聚焦/重选后可重试恢复 |
| 节点失活或注册漂移                                                       | `409 personal_worker_inactive` / mismatch                           | `409 workspace_git_scope_invalid` / `workspace_file_scope_changed` | Fail-closed 拒绝                |
| 非所有者访问私有 `EXTERNAL` 工作区                                       | 到达 Provider 前即被拦截                                            | `404 workspace_not_found` / `session_not_found`                    | 不可见                          |
| 目标目录不是 Git 仓库                                                    | `200 { qwenVersion, git: { error: workspace_git_not_repository } }` | `409 workspace_git_not_repository`                                 | 弹窗展示非 Git 仓库状态         |
| 恶意 `.git/config`（`fsmonitor`/`filter.*`/`include.*`/`diff.external`） | `200 { qwenVersion, git: { error: workspace_git_unavailable } }`    | `502 workspace_git_unavailable`                                    | Fail-closed 拒绝                |
| 响应超过 2 MiB                                                           | 有界读取溢出                                                        | `502 workspace_git_unavailable`                                    | Fail-closed 拒绝                |

## 5. 验证计划

1. **Java 单测与架构门禁（`packages/managed-agent-server`）**：
   - `ExternalHttpRuntimeClientTest`：`/workspace-git` 正常返回、2 MiB 上限、`404`/`405`/`409`/`503`/超时/重定向映射。
   - `ExternalWorkspaceGitTest`：覆盖工作区与会话两种 locator 的 `capabilities`/`status`/`diff`/`diffFile`/`log`、`gitInspect: false`、私有所有者隔离、`providerId` 不一致、执行中注册漂移（`409 workspace_file_scope_changed`）、离线（`502`）、旧 Provider（`409`）与事务内调用防护。
   - `ModuleArchitectureTest`、`ClassSizeRatchetTest` 及全部 Checkstyle 执行（`checkstyle:check` + `checkstyle:check@runtime-broker-checkstyle`）。
2. **TypeScript 单测**：
   - `packages/serve/src/workspace-git-read.test.ts`：确认默认严格行为不变，显式只读选项允许 `core.hooksPath` 与离线 partial clone，同时继续拒绝 `fsmonitor`/`filter.*`/`include.*`/`diff.external`。
   - `packages/cli/src/worker/personal-worker-git.test.ts`：真实 Git 仓库的 `capabilities`/`status`/`diff`/`diffFile`/`log`、子目录 `cwdRelative`、Husky `core.hooksPath`、非 Git 目录、`allowedRoots` 越界拒绝、符号链接 `.git`/`alternates`/`core.fsmonitor` 拒绝，以及 `capabilities()` 含 `workspace/git/1`。
   - `packages/worker-gateway/src/worker-gateway.workspace-git.test.ts`：`POST /workspace-git` 鉴权、注册一致性校验、缺 `workspace/git/1` 返回 `409`、离线返回 `503`、节点失活返回 `409`、中继正常路径与并发注册漂移。
3. **跨层真实联调验证**：
   - 启动真实 `worker-gateway` + 真实 `PersonalWorkerAgent`（指向临时真实 Git 仓库）+ Java `ExternalHttpRuntimeClient` / `ExternalWorkspaceGitService`，验证 `capabilities`、`status`、`diff`、`diffFile`、`log` 全链路通过。
