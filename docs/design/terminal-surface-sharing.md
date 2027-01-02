# Shared Terminal Surface for Daemon and Managed Web Shell

[English](terminal-surface-sharing.md) | [简体中文](terminal-surface-sharing.zh-CN.md)

Status: implemented in this PR (S8 of the Managed/Daemon right-panel unification).

## Problem statement

The Web Shell has two terminal panels:

- `packages/web-shell/client/components/terminal/TerminalPanel.tsx` — the Daemon
  terminal tab, talking to the daemon's `/terminal` WebSocket with a bearer
  subprotocol and shared availability gating.
- `packages/web-shell/client/components/managed/ManagedTerminalPanel.tsx` — the
  Managed terminal dialog, talking to the Managed relay with a per-connection
  ticket and admission-refusal classification.

Both embed the same xterm surface logic, copied line by line: terminal creation
and mounting, theme application, fit/resize observation, input arming, control
frame parsing (`snapshot` / `exit` / `error`), localized notices, snapshot
replay and the terminal swap that follows it, and the protocol-mismatch branch.
Roughly 180 lines are duplicated. Every fix to theme handling, i18n, resize
behavior, or replay semantics must be made twice, and the copies have already
drifted (for example the Managed side resets reconnect backoff only after a
delivered snapshot and tolerates a post-replay socket close during the swap,
while the Daemon side resets on socket open and requires the same live socket).

The unification initiative (S1–S8) requires one UI with two data adapters. S8
owns the terminal: share the terminal UI and interaction layer, keep the two
transports and PTY lifecycles independent.

## Current state

- Shared today: `components/terminal/terminal-protocol.ts` (control frame prefix,
  reconnect bounds, non-retryable close codes, xterm theme, daemon subprotocol
  constants). The Managed panel already imports from it.
- Already extracted upstream: the xterm runtime is lazily loaded through
  `use-terminal-runtime.ts` / `terminal-runtime.ts` (constructors plus inline
  styles), with loading and failed-to-load states rendered by each panel. That
  split stays; the surface must not statically import xterm or it would pull
  the library back into the eager chunk.
- Duplicated: the surface mechanics listed above, inside each panel's mount
  effect.
- Deliberately different (and pinned by tests): transport/auth, reconnect
  policy, release delivery, tab vs dialog shell, focus and input gating.
- `managed-terminal-protocol.ts` re-declares the `qwen-ws` / `qwen-bearer.`
  constants that `terminal-protocol.ts` already exports.

## Goals

1. One implementation of the xterm surface (rendering + interaction) used by
   both panels.
2. No behavior change on either side: every difference that exists today is
   either shared identically or preserved through a narrow option.
3. Public props of `TerminalPanel` and `ManagedTerminalPanel` stay unchanged, so
   the S1 composition work (`App.tsx`, `ArtifactPanel.tsx`,
   `ManagedSessionsPage.tsx`) is unaffected.

## Scope boundaries

- No edits to `App.tsx`, `ArtifactPanel.tsx`, `ManagedSessionsPage.tsx` (S1
  owns the entry wiring). No new composition module is introduced here.
- No daemon or relay API changes; no auth or tenant-isolation changes.
- No new user-visible features; this is a deduplication with parity.

## Proposed solution

### New shared module: `components/terminal/terminal-surface.ts`

A `TerminalSurface` class owns the xterm rendering and interaction layer:

- terminal creation (options, FitAddon, primary-DA CSI handler) and mounting
  into the panel container;
- theme application at creation and on `setTheme`;
- input arming (`onData`) with an activity gate, re-armed after a replay swap;
- `sendResize()` (control resize frame when the socket is open), `fit()`,
  `refresh()`, `focus()`, `blur()`;
- the debounced ResizeObserver;
- control frame parsing and localized notices (reconnecting, lost, exited,
  error, protocol mismatch);
- snapshot replay restore: build the successor terminal, replay, then swap
  under a guard, dispose the predecessor, refit and refocus;
- the protocol-mismatch branch (release frame, notice, close 4002);
- the `ended` flag and `armSnapshot()` / `abortRestore()` / `dispose()`
  lifecycle hooks used by the panels.

The surface never creates a WebSocket, never mints a ticket, and never decides
reconnect or release policy. It takes the xterm constructors through the
`runtime` option (type-only imports otherwise) and never imports the xterm CSS;
each panel keeps injecting `runtime.styles` and rendering the loading /
failed-to-load states. It receives a narrow options object:

| Option                   | Purpose                          | Daemon                 | Managed               |
| ------------------------ | -------------------------------- | ---------------------- | --------------------- |
| `runtime`                | lazily loaded xterm constructors | loaded runtime         | loaded runtime        |
| `container`              | mount target                     | pane div               | dialog surface div    |
| `theme`                  | initial xterm theme              | current theme          | current theme         |
| `translate()`            | live `t` accessor                | `tRef.current`         | `tRef.current`        |
| `getSocket()`            | current live socket              | `wsRef.current`        | `wsRef.current`       |
| `sendInput(data)`        | transport input send             | ws binary send         | ws binary send        |
| `isActive()`             | input/focus gate                 | `activeRef.current`    | omitted (always true) |
| `allowRestoreAfterClose` | swap guard accepts a null socket | false                  | true                  |
| `onSnapshot()`           | backoff reset hook               | omitted                | reset reconnect delay |
| `onProtocolMismatch()`   | backend flag hook                | set `releaseRequested` | omitted               |

### Panels keep their transport and PTY lifecycle

- Both: the lazy runtime gate (`useTerminalRuntime`), the inline style
  injection, and the loading / failed-to-load indicators.
- Daemon: availability gating (`waitUntilAvailable`, subscribe-close, check on
  close), `enabled` gating with the detached-release callback registry,
  bearer subprotocol and URL construction, release-only socket with `release=1`,
  backoff reset on open, strict swap guard, the `active` tab effect, and the
  initial fit retry.
- Managed: the Dialog shell with Escape/outside-interaction guards and focus
  restoration, ticket minting with `admissionRefused` classification, backoff
  reset on snapshot, null-tolerant swap guard, lost notices, and the dedicated
  release connection (ticket + release frame, 4004 confirmation, three bounded
  attempts) including the `releaseRequested` / `releaseDelivered` /
  `connectStarted` unmount logic.

### Behavior parity table (preserved differences)

| Aspect               | Daemon                                     | Managed                                  |
| -------------------- | ------------------------------------------ | ---------------------------------------- |
| Auth                 | bearer subprotocol from `getDaemonToken()` | ticket POST per connection               |
| Connection gating    | shared availability controller             | admission-refusal classification         |
| Backoff reset        | on socket open                             | on delivered snapshot                    |
| Replay swap guard    | same live socket required                  | also accepts null socket                 |
| Lost notice          | none (silent stop)                         | shown, replaces reconnecting             |
| Release transport    | `release=1` socket, availability-aware     | ticket + release frame, 4004, 3 attempts |
| Mismatch side effect | sets `releaseRequested`                    | `ended` only                             |
| Focus / input        | gated by active tab                        | always                                   |
| Shell                | tab pane (`enabled` / `active`)            | dialog with dismissal guards             |

### Protocol constant deduplication

`managed-terminal-protocol.ts` stops re-declaring `qwen-ws` / `qwen-bearer.`
and uses `WS_AUTH_SUBPROTOCOL` / `WS_BEARER_SUBPROTOCOL_PREFIX` from
`terminal-protocol.ts`. The ticket is still offered verbatim (no re-encoding);
`newManagedTerminalId` stays Managed-specific.

## Design decisions and rationale

- **Class, not hook.** Both panels drive the surface from inside a mount effect
  with their own refs and timers; a plain class instance created in that effect
  maps one-to-one onto the existing code and keeps React out of the shared
  layer.
- **Options instead of inheritance.** The per-backend differences above are
  small hooks, not two subclasses; inheritance would re-split the surface.
- **Lifecycle stays in the panels.** Reconnect and release policy is where the
  two backends genuinely differ and where the existing tests pin behavior;
  moving it into the shared layer would force a merge of deliberately different
  semantics and change the Daemon experience.
- **No synthetic third surface suite; targeted pins instead.** The two panel
  suites exercise the moved mechanics with different option combinations
  (strict vs null-tolerant guard, gated vs always-active input, both notice
  sets), but mutation probing showed they did not reach every moved line
  (theme switch, locale liveness, snapshot backoff reset, release count/order).
  Rather than duplicate the panels in a synthetic suite, those gaps are closed
  by focused pins inside the existing suites plus a small URL-builder unit
  test; the harness reproduces the production mount for visual evidence.
- **Live translator on both panels (R1-1).** The shared `translate` contract
  promises liveness; the base Daemon panel froze notices in the mount-time
  locale because its effect does not re-run on a language switch. Both panels
  now pass `tRef.current`, so the contract holds and notices follow the UI
  locale. This is the one deliberate behavior delta versus the base (a locale
  fix, not a terminal-mechanics change); terminal mechanics parity is unchanged.
- **`ended` is read-only outside the surface.** Panels mark terminal conditions
  through `markEnded()`; the surface sets it on exit/mismatch frames.

## Risks

- The mount effects are intricate state machines; a misplaced guard could leak
  a PTY or drop a replay. Mitigation: lifecycle statements stay in the panels
  in their original order, and both existing suites (≈45 tests) plus the
  page-level capability-dip test must pass unchanged.
- Shared notices could accidentally change Daemon output bytes. Mitigation:
  the Daemon never calls the lost-notice path, and the mismatch notice keeps
  its plain (uncolored) form on both sides.

## Validation plan

1. Unit: `TerminalPanel.test.tsx`, `ManagedTerminalPanel.test.tsx`,
   `managed-terminal-protocol.test.ts`, and the terminal tests inside
   `ManagedSessionsPage.test.tsx` (regression only; file not edited) — all
   green before and after.
2. New pins: Daemon tab deactivation must not release or close the PTY;
   Daemon reconnect notice follows a mid-connection language switch; Daemon
   theme switch reaches the live terminal without a remount; Managed session /
   terminal id change releases the previous PTY exactly once and before the
   close, then mints a fresh ticket; Managed backoff returns to the floor once
   a snapshot is delivered; the harness URL builder resolves bare and
   trailing-slash origins identically.
3. `npm run build`, `npm run typecheck`, `npm run bundle` from the repository
   root; focused lint/format on changed files.
4. Real browser (Chromium, desktop and mobile viewports) against a real daemon
   started from this branch's bundle: open a terminal, run a command, switch
   tabs away and back (content preserved, no release), close the tab (release
   observed). The Managed panel is mounted as the production component with a
   provider whose ticket endpoint is a local stub and whose WebSocket URL
   points at the same real daemon terminal endpoint (the Managed relay is not
   available on this machine); Escape/backdrop must not dismiss, the close
   control must release, and a session switch must release the old PTY. The
   harness reproduces the production mount (scoped Web Shell root, portal-root
   provider, theme classes, global stylesheet, viewport meta) and its controls
   stay clickable while the modal dialog is open; the daemon must be launched
   with `--allow-origin <page origin>` and the harness URL must carry `cwd`.
   The harness boundary is disclosed in the E2E report.

## Acceptance criteria

- Both panels render through `TerminalSurface`; no duplicated surface mechanics
  remain in the panel files.
- All existing terminal tests pass unchanged; the added pins pass.
- Build, typecheck, bundle green.
- Real-browser evidence: tab switch preserves the live PTY on both sides;
  focus loss (Escape/backdrop/inactive tab) never releases; genuine close and
  session switch release exactly once.
- Public props and S1-owned files untouched.

## Open questions

- None for S8. Entry wiring into the shared right-panel container lands with
  S1; this PR keeps both panels' exports and props stable for it.
