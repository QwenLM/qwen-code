# Web Shell Declarative Overlay Stack and Escape Band Registry

[English](2026-12-17-web-shell-overlay-stack.md) | [简体中文](2026-12-17-web-shell-overlay-stack.zh-CN.md)

Status: Implemented (Slice S2)

## Problem

Escape handling and IME composition protection in Web Shell grew piecemeal across
components:

- `DialogShell` maintained a private module-level `shellStack` array solely for
  nested dialogs and installed its own per-instance `window` capture listener to
  mask IME-composing Escapes from Radix `DismissableLayer`.
- `App.tsx` maintained separate imperative branches in its global `window`
  `keydown` handler for fullscreen artifact panels and full-view `activePanel`
  pages, plus another duplicated `window` capture IME-masking `useEffect` for
  the floating artifact drawer.
- `usePreserveImeEscape` duplicated the same IME-masking `window` capture
  listener a third time for popovers (`BranchPickerPopover`, `WorkspaceSelector`,
  `ContextUsagePopover`, `GitModePopover`).
- Because there was no shared priority model across overlay kinds, cross-layer
  interactions relied on accidental listener registration order and DOM
  heuristics: a lower-band surface (such as a floating drawer or `DialogShell`)
  could steal Escape from a higher-band non-Radix overlay, an IME-masking
  listener using `{ once: true }` on `document` capture could be consumed by a
  re-entrant keydown or leaked when propagation stopped early, and `App.tsx`'s
  global handler kept growing inside an already oversized file.

## Goals

- Introduce a single, daemon-free `OverlayStack` module
  (`packages/web-shell/client/components/overlays/overlay-stack.ts`) defining
  deterministic Escape priority bands and LIFO ordering within each band.
- Consolidate the three duplicated IME Escape masking implementations into one
  ref-counted, leak-free `acquireImeEscapeMask()` primitive shared by
  `OverlayStack`, `DialogShell`, and `usePreserveImeEscape`.
- Migrate `DialogShell`, `usePreserveImeEscape`, the floating/fullscreen
  artifact panel (`drawer` band), and `activePanel` full-view panels (`page`
  band) in `App.tsx` onto the registry while shrinking `App.tsx` net line count.
- Preserve existing focus restoration (`modalRestoreFocusRef` /
  `previouslyFocused`), `useListboxKeyboard` top-shell arbitration, and chat
  two-press Escape turn cancellation once all overlays close.
- Keep `overlay-stack.ts` strictly free of daemon runtime imports so the
  `managed-host` bundle boundary stays intact.

## Non-goals

- Replacing Radix UI (`Dialog`, `Popover`, `DropdownMenu`) or `vaul` (`Drawer`)
  primitives with custom portals or focus traps.
- Migrating every popover, dropdown menu, mobile sidebar drawer, or managed-host
  surface in a single slice; those follow incrementally without breaking
  existing behavior.
- Changing user-facing visual layout, animations, or two-press Escape timing.

## Architecture & Layered Model

### Priority Bands

Overlays register into one of five ordered Escape bands (`ESCAPE_BANDS`), from
highest to lowest priority:

| Priority    | Band       | Typical Surfaces                                                    |
| ----------- | ---------- | ------------------------------------------------------------------- |
| 1 (highest) | `popup`    | Popovers, comboboxes, dropdown menus, slash/branch pickers          |
| 2           | `modal`    | `DialogShell` modals and confirmation dialogs                       |
| 3           | `drawer`   | Floating artifact drawer and fullscreen right panel                 |
| 4           | `page`     | Full-view `activePanel` surfaces (Settings, Overview, Status, etc.) |
| 5 (lowest)  | `fallback` | Lowest-priority global Escape consumers                             |

Within each band, entries follow strict LIFO order (most recently registered
entry sits on top). Re-registering an existing `id` promotes it to the top of
its target band and invalidates the previous unregister handle via a unique
per-registration `token`.

### Escape Dispatch & Fallthrough Semantics

`dispatchOverlayEscape(event)` resolves only the single topmost entry across
`ESCAPE_BANDS`:

1. Ignores events that are already `defaultPrevented`, have `key !== 'Escape'`,
   or match `isImeComposingEscape(event)` (`key === 'Escape' && (isComposing || keyCode === 229)`).
2. Looks up `top = getTopEntry()`. If empty, returns `false`.
3. If `top.dismissOnEscape === false`, returns `false` without falling through
   to lower layers.
4. If `top.onEscape` is omitted (externally managed by Radix/vaul), returns
   `false` without invoking `canHandleEscape` or falling through.
5. If `top.canHandleEscape?.(event)` returns `false` (for example, Escape
   originated in `[data-sidebar-shell]` or an editable input), returns `false`
   without calling `preventDefault()` or falling through.
6. Otherwise calls `event.preventDefault()`, invokes `top.onEscape(event)`, and
   returns `true`.

In `App.tsx`'s global `window` bubble `keydown` listener:

```ts
// Disarm an armed cancel when a Radix/vaul overlay already consumed Escape
// in document capture (defaultPrevented) or any overlay remains open.
if (
  e.key === 'Escape' &&
  !e.isComposing &&
  e.keyCode !== 229 &&
  !isWebTerminalTarget(e) &&
  (e.defaultPrevented || hasOpenOverlay()) &&
  escArmedActionRef.current !== null
) {
  resetEscapeState();
}

if (
  e.defaultPrevented ||
  e.isComposing ||
  e.keyCode === 229 ||
  isWebTerminalTarget(e)
)
  return;
if (e.key === 'Escape' && (dispatchOverlayEscape(e) || hasOpenOverlay())) {
  if (escArmedActionRef.current !== null) resetEscapeState();
  return;
}
```

- When any overlay is open, an unhandled/declined Escape on the top layer never
  falls through to lower bands or arms two-press chat turn cancellation.
- If a two-press cancel was previously armed before an overlay intercepted
  Escape, the armed state is cleared so closing an overlay cannot accidentally
  confirm turn cancellation on the very next Escape press.
- Once every overlay closes (`hasOpenOverlay() === false`), Escape reaches
  `decideEscapeIntent` cleanly for two-press cancel/clear.

### Declarative React Integration

- `useOverlayLayer(options)`:
  - Allocates a stable object `id` per hook instance when `id` is omitted.
  - Registers on `[active, band, resolvedId, stack]` and updates mutable
    properties (`dismissOnEscape`, `preserveImeEscape`, presence of
    `canHandleEscape`/`onEscape`) in place without losing LIFO position.
  - Uses stable wrapper refs delegating to `latestRef.current`, so inline
    callback churn never re-registers the layer and `band` transitions never
    poison subsequent option updates.
  - Safe under React 18 and React 19 `<StrictMode>` double mount/cleanup,
    conditional `active` toggles, and error-boundary unmounts.
- `useOverlayBandOpen(band?, stack?)`:
  - Subscribes via `useSyncExternalStore` using a primitive boolean getter
    `() => stack.hasOpenOverlay(band)` so unrelated band updates do not cause
    redundant rerenders.

### Coordination with Radix / vaul `DismissableLayer`

Radix `Dialog` (`DialogShell`) and `vaul` `Drawer` (`DrawerContent`) listen on
`document` capture via `@radix-ui/react-dismissable-layer`.

- `DialogShell` registers in band `'modal'` with `preserveImeEscape: true`,
  `dismissOnEscape: dismissible`, and an `onEscape` callback (present only while
  `dismissible`, closing through the latest `onCloseRef`) so a modal-band top
  can be dismissed when a later-mounted Radix layer delegates Escape upward.
  The shell's own Radix `onEscapeKeyDown` still owns normal top-layer dismiss;
  it records the handled event so a non-cancelable synthetic Escape cannot
  close twice through the window stack listener. While `dismissible` is false,
  both `dismissOnEscape` and `onEscape` stay off and Escape leaves the shell
  open.
- `isTopDialogShellId(shellId)` delegates to `isTopOverlay(shellId)` so both
  `DialogShell`'s `onEscapeKeyDown` and `useListboxKeyboard` yield whenever a
  higher `'popup'` or newer `'modal'` sits above the shell.
- In `DialogShell`'s `onEscapeKeyDown` and `App.tsx`'s `DrawerContent`
  `onEscapeKeyDown`:
  - `isImeComposingEscape(event)` explicitly calls `event.preventDefault()`
    before returning so Radix never falls through to `onDismiss()`.
  - When `!isTopOverlay(layerId)`, the handler calls
    `delegateOverlayEscape(event)` (which dispatches through
    `dispatchOverlayEscape(event)`). If delegation handled the event, it calls
    `event.preventDefault()`; if the higher layer is locked
    (`dismissOnEscape === false`) or declined via `canHandleEscape`, it also
    calls `event.preventDefault()` so a lower-band Radix/vaul layer cannot
    dismiss itself behind it. Only an externally managed top (dismissible,
    without `onEscape`) leaves the event to Radix's native dismissal.
- `DialogShell` preserves its mount-captured `modalRestoreFocusRef` /
  `previouslyFocused` focus restoration when the last `'modal'` closes, and
  refocuses the remaining top `[data-keyboard-scope]` panel when nested modals
  peel off.

## IME Escape Guard Contract

Radix and vaul check only `event.key === 'Escape'` in `document` capture without
inspecting `event.isComposing` or `event.keyCode === 229`. To prevent cancelling
an IME candidate window from dismissing an overlay or swallowing the native IME
cancel:

1. `acquireImeEscapeMask()` maintains a single module-level ref-counted
   `window` capture `keydown` listener (`activeImeMaskCount`). Multiple active
   overlays and `usePreserveImeEscape` callers share one listener; release
   handles are idempotent.
2. When `isImeComposingEscape(event)` fires at `window` capture:
   - Events dispatched directly on `window` (`event.target === event.currentTarget || event.target === window`)
     are skipped because they never traverse `document` capture; this also
     handles Proxy-wrapped `window` globals in jsdom.
   - Existing own `'key'` descriptors are inspected first: non-configurable own
     descriptors are left untouched (never throwing `TypeError`), and
     configurable own descriptors are captured for exact restoration.
   - `event.key` is temporarily defined as `'Process'` (`configurable: true`)
     for the `document` capture phase so Radix/vaul ignore the event.
   - A non-`once` capture listener is attached to the target's `ownerDocument`
     (falling back to `document`) after existing Radix listeners. It restores
     `event.key` only when `currentEvent === event`, so a re-entrant `keydown`
     cannot burn restoration for the outer event.
   - An idempotent `restore()` cleans up the `document` listener and restores
     `event.key`. `queueMicrotask(restore)` plus `flushFinishedImeRestores()`
     (checking `event.eventPhase === 0`) guarantee zero listener leaks and zero
     permanently mutated events even if an earlier listener calls
     `stopPropagation()` or `stopImmediatePropagation()`.

## Migration Scope

### Migrated in Slice S2

- `packages/web-shell/client/components/overlays/overlay-stack.ts` (new core
  registry, IME guard, React hooks)
- `packages/web-shell/client/components/dialogs/DialogShell.tsx` (replaced
  private `shellStack` and inline IME listener with `'modal'` registration,
  `isTopOverlay`, and `dispatchOverlayEscape` yield)
- `packages/web-shell/client/hooks/usePreserveImeEscape.ts` (thin wrapper over
  `acquireImeEscapeMask()`; preserves API for `BranchPickerPopover`,
  `WorkspaceSelector`, `ContextUsagePopover`, `GitModePopover`)
- `packages/web-shell/client/App.tsx`:
  - Floating artifact drawer & fullscreen right panel registered in `'drawer'`
    band (gated by `!managedMode`, Shadow DOM safe `composedPath()` target
    checks, and `isTopOverlay` guard in `DrawerContent.onEscapeKeyDown`).
  - Full-view `activePanel` registered in `'page'` band (Shadow DOM and
    `window`/`document` target safe `canHandleEscape`).
  - Global `window` Escape handler simplified to
    `dispatchOverlayEscape(e) || hasOpenOverlay()`, with a disarm guard for
    half-armed two-press cancel when Escape was already consumed
    (`defaultPrevented || hasOpenOverlay()`).

### Deferred to Follow-up Slices

- Mobile sidebar drawer (`App.tsx` capture listener + `mobileDrawerKeepsEscape`)
- Radix popovers/menus currently using `usePreserveImeEscape` or standalone
  `onEscapeKeyDown` (`BranchPickerPopover`, `WorkspaceSelector`,
  `ContextUsagePopover`, `GitModePopover`, `OutputLanguageCombobox`)
- Legacy standalone IME Escape masks in `SearchDialogShell`, `ChatEditor`, and
  `ManagedSurfaceDecisionsDialog` (not yet delegated to
  `acquireImeEscapeMask()`)
- `OverviewSideSessionPane` (`document` bubble listener)
- `waitingMinigameOpen` overlay & `[data-keyboard-scope]` fallback surfaces
- Managed-host `useManagedEscapeCancel` integration

## Risks & Mitigations

| Risk                                                                                                                             | Mitigation                                                                                                                                                   |
| -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| React 18/19 `<StrictMode>` double-mount or error-boundary unmount leaking stack entries or IME ref counts                        | Idempotent unregister/release handles; unit tests explicitly cover `<StrictMode>`, `active` toggling, and ErrorBoundary crash unmounts.                      |
| Non-cancelable synthetic `KeyboardEvent` in existing tests causing double close now that `DialogShell` also registers `onEscape` | `DialogShell` records the event handled by its Radix `onEscapeKeyDown` and skips the same event when the window-level stack delegates it afterward.          |
| `window`/`document`-targeted Escape crashing `canHandleEscape` via missing `.closest` or missing Shadow DOM retargeting          | `App.tsx` predicates resolve `event.composedPath()[0] ?? event.target` and guard `target instanceof Element`.                                                |
| Managed-host bundle accidentally importing daemon code                                                                           | `overlay-stack.ts` imports only `'react'`; enforced by `chat-core/boundary.test.ts` and `build:managed-host`.                                                |
| `App.tsx` file-size ratchet regression                                                                                           | Removing duplicated IME mask and imperative Escape branches yields a strict net line reduction in `App.tsx`, verified by `scripts/ts-file-size-ratchet.mjs`. |

## Acceptance Criteria

- `overlay-stack.ts` enforces deterministic band precedence
  (`popup > modal > drawer > page > fallback`) and LIFO within each band with
  zero fallthrough when the top layer is non-dismissible, externally managed, or
  declines.
- `acquireImeEscapeMask()` masks IME-composing Escapes from `document`-capture
  Radix/vaul handlers while preserving `'Escape'` for inputs, CodeMirror,
  re-entrant keydowns, direct `window` dispatches, stopped propagation, and
  custom `key` descriptors without leaking listeners.
- Stacked `DialogShell`s, floating/fullscreen artifact drawer, `activePanel`,
  and post-close two-press chat turn cancellation work in exact top-down order.
- `oxlint`, `eslint`, `prettier --check`, `@qwen-code/web-shell` `typecheck`,
  `build`, `build:managed-host`, targeted/extended unit tests, and
  `scripts/ts-file-size-ratchet.mjs` (strict net reduction in `App.tsx`) all
  pass.
