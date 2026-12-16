# 本地 Managed 资产桥接：Local 工作区一键导入、本地模型目录完备化与用户级资产受控同步

[English](./2026-12-15-managed-local-assets-bridge.md)

## 状态

提案（P2-1 Dogfooding 切片）

## 1. 问题背景与动机

当开发者从日常使用的 `qwen serve`（Local Daemon）切换到 `qwen serve --managed`（Local + Managed 双轨融合 WebShell）时，第一天最突出的三处阻塞痛点如下：

1. **工作区迁移成本高**：开发者在 Local Daemon 中通常已注册 20 多个工作区，目前必须在 Managed 弹窗里逐个手动复制并粘贴绝对路径导入。
2. **本地模型目录不完备**：`packages/cli/src/serve/managed-local-models.ts` 无条件过滤掉了 `AuthType.QWEN_OAUTH`（即使本机已登录并存在有效缓存凭据）、一刀切丢弃所有跨 provider 同名模型（甚至包括与内置 `qwen-oauth` `coder-model` 同名的用户自定义模型）、未按真实登录态与 `subscriptionChatModel !== false` 门控 `AuthType.QWEN_SUBSCRIPTION`，且未针对 Java 控制面 `ManagedSessionModelConfigs` 的启动校验约束（`modelId <= 128` 字符、无 ISO 控制字符、全局唯一）做防御。
3. **宿主用户级资产（`~/.qwen/`）在 Managed 侧不可见**：`qwen serve --managed` 为保障隔离，将 Java Runtime Worker 的 `QWEN_HOME` 指向私有的 `<managedDataDir>/worker-home`，导致用户日常配置在 `~/.qwen/` 中的用户级 skills、MCP servers、hooks 在 Managed 侧无法看到；但若简单把 `worker-home` 指向宿主 `~/.qwen/` 或自动注入宿主可执行命令，又会破坏 worker 隔离与安全审批边界。

## 2. 目标与非目标

### 目标

1. **融合 WebShell 下 Local 工作区一键导入与批量导入为 Managed 共享工作区**：
   - 在融合模式（同时存在 Local daemon 与 `managedAgentProvider`）下，为每个受信任的本地工作区在 `WorkspaceMenu` 中新增独立的「导入到托管工作区 / 在托管模式中打开」动作，并提供批量导入与本地资产同步对话框，一次承接多工作区迁移。
   - 复用既有 Managed 目录准入能力：
     - 当存在可用 runtime node 注册通道时，走 `/api/agent/web-shell/v1/workspaces/check-directory` + `/workspaces/register` + operation 轮询；
     - 在 `qwen serve --managed` 启用 `localDirectoryImport` 能力时，走 `/api/agent/web-shell/v1/workspaces/create`（携带 `localPath` 与按路径派生的确定性 `idempotencyKey`）。
   - 已导入的工作区直接跳转/复用，不重复创建。
2. **完善本地模型目录暴露与 Hosted Harness 解析对齐（`managed-local-models.ts`）**：
   - 仅在宿主存在有效缓存凭据时暴露 `AuthType.QWEN_OAUTH` 模型（无网络请求、不触发交互登录），无凭据时准确过滤。
   - 对 `AuthType.QWEN_SUBSCRIPTION` 按缓存登录态（`QwenSubscriptionSession.isSignedIn()`）门控，并过滤非对话模型（`subscriptionChatModel === false`、`realtimeOnly`）。
   - 对同名多 provider 模型、超过 128 字符的模型 ID 以及原生即以保留前缀 `qwen-route:m1:` 开头的模型 ID，采用确定性紧凑消歧标识（`qwen-route:m1:<16-hex-fp>:<safe-id-suffix>`，严格 `<= 128` 字符、无 ISO 控制字符），其余唯一且 `<= 128` 字符的模型仍保持原 `model.id` 向下兼容。
   - 让 Hosted Harness 的模型解析点（`applyHostedModelPin`、`applyHostedPublicChildModelPin`、子会话路由校验、`hosted-context-compression`）统一支持裸 ID 与 `qwen-route:m1:` 消歧 ID，避免运行时 400 / `model_unavailable`。
3. **用户级本地资产（skills / MCP / hooks）的受控、显式、幂等桥接（`managed-local-assets-bridge.ts`）**：
   - 提供受认证、仅限主监听器的只读发现接口（`GET /managed/local-assets`）与显式同步接口（`POST /managed/local-assets/sync`）。
   - 严守宿主 `~/.qwen/` 与 `<managedDataDir>/worker-home`、`<managedDataDir>/local-assets/` 的写隔离。
   - 明确区分纯指令型资产（skills）与可执行资产（MCP servers、hooks）：所有同步必须按预览时的精确 SHA-256 `digest` 逐项确认，任何可执行资产必须显式提交 `confirmExecutable: true`。

### 非目标与切片边界

- **明确不触碰（归并行切片）**：
  - `managed-local-serve.ts` 的 `tenantId`（P1-1）与前门 CLI flag（P1-2）
  - `managed-local-runtime.ts`（P1-3）
  - `V1__managed_schema.sql` 及 Java schema（P2-2）
  - `ManagedSessionsPage.tsx` 停止/审批/键盘布局（P1-4）
  - 侧栏搜索/归档/右栏/轨迹/终端（P2-3）
- **不做 Daemon JSONL 会话历史迁移**：Managed 侧元数据仍驻留 H2，工作区导入仅共享磁盘工作目录，不改动也不导入 Daemon JSONL 历史转录。
- **不做启动期静默自动同步**：绝不在未获用户显式确认前自动拷贝宿主 skills 或注入任何 MCP/hook 命令。

## 3. 架构与安全边界

### 3.1 安全不变量

1. **严格的 `worker-home` 隔离**：
   - `worker-home` 始终保持为 `<managedDataDir>` 下的 `0700` 私有目录。
   - 桥接层**绝不**将 Runtime Worker 的 `QWEN_HOME` 指回宿主 `~/.qwen/`，**绝不**创建指向宿主 `~/.qwen/` 的符号链接，也**绝不**向宿主 `~/.qwen/` 写入任何文件。
   - Skill 目标根路径在复制前通过 `lstat`/`realpath` 包含校验；工作区 `.qwen` 软链或 `worker-home` 软链等目标父路径软链一律以 `400 asset_symlink_rejected` 拒绝，确保 workspace 级同步无法逃逸写入宿主 `~/.qwen/`。
2. **宿主只读安全（禁止软链穿越 / 敏感信息脱敏）**：
   - Skills 扫描与复制全程禁止符号链接（`O_NOFOLLOW` + 逐段 `lstat` 校验），限制文件数与总字节预算，跳过私密文件（`.git`、`.env`、`.env.*`、`.qwen-extension-*.json`、`.qwen-managed-skill-origin.json`）。
   - MCP servers 与 hooks 发现接口对 `env` 值与 `headers` 执行脱敏（复用 `redactMcpServersSetting` 及 header 脱敏逻辑），将 `redactedConfig.args` 的 stdio 参数值统一替换为 `__redacted__`（摘要显示为 `<command> (+N args)`），并剥离返回配置中的 URL userinfo、query、fragment 与非 http/https 的不透明协议（含嵌套 OAuth 的 `authorizationUrl` / `tokenUrl` / `registrationUrl` / `redirectUri`）；完整参数仅保留在服务端私有 `0600` 运行清单中，API 响应绝不回显明文凭据。
   - 宿主 MCP/hook 中 Managed Runtime 清单无法表达的设置一律标记 `compatible: false` 并给出错误说明，避免静默丢弃或改变语义：包括宿主已禁用 hook（`enabled: false` 或命中 `hooks.disabled`）、清单不可表达的 hook 字段（command 的 `args`/`if`/`onFailure`、prompt 的 `if`/`onFailure`、HTTP 的 `onFailure`），以及宿主 MCP 字段（`excludeTools`、`cwd`、`oauth`、`tcp`、`headersHelper`、`authProviderType`、`targetAudience`、`targetServiceAccount` 等）或无效的 `includeTools`/timeout/description/type 值；可表达的 HTTP hook `if` 条件会原样保留。
3. **显式二次确认与防 TOCTOU 摘要绑定**：
   - 同步请求必须逐项指定条目标识与预览时读取到的精确 SHA-256 `digest`；若宿主文件在预览与提交之间发生变动，接口返回 `409 asset_digest_mismatch` 拒绝同步。
   - 请求中只要包含任意 MCP server 或 hook，就必须显式携带 `confirmExecutable: true`，否则返回 `400 executable_confirmation_required`。
   - `<managedDataDir>/local-assets/` 下初始化的清单文件默认均为**空清单**（`servers: []`、`catalogs: []`，权限 `0600`），确保零默认可执行注入。
4. **冲突保护与防覆盖**：
   - 通过桥接复制的 skill 会在目标目录内写入 `.qwen-local-asset-bridge.json` 来源标记。
   - 若目标目录已存在非桥接创建的同名 skill（例如项目自有 `.qwen/skills/<name>`），默认标记 `conflict` 拒绝覆盖，除非调用方显式指定 `overwrite: true`。
5. **监听器与信任边界**：
   - `/managed/local-assets*` 路由与 `/managed/boot`、`/api/agent` 共享同一套 `bearerAuth` 与 `primary_listener_required` 鉴权门禁。
   - 当 skill 同步目标为 `workspace` 时，`targetWorkspaceCwd` 必须解析为 Daemon `WorkspaceRegistry` 中活跃且受信任的工作区，任意路径一律拒绝。
   - 一键导入仅面向受信任、本地（非 SSH）、拥有真实路径的工作区开放。

## 4. 三大子系统详细设计

### 4.1 融合 WebShell Local 工作区一键导入与批量导入

#### 新增独立模块

- `packages/web-shell/client/components/managed/local-workspace-managed-import-state.ts`：
  - 路径规范化、确定性幂等键派生（`local-import-v1-<channel>-<hash>`）、按 `provider.storageKey` 隔离的 `localStorage` 路径→`workspaceId` 映射（并与实时 `managedWorkspaces` 列表交叉校验存活状态），以及轻量的目录刷新事件总线（`notifyManagedWorkspaceRefresh` / `subscribeManagedWorkspaceRefresh`），使 `ManagedWorkspaceNavigation` 无需修改 `ManagedSessionsPage.tsx` 即可自动刷新。
- `packages/web-shell/client/components/managed/useLocalWorkspaceManagedImport.ts`：
  - 按 provider 探测可用导入通道，透明适配两条后端链路：
    1. **共享外部目录注册链路**（`check-directory` + `register` + `query` 轮询）：当 `localDirectoryImport` 不可用且 `registration.listNodes()` 返回覆盖该目录的活跃 runtime node 时，先调 `checkDirectory` 校验目录，再通过 `registration.create` 携带基于规范化路径派生的确定性幂等键与同样基于规范化路径的稳定展示名发起注册并等待落定，使同一目录的不同别名命中同一注册摘要而非冲突或重复创建。
    2. **本地目录导入链路**（`createWorkspace({ displayName, localPath })`）：在 `qwen serve --managed` 下启用 `canImportLocalDirectory` 时，以确定性幂等键配合稳定默认名称调用 `createWorkspace`，借助 Java `WorkspaceCreationStore` 回执机制在跨标签页或清空缓存后仍幂等返回原 `workspaceId`，不产生重复工作区。
  - 若该本地工作区已映射到活跃的 Managed 工作区，点击后直接切换进入，零重复请求。
- `packages/web-shell/client/components/managed/LocalWorkspaceManagedImportDialog.tsx`：
  - 基于 WebShell 共享 shadcn 原语（`Dialog` + `useWebShellPortalRoot()`、`Button`、`Badge`、`Alert`），兼容 React 18/19 与宿主样式隔离。
  - **工作区标签页**：展示所有受信任本地工作区及其导入状态（已导入 / 未导入 / 导入中 / 失败），已导入项可一键「打开」，未导入项支持勾选并一键批量导入。
  - **本地资产标签页**：请求 `GET /managed/local-assets`，分组展示宿主 Skills / MCP Servers / Hooks（敏感字段已脱敏）及同步状态（未同步 / 已同步 / 可更新 / 冲突）；勾选 MCP 或 Hooks 时强制展示可执行确认勾选框，提交 `POST /managed/local-assets/sync` 并反馈同步结果。
- `packages/web-shell/client/components/managed/local-workspace-managed-import-messages.ts`（及 `.transcript-stub.ts`）：
  - 覆盖全部 5 套 WebShell 语言目录（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`），接入目录加载器并在 `i18n.test.ts` 中逐 locale 精确校验。

#### 对现有大文件的最小接线

- `WorkspaceMenu.tsx`：新增可选 `openInManaged?: () => void` 与 `openInManagedState?: 'open' | 'import' | 'importing'`。
- `WebShellSidebar.tsx`：净增 <= 20 行，将上述动作透传给 `WorkspaceMenu`，并在融合模式启用导入时提供批量导入/本地资产入口。
- `App.tsx`：净增 <= 20 行，挂载 `useLocalWorkspaceManagedImport` 与 `LocalWorkspaceManagedImportDialog`。
- `ManagedWorkspaceNavigation.tsx`：约 6 行订阅 `subscribeManagedWorkspaceRefresh(provider.storageKey)` 触发列表重拉。

### 4.2 本地模型目录完备化（`managed-local-models.ts`）

#### 根因核实

1. `ModelRegistry` 无论用户是否登录都会硬编码注册 `QWEN_OAUTH_MODELS`（`coder-model`）。Hosted Harness 的 `applyHostedModelPin` 强制传递 `{ requireCachedCredentials: true }`：有有效缓存凭据时可直接跑通，无凭据时则抛 `model_unavailable`。
2. `ModelRegistry.registerSubscriptionModels()` 会注册含 `subscriptionChatModel: false` 的非对话条目，且登出后可能仍有缓存目录条目残留。
3. `applyHostedModelPin` 仅按裸 `entry.id === model.id` 过滤并要求 `matches.length === 1`，因此跨 provider 重名模型（以及与内置 `qwen-oauth` `coder-model` 同名的自定义模型）此前全部被丢弃。
4. Java 控制面 `ManagedSessionModelConfigs.java` 在启动期会直接拒绝空白 ID/label、超过 128 字符的 ID、超过 512 字符的 label、ISO 控制字符或重复 ID。

#### 方案

- **真实缓存凭据门控**：
  - `hasCachedQwenOAuthCredentials()`：以 `O_NOFOLLOW` 只读检查 `<globalQwenDir>/oauth_creds.json`，仅当 JSON 满足与 `SharedTokenManager.validateCredentials` 一致的 schema（`access_token`、`refresh_token`、`token_type` 均为非空字符串且 `expiry_date` 为正有限数字）时返回 `true`。
  - `hasCachedQwenSubscriptionCredentials()`：复用 `new QwenSubscriptionSession().isSignedIn()` 并安全兜底返回 `false`。
  - 过滤 `fastOnly`、`voiceOnly`、`visionOnly`、`imageOnly`、`realtimeOnly` 及 `subscriptionChatModel === false`。
- **确定性消歧编码（`qwen-route:m1:`）**：
  - 在 `ModelsConfig.getAllConfiguredModels()` 的**全部非 runtime 模型集合**中统计裸 `id` 频次（与 Hosted Harness 运行期看到的集合完全一致）。
  - 若某暴露模型的裸 `id` 仅出现 1 次、长度 `<= 128`、无控制字符且不以 `qwen-route:m1:` 开头，则保持原 `model.id` 不变。
  - 否则编码为 `encodeManagedLocalModelId(model)`：
    `qwen-route:m1:<sha256(JSON.stringify([authType, registryBaseUrl ?? '', id])).slice(0, 16)>:<截断至总长128的安全后缀>`。
  - 为重名模型的 `label` 追加清晰的 provider 区分提示（例如 `Claude Sonnet (anthropic)` 或 `qwen3-coder (openai · api.example.com)`），剥离控制字符并截断至 `<= 512` 字符；最终结果按 `modelId` 去重。
- **Hosted Harness 统一解析**：
  - 导出 `matchesHostedConfiguredModel(entry, requestedModelId)`，在 `applyHostedModelPin`、`applyHostedPublicChildModelPin` 与 `hosted-harness-model.ts` 子会话路由校验中统一复用（`hosted-context-compression.ts` 经 `applyHostedModelPin` 复用该解析能力），并将匹配到的真实 `selected.id`、`selected.authType`、`selected.registryBaseUrl` 传入 `config.switchModel(...)`。

### 4.3 用户级本地资产受控桥接（`managed-local-assets-bridge.ts` 与 `managed-local-assets-discovery.ts`）

#### 资产分类与落盘位置

| 资产类别           | 宿主只读来源                                                          | 风险等级                                     | Managed 隔离落点                                                                                        | 生效时机                                                             |
| ------------------ | --------------------------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| 用户级 Skills      | `Storage.getUserSkillsDirs()`（`~/.qwen/skills`、`~/.agents/skills`） | `instruction`（纯指令）                      | `<managedDataDir>/worker-home/skills/<name>` 或受信任的 `<workspaceCwd>/.qwen/skills/<name>`            | 后续读取 / 运行时技能扫描即时可见                                    |
| 用户级 MCP Servers | `<globalQwenDir>/settings.json` `mcpServers`                          | `executable`（需 `confirmExecutable: true`） | `<managedDataDir>/local-assets/managed-mcp-manifest.json`（`0600`，经 `loadManagedMcpManifest` 校验）   | 对新启动的 Managed Runtime Worker 生效（`QWEN_MANAGED_MCP_CONFIG`）  |
| 用户级 Hooks       | `<globalQwenDir>/settings.json` `hooks`                               | `executable`（需 `confirmExecutable: true`） | `<managedDataDir>/local-assets/managed-hook-manifest.json`（`0600`，经 `loadManagedHookManifest` 校验） | 对新启动的 Managed Runtime Worker 生效（`QWEN_MANAGED_HOOK_CONFIG`） |

#### 宿主语义忠实度（Fail Closed）

- 发现 hook 时完整遵循宿主禁用开关：`enabled: false` 或被 `hooks.disabled`（按名称或稳定 hook key）命中的 hook 标记为 `compatible: false`，绝不以启用状态同步。
- 宿主支持但 `ManagedHookDefinition` 无法表达的 hook 字段一律判为不兼容而非丢弃：command 的 exec-form `args`、command/prompt 的 `if`、command/prompt/HTTP 的 `onFailure`；HTTP 的 `if` 可表达并原样保留。
- 发现 MCP 时拒绝携带清单不可表达宿主字段的配置（`excludeTools`、`cwd`、`oauth`、`tcp`、`headersHelper`、`authProviderType`、`targetAudience`、`targetServiceAccount`、`trust` 等），并拒绝无效的 `includeTools`、`timeout`、`discoveryTimeoutMs`、`description` 或传输 `type`。
- 发现响应绝不回显 stdio `args`：摘要为 `<command> (+N args)`，`redactedConfig.args` 每项替换为 `__redacted__`；私有运行清单仍保存执行所需的精确参数。
- 宿主 `settings.json` 中的环境变量占位符（`$VAR` / `${VAR}`）按宿主设置加载器一致的 `resolveEnvVarsInObject` + `getHomeEnvFallbackVars` 语义解析后写入 hook/MCP 执行定义，使同步后的运行清单与宿主执行值一致；检查摘要仍展示未展开的展示文本（hook 命令/URL 与 stdio `<command>`），脱敏配置绝不回显展开后的密钥值；digest 基于解析后的执行定义计算。
- MCP 传输类型选择与宿主字段优先级一致：存在 `httpUrl` 时选择 `streamable-http`，仅存在 `url` 时选择 SSE（即使原始设置中带有陈旧的 `type: "http"`），仅存在 `command` 时选择 `stdio`；传输类型不匹配及跨传输字段一律 fail closed。

#### HTTP 契约（受鉴权、仅限主监听器）

- `GET /managed/local-assets?workspaceId=<id>&targetWorkspaceCwd=<cwd>`：
  - 返回 `{ v: 1, workspaceId, targetWorkspaceCwd?, skills, mcpServers, hooks, manifestPaths, workerRestartNote }`，响应头带 `Cache-Control: no-store`。
  - MCP 与 hook 条目仅返回脱敏摘要与精确 SHA-256 `digest`，不含明文密钥。
- `POST /managed/local-assets/sync`：
  - 校验 `workspaceId`；若包含任何 MCP server 或 hook 而 `confirmExecutable !== true`，返回 `400 executable_confirmation_required`；若同次请求内存在冲突摘要的重复项，返回 `400 duplicate_asset_in_request`；现场重扫宿主源校验每项 `digest`（不匹配返回 `409 asset_digest_mismatch`）；按 `dataDirectory` 串行化并发同步、幂等写入隔离目标、保留清单历史 revision 兼容在途会话；在写入任何 skill 或 manifest 之前先预校验目标根路径与两份生成的 manifest（含 128 条 hook 目录合并上限及 `loadManagedMcpManifest` / `loadManagedHookManifest` 校验），确保 hook 上限与 manifest 校验失败不会留下部分写入副作用，随后再原子落盘。

## 5. 验证计划

1. **单元测试（Node 22，隔离父 `qwen serve` 环境变量）**：
   - `managed-local-models.test.ts` 与 `managed-local-models-pin.test.ts`：覆盖 OAuth/Subscription 凭据门控、非对话模型过滤、跨 provider / 同 provider 不同 baseUrl 重名消歧、超长 ID 与控制字符防护，以及 Hosted Harness 各模型解析点。
   - `managed-local-assets-bridge.test.ts`：覆盖只读发现、密钥脱敏、符号链接拒绝、私密文件过滤、skills 复制幂等与冲突保护、`confirmExecutable` 强校验、防 TOCTOU 摘要失配、`loadManagedMcpManifest` / `loadManagedHookManifest` 校验、主监听器鉴权，以及宿主 `~/.qwen/` 零修改不变量。
   - `LocalWorkspaceManagedImport.test.tsx` 与 `i18n.test.ts`：覆盖单工作区导入、已导入直接跳转不重复建、`check-directory` + `register` 路径与 `createWorkspace`（`localPath`）路径、批量导入、资产同步二次确认与 5 套 locale 精确校验。
2. **真实浏览器验证（Playwright Chromium + `LD_LIBRARY_PATH=$HOME/opt/chromium-libs`，独立 Vite 端口）**：
   - 见证融合 WebShell 中打开 Local 工作区菜单 -> 一键导入到 Managed -> 验证跳转与二次点击不重复建 -> 打开批量导入与本地资产同步弹窗 -> 验证可执行确认与同步反馈；采集真实前后对比配图嵌入 PR 描述。
3. **仓库门禁**：
   - `npm run build && npm run typecheck`、定向 ESLint 与 `node scripts/ts-file-size-ratchet.mjs`。
