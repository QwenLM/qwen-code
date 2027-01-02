# Web Shell 插件化槽位架构设计

[English](2027-01-01-web-shell-plugin-slots.md) | [简体中文](2027-01-01-web-shell-plugin-slots.zh-CN.md)

- **状态：** Slices 1–4 已实现
- **日期：** 2027-01-01
- **代码基线：** `origin/main` @ `9c5a55a88b47d`
- **范围：** `packages/web-shell`（`client/plugins/` 强类型槽位注册表、`WebShellPlugin` 生命周期、槽位级 `ErrorBoundary` 隔离、`components/right-panel/right-panel-registry.ts` S4 右栏页签元数据单源、基于 `McpAppFrame` 的 `ExtensionWebUiSandbox` / `createExtensionWebUiPlugin`，以及 Slice 1–4 槽位在 `App`、`ManagedAgentWebShell`、`WebShellTranscript`、`ToolGroup`、`AssistantMessage`、`ChatEditor`、`ArtifactPanel`、`ManagedRightPanel`、`WorkspaceFileBrowser`、`ArtifactsListPanel`、`WebShellSidebar`、`SessionRowMeta`、`SettingsMessage`、`UnifiedChangesPanel`、`GitDiffHunks`、`Markdown`、`PluginManagerPage` 与 `ExtensionsManagerPage` 的接入），以及 `packages/core`（`extension-web-ui.ts`）、`packages/acp-protocol`、`packages/acp-bridge`、`packages/sdk-typescript` 与 `packages/serve`（`GET /workspace/extensions/:name/web-ui/panels/:panelId`）。本设计与 [Web Shell 主区面板注册表设计](2026-12-18-web-shell-panel-registry.zh-CN.md)（S1–S2 已实现，S3–S5 对齐）及 [自定义左侧边栏入口](web-shell-custom-sidebar.zh-CN.md) 协同演进。

## 问题陈述

`@qwen-code/web-shell` 已提供了丰富的宿主定制接口（`WebShellCustomization`、`WebShellSidebarOptions`、`WebShellSettingsOptions`），但几乎所有 UI 扩展点都是**单回调宿主 Props**（`renderToolHeaderExtra`、`renderAssistantTurnFooter`、`renderComposerToolbarStart/End/Right`、`renderWelcomeHeader/Footer`）。这种模型带来了三类演进瓶颈：

1. **不支持多贡献者组合**：两个独立业务模块或宿主插件无法同时向助手消息尾部、工具行内批注、输入框工具栏或右侧栏空态动作追加内容，只能手工互相包裹回调。
2. **巨型聚合文件持续膨胀**：每次新增专用工具卡片、行内徽标、右侧栏页签或侧栏装饰，都要往既有超大文件里继续硬编码分支（`App.tsx` 约 3.3 万行、`WebShellSidebar.tsx` 约 1.18 万行、`ArtifactPanel.tsx` 约 5,700 行、`ChatEditor.tsx` 约 5,600 行、`ToolGroup.tsx` 约 3,000 行）。
3. **缺少统一的生命周期与故障隔离契约**：裸回调没有标准的注册/卸载清理语义、同优先级冲突检测，也缺少单条目级别的渲染崩溃隔离。

与此同时，Web Shell 是面向外部嵌入方的 React 18/19 SDK（并带有供静态 HTML 导出使用的精简 `@qwen-code/web-shell/transcript` 子入口），同时需要遵守作用域 CSS 与 Shadow DOM 边界。将整套 Web Shell 迁移到 Cordis 等微内核运行时，或在宿主 React 树中动态执行非信任第三方 JS，都会带来过高的包体、React 版本耦合与安全风险。

## 目标

1. 引入零外部依赖、纯 TypeScript 强类型的 **`WebShellSlotRegistry`**，提供 `single`、`list`、`keyed`、`chain` 四种可组合槽位原语。
2. 提供清晰的 **`WebShellPlugin`** 生命周期（`{ id, setup(api) }`），支持 `setup` 异常原子回滚、幂等 `disposer` 卸载，以及同优先级/重复 ID 注册期快速失败（`WebShellSlotConflictError`），消除静默覆盖。
3. 每个渲染出来的槽位条目均复用既有 `ErrorBoundary` 做局部隔离，单个插件崩溃时优雅降级到内置 UI（或对追加式列表槽位降级为 `null`），不拖垮消息流、工具组、输入框或宿主页面。
4. 保持 `@qwen-code/web-shell/transcript` 子包精简，并在未注册插件时与既有 `WebShellCustomization` 回调和 DOM 结构保持 **100% 向后兼容**。
5. Slice 1 中声明的每一个槽位都必须接入真实的生产渲染位点（无死开关），且严格满足仓库 TypeScript 源文件体积棘轮门禁。

## 非目标

- 不引入 Cordis 风格的 DI 微内核替代 React Context、Vite 打包或现有 Daemon/Managed 状态管理。
- 不在宿主 React 树内提供面向非信任第三方插件的浏览器动态 `eval` / `new Function` 执行能力；外部非信任扩展（`qwen-extension.json`）的 UI 必须继续运行在既有 `McpApp` iframe 沙箱中（规划于 Slice 4 / 面板注册表 S5）。
- 不破坏或移除现有 `WebShellCustomization` 回调（`renderToolHeaderExtra`、`renderAssistantTurnFooter`、`renderComposerToolbar*`、`renderWelcomeHeader/Footer`）。
- 不在 Slice 1 中重复实现 `page-panel-registry.ts`（S1–S2）或越过 `right-panel-registry.ts`（S4）；本层作为通用 UI 贡献原语与它们互补。

## 架构与设计决策

### 1. 四种可组合槽位原语（`slot-registry.ts`）

`WebShellSlotMap` 为可由外部通过 `declare module '@qwen-code/web-shell'` 扩展的 TypeScript 接口，声明每个槽位的类型（`single | list | keyed | chain`）、Props 契约与可选 Key 类型：

| 类型     | 解析规则                                                                                                  | 冲突语义                                                                   | 卸载行为                             |
| -------- | --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------ |
| `single` | `priority` 最高者胜出（默认 `0`）。                                                                       | 同一槽位注册**相同 `priority`** 时立即抛 `WebShellSlotConflictError`。     | 自动恢复剩余次高优先级条目。         |
| `list`   | 全部条目按 `order` 升序渲染（默认 `0`），同 `order` 保持插入顺序。                                        | 重复或空白 `id` 抛 `WebShellSlotConflictError`。                           | 仅移除对应条目。                     |
| `keyed`  | 基于 `Map` 精确按键查找（对 `__proto__`/`toString`/`constructor` 原型键安全），同键内按 `priority` 竞争。 | 同一 `(slot, key, priority)` 或空白 `key` 抛 `WebShellSlotConflictError`。 | 自动恢复同键下较低优先级条目。       |
| `chain`  | 按 `priority` 降序遍历（默认 `0`），同优先级按插入顺序；首个 `match?.(props) !== false` 者认领。          | 重复或空白 `id` 抛 `WebShellSlotConflictError`；抛错的 `match` 自动跳过。  | 移除后由后续匹配项接管或回退默认项。 |

订阅粒度为**按槽位隔离**（`subscribeSlot(name, listener)`），并为每个槽位缓存不可变快照引用，使 `useSyncExternalStore` 仅重渲染受变更槽位影响的组件。当槽位为空时，不增加任何额外包装 DOM，确保既有渲染与快照测试完全等价。

### 2. 插件生命周期与 React 18/19 StrictMode 安全（`WebShellSlotProvider.tsx`）

- **`registry.use(plugin)`**：校验非空且唯一的活跃 `plugin.id`，注入绑定该插件的 `WebShellPluginApi`，记录 `setup(api)` 期间产生的所有注册与可选清理函数；若 `setup(api)` 中途抛错，自动回滚已产生的部分注册。
- **`WebShellSlotProvider`** 支持四种接入模式：
  1. **外层透传**：未传入 `registry` 和 `plugins` 时自动继承外层 `WebShellSlotProvider`（若无外层则使用冻结的空单例 `EMPTY_WEB_SHELL_SLOT_REGISTRY`）。
  2. **声明式 `plugins` 属性**：`<WebShell plugins={[...]} />` 复用单个本地注册表并对 `plugins` 数组做浅稳定化（确保父组件重渲染传入内联字面量 `plugins={[myPlugin]}` 时不反复卸载重装插件），在浏览器端通过 `useLayoutEffect` 于绘制前挂载 `plugins`（保证 React 18/19 StrictMode 下 `setup` 与 `cleanup` 严格对称、无渲染期副作用泄漏，并在卸载/变更时完整清理）；在无 `window` 的静态 SSR / HTML 导出场景下同步填充以保证 `WebShellTranscript` 导出可用。单个插件 `setup` 抛错会被独立捕获并记录日志，不影响兄弟插件与主壳渲染。
  3. **命令式 `slotRegistry` 属性**：`<WebShell slotRegistry={registry} />` 直接绑定宿主通过 `createWebShellSlotRegistry()` 创建的注册表，支持运行时动态注册/卸载并自动驱动 React 刷新。
  4. **组合使用 `slotRegistry` + `plugins`**：在 `useLayoutEffect` 中将声明式 `plugins` 挂载到传入的 `registry`，卸载或变更时只清理本 Provider 挂载的句柄。

### 3. 槽位级错误隔离

每个槽位渲染器均复用 `packages/web-shell/client/components/ErrorBoundary.tsx`：

- `tool.view`（`keyed`）：渲染出错时回退调用 `renderDefault()`，保障用户仍可看到默认工具卡片。
- `markdown.fence`（`keyed`）：渲染出错时回退调用 `renderDefault()`，继续展示既有 `markdown.renderCodeBlock` 或默认 `<CodeBlock>`。
- `right-panel.tab`（`keyed`）：渲染出错时呈现带“关闭页签”按钮的可访问降级提示，不拖垮同栏其他内置页签。
- `tool.header.extra`（`chain`）：出错时依次回退到既有 `renderToolHeaderExtra` 与 `DefaultToolHeaderExtra`。
- `welcome.header` / `welcome.footer`（`single`）：出错时回退到既有 `renderWelcomeHeader`/`renderWelcomeFooter`，再回退到 `<WelcomeHeader />` / `null`。
- 追加式 `list` 槽位（`tool.annotation`、`assistant.turn.footer`、`composer.toolbar.*`、`right-panel.empty.action`、`right-panel.menu.item`、`file.actions`、`artifact.actions`、`sidebar.session.row.*`、`sidebar.session.menu.item`、`settings.section`、`changes.lens`、`changes.diff.line.annotation`、`plugins.tab.trigger`、`plugins.extension.detail.section`）：每个条目独立包裹 `ErrorBoundary` 并降级为 `null`，单个条目异常不影响同槽位其他健康条目及外围界面。

### 4. 内置槽位清单（Slices 1–4，全部接入真实生产渲染点）

| 槽位名                             | 类型     | 生产渲染位点                                                                                   | 兼容性与多表面复用语义                                                                      |
| ---------------------------------- | -------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `welcome.header`                   | `single` | `App.tsx`、`ManagedSessionsPage.tsx`、`WorkspaceBindingCreator.tsx`（经由 `WelcomeSlots.tsx`） | 槽位优先于 `renderWelcomeHeader`；缺失或报错时回退既有回调 → 内置标题。                     |
| `welcome.footer`                   | `single` | `App.tsx`、`ManagedSessionsPage.tsx`、`WorkspaceBindingCreator.tsx`（经由 `WelcomeSlots.tsx`） | 槽位优先于 `renderWelcomeFooter`；缺失或报错时回退既有回调 → `null`。                       |
| `tool.view`                        | `keyed`  | `ToolGroup.tsx`（`ToolLine`，经由 `ToolSlots.tsx`）                                            | 按 `tool.toolName` 分派；传入 `renderDefault` 支持替换或包裹默认行。                        |
| `tool.header.extra`                | `chain`  | `ToolGroup.tsx`（`ToolHeaderExtra`，经由 `ToolSlots.tsx`）                                     | 首个匹配项胜出；未匹配或报错回退 `renderToolHeaderExtra` → 默认摘要。                       |
| `tool.annotation`                  | `list`   | `ToolGroup.tsx`（`ToolLine` 摘要行，经由 `ToolSlots.tsx`）                                     | 追加在工具头部摘要后的行内批注；空槽位不渲染任何节点。                                      |
| `assistant.turn.footer`            | `list`   | `AssistantMessage.tsx`（经由 `MessageSlots.tsx`）                                              | 与 `renderAssistantTurnFooter` 在 `.customFooter` 内自然组合。                              |
| `composer.toolbar.start`           | `list`   | `ChatEditor.tsx`（经由 `ComposerSlots.tsx`）                                                   | 与 `renderComposerToolbarStart` 组合，并触发工具栏宽度重新测量。                            |
| `composer.toolbar.end`             | `list`   | `ChatEditor.tsx`（经由 `ComposerSlots.tsx`）                                                   | 与 `renderComposerToolbarEnd` 组合，并触发工具栏宽度重新测量。                              |
| `composer.toolbar.right`           | `list`   | `ChatEditor.tsx`（经由 `ComposerSlots.tsx`）                                                   | 与 `renderComposerToolbarRight` 组合，并触发工具栏宽度重新测量。                            |
| `right-panel.tab`                  | `keyed`  | `ArtifactPanel.tsx` 与 `ManagedRightPanel.tsx`（经由 `RightPanelSlots.tsx`）                   | `plugin:<key>` 命名空间临时页签，与内置页签共存且不污染既有本地持久化结构。                 |
| `right-panel.menu.item`            | `list`   | `ArtifactPanel.tsx` 与 `ManagedRightPanel.tsx`（经由 `RightPanelShell` `+` 菜单）              | 提供 `renderItem`（封装 Radix `DropdownMenuItem`）与 `openPluginTab`，保障键盘可访问。      |
| `right-panel.empty.action`         | `list`   | `ArtifactPanel.tsx` 与 `ManagedRightPanel.tsx`（经由 `RightPanelSlots.tsx`）                   | 以隔离的 `RightPanelEmptyAction` 节点追加进空态，支持直接调用 `openPluginTab`。             |
| `file.actions`                     | `list`   | `WorkspaceFileBrowser.tsx`（`file-browser`）与 `ArtifactPanel.tsx`（`file-preview`）           | 一份注册同时生效于文件树预览工具栏与文件预览页签操作栏，无插件时零额外 DOM。                |
| `artifact.actions`                 | `list`   | `ArtifactsListPanel.tsx`（`artifacts-list`）与 `ArtifactPanel.tsx`（`artifact-detail`）        | 一份注册同时生效于产物列表行尾（与行按钮平级不嵌套）及产物详情操作栏。                      |
| `sidebar.session.row.leading`      | `list`   | `WebShellSidebar.tsx`（经由 `SidebarSlots.tsx`）                                               | 插入会话标题前的行首装饰位；空槽位零 DOM。                                                  |
| `sidebar.session.row.trailing`     | `list`   | `SessionRowMeta.tsx`（由 `WebShellSidebar.tsx` 透传，经由 `SidebarSlots.tsx`）                 | 插入会话行尾操作按钮前的装饰位；空槽位零 DOM。                                              |
| `sidebar.session.menu.item`        | `list`   | `WebShellSidebar.tsx`（`<SessionMenuContent>`，经由 `SidebarSlots.tsx`）                       | 提供 `renderItem`（Radix `DropdownMenuItem`），无内置菜单项时也会自动显示 `...` 入口。      |
| `settings.section`                 | `list`   | `SettingsMessage.tsx`（经由 `SettingsSlots.tsx`）                                              | 按当前 `categoryId` 与 `scope` 追加插件配置卡片，置于 `empty:hidden` 容器中不产生空隙。     |
| `changes.lens`                     | `list`   | `UnifiedChangesPanel.tsx`（经由 `ChangesSlots.tsx`）                                           | 贡献文件筛选/高亮透镜并控制 `activeFilterPaths`，切换变更范围时自动重置。                   |
| `changes.diff.line.annotation`     | `list`   | `GitDiffHunks.tsx`（经由 `ChangesSlots.tsx`）                                                  | 按 `(path, oldLine, newLine, lineType)` 在 Diff 行下挂载批注；无插件时每行零额外节点。      |
| `markdown.fence`                   | `keyed`  | `Markdown.tsx`（`MarkdownFencedCode`，经由 `MarkdownSlots.tsx`）                               | 按小写原始或解析语言分派，`renderDefault` 支持 HOC 包裹或全量替换，兼容 `transcript` 子包。 |
| `plugins.tab.trigger`              | `list`   | `PluginManagerPage.tsx`（`<TabsList>`，经由 `PluginManagerSlots.tsx`）                         | 提供 `renderTrigger`（封装 Radix `TabsTrigger`），挂载市场/发现等自定义管理页签。           |
| `plugins.tab.panel`                | `keyed`  | `PluginManagerPage.tsx`（`<TabsContent>`，经由 `PluginManagerSlots.tsx`）                      | 按自定义页签 ID 分派主体视图，受 `ErrorBoundary` 隔离。                                     |
| `plugins.extension.detail.section` | `list`   | `ExtensionsManagerPage.tsx`（扩展详情总览页，经由 `PluginManagerSlots.tsx`）                   | 在扩展详情页追加宿主/业务卡片，置于 `empty:hidden` 容器中。                                 |

### 4.1 右侧栏页签元数据单源注册表（`right-panel-registry.ts`，对齐 S4）

`packages/web-shell/client/components/right-panel/right-panel-registry.ts` 抽出编译期穷举的 `RIGHT_PANEL_TAB_SPECS`，集中声明所有内置 `ArtifactPanelTab['kind']` 的 `workspaceScoped`、`keepAlive`、`persistable`、`hidesTabIcon` 与 `usesArtifactIconChrome` 属性，取代 `ArtifactPanel.tsx` 中分散的手工条件判断。插件页签统一使用 `plugin:` 命名空间（`buildPluginRightPanelTabId`），切换会话时自动清空，宿主外部激活内置页签时自动让出焦点，并在对应 `right-panel.tab` 卸载后自动清理。

### 4.2 外部扩展声明式 `webUi` 清单与 iframe 沙箱（Slice 4 / 对齐 S5）

- **清单校验与路径边界（`packages/core/src/extension/extension-web-ui.ts`）**：`qwen-extension.json` 支持可选 `webUi` 字段（`detailMarkdown?: string`、`panels?: ExtensionWebUiPanelConfig[]`），`title`/`description` 支持多语言解析。`ExtensionManager` 与 `compiled-extension-catalog.ts` 双路径均强制执行校验：小写 slug ID、单扩展最多 16 个面板、仅允许 `'right-panel' | 'extension-detail'`、仅允许相对 `.md`/`.html`/`.htm` 路径，通过 `isPathWithin` 与 `realpathSync.native` 允许根目录 `..notes.html` 这类合法文件名同时阻断 `..` 穿越、悬空符号链接与祖先符号链接逃逸，并通过 `openSyncNoFollow` 做无路径泄漏的限流读取（HTML 512 KiB、Markdown 128 KiB）。
- **工作区作用域只读路由（`packages/serve/src/routes/workspace-extensions.ts`）**：`GET /workspace/extensions/:name/web-ui/panels/:panelId` 复用与 `GET /workspace/extensions/:name/details` 完全一致的工作区归属解析（`resolve(req, res, false)` + `captureGenerationAssertion`），绝不回退主运行时，响应加 `Cache-Control: no-store` 与 `X-Content-Type-Options: nosniff`。协议字段（`webUiPanelCount`、`webUiPanels`、`webUiDetailMarkdown`）全为可选且无声明时不输出，保证旧 daemon 与尚未在上游 `packages/harness` `LoadedPlugin` 中承载 `webUi` 的 `packages/qwen` 子进程优雅降级。
- **沙箱化渲染（`packages/web-shell/client/plugins/ExtensionWebUiSandbox.tsx`）**：所有外部扩展面板严格运行在既有 `McpAppFrame` 跨域 iframe 沙箱内（`host="local"` + 零外联域 CSP），并启用 `readyOnResourceSent`（普通静态 HTML 面板送达沙箱后即刻可见且不因缺少 MCP Apps 握手超时，同时兼容实现了 `ui/initialize` 与 `ui/notifications/size-changed` 的扩展面板）。`ExtensionDetailWebUiSection` 在 `ExtensionsManagerPage` 中渲染 `webUiDetailMarkdown` 与 `'extension-detail'` 预览，而 `createExtensionWebUiPlugin` 将 `'right-panel'` 面板直接桥接到 Slice 2 的 `right-panel.tab` 与 `right-panel.menu.item` 槽位。

### 5. 打包体积与 Transcript 子包隔离

`slot-types.ts` 仅含 `import type`。面向 `/export html` 离线导出且受 `@qwen-code/web-templates` 严格字节预算约束的 `@qwen-code/web-shell/transcript` 子包，在 `vite.lib.config.ts` 中将 `WebShellSlotProvider`、`ToolSlots`、`MessageSlots` 与 `MarkdownSlots` 替换为零开销 `.transcript-stub.tsx` 透传实现，且 `transcript.ts` 仅做纯类型导出，确保静态导出运行期体积零增长；从 `@qwen-code/web-shell` 根入口引入 `WebShell` 或 `WebShellTranscript` 的宿主仍完整享有全部 24 个槽位的动态插件能力。

### 6. 分阶段演进计划（Slices 1–4）

| 切片        | 优先级 | 范围                                                                                                                                                    | 状态       |
| ----------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| **Slice 1** | P0     | `WebShellSlotRegistry`（`single`/`list`/`keyed`/`chain`）、`WebShellPlugin`、`WebShellSlotProvider`、ErrorBoundary 隔离，以及 10 个生产槽位接入。       | **已实现** |
| **Slice 2** | P0     | `right-panel-registry.ts`（S4 元数据单源）、`right-panel.tab`（`keyed`）、`right-panel.menu.item`（`list`）及共享 `file.actions` / `artifact.actions`。 | **已实现** |
| **Slice 3** | P1     | 侧栏会话行装饰（`leading`/`trailing`）、会话菜单项、设置分区、UnifiedChanges Diff 透镜与行批注、`markdown.fence` 围栏块包裹与替换。                     | **已实现** |
| **Slice 4** | P2     | 外部 `qwen-extension.json` 声明式 `webUi` 清单（与面板注册表 S5 对齐），严格运行在 `McpApp` iframe 沙箱内，并开放 `PluginManagerPage` 页签槽位。        | **已实现** |

## 约束与风险

- **超大文件体积棘轮门禁**：所有槽位渲染与订阅逻辑集中在 `packages/web-shell/client/plugins/` 的独立兄弟模块中，确保 `App.tsx`、`ChatEditor.tsx`、`ArtifactPanel.tsx`、`ToolGroup.tsx` 净增行数严格低于 `+30` 硬上限。
- **既有宿主零回归**：未注册插件时，DOM 结构与既有回调参数保持完全一致。
- **无动态代码执行**：可信宿主插件为常规编译期 TS/React 模块，通过 Props 或 `createWebShellSlotRegistry()` 传入；非信任外部扩展 UI 明确留待 Slice 4 的 iframe 沙箱桥实现。

## 验证计划与验收标准（Slices 1–4）

1. **注册表与清单契约测试（`slot-registry.test.ts`、`right-panel-registry.test.ts`、`extension-web-ui.test.ts`、`extension-status.web-ui.test.ts`）**：
   - `single`：高优先级覆写、同优先级抛 `WebShellSlotConflictError`、卸载恢复次高优先级、幂等卸载。
   - `list`：按 `order` 升序排列、同 `order` 保持插入顺序、拒绝重复或空白 `id`。
   - `keyed`：精确键查找、原型键名（`__proto__`、`toString`、`constructor`）安全、同键优先级竞争与冲突抛错。
   - `chain`：按 `priority` 降序、谓词过滤、谓词抛错隔离跳过、拒绝重复 `id`。
   - `use(plugin)`：唯一 `id` 校验、`setup` 中途抛错原子回滚、卸载同时执行自定义清理与移除注册。
   - 按槽位隔离订阅通知，以及 `useSyncExternalStore` 快照引用稳定性。
   - `right-panel-registry.ts`：穷举校验 `RIGHT_PANEL_TAB_SPECS` 各项属性（`workspaceScoped`、`keepAlive`、`persistable`、`hidesTabIcon`、`usesArtifactIconChrome`）及 `plugin:` 页签 ID 编解码。
   - `extension-web-ui.ts` 与 `extension-status.ts`：安全相对路径、`..`/绝对路径/符号链接逃逸拦截、512 KiB HTML 上限，以及无 `webUi` 声明时的零噪声省略。
2. **Provider 与错误隔离测试（`WebShellSlotProvider.test.tsx`）**：
   - 声明式 `plugins` 的绘制前挂载与内联数组稳定性、React StrictMode 双执行存活、卸载清理、外层注册表透传、命令式 `registry` 动态响应、`registry + plugins` 组合模式、故障 `setup()` 隔离，以及条目级 `ErrorBoundary` 降级行为。
3. **生产组件集成测试（`SlotIntegration.test.tsx`、`Slice2Integration.test.tsx`、`Slice3Integration.test.tsx` 与 `Slice4Integration.test.tsx`）**：
   - 端到端覆盖 Slices 1–4 全部生产位点：`ToolGroup`、`WebShellTranscript`/`AssistantMessage`、`ComposerSlots`、`WelcomeSlots`、`RightPanelShell` + `useRightPanelPluginExtensions`、跨表面 `file.actions` / `artifact.actions`、`SidebarSlots` + `SessionRowMeta` + Radix 会话菜单、`SettingsSectionSlots`、`ChangesLensSlot` + `GitDiffHunks` 行级批注、`Markdown` 围栏块替换/HOC 包裹/降级、`PluginManagerPage` 自定义页签、`ExtensionDetailSectionsSlot`、`McpAppFrame` 内的 `ExtensionDetailWebUiSection` 与 `createExtensionWebUiPlugin` 右栏桥接。
4. **构建与静态门禁**：
   - `npm run build`（覆盖 `core`、`acp-protocol`、`acp-bridge`、`sdk-typescript`、`serve` 与 `web-shell` app/lib/transcript/`.d.ts`）、`npm run typecheck`、`npm run lint`、`npm run format:check` 与 `node scripts/ts-file-size-ratchet.mjs` 全部通过。

## 待决问题

- Slice 2 在不改动内置页签状态机与 `localStorage` 持久化格式的前提下落地了 `right-panel-registry.ts`（S4）与临时 `plugin:` 页签；如后续出现自定义文件预览器需求，可再按 MIME/扩展名增量扩展声明式预览器槽位。
- 后续跟进：待 `packages/qwen` 上游 `LoadedPlugin` 清单支持声明式 `webUi` 后，同步在 `packages/qwen/src/acp/ext/workspace-extensions-status.ts` 中投影 `webUiPanelCount`/`webUiPanels` 与 `packages/serve/src/routes/extension-status.ts` 对齐；在此之前，可选字段可安全优雅降级。
