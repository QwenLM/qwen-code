# `@qwen-code/web-shell` 自定义左侧边栏入口与主视图承载

[English](web-shell-custom-sidebar.md) | [简体中文](web-shell-custom-sidebar.zh-CN.md)

**状态：已实现 · 2026-12-02**

## 1. 问题与目标

### 背景

使用 `@qwen-code/web-shell` 的嵌入方宿主常常需要在官方左侧边栏旁挂载业务工作台或导航动作（例如 [Issue #18159](https://github.com/QwenLM/qwen-code/issues/18159) 中讨论的 BI 报表工作台或任务看板）。

此前，`WebShellProps.sidebar` 仅支持 `primaryNav.items` / `footer.items`（封闭的内置条目白名单）以及 `primaryNav.render` / `footer.render`（仅挂载在首页会话栏内部的自由插槽）。宿主无法做到：

1. 将结构化入口放入 56px 一级图标栏，或放入一级栏底部的「更多」弹窗中与「会话总览」同级展示；
2. 在保持官方左侧边栏常驻可交互的前提下，将右侧主内容区切换为自定义工作台视图。

### 目标

- 为 `@qwen-code/web-shell` 的 `sidebar.primaryNav.customItems` 与 `sidebar.footer.customItems` 提供一等的结构化自定义入口能力。
- 支持自定义入口作为纯动作/宿主自管入口（`onClick` + 可选受控 `active`），或直接在 Web Shell 主内容区渲染完整自定义页面（`renderContent`）并保持左侧栏可见。
- 未配置 `customItems` 时，100% 保持既有默认行为不变。

### 非目标

- `qwen serve` 独立版的声明式配置（如 `settings.json` 或外部 iframe URL）不在本次改动范围内，后续可在另一 PR 中直接复用本组件 API 实现。
- 不将自定义侧栏页面加入 `WEB_SHELL_PAGES` URL 路由；自定义主视图与 `sessions`、`status`、`workspaces` 一样为内存态视图。
- 本次不支持调整内置侧栏条目顺序或整体替换左侧边栏。

## 2. API 契约

由 `@qwen-code/web-shell`（`packages/web-shell/client/index.tsx` 与 `packages/web-shell/client/components/sidebar/WebShellSidebar.tsx`）导出：

```ts
export interface WebShellSidebarCustomPageContext {
  /** 关闭当前自定义页面并返回聊天视图。 */
  close: () => void;
}

export interface WebShellSidebarCustomItem {
  /** 自定义导航项的稳定唯一标识。 */
  id: string;
  /** 展示名称，用于按钮文案、悬浮提示、aria-label 与主面板 region 标签。 */
  label: string;
  /** 在侧边栏入口内渲染的图标节点。 */
  icon: ReactNode;
  /**
   * 在 Web Shell 主内容区渲染自定义全屏工作台视图，同时保留左侧边栏。
   * 切换到首页、会话或其他内置页面时会自动退出自定义页面。
   */
  renderContent?: (context: WebShellSidebarCustomPageContext) => ReactNode;
  /**
   * 可选点击回调。未提供 `renderContent` 时用于动作或宿主自管导航；
   * 提供 `renderContent` 时在选中切入页面时也会触发。
   */
  onClick?: () => void;
  /**
   * 未提供 `renderContent` 时的受控激活态。
   * 提供 `renderContent` 时忽略该字段（由 Web Shell 自动管理激活态）。
   */
  active?: boolean;
  /** 禁用该侧边栏入口的交互。 */
  disabled?: boolean;
}
```

`WebShellSidebarPrimaryNavOptions` 与 `WebShellSidebarFooterOptions` 分别新增：

- `customItems?: readonly WebShellSidebarCustomItem[]`

既有的 `items` 与 `render` 选项保持完全兼容不变。

## 3. 布局与交互设计

### 3.1 自动双栏（Rail）与单栏布局

与 [精简嵌入式 WebShell 导航](webshell-minimal-navigation.zh-CN.md) 保持一致：

- **一级导航（`primaryNav.customItems`）**：规范化后非空即自动启用 `sidebarRailEnabled`（56px 一级图标栏 + 可收起的 300px 首页栏）。条目渲染在 `.primaryNav` 内置一级入口之后。双栏模式下省略原生 `title`，由一级栏既有的 `navigationHint` 悬浮提示读取 `aria-label` 统一展示。
- **底部 /「更多」菜单（`footer.customItems`）**：仅配置该项**不会**单独触发双栏布局。
  - 单栏模式下，条目直接内联渲染在 `.footerActions` 中，位于 `localFiles`、`desktopRelay` 与 `collapse` 之前。
  - 双栏模式下，只要 `footer.customItems` 非空（即使 `footer.items` 仅包含 `['collapse']`），一级栏底部也会显示「更多 (`...`)」按钮，并将这些自定义条目渲染在「更多」弹窗中，与内置底部操作同级。

### 3.2 规范化与去重

`normalizeCustomSidebarItems` 会对 `item.id` 执行 `trim()`、过滤空 ID，并在 ID 重复时保留首次出现的条目。`App` 汇总 `primaryNav.customItems` 与 `footer.customItems` 时，若同一个 ID 同时出现在两处，以 `primaryNav` 优先。

### 3.3 主内容区视图承载（`renderContent`）

- 点击带有 `renderContent` 的自定义项时，将 `activePanel` 设为 `custom:<id>`，调用 `showChat()`（退出分屏等覆盖视图），自动收起移动端抽屉与「更多」弹窗，并在对应按钮上设置 `aria-current="page"`。
- `App` 在 `panelHost` 中通过弹性容器（`.customPanelBody`，带 `data-web-shell-custom-panel={item.id}`）渲染 `item.renderContent({ close: returnToChat })`，默认不额外叠加内置返回标题栏，把完整主画布交由自定义工作台控制。
- **无项目特性 / 断连兼容**：与依赖项目能力的内置面板不同，激活中的自定义面板不受 `!projectFeaturesAvailable` 自动清零逻辑影响，确保未启用项目能力的嵌入宿主也能正常使用自定义视图。
- **错误隔离**：`renderContent` 外层使用 `ErrorBoundary`（`resetKeys={[item.id, item.renderContent]}`）配合 `RootErrorFallback`，自定义页面抛错时仅局部降级，不会导致侧边栏或整页白屏。
- **返回聊天**：在侧边栏外按 `Escape`、点击首页、打开会话、切换到其他内置面板、调用 `context.close()`，或宿主动态移除当前激活的自定义项（或移除其 `renderContent`），都会平滑退出并返回聊天视图。
- **URL 导航共存**：若启用了 `urlNavigation`，用户从带 URL 路由的内置页（如 `/plugins`）切到自定义面板时，`App` 会在 `reconcilePage(undefined)` 期间保留该自定义面板，避免路由对齐误将 `activePanel` 清空。
- **焦点管理**：打开自定义面板时焦点移入 `.customPanelBody`（`tabIndex={-1}`）；关闭面板且无待处理审批浮层时，焦点自动回到聊天输入框。

## 4. 风险与约束

- 带 `renderContent` 的自定义条目直接渲染在宿主文档树中（不包裹 `ShadowDomBoundary`），便于宿主组件共享 React 上下文与样式体系。
- 纯动作项（未提供 `renderContent`）不会切换 `activePanel`，由调用方通过 `active` 属性控制 `aria-current="page"`。

## 5. 验证计划与验收标准

### 验证计划

- 在 `packages/web-shell/client/components/sidebar/WebShellSidebar.custom-items.test.tsx` 中补充组件级单元测试。
- 在 `packages/web-shell/client/App.custom-sidebar.test.tsx` 中补充 `App` 级集成测试。
- 执行包构建（`npm run build --workspace=@qwen-code/web-shell`）、类型检查（`npm run typecheck`）及变更文件的 lint/格式化校验。

### 验收标准

- 配置 `primaryNav.customItems` 可自动启用双栏布局，渲染带 `aria-label`、悬浮提示与 `aria-current="page"` 的一级图标按钮，并正确触发 `onSelectCustomItem` / `onClick`。
- 仅配置 `footer.customItems` 时保持单栏内联底部按钮；双栏模式下即使 `footer.items` 仅含 `'collapse'` 也会展示「更多」按钮并将自定义项渲染在「更多」弹窗中。
- 带 `renderContent` 的自定义项在保留左侧边栏的前提下挂载到主内容区，在 `projectFeaturesAvailable === false` 时仍可用，能通过 `ErrorBoundary` 隔离渲染异常，并可通过 `context.close()`、`Escape`、首页/会话切换或动态移除条目回到聊天页。
- 纯动作项会触发 `onClick`、响应 `active` 与 `disabled`，且不会关闭当前聊天区。
