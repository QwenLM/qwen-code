# Customizable Turn Artifact Card Actions

[English](2026-11-30-web-shell-artifact-card-actions.md) | [简体中文](2026-11-30-web-shell-artifact-card-actions.zh-CN.md)

## Problem Statement

Embedding hosts can already customize two aspects of turn-tail artifacts in `@qwen-code/web-shell`:

1. Visibility filtering via `filterArtifact`
2. Left-side artwork via `artifact.renderImage` (`WebShellArtifactCustomization`) and open interception via `onRightPanelOpen`

However, the right-side action area of each turn-tail `ArtifactCard` in `TurnOutputs` still renders a fixed set of buttons (`Download` when the workspace file is downloadable, plus `Open` / `Preview`). Hosts have no supported way to append domain-specific actions (such as share, export, or publish buttons), replace one or both built-in buttons while keeping built-in behaviors, or hide the action area for read-only/presentational artifacts.

## Current State

- `WebShellArtifactCustomization` in `packages/web-shell/client/customization.tsx` currently only exposes `renderImage?: ArtifactImageRenderer`.
- `ArtifactCard` in `packages/web-shell/client/components/artifacts/TurnOutputs.tsx` renders `<div className={styles.actions}>` with:
  - A workspace download `<button>` when `canDownloadArtifact(artifact)` is true and `workspaceActions` is available, backed by internal `downloading` state and `onError` reporting.
  - A primary action wrapped in `.openButtonWrapper` (`<a target="_blank">` for `externalUrl` link artifacts; `<button>` labeled `Preview` or `Open` otherwise), wired to `openArtifact` (which respects `onRightPanelOpen`) and `useExternalLinkOpener`.
- `TurnOutputs` is shared across the main chat, Split View panes, and nested sessions, as well as `WebShellTranscript`, via `WebShellCustomizationContext`.

## Goals

- Allow embedding hosts to customize the right-side action area of `ArtifactCard` in `TurnOutputs` across main chat, Split View, nested sessions, and `WebShellTranscript`.
- Support all three composition modes:
  1. Keep built-in actions and append/prepend/wrap custom controls (`defaultActions`).
  2. Compose individual built-in buttons independently (`defaultDownloadAction`, `defaultOpenAction`).
  3. Replace the UI completely while reusing built-in open/download handlers (`open`, `download`) and derived state flags.
- Support explicit hiding (`null` or `false`) cleanly without leaving an empty trailing grid column or gap.
- Keep `undefined` return values falling back to the built-in actions so partial per-artifact overrides are ergonomic and safe.
- Avoid introducing unnecessary re-renders or closure churn in `MessageList` / `TurnOutputs`.

## Scope Boundaries

- **In scope**: `ArtifactCard` rendered inside `TurnOutputs` at the tail of conversation turns.
- **Out of scope**:
  - File-change review cards and scheduled-task cards inside `TurnOutputs`.
  - Artifact lists inside `ArtifactPanel` or `EnvironmentPanel`.
  - Introducing runtime imports from `@qwen-code/web-shell/daemon-react-sdk` inside `TurnOutputs` (must preserve zero-daemon managed-host bundle compatibility).

## Proposed Solution

### 1. Public Types (`customization.tsx` & `index.tsx`)

Extend `WebShellArtifactCustomization` with `renderActions?: ArtifactActionsRenderer` and export `ArtifactActionsRenderInfo` and `ArtifactActionsRenderer` from `@qwen-code/web-shell`:

```ts
export interface ArtifactActionsRenderInfo {
  artifact: DaemonSessionArtifact;
  turnId: string;
  sourceSessionId?: string;
  workspaceCwd?: string;
  canOpen: boolean;
  openBlockedReason?: string;
  isPreview: boolean;
  externalUrl?: string;
  canDownload: boolean;
  isDownloading: boolean;
  open?: () => void;
  download?: () => Promise<void>;
  defaultDownloadAction: ReactNode | null;
  defaultOpenAction: ReactNode;
  defaultActions: ReactNode;
}

export type ArtifactActionsRenderer = (
  info: ArtifactActionsRenderInfo,
) => ReactNode | undefined;

export interface WebShellArtifactCustomization {
  renderImage?: ArtifactImageRenderer;
  renderActions?: ArtifactActionsRenderer;
}
```

### 2. Return Value Semantics

| Return value          | Meaning                          | DOM result                                                                                           |
| --------------------- | -------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `undefined`           | Do not override; keep default UI | Renders `.actions` with `defaultActions`                                                             |
| `null` or `false`     | Explicitly hide action area      | Omits `.actions`; applies `.artifactSummaryNoActions` (`grid-template-columns: 36px minmax(0, 1fr)`) |
| Any other `ReactNode` | Custom host content              | Renders `.actions` with the returned node                                                            |

### 3. Behavior & Layout Details

- **External URLs**: `defaultOpenAction` keeps rendering a native `<a target="_blank" rel="noopener noreferrer">` with `useExternalLinkOpener`. When a host builds its own button and calls `info.open?.()` on an `externalUrl` artifact, `handleOpen` uses `openExternalUrl(externalUrl)` inside the packaged desktop shell (surfacing failures via toast) or `window.open(externalUrl, '_blank', 'noopener,noreferrer')` in a plain browser.
- **Unavailable artifacts**: When a workspace artifact is unavailable (`!canOpenWorkspaceArtifact(artifact)`), `canOpen` is `false`, `open` is `undefined`, and `openBlockedReason` carries the localized reason string.
- **Wrapping & responsive behavior**: The action column takes up to 55% of the summary's available width. Buttons can wrap inside it while the title keeps its own space. At 420px and below, actions move below the title.
- **Collaboration with existing APIs**: `filterArtifact` runs before `ArtifactCard` renders; filtered-out artifacts never invoke `renderActions`. `onRightPanelOpen` and `hostOwnsArtifactPreview` continue to drive `isPreview`, `defaultOpenAction`, and `info.open()`.
- **Read-only transcripts**: `WebShellTranscript` accepts `turnArtifacts`, a map keyed by the ID of the transcript block that starts each turn. Its read-only mode can open external links. Hosts can provide custom actions for workspace or managed artifacts, which have no built-in panel in this viewer. Document mode ignores the supplied artifact map.

## Design Decisions and Rationale

1. **Extend `WebShellArtifactCustomization` instead of adding a new top-level prop**: Matches `artifact.renderImage`, keeps `WebShellProps` and `WebShellTranscriptProps` cohesive, and automatically propagates through `WebShellCustomizationContext` to main chat, Split View panes, nested sessions, and `WebShellTranscript`.
2. **Expose both `defaultActions` and individual `defaultDownloadAction` / `defaultOpenAction` nodes**: `defaultActions` covers simple prepend/append/wrap use cases; exposing `defaultDownloadAction` and `defaultOpenAction` lets hosts insert controls between the two buttons or replace only one button without re-implementing built-in icons, tooltips, disabled states, or anchor semantics.
3. **Distinguish `undefined` from `null` / `false`**: Unlike `renderImage` (where an icon slot is always present and `null` falls back), an action area can legitimately be hidden for read-only artifacts. Treating `undefined` as "no override" prevents accidental blank cards when hosts only handle specific `artifact.kind` values, while `null`/`false` provides a clean hide mechanism without a separate boolean option.

## Performance Design

- **Shallow-memoized `artifact` prop**: `App` and `WebShellTranscriptContent` wrap `artifact` with `useShallowMemo` before putting it into `WebShellCustomizationProvider`, so hosts passing inline `artifact={{ renderImage, renderActions }}` with stable callback references do not invalidate the context or re-render every `TurnOutputs` / `ArtifactCard` on unrelated parent renders.
- **Memoized `ArtifactCard` and stable callbacks**: `ArtifactCard` is wrapped in `React.memo`. `TurnOutputsComponent` shares a memoized open callback bound to the committed turn and workspace, and passes `workspaceActions` directly. Toggling sibling state (such as `showAllChanges` on the file-changes card) or downloading one artifact does not re-render or re-invoke `renderActions` on sibling `ArtifactCard` instances.
- **Memoized artifact filtering**: `TurnOutputsComponent` memoizes `filterArtifact` output with `useMemo([allArtifacts, filterArtifact, turnId, sourceSessionId])`.
- **Fast path when `renderActions` is omitted**: When `renderActions` is `undefined`, `ArtifactCard` skips constructing the `ArtifactActionsRenderInfo` object and callbacks for that render path.
- **Concurrent download guard**: `ArtifactCard` pairs `downloading` state with a synchronous `downloadingRef` guard so rapid double clicks via custom buttons cannot trigger duplicate downloads before React re-renders.

## Constraints and Risks

- Hosts must still keep the `renderActions` function reference reasonably stable (`useCallback` or module-level function); changing the function identity on every render will re-render mounted `ArtifactCard`s.
- Host-provided nodes inside `.actions` render inside Web Shell's DOM without Shadow DOM isolation on message cards; hosts should rely on their own scoped styling or Web Shell CSS variables (`--border`, `--foreground`, `--accent`).

## Validation Plan and Acceptance Criteria

### Validation Plan

- Unit & DOM tests in `packages/web-shell/client/components/artifacts/TurnOutputs.dom.test.tsx`:
  - Default behavior unchanged when `renderActions` is omitted.
  - Three-state returns (`undefined` fallback, `null`/`false` hide without `.actions` node and with `.artifactSummaryNoActions`).
  - Composition with `defaultActions`, `defaultDownloadAction` (`null` when not downloadable), and `defaultOpenAction` (ordering and partial replacement).
  - Full `ArtifactActionsRenderInfo` metadata (`turnId`, `sourceSessionId`, `workspaceCwd`, `isPreview` with/without `hostOwnsArtifactPreview`, `canOpen`, `openBlockedReason`, `externalUrl`, `canDownload`, `isDownloading`).
  - `open()` behavior for workspace/managed artifacts (`onOpenRequest`), browser external URLs (`window.open`), and desktop shell external URLs (`__TAURI__.core.invoke` + toast on failure).
  - `download()` behavior (`isDownloading` transitions, duplicate-click guard, `onError` propagation).
  - `filterArtifact` runs before `renderActions`.
  - Performance assertions: toggling `showAllChanges`, downloading a sibling artifact, and passing a fresh `artifact` wrapper object with a stable `renderActions` function do not trigger unnecessary `renderActions` invocations on unaffected cards.
- Render a read-only transcript with recorded artifacts, suspend a workspace transition before opening the visible card, move focus during a failed desktop open, and check the title width with multiple actions around the 420px breakpoint.
- Package typecheck, ESLint, Prettier, `npm run build`, and `build:managed-host` zero-daemon verification.

### Acceptance Criteria

- All new and existing `packages/web-shell` tests pass.
- `npm run build && npm run typecheck && npm run lint` succeed with zero errors.
- `build:managed-host` continues to succeed without daemon imports.
- Both English and Simplified Chinese design documents and `packages/web-shell/README.md` are complete and synchronized.
