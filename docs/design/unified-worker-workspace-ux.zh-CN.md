# 统一本地与远程 Worker 工作区创建入口及身份标识设计

[English](unified-worker-workspace-ux.md)

## 问题与动机

在启用了 Personal Worker 节点的 `managed-local` 部署（`qwen serve --managed` 与 `--managed-only`）中，现有 Web Shell 存在两个容易导致会话误跑在错误机器上的体验缺口：

1. **工作区创建入口割裂**：添加本地工作区（侧边栏 `+` 触发的 `AddWorkspaceDialog`，或 `WorkspaceBindingCreator` 的「新建工作区」弹窗）与绑定远程 Personal Worker 目录（隐藏在 **状态与连接 -> Managed Local Ops -> 远程计算节点** 下的 `WorkerWorkspaceBindDialog`）完全分离。已经配对并在线连接了远端设备（例如 MacBook）的用户，习惯从侧边栏正常入口添加工作区，结果误把服务器本机目录注册为工作区。
2. **本地与远程 Worker 工作区缺乏视觉区分**：`/api/agent/web-shell/v1/workspaces/query` 返回的 `WebShellWorkspace` 仅包含 `{ workspaceId, displayName, state, canCreateSession, defaultCwdRelative }`，不含节点或远端路径元数据。当同名本地工作区与远程工作区并存时（例如本机 `/root/git/fastjson2` 与 Mac `/Users/wenshao/git/fastjson2`），侧边栏工作区列表、筛选菜单、工作区切换器以及当前会话顶部均无法区分它们分别归属哪台机器。

## 范围与约束

- **仅限 Web Shell 前端改动**。绑定弹窗处理焦点、取消和超时。后端 API、表结构和配对弹窗保持不变。
- **复用既有绑定协议与弹窗**：远程目录探测与绑定继续完全复用 `createWorkerGatewayClient` 与 `WorkerWorkspaceBindDialog`，不重复实现接口逻辑。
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

节点请求重试期间仍可切回本机。若响应表明网关不受支持，立即恢复本机表单。绑定请求超过 30 秒后解除表单锁定，迟到的响应不会完成或解锁下一次尝试。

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

1. 在 `managed-local` 模式且存在在线远程 Worker 节点时，从侧边栏添加工作区或托管模式新建工作区可直接选择 **本机（Local）** 或 **远程 Worker 节点**，查看在线/离线节点与允许根目录，并无缝进入 `WorkerWorkspaceBindDialog` 完成绑定，无重复绑定接口代码。
2. 未启用 Worker 网关时，工作区创建弹窗与所有工作区列表保持零额外视觉干扰，且不发阻塞请求。
3. 同名本机与远程工作区（如本机 `fastjson2` 与 MacBook Pro `fastjson2`）在侧边栏列表、筛选菜单、工作区切换器与当前会话顶部均清晰可辨，并可通过提示查看远端路径。
4. 当 `/v1/personal-workers/*` 临时失败或慢响应时，本机工作区渲染与创建不受阻塞，`pw_` 工作区仍可优雅降级显示远程节点徽标而非误标为本机。
5. 组件与集成单元测试、`@qwen-code/web-shell` typecheck、生产构建、格式化与 lint 全部通过。
