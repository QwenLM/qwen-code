# Web Shell Weak-Network Connection Recovery (Slice S2)

[English](web-shell-weak-network-connection-recovery.md) | [简体中文](web-shell-weak-network-connection-recovery.zh-CN.md)

- **Status**: Implemented on branch `feat/web-shell-weak-net-s2-sse-watchdog-availability` (base `a4cd82606bdb`); unit, typecheck, build, lint, and real-Chromium A/B verification completed.
- **Date**: 2026-12-20
- **Scope**: `@qwen-code/sdk` SSE client transport layer and `@qwen-code/web-shell` availability, session event stream, terminal reconnect, and connection banner layers.

## 1. Problem Statement

Under weak, high-RTT, or switching networks (mobile 4G/5G, Wi-Fi handoffs, elevators, corporate proxies, or mobile background suspension), Web Shell connections suffer from five compounding failure modes:

1. **Silent half-open SSE hangs**: Both single-session SSE (`packages/cli/src/serve/routes/sse-events.ts`) and multiplexed SSE (`packages/cli/src/serve/routes/sse-events-multiplex.ts`) emit `: heartbeat\n\n` every 15s. However, the client frame walker (`walkSseFrames` in `packages/sdk-typescript/src/daemon/sse.ts`) had no read-idle timeout on `await reader.read()` and discarded SSE comment frames without notifying callers. When a NAT table drops a mapping or a device changes interfaces without sending TCP FIN/RST, the SSE stream remains parked forever in "streaming" state.
2. **Independent HTTP checks mask half-open SSE**: Periodic HTTP health or status checks open separate HTTP connections and continue returning `200 OK`, hiding the fact that the long-lived SSE TCP socket is dead.
3. **Single-request jitter triggers a global outage avalanche**: Previously, a single `TypeError` on any `source === 'fetch'` call caused `DaemonAvailability.reportFailure()` to immediately transition global availability to `'unavailable'`. That synchronously rejected all concurrent requests with `DaemonUnavailableError` and triggered `TerminalPanel.tsx` to call `wsRef.current?.close()`, tearing down healthy interactive PTY sessions over a single transient background glitch.
4. **Hardcoded 5,000ms probe timeout fails on high-RTT links**: `DaemonAvailability.runProbe()` used a fixed `5_000ms` timeout and always performed two serial hops (`GET /health` followed by `GET /capabilities`), causing repeated probe timeouts and delayed recovery on slow networks.
5. **No browser `online`/`offline` awareness**: When the device went offline, `DaemonAvailability` kept firing futile `/health` probes along its 5s/15s/30s backoff loop and showed a generic unreachable banner. When connectivity returned, neither `DaemonAvailability`, the SSE reconnect sleep, nor `TerminalPanel` noticed `online`, leaving users stuck waiting up to 30s for the next backoff timer.

## 2. Current State

Before this slice (baseline `a4cd82606bdb`):

- `packages/sdk-typescript/src/daemon/sse.ts` exposes `parseSseStream` and `parseNamedSseStream` with `(body, signal)` only; `walkSseFrames` awaits `reader.read()` indefinitely until stream end, error, or explicit `AbortSignal`.
- `RestSseTransport.ts` and `sse-multiplexer.ts` enforce connect-phase deadlines (`connectTimeoutMs`) but do not guard established SSE bodies against silent stalls.
- `DaemonAvailability` (`packages/web-shell/client/daemon/availability.ts`) exposes `DaemonAvailabilityState = 'available' | 'unavailable' | 'auth-required'` consumed by 40+ callers via `useDaemonAvailability()`. It has no `online`/`offline` listeners, no unavailability reason distinction, a fixed `5_000ms` probe timeout, unconditional two-hop probes, and synchronous `'unavailable'` transitions on any `source === 'fetch'` `TypeError`.
- `waitForSessionEventStreamReconnect` (`packages/web-shell/client/daemon/session/session-event-stream.ts`) wakes only on `effectSignal` abort or explicit prompt restarts, not on `online`, `visibilitychange`, or `pageshow`.
- `TerminalPanel.tsx` sleeps for `reconnectDelay` (500ms..10,000ms) even after `availability.check()` marks the daemon unavailable, and does not cancel backoff on `online`.

## 3. Goals and Non-Goals

### Goals

- Detect silent half-open SSE connections in both single-session and multiplexed transports via a read-idle watchdog that resets on any non-empty wire bytes (including `: heartbeat\n\n` comments) and triggers smooth `Last-Event-ID` incremental resume without tripping a global outage.
- Expose a wire-activity callback (`onActivity`) from the SSE parser up through `DaemonTransport`, `DaemonClient`, and `DaemonSessionClient` so foreground recovery can distinguish healthy idle streams from frozen sockets.
- Make `DaemonAvailability` aware of browser `offline`/`online` transitions with a backward-compatible `getReason()` API (`'offline' | 'unreachable' | 'auth-required'`), zero background polling while offline, and immediate recovery on `online`.
- Prevent single online transient fetch failures from causing global outages or killing active terminal WebSockets; confirm reachability through one deduplicated health probe first.
- Relax probe timeouts progressively (`[6_000, 10_000, 15_000]` ms) and use a single-hop `GET /health` for steady-state health confirmations once capabilities are known, while preserving two-hop capability refreshes on initial check, outage/auth recovery, and HTTP 401 checks.
- Cancel SSE and terminal reconnect backoff immediately on `online` / foreground return, and smoothly rebuild stale SSE streams (>20s silent or after `offline -> online`) using `Last-Event-ID`.
- Render clear localized offline banner copy in `DaemonConnectionBanner.tsx` across all 5 supported Web Shell locales while preserving existing OAuth re-login controls and `data-testid` hooks.

### Non-Goals

- Changing daemon server heartbeat cadence (remains 15s) or SSE wire framing protocol.
- Touching `packages/web-shell/vite.config.ts`, `packages/web-shell/client/index.html`, or `packages/cli/src/serve/web-shell-static.ts` (owned by parallel weak-network Slice S1).
- Altering the `DaemonAvailabilityState` union type (`'available' | 'unavailable' | 'auth-required'`).
- Introducing speculative offline queues, persistent message outboxes, or background Service Worker sync.

## 4. Proposed Solution

### 4.1 SDK SSE Read-Idle Watchdog and Wire Activity Signal

- **`packages/sdk-typescript/src/daemon/sse.ts`**:
  - Export `DEFAULT_SSE_READ_IDLE_TIMEOUT_MS = 45_000`, `SseStreamOptions` (`{ readIdleTimeoutMs?: number; onActivity?: () => void }`), `normalizeSseReadIdleTimeoutMs`, and `DaemonSseIdleTimeoutError` (`timeoutMs: number`, `retryable = true as const`, extending `Error`).
  - Extend `parseSseStream`, `parseNamedSseStream`, and `walkSseFrames` to accept optional `SseStreamOptions`.
  - Track `remainingIdleMs`. On each non-empty `Uint8Array` chunk (`value.byteLength > 0`, including `: heartbeat\n\n`), reset `remainingIdleMs = readIdleTimeoutMs` and invoke `onActivity?.()`. Zero-byte chunks (`byteLength === 0`) neither reset the remaining budget nor fire `onActivity`.
  - When `remainingIdleMs` expires with no non-empty bytes received, cancel the reader once via a deduplicated `cancelReader()` helper and throw `DaemonSseIdleTimeoutError(readIdleTimeoutMs)`. In `finally`, invoke `void cancelReader()` without awaiting its settlement so an unconsumed `Response.clone()` tee branch cannot block idle-timeout errors or caller aborts from reaching `RestSseTransport`'s `requestCtrl.abort()`. Attach a no-op `.catch()` to the in-flight `reader.read()` promise and clear timers (`unref()`ed when supported) and abort listeners in `finally`.
- **`DaemonTransport.ts`, `DaemonClient.ts`, `RestSseTransport.ts`, `sse-multiplexer.ts`, `index.ts`**:
  - Add `sseReadIdleTimeoutMs?: number`, `onActivity?: () => void`, and `minStreamActivityAt?: number` to `DaemonTransportSubscribeOptions` and `SubscribeOptions`, forwarding them in `DaemonClient.subscribeEvents()` (`DaemonSessionClient.events()` inherits and spreads `SubscribeOptions` automatically).
  - Enable `DEFAULT_SSE_READ_IDLE_TIMEOUT_MS` (45,000ms) by default in both `RestSseTransport` and `createRestSseMultiplexer`, overridable via constructor or per-subscription `sseReadIdleTimeoutMs` (`0` disables). `RestSseTransport` pools multiplexed connections per normalized `sseReadIdleTimeoutMs` value and scopes temporary unavailability strictly to each bucket. When multiplexing is enabled and a subscription specifies a non-empty `workspaceCwd`, `RestSseTransport` refuses to fall back to the legacy per-session `GET /session/:id/events` endpoint (which lacks the `workspace` selector) on mux connect failure or during an in-flight fallback window, throwing retryable `SseMultiplexUnavailableError` instead so workspace isolation is never bypassed.
  - In `sse-multiplexer.ts`, track `lastActivityAt` on the shared `MuxStream`, broadcast shared-stream `onActivity` to every active subscriber inside an error-isolating `try/catch`, and replace a stale physical stream only when the caller explicitly passes `minStreamActivityAt` with `lastActivityAt < minStreamActivityAt` (e.g. foreground/online recovery)—aborting the old `GET /events/multiplex`, notifying sibling subscribers with `DaemonSseIdleTimeoutError`, and letting all resuming subscribers share one new physical `GET`—so ordinary re-subscriptions with diagnostic `sseConnectReason: 'resume'` never disrupt sibling sessions. On idle timeout, `pump()` aborts the shared physical stream, clears `stream`, and delivers `DaemonSseIdleTimeoutError` to active subscribers without marking multiplex permanently unavailable.
  - Export `DaemonSseIdleTimeoutError`, `SseMultiplexUnavailableError`, `DEFAULT_SSE_READ_IDLE_TIMEOUT_MS`, and `type SseStreamOptions` from both `packages/sdk-typescript/src/daemon/index.ts` and `packages/sdk-typescript/src/index.ts`.

### 4.2 Browser Online/Offline Awareness and `DaemonUnavailableReason`

- **`packages/web-shell/client/daemon/availability.ts` & `availability-context.tsx`**:
  - Keep `DaemonAvailabilityState = ServiceAvailabilityState` unchanged. Add `export type DaemonUnavailableReason = 'offline' | 'unreachable' | 'auth-required'` and `getReason(): DaemonUnavailableReason | undefined` on `DaemonAvailability`, plus `useDaemonAvailabilityReason()` (using optional chaining `controller?.getReason?.()` for backward compatibility with existing test mocks).
  - Guard browser globals (`window.addEventListener`) for SSR/non-browser environments. Track browser offline state exclusively via `window` `'offline'`/`'online'` events (`private browserOffline = false`), never via live `navigator.onLine === false` (which reports false negatives in loopback-only network namespaces such as `bwrap --unshare-net` and LANs without a default route even when `127.0.0.1` is reachable). Support `{ autoAttachNetworkListeners: false }` + idempotent `attachNetworkListeners()` so React providers (`DaemonWorkspaceProvider`) bind and unbind global listeners inside one committed `useEffect` and discarded StrictMode render instances never leak listeners or probe old credentials.
  - On `window` `'offline'`: clear any retry timer, abort any in-flight probe (covering both headers and full JSON body consumption via `runProbeLeg`), transition to `'unavailable'` (`'offline'`), and emit listener notifications even if state was already `'unavailable'` (`'unreachable'`). Non-manual `check(false)` calls while offline return immediately without sending network requests.
  - On `window` `'online'`: clear any retry timer, reset `attempt = 0`, and if `state !== 'available'`, immediately run `check(true)` (if a slow probe from the old interface is still in flight—including stalled partial-body reads—abort it and set `reprobeImmediate = true` so `finally` launches a fresh `check(true)` immediately; clear `reprobeImmediate` if the in-flight probe already succeeded to avoid redundant probes).
  - Unbind both `window` listeners in `dispose()` as well as the `attachNetworkListeners()` cleanup.
- **`packages/web-shell/client/daemon/workspace/DaemonWorkspaceProvider.tsx`**:
  - On foreground `visibilitychange`, skip calling `availability.check(true)` when `availability.getReason?.() === 'offline'` so app-switching while offline does not emit futile probes.

### 4.3 Anti-Avalanche Jitter Confirmation, Tiered Probe Timeouts, and Single-Hop `/health`

- **Online transient failures**: In `reportFailure()`, if `this.browserOffline` is true (set by a real browser `'offline'` event), immediately enter `'unavailable'` (`'offline'`). Otherwise, treat `TypeError`, `TimeoutError`, `DaemonSseIdleTimeoutError`, `': network request failed'`, and HTTP `401/502/503/504` as triggers for a single deduplicated probe (`runCheck(false, failure?.status === 401)`), keeping the global gate `'available'` while the probe confirms daemon health. Only a failed probe transitions the gate to `'unavailable'` (`'unreachable'`). Explicit `DaemonTransportClosedError` continues to trip `'unavailable'` synchronously.
- **Tiered probe timeouts**: Replace hardcoded `5_000ms` with `DEFAULT_PROBE_TIMEOUTS_MS = [6_000, 10_000, 15_000] as const` (overridable via optional constructor `options?: DaemonAvailabilityOptions`), indexed by `this.attempt` and reset to index `0` on recovery or `online`.
- **Single-hop `GET /health` confirmation**: When `state === 'available'`, `recoveredCapabilities !== undefined`, and neither `immediate` nor `requireCapabilities` (HTTP 401) is set, `runProbe()` performs only `GET /health` and skips `GET /capabilities` (and skips noisy listener notifications when state and reason remain unchanged). First-time checks, recovery from `'unavailable'`/`'auth-required'`, explicit `check(true)`, and HTTP 401 checks (including a 401 arriving mid-flight during a single-hop probe via `pendingFullProbe`) execute both `/health` and `/capabilities` (with existing `If-None-Match` ETag 304 reuse), keeping `DaemonWorkspaceProvider`'s `recoveredCapabilities` contract intact.

### 4.4 Foreground and Network-Regain Fast Recovery (SSE & Terminal)

- **`packages/web-shell/client/daemon/session/session-event-stream.ts` & `DaemonSessionProvider.tsx`**:
  - `waitForSessionEventStreamReconnect()` listens for `window` `'online'`, `document` `'visibilitychange'` (when `visibilityState === 'visible'`), and `window` `'pageshow'` (when `visibilityState !== 'hidden'`) to cancel backoff sleep immediately, removing all listeners in `finally`.
  - Add `DEFAULT_FOREGROUND_SSE_STALE_THRESHOLD_MS = 20_000` and `registerSessionForegroundRecovery()` (mounted inside `useSessionPageHideTeardown()`). On foreground return or `online`, it aborts any active reconnect backoff sleep, and if a live non-suspended SSE stream has `now() - lastActivityAt > 20_000` or experienced `offline -> online`, it sets `restartRequested = true`, `restartConnectReason = 'resume'`, and aborts the current stream controller so `DaemonSessionProvider` smoothly rebuilds the stream with `Last-Event-ID` without resetting the transcript or surfacing an error.
  - `DaemonSessionProvider.tsx` wires `onEventStreamReady`, `onActivity`, and incoming `for await` events to update `boundStream.eventStream.lastActivityAt = Date.now()`, and forwards `restartConnectReason ?? 'prompt_restart'` and `restartMinStreamActivityAt` (minimal +20/-2 line delta).
- **`packages/web-shell/client/components/terminal/TerminalPanel.tsx`**:
  - When an unexpected WebSocket close occurs and `availability.check()` leaves `availability.getSnapshot() !== 'available'`, immediately call `connect()` to park on `availability.waitUntilAvailable()` (resetting `reconnectDelay`) instead of sleeping for `reconnectDelay` first.
  - Listen for `window` `'online'` (cleaned up on unmount): if waiting on `reconnectTimer`, immediately clear the timer, reset `reconnectDelay = RECONNECT_INITIAL_MS`, and call `connect()`.

### 4.5 Offline Connection Banner and Localization

- **`packages/web-shell/client/components/DaemonConnectionBanner.tsx`**:
  - Consume `useDaemonAvailabilityReason()` and attach `data-reason={reason}` while keeping `data-testid="daemon-connection-banner"` and the OAuth session-expired re-login flow unchanged.
  - When `state === 'unavailable' && reason === 'offline'`, display `t('daemon.connection.offline')` while keeping the manual "Retry connection" button (`controller?.check(true)`) as an escape hatch if `navigator.onLine` reports a false negative.
- **5-locale i18n**: Add `'daemon.connection.offline'` alongside `'daemon.connection.paused'` in `i18n.tsx` (`en`), `i18n-zh-cn.ts` (`zh-CN`), `i18n-zh-tw.ts` (`zh-TW`), `i18n-ru-part1.ts` (`ru`), and `i18n/ar-interactive.ts` (`ar`).

## 5. Design Decisions and Rationale

| Decision                                | Choice                                                                                         | Rationale                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| --------------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Default SSE read-idle timeout           | `45_000ms` (3 × 15s server `: heartbeat\n\n`)                                                  | Tolerates up to 2 consecutive delayed/coalesced heartbeats under high jitter without false timeouts, while breaking silent half-open TCP hangs in bounded time instead of hanging indefinitely.                                                                                                                                                                                                                                                         |
| `DaemonSseIdleTimeoutError` inheritance | Extends `Error` directly (NOT `DaemonTransportClosedError`)                                    | Extending `DaemonTransportClosedError` would cause `AutoReconnectTransport.subscribeEvents()` to catch it and retry with a stale initial `opts.lastEventId` (or rebuild the transport), AND would cause `DaemonAvailability.reportFailure()` to synchronously trip a global outage. Extending `Error` with `retryable = true` lets the error bubble cleanly to `DaemonSessionProvider`'s reconnect loop with the latest `Last-Event-ID` + `eventEpoch`. |
| Unavailability reason exposure          | Keep `DaemonAvailabilityState` unchanged; add `getReason()` / `useDaemonAvailabilityReason()`  | Preserves 100% backward compatibility with 40+ consumers checking `useDaemonAvailability() === 'available'` and existing test mocks, while letting `DaemonConnectionBanner` and `DaemonWorkspaceProvider` distinguish `'offline'` from `'unreachable'` and `'auth-required'`.                                                                                                                                                                           |
| Single-failure handling                 | Confirm online transient failures via one deduplicated probe before tripping `'unavailable'`   | Prevents one flaky background request or SSE stall from blinding the whole UI and closing healthy terminal WebSockets. When the daemon is genuinely down, the loopback/network `/health` probe fails promptly and closes the gate; when the browser is offline, the gate trips synchronously with zero network traffic.                                                                                                                                 |
| Probe timeout & single-hop `/health`    | Tiered `[6_000, 10_000, 15_000]` ms + single-hop `/health` when healthy and capabilities known | High-RTT links often exceed 5s during congestion; widening the budget on retry avoids livelock. Skipping `/capabilities` on steady-state health checks halves confirmation RTT while preserving full two-hop refreshes on first probe, outage/auth recovery, manual `check(true)`, and HTTP 401 (including mid-probe upgrade via `pendingFullProbe`).                                                                                                   |
| Foreground stale threshold              | `20_000ms` (> 15s heartbeat) + `offline -> online` latch                                       | Healthy foreground/background streams with active 15s heartbeats remain untouched; mobile-suspended sockets that missed a heartbeat cycle rebuild immediately on resume without waiting the full 45s watchdog.                                                                                                                                                                                                                                          |

## 6. Constraints and Risks

- **ACP and custom transports**: Non-SSE transports (`AcpWsTransport`, `AcpHttpTransport`, or test doubles) may not invoke `opts.onActivity`. Calling `touchActivity()` both in `onEventStreamReady`/`onActivity` AND on each yielded `event` in `DaemonSessionProvider.tsx` guarantees active non-SSE streams are never misclassified as stale on foreground return.
- **`recoveredCapabilities` contract**: `DaemonWorkspaceProvider` relies on `availability.recoveredCapabilities` after outage recovery and initial-refresh failure repair. Single-hop `/health` is therefore strictly gated on `this.state === 'available' && this.recoveredCapabilities !== undefined && !requireCapabilities`.
- **In-flight probe races**:
  - A `401` arriving during an in-flight single-hop `/health` probe sets `pendingFullProbe = true`, upgrading that same probe to execute `/capabilities` rather than swallowing an auth failure behind an unauthenticated `/health` 200.
  - A failure emitted synchronously inside a recovery listener while `publish('available')` is running sets `recheckRequested = true` via `probeSettling`, ensuring `finally` schedules a follow-up check.
  - An `online` event arriving just as a probe succeeds clears `reprobeImmediate = false` so no redundant `check(true)` is fired.
- **Loopback-only netns & `navigator.onLine` false negatives**: Isolated loopback namespaces (such as CI `bwrap --unshare-net`), certain WebViews, and LANs without a default route report `navigator.onLine === false` while `127.0.0.1` is fully reachable. Availability and foreground recovery therefore ignore live `navigator.onLine` and react solely to genuine `offline`/`online` events; the banner also keeps "Retry connection" (`check(true)`) so users can force a live probe even after an `offline` event.
- **Repository file-size & test-line ratchets**: `DaemonSessionProvider.tsx` and `DaemonClient.ts` exceed the 5,000-line oversized threshold (+30 net-line hard cap). All new session recovery helpers live in `session-event-stream.ts`, keeping `DaemonSessionProvider.tsx` at +20/-2 lines and `DaemonClient.ts` at +6 lines. New tests are split into focused sibling files under 850 lines each.

## 7. Validation Plan and Acceptance Criteria

### Acceptance Criteria

1. Silent half-open SSE streams time out after `readIdleTimeoutMs` (default 45,000ms), cancel the reader once with zero leaked timers, and reconnect smoothly via `Last-Event-ID` without reloading the session or tripping global `'unavailable'`.
2. Periodic `: heartbeat\n\n` frames reset the watchdog continuously past 45s with zero false timeouts and propagate `onActivity` to single-session and multiplexed subscribers.
3. Browser `offline` immediately shows `DaemonConnectionBanner` with `data-reason="offline"` and localized offline copy while halting background `/health` probes; browser `online` immediately resets backoff and recovers availability, SSE, and terminal connections.
4. A single online transient fetch failure triggers a deduplicated health probe without tripping global `'unavailable'` or closing active `TerminalPanel` WebSockets when `/health` succeeds; HTTP 401 still transitions to `'auth-required'`.
5. Probe timeouts escalate `[6_000, 10_000, 15_000]` ms across retries and reset after recovery; steady-state health confirmation runs single-hop `GET /health` once capabilities are known.
6. All touched packages pass build, typecheck, unit tests, Prettier, Oxlint, ESLint, and file-size ratchet checks without touching Slice S1 files.

### Implementation and Verification Status

- **Implemented**: All SDK and Web Shell production changes in commit `985927859e50` on branch `feat/web-shell-weak-net-s2-sse-watchdog-availability` (plus this bilingual design doc pair).
- **Verified (Automated Unit / Build / Static)**:
  - `packages/sdk-typescript`: build, `npm run typecheck`, and 7 SSE/transport/surface unit suites (**193/193 passed**, including `test/unit/sse-watchdog.test.ts`).
  - `packages/web-shell`: full `npm run build`, `npm run typecheck` (all 3 tsconfigs + `tsconfig.lib.json`), 18 focused + `DaemonSessionProvider` suites (**926/926 passed**, including `availability.weak-network.test.ts`, `session-event-stream.foreground-recovery.test.ts`, `session-event-stream.weak-net.test.tsx`, `DaemonConnectionBanner.test.tsx`, `TerminalPanel.test.tsx`, and `i18n.test.ts`), plus 31 workspace/session breadth suites (**887/887 passed**).
  - Static checks: Prettier, Oxlint, ESLint, and `scripts/ts-file-size-ratchet.mjs` all 0 errors / 0 warnings.
- **Verified (Real Chromium A/B against baseline `a4cd82606bdb`, same-origin production bundles + real local HTTP/SSE/RFC 6455 WS wire server, zero shortened timers)**:
  - **S1 (SSE half-open, real 45,000ms default watchdog)**: `before` (`a4cd82606bdb`) stayed stuck on SSE conn #1 after `50,067ms` silence (`recovered: false`); `after` (`985927859e50`) reconnected with `Last-Event-ID: 2` in `46,072ms` (`sseConnectionCount: 2`, `loadCount: 1`, `bannerVisible: false`) and rendered Stage 2/2.
  - **S2 (15s `: heartbeat\n\n` keepalive, real 45,000ms default watchdog)**: `after` sustained `52,017ms` without business events across 3 real 15s heartbeats on original SSE conn #1 (`falseTimeouts: 0`) and rendered completion on the same connection.
  - **S3 (CDP `Network.emulateNetworkConditions` offline → online)**: `before` missed `offline` until a fetch failed, emitted `2` futile `/health` probes while offline, and waited `13,875ms` after `online` to clear the banner; `after` showed `data-reason="offline"` immediately with `0` offline `/health` probes and recovered in `88ms` after `online`.
  - **S4 (Single `/glob` TCP socket reset with 1,500ms `/health` RTT + live `/terminal` WS)**: `before` flashed the global outage banner and killed active Terminal WS #1 (`wsCloseCount: 1`, `wsConnectCount: 2`, `[Connection lost — reconnecting...]`); `after` confirmed health without any banner flash and kept Terminal WS #1 intact (`wsCloseCount: 0`, `wsConnectCount: 1`).

## 8. Open Questions and Follow-ups

- **Physical mobile OS suspension**: Real iOS Safari / Android Chrome PWA background process suspension and carrier NAT teardown timings were not tested on physical handsets in this Linux environment; foreground recovery (`visibilitychange` / `pageshow` > 20s stale rebuild) is verified via jsdom unit and `DaemonSessionProvider` integration tests.
- **Multiplexed SSE in real browser E2E**: Multiplexed SSE idle timeout, heartbeat `onActivity` fan-out, and post-timeout shared-stream rebuild are verified in `packages/sdk-typescript/test/unit/sse-watchdog.test.ts`; the real Chromium A/B wire server exercised single-session SSE (`/session/:id/events`).
- **Slice S1 integration**: Slice S2 intentionally leaves `vite.config.ts`, `client/index.html`, and `web-shell-static.ts` untouched for Slice S1; when integrating slices, build `@qwen-code/sdk` before `@qwen-code/web-shell` so the new SDK exports and `SubscribeOptions` fields are present.
