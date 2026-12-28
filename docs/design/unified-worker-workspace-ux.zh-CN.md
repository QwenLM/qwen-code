# 统一本地与远程 Worker 工作区创建入口及身份标识设计

[English](unified-worker-workspace-ux.md)

## 问题与动机

在启用了 Personal Worker 节点的 `managed-local` 部署（`qwen serve --managed` 与 `--managed-only`）中，现有 Web Shell 存在两个容易导致会话误跑在错误机器上的体验缺口：

1. **工作区创建入口割裂**：添加本地工作区（侧边栏 `+` 触发的 `AddWorkspaceDialog`，或 `WorkspaceBindingCreator` 的「新建工作区」弹窗）与绑定远程 Personal Worker 目录（隐藏在 **状态与连接 -> Managed Local Ops -> 远程计算节点** 下的 `WorkerWorkspaceBindDialog`）完全分离。已经配对并在线连接了远端设备（例如 MacBook）的用户，习惯从侧边栏正常入口添加工作区，结果误把服务器本机目录注册为工作区。
2. **本地与远程 Worker 工作区缺乏视觉区分**：`/api/agent/web-shell/v1/workspaces/query` 返回的 `WebShellWorkspace` 仅包含 `{ workspaceId, displayName, state, canCreateSession, defaultCwdRelative }`，不含节点或远端路径元数据。当同名本地工作区与远程工作区并存时（例如本机 `/root/git/fastjson2` 与 Mac `/Users/wenshao/git/fastjson2`），侧边栏工作区列表、筛选菜单、工作区切换器以及当前会话顶部均无法区分它们分别归属哪台机器。

## 范围与约束

- **仅限 Web Shell 前端改动**。绑定弹窗处理焦点、取消和超时。后端 API、表结构和配对弹窗保持不变。
- **复用既有绑定协议与弹窗**：目录型（catalog 驱动）远程绑定（Managed provider 未暴露 `binding.personalWorker` 时）继续走 `createWorkerGatewayClient` 与 `WorkerWorkspaceBindDialog`；当 Managed provider 暴露 `binding.personalWorker`（#22632）时，内联 Personal Worker 创建在同一目标分区内部复用 `binding.personalWorker`（`listNodes` / `listDirectory` / `probeDirectory` / `createWorkspace`）、`PersonalWorkerDirectoryBrowser` 与 `binding.get` 回读校验。
- **新建工作区只有一个位置选择器**：`WorkspaceBindingCreator` 的「新建工作区」弹窗最多只渲染一个执行位置选择器（`useWorkspaceBindingWorkerSupport` 输出的 `WorkspaceExecutionTargetSection`）。#22632 独立的 `workspaceLocation` 下拉选择器（`managed-workspace-location-select`）已移除，绝不与 `WorkspaceExecutionTargetSection` 同时出现。
- **未启用 Worker 网关时零干扰**：普通本地守护进程模式以及未启用 Worker 网关的托管部署保持原有简洁界面，不增加额外控件或徽标。
- **非阻塞优雅降级**：`/v1/personal-workers/*` 慢响应、不可用或失败时，绝不阻塞本地工作区渲染或本地工作区创建。

## 架构与数据流

### 1. 共享 Personal Worker 元数据上下文（`PersonalWorkerCatalogProvider`）

通过 `usePersonalWorkerCatalogController` 提供单一 React 上下文（`PersonalWorkerCatalogContext`），复用 `createWorkerGatewayClient` 在后台异步加载节点与工作区元数据：

- **启用条件与同源边界**：
  - 统一 Web Shell（`App.tsx` 经 `AppPersonalWorkerBridge.tsx`）：仅在存在 `managedAgentProvider` 且页面具备 `<meta name="qwen-managed-app" content="true">`（`hasManagedAppMarker()`）时启用。请求严格绑定到托管本机页面源（`window.location.origin`）及对应本机令牌，切换至远端 fan-out 守护进程工作区时绝不把管理请求或令牌发往远端主机。
  - 独立托管模式（`ManagedStandaloneApp.tsx` -> `ManagedAgentWebShell.tsx`）：在 `/managed/boot` 返回 `localOpsAvailable === true` 时启用，复用 `localOpsRequest`。
  - 外层禁用态 Provider（`enabled={false}`）不会屏蔽内层启用态 Provider；`request` 通过 ref 稳定引用防止未 memo 回调触发死循环；`scopeKey` 或 `enabled` 变更时会重置缓存的节点/工作区状态并中止在途请求。Catalog 上下文暴露 `scopeKey`，消费者据此清理挂起的绑定对话框并重置 `executionTarget`，防止在身份 A 下选中的节点被提交到身份 B 的请求器；Catalog 的 `requestRef` 始终委托给最新 `request` prop，未 memo 的回调不会引起 scope 抖动或循环重载。
  - 未包裹启用态 Provider 时，`usePersonalWorkerCatalog()` 返回零网络请求的默认上下文。
- **元数据解析（`personal-worker-workspace-meta.ts`）**：
  - 将 `/v1/personal-workers/workspaces`（`PersonalWorkspaceRecord`）与 `/v1/personal-workers/nodes?includeRevoked=true`（`WorkerGatewayNode`）关联，解析 `nodeId`、`nodeDisplayName`、`nodeState`（`ONLINE | DRAINING | OFFLINE | REVOKED`）与 `canonicalRoot`。纳入已吊销节点使这些节点上的工作区仍显示节点名称、本地化「已吊销」标签与红色状态圆点，而不是原始 nodeId 配健康蓝点；已吊销节点在目标选择器中仍禁用不可选。仅当请求源自页面所在 daemon（`isPageOriginDaemon`）时才用 `notifyWorkspaceBound` 更新 App 级 catalog，避免聚焦的扇出主机污染本机目录。
  - **`pw_` 前缀兜底降级**：Personal Worker 工作区 ID 严格匹配 `/^pw_[a-f0-9]{16}$/`。即使网关元数据尚未返回或暂时报错（HTTP 503 / 网络异常），符合该格式的 `pw_` 工作区仍会被识别为远程 Worker 工作区、不会伪装成本机工作区，同时任意非 16 位十六进制的 `pw_*` ID 也不会被误标。
- **跨界面实时同步**：
  - `notifyWorkspaceBound(workspace)` 会立即乐观写入新绑定的 `PersonalWorkspaceRecord`（首帧即可显示节点名与远端路径），触发 `notifyManagedWorkspaceRefresh(provider.storageKey)` 刷新 `ManagedWorkspaceNavigation` 与 `WorkspaceBindingCreator`，并异步刷新节点/工作区目录。
  - `DaemonStatusDialog` 仅在卡片请求来源为页面所在 daemon（`isPageOriginDaemon(workspace.baseUrl)`）时将 `RemoteComputeNodesCard` 的 `onWorkspaceCreated` 接入 `notifyWorkspaceBound`，同时 `RemoteComputeNodesCard` 内的节点变更操作（配对、排空/恢复、探测、移除）会调用 `notifyPersonalWorkerCatalogRefresh()`，确保在「状态与连接」中的操作立即同步到侧边栏与创建弹窗。

### 2. 统一工作区创建入口（`WorkspaceExecutionTargetSection`）

同时嵌入 `AddWorkspaceDialog`（侧边栏 `+` 入口及 `WorkspaceBindingCreator` 的目录选择弹窗）以及 `WorkspaceBindingCreator` 的「新建工作区」弹窗：

在 `WorkspaceBindingCreator` 的「新建工作区」弹窗内部，远程路径按 Managed provider 是否实现 `workspaceBinding.personalWorker` 分为互斥的两种模式（绝不同时渲染两个位置选择器）：

- **目录型模式（无 `binding.personalWorker`）**：沿用下文目录驱动的行为 —— `targetSectionNode` 由 `PersonalWorkerCatalogProvider` 驱动；当 catalog `executionTarget === 'remote-worker'` 时隐藏 `#managed-new-workspace-name`；点击 **在 \<节点\> 上绑定目录** 移交至 `WorkerWorkspaceBindDialog`（保留 30 秒超时与关闭后焦点归还）。
- **内联 Personal Worker 模式（存在 `binding.personalWorker`，来自 #22632）**：
  - `useWorkspaceBindingWorkerSupport` 接收 `inlinePersonalWorker` 参数，渲染唯一的 `WorkspaceExecutionTargetSection`，节点数据来自 `binding.personalWorker.listNodes`（`nodes`、`loading`、`error` 与重试计数器刷新）。只要节点非空或 `listNodes` 报错（`error` 非空，即使节点为空）就渲染该分区，提供内联 `workspace-remote-error-refresh` 重试按钮，同时本机创建保持可用。网关可用、节点列表已加载且为空时显示配对说明。目录选择器仍可打开独立绑定弹窗。
  - `PersonalWorkerDirectoryBrowser`（包含根目录快捷按钮、`LIST_DIR` 目录树、手动路径回退与 `PROBE_DIR` 探测、`isolationClass`（`session` / `workspace`）选择器）作为 `remoteContent` 传入并挂载在 `WorkspaceExecutionTargetSection` 远程分支内部、节点单选列表（`workspace-remote-worker-picker`）下方。内联模式下不传入 `onContinueRemoteBind` 与分区 `onCancel`，因此 `WorkspaceExecutionTargetSection` 只渲染 `{remoteContent}`，不渲染自己的 Continue/Cancel 按钮栏。
  - 同一个共享工作区名称输入框（`#managed-new-workspace-name`，远程可留空并以 `personalWorkerPath` 末段作占位符）、共享状态（`role="status"`）与错误（`role="alert"`）段落，以及唯一的 `DialogFooter`（关闭、冻结时的放弃、文案为「新建工作区」或「重试」的提交按钮）同时服务本地与远程创建。仅本机控件（`WorkspaceExecutionSelect` 与本机目录根/浏览控件）只在 `activeExecutionTarget !== 'remote-worker'` 时渲染；冻结时显示 pending 路径文本（`pendingWorkspace.personalWorkerPath` / `localPath` / `cwdRelative`）。
  - 远程目标与节点选择状态：未冻结（`!pendingWorkspace`）时由 `creationTarget`（`'local' | 'remote-worker'`）与 `selectedRemoteNodeId` 决定 `effectiveTarget`。选中远程节点（`handleSelectedRemoteNodeChange`）将 `personalWorkerPath` 重置为该节点首个 `allowedRoots[0] ?? ''` 并清除 `workspaceError`；切到 **远程 Worker 节点** 时，若当前节点仍在线且 `ACTIVE` 则保留，否则选首个在线 `ACTIVE` 节点。重复选中已勾选单选项或分区同步选中态不会覆盖用户手输路径。
  - 远程提交校验（提交按钮 `disabled` 条件与 `createWorkspace` 内部双重校验一致）：选中节点存在且满足 `node.online && !node.draining && node.status === 'ACTIVE'`；`personalWorkerPath.trim()` 非空且 `personalWorkerPath.length <= 1024`；当前不在浏览目录中（通过 `PersonalWorkerDirectoryBrowser` 的 `onBrowsingChange` 同步的 `personalWorkerBrowsing` state/ref 守卫）；无在途 `busy` / `pending` / `workspaceCreating`；`workspaceName` 留空（默认取 canonical path 末段）或通过 `validWorkspaceName` 校验。提交时先调用 `probeDirectory`，确认 `exists && isDirectory && allowed` 且规范化路径不超过 1024 字符后才冻结创建参数。
  - 幂等创建与回读：冻结的 `PendingWorkspace`（`personalWorkerNodeId`、规范化 `personalWorkerPath`、`displayName`、`personalWorkerIsolationClass`、`idempotencyKey`）先写入 `sessionStorage`，再调用 `binding.personalWorker.createWorkspace({ nodeId, path, displayName, isolationClass }, { clientId, idempotencyKey, signal })`。随后校验返回的 `registered.isolationClass === requestedIsolation`（不一致时清除冻结凭证并显示本地化隔离冲突提示，要求用户显式切换隔离级别后重试），再调用 `binding.get(registered.workspaceId)` 回读，确认 `state === 'active' && canCreateSession` 后才选中新工作区、清除凭证、重置 `creationTarget`/`selectedRemoteNodeId`/`personalWorkerPath`/`personalWorkerIsolation` 并关闭弹窗。结果不明的网络错误（以及 408/429）保留冻结凭证以便用同一 `idempotencyKey` 重试；首次提交遇到 4xx（408/429 除外）清除凭证让用户修改后重新提交。点击「放弃」（Abandon）会从 `sessionStorage` 删除凭证、清空 `pendingWorkspace` 与 `workspaceError` 并解锁目标/路径控件。
  - `pendingWorkspace` 冻结期间，目标/节点单选与名称输入框禁用（`WorkspaceExecutionTargetSection` 的 `disabled` 同时抑制其「自动同步首个在线节点」effect，避免覆盖冻结节点），不渲染 `remoteContent`（`!pendingWorkspace`），只保留 **重试** / **放弃** / **关闭** 操作冻结请求。关闭弹窗会把 `creationTarget` 重置为 `'local'`（`pendingWorkspace` 保留在 `sessionStorage` 中以便重开/刷新恢复）。
  - 宿主创建不可用时的回退：当宿主 `canCreateWorkspace` 为 false（`hostWorkspaceCreationSupported === false`）且 `binding.personalWorker` 已加载到节点时，仅在 `workspaceDialogOpen` 为 true 时生效的 effect 会切到 `remote-worker` 并预选首个在线 `ACTIVE` 节点（或首个节点），每次回到本机目标最多自动切换一次。`listNodes` 失败会结束 `personalWorkerNodesLoading` 但不标记已加载成功，渲染分区错误提示与重试按钮，并把未冻结的远程目标重置为本机（已冻结的远程 `pendingWorkspace` 仍保持 `remote-worker`）。若后续 `listNodes` 结果中不再包含未冻结的选中节点，也会重置为本机并清空 `personalWorkerPath`。

目录型模式的细节（用于 `AddWorkspaceDialog`，以及 `binding.personalWorker` 不存在时的 `WorkspaceBindingCreator`）：

- **Worker 网关未启用（`supported === false` 或未开启）**：不渲染任何额外 UI。
- **Worker 网关已启用但尚无已配对节点**。两种模式均保留本机表单。`RemoteWorkerGatewayHint` 提示用户在远程电脑的项目目录中运行 `qwen worker connect --server <网关地址> --start`，并请网关管理员批准配对码。
- **Worker 网关已启用且存在节点（`nodes.length > 0`）**：
  - 在表单顶部提供无障碍单列纵向单选切换（`role="radiogroup"`）：**本机（Local）** vs **远程 Worker 节点**（带在线数量徽标），支持 roving `tabIndex` 与方向键焦点迁移，默认选中本机以保持原有本地添加流程顺畅。
  - 仅在弹窗由关闭转为打开的边沿异步触发非阻塞 `refresh()`，新上线的远端节点无需刷新页面即可立即可见且不重复请求。
  - 切换到 **远程 Worker 节点** 时隐藏本机路径表单，按状态排序展示节点（`ONLINE` -> `DRAINING` -> `OFFLINE` -> `REVOKED`），自动预选首个在线节点，预览节点 `allowedRoots`，并对离线/排空/已吊销节点禁用选择并显示明确状态徽标。
  - 点击 **在 \<节点\> 上绑定目录** 后无缝移交至既有的 `WorkerWorkspaceBindDialog`，移交期间保持输入区 `dialogOpen` 防止焦点被背景抢走，并在创建视图失活时自动清理残留的绑定节点状态。
  - 若所有已配对节点均离线/排空，展示明确提示、禁用继续按钮，并提供「刷新节点」操作。
  - 节点查询临时失败或首次失败（`catalog.error`）时，即使 `nodes` 为空或 `supported` 仍为 `null` 也会渲染 `WorkspaceExecutionTargetSection`，展示非阻塞状态提示与内联「刷新/重试」按钮，本机工作区仍可正常提交创建且保留当前 `executionTarget`。弹窗打开边沿的自动 `refresh()` 不再因先前 `supported === false` 被永久跳过，避免一次瞬时 404 永久关闭自动刷新。
  - 移交生命周期与焦点：`WorkerWorkspaceBindDialog` 在关闭、切换节点或卸载时中止在途 `createWorkspace` 请求，中止后不再触发迟到的 `onWorkspaceCreated` 回调。App 级 `AppPersonalWorkerBindDialog` 在 `lockedWorkspaceCwd` 变为 true 时清空 `pendingBindWorkerNode`，避免程序化关闭后对话框死灰复燃。由 `WorkspaceBindingCreator` 打开子绑定对话框时，通过 `returnFocusRef` 在子对话框关闭后将键盘焦点还给可用控件（统一通过 `isUsableFocusTarget` 只接受已连接、未禁用且可见的目标，回退链依次为邻近可用按钮、与语言无关的 `button[data-add-workspace-trigger="true"]` 侧边栏钩子和主区/输入框可用控件）。
  - 宿主 `Source` 与执行目标互斥：在 `AddWorkspaceDialog` 中，当 `Source` 位置选择器选中远程计算机源（`location.remote`）时隐藏「本机 vs 远程 Worker」目标选择器，并在每次 `selectedLocation` 变化时将 `executionTarget` 重置为 `local`，杜绝显示「This machine」却提交到远程计算机的误标。

节点列表和工作区列表各有 30 秒的超时限制。节点请求超时后可以重试，工作区列表超时仍保留已加载的节点。本机创建始终可用。网关不受支持时恢复本机表单。

独立弹窗提交期间锁定根目录、路径、名称和隔离级别。30 秒超时后恢复编辑，旧响应不会影响重试。两个入口都检查返回的隔离级别。若已有绑定的隔离级别不同，用户必须明确切换并重新提交。切换到托管工作区前，先回读并确认 ID 一致、工作区已激活且允许创建会话。校验失败时保留弹窗和目标。后续刷新若发现选中的远程工作区不可用，显示错误，禁止自动切回本机默认工作区。

#### 与 #22632 的关系及合并顺序（已落定）

#22633 PR 正文最初建议先合入 #22633，再 rebase #22632 使 `PersonalWorkerDirectoryBrowser` 挂到统一目标分区内部。实际合入顺序相反：**#22632 先合入了 `main`**（`3a60f902c1`，同期 #22634 `cf72aba967` 也已合入），导致 `WorkspaceBindingCreator.tsx` 出现合并冲突（也是唯一冲突文件，#22633 其余改动文件均无重叠）。PR 正文中「先合 #22633、再 rebase #22632」的合并顺序说明已被下述集成方案取代：

- #22633 合入 `origin/main`，在解决 `WorkspaceBindingCreator.tsx` 冲突时保留 #22632 的内联 Personal Worker 协议（`binding.personalWorker.listNodes` / `listDirectory` / `probeDirectory` / `createWorkspace`（携带 `clientId` / `idempotencyKey`）、`binding.get` ACTIVE 回读、`sessionStorage` 冻结重试凭证）以及 `PersonalWorkerDirectoryBrowser` + `isolationClass` 界面，并通过 `remoteContent` 挂载在 `WorkspaceExecutionTargetSection` 的远程分支（`workspace-remote-worker-picker`）内部。
- 移除 #22632 独立的 `workspaceLocation` `<Select>` 下拉（`managed-workspace-location-select`）、`handleWorkspaceLocationChange` 与 `HOST_LOCATION_VALUE`，`WorkspaceExecutionTargetSection` 是唯一的位置选择器。
- `WorkspaceExecutionTargetSection` 新增可选 `remoteContent` 并将 `onContinueRemoteBind` 改为可选（按钮栏在 `onContinueRemoteBind` 或 `onCancel` 存在时才渲染）；`useWorkspaceBindingWorkerSupport` 新增可选 `inlinePersonalWorker` 参数，因此纯目录型调用方（`AddWorkspaceDialog`、`directoryPicker`、无 `personalWorker` 的 provider）行为与合并前完全一致。

### 3. 本地与远程 Worker 身份标识

工作区切换器与托管模式的 daemon 菜单共用 SSH 展示逻辑，显示 SSH 主机，在提示中展示远程目录，切换时仍使用 daemon 的原始 cwd。输入 SSH URL 时隐藏本机执行选项。统一模式和独立托管模式均可按工作区名称、Worker 节点名和远程根目录搜索会话，标题、筛选菜单和搜索结果标签均保留原工作区名称。

当存在 Personal Worker 上下文（Worker 网关已启用且存在节点/工作区，或列表中包含任何 `pw_` 工作区）时，全链路工作区展示统一标明执行位置：

| 界面位置                                                                                         | 远程 Personal Worker 工作区                                                                                                                                                                 | 本机工作区（存在 Worker 上下文时）                                          | 无 Worker 上下文       |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ---------------------- |
| 侧边栏工作区列表（`ManagedWorkspaceNavigation`）                                                 | 带地球角标的文件夹图标（与 `WorkspaceSection` 对齐）+ `<节点名>`（或「远程节点」兜底）状态圆点徽标 + 远端路径悬浮提示 + 支持按节点名/远端路径搜索                                           | 普通文件夹图标 +「本机」徽标 + 本机提示                                     | 保持原样（无额外徽标） |
| 侧边栏筛选菜单（`SessionSortMenu`、`SessionSortSheet` / `managed-sidebar-bridge`）               | `<节点名>` 高亮徽标 + 远端路径提示                                                                                                                                                          | 「本机」中性徽标 + 本机提示                                                 | 保持原样               |
| 工作区切换器（`WorkspaceSelector`、`WorkspaceBindingCreator`、`App` 输入区菜单）                 | 触发器（标记 `data-slot="execution-badge"`，在 28px 紧凑模式与移动端窄顶栏自动隐藏）、桌面下拉菜单与移动端抽屉均显示远端文件夹角标 + `<节点名>` 徽标 + 远端路径提示 + 支持按节点名/路径检索 | 托管与本地守护进程条目显示「本机」徽标                                      | 保持原样               |
| 当前会话顶部栏（`ManagedSessionsPage` 经 `ManagedSessionWorkspaceBadges` + `ChatContextHeader`） | 顶部文件夹图标带 9×9px 远端角标（`chat-header-workspace`）+ 在既有阶段徽标旁展示可聚焦的 `<PersonalWorkerWorkspaceBadge variant="header" withTooltip />` 与远端路径提示                     | 在 `sm+` 宽度下于既有阶段徽标旁展示「本机」徽标（窄屏隐藏以免挤压阶段徽标） | 仅阶段徽标（保持原样） |
| 独立托管会话信息条（`!home`）                                                                    | 在既有绑定工作区信息下补充远程节点名称与完整远端路径（含 `cwdRelative`）                                                                                                                    | 补充「执行位置：本机」                                                      | 保持原样               |
| 导入目标下拉框（`LocalWorkspaceManagedImportDialog`）                                            | 资产同步下拉项附带节点名                                                                                                                                                                    | 资产同步下拉项附带「本机」                                                  | 保持原样               |

## 无障碍与国际化

- 执行位置切换与节点列表均遵循 `role="radiogroup"` / `role="radio"`、`aria-checked`、roving `tabIndex`、清晰焦点环及键盘方向键导航（`ArrowLeft`/`ArrowRight`/`ArrowUp`/`ArrowDown`/`Home`/`End`），并在切换时同步移动 DOM 焦点。
- 带 Tooltip 的顶栏徽标使用原生 `<button type="button">` 触发（无 Tooltip 顶栏徽标使用 `role="status"`）；新增 DOM 包装组件均使用 `React.forwardRef` 并透传附加属性、采用逻辑 RTL 样式属性（`ms-*`、`me-*`、`text-start`、`-end-*`）以及绑定 Web Shell portal root 的 Tooltip。
- 通过独立模块 `worker-workspace-messages.ts` 完整覆盖 Web Shell 全部 6 种语言（`en`、`zh-CN`、`zh-TW`、`ja`、`ru`、`ar`）。

## 验收标准

1. 在 `managed-local` 模式且存在在线远程 Worker 节点时，从侧边栏添加工作区或托管模式新建工作区均可看到 **本机（Local）** 或 **远程 Worker 节点** 以及节点状态与允许根目录。`WorkspaceBindingCreator` 的新建工作区弹窗只渲染一个位置选择器（`WorkspaceExecutionTargetSection`，绝不出现 `managed-workspace-location-select`）：目录型模式下点击继续移交至 `WorkerWorkspaceBindDialog`；存在 `binding.personalWorker` 时，`PersonalWorkerDirectoryBrowser` 与 `isolationClass` 选择器挂载在目标分区内部，通过 `probeDirectory` + 幂等 `personalWorker.createWorkspace` + ACTIVE 状态 `binding.get` 回读完成创建。
2. 未启用 Worker 网关时，工作区创建弹窗与所有工作区列表保持零额外视觉干扰，且不发阻塞请求。
3. 同名本机与远程工作区（如本机 `fastjson2` 与 MacBook Pro `fastjson2`）在侧边栏列表、筛选菜单、工作区切换器与当前会话顶部均清晰可辨，并可通过提示查看远端路径。
4. 当 `/v1/personal-workers/*` 临时失败或慢响应时，本机工作区渲染与创建不受阻塞，`pw_` 工作区仍可优雅降级显示远程节点徽标而非误标为本机。内联模式下 `listNodes` 失败在分区中显示错误提示与内联重试按钮，不影响本机创建。
5. 组件与集成单元测试、`@qwen-code/web-shell` typecheck、生产构建、格式化与 lint 全部通过。
6. 内联模式下，本机创建继续使用共享名称输入框与底部按钮栏并调用 `binding.createWorkspace`；远程提交只有在选中节点在线且状态为 `ACTIVE`、路径非空且不超过 1024 字符、未在浏览目录中、名称合法时才可提交。冻结的远程 pending 请求锁定目标选择，并支持同幂等键重试与放弃。
7. 在两个入口分别模拟隔离级别不同、回读 404 和无创建权限。校验通过前均不自动选中工作区。验证成功后发送第一条消息，创建会话的请求必须使用远端工作区 ID。
