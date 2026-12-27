# TypeScript SDK Daemon Client

## Overview

`packages/sdk-typescript/src/daemon/` is the **TypeScript SDK's daemon client**. It is the canonical way to connect to a running `qwen serve` daemon from any TypeScript / JavaScript host (the CLI's own TUI adapter, channel bot backends, the VS Code IDE companion, custom scripts, and server-side web backends). All other adapters depend on it.

The package layout is intentionally small:

| File                     | Surface                                                                                                                        |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `index.ts`               | Public barrel (`DaemonClient`, `DaemonSessionClient`, `DaemonAuthFlow`, `parseSseStream`, event reducers, types).              |
| `DaemonClient.ts`        | Low-level HTTP/SSE facade — one method per `qwen-serve-protocol.md` route.                                                     |
| `DaemonSessionClient.ts` | Session-scoped wrapper with SSE replay tracking.                                                                               |
| `DaemonAuthFlow.ts`      | High-level OAuth device-flow helper.                                                                                           |
| `sse.ts`                 | `parseSseStream` (NDJSON / SSE framing parser).                                                                                |
| `events.ts`              | `asKnownDaemonEvent`, `reduceDaemonSessionEvent`, `reduceDaemonAuthEvent` (see [`09-event-schema.md`](./09-event-schema.md)).  |
| `types.ts`               | `DaemonCapabilities`, `DaemonSession`, `DaemonEvent`, `PermissionResponse`, `PromptResult`, MCP / agent / memory / auth types. |

The walkthrough example is at [`../examples/daemon-client-quickstart.md`](../examples/daemon-client-quickstart.md); this doc is the architecture and contract reference.

## Responsibilities

- Provide one TypeScript method per daemon HTTP route.
- Stamp the bearer token + `X-Qwen-Client-Id` correctly on every request.
- Compose per-call timeouts with caller-supplied `AbortSignal` (without killing long-lived SSE).
- Stream and parse SSE frames into typed `DaemonEvent`s.
- Track `lastSeenEventId` per session so reconnects replay correctly.
- Expose a device-flow auth surface that polls at daemon-supplied intervals.

## Architecture

### `DaemonClient` (`DaemonClient.ts`)

Constructor:

```ts
new DaemonClient({
  baseUrl: string,                  // default 'http://127.0.0.1:4170'
  token?: string,
  fetch?: typeof globalThis.fetch,  // injectable for tests
  fetchTimeoutMs?: number,          // 0 = disabled; default DEFAULT_FETCH_TIMEOUT_MS
});
```

Method groups (every method takes an optional `clientId` to stamp `X-Qwen-Client-Id`):

| Group               | Methods                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Plumbing            | `health()`, `capabilities()`, `auth` (lazy `DaemonAuthFlow` accessor)                                                                                                                                                                                                                                                                                                                                                                                                         |
| Sessions            | `createOrAttachSession`, `loadSession`, `resumeSession`, `listSessions`, `closeSession`, `setSessionMetadata`, `getSessionContext`, `getSessionSupportedCommands`, `setSessionApprovalMode`, `setSessionModel`                                                                                                                                                                                                                                                                |
| Prompting           | `prompt`, `cancel`, `heartbeat`                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Events              | `subscribeEvents` (SSE generator), `subscribeEventsStream` (raw response)                                                                                                                                                                                                                                                                                                                                                                                                     |
| Permissions         | `respondToPermission`, `respondToSessionPermission`                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Workspace snapshots | `getWorkspaceMcp`, `getWorkspaceSkills`, `getWorkspaceProviders`, `getWorkspaceEnv`, `getWorkspacePreflight`                                                                                                                                                                                                                                                                                                                                                                  |
| Workspace mutations | `addWorkspace`, `updateWorkspace`, `writeWorkspaceMemory`, `readWorkspaceMemory`, `rememberWorkspaceMemory`, `getWorkspaceMemoryRememberTask`, `forgetWorkspaceMemory`, `getWorkspaceMemoryForgetTask`, `dreamWorkspaceMemory`, `getWorkspaceMemoryDreamTask`, `listWorkspaceAgents`, `getWorkspaceAgent`, `createWorkspaceAgent`, `updateWorkspaceAgent`, `deleteWorkspaceAgent`, `setWorkspaceToolEnabled`, `setWorkspaceSkillEnabled`, `restartMcpServer`, `initWorkspace` |
| Files               | `readFile`, `readFileBytes`, `writeFile`, `editFile`, `listDirectory`, `globPaths`, `statPath`                                                                                                                                                                                                                                                                                                                                                                                |
| Auth                | `startDeviceFlow`, `pollDeviceFlow`, `cancelDeviceFlow`, `getAuthStatus`                                                                                                                                                                                                                                                                                                                                                                                                      |

### `fetchWithTimeout`

Every request goes through `fetchWithTimeout`. Critical details:

- **Body read is inside the timer scope.** Previous implementations cleared the timer when headers arrived; if a proxy stalled mid-body, `await res.json()` could hang past `fetchTimeoutMs`. The current shape passes the body-reading code as a callback so the timer covers both header arrival AND body consumption.
- **`perCallTimeoutMs`** lets a single call override the client-wide default. The most visible caller is `restartMcpServer`: the SDK uses `MCP_RESTART_DEFAULT_TIMEOUT_MS = 330_000` (5 min 30s). The daemon's own `MCP_RESTART_TIMEOUT_MS` is exactly 300s; if the client matched that value, a restart that completes near 300s could lose the race while the daemon serializes and sends its structured response, causing a false-positive `TimeoutError`. The extra 30s covers serialization, network transfer, and decode on both sides. Callers that need a tighter budget can pass `timeoutMs`; passing `0` disables the timeout.
- **`AbortSignal.any`** composes caller-supplied signal with the per-call timer signal, so caller cancellation and per-call timeout both abort cleanly.
- **`AbortController` + cancellable `setTimeout`** instead of `AbortSignal.timeout()` so fast-resolving requests do not leak pending timers on the event loop. Timer is cleared in `finally`.
- **Streaming endpoints (`subscribeEvents`) bypass the timeout** — long-lived SSE must not be killed by it.

### `DaemonSessionClient` (`DaemonSessionClient.ts`)

Binds one session and automatically tracks `lastSeenEventId` so SSE replay and reconnect work without extra caller state.

```ts
class DaemonSessionClient {
  readonly client: DaemonClient;
  readonly session: DaemonSession;
  readonly state: DaemonSessionState;
  private lastSeenEventId: number | undefined;

  static createOrAttach(client, req?): Promise<DaemonSessionClient>;
  static load(client, sessionId, req?): Promise<DaemonSessionClient>;
  static resume(client, sessionId, req?): Promise<DaemonSessionClient>;

  events(opts?: DaemonSessionSubscribeOptions): AsyncIterable<DaemonEvent>;
  prompt(req: PromptRequest): Promise<PromptResult>;
  cancel(): Promise<void>;
  respondToPermission(...): Promise<PermissionResponse>;
  setModel(modelServiceId): Promise<SetModelResult>;
  heartbeat(): Promise<HeartbeatResult>;
  setMetadata(metadata): Promise<SessionMetadataResult>;
  close(): Promise<void>;
}
```

`events()` proxies `client.subscribeEvents` with `resume: true` by default — it passes the tracked `lastSeenEventId` so reconnects replay from where the previous subscription stopped. Every yielded event bumps `lastSeenEventId`.

### `DaemonAuthFlow` (`DaemonAuthFlow.ts`)

```ts
class DaemonAuthFlow {
  start(opts: { providerId, ... }): Promise<DaemonAuthFlowHandle>;
}
interface DaemonAuthFlowHandle {
  deviceFlowId: string;
  providerId: string;
  expiresAt: string;
  verificationUrl: string;
  userCode: string;
  awaitCompletion(opts?): Promise<DaemonAuthDeviceFlowState>;
  cancel(): Promise<void>;
}
```

`awaitCompletion()` polls `GET /workspace/auth/device-flow/:id` at the daemon-supplied `intervalMs` until the flow becomes `authorized`, `failed`, or `cancelled`. It is lazily constructed via `client.auth` so clients that never touch auth incur no allocation cost.

### `parseSseStream` (`sse.ts`)

Turns a `Response.body` (`ReadableStream<Uint8Array>`) into `AsyncIterable<DaemonEvent>`. Handles:

- LF and CRLF framing.
- Buffer overflow cap (16 MiB) — defensive bound against a daemon emitting a single absurdly large frame.
- AbortSignal wiring — abort closes the stream and the iterator.
- Comment-only frames and unknown event types (passed through as `DaemonEvent`; SDK consumers narrow downstream via `asKnownDaemonEvent`).

### Types (`types.ts`)

Notable exports: `DaemonCapabilities`, `DaemonSession` (`{ sessionId, workspaceCwd, attached, clientId?, createdAt? }`), `DaemonEvent`, `DaemonSessionState`, `DaemonSessionContextStatus`, `DaemonSessionSupportedCommandsStatus`, `PermissionResponse`, `PromptResult`, `HeartbeatResult`, `SetModelResult`, `SessionMetadataResult`, plus MCP / agent / memory / auth result types. Managed workspace memory task types include `DaemonWorkspaceMemoryRememberTask`, `DaemonWorkspaceMemoryForgetTask`, and `DaemonWorkspaceMemoryDreamTask`.

Workspace managed-memory task helpers:

```ts
await client.rememberWorkspaceMemory('Use strict TypeScript.', {
  contextMode: 'workspace',
});
await client.getWorkspaceMemoryRememberTask('remember-...');

await client.forgetWorkspaceMemory('old preference');
await client.getWorkspaceMemoryForgetTask('forget-...');

await client.dreamWorkspaceMemory();
await client.getWorkspaceMemoryDreamTask('dream-...');
```

Workspace skill toggles are available on both client shapes:

```ts
await client.setWorkspaceSkillEnabled('review', false, {
  clientId: 'dashboard-1',
});
await client
  .workspaceByCwd('/work/secondary')
  .setWorkspaceSkillEnabled('review', true, { clientId: 'dashboard-1' });
```

Pre-flight `capabilities.features.includes('workspace_skill_settings_toggle')`. The typed `DaemonSkillToggleResult` reports the trimmed requested `skillName`, whether disk state `changed`, activation state (`applied`, `deferred`, `reconciling`, or `partial`), and refreshed/failed session counts. `reconciling` means the write was persisted and the workspace coordinator queued the runtime refresh. The write is settings-only and does not require the name to appear in `DaemonWorkspaceSkillStatus`; that status type's optional false-only `userInvocable` field remains useful for rendering the live catalog but does not gate persistence. The retired `workspace_skill_toggle` tag described the earlier catalog-validated behavior and is not advertised for this contract.

For batch changes, pre-flight `workspace_skill_settings_batch_toggle` and call either client shape with the same contract. The routes and request bodies are unchanged:

```ts
await client.setWorkspaceSkillsEnabled(['review', 'deploy'], false, {
  clientId: 'dashboard-1',
});
await client
  .workspaceByCwd('/work/secondary')
  .setWorkspaceSkillsEnabled(['review', 'deploy'], true);
```

`DaemonSkillBatchToggleResult` contains ordered `results`, a compatibility `errors` array, and batch-level activation/session-refresh counts. Current daemons process every structurally valid name in request order, persist all resulting declaration changes together in at most one locked settings write, refresh active sessions once when anything changed, and return an empty `errors` array without consulting the loaded Skill catalog. Enabling records an explicit workspace `skills.enabled` opt-in even for names not yet installed, so it can override Extension-internal disablement; an identical repeated declaration remains a no-op. The error item types remain available so the SDK can still decode responses from older daemons. The method throws on a non-200 response.

`installWorkspaceSkill`, `deleteWorkspaceSkill`, `setWorkspaceSkillEnabled` and `setWorkspaceSkillsEnabled` use native REST even when the client negotiates ACP HTTP or WebSocket for other operations. Single and batch toggles follow the same rule on workspace-qualified clients. These mutations have no supported ACP methods; REST preserves the configured daemon base path, authentication and normal HTTP error handling; the single and batch toggles also forward the caller's optional `clientId`.

Explicit Skill and Extension refreshes accept optional `sessionIds`:

```ts
await client.refreshWorkspaceSkills(
  { sessionIds: ['session-1'] },
  'dashboard-1',
);
await client.refreshExtensions('dashboard-1', { sessionIds: ['session-1'] });

const workspace = client.workspaceByCwd('/work/secondary');
await workspace.refreshSkillRuntime(
  { sessionIds: ['session-2'] },
  'dashboard-1',
);
const refresh = await workspace.refreshExtensionRuntime('dashboard-1', {
  sessionIds: ['session-2'],
});
await client.waitForExtensionOperation(refresh);
```

Omitting `sessionIds` refreshes every live session in the selected runtime; `[]` selects none. Duplicate IDs refresh once. Unknown IDs and IDs owned by another workspace return HTTP 404 before refresh begins. Selection controls immediate session refresh and command notifications; shared runtime caches can change, and automatic reconciliation can still refresh other sessions later. Existing Skill toggles, Extension activation calls and automatic refresh callers retain their behavior.

The new Skill methods always require `workspace_session_refresh` and return `DaemonSkillRefreshResult` with `sessionsRefreshed`, `sessionsFailed`, `configsRefreshed`, `configsFailed` and `reason: 'all'`. Extension methods check that capability only when `sessionIds` is supplied, including `[]`, so an older daemon cannot ignore a selection and refresh everything. Existing `refreshExtensions(clientId?)` and `refreshExtensionRuntime(clientId?)` calls keep their argument order and send `{}` without an additional capability request. Primary Extension refresh returns synchronous counts; qualified Extension refresh still returns an asynchronous operation handle. A selected Extension refresh never advances the workspace-wide applied generation.

V2 Extension batch activation retains the asynchronous Extension operation model. Pre-flight `extension_batch_activation_v2`, submit a global default batch or a selected-workspace override batch, then poll it with the existing operation helper:

```ts
const globalHandle = await client.setExtensionDefaultActivations(
  ['formatter', 'review-tools'],
  'disabled',
  'dashboard-1',
);
const workspaceHandle = await client
  .workspaceByCwd('/work/secondary')
  .setExtensionActivations(
    ['formatter', 'review-tools'],
    'inherit',
    'dashboard-1',
  );
const operation = await client.waitForExtensionOperation(workspaceHandle);
```

The terminal operation result contains ordered `results`. Targets do not need to be installed when setting `enabled` or `disabled`: the daemon stores a name declaration and preserves that activation policy when an Extension with that name is installed later. All changed targets share one Extension Store generation. When `extension_activation_explicit_refresh` is advertised, activation operations finish after the durable policy commit without refreshing active sessions. A caller that needs immediate application should then submit `workspace.refreshExtensionRuntime()` for each workspace whose sessions must apply the change immediately; the refresh is a separate operation and may be awaited or left in the background. A global default batch changes the default activation every registered workspace inherits unless that workspace holds an exact override for the name (or matches a legacy path rule), and it has no single refresh covering every runtime; a workspace batch changes only the selected trusted runtime. Older daemons already refresh inside the activation operation, so clients must not submit the extra refresh unless the capability is present. The 30-second generation reconciler remains an independent eventual-convergence path for workspaces the caller did not refresh. Workspace `inherit` clears the exact override but does not create a declaration for an unknown name; an all-unknown clear succeeds as a no-op. Singular activation methods remain installed-only.

For workspace-internal Extension Skill switches, preflight `extension_state` and use the resource-grouped REST methods. These do not write Skill settings or activate a disabled parent Extension:

```ts
const workspace = client.workspaceByCwd('/work/secondary');
const state = await workspace.extensionState(extensionId);
const handle = await workspace.setExtensionState(extensionId, {
  skills: [
    { name: 'review', state: 'enabled' },
    { name: 'deploy', state: 'disabled' },
  ],
});
const updated = await client.waitForExtensionOperation(handle);
```

`WorkspaceExtensionState` reports manifest defaults, exact workspace overrides and effective settings-aware state. The operation returns ordered `resourceStates.skills` and may succeed with refresh warnings. Only the `skills` group is supported. Do not downgrade these calls to `setWorkspaceSkillEnabled`, which writes higher-priority settings instead.

Workspace display names are optional presentation metadata. Pre-flight `capabilities.features.includes('workspace_display_name')`; workspace ids and canonical paths remain the only selectors, and duplicate display names are valid.

```ts
const workspace = await client.addWorkspace('/srv/repos/payments', {
  persist: true,
  displayName: 'Payments Production',
});

await client.updateWorkspace(workspace.id, {
  displayName: 'Payments',
});
await client.updateWorkspace(workspace.id, { displayName: null });
```

`addWorkspace` accepts `displayName?: string` and returns it when set. `updateWorkspace` accepts an ID or cwd selector and `{ displayName: string | null }`; `null` clears the name. Names are limited to 256 characters after trimming and reject internal C0/DEL control characters. A process-local workspace keeps its name only for the current daemon process; matching persistent registrations are updated through the existing store. `DaemonWorkspaceCapability.displayName` remains optional so the SDK continues to interoperate with older daemons.

## Workflow

### Create-or-attach + first prompt

```mermaid
sequenceDiagram
    autonumber
    participant App as App code
    participant SC as DaemonSessionClient
    participant DC as DaemonClient
    participant D as Daemon

    App->>SC: DaemonSessionClient.createOrAttach(client, {clientId: 'alice'})
    SC->>DC: client.createOrAttachSession({}, 'alice')
    DC->>D: POST /session<br/>Authorization: Bearer ...<br/>X-Qwen-Client-Id: alice
    D-->>DC: {sessionId, attached, clientId}
    DC-->>SC: DaemonSession
    SC-->>App: DaemonSessionClient

    App->>SC: prompt({...})
    SC->>DC: client.prompt(sessionId, req, 'alice')
    DC->>D: POST /session/:id/prompt
    D-->>DC: {result}
    DC-->>SC: PromptResult
```

### Subscribe with replay

```mermaid
sequenceDiagram
    autonumber
    participant App as App code
    participant SC as DaemonSessionClient
    participant DC as DaemonClient
    participant D as Daemon
    participant P as parseSseStream

    App->>SC: for await (e of session.events())
    SC->>DC: client.subscribeEvents(sessionId, {lastEventId: <tracked>}, 'alice')
    DC->>D: GET /session/:id/events<br/>Last-Event-ID: 42
    D-->>DC: SSE bytes (replay then live)
    DC->>P: parseSseStream(res.body, signal)
    loop per frame
        P-->>SC: DaemonEvent
        SC->>SC: bump lastSeenEventId
        SC-->>App: DaemonEvent
        App->>App: asKnownDaemonEvent + reduce
    end
```

### Device-flow auth

```mermaid
sequenceDiagram
    autonumber
    participant App as App
    participant AF as DaemonAuthFlow
    participant DC as DaemonClient
    participant D as Daemon

    App->>AF: start({providerId: 'qwen-oauth'})
    AF->>DC: client.startDeviceFlow(...)
    DC->>D: POST /workspace/auth/device-flow
    D-->>DC: {deviceFlowId, verificationUrl, userCode, intervalMs, expiresAt}
    DC-->>AF: handle
    AF-->>App: handle (with awaitCompletion())
    App->>AF: handle.awaitCompletion()
    loop until done
        AF->>D: GET /workspace/auth/device-flow/:id
        D-->>AF: {status: 'pending' | 'authorized' | ...}
        AF->>AF: setTimeout(intervalMs)
    end
    AF-->>App: final state
```

`qwen-oauth` is the legacy v1 provider identifier. Qwen OAuth free tier was
discontinued on 2026-04-15, so new clients should prefer a currently supported
auth provider when one is available.

## State & Lifecycle

- `DaemonClient` is connection-less; nothing happens at construction. Every method opens a fresh `fetch`.
- `DaemonSessionClient` retains `lastSeenEventId` across `events()` invocations; reconnects replay from the last seen.
- `DaemonAuthFlow` is lazy — `client.auth` constructs it on first access.
- The SSE iterator closes when (a) the daemon ends the stream, (b) `AbortSignal.abort()` fires, (c) the consumer breaks out of the `for await`, or (d) the buffer overflow cap (16 MiB) is hit.

## Dependencies

- `globalThis.fetch` (Node 18+ built-in, browser, undici, etc.). Injectable per `DaemonClient` for tests.
- Native `AbortController` / `AbortSignal.any` / `setTimeout`.
- No transitive dependencies on `@qwen-code/qwen-code-core` or `@qwen-code/acp-bridge` — the SDK package is fully decoupled so external consumers do not pull in the daemon's internals.

## `ui/*` subpackage ([#4328](https://github.com/QwenLM/qwen-code/pull/4328) + [#4353](https://github.com/QwenLM/qwen-code/pull/4353))

The SDK also exports `packages/sdk-typescript/src/daemon/ui/`, a host-neutral
set of primitives that turn daemon events into transcript blocks:

- `normalizeDaemonEvent(evt)` maps the 53 known daemon wire events into 43 UI-friendly `DaemonUiEventType` values; unmodeled or malformed events normalize to `debug`.
- `createDaemonTranscriptState()` plus `reduceDaemonTranscriptEvents(state, events)` projects UI events into `DaemonTranscriptBlock[]`.
- `createDaemonTranscriptStore()` wraps subscribe / dispatch.
- `render.ts` / `terminal.ts` provide HTML and terminal baseline renderers, while `toolPreview.ts` produces tool-call summaries.
- Selectors include `selectTranscriptBlocksOrderedByEventId`, `selectPendingPermissionBlocks`, `selectCurrentTool`, `selectApprovalMode`, `selectToolProgress`, `selectSubagentChildBlocks`, `formatMissedRange`, and `formatBlockTimestamp`.
- Public constants include `DAEMON_PLAN_TOOL_CALL_ID`.
- `conformance.ts` contains the cross-host consistency test suite.

The first production consumer is `packages/web-shell/client/daemon/` through React's
`DaemonSessionProvider`. See [`14-cli-tui-adapter.md`](./14-cli-tui-adapter.md)
for the detailed architecture, glossary, selector table, and relationship to
the legacy `DaemonTuiAdapter`.

The subpackage is exported from the `@qwen-code/sdk/daemon` subpath. Existing
code that does `import { DaemonClient }` is unaffected.

## `Last-Event-ID` Reconnect with the SDK

### Automatic Tracking via `DaemonSessionClient`

`DaemonSessionClient` tracks `lastSeenEventId` internally. Each yielded event with a numeric `id` bumps the cursor. Subsequent `events()` calls automatically pass the tracked id as `Last-Event-ID`, so reconnect-with-replay works without extra caller state:

```ts
import { DaemonClient, DaemonSessionClient } from '@qwen-code/sdk/daemon';

const client = new DaemonClient({ baseUrl: 'http://127.0.0.1:4170', token });
const session = await DaemonSessionClient.createOrAttach(client);

// First subscription — starts live (or from ring start for new sessions).
for await (const event of session.events()) {
  console.log(event.type, event.id);
  // session.lastEventId is bumped on each id-bearing frame.
  if (shouldStop(event)) break;
}

// Reconnect — automatically sends Last-Event-ID: <last seen id>.
// The daemon replays missed events from the ring, then goes live.
for await (const event of session.events()) {
  // Replay frames arrive first, then a synthetic `replay_complete`,
  // then live events.
  handleEvent(event);
}
```

### Manual Reconnect with `DaemonClient`

For lower-level control, use `DaemonClient.subscribeEvents` directly and manage the cursor yourself:

```ts
const client = new DaemonClient({ baseUrl: 'http://127.0.0.1:4170', token });

let cursor: number | undefined; // undefined = live-only on first connect

async function* subscribe(sessionId: string, signal: AbortSignal) {
  for await (const event of client.subscribeEvents(sessionId, {
    lastEventId: cursor,
    signal,
  })) {
    // Only id-bearing frames advance the cursor.
    if (event.id !== undefined) {
      cursor = event.id;
    }
    // Handle ring-eviction gap.
    if (event.type === 'state_resync_required') {
      // State is stale — reload the daemon's bounded replay snapshot window.
      await client.loadSession(sessionId);
      continue;
    }
    if (event.type === 'history_truncated') {
      // Informational only. Render a status notice, then continue applying
      // the retained replay events; do not trigger another reload.
    }
    yield event;
  }
}
```

### Reconnect with Retry Loop

The SDK does **not** auto-retry on network failure. Implement a retry loop around `events()`:

```ts
async function resilientSubscribe(session: DaemonSessionClient) {
  const MAX_RETRIES = 10;
  const BASE_DELAY_MS = 1000;

  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      // `resume: true` (default) passes the tracked lastSeenEventId.
      for await (const event of session.events()) {
        attempt = 0; // reset on successful event
        handleEvent(event);
      }
      break; // clean stream end
    } catch (err) {
      const delay = BASE_DELAY_MS * 2 ** Math.min(attempt, 5);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}
```

On reconnect the daemon replays events with `id > lastSeenEventId` from its bounded ring (default 8000 events). If the gap exceeds the ring, a `state_resync_required` frame signals the client to call `loadSession` and rebuild from the current bounded replay snapshot window. That snapshot may begin with `history_truncated`; treat it as an operator-visible status marker, not as another resync request.

`history_truncated.fullTranscriptAvailable` is a boolean capability flag. When it is `true`, callers can page the full active persisted replay with `DaemonClient.getSessionTranscriptPage(sessionId, { cursor, limit })`; when it is `false`, clients should keep rendering the bounded replay normally.

When `workspace_persisted_transcript` is advertised, `client.workspaceById(workspaceId).getSessionTranscriptPage(sessionId, { cursor, limit })` reads the selected registered workspace without attaching to ACP. The workspace-qualified method always uses native REST even if the client has a replaceable transport; its cursor expires when the daemon restarts.

When `workspace_session_export` is advertised, `client.workspaceById(workspaceId).exportSession(sessionId, { format })` or `client.workspaceByCwd(workspaceCwd).exportSession(...)` exports the selected trusted workspace's active persisted transcript. It returns the existing `DaemonSessionExportResult`, preserves optional client identity and client-wide fetch timeout behavior, and always uses native REST even if the client has a replaceable transport. Do not infer this method's server support from `session_export` or `workspace_qualified_rest_core`; older daemons keep primary-only export.

When `workspace_archived_session_export` is advertised, use `client.workspaceById(workspaceId).exportArchivedSession(sessionId, { format })` or the corresponding `workspaceByCwd` method to export only the selected workspace's archived persisted transcript. The method uses the same result type and native REST behavior as active export, but it never falls back to an active session; support cannot be inferred from any active export capability.

Workspace list pages, batch catalog entries and `sessionStatus()` preserve optional `DaemonSessionSummary.lastUserPromptAt`. It is the recorded ISO time of the latest genuine user input on the effective main branch, including persisted human mid-turn, attachment and voice input. It is independent of activity `updatedAt`; older daemons or sessions without a qualifying record omit it. Clients must not substitute creation time, activity time or current time when it is absent. Cold reads recover the value from persisted history; subsequent persisted human input updates daemon memory, so assistant-only appends do not cause full transcript rescans for this field. Set `sortBy: 'lastUserPromptAt'` on `listWorkspaceSessionsPage`, qualified workspace lists, `listSessionsCatalog` options or `listStandaloneSessionsPage` for descending question order across the complete candidate set before paging. SDK calls preflight `session_last_user_prompt_sort` and reject older daemons that lack it. Unknown question times sort last with session-id ties; organized views keep pinned rows first. Reusing a cursor with a different sort is invalid. Omitting `sortBy` or selecting `updatedAt` preserves default behavior. Memory-only live-state responses remain unchanged.

When `workspace_session_live_state` is advertised, `client.getWorkspaceSessionLiveState(workspaceCwd)` or the scoped `client.workspaceById(workspaceId).getSessionLiveState()` / `client.workspaceByCwd(workspaceCwd).getSessionLiveState()` reads the selected trusted workspace's memory-only live-session snapshot plus its catalog version, returning `DaemonWorkspaceSessionLiveState` (`{ v: 1, catalogVersion: DaemonSessionCatalogVersion, sessions: DaemonSessionLiveState[] }`). These methods always use native REST with bearer authentication and an encoded workspace selector, preserve optional client identity, and use the existing short-request timeout. They do not call `requireCapability()` — a capability probe on every poll would double request volume — so consumers pre-flight `workspace_session_live_state` once from their already-loaded capabilities and fall back to existing catalog polling when the tag is absent. Do not infer support from `workspace_qualified_rest_core`. Each `DaemonSessionLiveState` carries an optional `updatedAt` activity watermark that lets a consumer refresh the recency of a catalog row it already holds instead of reloading the catalog after a completed turn; unanswered question-restoration turns (including automatic abandonment) preserve its previous value; it is absent before the first eligible running-turn terminal in the current bridge and after a daemon or runtime replacement, so a consumer must keep its existing catalog fallback for a missing value rather than treating absence as unsupported.

When `workspace_session_live_state_batch` is advertised, `client.getSessionsLiveState({ workspaces: ['workspace-a', '/work/b'] }, { signal, timeoutMs })` reads complete memory-only snapshots for 1–100 explicitly selected registered workspaces (advertised via `limits.maxSessionLiveStateBatchWorkspaces`; older daemons cap at 20) through one authenticated native REST `POST /sessions/live-state` request. Selectors are workspace ids or absolute cwd paths. The result is `DaemonSessionLiveStateBatchResult`, with one ordered `DaemonSessionLiveStateBatchSnapshot | DaemonSessionLiveStateBatchError` per selector. A successful entry adds the original `workspace` selector and canonical `workspaceId` and `cwd` to the existing `{ v: 1, catalogVersion, sessions }` snapshot; a failed entry carries `error: { code, message, status }` and resolved identity when available, never an empty successful snapshot. The optional second argument controls cancellation and per-call timeout without entering the request body. Pre-flight this distinct capability once from already-loaded capabilities and use single-workspace live-state reads on older daemons. The method does not probe capabilities or automatically fan out.

When `restart_recovery` is advertised, `client.getRestartRecoveries({ workspaces, sinceMs? }, { signal, timeoutMs })` lists sessions whose recovery classification is interrupted through one native REST `POST /sessions/recovery` request: an undismissed prompt is still `in_flight` and unsuperseded, or no such `in_flight` remains and the newest undismissed terminal is a lifecycle interruption. A session dismissed through `client.dismissRestartRecoveries` is omitted from later listings even while its newest prompt record remains unsettled, until a newer prompt id is admitted and interrupted. Suppression is bounded by the same 64 KiB classification tail as the rest of the scan: the scan is single-read, so once further traffic pushes the watermark out of that window, a later cold-load reconciliation that appends a lifecycle terminal for an already-dismissed prompt id can list the session again. The result is `DaemonRestartRecoveryBatchResult`, with one ordered `DaemonWorkspaceRestartRecoverySnapshot | DaemonWorkspaceRestartRecoveryError` per workspace selector. A snapshot carries `items` ordered newest first (`sessionId`, `lastActivityAt`, `interruption`) and `truncated`; it never contains prompt content. `client.continueRestartRecoveries({ sessions, confirmToolTurn? }, { signal, timeoutMs })` resumes up to 10 selected sessions through `POST /sessions/recovery/continue` and returns `DaemonRestartRecoveryContinueBatchResult` with one result per session. A batch continuation of an `interrupted_turn` requires `confirmToolTurn: true`; `degraded_history` is never continued. When `restart_recovery_dismiss` is also advertised, `client.dismissRestartRecoveries({ sessions }, { signal, timeoutMs })` persists dismissal watermarks for up to 10 selected sessions through `POST /sessions/recovery/dismiss` without loading their transcripts and returns `DaemonRestartRecoveryDismissBatchResult` with one result per session (`dismissed`, `already_settled`, `rejected`, or `error`). All three methods always use native REST and do not probe capabilities. By default they size the whole batch deadline from `limits.sessionRestoreTimeoutMs` plus headroom, scaled by the number of workspace or session selectors; a configured `fetchTimeoutMs` or per-call `timeoutMs` wins over that derivation, and `timeoutMs: 0` disables the deadline.

When `session_catalog_batch` is advertised, `client.listSessionsCatalog(request, { signal, timeoutMs })` reads independent pages for up to 64 public registered workspaces in one native REST request. The method accepts `workspaces: 'all'` or an ordered array of `{ workspace, cursor? }`, shared `options`, and optional `includeGroups`. Selectors can be workspace ids or absolute cwd paths. Options match `DaemonSessionListPageOptions` except that cursors belong to individual entries; `pageSize` is sent as wire `size` and must be 1–100 (default 20). The SDK preserves values for server validation. The optional second argument controls cancellation and the per-call timeout; neither option is serialized into the request body. Source, archive, parent, and organization filters retain the catalog rules.

```ts
const caps = await client.capabilities();
if (caps.features.includes('session_catalog_batch')) {
  const catalog = await client.listSessionsCatalog({
    workspaces: [
      { workspace: 'workspace-a', cursor: savedCursorA },
      { workspace: '/work/b', cursor: savedCursorB },
    ],
    options: { pageSize: 20, view: 'organized', archiveState: 'active' },
    includeGroups: true,
  });
  for (const entry of catalog.workspaces) {
    if ('error' in entry) {
      showWorkspaceError(entry.workspace, entry.error);
    } else {
      showWorkspacePage(entry.cwd, entry.sessions, entry.groups);
      saveCursor(entry.cwd, entry.nextCursor);
    }
  }
}
```

The result is `DaemonSessionCatalogResult`, with an ordered array of `DaemonSessionCatalogPage | DaemonSessionCatalogError`. A successful page contains canonical `cwd`, `workspaceId`, the original `workspace` selector, existing page metadata, and the full `DaemonSessionGroupCatalog` when requested. One failed workspace does not discard successful pages. Continue each workspace with its own batch cursor and unchanged filters; batch default cursors are opaque and cannot be exchanged with the persisted list cursors. `all` excludes internal workspaces and fails explicitly above 64 entries, so larger callers split explicit selections. Discover the capability once from connection capabilities and use qualified list/group methods on older daemons. The method does not probe capabilities or automatically fan out: each refresh makes exactly one authenticated HTTP request, even with a custom ACP transport configured.

### Seeding `lastEventId` at Construction

Callers that persist the cursor across process restarts can seed it:

```ts
const session = new DaemonSessionClient({
  client,
  session: { sessionId, workspaceCwd, attached: true },
  lastEventId: persistedCursor, // resume from persisted position
});
```

The value must be a finite, non-negative integer (validated at construction). Invalid values throw.

## Configuration

| Knob               | Where                                | Effect                                                                                  |
| ------------------ | ------------------------------------ | --------------------------------------------------------------------------------------- |
| `baseUrl`          | `DaemonClient` constructor           | Daemon URL; trailing slashes stripped.                                                  |
| `token`            | `DaemonClient` constructor           | Stamped as `Authorization: Bearer`.                                                     |
| `fetch`            | `DaemonClient` constructor           | Test injection point.                                                                   |
| `fetchTimeoutMs`   | `DaemonClient` constructor           | Per-call timeout; `0` = disabled.                                                       |
| `clientId`         | per-method optional arg              | `X-Qwen-Client-Id` header (see [`08-session-lifecycle.md`](./08-session-lifecycle.md)). |
| `lastEventId`      | `DaemonSessionClient` constructor    | Seed replay cursor.                                                                     |
| `maxQueued`        | per-subscribe option                 | `?maxQueued=N` for the SSE route; pre-flight `caps.features.slow_client_warning` first. |
| `perCallTimeoutMs` | per-method (e.g. `restartMcpServer`) | Override client-wide timeout.                                                           |

## Caveats & Known Limits

- **Disposing the optional `AutoReconnectTransport` stops reconnect retries.** If an asynchronous transport factory finishes after disposal, its returned transport is released and pending retry calls reject with `DaemonTransportClosedError`.
- **`AutoReconnectTransport.supportsReplay` follows the current transport.** Re-read it after reconnecting: a WebSocket-to-REST fallback enables replay, while a replacement WebSocket transport does not support it. The Web Shell availability wrapper also forwards the current transport type and replay capability.

- **`fetchTimeoutMs` is per-call, not connection-level.** Long body reads share the timer. A daemon that streams responses must override per-call or set the timeout to `0`.
- **Transport negotiation applies its deadline through the capabilities body.** `negotiateTransport` uses `probeTimeoutMs` (5 seconds by default) for both response headers and JSON body consumption; receiving headers alone does not end the deadline. The default fetch aborts a stalled request or body read and negotiation falls back to REST. An injected `fetchFn` must preserve `init.signal` and abort the pending request or body read for the same guarantee.
- **SSE bypasses the fetch timeout** — long-lived SSE connections are not killed by `fetchTimeoutMs`. Use `AbortSignal` for caller-controlled cancellation.
- **`parseSseStream` buffer cap is 16 MiB** as a defensive bound. A single frame larger than this aborts the iterator (the daemon never legitimately emits such frames).
- **WebSocket negotiation releases its deadline.** A settled WebSocket probe clears its timeout, so a short-lived Node process is not held open by a probe timer.
- **`asKnownDaemonEvent` returns `undefined` for unrecognized event types.** SDK consumers must handle this branch rather than assuming the union is exhaustive; that is the forward-compatibility contract. Unrecognized events increment `DaemonSessionViewState.unrecognizedKnownEventCount`.
- **`client_evicted`, `slow_client_warning`, `stream_error` are not in the replay ring.** Reconnecting after eviction picks up from the daemon's ring; you will not see the eviction frame again.
- **`DaemonClient` does not auto-retry.** Network failures surface as rejections; reconnect / replay strategy is the caller's responsibility (`DaemonSessionClient.events()` makes replay easy but reconnect is still per-call).

## References

- `packages/sdk-typescript/src/daemon/DaemonClient.ts`
- `packages/sdk-typescript/src/daemon/DaemonSessionClient.ts`
- `packages/sdk-typescript/src/daemon/DaemonAuthFlow.ts`
- `packages/sdk-typescript/src/daemon/sse.ts`
- `packages/sdk-typescript/src/daemon/events.ts`
- `packages/sdk-typescript/src/daemon/types.ts`
- End-to-end walkthrough: [`../examples/daemon-client-quickstart.md`](../examples/daemon-client-quickstart.md).
