# Web Shell Composer Shell Chip Hover Metrics

[English](web-shell-composer-shell-hover-metrics.md) | [简体中文](web-shell-composer-shell-hover-metrics.zh-CN.md)

Status: Implemented (2026-12-02)

## Problem

Above the Web Shell composer, `ComposerTaskChips` surfaces unfinished background
work as compact pills (`1 shell`, `2 shells`, etc.). Today:

- When a single shell task is running, hovering the chip shows only the browser
  native `title` attribute containing the raw command string. Users cannot see
  how long the script has been running, how much resident memory it holds, or
  whether it is still producing output without opening the right-hand
  `ShellTaskDetail` panel.
- When multiple shell tasks are running, clicking the chip expands a list whose
  rows show elapsed time, while hovering a row still falls back to a native
  `title` with no resident memory or output activity signal.

At the same time, memory and output-file stats cannot be pushed into the
3-second `GET /session/:id/tasks` polling loop: the daemon deliberately keeps
`GET /session/:id/tasks/:taskId/runtime` on-demand because
`sampleProcessTreeRssBytes` spawns an OS process probe (`ps` on Unix,
`powershell.exe` with `Get-CimInstance Win32_Process` on Windows) and reads the
captured output file tail.

## Goals

- Replace the native `title` on the single-shell chip and on expanded
  multi-shell list rows with Web Shell's shared Radix `Tooltip` primitive
  (`client/components/ui/tooltip.tsx`).
- Show the command immediately in a compact LTR monospace block (up to 3 lines)
  together with a live-updating status and elapsed duration calculated locally
  from `startTime` / `runtimeMs`.
- On demand, after the tooltip stays open briefly, fetch
  `GET /session/:id/tasks/:taskId/runtime` for that single running shell task
  and silently augment the tooltip with:
  - resident memory (`memoryBytes`), and
  - output activity (`outputBytes` and `outputModifiedAt`, or "No output yet"
    when the task has no output yet).
- Prevent request storms, cross-session cache leakage, focus regressions across
  the `1 ↔ 2` shell chip boundary, and layout regressions in RTL locales.

## Non-goals

- Do not add `memoryBytes` or output file stats to `GET /session/:id/tasks`.
- Do not modify daemon routes, ACP bridge types, or `sampleProcessTreeRssBytes`.
- Do not concurrently probe multiple shell tasks when expanding a multi-shell
  list; at most the single hovered/focused shell task is probed.
- Do not replace native `title` or add runtime probes for non-shell task kinds
  (`workflow`, `agent`, `monitor`, `session`, `scheduled`).
- Do not add a new mobile/touch interaction; touch users continue tapping the
  chip or row to open `ShellTaskDetail`.

## Design

### 1. Component Boundary and Data Wiring

`ComposerTaskChips` remains decoupled from the daemon SDK. It accepts one
optional callback prop:

```ts
onReadShellRuntime?: (
  taskId: string,
) => Promise<DaemonSessionShellTaskRuntime | null>;
```

In `App.tsx`, `readComposerShellRuntime` is memoized from
`[connection.status, connection.sessionId, daemonAvailable, sessionActions]`:

- When `daemonAvailable && connection.status === 'connected' && connection.sessionId`,
  it calls `sessionActions.getTaskRuntime(taskId)` and returns `result.runtime`
  only if `result.sessionId === expectedSessionId`; otherwise it returns `null`.
- When disconnected, offline, or without an active session, `App.tsx` passes
  `undefined` so `ComposerTaskChips` makes zero network calls while still
  rendering command + live elapsed time.

### 2. Tooltip Content and Formatting

Each shell tooltip uses `TooltipProvider` with `delayDuration={300}`,
`skipDelayDuration={0}`, and `disableHoverableContent`, anchored via
`TooltipContent` (`side="top"`, `align="start"`, `sideOffset={6}`) so it uses
`useWebShellPortalRoot()` and respects Shadow DOM hosts. `.shellTooltip` sets
`max-width: min(440px, calc(100vw - 24px))` and `pointer-events: none` so
asynchronous height changes when runtime metrics arrive never occlude the
pointer on the trigger button or self-dismiss the tooltip. `TooltipContent`
also passes an explicit plain-text `aria-label` so Radix's visually hidden
`role="tooltip"` node stays lightweight instead of cloning the full DOM subtree.

Content layout:

1. **Command block** (`.shellTooltipCommand`):
   - Explicit `direction: ltr` and `unicode-bidi: isolate` (pinned in
     `rtl-code-direction.css.test.ts`) so shell commands are never reordered in
     Arabic RTL mode.
   - Monospace font, up to 3 lines clamped with ellipsis, text capped at 600
     characters before rendering to avoid stuffing multi-KB scripts into DOM.
2. **Compact metrics line** (`.shellTooltipMeta`, `tabular-nums`, wrapping cleanly
   per stat with `·` separators):
   - **Status + elapsed (always immediate)**: `tasks.running` +
     `formatRuntime(elapsedMs)`, ticked every second while a shell tooltip is
     open via `useSharedNow(Boolean(openGroup) || Boolean(activeShellTask))`.
   - **Resident memory (silent on-demand)**: rendered only when
     `task.status === 'running'` and `runtime.memoryBytes` is a finite
     non-negative number, formatted via shared `utils/formatBytes.ts` and
     `tasks.hover.memory`.
   - **Output activity (silent on-demand)**:
     - `outputBytes > 0` with finite `outputModifiedAt`:
       - `now - outputModifiedAt < 1000` -> `tasks.hover.outputJustNow`
       - otherwise -> `tasks.hover.outputAgo` using `formatRuntime(now - outputModifiedAt)`
         so output age ticks live in seconds/minutes/hours.
     - `outputBytes > 0` without `outputModifiedAt` -> `tasks.hover.outputSize`.
     - `runtime !== null` with `outputBytes === 0`, or `outputBytes === undefined`
       and no `outputError` -> existing `tasks.detail.outputEmpty`.
     - On probe failure, `null` runtime, or `outputError` without `outputBytes`
       -> omit output/memory silently (no loading spinner, no error text, no
       notice).

Shared byte formatting: extract `formatBytes` from
`client/components/messages/TasksStatusMessage.tsx` into
`client/utils/formatBytes.ts` so both `ShellTaskDetail` and `ComposerTaskChips`
format byte sizes identically.

### 3. On-Demand Probe Guardrails

- **No hover-sweep storms**: `delayDuration={300}` and `skipDelayDuration={0}`
  prevent mouse pass-throughs from opening tooltips; a `150ms` probe debounce
  (`SHELL_RUNTIME_PROBE_DEBOUNCE_MS`) after open prevents rapid keyboard
  arrow-key traversal across chips/rows from spawning OS probes.
- **Short TTL cache**: `SHELL_RUNTIME_CACHE_TTL_MS = 5_000` per `taskId` inside
  `ComposerTaskChips`. Cache hits render synchronously without waiting for the
  debounce or firing a request.
- **In-flight deduplication**: a `Set<string>` tracks active requests per
  `taskId` so overlapping triggers never double-spawn `ps` / `powershell.exe`.
- **Failure damping**: failed or `null` probes record a negative cache entry for
  the same 5-second TTL so repeated hovers over an unavailable daemon or
  already-exited process do not hammer the endpoint.
- **Running-only gate**: only `task.kind === 'shell' && task.status === 'running'`
  tasks trigger `onReadShellRuntime`.
- **Session & lifecycle cleanup**:
  - When `onReadShellRuntime` changes (including session switch or disconnect),
    increment an epoch counter, clear the cache and in-flight set, and ignore
    any late-settling responses from the prior epoch.
  - When `tasks` updates, prune cache entries whose `taskId` is no longer a
    running shell in `tasks`.

### 4. Focus, DOM Identity, and Keyboard Preservation

- **Stable `1 ↔ 2` chip DOM node and ref callback**: the shell group chip
  always renders inside the same `ShellTaskHoverTooltip` wrapper (`Tooltip` +
  `TooltipTrigger asChild`), and chip buttons reuse stable per-kind ref callbacks
  so 1-second elapsed ticks do not churn Radix `useComposedRefs`. When
  `multiple` is `true`, `open` is forced to `false` and `TooltipContent` is
  omitted, keeping the `<button data-kind="shell">` DOM node identical across
  the `1 ↔ 2` task boundary so keyboard focus is never dropped.
- **No initial-focus auto-pop on multi-shell expand**: expanding a multi-shell
  list programmatically focuses the first row; tooltip open is suppressed during
  that initial focus and during post-selection focus return so clicking a chip
  never flashes an unwanted tooltip.
- **No duplicate native tooltip**: remove the native `title` attribute on the
  single-shell chip and on shell list-row labels; keep native `title` on
  non-shell chips and rows.
- **Keyboard & pointer invariants**: preserve ArrowLeft/ArrowRight navigation,
  ArrowDown/Escape return to composer, Escape closing the expanded list back to
  its chip, `mousedown` `preventDefault()` while list is open, and Shadow DOM
  pointer handling.

### 5. Localization

Add 4 keys across all 5 Web Shell catalogs (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`):

- `tasks.hover.memory`
- `tasks.hover.outputJustNow`
- `tasks.hover.outputAgo`
- `tasks.hover.outputSize`

Reuse existing 5-locale keys `tasks.running` and `tasks.detail.outputEmpty`.

## Risks and Mitigations

| Risk                                                             | Mitigation                                                                                                                                                                        |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Slow `powershell.exe` probe on Windows stalls tooltip display    | Tooltip opens immediately with command + elapsed time; runtime probe is async, debounced, cached for 5s, and never blocks open or renders error text.                             |
| Tooltip remount breaks `1 ↔ 2` shell chip focus                 | Shell chip stays wrapped in the same `Tooltip` / `TooltipTrigger asChild` tree regardless of `multiple`; covered by existing + new focus-identity unit tests.                     |
| Cross-session stale response leaks memory/output across sessions | `App.tsx` binds `readComposerShellRuntime` to `connection.sessionId` and checks `result.sessionId`; `ComposerTaskChips` bumps epoch and clears cache on callback identity change. |
| Arabic RTL reorders command paths/flags                          | `.shellTooltipCommand` sets `direction: ltr; unicode-bidi: isolate;` and is pinned in `rtl-code-direction.css.test.ts`.                                                           |

## Validation Plan

1. Unit tests:
   - `client/utils/formatBytes.test.ts`
   - `client/components/ComposerTaskChips.test.tsx` (single-shell hover,
     multi-shell row hover, no batch fan-out, live elapsed & output-age ticking,
     debounce, 5s cache hit, in-flight dedup, failure/null/outputError silent
     fallback, session switch invalidation, task-completion pruning, `1 ↔ 2`
     focus preservation, Escape/keyboard invariants, localized rendering)
   - `client/components/messages/ShellTaskDetail.test.tsx` (regression after
     extracting `formatBytes`)
   - `client/components/rtl-code-direction.css.test.ts` (`.shellTooltipCommand`
     LTR pin)
   - `client/i18n.test.ts` (5-locale parity for `tasks.hover.*` + `zh-TW` glyph
     check)
   - `client/App.test.tsx` (`App` wires `onReadShellRuntime` to
     `sessionActions.getTaskRuntime` when connected, filters mismatched
     `sessionId`, and omits it when disconnected)
2. Static checks & builds:
   - `npm run typecheck`, `npm run lint`, `npm run format:check`, and
     `npm run build` in `packages/web-shell` (plus workspace checks as needed).
3. Real browser verification:
   - Render single-shell and multi-shell hover tooltips in headless Chromium
     (light/dark themes, `zh-CN` / `en` / `ar` RTL) and inspect screenshots and
     computed geometry.

## Acceptance Criteria

- Hovering a single running shell chip displays a styled tooltip with LTR
  monospace command (clamped to 3 lines) and live-updating status + elapsed
  time immediately, without a duplicate native `title`.
- Staying hovered on a running shell chip or expanded multi-shell row fetches
  runtime once (debounced, deduplicated, 5s cached) and silently appends
  resident memory and output activity when available.
- Expanding a multi-shell chip triggers zero runtime probes until a specific
  row is hovered/focused, and only probes that single row.
- Disconnected/unsupported hosts and failed/empty probes degrade silently to
  command + elapsed time with no errors or loading flicker.
- All unit tests, RTL CSS pin, i18n parity tests, typecheck, lint, formatting,
  and browser visual checks pass.
