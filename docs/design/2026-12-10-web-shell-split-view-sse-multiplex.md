# Web Shell Split View Slice 3: Outer SSE Deduplication and Multi-Session SSE Multiplexing

[English](2026-12-10-web-shell-split-view-sse-multiplex.md) | [简体中文](2026-12-10-web-shell-split-view-sse-multiplex.zh-CN.md)

- **Status:** Implemented
- **Date:** 2026-12-10
- **Scope:** `qwen serve` REST SSE layer (`packages/cli/src/serve`), Daemon TypeScript SDK (`packages/sdk-typescript/src/daemon`), Web Shell (`packages/web-shell/client`)

## 1. Problem Statement & Verified Current State

In `qwen serve`, listeners use Node `http.createServer` / `https.createServer` (HTTP/1.1, no transport-level stream multiplexing). Browsers enforce a hard cap of **6 concurrent HTTP/1.1 connections per origin**.

Inspecting `origin/main` (`7bfe2d8918c`) reveals the exact live path used by Web Shell:

1. **Web Shell runs on `RestSseTransport` by default:** `DaemonWorkspaceProvider` creates a shared `DaemonClient` without passing an explicit ACP transport, so `DaemonClient` defaults to `RestSseTransport` (`GET /session/:id/events`). `AcpHttpTransport` (`GET /acp`) and `negotiateTransport()` are opt-in SDK transports and are not instantiated by standalone Web Shell.
2. **N Split View panes open N independent SSE connections:** `SplitView` (`MAX_SPLIT_PANES = 6`) mounts one `DaemonSessionProvider` per pane, all sharing the same `workspace.client`. Each provider calls `activeSession.events(...)` → `RestSseTransport.subscribeEvents(...)`, opening an independent long-lived `GET /session/:id/events` HTTP/1.1 connection.
3. **Outer session stays mounted and subscribed under Split View:** `WorkspaceSessionProvider` keeps the outer `DaemonSessionProvider` mounted while `mainView === 'split'`. When the outer main session is also open in a Split View pane (the default entry path when clicking Split View), the same session maintains **2 concurrent SSE streams** and runs duplicate transcript state updates.
4. **Connection pool exhaustion and daemon slot amplification:** Opening 4–6 panes (plus the outer session or a second tab opened via "Open Split in New Tab") saturates the browser's 6-connection HTTP/1.1 ceiling. New panes stall in the browser queue and normal REST traffic (`POST /session/:id/prompt`, permission votes, session list loads, 5s `live-state` polls) blocks behind open SSE streams. On the daemon side, each pane also consumes a slot from the shared `maxSseConnections` pool (default 204 across all surfaces).

### Context from Existing PR #15815

PR #15815 (`fix(web-shell): cap concurrent session SSE streams and resubscribe via Last-Event-ID`) attempted to work around this purely on the client by capping `RestSseTransport` to 4 active SSE streams, evicting background streams, and adding a 2.5s catch-up poll loop. Review/triage noted that client-side eviction + polling introduces repeated `replay_complete` churn, stalled background panes, and cross-pane focus complexity, whereas true single-connection multiplexing solves the root bottleneck cleanly without dropping live streaming in any pane.

## 2. Goals & Non-Goals

### Goals

1. **Deduplicate outer main-session SSE in Split View without losing approval alerts:**
   - When `mainView === 'split'` and the outer main session (`connection.sessionId`) is mounted inside `splitSessionIds`, suspend the outer `DaemonSessionProvider` event stream while preserving its attached `session`, `lastEventId`, `eventEpoch`, and transcript store.
   - Resume seamlessly via incremental `Last-Event-ID` / `X-Qwen-Event-Epoch` catch-up (PATH A, falling back to PATH B on epoch reset or ring eviction) when leaving Split View or when that pane is closed.
   - **Preserve `splitApprovalNotice` safety invariant:** never suspend the outer session when it is _not_ present in `splitSessionIds`, so pending approvals arriving on a background outer session continue surfacing the "Go to approval" banner.
2. **Multi-session SSE multiplexing over a single HTTP/1.1 stream:**
   - Add a capability-negotiated (`session_events_multiplex`) multiplexed REST SSE channel in `qwen serve` and `RestSseTransport` so all concurrent sessions sharing one `DaemonClient` (outer session + up to 6 Split View panes + cross-workspace panes + virtual subagents) share **1 long-lived HTTP/1.1 SSE connection**.
   - Support dynamic subscribe/unsubscribe without tearing down other active panes, per-subscription `lastEventId` / `epoch` / `maxQueued` / `client_evicted` isolation, strict multi-workspace trust and runtime isolation (never falling back to primary runtime), accurate `sse-occupancy` accounting (1 slot per physical multiplexed stream), and automatic fallback to per-session `GET /session/:id/events` for older daemons.

### Non-Goals (Deferred to Slices 1 & 2)

- Split View visual redesign, grid layouts, drag-to-resize dividers, or pane picker search.
- Migrating Web Shell from REST `DaemonEvent` v1 to `AcpWsTransport` / `AcpHttpTransport`.

## 3. Proposed Solution

### 3.1 Layer 1: Outer Session SSE Suspension in Split View

#### Suspension Predicate

`SplitView` mounts a lightweight `PaneLiveReporter` inside each pane's `<ErrorBoundary>` and `<DaemonSessionProvider>` that reports `true` only while the pane is actively connected (`connection.status === 'connected' && connection.sessionId === sessionId`) and clears to `false` on unmount, crash, or disconnect. `SplitView` drives outer suspension via:

```ts
useSuspendDaemonSessionEventStream(
  currentSessionId !== undefined &&
    paneIds.includes(currentSessionId) &&
    livePaneIds.has(currentSessionId) &&
    connection.status === 'connected' &&
    !connection.loadingTranscript &&
    !connection.catchingUp,
);
```

The last three clauses are load-bearing: pausing an outer stream that is still
`connecting`, loading its transcript, or catching up would strand it in that
transient state permanently. The sidebar derives its session-transition gate
from those same flags, so a stranded outer session latches `refreshPaused` and
stalls unrelated loaders (witnessed by the split-view scoped-settings smoke
test, which hung on the sidebar's `Loading...` placeholder).

Why this exact predicate:

| Scenario                                                                                  | Outer SSE Suspended    | Behavior & `splitApprovalNotice` Safety                                                                                                                                                                      |
| ----------------------------------------------------------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Normal chat / overview / tasks (`mainView !== 'split'`)                                   | `false`                | `SplitView` is unmounted; outer SSE active as usual.                                                                                                                                                         |
| Split View open; outer session pane is mounted and connected (`livePaneIds` has it)       | `true`                 | Outer SSE pauses (no duplicate subscription or duplicate transcript churn). The mounted pane renders live output and approvals. Existing outer store state is preserved.                                     |
| Split View open; outer pane is attaching, disconnected, or crashed into `<ErrorBoundary>` | `false`                | `PaneLiveReporter` is inactive or unmounted inside `<ErrorBoundary>`, so outer SSE stays active or immediately resumes via `Last-Event-ID`, preserving `splitApprovalNotice` even after a pane render crash. |
| Split View open; the outer session itself is still connecting / loading / catching up     | `false`                | Suspension waits for the outer session to settle, so it can never be parked mid-handshake and latch the sidebar's session-transition gate.                                                                   |
| Split View open; user closes the pane showing the outer session                           | flips `true` → `false` | Outer SSE immediately resumes with `Last-Event-ID` + `eventEpoch`, catching any subsequent events or approvals.                                                                                              |
| Split View open; outer session is **not** in `splitSessionIds`                            | `false`                | Outer SSE stays active so background approvals still trigger `splitApprovalNotice`. With Layer 2 multiplexing enabled, it rides on the same 1 physical SSE stream with zero extra HTTP/1.1 socket cost.      |
| User exits Split View (`mainView` leaves `'split'`)                                       | flips `true` → `false` | `SplitView` unmount cleanup lifts suspension; outer SSE resumes incrementally via `Last-Event-ID` (`connectReason: 'resume'`), avoiding a full `/load`.                                                      |

#### Mechanism in `DaemonSessionProvider`

- Add a lightweight `SessionEventStreamSuspension` controller and internal React context (`DaemonSessionEventStreamSuspensionProvider` / `useSuspendDaemonSessionEventStream`) in `packages/web-shell/client/daemon/session/session-event-stream.ts`.
- The context is the single suspension driver; there is no separate prop input, so every suspension has a live production caller (`SplitView`).
- Keep suspension **outside** the main connection `useEffect` dependency array so toggling suspension never tears down the attached `DaemonSessionClient`, never detaches the session, and never clears the transcript store.
- When suspended:
  - Abort only the active inner `eventStreamController` with a `suspended = true` flag.
  - Inside the outer `while (!disposed && !abort.signal.aborted)` loop (both before entering `for await` and in normal-exit / `catch` paths), flush already-yielded events, skip `status: 'disconnected'` / `availability.reportFailure` / `assistant.done`, and await `suspension.waitWhileSuspended(abort.signal)`.
- When resumed:
  - The waiter resolves, `nextSseConnectReason = 'resume'`, `reconnectAttempt = 0`, `skipMetadataRefresh = true`, and the loop immediately re-enters `activeSession.events(...)` with the preserved `lastEventId` and `eventEpoch`.

### 3.2 Layer 2: Multi-Session SSE Multiplexing (`session_events_multiplex`)

#### Capability Negotiation & Backward Compatibility

- Register `session_events_multiplex: { since: 'v1' }` in `SERVE_CAPABILITY_REGISTRY` (`packages/sdk-typescript/src/daemon/capabilities.ts`), `CAPABILITY_PARITY` (`LEGACY_ONLY`), `DAEMON_CHAT_CAPABILITY_MAP`, and `EXPECTED_STAGE1_FEATURES`.
- `DaemonClient` propagates capability awareness from its existing `capabilitiesCache` (populated by `capabilities()` or `seedCapabilities()`) through optional `DaemonTransport.setMultiplexEnabled?.(boolean)` (implemented by `RestSseTransport` and forwarded by `AutoReconnectTransport` and Web Shell's `availability.wrapTransport`) without issuing any extra network request.
- Older daemons without `session_events_multiplex` (or SDK tests that never query `/capabilities`) stay on the legacy per-session `GET /session/:id/events` path unchanged.
- `RestSseTransport` falls back to `GET /session/:id/events` if `GET /events/multiplex` returns HTTP `404` or if a network or CORS `TypeError` prevents opening the stream or posting the subscription. If the POST fails before a response arrives, the SDK attempts a `DELETE` in case the server accepted the request. Caller cancellation and HTTP errors from the subscription do not trigger fallback.
- Web Shell lets the SDK handle network failures on multiplex requests, including cleanup, without pausing daemon traffic or starting recovery probes. A network failure on the per-session request still triggers normal outage handling. A successful per-session handshake re-arms multiplexing for future subscriptions before notifying the ready callback, without interrupting the current stream. A capability refresh that enables multiplexing also re-arms it.
- Daemon CORS (`packages/cli/src/serve/auth.ts`) allows `Cache-Control` and `X-Qwen-Mux-Stream-Token` in `Access-Control-Allow-Headers` and exposes `X-Qwen-Mux-Stream-Token` in `Access-Control-Expose-Headers`.

#### Daemon Route Contract & Ownership Classification

All new routes are implemented in `packages/cli/src/serve/routes/sse-events-multiplex.ts` (registered alongside `registerSseEventsRoutes`), placed behind the daemon's standard auth middleware, registered in `telemetry.ts`, and exempted from stuck-request tracking (`PERSISTENT_SSE_PATH_RE` in `in-flight-tracker.ts`).

| Route                                                              | Ownership Classification                                                                                                                                            | Purpose                                                                                                                                                                                                    |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /events/multiplex`                                            | **process-global**                                                                                                                                                  | Opens 1 long-lived multiplexed SSE data stream. Does not access any workspace runtime or filesystem. Enforces `checkSseAdmission` and `countSseStream('restEvents', req, res)` (counts as **1** SSE slot). |
| `POST /events/multiplex/:streamId/subscriptions`                   | **process-global** stream lookup + **per-subscription `selected-runtime`** (when `workspace` is provided) or **`live-session-owner`** (when `workspace` is omitted) | Dynamically attaches a session's `EventBus` (or virtual subagent bus) onto an open multiplexed stream.                                                                                                     |
| `DELETE /events/multiplex/:streamId/subscriptions/:subscriptionId` | **process-global**                                                                                                                                                  | Idempotently detaches a subscription and aborts its server-side `EventBus` subscriber immediately.                                                                                                         |

#### Stream Authentication & Isolation

- `GET /events/multiplex` generates a UUID `streamId` and a 256-bit random `streamToken` (`randomBytes(32).toString('hex')`). Both are returned via response headers (`X-Qwen-SSE-Stream-Id`, `X-Qwen-Mux-Stream-Token`) and flushed immediately in the initial `mux_ready` SSE frame.
- `POST` and `DELETE` require header `X-Qwen-Mux-Stream-Token`, verified in constant time (`timingSafeEqual`). Missing/closed `streamId` returns `404 mux_stream_not_found`; invalid token returns `403 invalid_mux_stream_token`.
- Each physical multiplexed stream caps concurrent logical subscriptions (active + pending) at `MAX_SUBSCRIPTIONS_PER_MUX_STREAM = 64` (overflow returns `429 mux_subscription_limit_exceeded`). Duplicate `subscriptionId` (active or pending) on the same stream returns `409 duplicate_subscription_id`. If `DELETE` arrives while an async `POST` attach is still pending, the daemon records cancellation on the pending entry, aborts its signal immediately, and completes the pending `POST` with `404 mux_subscription_cancelled` without registering an orphan subscriber.

#### Multi-Workspace Runtime Resolution & Failure Semantics

Per-subscription runtime resolution in `POST /events/multiplex/:streamId/subscriptions` strictly obeys workspace isolation and **never falls back to the primary runtime**:

1. **When `workspace` is provided (`selected-runtime`):**
   - Check whether `workspace` matches a managed internal conversation entry (`entry.internal === true`): if inactive, return `503 conversation_runtime_unavailable`; if active, bind strictly to that internal runtime and open the subscription under `conversationRuntimeActivity` (also `503 conversation_runtime_unavailable` when that gate is not wired).
   - Otherwise resolve via `resolveWorkspaceEntryBySelector(workspaceRegistry, workspace)`:
     - Non-string / empty / over-long (> 4096 chars) selector → `400 invalid_workspace_selector`
     - Unregistered / unknown selector → `400 workspace_mismatch`
     - `entry.state !== 'active'` (`transitioning`, `draining`, `blocked`, `removed`) or missing runtime → `503 workspace_runtime_unavailable`
     - `!runtime.primary && !runtime.trusted` → `403 untrusted_workspace`
   - Look up `sessionId` (or virtual subagent under `runtime`) **exclusively** inside the resolved `runtime`. If absent, return `404 session_not_found`.
2. **When `workspace` is omitted (`live-session-owner`):**
   - Matches `GET /session/:id/events` identically: virtual subagent ids resolve via `resolveSubagentSessionRuntime`; regular sessions resolve via `requireSessionRuntime` (`not_found` → `404`, `ambiguous` → `500`, `untrusted` → `403`, `unavailable` → `503`).

#### Wire Protocol & Race-Free Delivery

- **Handshake frame** (`GET /events/multiplex` immediately flushes):
  ```json
  {
    "v": 1,
    "type": "mux_ready",
    "data": { "streamId": "<uuid>", "streamToken": "<hex>" }
  }
  ```
- **Session event envelope** (each event passes through the exact same redaction and timestamp stamping shared with `GET /session/:id/events`: workflow redaction on untrusted workspaces, SDK skill-detail omission, `_meta.serverTimestamp`):
  ```json
  {
    "v": 1,
    "type": "mux_event",
    "subscriptionId": "<subId>",
    "sessionId": "<sid>",
    "event": { "v": 1, "id": 42, "type": "...", "data": {} }
  }
  ```
- **Per-subscription termination control frame** (isolates one session's completion, terminal lifecycle end, eviction, or iterator error without disrupting healthy sibling panes on the same stream):
  ```json
  {
    "v": 1,
    "type": "mux_subscription_closed",
    "subscriptionId": "<subId>",
    "sessionId": "<sid>",
    "reason": "source_complete|event_bus_evicted|session_terminal|iterator_error"
  }
  ```
  On `event_bus_evicted`, the server first emits the `client_evicted` `mux_event` for that `subscriptionId`, then `mux_subscription_closed`, and removes only that subscription. On `session_closed` or `session_died`, the server forwards that event and closes the subscription cleanly with `reason: "session_terminal"` (distinct from `iterator_error`, so clients treat it as normal end-of-session rather than a transport failure).
- **Subscribe response** (`POST /events/multiplex/:streamId/subscriptions` → `200 OK`). `eventEpoch` is **conditional**: present for a real session whose epoch is available, absent for virtual-subagent subscriptions and when the epoch lookup fails:
  ```json
  {
    "subscriptionId": "<subId>",
    "sessionId": "<sid>",
    "streamId": "<uuid>",
    "eventEpoch": "<epoch, when available>"
  }
  ```
- **Zero-race client registration order:**
  1. Client generates `subscriptionId = randomUUID()` and registers its local per-subscription queue in `RestSseMultiplexer` **before** sending `POST`.
  2. Server attaches the `EventBus` subscriber and begins writing `mux_event` frames immediately while sending `200 OK` with `eventEpoch`.
  3. Client buffers any early `mux_event` frames arriving before `POST` resolves, then invokes `onSseStreamAccepted(streamId)`, `onEpoch(eventEpoch)` **when that field is present**, and `onEventStreamReady()` once `POST` succeeds, before yielding buffered and subsequent events in exact wire order. These callbacks run inside the teardown-owning `try`, so a throwing caller callback still releases the subscription and lets the shared stream idle-close.
  4. On `POST` failure (e.g. `404`, `403`, `429`, `503`), client removes the local queue and throws the exact `DaemonHttpError`. If `POST` hits `404 mux_stream_not_found` due to a narrow disconnect race, client reopens one fresh multiplexed stream and retries once.

#### Backpressure, Heartbeats, Occupancy & Cleanup

- **Serialized writer, backpressure & telemetry:** Each physical multiplexed stream maintains a single serialized write queue and shared `drain` / 60s `writer_idle_timeout` reaper (matching `sse-events.ts`: queues `client_evicted` frames, calls graceful `res.end()` with a 5s forced-close backstop so recovering readers observe the eviction frame). Only one 15s `: heartbeat\n\n` interval runs per physical stream rather than N intervals. Lifecycle telemetry (`qwen-code.daemon.sse.opened` / `.closed`) and slow-consumer diagnostics (`qwen-code.daemon.sse.slow_client_warning` / `.client_evicted`) match `GET /session/:id/events`. Workspace attribution is per-subscription: the two subscription routes are declared `attribution: 'handler_resolved'` so `setDaemonTelemetryWorkspace` records the resolved owning runtime, while the shared `GET /events/multiplex` span stays process-global (it can serve several workspaces and therefore keeps request-derived attribution).
- **Per-session queue isolation (server & client):** Each subscribed session keeps its own server-side `EventBus` subscriber queue and `maxQueued` bound, AND its own client-side per-subscription buffer cap (`opts.maxQueued ?? 256`) inside `RestSseMultiplexer`; a slow or stalled pane is evicted individually (`Session event queue overflow` + `DELETE`) without unbounded client memory growth or disrupting healthy sibling panes.
- **Admission & occupancy accounting:** `GET /events/multiplex` calls `checkSseAdmission` and `countSseStream('restEvents', req, res)`. Six concurrent Split View panes count as **1** `restEvents` connection instead of 6. On socket `close` / `error` / `writer_idle_timeout`, the stream aborts all child subscription `AbortController`s and releases its single occupancy slot.
- **Client single-flight & idle teardown:** `RestSseMultiplexer` coalesces concurrent stream opens (including simultaneous reconnect of 6 panes after a network blip) into **1** `GET /events/multiplex` request. When active subscriptions and in-flight subscribes drop to 0, it closes the stream immediately if `document.visibilityState === 'hidden'` or after a short 1.5s grace window otherwise; `RestSseTransport.dispose()` closes immediately with no lingering timers.

## 4. Risks & Mitigations

| Risk                                                                                                         | Mitigation                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Head-of-line stalling if one pane is slow to read                                                            | All panes live in the same browser JS runtime reading one `ReadableStream`; per-pane processing is bounded and `EventBus` queues stay isolated per session on the daemon. If the TCP socket truly stalls for 60s, `writer_idle_timeout` reaps the dead stream and panes reconnect cleanly via `Last-Event-ID`. |
| Missing `splitApprovalNotice` for an outer session not in Split View                                         | Outer SSE is suspended **only** when `splitSessionIds.includes(connection.sessionId)`, and existing outer store state is never wiped on suspension.                                                                                                                                                            |
| Cross-workspace data leak or silent fallback to primary runtime                                              | `POST` enforces strict `selected-runtime` checks when `workspace` is supplied and strict `live-session-owner` checks when omitted; unknown/untrusted/inactive runtimes fail closed with typed HTTP errors.                                                                                                     |
| `ts-file-size-ratchet.json` regressions in large files (`server.ts`, `DaemonSessionProvider.tsx`, `App.tsx`) | All multiplexing server logic lives in new `sse-events-multiplex.ts`; client multiplexing lives in new `sse-multiplexer.ts`; suspension state lives in `session-event-stream.ts`. Edits to large existing files stay minimal and verified against `ts-file-size-ratchet.test.js`.                              |

## 5. Validation Plan & Acceptance Criteria

### Automated Verification

1. **Daemon unit tests (`packages/cli/src/serve/routes/sse-events-multiplex.test.ts`):**
   - Multi-session event routing, dynamic subscribe/unsubscribe, single `sse-occupancy` slot accounting (`restEvents === 1` for 6 concurrent sessions, returns to 0 on disconnect).
   - Multi-workspace isolation: selected-runtime routing across two workspaces, unknown (`400`), untrusted (`403`), bootstrapping/draining/removed (`503`), session in other workspace (`404`, never falls back to primary), omitted workspace live-session-owner semantics.
   - Stream token validation (`403`), unknown stream (`404`), duplicate subscription id (`409`), per-stream subscription cap (`429`), single-subscription `client_evicted` isolation without breaking sibling sessions, `Last-Event-ID` incremental replay and `epoch` mismatch (`epoch_reset`).
   - Contract suites: `telemetry-catalog.test.ts`, `capability-parity.test.ts`, `capabilities-docs-contract.test.ts`, `rest-integration-docs-contract.test.ts`, `scripts/tests/ts-file-size-ratchet.test.js`.
2. **SDK unit tests (`packages/sdk-typescript/test/unit/sse-multiplexer.test.ts` & `RestSseTransport.test.ts`):**
   - Single-flight stream open across 6 concurrent `subscribeEvents` calls (1 `GET /events/multiplex`, 6 `POST` subscriptions).
   - Race-free buffering of events arriving before `POST` resolves, preserving `onEpoch` before first yielded event.
   - Per-subscription unsubscribe (`DELETE`), zero-subscription idle close, hidden-page immediate close, disconnect fan-out and single-flight reconnect with preserved `Last-Event-ID`.
   - Backward compatibility: legacy daemon without `session_events_multiplex` uses `GET /session/:id/events`; unexpected 404 on `/events/multiplex` automatically degrades to `GET /session/:id/events`.
3. **Web Shell unit tests (`DaemonSessionProvider`, `WorkspaceSessionProvider`, `SplitView`, `App`):**
   - Block the multiplex GET or the subscription POST and cleanup DELETE. Verify that a session event arrives without a health probe. Block both stream types and verify that Web Shell reports the outage and probes the daemon.
   - Outer SSE suspends when `mainView === 'split'` and outer session is in `splitSessionIds`, resumes incrementally via `Last-Event-ID` on exit or pane removal without triggering `/load`.
   - Outer SSE stays active when outer session is _not_ in `splitSessionIds`, preserving `splitApprovalNotice` for background approvals.
4. **Real Isolated `qwen serve` HTTP/1.1 Verification:**
   - Start a real isolated `qwen serve` instance over HTTP/1.1.
   - Measure before/after concurrent SSE connections and `GET /daemon/status` `streamOccupancy` with 6 simultaneous sessions subscribed through a shared `DaemonClient`.
   - Verify concurrent REST calls (`GET /daemon/status`, `GET /workspaces/:ws/sessions`, session operations) experience zero head-of-line queuing under a 6-socket HTTP/1.1 client agent cap (`http.Agent({ maxSockets: 6 })`).
   - Verify dynamic add/remove pane subscriptions, stream disconnect + `Last-Event-ID` incremental catch-up, and legacy capability fallback.

### Measured Real HTTP/1.1 Results

Verified on an isolated real `qwen serve` HTTP/1.1 daemon with 6 distinct live sessions and a browser-equivalent `http.Agent({ keepAlive: true, maxSockets: 6 })` connection pool (2026-12-10):

| Metric                                                       | Legacy Per-Session SSE (Before)     | Multiplexed SSE (After)                                            |
| ------------------------------------------------------------ | ----------------------------------- | ------------------------------------------------------------------ |
| Physical SSE connections for 6 active panes                  | `6` (`GET /session/:id/events` × 6) | **`1`** (`GET /events/multiplex` × 1 + 6 `POST` subscriptions)     |
| Daemon `streamOccupancy.bySurface.restEvents`                | `6`                                 | **`1`** (−83.3%)                                                   |
| Concurrent REST under `maxSockets: 6`                        | **Blocked** (timed out at 500 ms)   | **0 blocked** (12/12 `200 OK`; p50 `53.65 ms`, p95/max `99.52 ms`) |
| Dynamic pane remove + add (`DELETE` + `POST`)                | Opens/closes separate TCP stream    | Reuses exact same physical `streamId` (`restEvents === 1`)         |
| Cross-workspace isolation (`workspaceB` for primary session) | N/A                                 | `404 session_not_found` (never falls back to primary)              |
| Unregistered workspace selector                              | N/A                                 | `400 workspace_mismatch` (never falls back to primary)             |
| Reconnect of 2 panes with `Last-Event-ID` + `epoch`          | 2 physical streams                  | Single-flight **1** physical stream (`restEvents === 1`)           |
| Post-teardown `streamOccupancy.total`                        | `0`                                 | **`0`** (zero leaked slots)                                        |
