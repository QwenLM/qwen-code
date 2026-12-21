# Web Shell 主区面板注册表设计

[English](2026-12-18-web-shell-panel-registry.md) | [简体中文](2026-12-18-web-shell-panel-registry.zh-CN.md)

- **状态：** S1–S2 已实现；S3–S5 规划中
- **日期：** 2026-12-18
- **代码基线：** `origin/main` @ `a644f4695a81`
- **范围：** `packages/web-shell`（主区页面面板元数据注册表、`InlinePanelHost` 宿主壳抽离、`LiveSettingsPanel`、Shadow DOM 插件面板判定与 `App.tsx` 接线）；后续切片还将涉及 `packages/cli/src/serve/web-shell-preauth.ts` 路由契约对齐与可选的沙箱化扩展面板。

## 问题陈述

Web Shell 的面板在演进中分散为五套彼此独立的字符串联合类型与平行判断链，缺少统一的数据描述符：

1. **`BuiltinActivePanel`**（`packages/web-shell/client/App.tsx`）：14 个就地整页面板（`settings`、`status`、`sessions`、`monitor`、`extensions`、`mcp`、`skills`、`plugins`、`agents`、`channels`、`channel-events`、`event-inbox`、`live`、`workspaces`），外加面向嵌入宿主的 `CustomSidebarPageKey`。
2. **`WebShellMainView`**（`packages/web-shell/client/hooks/useMobileComposerCollapse.ts`）：8 个主视图，除 `chat` 和 `split` 外包含 6 个整页视图（`cockpit`、`scheduledTasks`、`prWatches`、`workflows`、`goals`、`artifacts`）。
3. **`WebShellRightPanelItem`**（`packages/web-shell/client/customization.tsx`）：7 种右栏页签（`files`、`review`、`sideTask`、`terminal`、`webPreview`、`trajectory`、`changeOverview`）。
4. **`WebShellEnvironmentPanelItem`**（`packages/web-shell/client/customization.tsx`）：8 个环境信息面板分区。
5. **`WEB_SHELL_PAGES` / `WEB_SHELL_PAGE_PATHS`**（`packages/web-shell/client/utils/navigationUrl.ts` 与 `packages/cli/src/serve/web-shell-preauth.ts`）：前后端各自手工同步的 10 个 URL 路由页面。

由于主区面板的元数据在 `App.tsx` 与 `shadowDom.ts` 中被重复手写在多处分支里（`aria-label`、`panelTitle`、`panelHasOwnHeader`、`panelInitialFocusRef`、`sidebarPage`、`visibleNavigationPage`、URL 路由同步、`PLUGIN_SHADOW_PANELS`），每次新增面板都会在 31,891 行的 `App.tsx` 里制造合并冲突并埋下静默漂移风险。

`origin/main` 上已经存在一处真实漂移缺陷：`packages/web-shell/client/shadowDom.ts` 中的 `PLUGIN_SHADOW_PANELS` 列出了 `'channels'` 却遗漏了 `'channel-events'`。在「配置」与「运行日志」合并进 `ChannelsHubPage` 后，当宿主开启 `shadowDom: { plugins: true }` 时，在 Channels 内从配置（`channels`）切换到运行日志（`channel-events`）会让 `ShadowDomBoundary` 的 `enabled` 从 `true` 翻转为 `false`，导致 `ChannelsHubPage` 从 ShadowRoot 卸载并重挂载到 light DOM，同时丢失 CSS 隔离。

## 目标

1. 建立主区页面面板元数据的单一事实来源（`page-panel-registry.ts`），对 `BuiltinActivePanel` 与非 `chat`/`split` 的 `WebShellMainView` 页面提供编译期穷举约束。
2. 消除 `App.tsx` 与 `shadowDom.ts` 中的手工元数据判断链，在保持既有内置面板与嵌入宿主自定义面板行为一致的前提下净减少 `App.tsx` 行数。
3. 通过从统一注册表派生插件 Shadow DOM 判定并在单元测试中钉死同组一致性，修复 `channel-events` 的 Shadow DOM 漂移缺陷。
4. 明确分阶段、低冲突的演进路线（S1–S5）：主区单选页面与按会话持久化的右栏多页签各自成表，并为未来外部 Extension 的沙箱化面板留出安全边界。

## 非目标

- 不引入第三方前端路由框架；遵循 `web-shell-navigation-rail.md`，继续复用 `navigationUrl.ts`、`activePanel` 与 `mainView`。
- 不删除 `extensions`、`mcp`、`skills`、`agents` 作为独立 `BuiltinActivePanel` 值：它们是斜杠命令触发的就地面板，刻意保持侧栏选中 `home` 并保留 Home 会话列，与全宽 `plugins` 页语义不同。
- 不把 `'chat'`、`'split'` 或按会话管理的右栏多页签硬塞进主区单选页面注册表，避免强行统一生命周期不同的模型。
- 不向第三方 Extension 开放进程内 React `renderContent` 回调；`WebShellSidebarCustomItem.renderContent` 仅服务于受信任的编译期嵌入宿主。
- 不在 S1 中重写 `App.tsx` 的会话、输入框或分屏状态机，也不调整侧栏一级导航条目可见性（由左侧栏导航收敛路线单独负责）。

## 架构与设计决策

### 1. 两张聚焦注册表，而非一张“大一统万能表”

Web Shell 的面板天然分为两种不同生命周期：

- **主区页面面板**（`components/panels/page-panel-registry.ts`）：全局互斥的单选视图（`mount: 'inline' | 'main-view'`），共享 `titleKey`、URL slug、一级导航映射、头部所有权、初始焦点目标、Shadow DOM 隔离、Hub 分组与侧栏高亮语义。
- **右栏多页签**（`components/right-panel/`，与既有 `RightPanelShell.tsx` 配套，规划在 S4）：按会话/草稿隔离的多标签容器，关注空态支持、能力门与本地存储编解码。

两表分离避免了凑合字段，也与现有代码边界（`panel-item-defaults.ts`、`RightPanelShell.tsx`）保持一致。

### 2. 主区面板元数据契约（S1）

`packages/web-shell/client/components/panels/page-panel-registry.ts` 定义两张编译期穷举映射表：

- `INLINE_PAGE_PANELS: Readonly<Record<BuiltinActivePanel, InlinePagePanelMeta>>`（14 项）
- `MAIN_VIEW_PAGE_PANELS: Readonly<Record<MainViewPageId, MainViewPagePanelMeta>>`（6 项，`Exclude<WebShellMainView, 'chat' | 'split'>`）

每条 `InlinePagePanelMeta` 声明：

- `id`：规范的 `BuiltinActivePanel` 标识。
- `mount`：`'inline'`。
- `titleKey`：同时驱动 `aria-label` 与共享 `panelTitle` 标题栏的 i18n key。
- `urlPage?`：可直链访问时对应的 `WebShellPage` slug。
- `primaryNavItem?`：受一级导航控制的页面对应的 `WebShellSidebarPrimaryNavItem`。
- `ownHeader`：页面是否自带头部与返回控件（替代 `panelHasOwnHeader`）。
- `initialFocus?`：`'heading' | 'plugin-tab'`（省略表示依赖共享返回按钮或由页面自行管理焦点）。
- `shadowDom`：当 `shadowDom.plugins` 开启时是否用 `ShadowDomBoundary` 包裹主体（替代 `PLUGIN_SHADOW_PANELS`）。
- `sidebarHighlight?`：斜杠命令面板（`extensions`、`mcp`、`skills`、`agents`）设为 `'home'`，保持 Home 侧栏上下文。
- `hubGroup?`：共享同一挂载容器的面板（`channels`、`channel-events`）声明 `'channels'`，统一驱动共享挂载 key 与折叠态侧栏高亮。

每条 `MainViewPagePanelMeta` 声明 `id`、`mount: 'main-view'`、可选 `urlPage` 与可选 `primaryNavItem`。

基于两张表提供的派生查询函数：

- `getInlinePagePanel(panel)` / `getMainViewPagePanel(view)`（使用自有属性检查，安全处理 `null`、`CustomSidebarPageKey` 与原型链键名）
- `getPagePanelByUrlPage(page)`（覆盖全部 10 个 `WebShellPage` 的 O(1) 反向索引）
- `isShadowDomPagePanel(panel)`（由 `shadowDom.ts` 的 `isPluginShadowPanel` 直接转发）
- `isChannelsHubPanel(panel)` / `getInlinePanelMountKey(panel)`
- `resolveSidebarPageForInlinePanel(panel, { channelNavigationEnabled })`
- `getVisibleNavigationPage(activePanel, mainView)`

### 3. Hub 分组不变量与 Shadow DOM 修复

属于同一 `hubGroup` 的面板（当前为 `'channels'` 与 `'channel-events'`）共享同一个 keyed React 子树（`getInlinePanelMountKey(id) === 'channels'`），因此必须拥有一致的 `shadowDom` 配置（均为 `true`）。单元测试会显式钉死该不变量，防止切换 Hub Tab 时再次发生跨 Shadow DOM 边界卸载重挂载。

### 4. 分阶段演进计划（S1–S5）

| 切片   | 优先级 | 范围                                                                                                                                                                                                     | 状态                                 |
| ------ | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| **S1** | P0     | 单源 `page-panel-registry.ts` + 完整单测；改造 `shadowDom.ts` 与 `App.tsx` 中的手工元数据判断链；修复 `channel-events` Shadow DOM 漂移                                                                   | **已实现**                           |
| **S2** | P0     | 抽离 `InlinePanelHost.tsx`（可见性门控、焦点生命周期、共享头部/返回、`ShadowDomBoundary`、`CustomSidebarPageKey` + `ErrorBoundary`）与 `LiveSettingsPanel.tsx`；用编译期穷举 `switch` 取代 14 层嵌套三元 | **已实现**                           |
| **S3** | P1     | 新增跨包契约测试钉死 `WEB_SHELL_PAGES` 与 `packages/cli/src/serve/web-shell-preauth.ts`（`WEB_SHELL_PAGE_PATHS`）一致，并收拢 `App.tsx` URL 路由守卫                                                     | 规划中                               |
| **S4** | P1     | 在 `components/right-panel/` 下抽离 `right-panel-registry.ts`，与 `RightPanelShell` 对齐管理右栏页签元数据与持久化编解码                                                                                 | 规划中                               |
| **S5** | P2     | 在 `ExtensionConfig` 增加可选声明式 `panels`（仅 `surface: 'in-place' \| 'right-panel'`），严格复用现有 `McpApp` iframe 沙箱与 `postMessage` 桥                                                          | 规划中（待首个真实官方扩展需求触发） |

## 约束与风险

- **`App.tsx` 文件体积棘轮**：S1 必须在 `packages/web-shell/client/App.tsx` 上实现净减行。
- **行为等价性**：所有既有面板的 `aria-label`、头部/返回按钮显隐、初始焦点目标、侧栏选中态（含遗留 `channelNavigationEnabled` 兼容模式）以及 URL 同步必须与改前保持一致；唯一有意行为修正是在 `shadowDom.plugins` 开启时，`channel-events` 继续保持在 `ShadowDomBoundary` 内。
- **零循环依赖**：`page-panel-registry.ts` 对 `useMobileComposerCollapse`、`navigationUrl`、`WebShellSidebar` 全部采用 `import type`，与 `shadowDom.ts` 和 `App.tsx` 之间无运行时循环引用。
- **测试文件体积门禁**：新增的 App 级回归测试落入独立精简测试文件（`AppPanels.registry.test.tsx`），不向既有超大测试文件追加体积。

## 验证计划与验收标准（S1–S2）

1. **注册表契约测试（`page-panel-registry.test.ts`）**：
   - 校验 14 个 `INLINE_PAGE_PANELS` 与 6 个 `MAIN_VIEW_PAGE_PANELS` 的 key / `id` / `mount` 一致性。
   - 校验 `WEB_SHELL_PAGES`（全部 10 项）与注册表 `urlPage` 双向精确一一对应，且除 `settings` 外所有 URL 页面均声明对应的 `primaryNavItem`。
   - 校验每条 `titleKey` 在英文 i18n 字典中真实存在（`getTranslator('en-US')(key) !== key`）。
   - 校验同 `hubGroup` 面板具有一致的 `shadowDom` 与 `getInlinePanelMountKey`。
   - 逐项钉死全部 14 个内置面板的元数据（`titleKey`、`urlPage`、`primaryNavItem`、`ownHeader`、`initialFocus`、`shadowDom`、`sidebarHighlight`、`hubGroup`）与 6 个主视图页面（`urlPage`、`primaryNavItem`）。
   - 校验原型键名（`__proto__`、`toString`）、`CustomSidebarPageKey`、`null` 安全行为。
   - 完整矩阵覆盖 `resolveSidebarPageForInlinePanel` 与 `getVisibleNavigationPage`。
2. **内联宿主壳与 Live 设置测试（`InlinePanelHost.test.tsx`、`LiveSettingsPanel.test.tsx`）**：
   - 校验 `canRenderInlinePanel` 对 `status`、`settings`、`projectFeaturesAvailable` 与自定义面板的门控矩阵。
   - 校验共享头部/返回与 `ownHeader` 隐藏逻辑、`channels` ↔ `channel-events` 共享挂载保留、焦点恢复（含 `approvalOverlayActive` 延后恢复）及自定义面板焦点/关闭/`ErrorBoundary` 隔离。
   - 校验 `LiveSettingsPanel` 已支持分支渲染语音设置卡片并传入标题/插槽 ref、返回按钮显隐，以及加载/不可用/错误状态分支。
3. **Shadow DOM 回归测试（`shadowDom.test.ts` 与 `AppPanels.registry.test.tsx`）**：
   - `isPluginShadowPanel('channel-events')` 返回 `true`，与 `'channels'` 一致。
   - 在 `shadowDom: { plugins: true, portals: false }` 下，从 Channels 配置（`channels`）切到运行日志（`channel-events`）时，`ChannelsHubPage` 保持在同一个 ShadowRoot 内的同一 DOM 节点上不卸载、不逃逸到 light DOM；冷启动直访 `/channel-events` 同样渲染在 ShadowRoot 内，而 `/settings` 保持在 ShadowRoot 之外。
4. **回归与静态门禁**：
   - `packages/web-shell` 既有面板、导航、命令、自定义侧栏测试全部通过。
   - `packages/web-shell` 构建、类型检查、lint 以及仓库 TS 文件体积棘轮检查通过，且 `App.tsx` 为净减行。

## 待决问题

- S5（外部 Extension 面板）的 manifest schema、能力权限与按需激活事件留待首个真实官方扩展需要工作台级面板时再最终定稿，避免空转设计。
