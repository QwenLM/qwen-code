# Custom Left Sidebar Entries and Main-Area Views for `@qwen-code/web-shell`

[English](web-shell-custom-sidebar.md) | [简体中文](web-shell-custom-sidebar.zh-CN.md)

**Status: Implemented · 2026-12-02**

## 1. Problem & Goals

### Background

Embedded hosts using `@qwen-code/web-shell` often need to expose domain-specific workbenches or navigation actions alongside Qwen's built-in left sidebar (for example, a BI reporting workspace or task dashboard discussed in [Issue #18159](https://github.com/QwenLM/qwen-code/issues/18159)).

Previously, `WebShellProps.sidebar` supported `primaryNav.items` / `footer.items` (closed allowlists of built-in identifiers) and `primaryNav.render` / `footer.render` (arbitrary slots mounted only inside the Home session column). Hosts had no way to:

1. Add structured entries into the 56px primary navigation rail or the rail's **More** popover alongside built-in entries such as Session Overview.
2. Render a custom workbench inside Web Shell's main content area while keeping the left sidebar mounted and interactive.

### Goals

- Add first-class structured custom item support to `sidebar.primaryNav.customItems` and `sidebar.footer.customItems` in `@qwen-code/web-shell`.
- Allow custom entries to either trigger host actions (`onClick` + optional controlled `active`) or host a full-pane view inside Web Shell's main area (`renderContent`) while keeping the left sidebar visible.
- Preserve 100% existing behavior when `customItems` is omitted.

### Non-Goals

- Standalone `qwen serve` declarative configuration (e.g., `settings.json` / external iframe URLs) is out of scope for this change and can build on top of this component API in a separate PR.
- No URL routing (`WEB_SHELL_PAGES`) entries for custom sidebar items; custom main-area views are in-memory views like `sessions`, `status`, and `workspaces`.
- No reordering of built-in sidebar items or full sidebar replacement in this change.

## 2. API Contract

Exported from `@qwen-code/web-shell` (`packages/web-shell/client/index.tsx` and `packages/web-shell/client/components/sidebar/WebShellSidebar.tsx`):

```ts
export interface WebShellSidebarCustomPageContext {
  /** Close the custom page and return to the chat view. */
  close: () => void;
}

export interface WebShellSidebarCustomItem {
  /** Stable unique identifier for this custom navigation entry. */
  id: string;
  /** Display label used for button text, tooltip, aria-label, and panel landmark. */
  label: string;
  /** Icon node rendered inside the sidebar entry. */
  icon: ReactNode;
  /**
   * Render custom full-pane content in the Web Shell main area while keeping
   * the left sidebar visible. Navigating to Home, a session, or another built-in
   * view leaves the custom page automatically.
   */
  renderContent?: (context: WebShellSidebarCustomPageContext) => ReactNode;
  /**
   * Optional click handler. Without `renderContent`, makes this an action or
   * host-managed navigation item. With `renderContent`, also called on selection.
   */
  onClick?: () => void;
  /**
   * Controlled active state for entries without `renderContent`.
   * Ignored when `renderContent` is provided (Web Shell manages active state).
   */
  active?: boolean;
  /** Disable interaction on this sidebar entry. */
  disabled?: boolean;
}
```

`WebShellSidebarPrimaryNavOptions` and `WebShellSidebarFooterOptions` each add:

- `customItems?: readonly WebShellSidebarCustomItem[]`

Existing `items` and `render` options remain unchanged.

## 3. Layout & Interaction Design

### 3.1 Automatic Rail vs. Single-Column Layout

Consistent with [Minimal embedded WebShell navigation](webshell-minimal-navigation.md):

- **Primary nav (`primaryNav.customItems`)**: non-empty normalized entries enable `sidebarRailEnabled` (56px icon rail + collapsible 300px Home column). Entries appear in `.primaryNav` after built-in primary entries. In rail layout, `title` is omitted so the rail's `navigationHint` tooltip renders cleanly from `aria-label`.
- **Footer / More (`footer.customItems`)**: does **not** by itself trigger rail layout.
  - In single-column mode, entries render inline inside `.footerActions` before `localFiles`, `desktopRelay`, and `collapse`.
  - In rail mode, `footer.customItems` (even when `footer.items` is only `['collapse']`) causes the rail footer's **More** (`...`) button to render and places those custom items inside the **More** popover alongside built-in footer actions.

### 3.2 Normalization & Deduplication

`normalizeCustomSidebarItems` trims `item.id`, skips blank IDs, and keeps the first occurrence of duplicate IDs. When an ID appears in both lists, the sidebar displays the primary entry and `App` uses that entry to resolve the active view.

### 3.3 Main-Area View Hosting (`renderContent`)

- Selecting a custom item with `renderContent` switches `activePanel` to `custom:<id>`, calls `showChat()` (closing overlays such as split view), closes the mobile drawer and **More** popover, and sets `aria-current="page"` on the matching entry.
- `App` renders `item.renderContent({ close: returnToChat })` inside `panelHost` with a dedicated scrollable flex container (`.customPanelBody`, `data-web-shell-custom-panel={item.id}`). The host provides its own header and padding when needed.
- **Projectless / disconnected tolerance**: unlike project-scoped built-in panels, an active custom panel is exempt from the `!projectFeaturesAvailable` panel-clearing effect so embedded hosts without project features can still use custom views.
- **Error isolation**: `renderContent` is wrapped in `ErrorBoundary` (keyed by `[item.id, item.renderContent]`) using `RootErrorFallback`, so a throw in host content degrades locally without crashing the sidebar or shell.
- **Returning to chat**: pressing `Escape` outside the sidebar, clicking Home, loading a session, switching to a built-in panel, calling `context.close()`, or dynamically removing the active custom item (or its `renderContent`) returns cleanly to chat.
- **URL navigation coexistence**: with `urlNavigation` enabled, selecting a custom panel from a built-in page such as `/plugins` immediately reconciles the URL to chat. The navigation update preserves the current custom selection for that revision. Closing the panel or visiting another URL supersedes the selection, including while workspace capabilities load.
- **Focus management**: opening a custom panel moves focus to `.customPanelBody` (`tabIndex={-1}`), and closing returns focus to chat when no approval overlay is active.

## 4. Risks & Constraints

- Custom items with `renderContent` render in the host document directly (not inside `ShadowDomBoundary`), so host components share the React tree and styling context cleanly.
- Built-in action-only items (`!renderContent`) leave `activePanel` untouched and rely on the caller's `active` prop for `aria-current="page"`.

## 5. Validation Plan & Acceptance Criteria

### Validation Plan

- Component unit tests in `packages/web-shell/client/components/sidebar/WebShellSidebar.custom-items.test.tsx`.
- App integration tests in `packages/web-shell/client/App.custom-sidebar.test.tsx`.
- Package build (`npm run build --workspace=@qwen-code/web-shell`), typecheck (`npm run typecheck`), and lint/format checks on changed files.

### Acceptance Criteria

- `primaryNav.customItems` enables the rail layout, renders accessible icon buttons with hover tooltips and `aria-current="page"`, and triggers `onSelectCustomItem` / `onClick`.
- `footer.customItems` stays single-column when no extra primary nav is present, renders inside the **More** popover when rail layout is active, and opens the **More** button even if `footer.items` only includes `'collapse'`.
- Items with `renderContent` mount inside the main area while keeping the left sidebar mounted, survive `projectFeaturesAvailable === false`, isolate render errors via `ErrorBoundary`, and return to chat via `context.close()`, `Escape`, Home/session navigation, or dynamic item removal.
- Action-only items invoke `onClick`, respect `active` and `disabled`, and do not dismiss chat.
