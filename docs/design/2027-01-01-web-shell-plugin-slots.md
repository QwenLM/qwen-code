# Web Shell Plugin Slots Architecture

[English](2027-01-01-web-shell-plugin-slots.md) | [简体中文](2027-01-01-web-shell-plugin-slots.zh-CN.md)

- **Status:** Slices 1–4 implemented
- **Date:** 2027-01-01
- **Code baseline:** `origin/main` @ `9c5a55a88b47d`
- **Scope:** `packages/web-shell` (`client/plugins/` typed slot registry, `WebShellPlugin` lifecycle, slot-level `ErrorBoundary` isolation, `components/right-panel/right-panel-registry.ts` S4 tab metadata single source, `ExtensionWebUiSandbox` / `createExtensionWebUiPlugin` on `McpAppFrame`, and Slice 1–4 slot bindings across `App`, `ManagedAgentWebShell`, `WebShellTranscript`, `ToolGroup`, `AssistantMessage`, `ChatEditor`, `ArtifactPanel`, `ManagedRightPanel`, `WorkspaceFileBrowser`, `ArtifactsListPanel`, `WebShellSidebar`, `SessionRowMeta`, `SettingsMessage`, `UnifiedChangesPanel`, `GitDiffHunks`, `Markdown`, `PluginManagerPage`, and `ExtensionsManagerPage`), plus `packages/core` (`extension-web-ui.ts`), `packages/acp-protocol`, `packages/acp-bridge`, `packages/sdk-typescript`, and `packages/serve` (`GET /workspace/extensions/:name/web-ui/panels/:panelId`). Builds alongside [Web Shell Main Panel Registry Design](2026-12-18-web-shell-panel-registry.md) (S1–S2 implemented; S3–S5 aligned) and [Custom Sidebar Entries](web-shell-custom-sidebar.md).

## Problem Statement

`@qwen-code/web-shell` already offers a broad host customization API (`WebShellCustomization`, `WebShellSidebarOptions`, `WebShellSettingsOptions`), but nearly every UI extension hook is modeled as a **single-callback host prop** (`renderToolHeaderExtra`, `renderAssistantTurnFooter`, `renderComposerToolbarStart/End/Right`, `renderWelcomeHeader/Footer`). That model creates three scaling limits:

1. **No multi-contributor composition:** Two independent features or host modules cannot both attach an assistant turn footer badge, a tool inline annotation, a composer toolbar button, or a right-panel empty-state action without manually wrapping each other's callbacks.
2. **Hardcoded dispatch in monolithic files:** Adding a feature-specific tool view, inline badge, right-panel tab, or sidebar decoration pushes more branches into oversized modules (`App.tsx` ~33k lines, `WebShellSidebar.tsx` ~11.8k lines, `ArtifactPanel.tsx` ~5.7k lines, `ChatEditor.tsx` ~5.6k lines, `ToolGroup.tsx` ~3.0k lines).
3. **No shared isolation or lifecycle contract:** Single callbacks lack a uniform registration/disposal lifecycle, conflict detection when two modules claim the same exclusive seat, or per-entry render error isolation.

At the same time, Web Shell ships as an embeddable React 18/19 SDK (plus a lean `@qwen-code/web-shell/transcript` subpath used by static HTML exports) with scoped CSS and Shadow DOM constraints. Rewriting Web Shell onto a full microkernel runtime (such as Cordis) or evaluating untrusted third-party JS directly inside the host React tree would introduce unacceptable bundle weight, React-version coupling, and security risk.

## Goals

1. Introduce a lightweight, zero-dependency, strictly typed **`WebShellSlotRegistry`** supporting four composable slot primitives: `single`, `list`, `keyed`, and `chain`.
2. Provide a clean **`WebShellPlugin`** lifecycle (`{ id, setup(api) }`) with atomic rollback if `setup` throws, idempotent disposers, and fail-fast conflict detection (`WebShellSlotConflictError`) instead of silent overwrite.
3. Isolate every rendered slot entry behind the existing `ErrorBoundary` so a throwing plugin degrades to its built-in fallback (or `null` for additive slots) without taking down the message list, tool row, composer, or host page.
4. Keep `@qwen-code/web-shell/transcript` lean and maintain **100% backward compatibility** with every existing `WebShellCustomization` prop and DOM structure when no plugins are registered.
5. Wire every slot declared in Slice 1 to a real production render site (no dead switches) while staying strictly within the repository's TypeScript file-size ratchet limits.

## Non-Goals

- Do not replace React context, Vite bundling, or daemon/managed state management with a Cordis-style DI container.
- Do not introduce dynamic browser `eval` / `new Function` execution of untrusted third-party plugin code in the host React tree. Untrusted external extensions (`qwen-extension.json`) must remain isolated in the existing `McpApp` iframe sandbox (planned in Slice 4 / panel registry S5).
- Do not break or remove `WebShellCustomization` callbacks (`renderToolHeaderExtra`, `renderAssistantTurnFooter`, `renderComposerToolbar*`, `renderWelcomeHeader/Footer`).
- Do not duplicate `page-panel-registry.ts` (S1–S2) or jump ahead of `right-panel-registry.ts` (S4) in Slice 1; this layer complements them as the UI contribution primitive.

## Architecture and Design Decisions

### 1. Four Composable Slot Primitives (`slot-registry.ts`)

`WebShellSlotMap` is a TypeScript interface (augmentable by downstream consumers via `declare module '@qwen-code/web-shell'`) mapping each slot name to its kind (`single | list | keyed | chain`), props type, and optional key type:

| Kind     | Resolution Rule                                                                                                              | Conflict Semantics                                                                                  | Disposal Behavior                                     |
| -------- | ---------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `single` | Highest `priority` (default `0`) wins.                                                                                       | Registering a second entry at the **same `priority`** throws `WebShellSlotConflictError`.           | Restores the highest remaining lower-priority entry.  |
| `list`   | All entries render sorted ascending by `order` (default `0`), preserving insertion order on ties.                            | Duplicate `id` (or blank `id`) throws `WebShellSlotConflictError`.                                  | Removes only that entry.                              |
| `keyed`  | Exact `Map` lookup by `key` (prototype-safe against `__proto__`/`toString`/`constructor`). Highest `priority` per key wins.  | Duplicate `(slot, key, priority)` (or blank `key`) throws `WebShellSlotConflictError`.              | Restores any lower-priority entry for the same `key`. |
| `chain`  | Sorted descending by `priority` (default `0`), insertion order on ties. First entry whose `match?.(props) !== false` claims. | Duplicate `id` (or blank `id`) throws `WebShellSlotConflictError`. Throwing predicates are skipped. | Removes entry so lower-priority fallbacks can match.  |

Subscriptions are **per-slot** (`subscribeSlot(name, listener)`) with cached immutable snapshot references so `useSyncExternalStore` only re-renders subscribers of the modified slot. When a slot is empty, components skip extra wrapper DOM so existing rendering and snapshot tests remain byte-identical.

### 2. Plugin Lifecycle and React 18/19 StrictMode Safety (`WebShellSlotProvider.tsx`)

- **`registry.use(plugin)`** validates non-blank, unique active `plugin.id`, passes a plugin-scoped `WebShellPluginApi`, tracks every registration made during `setup(api)` plus any returned cleanup callback, and rolls back all partial registrations atomically if `setup(api)` throws.
- **`WebShellSlotProvider`** supports four integration patterns:
  1. **Ancestor passthrough:** When neither `registry` nor `plugins` is passed, inherits the nearest ancestor `WebShellSlotProvider` (falling back to a frozen empty singleton `EMPTY_WEB_SHELL_SLOT_REGISTRY`).
  2. **Declarative `plugins` prop:** `<WebShell plugins={[...]} />` reuses a single local registry and shallow-stabilizes the `plugins` array (so inline literals like `plugins={[myPlugin]}` do not tear down plugins across parent re-renders), mounting `plugins` in `useLayoutEffect` (before browser paint, guaranteeing zero leaked `setup()` calls under React 18/19 StrictMode and clean disposal on unmount/change); during static SSR (`typeof window === 'undefined'`), it populates synchronously so static `WebShellTranscript` HTML export still renders plugin slots. Per-plugin `setup` failures are isolated and logged so one faulty plugin never blocks sibling plugins or white-screens the shell.
  3. **Imperative `slotRegistry` prop:** `<WebShell slotRegistry={registry} />` binds a host-managed registry created via `createWebShellSlotRegistry()`, enabling live registration/disposal at runtime with automatic React re-renders.
  4. **Combined `slotRegistry` + `plugins`:** Mounts the declarative `plugins` onto the supplied `registry` inside `useLayoutEffect` and disposes only those provider-owned handles on unmount/change.

### 3. Slot-Level Error Isolation

Every slot render wrapper reuses `packages/web-shell/client/components/ErrorBoundary.tsx`:

- `tool.view` (`keyed`): error fallback invokes `renderDefault()` so the built-in tool card still renders.
- `markdown.fence` (`keyed`): error fallback invokes `renderDefault()` so the legacy `markdown.renderCodeBlock` or default `<CodeBlock>` still renders.
- `right-panel.tab` (`keyed`): error fallback renders an accessible alert panel with a close-tab action so a crashing plugin tab never breaks sibling built-in tabs.
- `tool.header.extra` (`chain`): error fallback degrades to legacy `renderToolHeaderExtra` and then `DefaultToolHeaderExtra`.
- `welcome.header` / `welcome.footer` (`single`): error fallback degrades to legacy `renderWelcomeHeader`/`renderWelcomeFooter` and then `<WelcomeHeader />` / `null`.
- Additive `list` slots (`tool.annotation`, `assistant.turn.footer`, `composer.toolbar.*`, `right-panel.empty.action`, `right-panel.menu.item`, `file.actions`, `artifact.actions`, `sidebar.session.row.*`, `sidebar.session.menu.item`, `settings.section`, `changes.lens`, `changes.diff.line.annotation`, `plugins.tab.trigger`, `plugins.extension.detail.section`): each entry has its own `ErrorBoundary` falling back to `null`, so a crashing sibling never affects healthy siblings or surrounding chrome.

### 4. Built-In Slot Catalog (Slices 1–4, All Wired to Production Render Sites)

| Slot Name                          | Kind     | Render Site                                                                                | Backward Compatibility & Multi-Surface Behavior                                                                |
| ---------------------------------- | -------- | ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| `welcome.header`                   | `single` | `App.tsx`, `ManagedSessionsPage.tsx`, `WorkspaceBindingCreator.tsx` via `WelcomeSlots.tsx` | Slot overrides `renderWelcomeHeader`; absent/error falls back to legacy → built-in.                            |
| `welcome.footer`                   | `single` | `App.tsx`, `ManagedSessionsPage.tsx`, `WorkspaceBindingCreator.tsx` via `WelcomeSlots.tsx` | Slot overrides `renderWelcomeFooter`; absent/error falls back to legacy → `null`.                              |
| `tool.view`                        | `keyed`  | `ToolGroup.tsx` (`ToolLine`) via `ToolSlots.tsx`                                           | Keyed by `tool.toolName`; receives `renderDefault` to replace or wrap default row.                             |
| `tool.header.extra`                | `chain`  | `ToolGroup.tsx` (`ToolHeaderExtra`) via `ToolSlots.tsx`                                    | First matching entry wins; falls back to `renderToolHeaderExtra` → default header.                             |
| `tool.annotation`                  | `list`   | `ToolGroup.tsx` (`ToolLine` summary row) via `ToolSlots.tsx`                               | Additive inline annotations after header extra; renders nothing when empty.                                    |
| `assistant.turn.footer`            | `list`   | `AssistantMessage.tsx` via `MessageSlots.tsx`                                              | Composes alongside `renderAssistantTurnFooter` inside `.customFooter`.                                         |
| `composer.toolbar.start`           | `list`   | `ChatEditor.tsx` via `ComposerSlots.tsx`                                                   | Composes alongside `renderComposerToolbarStart`; triggers layout measurement update.                           |
| `composer.toolbar.end`             | `list`   | `ChatEditor.tsx` via `ComposerSlots.tsx`                                                   | Composes alongside `renderComposerToolbarEnd`; triggers layout measurement update.                             |
| `composer.toolbar.right`           | `list`   | `ChatEditor.tsx` via `ComposerSlots.tsx`                                                   | Composes alongside `renderComposerToolbarRight`; triggers layout measurement update.                           |
| `right-panel.tab`                  | `keyed`  | `ArtifactPanel.tsx` & `ManagedRightPanel.tsx` via `RightPanelSlots.tsx`                    | Ephemeral `plugin:<key>` tabs managed alongside built-ins without polluting saved tab state.                   |
| `right-panel.menu.item`            | `list`   | `ArtifactPanel.tsx` & `ManagedRightPanel.tsx` via `RightPanelShell` `+` menu               | Supplies `renderItem` (Radix `DropdownMenuItem`) + `openPluginTab` for keyboard-safe menus.                    |
| `right-panel.empty.action`         | `list`   | `ArtifactPanel.tsx` & `ManagedRightPanel.tsx` via `RightPanelSlots.tsx`                    | Appended as isolated `RightPanelEmptyAction` nodes with `openPluginTab` support.                               |
| `file.actions`                     | `list`   | `WorkspaceFileBrowser.tsx` (`file-browser`) & `ArtifactPanel.tsx` (`file-preview`)         | Single registration appears in both file browser toolbar and file preview action bar.                          |
| `artifact.actions`                 | `list`   | `ArtifactsListPanel.tsx` (`artifacts-list`) & `ArtifactPanel.tsx` (`artifact-detail`)      | Single registration appears as non-nested row action in list and in artifact detail bar.                       |
| `sidebar.session.row.leading`      | `list`   | `WebShellSidebar.tsx` via `SidebarSlots.tsx`                                               | Prepended before session title; renders nothing when empty.                                                    |
| `sidebar.session.row.trailing`     | `list`   | `SessionRowMeta.tsx` (wired from `WebShellSidebar.tsx`) via `SidebarSlots.tsx`             | Rendered inside trailing session meta before row actions; renders nothing when empty.                          |
| `sidebar.session.menu.item`        | `list`   | `WebShellSidebar.tsx` (`<SessionMenuContent>`) via `SidebarSlots.tsx`                      | Supplies `renderItem` (Radix `DropdownMenuItem`); reveals `...` button even when built-ins absent.             |
| `settings.section`                 | `list`   | `SettingsMessage.tsx` via `SettingsSlots.tsx`                                              | Appends plugin cards per active `categoryId` & `scope` inside an `empty:hidden` container.                     |
| `changes.lens`                     | `list`   | `UnifiedChangesPanel.tsx` via `ChangesSlots.tsx`                                           | Contributes filter/highlight lenses controlling `activeFilterPaths` (reset on scope switches).                 |
| `changes.diff.line.annotation`     | `list`   | `GitDiffHunks.tsx` via `ChangesSlots.tsx`                                                  | Attaches line-level annotations by `(path, oldLine, newLine, lineType)`; zero per-line DOM empty.              |
| `markdown.fence`                   | `keyed`  | `Markdown.tsx` (`MarkdownFencedCode`) via `MarkdownSlots.tsx`                              | Keyed by lowercase raw or resolved fence language; `renderDefault` supports HOC wrapping; SSR/transcript-safe. |
| `plugins.tab.trigger`              | `list`   | `PluginManagerPage.tsx` (`<TabsList>`) via `PluginManagerSlots.tsx`                        | Supplies `renderTrigger` (Radix `TabsTrigger`) for custom manager tabs (e.g., discovery/marketplace).          |
| `plugins.tab.panel`                | `keyed`  | `PluginManagerPage.tsx` (`<TabsContent>`) via `PluginManagerSlots.tsx`                     | Keyed by custom tab ID; isolated behind `ErrorBoundary` when a plugin tab is active.                           |
| `plugins.extension.detail.section` | `list`   | `ExtensionsManagerPage.tsx` (detail Overview tab) via `PluginManagerSlots.tsx`             | Appends host/feature cards per extension inside an `empty:hidden` container.                                   |

### 4.1 Right-Panel Tab Metadata Registry (`right-panel-registry.ts`, S4 Alignment)

`packages/web-shell/client/components/right-panel/right-panel-registry.ts` extracts compile-time-exhaustive metadata (`RIGHT_PANEL_TAB_SPECS`) for every built-in `ArtifactPanelTab['kind']` (`workspaceScoped`, `keepAlive`, `persistable`, `hidesTabIcon`, `usesArtifactIconChrome`), replacing scattered hardcoded checks in `ArtifactPanel.tsx`. Plugin tabs use the reserved `plugin:` ID namespace (`buildPluginRightPanelTabId`), reset automatically on session switches, yield focus whenever the host activates a built-in tab, and auto-prune if their keyed plugin registration is disposed.

### 4.2 External Extension `webUi` Manifest & Iframe Sandbox (Slice 4 / S5 Alignment)

- **Manifest & path containment (`packages/core/src/extension/extension-web-ui.ts`):** `qwen-extension.json` accepts an optional `webUi` block (`detailMarkdown?: string`, `panels?: ExtensionWebUiPanelConfig[]`) with locale-resolved `title`/`description`. Validation runs in both `ExtensionManager` and `compiled-extension-catalog.ts`, enforcing lowercase slug IDs, at most 16 panels, allowed surfaces (`'right-panel' | 'extension-detail'`), `.md` / `.html` / `.htm` relative paths only, `isPathWithin` + `realpathSync.native` containment (accepting root filenames like `..notes.html` while rejecting `..` traversal, dangling symlinks, and symlinked ancestors), and `openSyncNoFollow`-backed bounded reads (512 KiB HTML, 128 KiB Markdown) without leaking host paths.
- **Workspace-scoped daemon route (`packages/serve/src/routes/workspace-extensions.ts`):** `GET /workspace/extensions/:name/web-ui/panels/:panelId` follows the exact same workspace-scoped runtime resolution (`resolve(req, res, false)` + `captureGenerationAssertion`) as `GET /workspace/extensions/:name/details`, never falling back to the primary runtime, and responds with `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`. Wire fields (`webUiPanelCount`, `webUiPanels`, `webUiDetailMarkdown`) are optional and omitted when absent so older daemons and the `packages/qwen` child (which does not yet declare `webUi` in upstream `packages/harness` `LoadedPlugin`) degrade cleanly.
- **Sandboxed rendering (`packages/web-shell/client/plugins/ExtensionWebUiSandbox.tsx`):** Every external extension panel renders strictly inside `McpAppFrame` with `host="local"`, `readyOnResourceSent` (revealing plain static HTML panels immediately after sandbox delivery while still honoring MCP Apps `ui/initialize` and `ui/notifications/size-changed` when implemented), and zero-domain CSP (`connectDomains: []`, `resourceDomains: []`, `frameDomains: []`, `baseUriDomains: []`). `ExtensionDetailWebUiSection` exposes `webUiDetailMarkdown` and `'extension-detail'` previews inside `ExtensionsManagerPage`, while `createExtensionWebUiPlugin` bridges `'right-panel'` panels onto Slice 2's `right-panel.tab` and `right-panel.menu.item` slots.

### 5. Bundle & Transcript Isolation

`slot-types.ts` uses exclusively `import type`. For the offline `/export html` renderer (`@qwen-code/web-shell/transcript` consumed by `@qwen-code/web-templates` under its strict byte budget), `vite.lib.config.ts` swaps `WebShellSlotProvider`, `ToolSlots`, `MessageSlots`, and `MarkdownSlots` to zero-overhead `.transcript-stub.tsx` passthroughs and `transcript.ts` exports plugin types only, keeping exported HTML runtime size unchanged. Hosts importing `WebShell` or `WebShellTranscript` from the package root `@qwen-code/web-shell` get the full live slot registry across all 24 slots.

### 6. Phased Roadmap (Slices 1–4)

| Slice       | Priority | Scope                                                                                                                                                                                     | Status          |
| ----------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| **Slice 1** | P0       | `WebShellSlotRegistry` (`single`/`list`/`keyed`/`chain`), `WebShellPlugin`, `WebShellSlotProvider`, ErrorBoundary isolation, and 10 production slots across Web Shell & Transcript.       | **Implemented** |
| **Slice 2** | P0       | `right-panel-registry.ts` (S4 metadata single source), `right-panel.tab` (`keyed`), `right-panel.menu.item` (`list`), and shared multi-surface `file.actions` / `artifact.actions` slots. | **Implemented** |
| **Slice 3** | P1       | Sidebar session-row decorations (`leading`/`trailing`), session menu items, settings sections, UnifiedChanges Diff lenses & line annotations, and `markdown.fence` HOC/replacement slot.  | **Implemented** |
| **Slice 4** | P2       | External `qwen-extension.json` declarative `webUi` manifest (aligned with panel-registry S5), rendered strictly inside `McpApp` iframe sandboxes, plus `PluginManagerPage` tabs.          | **Implemented** |

## Constraints and Risks

- **Oversized-file ratchet compliance:** Existing modules (`App.tsx`, `ChatEditor.tsx`, `ArtifactPanel.tsx`, `ToolGroup.tsx`) stay strictly below the `+30` net-line hard cap by delegating all slot rendering and subscription logic to sibling modules under `packages/web-shell/client/plugins/`.
- **Zero regressions for legacy hosts:** When no plugins are registered, DOM output and callback invocation arguments match prior behavior identically.
- **No dynamic code execution:** Trusted host plugins are standard compiled TypeScript/React modules passed via props or `createWebShellSlotRegistry()`. Untrusted extension UI remains deferred to Slice 4's sandboxed iframe bridge.

## Validation Plan and Acceptance Criteria (Slices 1–4)

1. **Registry & manifest contract tests (`slot-registry.test.ts`, `right-panel-registry.test.ts`, `extension-web-ui.test.ts`, `extension-status.web-ui.test.ts`):**
   - `single`: priority shadowing, equal-priority `WebShellSlotConflictError`, restoration on dispose, idempotent dispose.
   - `list`: ascending `order`, insertion-order tie-break, duplicate/blank `id` rejection.
   - `keyed`: exact key lookup, prototype-key safety (`__proto__`, `toString`, `constructor`), per-key priority shadowing and conflict error.
   - `chain`: descending `priority`, predicate filtering, throwing-predicate isolation, duplicate `id` rejection.
   - `use(plugin)`: unique `id`, atomic rollback on mid-setup throw, custom cleanup + registration detach on dispose.
   - Per-slot subscriber isolation and snapshot reference stability for `useSyncExternalStore`.
   - `right-panel-registry.ts`: exhaustive `RIGHT_PANEL_TAB_SPECS` flags (`workspaceScoped`, `keepAlive`, `persistable`, `hidesTabIcon`, `usesArtifactIconChrome`) and `plugin:` tab ID helpers.
   - `extension-web-ui.ts` & `extension-status.ts`: safe relative paths, `..`/absolute/symlink escape rejection, 512 KiB HTML cap, and zero-noise omission when an extension declares no `webUi`.
2. **Provider and isolation tests (`WebShellSlotProvider.test.tsx`):**
   - Pre-paint `useLayoutEffect` mount and inline-array stability for declarative `plugins`, React StrictMode double-effect survival, unmount cleanup, ancestor passthrough, imperative `registry` live updates, combined `registry + plugins`, faulty `setup()` isolation, and per-entry `ErrorBoundary` fallback behavior.
3. **Production integration tests (`SlotIntegration.test.tsx`, `Slice2Integration.test.tsx`, `Slice3Integration.test.tsx`, & `Slice4Integration.test.tsx`):**
   - End-to-end rendering across Slices 1–4: `ToolGroup`, `WebShellTranscript`/`AssistantMessage`, `ComposerSlots`, `WelcomeSlots`, `RightPanelShell` + `useRightPanelPluginExtensions`, multi-surface `file.actions` / `artifact.actions`, `SidebarSlots` + `SessionRowMeta` + Radix session menu, `SettingsSectionSlots`, `ChangesLensSlot` + `GitDiffHunks` line annotations, `Markdown` fence replacement / HOC wrapping / error fallback, `PluginManagerPage` custom tabs, `ExtensionDetailSectionsSlot`, `ExtensionDetailWebUiSection` inside `McpAppFrame`, and `createExtensionWebUiPlugin` right-panel bridge.
4. **Build and static gates:**
   - `npm run build` (across `core`, `acp-protocol`, `acp-bridge`, `sdk-typescript`, `serve`, and `web-shell` app/lib/transcript/`.d.ts`), `npm run typecheck`, `npm run lint`, `npm run format:check`, and `node scripts/ts-file-size-ratchet.mjs` all pass.

## Open Questions

- Slice 2 kept built-in right-panel tab state transitions and `localStorage` persistence untouched while exposing `right-panel-registry.ts` (S4) and ephemeral `plugin:` tabs; a future follow-up may optionally add declarative file-previewer (`keyed` by MIME/extension) slots if external previewers emerge.
- Follow-up: once `packages/qwen`'s upstream `LoadedPlugin` manifest schema supports declarative `webUi`, project `webUiPanelCount`/`webUiPanels` in `packages/qwen/src/acp/ext/workspace-extensions-status.ts` to match `packages/serve/src/routes/extension-status.ts`; until then, the optional fields degrade cleanly.
