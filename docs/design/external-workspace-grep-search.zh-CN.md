# DW2：External Workspace 原生 `grep_search` 设计

[English](external-workspace-grep-search.md) | [简体中文](external-workspace-grep-search.zh-CN.md)

- **状态**：Proposed（待评审）
- **基线提交**：`4945a222710`

## 1. 背景与实证基线

External Workspace（经 `worker-gateway` 接入并运行在 `hosted-workspace-external-files/1` 纯文件/`--no-shell` 模式与 `hosted-workspace-external-shell/1` 外部前台 Shell 模式下的 Personal Worker 工作区）目前仅向模型暴露 `read_file`、`write_file`、`edit`、`glob`，以及（在 `external-shell/1` 下）前台 `run_shell_command`，尚不具备原生全文搜索工具 `grep_search`：

- 在 `hosted-workspace-external-files/1` 下，模型完全缺少内容检索原语，只能先用 `glob` 枚举路径再逐个 `read_file`，在代码仓较大时效率极低。
- 在 `hosted-workspace-external-shell/1` 下，模型被迫回退到 `run_shell_command`（调用 `rg`/`grep`），从而在 `default`/`auto-edit` 审批模式下触发 Shell 人工审批、失去只读工具并发批处理能力（`HOSTED_READONLY_TOOL_CONCURRENCY = 6`）、引入前台 Shell 捕获与排空（drain）开销，且绕过了结构化路径围栏与宿主机路径脱敏。

基于 HEAD `4945a222710` 的逐层源码核查，现有预埋能力与真实缺口如下：

| 架构层次                             | `4945a222710` 现状                                                                                                                                                                                                                                                                                                                                       | 现存缺口                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Harness 只读并发派发                 | `packages/serve/src/hosted-workspace-tool-turn-parallel.ts:37-42` 的 `HOSTED_READONLY_BROKER_TOOL_NAMES` 已预埋 `ToolNames.GREP`。                                                                                                                                                                                                                       | 工具声明、输入校验、审批预放行、恢复白名单与 64 KiB 按行截断均仅覆盖 `glob`。                                                                                                                                                                                                                                                                                                                  |
| Harness 外部 Profile 声明            | `packages/serve/src/hosted-workspace-tool-turn.ts:2486-2505` 对外部 Profile 提前返回 `[...HOSTED_WORKSPACE_FILE_TOOLS, HOSTED_GLOB_TOOL]` 与 `[...HOSTED_WORKSPACE_EXTERNAL_SHELL_TOOLS, HOSTED_GLOB_TOOL]`，尚未调用 `this.broker.resolveCapabilities()`。                                                                                              | 缺少 `HOSTED_GREP_TOOL` 声明；外部 Profile 未查询 `/runtimes:capabilities` 以判断当前连接的 Personal Worker 是否支持 grep。                                                                                                                                                                                                                                                                    |
| Core `RipGrepTool` 与 `ripgrepUtils` | `packages/core/src/tools/ripGrep.ts:195-199, 786-790` 调用 `resolveAndValidatePath(..., { allowFiles: true, allowExternalPaths: true })`；`performRipgrepSearch`（`ripGrep.ts:520-597`）默认不传 `--follow`、强制传入 `--no-config` 并使用 `buildSanitizedRipgrepEnv()`（`packages/core/src/utils/ripgrepUtils.ts:304-314`）清空 `RIPGREP_CONFIG_PATH`。 | 缺少 `GlobTool`（`packages/core/src/tools/glob.ts:125, 187-196`）同款的 `containmentRoot`；`rgArgs.push(...paths)`（`ripGrep.ts:597`）前缺少 `'--'` 参数分隔符；`runRipgrep`（`ripgrepUtils.ts:796`）硬编码 `RIPGREP_RUN_TIMEOUT_MS = 10_000`（`:40`）与 `RIPGREP_BUFFER_LIMIT = 20_000_000`（`:21`，20 MB），未配置 `killSignal: 'SIGKILL'`，也未把 `signal` 透传给 `resolveHealthyRipgrep`。 |
| Worker 工具集与执行器                | `packages/serve/src/managed-worker-tool-config.ts:401-407` 中 `getUseRipgrep()` 与 `getUseBuiltinRipgrep()` 已返回 `true`，`getFileReadCacheDisabled()` 已返回 `true`（`:302`）。                                                                                                                                                                        | `ALL_MANAGED_TOOL_NAMES`（`managed-worker-tool-config.ts:45-55`）、`importToolFactory`（`:538`）、`createManagedToolSet`（`managed-runtime-toolset.ts:59-74`）与 `ADMITTED_TOOL_NAMES`（`managed-runtime-tool-executor.ts:343-360`）均未注册 `ToolNames.GREP`；缺少输入/输出围栏、跨会话过滤与宿主机路径相对化。                                                                               |
| Java 控制面与 Runtime Broker         | `ManagedAcpFrames.toolKind`（`ManagedAcpFrames.java:1024`）已将 `"grep_search"` 映射为 `"search"`；`DefaultManagedExtensionPermissionPolicy.java:55-59, 241` 已将别名归一化为 `"grep_search"` 并纳入 `READ_TOOLS`。                                                                                                                                      | `RuntimeDispatchPayloadAdmission.java:118`、`RuntimeExecutionDispatcher.java:216, 305`、`VerifiedDispatchPayload.java:27`、`WorkspaceRuntimeTransport.java:938` 与 `WorkspaceProfileLifecycleVerifier.java:339` 中的硬编码白名单仅允许 `read_file`、`write_file`、`edit`、`glob`（只读集合仅含 `read_file`、`glob`）。                                                                         |
| Personal Worker 与 `worker-gateway`  | `PersonalWorkerAgent.capabilities()`（`packages/cli/src/worker/personal-worker-agent.ts:406-416`）当前宣告 `files/1`、`files/list-dir/1`、`workspace/git/1` 以及（启用 Shell 时）`fg-shell/1`、`terminal/1`；`worker-gateway` 已通过 `POST /internal/managed-workspaces/v1/storage:update-capabilities` 同步 `foregroundShellSupported`。                | 缺少 grep 能力标识与启动期 `rg` 健康探测；缺少 `grepSupported` 同步与 `/runtimes:capabilities` 透出，无法防止控制面向未升级的旧 Personal Worker 下发 `grep_search`。                                                                                                                                                                                                                           |

## 2. 目标、非目标与发布范围

### 目标

- 为 **两类** External Workspace Profile 同步提供原生只读 `grep_search`：`hosted-workspace-external-files/1`（纯文件 / `--no-shell`）与 `hosted-workspace-external-shell/1`（外部前台 Shell）。
- 在 `RipGrepTool`（`containmentRoot`）与 `ManagedToolExecutor` 双层建立纵深安全围栏（对齐并强化 `GlobTool` 现有围栏），防住路径穿越、符号链接逃逸、CLI 选项注入、跨会话泄露、无界资源消耗与宿主机物理路径泄露。
- 严格保证旧版 Personal Worker 与存量部署向后兼容：绝不向未宣告新能力的旧 Worker 声明或派发 `grep_search`，杜绝运行期 `409 managed_runtime_identity_conflict`（`"Managed Runtime does not admit this tool."`）错误，且不新增持久化 `toolProfile` 或 `capabilityDigest` 版本。
- 打通 `grep_search` 的只读并发批处理（Harness 侧 `HOSTED_READONLY_TOOL_CONCURRENCY = 6`、Runtime Broker 侧 `VerifiedDispatchPayload.readOnly()`）与搜索工具预放行（`SEARCH_PREAPPROVED_TOOLS`）。
- 将实施拆分为小而独立、各自可验证的 PR 切片，严格控制 `AGENTS.md` Core Infrastructure Triage Gate 范围。

### 非目标与分阶段边界

- **本地托管工作区（Local Managed Workspaces）显式延后至后续阶段。** 本地 Profile（`hosted-workspace-files/*`、`hosted-workspace-shell/*`、`hosted-workspace-read/1`）额外牵涉 `hasHostedExternalExcludedOptions`（`packages/serve/src/hosted-workspace-profiles.ts:169-195`）在 External Workspace 中显式排除的多条能力面：公共 Plan Mode（`hosted-plan-mode.ts:41`）、Team 成员 Plan Mode（`hosted-workspace-tool-turn.ts:821`）、扩展只读资产 `extension_source` 路由（`hosted-extension-tool-context.ts:39`、`managed-extension-context-setup.ts:591`）、Public Child Agent 启动固定（`hosted-workspace-tool-turn.ts:8554`、`ManagedExtensionAgentLaunch.java:335`）、Resident/CSI 文件 Worker（`managed-csi-file-worker.ts`）以及本地 prompt-surface 快照测试（`hosted-harness-prompt-surface.integration.test.ts:162`）。切片 1（Core + Worker 执行器）与切片 2（Java Broker 只读准入与校验）已铺好公共底座，后续开启本地托管工作区只需一个很小的增量 PR。
- **不影响 `packages/qwen`（新 `qwen --acp` 子进程）。** `packages/qwen` 不参与 Managed Agent Hosted Harness / Personal Worker 工具执行链路，且 `packages/qwen/src/acp/update-meta.ts:138` 已将 `grep_search` 映射为 `'search'`。
- **不新增 `WorkspaceToolProfiles` 枚举、不新增 `capabilityDigest` 常量、不需要 SQL Flyway 迁移。** 存量已保存的 External Workspace 会话在用户升级并重连 Personal Worker 后，下一轮即可自动获得 `grep_search`。
- **不在 External Worker 上回退到纯 JS grep。** 若宿主机上系统 `rg` 与内置 `rg` 均不可用，Personal Worker 直接不宣告 `files/grep/1`，避免退化为慢速、无界的 JS 目录扫描。
- **不开放写操作、不开启 `--follow` 符号链接遍历、不支持正则替换模式、无需改动 Web Shell UI**（`ManagedAcpFrames.toolKind` 已将 `grep_search` 归类为 `"search"`）。

## 3. 端到端架构与数据流

### 3.1 能力同步链路（启动与重连）

```text
Personal Worker Agent (packages/cli/src/worker/personal-worker-agent.ts)
  │ 启动期健康探测：canUseRipgrep(true)（5s 超时上限）
  │ capabilities() -> ['files/1', 'files/list-dir/1', 'workspace/git/1',
  │                    ...(rgHealthy ? ['files/grep/1'] : []),
  │                    ...(shellEnabled ? ['fg-shell/1', 'terminal/1'] : [])]
  ▼ register / heartbeat（WebSocket 或 HTTP 长轮询）
worker-gateway (packages/worker-gateway/src/worker-service.ts)
  │ 在 SQLite 持久化 capabilities_json；syncNodeCapabilities() 计算：
  │   foregroundShellSupported = capabilities.includes('fg-shell/1')
  │   grepSupported            = capabilities.includes('files/grep/1')
  ▼ POST /internal/managed-workspaces/v1/storage:update-capabilities
Java ExternalStorageRegistrationController -> ExternalStorageRegistrationStore
  │ 在现有 JSON alias 字段内写入 alias.grepSupported（无需 DDL 迁移）
  │ 存量旧记录（字段缺失或为 null）按 allowsGrep() == false 解码（fail-closed）
```

### 3.2 回合声明与工具执行链路

```text
Hosted Harness (packages/serve/src/hosted-workspace-tool-turn.ts)
  │ 外部 Profile 回合启动（external-files/1 或 external-shell/1）：
  │   POST /runtimes:capabilities -> RuntimeBrokerHttpProtocol -> ManagedRuntimeCoordinator
  │   响应携带可选字段 grepSupported（仅当 registered.allowsGrep() 为 true 时为 true）
  │   若 grepSupported === true -> 与 HOSTED_GLOB_TOOL 并列声明 HOSTED_GREP_TOOL
  ▼ 模型发起 grep_search（按 HOSTED_READONLY_TOOL_CONCURRENCY = 6 只读并发派发）
  │ Harness 校验 pattern / path / glob / limit；通过 SEARCH_PREAPPROVED_TOOLS 预放行审批
  ▼ 经 HostedWorkspaceBroker 走 Tool v2 deferred 派发
Java Runtime Broker
  │ 1. RuntimeDispatchPayloadAdmission：按 External 文件 Tool v2 准入 grep_search
  │ 2. VerifiedDispatchPayload：将 grep_search 标记为 readOnly = true（共享只读并发槽）
  │ 3. RuntimeExecutionDispatcher：派发执行并在只读认领失败时正确结算
  │ 4. WorkspaceRuntimeTransport：透传前 fail-closed 校验 allowsGrep() == true
  ▼ 经 worker-gateway HTTP 隧道转发至 Personal Worker 认证运行时 (/execute)
Personal Worker ManagedToolExecutor -> RipGrepTool (containmentRoot = 会话目录)
  │ 1. 输入围栏：pattern/glob/limit 边界 + realpathDeepestExisting + escapesSession
  │    + ownsAnotherSessionDir
  │ 2. 执行前排除兄弟会话目录（--glob '!<relDir>/**' / '!<relDir>'）
  │ 3. 有界 rg 执行：--no-config、--、禁 --follow、--max-filesize、--max-columns、
  │    10s 超时（SIGKILL）、maxBuffer 4 MiB、透传 AbortSignal
  │ 4. 全集后置校验（在 limit/字符截断之前）：realpath 逃逸 fail-closed
  │    + 并发竞态兄弟命中在计算 totalMatches 前静默剔除
  │ 5. 宿主机路径相对化（realRoot + root）覆盖 llmContent、returnDisplay、resultFilePaths、error
  ▼ 结算后的 ToolResult -> Harness formatHostedBrokerToolResult / hosted-runtime-recovery
  │ 按行截断兜底，保证 <= 64 KiB（maxInlineResourceBytes）
```

## 4. 第一层：工具声明、Profile 与 Harness 回合管线

### 4.1 工具声明（`packages/serve/src/hosted-workspace-tool-declarations.ts`）

在 `HOSTED_GLOB_TOOL` 旁新增 `HOSTED_GREP_TOOL: FunctionDeclaration`：

```ts
export const HOSTED_GREP_TOOL: FunctionDeclaration = {
  name: 'grep_search',
  description:
    'Search file contents in the remote Workspace using a regular expression (ripgrep syntax). Returns workspace-relative file paths, 1-based line numbers, and matching lines. Case-insensitive by default; respects .gitignore and .qwenignore.',
  parametersJsonSchema: {
    type: 'object',
    properties: {
      pattern: {
        type: 'string',
        minLength: 1,
        maxLength: 1000,
        description:
          'Regular expression pattern to search for in file contents.',
      },
      path: {
        type: 'string',
        description:
          'File or directory to search, relative to the saved Session working directory. Omit to search the whole working directory.',
      },
      glob: {
        type: 'string',
        maxLength: 256,
        description:
          'Optional glob filter for files (for example "*.ts", "*.{ts,tsx}", or "!*.min.js").',
      },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: 500,
        description:
          'Optional maximum number of matching lines to return (default 200, max 500).',
      },
    },
    required: ['pattern'],
    additionalProperties: false,
  },
};
```

关键声明约束：

- `additionalProperties: false` 保证传输输入封闭、规范请求摘要稳定。
- `path` 明确限定为相对已保存会话工作目录的路径（与 `HOSTED_GLOB_TOOL`、`HOSTED_WORKSPACE_FILE_TOOLS` 保持一致），拒绝宿主机物理路径。
- `limit` 明确限制在 `1..500`（托管 Worker 默认 `200`），避免无界内存与会话存储膨胀。

### 4.2 Profile 门控与回合起始能力刷新

在 `packages/serve/src/hosted-workspace-tool-turn.ts:2486-2505`：

- 当前 `HOSTED_WORKSPACE_EXTERNAL_FILES_PROFILE` 与 `isHostedWorkspaceExternalShellProfile(this.profile)` 在调用 `this.broker.resolveCapabilities()` 之前即提前返回工具列表。
- 同时，`HostedWorkspaceBroker.resolveCapabilities()`（`packages/serve/src/hosted-workspace-broker.ts:511-523`）在单个 Broker 实例生命周期内会对 `this.capability` 做一次性缓存。
- **设计方案**：
  1. 在 `HostedWorkspaceBroker` 上新增轻量的 `resolveExternalGrepSupported(signal?: AbortSignal): Promise<boolean>`（或为外部 Profile 提供 `resolveCapabilities({ refresh: true })`），在每次外部 Profile 回合启动时请求 `POST /runtimes:capabilities`，读取可选布尔字段 `response['grepSupported'] === true`。
  2. `/runtimes:capabilities` 是纯控制面数据库读取（`ManagedRuntimeCoordinator.java:161-171`），**不会**触发 `/provision` 或唤醒空闲 Personal Worker。每回合查询一次几乎无额外延迟，既不对纯对话回合引入冷启动，又能在用户升级或降级 Personal Worker 后于下一回合即时生效，无需重建会话。
  3. **平滑降级**：若旧版 Runtime Broker 省略 `grepSupported` 或在 `/runtimes:capabilities` 返回 `404`，按 `grepSupported = false` 处理并干净地隐藏 `HOSTED_GREP_TOOL`。
  4. `hosted-workspace-external-files/1` 与 `hosted-workspace-external-shell/1` 均在且仅在 `grepSupported === true` 时追加 `HOSTED_GREP_TOOL`。
  5. 保持 `isHostedWorkspaceGlobProfile`（`packages/serve/src/hosted-workspace-profiles.ts:151-158`）不变或新增辅助谓词 `isHostedWorkspaceSearchCapableProfile`；`hosted-workspace-profiles.ts` **无需新增任何 Profile 常量**。

### 4.3 Harness 输入校验、并发、审批与恢复触点

逐项梳理 `packages/serve/src` 中所有针对 `'glob'` 的特化分支并补齐 `'grep_search'`：

1. **输入校验（`packages/serve/src/hosted-workspace-tool-turn.ts`，紧邻 `:4957-5005` 的 `call.name === 'glob'` 分支）**：
   - `pattern`：必须为非空字符串、长度 `<= 1000` 且不含 NUL（`\0`）字节。
   - `path`：空串或 `null` 视为省略（`delete input['path']`，与 `glob` 在 `:4975-4984` 的语义一致）；否则经 `normalizeWorkspaceRelativePath(rawPath.trim())` 归一化，使绝对路径、`..` 穿越与宿主机路径在派发前直接作为模型可纠正校验错误拒绝，不消耗持久化 Runtime 执行记录。
   - `glob` 为可选项。空串或 `null` 视为省略。先限制原始值最多 256 个字符并拒绝控制字符，再对去掉前导 `!` 的过滤器调用 `checkHostedGlobPattern()`，检查花括号配平、最多 64 个展开分支和路径范围。
   - `limit`：可选；必须为 `[1, 500]` 范围内的安全整数。
2. **只读并发派发（`packages/serve/src/hosted-workspace-tool-turn-parallel.ts`）**：
   - `HOSTED_READONLY_BROKER_TOOL_NAMES`（`:37-42`）**已包含 `ToolNames.GREP`**，无需改动即可与 `read_file`、`glob` 一同享受最多 6 路只读并发。
3. **64 KiB 会话存储内联上限兜底（`hosted-workspace-tool-turn-parallel.ts:225-256, 336-355` 与 `hosted-runtime-recovery.ts:458-475`）**：
   - `HTTP_MANAGED_SESSION_STORE_CONTRACT.maxInlineResourceBytes` 为 `65_536` 字节（`64 KiB`）。
   - 泛化 `truncateHostedGlobResponse`（或传入按工具区分的截断提示），使 `call.name === 'glob'` 与 `call.name === 'grep_search'` 均优先保留适配 `maxInlineResourceBytes` 与 `fitsInline(...)` 的最长整行前缀，而不是以 `outputOmitted: true` 丢弃整份结果。
   - 在 `packages/serve/src/hosted-runtime-recovery.ts:467` 对崩溃恢复后已结算的 `grep_search` 结果应用同样逻辑。
4. **审批预放行（`packages/serve/src/hosted-tool-approval.ts:105`）**：
   - 将 `'grep_search'` 加入 `SEARCH_PREAPPROVED_TOOLS`（`['glob', 'grep_search']`），使 `hostedApprovalAsks()`（`:168-177`）在 `globProfile` 为真（包含 `external-files/1` 与 `external-shell/1`）的 `default`、`auto`、`auto-edit` 模式下自动预放行 `grep_search`。旧 Worker 上未声明的 `grep_search` 调用仍会在进入审批前被拒绝。
5. **恢复与审批续跑白名单**：
   - `packages/serve/src/hosted-workspace-tool-turn.ts:3146-3170`（`HOSTED_WORKSPACE_EXTERNAL_FILES_PROFILE` 的 `results_ready` 快速恢复白名单）：在已结算批次与只读批次数组中均加入 `'grep_search'`。
   - `packages/serve/src/hosted-workspace-tool-turn.ts:4475-4486` 与 `packages/serve/src/hosted-approval-continuation.ts:68-78`（`NATIVE_TOOLS`）：加入 `'grep_search'`，确保混合批次（例如 `default` 模式下同回合调用 `grep_search` + `edit`）可正确持久化并恢复审批续跑。
6. **保持不动的本地专有路径（留待后续阶段）**：
   - `hosted-plan-mode.ts:41`（`HOSTED_PUBLIC_PLAN_READS`）、`hosted-workspace-tool-turn.ts:821`（`HOSTED_PLAN_MODE_READS`）、`hosted-workspace-tool-turn.ts:8554`（公共子代理启动）、`hosted-extension-tool-context.ts:39` 与 `managed-extension-context-setup.ts:591` 在 DW2 中保持不动，因为 External Workspace 排除了 Plan Mode、公共子代理与扩展只读资产。

## 5. 第二层：Core `RipGrepTool` 围栏与 Worker 执行器安全设计

### 5.1 `RipGrepTool` 相对 `GlobTool` 的安全与资源缺口对照

| 维度           | `GlobTool`（`4945a222710`，`packages/core/src/tools/glob.ts`）                                                                                               | `RipGrepTool`（`4945a222710`，`packages/core/src/tools/ripGrep.ts`）                                                                                                                | DW2 设计修复                                                                                                                                                                                                                                              |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 围栏根目录     | 支持 `GlobToolOptions.containmentRoot`（`glob.ts:125, 187-196`），并在 `glob-contained-native.ts:249-255` 与 `glob-search.ts:66-68` 中用 `realpath` 规范化。 | 硬编码 `allowExternalPaths: true`（`ripGrep.ts:198, 788`），无 `containmentRoot`。                                                                                                  | 新增 `RipGrepToolOptions.containmentRoot`；对目标 `path` 与每一条输出命中均强制规范 `realpath` 包含检查。                                                                                                                                                 |
| CLI 选项分隔   | 不适用（原生遍历 / `fd`）。                                                                                                                                  | `rgArgs.push(...paths)`（`ripGrep.ts:597`）前 **缺少 `'--'` 分隔符**。                                                                                                              | 在 `performRipgrepSearch` 中始终于 `...paths` 之前插入 `'--'`。                                                                                                                                                                                           |
| 符号链接防护   | 在 `containmentRoot` 下绝不跟随指向外部的符号链接。                                                                                                          | 不传 `--follow`（`-L`），且强制 `--no-config` + `RIPGREP_CONFIG_PATH=''`，**但 `rg` 会直接跟随显式传入 `paths` 命令行参数的符号链接**。                                             | 启动 `rg` 前用 `realpathNearestExisting` / `realpathDeepestExisting` 规范化 `params.path`；后置校验同时验证命中文件自身与父目录的 `realpath`。                                                                                                            |
| 跨会话隔离     | 输入与输出均执行 `ownsAnotherSessionDir` 检查（`managed-runtime-tool-executor.ts:3739, 4018`）。                                                             | 无。                                                                                                                                                                                | 输入拒绝 + 执行前 `--glob '!<relDir>/**'` 与 `'!<relDir>'` 排除 + 后置竞态兄弟命中在 `totalMatches` 计算前静默剔除（消除存在性预言机）。                                                                                                                  |
| 超时与取消     | `executionTimeoutMs: 5_000`（`managed-worker-tool-config.ts:544`）。                                                                                         | 硬编码 `RIPGREP_RUN_TIMEOUT_MS = 10_000`（`ripgrepUtils.ts:40`）；默认 `SIGTERM`；`runRipgrep`（`:796`）未把 `signal` 传给 `resolveHealthyRipgrep`。                                | 新增 `RipgrepRunOptions`（`timeoutMs`、`maxBufferBytes`、`killSignal: 'SIGKILL'`）；将 `signal` 透传至 `resolveHealthyRipgrep`；托管 Worker 设为 `executionTimeoutMs: 10_000`。                                                                           |
| 输出与内存上限 | `maxInlineResourceBytes` 兜底 + Worker 上限。                                                                                                                | `RIPGREP_BUFFER_LIMIT = 20_000_000`（`ripgrepUtils.ts:21`，20 MB）；无 `--max-filesize` / `--max-columns`；`DEFAULT_TRUNCATE_TOOL_OUTPUT_LINES = 1000`（`config-constants.ts:8`）。 | 托管 Worker 配置 `maxBufferBytes: 4 * 1024 * 1024`（4 MiB）、`--max-filesize 2097152`、`--max-columns 500`、`--max-columns-preview`、`defaultMaxMatches: 200`、`maxMatchesLimit: 500`、`maxOutputChars: 25_000`、`maxOutputBytes: 32_768`、`threads: 2`。 |
| 全集后置校验   | 返回未截断的 `collectedFilePaths` 供执行器校验（`managed-runtime-tool-executor.ts:3995`）。                                                                  | 仅返回截断后可见行的 `resultFilePaths`（`ripGrep.ts:422-428`）。                                                                                                                    | 在 `GrepToolInvocation` 内部于计算 `totalMatches` 与截断前对 **全部** 已解析命中完成围栏与兄弟过滤，并输出 `collectedFilePaths` 供执行器做纵深复核。                                                                                                      |
| 宿主机路径脱敏 | 成功与异常 `catch` 路径均执行 `relativizeGlobResult` / `relativizeGlobText`（`managed-runtime-tool-executor.ts:4032, 4132-4142`）。                          | `llmContent` 与 `resultFilePaths` 直接携带绝对路径。                                                                                                                                | `RipGrepTool` 按 `containmentRoot` 输出相对路径，同时 `ManagedToolExecutor` 在成功与异常路径统一运行 `relativizeGlobResult` / `relativizeGlobText`。                                                                                                      |

### 5.2 `RipGrepTool` 与 `ripgrepUtils` 增强（`packages/core`）

1. **`packages/core/src/utils/ripgrepUtils.ts`**：
   - 为 `runRipgrep(args, signal, useBuiltin, options)` 增加可选参数 `options?: RipgrepRunOptions`（对所有现有调用方 100% 向后兼容）：
     ```ts
     export interface RipgrepRunOptions {
       readonly timeoutMs?: number;
       readonly maxBufferBytes?: number;
       readonly killSignal?: NodeJS.Signals;
       readonly cwd?: string;
     }
     ```
   - 在 `ripgrepUtils.ts:796` 将 `signal` 透传给 `resolveHealthyRipgrep(useBuiltin, signal)`，确保二进制探测阶段也能即时响应取消。
   - 在 `runRipgrepOnce` 中将 `options?.timeoutMs ?? wslTimeout()`、`options?.maxBufferBytes ?? RIPGREP_BUFFER_LIMIT`、`options?.killSignal`（托管执行传入 `'SIGKILL'`，避免超时或取消后残留卡死 `rg` 进程）与可选 `cwd` 传入 `execFile`。
   - 扩展 `withSingleRipgrepThread(args, expectedThreads)`，使其在遇到 `EAGAIN` 时能将任意 `--threads <N>`（`N > 1`，含 `--threads 2`）降级重试为 `'1'`，不再仅限于 `'4'`。
   - 保留 `buildSanitizedRipgrepEnv()`（强制 `RIPGREP_CONFIG_PATH = ''`）与 `resolveHealthyRipgrep`（优先经 `RIPGREP_SEARCH_PROBE_ARGS` 探活的系统 `rg`，回退内置 `vendor/ripgrep/<arch>-<platform>/rg`，并自动执行 `ensureBundledRipgrepExecutable` 与 `ensureMacBinarySigned`），保持 `darwin`/`linux`（`arm64`+`x64`）与 `win32`（`x64`）跨架构可用性。

2. **`packages/core/src/tools/ripGrep.ts`**：
   - 为 `new RipGrepTool(config, options?)` 新增 `RipGrepToolOptions`（默认 `options = {}` 完全保持既有 CLI 行为）：
     ```ts
     export interface RipGrepToolOptions {
       readonly containmentRoot?: string;
       readonly executionTimeoutMs?: number;
       readonly maxBufferBytes?: number;
       readonly maxOutputChars?: number;
       readonly maxOutputBytes?: number;
       readonly defaultMaxMatches?: number;
       readonly maxMatchesLimit?: number;
       readonly maxFileSizeBytes?: number;
       readonly maxColumns?: number;
       readonly threads?: number;
     }
     ```
   - 内部参数 `excludeGlobs`、`isExcludedPath` 和 `hasExcludedPaths` 分别负责预先排除目录、单路径判断和批量判断。模型侧 JSON Schema 保持不变。
   - **配置 `containmentRoot` 时的围栏语义**：
     - 规范化 `realRoot = realpathNearestExisting(containmentRoot)`（若 `containmentRoot` 不存在或无法规范化则 fail-closed）。
     - 绝不传递 `allowExternalPaths: true`。在 `validateToolParamValues()` 与 `execute()` 两处：
       - 将 `params.path` 相对 `containmentRoot` 解析，经 `realpathNearestExisting` 与 `isSubpath(realRoot, realTarget)` 拦截逃出 `realRoot` 的相对/绝对路径、波浪号展开路径以及指向外部的悬空符号链接（复用 `packages/core/src/utils/paths.ts:476-510` 的 `resolveLeafSymlink`）。
       - 显式检查单个符号链接目标文件（`lstat`/`realpath`）必须落在 `realRoot` 内，封堵 `rg <symlink-file>` 绕过缺口。
     - `performRipgrepSearch()` 始终在 `...paths` 前插入 `'--'`。
     - 绝不传入 `--follow`（`-L`）、`--pre` 或 `--replace`，始终保留 `--no-config`。
     - 按配置追加 `--max-filesize <maxFileSizeBytes>`（`2097152`）、`--max-columns <maxColumns>`（`500`）、`--max-columns-preview`、`--threads <threads>`（`2`）以及兄弟会话排除参数（`--glob !<relDir>/**`、`--glob !<relDir>`）。
     - `rg` 只在遍历目录时执行文件大小限制。显式文件在启动前用相同的字节上限检查，超限时按未命中处理。显式路径和正向 glob 的结果在计数前复核 Git 忽略规则。
     - **解析后、计数与截断前的全集校验**：
       - 按唯一父目录缓存 `realpath`，并校验每个唯一命中文件自身的 `realpath`。
       - 若任一命中文件的规范父目录或规范文件路径逃出 `realRoot`（例如扫描期间的 TOCTOU 符号链接替换），直接抛出通用围栏错误（`'Grep results must stay within the Session working directory.'`），不泄露逃逸路径。
       - 对全部去重路径批量检查兄弟会话归属。若发现并发出现的兄弟目录，再逐项剔除其命中，之后才计数和截断。最终仍独立复核所有保留路径，并在批次之间响应取消。
     - **有界输出与相对路径呈现**：
       - 将有效行数上限收紧为 `Math.min(params.limit ?? defaultMaxMatches, maxMatchesLimit, config.getTruncateToolOutputLines())`。
       - 最终文本（含标题、截断提示、无匹配和搜索未完成消息）同时受 `maxOutputChars`（`25_000`）与 UTF-8 `maxOutputBytes`（`32_768`）约束，截断时保留完整 Unicode 码点。
       - 在 `containmentRoot` 模式下，所有输出路径均按 `realRoot` 格式化为使用 `/` 分隔的相对路径，并随结果返回未截断的规范命中路径集合 `collectedFilePaths` 供 `ManagedToolExecutor` 独立复核。

### 5.3 Worker 执行器接线（`packages/serve`）

1. **工具注册与懒加载**：
   - `packages/serve/src/managed-worker-tool-config.ts`：
     - 将 `ToolNames.GREP` 加入 `ALL_MANAGED_TOOL_NAMES`（`:45-55`）；保持 `SHELL_CAPABLE_MANAGED_TOOL_NAMES`（`:57-60`）不变（仍仅含 `ToolNames.SHELL` 与 `MANAGED_AUTOMATION_GATE_TOOL_NAME`），确保 `--no-shell` / `files/1` 模式可用。
     - 在 `importToolFactory()`（`:538`）增加 `case ToolNames.GREP:`，动态导入 `@qwen-code/qwen-code-core/tools/ripGrep.js`（保持 Worker 冷启动懒加载隔离）并构造：
       ```ts
       new RipGrepTool(config, {
         containmentRoot: directory,
         executionTimeoutMs: 10_000,
         maxBufferBytes: 4 * 1024 * 1024,
         maxOutputChars: 25_000,
         maxOutputBytes: 32_768,
         defaultMaxMatches: 200,
         maxMatchesLimit: 500,
         maxFileSizeBytes: 2 * 1024 * 1024,
         maxColumns: 500,
         threads: 2,
       });
       ```
   - `packages/serve/src/managed-runtime-toolset.ts`：在 `createManagedToolSet()`（`:59-74`）注册同配置 `new RipGrepTool(...)`。
   - `packages/serve/src/managed-runtime-tool-executor.ts`：
     - 在 `:116-127` 新增 `const RipGrepTool: { readonly Name: string } = { Name: ToolNames.GREP };`，并将 `RipGrepTool.Name` 加入 `ADMITTED_TOOL_NAMES`（`:343-360`）。
2. **执行器安全围栏（`packages/serve/src/managed-runtime-tool-executor.ts`）**：
   - **执行前输入闸门**（参照 `:3678-3747` 的 `GlobTool` 分支）：
     1. 校验 `tools.directory !== undefined`。
     2. 校验 `pattern`（非空字符串、`<= 1000` 字符、无 `\0`）。
     3. 若传入 `params['glob']`，最多剥离一个前导 `'!'`，拒绝 NUL/控制字符，再由 `checkHostedGlobPattern()` 校验（`too-complex` → `HOSTED_GLOB_TOO_COMPLEX`，`escapes` → `'Grep glob filter must stay within the Session working directory.'`）。
     4. 若传入 `params['limit']`，校验为 `<= 500` 的正安全整数。
     5. 先执行 `tool.build(params)`（沿用 `:3702-3719` 对 `unescapePath` 非幂等性的防护），再计算 `realRoot = await realpathDeepestExisting(root)` 与 `realResolved = await realpathDeepestExisting(resolved)`，若命中 `escapesSession(path.relative(realRoot, realResolved))` 或 `await this.ownsAnotherSessionDir?.(entry.reference.sessionId, realResolved, realRoot)` 则拒绝执行。
   - **跨会话前置排除（`packages/serve/src/managed-context-worker.ts`）**：
     - 在 `ownsAnotherSessionDir`（`managed-context-worker.ts:1061-1120`）旁提供可选回调 `siblingExcludedDirsForSession?: (sessionId: string, ownDirectory: string) => Promise<readonly string[]>`，基于 `installations.bindings()` 计算严格位于 `ownDirectory` 之下（或当 `ownDirectory === root` 时全部非根）的活跃兄弟会话相对目录，作为 `--glob '!<relDir>/**'` 与 `--glob '!<relDir>'` 传入 `RipGrepTool`。
     - 若 `mount.rootDirectory()` 返回 `undefined`，必须 fail-closed 拒绝执行，不得以空排除列表继续搜索。
   - **执行后全集复核与路径脱敏**：
     - 对 `collectedFilePaths`（回退 `resultFilePaths`）独立验证每个命中的 **父目录 `realpath` 与文件自身 `realpath`**（比 `GlobTool` 更严格，因为 `grep_search` 会读取文件内容）及 `ownsAnotherSessionDir`。
     - 对 `result`（`llmContent`、`returnDisplay`、`error.message`）同时针对 `realRoot` 与 `root` 执行 `relativizeGlobResult`，并将 `RipGrepTool.Name` 加入 `catch` 异常路径的脱敏分支（`managed-runtime-tool-executor.ts:4132-4142`），确保即便报错也绝不泄露宿主机物理路径。
   - **只读零副作用保证**：
     - 在 `managed-runtime-tool-executor.ts:3862` 将 `RipGrepTool.Name` 加入 `[ReadFileTool.Name, GlobTool.Name]`（非变更操作；不申请 `fileHistory` 锁；不触发工作区产物自动登记）。
     - `ManagedWorkerToolConfig.getFileReadCacheDisabled()` 已恒返回 `true`（`managed-worker-tool-config.ts:302`），保证 `recordGrepResultFileReads()`（`packages/core/src/tools/grepReadTracking.ts:20-22`）为空操作。
     - `entry.controller.signal` 直连 `invocation.execute(entry.controller.signal)`，取消请求或运行时关闭时立即 `SIGKILL` 终止 `rg` 子进程。

## 6. 第三层：Java 控制面 / Broker 白名单与旧 Personal Worker 兼容性

### 6.1 全量硬编码工具白名单核查表（`4945a222710`）

经全量检索 `packages/managed-agent-server/**/src/main/**/*.java`，全部工具名校验点核实如下：

| 文件与行号                                                                  | `4945a222710` 现状                                                                                                                                                            | DW2 变更策略                                                                                                                                                                                                                                           |
| --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `runtime-broker/.../RuntimeDispatchPayloadAdmission.java:118`               | `!Set.of("read_file", "write_file", "edit", "glob").contains(toolName)` → 结算 `workspace_tool_unsupported` 并抛 `400 runtime_payload_invalid`                                | **需更新**：将 `"grep_search"` 加入 External Workspace 文件 Tool v2 白名单。                                                                                                                                                                           |
| `runtime-broker/.../RuntimeExecutionDispatcher.java:216`                    | `!Set.of("read_file", "write_file", "edit", "glob").contains(toolName)` → 抛 `400 runtime_payload_invalid`                                                                    | **需更新**：将 `"grep_search"` 加入 External Workspace 文件 Tool v2 派发白名单。                                                                                                                                                                       |
| `runtime-broker/.../RuntimeExecutionDispatcher.java:305`                    | `"read_file".equals(...) \|\| "glob".equals(...)` → `executionState.settleFailedReadClaim(claimed, failure)`                                                                  | **需更新**：补充 `"grep_search"`，确保只读认领失败时能正确结算，不阻塞后续读操作。                                                                                                                                                                     |
| `contracts/.../VerifiedDispatchPayload.java:27`                             | `Set.of("read_file", "glob").contains(toolName)` → `readOnly`                                                                                                                 | **需更新**：将 `"grep_search"` 加入只读集合，自动打通 `SharedDispatchWait.java:160` 与 `JdbcToolExecutionRepository.java:356, 376, 409` 的共享只读并发派发。                                                                                           |
| `control-plane/.../WorkspaceRuntimeTransport.java:938`                      | `requireExternalFile`：`!Set.of("read_file", "write_file", "edit", "glob").contains(toolName)` → `throw WorkspaceExecutionStore.unavailable()`（当前仅校验非 Shell 外部请求） | **需更新**：(1) 在 `requireExternalFile` 中加入 `"grep_search"`；(2) 对 `EXTERNAL_FILES` 与 `EXTERNAL_SHELL` **两类**外部请求，只要 `"grep_search".equals(reference.get("toolName"))`，在透传前均 fail-closed 复核 `registered.allowsGrep() == true`。 |
| `persistence/.../WorkspaceProfileLifecycleVerifier.java:339`                | `List.of("read_file", "write_file", "edit", "glob", "web_fetch", "managed_mcp_call", "record_artifact")`                                                                      | **需更新**：加入 `"grep_search"`，确保会话关闭/归档生命周期校验可识别已持久化的 `grep_search` `managed-tool-input` 资源。                                                                                                                              |
| `persistence/.../ManagedExtensionAgentLaunch.java:335`                      | `Set.of("read_file", "glob", "skill").contains(name)`                                                                                                                         | **DW2 不改**：仅服务本地/包扩展子代理（External Workspace 已排除），留待本地托管工作区后续 PR 处理。                                                                                                                                                   |
| `server/.../ManagedAcpFrames.java:1024`                                     | `case "grep_search", "glob", "codebase_search" -> "search";`                                                                                                                  | **已覆盖**：无需改动。                                                                                                                                                                                                                                 |
| `control-plane/.../DefaultManagedExtensionPermissionPolicy.java:55-59, 241` | 已将 `grep_search`/`Grep`/`GrepTool`/`search_file_content`/`SearchFiles` 归一化为 `"grep_search"`，并列入 `READ_TOOLS`。                                                      | **已覆盖**：无需改动。                                                                                                                                                                                                                                 |
| `control-plane/.../ManagedActionService.java:58`                            | `PREVIEW_TOOLS` 均未包含 `glob` 与 `grep_search`。                                                                                                                            | **DW2 不改**：搜索工具默认预放行，且 External Workspace 不支持自定义审批 ask 规则；仅当未来允许对 `grep_search` 配 ask 规则时再补入。                                                                                                                  |

### 6.2 旧 Personal Worker 兼容性与能力协商设计

#### 不做协商时的真实故障形态

在任何未升级的旧版 Personal Worker 上，`ADMITTED_TOOL_NAMES`（`packages/serve/src/managed-runtime-tool-executor.ts:343-360`）不含 `grep_search`。如果 Harness 声明并派发 `grep_search` 到旧 Worker，`packages/serve/src/managed-runtime-tool-routes.ts:167-174` 会在 `/execute` 路由上直接拒绝：

```json
HTTP 409
{
  "code": "managed_runtime_identity_conflict",
  "error": "Managed Runtime does not admit this tool."
}
```

#### 方案对比

| 方案                         | 机制                                                                                                                                                                                                                                                                                                                                      | 优点                                                                                                                                                                                                                               | 缺点 / 结论                                                                                                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **方案 A（推荐）**           | Personal Worker 探测 `rg` 后宣告 `'files/grep/1'` → `worker-gateway` 经 `storage:update-capabilities` 同步 `grepSupported` → Java 持久化 `alias.grepSupported`（默认 `false`）→ `/runtimes:capabilities` 返回 `grepSupported` → Harness 仅在 `true` 时声明 `HOSTED_GREP_TOOL`，同时 `WorkspaceRuntimeTransport` 做兜底 fail-closed 校验。 | 不新增 `toolProfile` 与 `capabilityDigest`；无需数据库迁移；存量会话在 Worker 升级重连后下一回合即自动获益；Worker 降级后自动退回无 grep；不在纯对话回合冷启动空闲 Worker；与现有 `fg-shell/1` 及 `workspace/git/1` 架构完全同构。 | 受 Jackson `FAIL_ON_UNKNOWN_PROPERTIES` 约束，发布时需先升 Java 控制面再升发送 `grepSupported` 的 `worker-gateway`。                                                |
| **方案 B（否决）**           | 新建 `hosted-workspace-external-files/2`、`hosted-workspace-external-shell/2` 与两个新 `WorkspaceExecutionProfile` 摘要。                                                                                                                                                                                                                 | Profile 到工具列表静态映射。                                                                                                                                                                                                       | 所有存量 `/1` 会话永远无法获得 `grep_search`；重连旧 Worker 会导致 `/2` 会话硬失败；会波及 Java 与 TS 两侧 30 余处放置/迁移/排空/重连校验。                         |
| **方案 C（否决作为主机制）** | 在 provision 时通过 Worker `/attest` 响应探测支持的工具列表。                                                                                                                                                                                                                                                                             | 不改 `storage:update-capabilities`。                                                                                                                                                                                               | `declaredTools()` 运行在模型调用 **之前**，此时空闲 Personal Worker 尚未 provision/attest；强行提前 provision 会给每次普通对话引入冷启动延迟并无故唤醒空闲 Worker。 |

#### 方案 A 的跨层协议契约

1. **Personal Worker（`packages/cli/src/worker/personal-worker-agent.ts`）**：
   - 在 Agent 启动时调用一次 `canUseRipgrep(true)`（受 `RIPGREP_TEST_TIMEOUT_MS = 5_000` ms 约束；异常被捕获并记录 debug/warn 日志，将 `this.#grepSupported` 置为 `false`）。
   - 在 `capabilities()`（`:406-416`）中按探测结果输出：
     - 启用 Shell：`['files/1', 'files/list-dir/1', 'workspace/git/1', ...(this.#grepSupported ? ['files/grep/1'] : []), 'fg-shell/1', 'terminal/1']`
     - `--no-shell`：`['files/1', 'files/list-dir/1', 'workspace/git/1', ...(this.#grepSupported ? ['files/grep/1'] : [])]`
   - 纯文件（`external-files/1`）与外部 Shell（`external-shell/1`）模式同等受益。
2. **`worker-gateway`（`packages/worker-gateway`）**：
   - `types.ts`：在 `foregroundShellSupported?: boolean;`（`:124`）旁新增可选字段 `readonly grepSupported?: boolean;`。
   - `java-workspace-client.ts`：在 `UpdateExternalStorageCapabilitiesInput`（`:38-44`）增加 `readonly grepSupported?: boolean;`，并在 `POST /internal/managed-workspaces/v1/storage:update-capabilities` 请求体中于字段有定义时携带 `grepSupported`（`:146-158`）。
   - `worker-service.ts`：扩展 `syncNodeCapabilities()`（`:737-790`），同时对齐 `foregroundShellSupported`（`capabilities.includes('fg-shell/1')`）与 `grepSupported`（`capabilities.includes('files/grep/1')`），复用现有的突发合并与重连漂移修复机制。
3. **Java 控制面（`packages/managed-agent-server`）**：
   - `contracts/.../ExternalStorageRegistration.java`：在 `StorageAlias` 中增加可选 `@Nullable Boolean grepSupported`（保留旧构造函数重载），并提供 `boolean allowsGrep()` 返回 `Boolean.TRUE.equals(grepSupported)`。存量不含该字段的 JSON 记录解码为 `null` → `allowsGrep() == false`。
   - `server/.../ExternalStorageRegistrationController.java`：在 `UpdateCapabilitiesRequest`（`:77-79`）中增加可选 `@Nullable Boolean grepSupported`。由于该 Controller 启用了 `DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES`（`:34`），**升级顺序要求先部署 Java 控制面，再让 `worker-gateway` 发送 `grepSupported`**。当旧版 `worker-gateway` 省略 `grepSupported`（`null`）时，`ExternalStorageRegistrationStore.updateCapabilities()` 保留既有值而不拒绝请求。
   - `persistence/.../ExternalStorageRegistrationStore.java`：将 `alias.grepSupported` 写入现有 JSON `alias` 对象（`:211`），在 `CapabilityUpdateReceipt` 中回显 `grepSupported`，并在旧网关省略时保持原值不变；无需 Flyway 数据库迁移。
   - `contracts/.../HarnessSessionResolver.java`、`control-plane/.../ManagedRuntimeCoordinator.java:161-171` 与 `server/.../RuntimeBrokerHttpProtocol.java:293-318`：
     - 为 `HarnessSessionResolver.Capabilities` 增加 `boolean grepSupported`（既有 2 参构造函数默认置 `false`）。
     - 在 `ManagedRuntimeCoordinator.resolveCapabilities()` 中，对 External Workspace 会话查询当前 `RegisteredExternalStorage`，将 `grepSupported` 设为 `registered.allowsGrep()`。
     - 在 `RuntimeBrokerHttpProtocol` 的 `/runtimes:capabilities` 响应中增加 `"grepSupported": boolean`（旧版 Harness 自动忽略未知字段，完全向后兼容）。
   - **最后防线 fail-closed 派发检查（`WorkspaceRuntimeTransport.java`）**：
     - 在向任何 External Workspace（`EXTERNAL_FILES` 或 `EXTERNAL_SHELL`）转发 `toolName = "grep_search"` 前，再次校验 `registered.allowsGrep() == true`。即便节点在 `declaredTools()` 与 `execute()` 之间发生回合内降级竞态，Java 也会在发往网络之前 fail-closed 拒绝，避免把 `grep_search` 发给不兼容的旧 Worker。

#### 滚动升级 / 降级兼容矩阵

| Java | `worker-gateway` | Personal Worker                      | Harness | 运行行为                                                                                                                            |
| ---- | ---------------- | ------------------------------------ | ------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| 旧   | 旧               | 旧或新                               | 旧      | 不声明 `grep_search`，保持既有行为。                                                                                                |
| 新   | 旧               | 旧或新                               | 旧或新  | 能力更新不含 `grepSupported` → 保持 `false`；`/runtimes:capabilities` 返回 `grepSupported: false`；不声明 `grep_search`（安全）。   |
| 新   | 新               | 旧（无 `files/grep/1`）              | 新      | 网关同步 `grepSupported: false`；Harness 隐藏 `HOSTED_GREP_TOOL`；零 `409` 运行时报错。                                             |
| 新   | 新               | 新（含 `files/grep/1` 且 `rg` 健康） | 新      | 网关同步 `grepSupported: true`；Harness 在下一回合为 `external-files/1` 与 `external-shell/1` 均声明 `HOSTED_GREP_TOOL`。           |
| 新   | 新               | 新（`rg` 缺失或不健康）              | 新      | Worker 不宣告 `files/grep/1`；网关同步 `grepSupported: false`；Harness 隐藏 `HOSTED_GREP_TOOL`。                                    |
| 新   | 新               | 新 → 重连为旧 Worker                 | 新      | 网关重同步 `grepSupported: false`；下一回合自动隐藏 `HOSTED_GREP_TOOL`；回合内竞态由 `WorkspaceRuntimeTransport` fail-closed 拦截。 |

> **发布顺序约束**：因 `ExternalStorageRegistrationController` 启用了 `DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES`（`ExternalStorageRegistrationController.java:34`），**切片 2（Java）** 必须先于 **切片 3（`worker-gateway`）** 上线，才能由网关在 `POST /internal/managed-workspaces/v1/storage:update-capabilities` 中携带 `grepSupported`（`managed-local` 单包部署天然同步上线）。

## 7. 分切片落地计划（符合 Core Triage Gate 规模控制）

为确保每个 PR 规模小、关注点单一、可独立验证，并严格满足 `AGENTS.md` 对 `packages/core/src/**` 与跨包改动的 Core Infrastructure Triage Gate 要求，将实施拆为 **3 个顺序切片**：

| 切片                 | 范围                                                                                                                                                                            | 涉及包                                                                                                                     | 预估生产代码行数                      | 可独立合入且无副作用？                                                                                          |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| **切片 1（已实现）** | `RipGrepTool` `containmentRoot` 与有界 `runRipgrep` + Worker 执行器注册、安全围栏（`managed-runtime-grep-guard.ts`）、兄弟目录排除、路径脱敏与单测                              | `packages/core`、`packages/serve`（仅 Worker 侧）                                                                          | 目标约 180–280 行（实际值见 PR 记录） | **是。** 控制面与 Harness 尚未准入/声明 `grep_search`，线上行为零变化。                                         |
| **切片 2**           | Java Broker 与控制面白名单、只读并发派发、生命周期校验、`ExternalStorageRegistration.grepSupported`、`/runtimes:capabilities`、fail-closed 传输守卫及 Java 单测/HTTP/持久化测试 | `packages/managed-agent-server`（`contracts`、`persistence`、`runtime-broker`、`control-plane`、`server`、`verification`） | 约 140–200 行 Java                    | **是。** 完全兼容旧网关/旧 Worker/旧 Harness（`grepSupported` 默认 `false`），且满足先于切片 3 上线的顺序约束。 |
| **切片 3**           | `worker-gateway` 能力同步 + Personal Worker `files/grep/1` 探测与宣告 + Hosted Harness 声明、校验、审批预放行、恢复、64 KiB 截断与全链集成测试                                  | `packages/worker-gateway`、`packages/cli`、`packages/serve`（仅 Harness 侧）                                               | 约 160–220 行 TS                      | **是**（依赖切片 1 与切片 2）。端到端激活 `external-files/1` 与 `external-shell/1` 的原生 `grep_search`。       |

_（后续阶段——不在 DW2 范围内）_：**本地托管工作区开启** —— 单独小 PR，为本地搜索/只读 Profile 开放 `HOSTED_GREP_TOOL`，并同步补齐 Plan Mode 只读集（`hosted-plan-mode.ts:41`、`hosted-workspace-tool-turn.ts:821`）、扩展资产路由（`hosted-extension-tool-context.ts:39`、`managed-extension-context-setup.ts:591`）、子代理启动固定（`hosted-workspace-tool-turn.ts:8554`、`ManagedExtensionAgentLaunch.java:335`）与 prompt-surface 快照。

### 7.1 切片 1 精确文件清单

**生产代码文件（切片 1 —— 已实现）：**

1. `packages/core/src/utils/ripgrepUtils.ts` —— 新增 `RipgrepRunOptions`（`timeoutMs`、`maxBufferBytes`、`killSignal`、`cwd`），将 `signal` 透传给 `resolveHealthyRipgrep`，识别 `killSignal` 超时分类，并泛化 `withSingleRipgrepThread` 以在 `'--'` 之前兼容 `--threads <N>`（`N > 1`）。
2. `packages/core/src/tools/ripGrep.ts` —— 新增 `RipGrepToolOptions`（`containmentRoot`、`executionTimeoutMs`、`maxBufferBytes`、`maxOutputChars`、`maxOutputBytes`、`defaultMaxMatches`、`maxMatchesLimit`、`maxFileSizeBytes`、`maxColumns`、`threads`）与按次调用的 `RipGrepExecutionGuard`（`excludeGlobs`、`isExcludedPath`、`hasExcludedPaths`），在 `...paths` 前始终插入 `'--'`，以 `cwd: realRoot` 启动 `rg` 使根锚定兄弟排除（`!/<rel>/**`、`!/<rel>`）位于用户 `--glob` 之后且不误伤深层同名目录，按 `realRoot` 与 `isExcludedPath` 校验忽略文件，在格式化 JSON 匹配行时执行 `maxColumns` 行宽截断（因 ripgrep `--json` 打印器会忽略 `--max-columns`），对输入与截断前全部命中执行规范 `realpath` 包含检查，返回 `collectedFilePaths`，并在围栏模式下输出相对 `realRoot` 的路径。
3. `packages/serve/src/managed-worker-tool-config.ts` —— 将 `ToolNames.GREP` 加入 `ALL_MANAGED_TOOL_NAMES`，导出 `MANAGED_RIPGREP_BASE_OPTIONS`，并接入 `importToolFactory` 懒加载工厂。
4. `packages/serve/src/managed-runtime-toolset.ts` —— 在 `createManagedToolSet` 中注册同配置有界围栏 `RipGrepTool`。
5. `packages/serve/src/managed-runtime-grep-guard.ts` —— 独立同级围栏模块（确保 `managed-runtime-tool-executor.ts` 保持在 `ts-file-size-ratchet` 增长阈值之下），实现 `prepareManagedGrep`（`glob` 逃逸/复杂度/控制字符校验、兄弟 `excludeGlobs` + `isExcludedPath` + `hasExcludedPaths` 组装、`params.path` 的 `realpathDeepestExisting` + `ownsAnotherSessionDir` 拦截，以及执行后全集 `collectedFilePaths` 父目录+文件 `realpath` 复核与双根 `relativizeText` 脱敏）。
6. `packages/serve/src/managed-runtime-tool-executor.ts` —— 将 `RipGrepTool.Name` 加入 `ADMITTED_TOOL_NAMES`，接入 `prepareManagedGrep` / 后置校验，排除多余 `file_path` 字段，归类为非变更 `fileHistory` 工具，并纳入 `catch` 异常路径宿主机路径脱敏。
7. `packages/serve/src/managed-context-worker.ts` —— 在 `ownsAnotherSessionDir` 与 `siblingSessionDirsFor` 之间复用 `scanSiblingDirectories` 兄弟目录解析逻辑，当 `mount.rootDirectory()` 不可用或扫描期间发生变化时 fail-closed 返回 `undefined`。
8. `packages/core/src/utils/gitIgnoreParser.ts` —— 托管搜索复核 Git 忽略规则时跳过符号链接，其他调用方沿用默认行为。

**配套测试文件（遵循 `AGENTS.md` 优先拆分同级主题测试文件，控制在 1,000 行以内）：**

1. `packages/core/src/tools/ripGrep.containment.test.ts` —— 通过真实搜索验证目录围栏、glob 与忽略规则的组合、显式文件大小、恰好达到输出上限、Unicode 截断和取消。
2. `packages/core/src/utils/ripgrepUtils.test.ts` —— 验证进程参数、取消、超时分类与 EAGAIN 单线程重试，包括搜索词为字面量 `--` 的情况。
3. `packages/serve/src/managed-runtime-tool-executor.grep.test.ts` —— 新增独立测试套件，覆盖 `ManagedToolExecutor` 的 `grep_search` 安全围栏（输入校验、符号链接逃逸、TOCTOU 后置校验、跨会话前置排除与零存在性预言机、成功与报错路径脱敏、只读零副作用、取消中断）。
4. `packages/serve/src/managed-runtime-toolset.test.ts` —— 更新准入工具列表断言以包含 `'grep_search'`。
5. `packages/core/src/tools/ripGrep.test.ts` —— 验证无匹配和搜索未完成时的输出上限，以及超时和缓冲区错误。
6. `packages/core/src/utils/gitIgnoreParser.test.ts` —— 验证默认模式和托管模式对符号链接忽略文件的处理。

### 7.2 核心安全不变量清单

- **S1 —— 严格规范输入围栏**：配置 `containmentRoot` 时，`params.path`（经 `unescapePath` 后）必须经 `realpathNearestExisting` / `realpathDeepestExisting` 解析落在 `realRoot` 内；词法 `..`、根外绝对路径、根外 `~` 路径、指向外部的悬空符号链接以及指向外部文件的符号链接均在启动 `rg` 前拒绝。
- **S2 —— 遍历阶段绝不跟随符号链接**：`rg` 永不传入 `--follow` / `-L`；`--no-config` 与 `RIPGREP_CONFIG_PATH=''` 彻底屏蔽用户 `~/.ripgreprc`（防止注入 `--follow` 或 `--pre` 任意命令执行）。
- **S3 —— 选项终止符保护**：`rgArgs` 在 `...paths` 前恒带 `'--'`，任何路径拼写（如 `-e`、`--pre=sh`）都不会被 ripgrep 解析为命令行选项。
- **S4 —— Glob 过滤器限制**：Harness 和 Worker 对原始 `params.glob` 单独限制为 256 字符，拒绝控制字符，再调用共享的 `checkHostedGlobPattern` 检查路径与复杂度。
- **S5 —— 跨会话隔离与零存在性预言机**：兄弟会话私有目录在输入阶段被 `ownsAnotherSessionDir` 拦截、在扫描前经 `--glob '!<relDir>/**'` 与 `'!<relDir>'` 排除，并在并发竞态下于 `totalMatches` 计数前静默剔除，既不泄露兄弟内容也不泄露命中条数。
- **S6 —— 截断前全集后置校验**：输出围栏覆盖截断前的 **全部** 已解析命中（而非仅校验截断后的可见切片），并同时校验父目录 `realpath` 与文件自身 `realpath` 以防御 TOCTOU 符号链接替换。
- **S7 —— 宿主机物理路径脱敏**：所有面向模型的通道（`llmContent`、`returnDisplay`、`resultFilePaths` 以及返回错误与抛出异常中的 `error.message`）均针对 `realRoot` 与 `root` 双重相对化，物理路径绝不进入模型上下文或持久化会话记录。
- **S8 —— 资源与传输硬上限**：托管 `rg` 强制 `timeoutMs = 10_000`（`SIGKILL`）、`maxBufferBytes = 4 MiB`、`maxFileSizeBytes = 2_097_152`、`maxColumns = 500`、`threads = 2`、`defaultMaxMatches = 200`、`maxMatchesLimit = 500`、`maxOutputChars = 25_000`、`maxOutputBytes = 32_768`，再叠加上层 Harness `64 KiB` 整行截断兜底。
- **S9 —— 严格只读零副作用**：`grep_search` 不修改工作区文件、不获取 `fileHistory` 锁、不触发工作区产物自动登记、不写入 `FileReadCache`（`getFileReadCacheDisabled() === true`）。
- **S10 —— fail-closed 向后兼容**：旧注册记录默认 `allowsGrep() == false`；`rg` 缺失或不健康的 Personal Worker 不宣告 `files/grep/1`；Harness 仅在 `/runtimes:capabilities` 明确返回 `grepSupported: true` 时声明 `HOSTED_GREP_TOOL`；`WorkspaceRuntimeTransport` 在 `allowsGrep()` 为 `false` 时于发往网络前直接拒绝 `grep_search`。

### 7.3 验收测试矩阵

| 编号    | 类别                       | 测试场景                                                                                                                                              | 预期结果                                                                                                                                                                                                                          | 所属切片 |
| ------- | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| **T1**  | 正向全链                   | 在工作区内使用 `pattern`、可选 `path`（子目录与单文件）、`glob`（`"*.ts"`、`"*.{ts,tsx}"`、`"!*.test.ts"`）与 `limit` 调用 `grep_search`              | 返回相对工作区的 `path:line:text` 命中结果，遵循 `.gitignore` 与 `.qwenignore`，无宿主机绝对路径泄露。                                                                                                                            | 1、3     |
| **T2**  | 路径穿越                   | `path: "../outside"`、`path: "sub/../../outside"`、`path: "/etc/passwd"`、`path: "~/secret"`                                                          | 在 Harness 校验层即拒绝，且 Worker/Core 层独立拒绝且不启动 `rg`；错误信息不泄露物理宿主机根路径。                                                                                                                                 | 1、3     |
| **T3**  | 符号链接逃逸（文件与目录） | 工作区内存在 `link-dir -> /outside/dir` 与 `link-file.txt -> /outside/secret.txt`；分别搜索根目录及显式 `path: "link-dir"` / `path: "link-file.txt"`  | 根目录搜索跳过 `link-dir` 与 `link-file.txt`（无 `--follow`）；显式指定任一符号链接作为 `path` 在启动 `rg` 前被拒绝。                                                                                                             | 1        |
| **T4**  | 悬空符号链接逃逸           | 将 `dangling -> /outside/nonexistent` 作为 `path` 传入                                                                                                | 经 `realpathNearestExisting` 叶子链接解析后按逃逸围栏拒绝，不误判为工作区内不存在路径。                                                                                                                                           | 1        |
| **T5**  | TOCTOU 后置校验逃逸        | 构造规范路径落于 `realRoot` 之外的模拟命中（含超过 `limit` 截断位置之后的命中）                                                                       | 执行器/Core 以通用错误 `'Grep results must stay within the Session working directory.'` fail-closed，不暴露逃逸路径或命中计数。                                                                                                   | 1        |
| **T6**  | 跨会话目录隔离             | Session A 绑定在挂载根；Session B 拥有含 `SECRET_TOKEN` 的 `sessions/b/secret.txt`；Session A 在根目录与 `path: "sessions/b"` 分别搜索 `SECRET_TOKEN` | 显式 `path: "sessions/b"` 被拒绝；根目录搜索返回 **无匹配**（与 `sessions/b` 不存在时行为完全一致，无报错预言机与条数泄露），涵盖前置排除后的并发新建兄弟目录竞态。                                                               | 1        |
| **T7**  | Glob 过滤器滥用            | `glob` 含 `../**`、`/abs/**`、超 256 字符、未配平 `{a,b`、超过 64 个花括号分支（`{a,b}{c,d}...`）或 NUL 字节                                          | 在 Harness、Worker 两侧由 grep 长度与控制字符检查或 `checkHostedGlobPattern` 拦截。                                                                                                                                               | 1、3     |
| **T8**  | CLI 选项注入               | 以 `-` 开头的 `pattern`（如 `--files`）或以 `-` 开头的路径/文件名（如 `-e`、`--pre=id`）                                                              | `pattern` 紧随 `--regexp`，路径紧随 `'--'`；均按字面正则/路径处理，绝不作为 `rg` 选项执行。                                                                                                                                       | 1        |
| **T9**  | 大仓与传输截断             | 含 10,000+ 命中、50 KB 单行压缩文件、5 MB 大文件以及接近/超过 64 KiB 的 CJK 多字节命中                                                                | Worker 限制匹配条数（默认 `200` / 上限 `500`）、跳过 >2M 文件、长行截断于 500 列、严守 25k 字符 / 32 KiB UTF-8；Harness 按行截断兜底确保落库 `tool_result <= 64 KiB`（`outputTruncated: true`，常规文本不触发 `outputOmitted`）。 | 1、3     |
| **T10** | 超时与 `AbortSignal` 取消  | 慢速 `rg`（或模拟慢进程）被 `AbortSignal` 取消或超过 `executionTimeoutMs`                                                                             | 子进程收到 `SIGKILL`，无孤儿进程残留，执行器干净结算为 `cancelled` 或有界 `incomplete`/超时结果。                                                                                                                                 | 1        |
| **T11** | 只读零副作用               | 在启用与未启用 `fileHistory` 下运行 `grep_search`                                                                                                     | 文件未变更、不申请 `fileHistory` 锁、不登记工作区产物、`FileReadCache` 保持未写入（`getFileReadCacheDisabled() === true`）。                                                                                                      | 1        |
| **T12** | 旧 Personal Worker 降级    | Personal Worker 仅宣告 `['files/1', 'files/list-dir/1', 'workspace/git/1']`（或外加 `'fg-shell/1'`，均不含 `'files/grep/1'`）                         | 网关同步 `grepSupported: false`；`/runtimes:capabilities` 返回 `grepSupported: false`；Harness 隐藏 `HOSTED_GREP_TOOL`；即使绕过声明直接发 `grep_search` 也会在 `WorkspaceRuntimeTransport` 透传前 fail-closed 拦截。             | 2、3     |
| **T13** | 会话内升级与降级切换       | 存量 `external-files/1` 与 `external-shell/1` 会话：旧 Worker 连接 → 升级重连（带 `files/grep/1`）→ 再次降级重连                                      | 第 1 轮不声明 `grep_search`；第 2 轮自动声明并成功执行；第 3 轮重新隐藏——全程无需重建会话。                                                                                                                                       | 2、3     |
| **T14** | `rg` 缺失或不健康          | Personal Worker 宿主机上 PATH `rg` 与内置 `rg` 均未通过 `canUseRipgrep(true)`                                                                         | Worker 在 `capabilities()` 中省略 `files/grep/1` 并记录告警，节点仍正常上线提供 `read_file`/`write_file`/`edit`/`glob`/`fg-shell`。                                                                                               | 3        |
| **T15** | 并发只读批处理与审批预放行 | 在 `default` 审批模式下于 `external-shell/1` 与 `external-files/1` 单回合同时发起 6 个 `grep_search` + `read_file` + `glob` 调用                      | 全部 6 路并发执行（`HOSTED_READONLY_TOOL_CONCURRENCY = 6`、`VerifiedDispatchPayload.readOnly() == true`），零人工审批弹窗，会话关闭/归档通过 `WorkspaceProfileLifecycleVerifier`。                                                | 2、3     |

## 8. 风险、缓解措施与待拍板决策

### 风险与缓解措施

- **`storage:update-capabilities` 的 Jackson 严格反序列化（`FAIL_ON_UNKNOWN_PROPERTIES`）**：若先于 Java 控制面上线发送 `grepSupported` 的新版 `worker-gateway`，旧 Java 将返回 HTTP `400`。
  - _缓解_：严格遵循先部署切片 2（Java）、再部署切片 3（`worker-gateway`）的滚动顺序，并在切片 3 PR 与发布说明中显式标注。
- **外部 Profile 每回合调用 `/runtimes:capabilities`**：此前外部 Profile 在 `declaredTools()` 中跳过了 `resolveCapabilities()`。
  - _缓解_：`/runtimes:capabilities` 为纯控制面数据库读操作，不触发 `/provision` 也不唤醒空闲 Personal Worker；调用受回合 `AbortSignal` 约束，并在收到 `404` 或缺省字段时平滑降级为 `grepSupported = false`。
- **低配 Personal Worker 并发内存峰值**：6 路并发 `grep_search` 若各保留 20 MB stdout 缓冲，可能造成瞬时内存抖动。
  - _缓解_：托管 Worker 将 `maxBufferBytes` 收紧至 `4 MiB`、`threads` 降至 `2`（6 路并发最坏缓冲上限 `6 * 4 MiB = 24 MiB`），同时保留 `EAGAIN` 单线程重试。
- **指向外部的 `.gitignore` / `.qwenignore` 符号链接**：`performRipgrepSearch` 会在 `ignoreRoot` 下探测 `.qwenignore`（`ripGrep.ts:545-589`）。
  - _缓解_：在 `containmentRoot` 模式下，传给 `rg` `--ignore-file` 前用 `realpathNearestExisting` 校验忽略文件自身必须位于 `realRoot` 内，防止仓库提交的 `.qwenignore -> /outside/file` 借由解析报错探测外部文件。

### 需要拍板的关键设计选择

1. **发布分阶段边界（DW2 仅覆盖 External 还是同期覆盖本地托管工作区）**：本设计将 DW2 聚焦于 `hosted-workspace-external-files/1` 与 `hosted-workspace-external-shell/1`，把本地托管工作区（`hosted-workspace-files/*`、`hosted-workspace-shell/*`、`hosted-workspace-read/1`）拆入后续小 PR，避免将 Plan Mode、扩展资产、子代理固定、CSI Worker 与本地 prompt 快照耦合进 DW2。请确认是否采纳该分阶段策略。
2. **能力标识与存储字段命名**：请确认 Personal Worker 能力标识采用 `'files/grep/1'`（与 `'files/1'`、`'files/list-dir/1'` 同构）且 `ExternalStorageRegistration` 持久化 JSON 字段采用 `alias.grepSupported`（与 `alias.foregroundShellSupported` 同构），还是改为引入通用的 `alias.workerCapabilities: string[]` 数组。
3. **托管 Worker 资源上限默认值**：请确认默认上限（`executionTimeoutMs = 10_000`、`maxBufferBytes = 4 MiB`、`defaultMaxMatches = 200`、`maxMatchesLimit = 500`、`maxFileSizeBytes = 2_097_152`、`maxColumns = 500`、`maxOutputChars = 25_000`、`maxOutputBytes = 32_768`、`threads = 2`）。
4. **切片粒度（3 片 vs 2 片）**：请确认将 Java 控制面/Broker（切片 2）与 `worker-gateway` + Personal Worker + Harness（切片 3）拆为两片，以便单语言 CI 独立验证并天然满足 `FAIL_ON_UNKNOWN_PROPERTIES` 的滚动发布顺序。
