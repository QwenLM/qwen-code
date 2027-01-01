/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonBranchPoint,
  DaemonEvent,
  DaemonErrorKind,
  DaemonMcpTransport,
  DaemonSessionArtifactChange,
  DaemonSessionPrInfo,
  DaemonSkillToggleMutation,
  PermissionOutcome,
  PromptContentBlock,
} from '@qwen-code/sdk/daemon/types';
import { isDaemonSessionPrInfo } from './session-pr.js';
// Single source of truth: the daemon publisher owns the wire literal in
// acp-bridge's dependency-free `daemonEventTypes` module. We re-export it so the
// validator/reducer below, and the browser consumer via `@qwen-code/sdk/daemon`,
// share the exact same value — a rename can't silently break browser-side dedup.
// The build-time devDep on acp-bridge inlines the value into the published bundle
// (same lightweight mechanism as `@qwen-code/acp-bridge/mcpTimeouts`). A `const`
// keeps its literal type, so it still narrows in `switch (event.type)` and works
// as a `typeof`-d type argument.
import {
  MID_TURN_MESSAGE_INJECTED_EVENT,
  MID_TURN_MESSAGES_REORDERED_EVENT,
  PENDING_PROMPT_ADDED_EVENT,
  PENDING_PROMPT_STARTED_EVENT,
  PENDING_PROMPT_COMPLETED_EVENT,
  WORKSPACE_REGISTRATION_CHANGED_EVENT,
} from '@qwen-code/acp-bridge/daemonEventTypes';
export {
  MID_TURN_MESSAGE_INJECTED_EVENT,
  MID_TURN_MESSAGES_REORDERED_EVENT,
  PENDING_PROMPT_ADDED_EVENT,
  PENDING_PROMPT_STARTED_EVENT,
  PENDING_PROMPT_COMPLETED_EVENT,
  WORKSPACE_REGISTRATION_CHANGED_EVENT,
};

export const SWARM_UPDATED_EVENT = 'swarm_updated' as const;

export const DAEMON_KNOWN_EVENT_TYPE_VALUES = [
  'session_update',
  'permission_request',
  'permission_resolved',
  'permission_already_resolved',
  'model_switched',
  'model_switch_failed',
  'session_died',
  'session_closed',
  'session_metadata_updated',
  'session_recording_degraded',
  'artifact_changed',
  'source_changed',
  SWARM_UPDATED_EVENT,
  'sub_session_task_changed',
  'sub_session_prepare',
  MID_TURN_MESSAGE_INJECTED_EVENT,
  MID_TURN_MESSAGES_REORDERED_EVENT,
  PENDING_PROMPT_ADDED_EVENT,
  PENDING_PROMPT_STARTED_EVENT,
  PENDING_PROMPT_COMPLETED_EVENT,
  WORKSPACE_REGISTRATION_CHANGED_EVENT,
  'client_evicted',
  'slow_client_warning',
  'stream_error',
  // Emitted when an SSE consumer reconnects with a `Last-Event-ID`
  // past the ring's earliest available id (events were evicted
  // before reconnect). The reducer treats this as "your accumulated
  // state is stale; call `loadSession` and reseed view state before
  // applying any further deltas". Does NOT close the stream — the
  // daemon continues replaying surviving ring frames and live
  // frames, but the reducer auto-skips them until the consumer
  // reseeds state. Synthetic (no `id`) so it doesn't burn a slot
  // in the per-session monotonic sequence.
  'state_resync_required',
  // Synthetic marker prepended to a bounded `/session/:id/load` replay
  // snapshot when older replay history was dropped from the daemon's
  // in-memory window. This is NOT a resync request: consumers should render
  // it as transcript status and continue applying the retained snapshot.
  'history_truncated',
  // MCP guardrail push events. See `mcp_guardrail_events` capability
  // tag. Both fire on the per-session SSE bus; consumers should
  // pre-flight `caps.features.includes('mcp_guardrail_events')`
  // before relying on these for non-snapshot UX (the
  // `GET /workspace/mcp` snapshot still encodes the same state).
  'mcp_budget_warning',
  'mcp_child_refused_batch',
  // Workspace-level mutation signals fanned out through every active
  // session's bus. Non-terminal — informational for adapters that want
  // to render "memory just changed" / "agent X updated" toasts.
  // Read-after-write remains the correctness contract.
  'memory_changed',
  'agent_changed',
  // Workspace-scoped auth device-flow events. These are NOT
  // session-keyed; the session reducer no-ops on them and
  // `reduceDaemonAuthEvent` projects them into a workspace-level
  // state shape (one entry per provider).
  'auth_device_flow_started',
  'auth_device_flow_throttled',
  'auth_device_flow_authorized',
  'auth_device_flow_failed',
  'auth_device_flow_cancelled',
  // Mutation control events.
  'approval_mode_changed',
  'tool_toggled',
  'settings_changed',
  'trust_change_requested',
  'workspace_initialized',
  'github_setup_completed',
  'mcp_server_restarted',
  'mcp_server_restart_refused',
  'mcp_server_changed',
  'settings_reloaded',
  // Runtime MCP server add/remove events. Fired by
  // `POST /workspace/mcp/servers` on success (including replace and
  // same-fingerprint no-op).
  'mcp_server_added',
  // Counterpart of `mcp_server_added`. Fired by
  // `DELETE /workspace/mcp/servers/:name` when an entry was actually
  // removed. Idempotent skip ('not_present') does NOT emit.
  'mcp_server_removed',
  // Extensions lifecycle events. Fired by background extension install/refresh
  // work. Carries refreshed/failed session counts, and may include install
  // success/failure details.
  'extensions_changed',
  // Multi-client permission coordination events.
  // `permission_partial_vote` only fires under `consensus` policy;
  // `permission_forbidden` fires under `designated` (originator
  // mismatch), `consensus` (anonymous voter or not-in-snapshot), and
  // `local-only` (remote voter). Pre-flight on the
  // `permission_mediation` capability tag before relying on either —
  // older daemons omit both event types.
  'permission_partial_vote',
  'permission_forbidden',
  // Cross-client real-time sync (acp-bridge audit, 2026-05-24).
  // `prompt_cancelled`: broadcast when a prompt is cancelled (explicit
  //   `cancelSession` route OR originator SSE disconnect) so peer
  //   subscribers observe the cancel as a first-class event instead of
  //   inferring it from the absence of further `agent_message_chunk`
  //   frames. Carries envelope-level `originatorClientId` (cancelling
  //   client). Semantic is "cancel requested", not "confirmed".
  // `replay_complete`: id-less sentinel emitted at the end of the
  //   `Last-Event-ID` replay loop so consumers can deterministically
  //   drop a catch-up indicator. Fires on both the clean-replay and the
  //   ring-evicted (`state_resync_required`) paths, and even when there
  //   was nothing to replay (`data.replayedCount === 0`).
  'prompt_cancelled',
  'replay_complete',
  // Daemon assist push events. `followup_suggestion`: server-side
  // ghost-text "what you might want to ask next" suggestion, generated
  // after each end_turn by the ACP child and forwarded through the per-
  // session SSE bus so Web Shell (and other future daemon adapters)
  // can render the suggestion in their input placeholder. The wire
  // carries only post-filter suggestions (`getFilterReason()===null`);
  // generator-side suppression telemetry stays on the daemon. Old SDK
  // consumers silently drop this event via `asKnownDaemonEvent`
  // returning undefined (no protocol bump required).
  'followup_suggestion',
  'channel_delivery_result',
  'user_shell_command',
  'user_shell_result',
  'turn_complete',
  'turn_error',
  'session_messages_deleted',
  'session_rewound',
  'session_branched',
  // A5 (#4511): synthetic side-channel snapshot yielded after
  // `replay_complete` when `?snapshot=1` is set on the SSE endpoint.
  // Carries `currentModelId` and `currentApprovalMode` so reconnecting
  // clients can seed their reducer without an extra round-trip.
  'session_snapshot',
  'git_branch_changed',
  // Enriched working-tree summary push: the daemon recomputes `git status`
  // in the background (stale-while-revalidate on `GET …/git`) and publishes
  // this only when the summary changed. `data` is a DaemonWorkspaceGitStatus.
  // Old SDK consumers silently drop it via `asKnownDaemonEvent`.
  'git_status_changed',
  // A line a session's Mod wrote with `$.ui.log`, a turn's note, or the
  // host's word about a Mod. `data` is a DaemonModLogData.
  'mod_log',
] as const;

const DAEMON_KNOWN_EVENT_TYPES: ReadonlySet<string> = new Set<string>(
  DAEMON_KNOWN_EVENT_TYPE_VALUES,
);

const MAX_PENDING_PER_SESSION = 64;

export type DaemonKnownEventType =
  (typeof DAEMON_KNOWN_EVENT_TYPE_VALUES)[number];

export interface DaemonEventEnvelope<TType extends string, TData>
  extends Omit<DaemonEvent, 'type' | 'data'> {
  type: TType;
  data: TData;
}

export type DaemonSessionUpdateData = Record<string, unknown>;

export interface DaemonPermissionOption {
  optionId: string;
  [key: string]: unknown;
}

export interface DaemonPermissionRequestData {
  requestId: string;
  sessionId: string;
  toolCall: unknown;
  options: DaemonPermissionOption[];
  [key: string]: unknown;
}

export interface DaemonPermissionResolvedData {
  requestId: string;
  outcome: PermissionOutcome;
  [key: string]: unknown;
}

export interface DaemonPermissionAlreadyResolvedData {
  requestId: string;
  sessionId: string;
  outcome: PermissionOutcome;
  [key: string]: unknown;
}

/**
 * `permission_partial_vote` SSE frame fired by the `consensus` policy
 * on every recorded non-resolving vote. The snapshot at
 * `GET /workspace/mcp` (etc.) does NOT carry vote-progress state; SDK
 * consumers reconstruct it from this stream.
 *
 * `votesNeeded` = `quorum - max(tally per option)`, clamped to >=1.
 * `optionTallies` is a per-option count; the leading option is the
 * one with the highest tally (ties broken by first-cast order at the
 * mediator level -- not directly reflected here).
 */
export interface DaemonPermissionPartialVoteData {
  requestId: string;
  sessionId: string;
  votesReceived: number;
  votesNeeded: number;
  quorum: number;
  optionTallies: Record<string, number>;
  /**
   * Stamped from the SSE envelope's `originatorClientId` (= prompt
   * originator) by the session reducer's `mergeOriginator` step so
   * view-state consumers can attribute the partial vote to the
   * prompting client without retaining the original event.
   */
  originatorClientId?: string;
  [key: string]: unknown;
}

/**
 * `permission_forbidden` SSE frame fired when a vote is rejected by
 * the active policy. `clientId` is the rejected voter (omitted when
 * anonymous); `reason` is the closed contract enum.
 *
 * The frame's top-level `originatorClientId` (on the wrapping
 * `DaemonEvent`, not in `data`) stamps the prompt originator -- NOT
 * the rejected voter. Cross-reference `data.clientId` for voter
 * attribution.
 */
export interface DaemonPermissionForbiddenData {
  requestId: string;
  sessionId: string;
  clientId?: string;
  reason: 'designated_mismatch' | 'remote_not_allowed';
  /**
   * Stamped from the SSE envelope's `originatorClientId` (= prompt
   * originator) by the session reducer's `mergeOriginator` step.
   * Distinct from `clientId` (the rejected voter's id) -- both are
   * useful and neither subsumes the other.
   */
  originatorClientId?: string;
  [key: string]: unknown;
}

export interface DaemonModelSwitchedData {
  sessionId: string;
  modelId: string;
  previousModelId?: string;
  modelLabel?: string;
  previousModelLabel?: string;
  /** Selected before the first prompt; sync state even if a local echo is already visible. */
  initialSelection?: boolean;
  reconciled?: boolean;
  subscriptionSignedOut?: boolean;
  [key: string]: unknown;
}

export interface DaemonModelSwitchFailedData {
  sessionId: string;
  requestedModelId: string;
  error: string;
  [key: string]: unknown;
}

export interface DaemonSessionDiedData {
  sessionId: string;
  reason: string;
  exitCode?: number | null;
  signalCode?: string | null;
  [key: string]: unknown;
}

export type DaemonSessionClosedReason = 'client_close' | (string & {});

export interface DaemonSessionClosedData {
  cause?: 'workspace_runtime_stop' | (string & {});
  persistenceUnconfirmed?: boolean;
  sessionId: string;
  reason: DaemonSessionClosedReason;
  exitCode?: number | null;
  signalCode?: string | null;
  closedBy?: string;
  [key: string]: unknown;
}

export interface DaemonSessionMetadataUpdatedData {
  sessionId: string;
  displayName?: string;
  titleSource?: 'manual' | 'auto';
  prs?: DaemonSessionPrInfo[];
  [key: string]: unknown;
}

export interface DaemonSourceChangedData {
  sessionId: string;
  revision: number;
  [key: string]: unknown;
}

export type DaemonSourceChangedEvent = DaemonEventEnvelope<
  'source_changed',
  DaemonSourceChangedData
>;

export interface DaemonSwarmUpdatedData {
  sessionId: string;
  swarmId: string;
  head: number;
  revision: number;
  [key: string]: unknown;
}

export type DaemonSwarmUpdatedEvent = DaemonEventEnvelope<
  typeof SWARM_UPDATED_EVENT,
  DaemonSwarmUpdatedData
>;

export interface DaemonArtifactChangedData {
  sessionId: string;
  change: DaemonSessionArtifactChange;
  [key: string]: unknown;
}

/**
 * A launch `sessionId` made that the daemon follows started or settled.
 * A hint: re-read `GET /session/:id/tasks?includeSubSessions=true`. Fanned
 * out to every session in the caller's workspace, so filter by `sessionId`.
 */
export interface DaemonSubSessionTaskChangedData {
  sessionId: string;
  [key: string]: unknown;
}

/**
 * `mid_turn_message_injected` payload. Emitted when the daemon drains
 * browser-queued mid-turn messages into the running turn (web-shell mid-turn
 * drain). Consumers move these messages out of their pending queue so they
 * aren't resent as the next turn; UI adapters may also render the attached
 * text/media as the immediate mid-turn echo.
 */
export interface DaemonMidTurnMessageInjectedData {
  sessionId: string;
  messages: string[];
  messageIds?: string[];
  /**
   * Parallel array to `messages` — one entry per drained message. Each entry
   * may carry image content blocks the daemon attached to the
   * original queued payload, so the browser echo renderer can show them
   * alongside the message text. Older daemons omit this field.
   */
  items?: Array<{ content?: PromptContentBlock[] }>;
  /**
   * Present only on events from older daemons. New daemons publish one
   * session-wide batch and clients reconcile it by message id.
   */
  originatorClientId?: string;
  [key: string]: unknown;
}

export interface DaemonClientEvictedData {
  reason: string;
  droppedAfter?: number;
  queueSize?: number;
  maxQueued?: number;
  queuedBytes?: number;
  maxQueuedBytes?: number;
  eventBytes?: number;
  [key: string]: unknown;
}

export interface DaemonSlowClientWarningData {
  /** Live (non-replay) items currently queued for this subscriber. */
  queueSize: number;
  /** Per-subscriber backlog cap that triggered the warning. */
  maxQueued: number;
  /**
   * Most recent monotonic event id observed by the bus at warning
   * time. Lets the client decide whether to reconnect with a
   * `Last-Event-ID` or detach + drain.
   */
  lastEventId: number;
  /** Approximate serialized bytes queued for this subscriber's live backlog. */
  queuedBytes?: number;
  /** Per-subscriber serialized-byte backlog cap. */
  maxQueuedBytes?: number;
  /** Which backlog threshold caused the warning. */
  threshold?: 'frames' | 'bytes' | 'frames_and_bytes';
  [key: string]: unknown;
}

export interface DaemonStreamErrorData {
  error: string;
  /**
   * Classified error kind from the daemon's `mapDomainErrorToErrorKind`.
   * Typed as the closed `DaemonErrorKind` enum with a `(string & {})`
   * widening for forward-compat. Absent for unclassified errors -- the
   * daemon omits the field rather than stamping a meaningless value.
   * UI consumers key on this for typed retry / remediation rendering
   * (retry on init_timeout vs install on missing_binary, etc.) instead
   * of regex-matching the `error` string.
   */
  errorKind?: DaemonErrorKind | (string & {});
  [key: string]: unknown;
}

/**
 * Payload for the `state_resync_required` synthetic frame the daemon
 * emits when an SSE consumer reconnects with a `Last-Event-ID` past
 * the ring's earliest available id. The reducer auto-skips subsequent
 * delta frames until consumer code calls `loadSession` and reseeds
 * view state -- see `DaemonSessionViewState.awaitingResync`.
 */
export interface DaemonStateResyncRequiredData {
  /**
   * Machine-readable resync reason. One of:
   * - `'ring_evicted'`: consumer's `Last-Event-ID` fell behind the ring's
   *   earliest surviving id (same-epoch gap).
   * - `'epoch_reset'`: consumer's cursor is from a previous bus epoch
   *   (daemon restart rebuilt the EventBus). Triggered either by the
   *   numeric heuristic (`Last-Event-ID` past the bus high-water) or by
   *   an epoch token comparison (`X-Qwen-Event-Epoch` header does not
   *   match the bus's current epoch — see `detail`). The whole fresh
   *   ring is replayed.
   * Reserved for future causes (e.g. `'schema_version_bump'`).
   */
  reason: string;
  /**
   * Optional trigger discriminator on the wire. `'epoch_mismatch'` marks an
   * `'epoch_reset'` produced by the epoch token comparison rather than the
   * numeric heuristic. Operational/wire-level field — UI consumers key on
   * `reason` alone.
   */
  detail?: string;
  /** Consumer's `Last-Event-ID` at reconnect time. */
  lastDeliveredId: number;
  /**
   * The earliest event id still in the daemon's per-session ring at
   * reconnect time. The gap is `[lastDeliveredId + 1,
   * earliestAvailableId - 1]` inclusive.
   */
  earliestAvailableId: number;
  [key: string]: unknown;
}

export interface DaemonHistoryTruncatedData {
  reason: 'replay_window_exceeded';
  scope?: 'live_journal' | (string & {});
  truncatedEvents: number;
  retainedEvents: number;
  maxBytes: number;
  maxEvents?: number;
  truncatedTurns?: number;
  /**
   * Pagination anchor: the last `qwen.session.recordId` observed by the
   * daemon's compaction engine before the truncation point. Present when
   * at least one recordId-bearing `session_update` was ingested or seeded
   * during the engine's lifetime; omitted otherwise. Clients use this as
   * the `beforeRecordId` for `GET /session/:id/transcript` pagination
   * when the retained replay window lost every turn-boundary event
   * (e.g. live-journal truncation during one long in-flight turn).
   */
  recordId?: string;
  fullTranscriptAvailable: boolean;
  [key: string]: unknown;
}

/**
 * Payload for the `mcp_budget_warning` SSE frame. Fired on the upward
 * 75% crossing of `reservedSlots.size / clientBudget`. Re-arms only
 * after the ratio drops below 37.5% -- so a budget that flaps just
 * above the threshold doesn't produce a flood of identical warnings.
 *
 * `liveCount` (CONNECTED clients) and `reservedCount` (configured set,
 * including in-flight reservations) are exposed separately so SDK
 * consumers can render either lens. The snapshot (`GET /workspace/mcp`)
 * is the source of truth for state-after-reconnect; this event is the
 * change-edge.
 *
 * `mode` is `'warn' | 'enforce'` because the warning fires in either
 * mode (only `'off'` skips the state machine entirely).
 */
export interface DaemonMcpBudgetWarningData {
  liveCount: number;
  reservedCount: number;
  budget: number;
  thresholdRatio: 0.75;
  mode: 'warn' | 'enforce';
  /**
   * Scope of the budget event. Absent on older daemons (means
   * `'session'`) and on daemons running with `--no-mcp-pool` or
   * without a configured budget. `'workspace'` indicates the event
   * was fired by the pool's `WorkspaceMcpBudget` and fanned out
   * simultaneously to every attached session -- so the SDK reducer's
   * `mcpBudgetWarningCount` will increment in lockstep across all
   * sessions on this connection. Use `isWorkspaceScopedBudgetEvent`
   * to branch.
   */
  scope?: 'workspace' | 'session';
  [key: string]: unknown;
}

/**
 * Per-server entry inside a `mcp_child_refused_batch` payload.
 * `transport` is the family resolved at refusal time via the daemon's
 * `mcpTransportOf` helper; future refusal causes would extend `reason`
 * beyond `'budget_exhausted'`.
 */
export interface DaemonMcpRefusedServer {
  name: string;
  transport: DaemonMcpTransport;
  reason: 'budget_exhausted';
  [key: string]: unknown;
}

/**
 * Payload for the `mcp_child_refused_batch` SSE frame. Fires once per
 * `discoverAllMcpTools*` pass when at least one server was refused, OR
 * as a length-1 batch on the `readResource` lazy-spawn refusal path.
 * `mode` is the literal `'enforce'` because `warn` mode never refuses
 * (so this event never fires under `warn`).
 */
export interface DaemonMcpChildRefusedBatchData {
  refusedServers: DaemonMcpRefusedServer[];
  budget: number;
  liveCount: number;
  reservedCount: number;
  mode: 'enforce';
  /**
   * Same `scope` semantics as `DaemonMcpBudgetWarningData.scope`.
   * Absent on older daemons (means `'session'`); `'workspace'` when
   * fired by the pool's workspace-scoped budget. Workspace-scoped
   * refused_batch events fan out to every attached session, so SDK
   * consumers tracking refusal counts across sessions on the same
   * connection should gate on `scope` when reconciling event-driven
   * state with the snapshot route's `refusedServerNames`.
   */
  scope?: 'workspace' | 'session';
  [key: string]: unknown;
}

/**
 * A `POST /workspace/memory` write completed successfully. `scope`
 * records which file was touched (workspace QWEN.md vs global
 * ~/.qwen/QWEN.md), `mode` is the requested write mode, and
 * `bytesWritten` is the size of the file post-write.
 */
export interface DaemonFileMemoryChangedData {
  scope: 'workspace' | 'global';
  filePath: string;
  mode: 'append' | 'replace';
  bytesWritten: number;
  [key: string]: unknown;
}

export interface DaemonManagedMemoryChangedData {
  scope: 'managed';
  source:
    | 'workspace_memory_remember'
    | 'workspace_memory_forget'
    | 'workspace_memory_dream'
    | (string & {});
  taskId: string;
  touchedScopes: Array<'user' | 'project'>;
  [key: string]: unknown;
}

export type DaemonMemoryChangedData =
  | DaemonFileMemoryChangedData
  | DaemonManagedMemoryChangedData;

/**
 * A workspace agent CRUD mutation completed successfully. `change`
 * discriminates the operation; `level` records whether the project- or
 * user-level definition was touched. Built-in and extension agents are
 * read-only and never appear here.
 */
export interface DaemonAgentChangedData {
  change: 'created' | 'updated' | 'deleted';
  name: string;
  level: 'project' | 'user';
  [key: string]: unknown;
}

/** Auth device-flow event payloads. */

/** Provider id. Open string union for forward-compatible providers; `qwen-oauth`
 *  is the only value v1 currently emits. */
export type DaemonAuthDeviceFlowProviderId = 'qwen-oauth' | (string & {});

export type DaemonAuthDeviceFlowStatus =
  | 'pending'
  | 'authorized'
  | 'expired'
  | 'error'
  | 'cancelled';

/**
 * Known errorKind values surfaced on `auth_device_flow_failed`. The
 * trailing `(string & {})` keeps this as an OPEN union so a daemon
 * adding a new errorKind doesn't get its event silently dropped by an
 * older SDK's type guard -- consumers branching exhaustively on the
 * known literals get the same narrowing as before, while unknown
 * future kinds fall through to a `string` fallback rather than failing
 * `isAuthDeviceFlowFailedData` and being filtered out by
 * `asKnownDaemonEvent`.
 */
export type DaemonAuthDeviceFlowErrorKind =
  | 'expired_token'
  | 'access_denied'
  | 'invalid_grant'
  | 'upstream_error'
  /** Disk-write / `provider.persist()` failure path. The IdP-side token
   *  exchange succeeded but the daemon couldn't durably store credentials
   *  (EACCES, EROFS, ENOSPC, etc.). Distinct from `upstream_error`. */
  | 'persist_failed'
  /** SDK-synthesized when the daemon's GET returns 404 inside
   *  `DaemonAuthFlow.awaitCompletion`. Surfaced from `getDeviceFlowOrSynthetic404`
   *  rather than the daemon -- three reachable causes: (a) the flow expired
   *  past the 5-min terminal grace window and the sweeper reaped it, (b) the
   *  daemon was restarted and lost the in-memory registry, (c) the
   *  `deviceFlowId` was wrong / spoofed. Added to the typed union so SDK
   *  consumers' exhaustive switches narrow it as a known literal instead of
   *  falling into the `(string & {})` fallback arm. */
  | 'not_found_or_evicted'
  | (string & {});

export interface DaemonAuthDeviceFlowStartedData {
  deviceFlowId: string;
  providerId: DaemonAuthDeviceFlowProviderId;
  /** Daemon-clock epoch ms when the flow's `device_code` expires. */
  expiresAt: number;
  [key: string]: unknown;
}

export interface DaemonAuthDeviceFlowThrottledData {
  deviceFlowId: string;
  /** Bumped polling interval after the daemon honored an upstream `slow_down`. */
  intervalMs: number;
  [key: string]: unknown;
}

export interface DaemonAuthDeviceFlowAuthorizedData {
  deviceFlowId: string;
  providerId: DaemonAuthDeviceFlowProviderId;
  /** Credential expiry, daemon clock. Undefined when the IdP omitted `expires_in`. */
  expiresAt?: number;
  /** Best-effort non-PII account label (nickname / uid hash); never email/phone. */
  accountAlias?: string;
  [key: string]: unknown;
}

export interface DaemonAuthDeviceFlowFailedData {
  deviceFlowId: string;
  errorKind: DaemonAuthDeviceFlowErrorKind;
  hint?: string;
  [key: string]: unknown;
}

export interface DaemonAuthDeviceFlowCancelledData {
  deviceFlowId: string;
  [key: string]: unknown;
}

/**
 * Fired after `POST /session/:id/approval-mode` successfully changes a
 * live session's approval mode. `persisted` reflects whether the change
 * was also written to workspace settings (set via the route's optional
 * `persist: true` body flag).
 *
 * `previous` and `next` are typed as `string` here rather than the
 * `DaemonApprovalMode` union so SDK consumers built against an older
 * daemon don't crash on a future fifth mode literal -- the daemon-side
 * enum is the source of truth and SDK reducers should branch on the
 * known values they care about.
 */
export interface DaemonApprovalModeChangedData {
  sessionId: string;
  planExecutionMode?: string;
  previous: string;
  next: string;
  persisted: boolean;
  originatorClientId?: string;
  [key: string]: unknown;
}

/**
 * Workspace-scoped: fan-outs to every active session SSE bus when
 * `POST /workspace/tools/:name/enable` mutates the workspace
 * `tools.disabled` settings list. The event is emitted regardless of
 * whether the tool is currently registered -- it communicates intent,
 * not registry state. Live sessions retain already-registered tools;
 * the toggle takes effect on the next ACP child spawn or
 * `ToolRegistry.refresh()`.
 */
export interface DaemonToolToggledData {
  toolName: string;
  enabled: boolean;
  originatorClientId?: string;
  [key: string]: unknown;
}

export interface DaemonSettingsChangedData {
  key: string;
  value?: unknown;
  scope?: string;
  mutation?: DaemonSkillToggleMutation;
  [key: string]: unknown;
}

export interface DaemonTrustChangeRequestedData {
  workspaceCwd: string;
  desiredState: 'trusted' | 'untrusted';
  reason?: string;
  [key: string]: unknown;
}

/**
 * Workspace-scoped: fan-outs to every active session SSE bus when
 * `POST /workspace/init` is invoked. The `action` field discriminates
 * between three outcomes:
 *
 * - `'created'`: daemon wrote an empty file at the resolved path
 *   (target did not exist).
 * - `'overwrote'`: daemon truncated an existing non-whitespace file
 *   under `force: true`.
 * - `'noop'`: daemon left an existing whitespace-only file alone
 *   (no on-disk change). Still fan-outs the event so cross-client
 *   UIs can render an "init was attempted" hint without polling.
 *
 * The `path` is absolute on the daemon host filesystem (see
 * runtime-locality contract).
 */
export interface DaemonWorkspaceInitializedData {
  path: string;
  action: 'created' | 'overwrote' | 'noop';
  originatorClientId?: string;
  [key: string]: unknown;
}

export interface DaemonGithubSetupCompletedData {
  releaseTag: string;
  readmeUrl: string;
  secretsUrl?: string;
  workflows: Array<{
    sourcePath?: string;
    path: string;
    status: 'written' | 'failed';
    sizeBytes?: number;
    error?: string;
  }>;
  gitignore: {
    path: '.gitignore';
    status: 'created' | 'updated' | 'unchanged' | 'failed' | 'skipped';
    added?: string[];
    error?: string;
  };
  warnings: string[];
  [key: string]: unknown;
}

/**
 * Workspace-scoped: fired when
 * `POST /workspace/mcp/:server/restart` successfully reconnected and
 * rediscovered the named MCP server. `durationMs` measures the full
 * disconnect+reconnect+rediscover sequence on the ACP-child side.
 *
 * Under pool mode, multi-entry restarts fan out one event per entry.
 * `entryIndex` (additive, optional) disambiguates per-entry events
 * when one server name maps to several pool entries with different
 * fingerprints. Single-entry restarts omit the field; SDK reducers
 * that ignore unknown fields keep working.
 */
export interface DaemonMcpServerRestartedData {
  serverName: string;
  durationMs: number;
  originatorClientId?: string;
  entryIndex?: number;
  [key: string]: unknown;
}

/**
 * Workspace-scoped: fired when
 * `POST /workspace/mcp/:server/restart` was a soft skip
 * (`skipped: true`). `reason` is the same closed enum surfaced on
 * the route's response body, so SDK consumers can branch on a single
 * union when reconciling event-driven state with HTTP-call results.
 *
 * Pool-mode hard restart failures fan out one
 * `mcp_server_restart_refused` event per failed entry with
 * `reason: 'restart_failed'` (additive enum value) plus a free-form
 * `details` string carrying the underlying error text. This lets SDK
 * reducers track hard failures alongside the existing soft-skip flow
 * without inventing a new event type. Old SDK reducers that pre-date
 * the additive enum silently drop these events: the
 * `MCP_RESTART_REFUSED_REASONS` closed-set predicate in
 * `isMcpServerRestartRefusedData` rejects unknown reasons, so
 * `parseDaemonEvent` returns undefined and the reducer never sees
 * the event.
 */
export interface DaemonMcpServerRestartRefusedData {
  serverName: string;
  reason:
    | 'in_flight'
    | 'disabled'
    | 'budget_would_exceed'
    | 'authentication_required'
    | 'restart_failed';
  originatorClientId?: string;
  entryIndex?: number;
  details?: string;
  [key: string]: unknown;
}

/** A Mod's log line, as the session's Mods host reported it. */
export interface DaemonModLogData {
  sessionId: string;
  plugin: string;
  text: string;
}

/**
 * Daemon assist push: a follow-up suggestion generated by the ACP child
 * after an end_turn completes. `suggestion` is already post-filter
 * (`getFilterReason()===null`) and non-empty — the wire never carries
 * rejected suggestions. `promptId` correlates with the just-completed
 * turn (`<sessionId>########<turn>` shape) so clients can suppress
 * stale events that race a fresh user prompt.
 *
 * `suggestions` is an additive, optional ranked list of clickable
 * follow-up prompts the client may render under the answer. It is only
 * populated when the session opted in via `ui.followupSuggestionCount > 1`;
 * when present, `suggestion` may be empty (no ghost-text hint) while the
 * list still carries chips. Older clients ignore this field.
 */
export interface DaemonFollowupSuggestionData {
  sessionId: string;
  suggestion: string;
  promptId: string;
  /** Admitted daemon turn ID for clients that display the ranked list. */
  daemonPromptId?: string;
  suggestions?: string[];
  [key: string]: unknown;
}

// Independent copy — see CHANNEL_DELIVERY_ERROR_CODES below and the
// daemonEvents test suite for the cross-check.
export type DaemonChannelDeliveryErrorCode =
  | 'channel_worker_unavailable'
  | 'channel_delivery_timeout'
  | 'channel_delivery_invalid'
  | 'channel_delivery_rejected'
  | 'channel_delivery_queue_full'
  | 'channel_delivery_failed';

type DeliveryResultSource =
  | { source: 'prompt'; promptId: string }
  | {
      source: 'scheduled';
      taskId: string;
      firedAt: number;
      /** Identifies the Channel on per-destination batch results. */
      channelName?: string;
    };

export type DaemonChannelDeliveryResultData =
  | ({
      sessionId: string;
      deliveryId: string;
      status: 'delivered' | 'skipped';
    } & DeliveryResultSource)
  | ({
      sessionId: string;
      deliveryId: string;
      status: 'failed';
      code: DaemonChannelDeliveryErrorCode;
      error: string;
    } & DeliveryResultSource);

export interface DaemonTurnCompleteData {
  sessionId: string;
  stopReason: string;
  promptId?: string;
  branchPoint?: DaemonBranchPoint;
  [key: string]: unknown;
}

export interface DaemonTurnErrorData {
  sessionId: string;
  message: string;
  code?: string;
  errorKind?: DaemonErrorKind | (string & {});
  loopType?: string;
  /** Which cause stopped the turn when `loopType` covers several. */
  loopReason?: string;
  /** For `turn_tool_call_cap`: calls counted when the cap fired. */
  toolCallCount?: number;
  /** For `turn_tool_call_cap`: the limit that applied. */
  toolCallLimit?: number;
  promptId?: string;
  [key: string]: unknown;
}

export interface DaemonSessionMessagesDeletedData {
  sessionId: string;
  deletedGroupIds: string[];
  deletedPromptIds: string[];
  [key: string]: unknown;
}

export interface DaemonSessionRewoundData {
  sessionId: string;
  promptId: string;
  daemonPromptId?: string;
  targetTurnIndex: number;
  /** Authoritative surviving UI prefix, with newly seeded daemon event IDs. */
  replay?: DaemonEvent[];
  filesChanged: string[];
  filesFailed: string[];
  originatorClientId?: string;
  [key: string]: unknown;
}

export interface DaemonSessionBranchedData {
  sourceSessionId: string;
  newSessionId: string;
  displayName: string;
  originatorClientId?: string;
  [key: string]: unknown;
}

/**
 * Fired when `POST /workspace/mcp/servers` succeeds, including both
 * fresh additions and replace-on-existing-name. The event fans out to
 * every active session SSE bus.
 */
export interface DaemonMcpServerAddedData {
  readonly name: string;
  readonly transport: DaemonMcpTransport;
  readonly replaced: boolean;
  readonly shadowedSettings: boolean;
  readonly toolCount: number;
  readonly originatorClientId: string;
  [key: string]: unknown;
}

export type DaemonMcpServerAddedEvent = DaemonEventEnvelope<
  'mcp_server_added',
  DaemonMcpServerAddedData
>;

/**
 * Fired to the originating owner client of a parent session when
 * `create_sub_session` spawns a fresh child session and pre-dispatch
 * preparation is enabled for that parent session.
 */
export interface DaemonSubSessionPrepareData {
  readonly sessionId: string;
  readonly requestId: string;
  readonly parentSessionId: string;
  readonly childSessionId: string;
  readonly workspaceCwd: string;
  readonly parentWorkspaceCwd: string;
  [key: string]: unknown;
}

export type DaemonSubSessionPrepareEvent = DaemonEventEnvelope<
  'sub_session_prepare',
  DaemonSubSessionPrepareData
>;

/**
 * Fired when `DELETE /workspace/mcp/servers/:name` actually drops an
 * entry. Idempotent skip ('not_present') does NOT emit this event. The
 * event fans out to every active session SSE bus.
 *
 * `wasShadowingSettings`: true when the removed runtime server was
 *   masking a settings-defined server of the same name -- the settings
 *   entry now takes effect again.
 */
export interface DaemonMcpServerRemovedData {
  readonly name: string;
  readonly wasShadowingSettings: boolean;
  readonly originatorClientId: string;
  [key: string]: unknown;
}

export type DaemonMcpServerRemovedEvent = DaemonEventEnvelope<
  'mcp_server_removed',
  DaemonMcpServerRemovedData
>;

export interface DaemonMcpServerChangedData {
  readonly serverName: string;
  readonly action:
    | 'approve'
    | 'enable'
    | 'disable'
    | 'authenticate'
    | 'clear-auth';
  readonly originatorClientId?: string;
  [key: string]: unknown;
}

export type DaemonMcpServerChangedEvent = DaemonEventEnvelope<
  'mcp_server_changed',
  DaemonMcpServerChangedData
>;

export interface DaemonExtensionsChangedData {
  readonly refreshed: number;
  readonly failed: number;
  // Daemons advertising `extension_activation_explicit_refresh` commit
  // activation without broadcasting it; `enabled`/`disabled` statuses arrive
  // only from older daemons, newer ones converge via a status-less broadcast.
  readonly status?:
    | 'installed'
    | 'enabled'
    | 'disabled'
    | 'updated'
    | 'uninstalled'
    | 'failed';
  readonly source?: string;
  readonly name?: string;
  readonly version?: string;
  readonly error?: string;
  [key: string]: unknown;
}

export type DaemonExtensionsChangedEvent = DaemonEventEnvelope<
  'extensions_changed',
  DaemonExtensionsChangedData
>;

export interface DaemonSessionSnapshotData {
  sessionId: string;
  currentModelId: string | null;
  currentApprovalMode: string | null;
  planExecutionMode?: string;
  recordingDegraded?: boolean;
  [key: string]: unknown;
}

export interface DaemonSessionRecordingDegradedData {
  sessionId: string;
  reason: 'write_failed';
  [key: string]: unknown;
}
export type DaemonSessionUpdateEvent = DaemonEventEnvelope<
  'session_update',
  DaemonSessionUpdateData
>;
export type DaemonPermissionRequestEvent = DaemonEventEnvelope<
  'permission_request',
  DaemonPermissionRequestData
>;
export type DaemonPermissionResolvedEvent = DaemonEventEnvelope<
  'permission_resolved',
  DaemonPermissionResolvedData
>;
export type DaemonPermissionAlreadyResolvedEvent = DaemonEventEnvelope<
  'permission_already_resolved',
  DaemonPermissionAlreadyResolvedData
>;
export type DaemonPermissionPartialVoteEvent = DaemonEventEnvelope<
  'permission_partial_vote',
  DaemonPermissionPartialVoteData
>;
export type DaemonPermissionForbiddenEvent = DaemonEventEnvelope<
  'permission_forbidden',
  DaemonPermissionForbiddenData
>;
export type DaemonModelSwitchedEvent = DaemonEventEnvelope<
  'model_switched',
  DaemonModelSwitchedData
>;
export type DaemonModelSwitchFailedEvent = DaemonEventEnvelope<
  'model_switch_failed',
  DaemonModelSwitchFailedData
>;
export type DaemonSessionDiedEvent = DaemonEventEnvelope<
  'session_died',
  DaemonSessionDiedData
>;
export type DaemonSessionClosedEvent = DaemonEventEnvelope<
  'session_closed',
  DaemonSessionClosedData
>;
export type DaemonSessionMetadataUpdatedEvent = DaemonEventEnvelope<
  'session_metadata_updated',
  DaemonSessionMetadataUpdatedData
>;
export type DaemonArtifactChangedEvent = DaemonEventEnvelope<
  'artifact_changed',
  DaemonArtifactChangedData
>;
export type DaemonSubSessionTaskChangedEvent = DaemonEventEnvelope<
  'sub_session_task_changed',
  DaemonSubSessionTaskChangedData
>;
export type DaemonMidTurnMessageInjectedEvent = DaemonEventEnvelope<
  typeof MID_TURN_MESSAGE_INJECTED_EVENT,
  DaemonMidTurnMessageInjectedData
>;
export type DaemonMidTurnMessagesReorderedEvent = DaemonEventEnvelope<
  typeof MID_TURN_MESSAGES_REORDERED_EVENT,
  { sessionId: string }
>;
export type DaemonWorkspaceRegistrationChangedEvent = DaemonEventEnvelope<
  typeof WORKSPACE_REGISTRATION_CHANGED_EVENT,
  { sessionId: string }
> & { id: number; promptId: string; originatorClientId: string };
export interface DaemonPendingPromptAddedData {
  sessionId: string;
  promptId: string;
  text: string;
  queuedAt: number;
  [key: string]: unknown;
}
export interface DaemonPendingPromptStartedData {
  sessionId: string;
  promptId: string;
  text: string;
  [key: string]: unknown;
}
export interface DaemonPendingPromptCompletedData {
  sessionId: string;
  promptId: string;
  state: 'completed' | 'removed';
  [key: string]: unknown;
}
export type DaemonPendingPromptAddedEvent = DaemonEventEnvelope<
  typeof PENDING_PROMPT_ADDED_EVENT,
  DaemonPendingPromptAddedData
>;
export type DaemonPendingPromptStartedEvent = DaemonEventEnvelope<
  typeof PENDING_PROMPT_STARTED_EVENT,
  DaemonPendingPromptStartedData
>;
export type DaemonPendingPromptCompletedEvent = DaemonEventEnvelope<
  typeof PENDING_PROMPT_COMPLETED_EVENT,
  DaemonPendingPromptCompletedData
>;
export type DaemonPendingPromptEvent =
  | DaemonPendingPromptAddedEvent
  | DaemonPendingPromptStartedEvent
  | DaemonPendingPromptCompletedEvent;
export type DaemonClientEvictedEvent = DaemonEventEnvelope<
  'client_evicted',
  DaemonClientEvictedData
>;
export type DaemonSlowClientWarningEvent = DaemonEventEnvelope<
  'slow_client_warning',
  DaemonSlowClientWarningData
>;
export type DaemonStreamErrorEvent = DaemonEventEnvelope<
  'stream_error',
  DaemonStreamErrorData
>;
export type DaemonStateResyncRequiredEvent = DaemonEventEnvelope<
  'state_resync_required',
  DaemonStateResyncRequiredData
>;
export type DaemonHistoryTruncatedEvent = DaemonEventEnvelope<
  'history_truncated',
  DaemonHistoryTruncatedData
>;
export type DaemonMcpBudgetWarningEvent = DaemonEventEnvelope<
  'mcp_budget_warning',
  DaemonMcpBudgetWarningData
>;
export type DaemonMcpChildRefusedBatchEvent = DaemonEventEnvelope<
  'mcp_child_refused_batch',
  DaemonMcpChildRefusedBatchData
>;
export type DaemonMemoryChangedEvent = DaemonEventEnvelope<
  'memory_changed',
  DaemonMemoryChangedData
>;
export type DaemonAgentChangedEvent = DaemonEventEnvelope<
  'agent_changed',
  DaemonAgentChangedData
>;
export type DaemonApprovalModeChangedEvent = DaemonEventEnvelope<
  'approval_mode_changed',
  DaemonApprovalModeChangedData
>;
export type DaemonToolToggledEvent = DaemonEventEnvelope<
  'tool_toggled',
  DaemonToolToggledData
>;
export type DaemonSettingsChangedEvent = DaemonEventEnvelope<
  'settings_changed',
  DaemonSettingsChangedData
>;
export type DaemonTrustChangeRequestedEvent = DaemonEventEnvelope<
  'trust_change_requested',
  DaemonTrustChangeRequestedData
>;
export type DaemonWorkspaceInitializedEvent = DaemonEventEnvelope<
  'workspace_initialized',
  DaemonWorkspaceInitializedData
>;
export type DaemonGithubSetupCompletedEvent = DaemonEventEnvelope<
  'github_setup_completed',
  DaemonGithubSetupCompletedData
>;
export type DaemonMcpServerRestartedEvent = DaemonEventEnvelope<
  'mcp_server_restarted',
  DaemonMcpServerRestartedData
>;
export type DaemonMcpServerRestartRefusedEvent = DaemonEventEnvelope<
  'mcp_server_restart_refused',
  DaemonMcpServerRestartRefusedData
>;

export interface DaemonSettingsReloadedData {
  env: { updatedKeys: string[]; removedKeys: string[] };
  changedKeys: string[];
  childReloaded: boolean;
  sessionsRefreshed?: string[];
  sessionsSkipped?: string[];
  childError?: string;
  runtimeEnvironmentApplied?: boolean;
  [key: string]: unknown;
}
export type DaemonSettingsReloadedEvent = DaemonEventEnvelope<
  'settings_reloaded',
  DaemonSettingsReloadedData
>;

export type DaemonAuthDeviceFlowStartedEvent = DaemonEventEnvelope<
  'auth_device_flow_started',
  DaemonAuthDeviceFlowStartedData
>;
export type DaemonAuthDeviceFlowThrottledEvent = DaemonEventEnvelope<
  'auth_device_flow_throttled',
  DaemonAuthDeviceFlowThrottledData
>;
export type DaemonAuthDeviceFlowAuthorizedEvent = DaemonEventEnvelope<
  'auth_device_flow_authorized',
  DaemonAuthDeviceFlowAuthorizedData
>;
export type DaemonAuthDeviceFlowFailedEvent = DaemonEventEnvelope<
  'auth_device_flow_failed',
  DaemonAuthDeviceFlowFailedData
>;
export type DaemonAuthDeviceFlowCancelledEvent = DaemonEventEnvelope<
  'auth_device_flow_cancelled',
  DaemonAuthDeviceFlowCancelledData
>;

export type DaemonFollowupSuggestionEvent = DaemonEventEnvelope<
  'followup_suggestion',
  DaemonFollowupSuggestionData
>;

export type DaemonModLogEvent = DaemonEventEnvelope<
  'mod_log',
  DaemonModLogData
>;

export type DaemonChannelDeliveryResultEvent = DaemonEventEnvelope<
  'channel_delivery_result',
  DaemonChannelDeliveryResultData
>;

export type DaemonTurnCompleteEvent = DaemonEventEnvelope<
  'turn_complete',
  DaemonTurnCompleteData
>;
export type DaemonTurnErrorEvent = DaemonEventEnvelope<
  'turn_error',
  DaemonTurnErrorData
>;
export type DaemonSessionMessagesDeletedEvent = DaemonEventEnvelope<
  'session_messages_deleted',
  DaemonSessionMessagesDeletedData
>;
export type DaemonSessionRewoundEvent = DaemonEventEnvelope<
  'session_rewound',
  DaemonSessionRewoundData
>;
export type DaemonSessionSnapshotEvent = DaemonEventEnvelope<
  'session_snapshot',
  DaemonSessionSnapshotData
>;
export type DaemonSessionRecordingDegradedEvent = DaemonEventEnvelope<
  'session_recording_degraded',
  DaemonSessionRecordingDegradedData
>;
export type DaemonSessionBranchedEvent = DaemonEventEnvelope<
  'session_branched',
  DaemonSessionBranchedData
>;

export type DaemonAuthEvent =
  | DaemonAuthDeviceFlowStartedEvent
  | DaemonAuthDeviceFlowThrottledEvent
  | DaemonAuthDeviceFlowAuthorizedEvent
  | DaemonAuthDeviceFlowFailedEvent
  | DaemonAuthDeviceFlowCancelledEvent;

export type DaemonSessionEvent =
  | DaemonSessionUpdateEvent
  | DaemonModelSwitchedEvent
  | DaemonModelSwitchFailedEvent
  | DaemonSessionDiedEvent
  | DaemonSessionClosedEvent
  | DaemonSessionMetadataUpdatedEvent
  | DaemonSessionRecordingDegradedEvent
  | DaemonArtifactChangedEvent
  | DaemonSubSessionTaskChangedEvent
  | DaemonMidTurnMessageInjectedEvent
  | DaemonMidTurnMessagesReorderedEvent
  | DaemonWorkspaceRegistrationChangedEvent
  | DaemonPendingPromptEvent
  | DaemonChannelDeliveryResultEvent
  | DaemonSessionBranchedEvent;

export type DaemonControlEvent =
  | DaemonPermissionRequestEvent
  | DaemonPermissionResolvedEvent
  | DaemonPermissionAlreadyResolvedEvent
  | DaemonPermissionPartialVoteEvent
  | DaemonPermissionForbiddenEvent
  | DaemonApprovalModeChangedEvent
  | DaemonToolToggledEvent
  | DaemonSettingsChangedEvent
  | DaemonWorkspaceInitializedEvent
  | DaemonGithubSetupCompletedEvent
  | DaemonMcpServerRestartedEvent
  | DaemonMcpServerRestartRefusedEvent
  | DaemonSettingsReloadedEvent
  | DaemonMcpServerAddedEvent
  | DaemonMcpServerRemovedEvent
  | DaemonSubSessionPrepareEvent
  | DaemonSessionMessagesDeletedEvent
  | DaemonSessionRewoundEvent;

export type DaemonStreamLifecycleEvent =
  | DaemonClientEvictedEvent
  | DaemonSlowClientWarningEvent
  | DaemonStreamErrorEvent
  | DaemonStateResyncRequiredEvent
  | DaemonHistoryTruncatedEvent;

/**
 * MCP guardrail push events. Grouped as their own union member (rather
 * than folded into `DaemonStreamLifecycleEvent`) because they report
 * McpClientManager state, not the SSE subscriber's queue health or the
 * daemon's stream lifecycle. Adapters that only care about "is the
 * stream alive" can ignore this whole branch.
 */
export type DaemonMcpGuardrailEvent =
  | DaemonMcpBudgetWarningEvent
  | DaemonMcpChildRefusedBatchEvent;

/**
 * Workspace-level mutation signals fanned out through every active
 * session's bus. Non-terminal; clients use them to refresh cached
 * views of workspace memory / agents.
 */
export type DaemonWorkspaceMutationEvent =
  | DaemonMemoryChangedEvent
  | DaemonAgentChangedEvent
  | DaemonTrustChangeRequestedEvent
  | DaemonExtensionsChangedEvent
  | DaemonMcpServerChangedEvent;

/**
 * Daemon assist push events — non-terminal UX hints emitted by the ACP
 * child on the per-session SSE bus. Today only `followup_suggestion`
 * (server-side ghost-text suggestion after each end_turn); the union
 * is reserved for future assist events (e.g. server-side speculation
 * results, contextual help) that share the same "best-effort UX hint,
 * client may ignore" semantics. Adapters that don't render assist
 * hints can ignore this whole branch.
 */
export type DaemonAssistEvent = DaemonFollowupSuggestionEvent;

export type DaemonTurnEvent = DaemonTurnCompleteEvent | DaemonTurnErrorEvent;

export type KnownDaemonEvent =
  | DaemonSessionEvent
  | DaemonSourceChangedEvent
  | DaemonSwarmUpdatedEvent
  | DaemonControlEvent
  | DaemonStreamLifecycleEvent
  | DaemonMcpGuardrailEvent
  | DaemonWorkspaceMutationEvent
  | DaemonAuthEvent
  | DaemonAssistEvent
  | DaemonTurnEvent
  | DaemonSessionSnapshotEvent
  | DaemonModLogEvent;

export interface DaemonSessionViewState {
  lastEventId?: number;
  /**
   * The session this stream belongs to. Ownership-filtered frames (e.g.
   * `approval_mode_changed` from an older daemon that still fan it out to
   * peers) are only rejected once this is set, and it cannot be inferred
   * from such a frame — a foreign frame would claim ownership itself.
   * Seed it from the subscription: `createDaemonSessionViewState({
   * sessionId: session.sessionId })`.
   */
  sessionId?: string;
  /**
   * False once this stream observes a terminal frame. For client_evicted and
   * stream_error this only describes the current stream, not the remote
   * daemon session's lifetime.
   */
  alive: boolean;
  currentModelId?: string;
  displayName?: string;
  recordingDegraded: boolean;
  pendingPermissions: Record<string, DaemonPermissionRequestData>;
  lastSessionUpdate?: DaemonSessionUpdateData;
  lastModelSwitchFailure?: DaemonModelSwitchFailedData;
  terminalEvent?:
    | DaemonSessionDiedEvent
    | DaemonSessionClosedEvent
    | DaemonClientEvictedEvent
    | DaemonStreamErrorEvent;
  streamError?: DaemonStreamErrorData;
  unrecognizedKnownEventCount: number;
  lastUnrecognizedKnownEvent?: DaemonEvent;
  droppedPermissionRequestCount: number;
  lastDroppedPermissionRequestId?: string;
  unmatchedPermissionResolutionCount: number;
  lastUnmatchedPermissionResolutionId?: string;
  /**
   * Count of `slow_client_warning` frames this stream has observed.
   * Non-terminal — warnings precede eviction but don't themselves
   * close the stream. Adapters tap this counter to surface "your
   * stream is lagging" UI before `client_evicted` arrives.
   */
  slowClientWarningCount: number;
  lastSlowClientWarning?: DaemonSlowClientWarningData;
  /**
   * Count of `mcp_budget_warning` frames this stream has observed.
   * Non-terminal -- warning fires on the upward 75% crossing and
   * re-arms below 37.5%, so a flapping budget produces at most one
   * warning per crossing episode. Adapters tap this counter to surface
   * MCP-pressure UI; the snapshot at `GET /workspace/mcp` still carries
   * the authoritative state-after-reconnect.
   *
   * **Workspace-scope multiplier**: when the daemon advertises
   * `mcp_workspace_pool` and the budget is workspace-scoped
   * (`scope: 'workspace'` on the event payload), a SINGLE underlying
   * budget crossing fans out as N notifications -- one per attached
   * session. Each session's reducer increments its OWN counter
   * independently, so this counter is per-stream NOT per-budget-event.
   * Consumers aggregating `mcpBudgetWarningCount` across multiple
   * sessions on the same connection will count an N* multiplier; gate
   * on `isWorkspaceScopedBudgetEvent` (or branch on
   * `lastMcpBudgetWarning?.scope === 'workspace'`) and divide by the
   * active session count if a workspace-level "events fired" tally is
   * needed. The per-stream counter remains the right shape for "did
   * THIS session see budget pressure" UI.
   */
  mcpBudgetWarningCount: number;
  lastMcpBudgetWarning?: DaemonMcpBudgetWarningData;
  /**
   * Count of `mcp_child_refused_batch` frames this stream has
   * observed. Each frame is a single batch (per discovery pass, or
   * length-1 from `readResource`'s lazy-spawn refusal); the count
   * reflects batches not refused-server entries. Mirrors the
   * snapshot's `disabledReason: 'budget'` per-server tag.
   *
   * **Workspace-scope multiplier**: same N* fan-out semantics as
   * `mcpBudgetWarningCount` -- one workspace-scoped refused_batch
   * event becomes N reducer increments across N attached sessions on
   * the daemon's connection.
   */
  mcpChildRefusedBatchCount: number;
  lastMcpChildRefusedBatch?: DaemonMcpChildRefusedBatchData;
  /**
   * Most recent workspace mutation observed on this stream (memory or
   * agent change). Non-terminal -- adapters render a "memory just
   * changed" / "agent X updated" toast and re-fetch the relevant
   * workspace status route. Captures only the latest event; older
   * events are not retained because the route's read-after-write
   * contract makes the event a hint, not the source of truth.
   */
  lastWorkspaceMutation?: DaemonMemoryChangedData | DaemonAgentChangedData;
  lastWorkspaceMutationType?: 'memory_changed' | 'agent_changed';
  /**
   * The most recent approval-mode change observed for this session,
   * plus a count for diagnostic UIs that want to render "approval mode
   * toggled N times this session". Non-terminal.
   */
  approvalMode?: string;
  planExecutionMode?: string;
  approvalModeChangedCount: number;
  /**
   * `approval_mode_changed` frames rejected because they named a different
   * session. Without this a view seeded with a stale id cannot tell "the
   * daemon sent no mode changes" from "every mode change was filtered".
   */
  ignoredForeignApprovalModeCount: number;
  lastIgnoredForeignApprovalModeChange?: DaemonApprovalModeChangedData;
  lastApprovalModeChange?: DaemonApprovalModeChangedData;
  /**
   * Workspace-scoped fan-out -- every session bus receives
   * `tool_toggled` events so cross-session UIs can update "this tool
   * is disabled in the workspace" badges in real time. Non-terminal.
   */
  toolToggleCount: number;
  lastToolToggle?: DaemonToolToggledData;
  /**
   * Workspace-scoped -- every session bus receives
   * `workspace_initialized` events. `lastWorkspaceInit` records the
   * most recent envelope so adapters can render a "QWEN.md was just
   * scaffolded by another client" notice without polling.
   */
  workspaceInitCount: number;
  lastWorkspaceInit?: DaemonWorkspaceInitializedData;
  /**
   * Workspace-scoped MCP restart counters. Only
   * `mcp_server_restarted` increments `mcpRestartCount`; soft skips
   * (`mcp_server_restart_refused`) increment `mcpRestartRefusedCount`
   * separately so adapters can distinguish "the user kept hitting
   * restart but it's been refused" from "we've actually rotated the
   * server N times."
   */
  mcpRestartCount: number;
  lastMcpRestart?: DaemonMcpServerRestartedData;
  mcpRestartRefusedCount: number;
  lastMcpRestartRefused?: DaemonMcpServerRestartRefusedData;
  /**
   * Per-pending consensus vote progress, keyed by `requestId`.
   * Updated on every `permission_partial_vote` frame; cleared when
   * the corresponding `permission_resolved` /
   * `permission_already_resolved` arrives. Daemons running
   * non-consensus policies never populate this map.
   */
  permissionVoteProgress: Record<string, DaemonPermissionPartialVoteData>;
  /**
   * Bounded history of recent `permission_forbidden` events on this
   * session -- first 32 retained, oldest evicted on overflow. Adapters
   * use this to render "client X tried to vote but was rejected"
   * notices for the session.
   */
  forbiddenVotes: readonly DaemonPermissionForbiddenData[];
  /**
   * Total `permission_forbidden` event count this stream has observed
   * (including ones evicted from `forbiddenVotes`).
   */
  forbiddenVoteCount: number;
  /**
   * Set to true when the reducer observes a `state_resync_required`
   * frame from the daemon
   * (consumer reconnected with `Last-Event-ID` past the daemon's
   * ring eviction point — events between last-delivered and ring-
   * head were lost, so the accumulated view state is stale relative
   * to the daemon's truth).
   *
   * While true, the reducer **auto-skips** all non-terminal delta
   * events (still advances `lastEventId`) to prevent the consumer
   * from rendering against a known-stale state. Terminal lifecycle
   * events (`session_died` / `session_closed` / `client_evicted` /
   * `stream_error`) still apply because they're critical end-of-
   * stream signals that don't depend on prior state being current.
   *
   * Consumer recovery: when this is true, call `loadSession` to
   * fetch the daemon's canonical session snapshot, then reconstruct
   * view state via `createDaemonSessionViewState({...loaded state})`.
   * The fresh state seed clears the flag implicitly (a new reducer
   * instance starts fresh).
   */
  awaitingResync: boolean;
  /**
   * Count of `state_resync_required` frames this stream has observed.
   * Typically 0 (no resync) or 1 (single ring-eviction event);
   * higher counts indicate the consumer is reconnecting repeatedly
   * past the ring boundary, which is itself a debuggable signal
   * (network instability or ring sizing wrong for the workload).
   */
  resyncRequiredCount: number;
  /** Most recent resync payload (reason + gap range). */
  lastResyncRequired?: DaemonStateResyncRequiredData;
  /**
   * Count of `history_truncated` markers observed from bounded replay
   * snapshots. This is informational only and does not imply stale local state
   * or trigger resync recovery.
   */
  historyTruncatedCount: number;
  /** Most recent bounded replay-window marker. */
  lastHistoryTruncated?: DaemonHistoryTruncatedData;
  /**
   * Daemon assist push: most recent `followup_suggestion` observed on
   * this session. Adapters render it as ghost-text in the input
   * placeholder; clients self-invalidate on next sendPrompt (no
   * server round-trip needed). `promptId` correlates with the turn
   * that produced the suggestion. Undefined until the daemon emits
   * at least one suggestion.
   */
  lastFollowupSuggestion?: DaemonFollowupSuggestionData;
  lastTurnComplete?: DaemonTurnCompleteData;
  lastTurnError?: DaemonTurnErrorData;
  rewindCount: number;
  lastRewind?: DaemonSessionRewoundData;
  lastBranch?: DaemonSessionBranchedData;
}

/**
 * Bound on `forbiddenVotes` retention. Half of
 * `MAX_PENDING_PER_SESSION` (64) -- forbidden votes are
 * observability records, not pending state, so we keep the smaller
 * bound to avoid blowing the SDK heap on a session that's getting
 * spammed with rejected votes (e.g. an attacker probing
 * `local-only` from a remote IP). Operators with full audit needs
 * should subscribe to the daemon-side audit ring, not the SDK
 * reducer's bounded history.
 */
const MAX_FORBIDDEN_VOTES_PER_SESSION = 32;

/**
 * Event types that the reducer still processes when `awaitingResync`
 * is true. Two categories:
 *
 *   - **`state_resync_required` itself** — so the reducer can update
 *     `lastResyncRequired` / `resyncRequiredCount` for *subsequent*
 *     resync frames (rare but possible: a consumer that reconnects
 *     past the ring twice in succession).
 *   - **Terminal lifecycle frames** — `session_died` / `session_closed`
 *     / `client_evicted` / `stream_error`. Critical end-of-stream
 *     signals that don't depend on prior state being current. UIs
 *     must still see "this session died" even if they were in resync
 *     limbo at the time.
 *
 * Everything else (session_update / permission_* / approval_mode_changed
 * / workspace mutations / mcp guardrail / auth flow events) is auto-
 * skipped while `awaitingResync` is true; `lastEventId` still advances
 * via `advanceLastEventId(base)` so the resync recovery sequence stays
 * monotonic.
 */
const RESYNC_PASSTHROUGH_TYPES = new Set<KnownDaemonEvent['type']>([
  'state_resync_required',
  'history_truncated',
  'session_died',
  'session_closed',
  'client_evicted',
  'stream_error',
  'session_recording_degraded',
  // A5 (#4511): the snapshot is a full-state authoritative frame, not a
  // delta, so it is safe to apply during resync — and it is exactly what
  // lets a client that reconnected past the ring recover currentModelId /
  // approvalMode without waiting for the next loadSession.
  'session_snapshot',
]);

export function createDaemonSessionViewState(
  seed: Partial<DaemonSessionViewState> = {},
): DaemonSessionViewState {
  return {
    alive: seed.alive ?? true,
    pendingPermissions: { ...seed.pendingPermissions },
    lastEventId: seed.lastEventId,
    sessionId: seed.sessionId,
    currentModelId: seed.currentModelId,
    displayName: seed.displayName,
    recordingDegraded: seed.recordingDegraded ?? false,
    lastSessionUpdate: seed.lastSessionUpdate,
    lastModelSwitchFailure: seed.lastModelSwitchFailure,
    terminalEvent: seed.terminalEvent,
    streamError: seed.streamError,
    unrecognizedKnownEventCount: seed.unrecognizedKnownEventCount ?? 0,
    lastUnrecognizedKnownEvent: seed.lastUnrecognizedKnownEvent,
    droppedPermissionRequestCount: seed.droppedPermissionRequestCount ?? 0,
    lastDroppedPermissionRequestId: seed.lastDroppedPermissionRequestId,
    unmatchedPermissionResolutionCount:
      seed.unmatchedPermissionResolutionCount ?? 0,
    lastUnmatchedPermissionResolutionId:
      seed.lastUnmatchedPermissionResolutionId,
    slowClientWarningCount: seed.slowClientWarningCount ?? 0,
    lastSlowClientWarning: seed.lastSlowClientWarning,
    mcpBudgetWarningCount: seed.mcpBudgetWarningCount ?? 0,
    lastMcpBudgetWarning: seed.lastMcpBudgetWarning,
    mcpChildRefusedBatchCount: seed.mcpChildRefusedBatchCount ?? 0,
    lastMcpChildRefusedBatch: seed.lastMcpChildRefusedBatch,
    lastWorkspaceMutation: seed.lastWorkspaceMutation,
    lastWorkspaceMutationType: seed.lastWorkspaceMutationType,
    approvalMode: seed.approvalMode,
    planExecutionMode: seed.planExecutionMode,
    approvalModeChangedCount: seed.approvalModeChangedCount ?? 0,
    ignoredForeignApprovalModeCount: seed.ignoredForeignApprovalModeCount ?? 0,
    lastIgnoredForeignApprovalModeChange:
      seed.lastIgnoredForeignApprovalModeChange,
    lastApprovalModeChange: seed.lastApprovalModeChange,
    toolToggleCount: seed.toolToggleCount ?? 0,
    lastToolToggle: seed.lastToolToggle,
    workspaceInitCount: seed.workspaceInitCount ?? 0,
    lastWorkspaceInit: seed.lastWorkspaceInit,
    mcpRestartCount: seed.mcpRestartCount ?? 0,
    lastMcpRestart: seed.lastMcpRestart,
    mcpRestartRefusedCount: seed.mcpRestartRefusedCount ?? 0,
    lastMcpRestartRefused: seed.lastMcpRestartRefused,
    permissionVoteProgress: { ...seed.permissionVoteProgress },
    forbiddenVotes: seed.forbiddenVotes ? [...seed.forbiddenVotes] : [],
    forbiddenVoteCount: seed.forbiddenVoteCount ?? 0,
    // Fresh view state always starts without a resync requirement.
    // A consumer calling `createDaemonSessionViewState` after
    // `loadSession` to recover from an earlier resync implicitly
    // clears the flag through this default.
    awaitingResync: seed.awaitingResync ?? false,
    resyncRequiredCount: seed.resyncRequiredCount ?? 0,
    lastResyncRequired: seed.lastResyncRequired,
    historyTruncatedCount: seed.historyTruncatedCount ?? 0,
    lastHistoryTruncated: seed.lastHistoryTruncated,
    lastFollowupSuggestion: seed.lastFollowupSuggestion,
    rewindCount: seed.rewindCount ?? 0,
    lastRewind: seed.lastRewind,
    lastBranch: seed.lastBranch,
  };
}

export function isKnownDaemonEvent(
  event: DaemonEvent,
): event is KnownDaemonEvent {
  return asKnownDaemonEvent(event) !== undefined;
}

export function isDaemonEventType<TType extends KnownDaemonEvent['type']>(
  event: DaemonEvent,
  type: TType,
): event is Extract<KnownDaemonEvent, { type: TType }> {
  const known = asKnownDaemonEvent(event);
  return known?.type === type;
}

/**
 * Branch on whether an MCP guardrail event is scoped to the entire
 * workspace (one shared budget across all sessions on this daemon's
 * connection) or per-session (one budget per ACP child). SDK reducers
 * maintain a single counter (`mcpBudgetWarningCount` /
 * `mcpChildRefusedBatchCount`) regardless of scope, but UI consumers
 * rendering "this workspace just hit budget pressure" vs "this session
 * just got refused" can use this helper to disambiguate.
 *
 * Returns `true` only when the event carries an explicit
 * `scope === 'workspace'`. Daemons running with `--no-mcp-pool` / no
 * configured budget keep the field absent (semantically `'session'`);
 * this helper returns `false` for those cases so existing UI logic
 * ("treat all events as per-session") keeps working without a code
 * change.
 *
 * Accepts both `mcp_budget_warning` and `mcp_child_refused_batch`
 * data shapes -- the only two events that carry the `scope` field
 * today.
 */
export function isWorkspaceScopedBudgetEvent(
  data: DaemonMcpBudgetWarningData | DaemonMcpChildRefusedBatchData,
): boolean {
  return data.scope === 'workspace';
}

export function asKnownDaemonEvent(
  event: DaemonEvent,
): KnownDaemonEvent | undefined {
  switch (event.type) {
    case 'session_update':
      return isRecord(event.data)
        ? (event as DaemonSessionUpdateEvent)
        : undefined;
    case 'permission_request':
      return isPermissionRequestData(event.data)
        ? (event as DaemonPermissionRequestEvent)
        : undefined;
    case 'permission_resolved':
      return isPermissionResolvedData(event.data)
        ? (event as DaemonPermissionResolvedEvent)
        : undefined;
    case 'permission_already_resolved':
      return isPermissionAlreadyResolvedData(event.data)
        ? (event as DaemonPermissionAlreadyResolvedEvent)
        : undefined;
    case 'permission_partial_vote':
      return isPermissionPartialVoteData(event.data)
        ? (event as DaemonPermissionPartialVoteEvent)
        : undefined;
    case 'permission_forbidden':
      return isPermissionForbiddenData(event.data)
        ? (event as DaemonPermissionForbiddenEvent)
        : undefined;
    case 'model_switched':
      return isModelSwitchedData(event.data)
        ? (event as DaemonModelSwitchedEvent)
        : undefined;
    case 'model_switch_failed':
      return isModelSwitchFailedData(event.data)
        ? (event as DaemonModelSwitchFailedEvent)
        : undefined;
    case 'session_died':
      return isSessionDiedData(event.data)
        ? (event as DaemonSessionDiedEvent)
        : undefined;
    case 'session_closed':
      return isSessionClosedData(event.data)
        ? (event as DaemonSessionClosedEvent)
        : undefined;
    case 'session_metadata_updated':
      return isSessionMetadataUpdatedData(event.data)
        ? (event as DaemonSessionMetadataUpdatedEvent)
        : undefined;
    case 'session_recording_degraded':
      return isSessionRecordingDegradedData(event.data)
        ? (event as DaemonSessionRecordingDegradedEvent)
        : undefined;
    case 'source_changed':
      return isRecord(event.data) &&
        typeof event.data['sessionId'] === 'string' &&
        Number.isInteger(event.data['revision']) &&
        Number(event.data['revision']) >= 0
        ? (event as DaemonSourceChangedEvent)
        : undefined;
    case SWARM_UPDATED_EVENT:
      return isRecord(event.data) &&
        typeof event.data['sessionId'] === 'string' &&
        isNonEmptyString(event.data['swarmId']) &&
        typeof event.data['head'] === 'number' &&
        Number.isSafeInteger(event.data['head']) &&
        event.data['head'] >= 0 &&
        typeof event.data['revision'] === 'number' &&
        Number.isSafeInteger(event.data['revision']) &&
        event.data['revision'] >= 0
        ? (event as DaemonSwarmUpdatedEvent)
        : undefined;
    case 'artifact_changed':
      return isArtifactChangedData(event.data)
        ? (event as DaemonArtifactChangedEvent)
        : undefined;
    case 'sub_session_task_changed':
      return isRecord(event.data) && isNonEmptyString(event.data['sessionId'])
        ? (event as DaemonSubSessionTaskChangedEvent)
        : undefined;
    case MID_TURN_MESSAGE_INJECTED_EVENT: {
      const data = asMidTurnMessageInjectedData(event.data);
      return data
        ? ({ ...event, data } as DaemonMidTurnMessageInjectedEvent)
        : undefined;
    }
    case MID_TURN_MESSAGES_REORDERED_EVENT:
      return isRecord(event.data) && isNonEmptyString(event.data['sessionId'])
        ? (event as DaemonMidTurnMessagesReorderedEvent)
        : undefined;
    case WORKSPACE_REGISTRATION_CHANGED_EVENT:
      return event.id !== undefined &&
        Number.isSafeInteger(event.id) &&
        event.id > 0 &&
        isNonEmptyString(event.promptId) &&
        isNonEmptyString(event.originatorClientId) &&
        isRecord(event.data) &&
        isNonEmptyString(event.data['sessionId'])
        ? (event as DaemonWorkspaceRegistrationChangedEvent)
        : undefined;
    case PENDING_PROMPT_ADDED_EVENT:
      return isPendingPromptAddedData(event.data)
        ? (event as DaemonPendingPromptAddedEvent)
        : undefined;
    case PENDING_PROMPT_STARTED_EVENT:
      return isPendingPromptStartedData(event.data)
        ? (event as DaemonPendingPromptStartedEvent)
        : undefined;
    case PENDING_PROMPT_COMPLETED_EVENT:
      return isPendingPromptCompletedData(event.data)
        ? (event as DaemonPendingPromptCompletedEvent)
        : undefined;
    case 'client_evicted':
      return isClientEvictedData(event.data)
        ? (event as DaemonClientEvictedEvent)
        : undefined;
    case 'slow_client_warning':
      return isSlowClientWarningData(event.data)
        ? (event as DaemonSlowClientWarningEvent)
        : undefined;
    case 'stream_error':
      return isStreamErrorData(event.data)
        ? (event as DaemonStreamErrorEvent)
        : undefined;
    case 'state_resync_required':
      return isStateResyncRequiredData(event.data)
        ? (event as DaemonStateResyncRequiredEvent)
        : undefined;
    case 'history_truncated':
      return isHistoryTruncatedData(event.data)
        ? (event as DaemonHistoryTruncatedEvent)
        : undefined;
    case 'mcp_budget_warning':
      return isMcpBudgetWarningData(event.data)
        ? (event as DaemonMcpBudgetWarningEvent)
        : undefined;
    case 'mcp_child_refused_batch':
      return isMcpChildRefusedBatchData(event.data)
        ? (event as DaemonMcpChildRefusedBatchEvent)
        : undefined;
    case 'memory_changed':
      return isMemoryChangedData(event.data)
        ? (event as DaemonMemoryChangedEvent)
        : undefined;
    case 'agent_changed':
      return isAgentChangedData(event.data)
        ? (event as DaemonAgentChangedEvent)
        : undefined;
    case 'auth_device_flow_started':
      return isAuthDeviceFlowStartedData(event.data)
        ? (event as DaemonAuthDeviceFlowStartedEvent)
        : undefined;
    case 'auth_device_flow_throttled':
      return isAuthDeviceFlowThrottledData(event.data)
        ? (event as DaemonAuthDeviceFlowThrottledEvent)
        : undefined;
    case 'auth_device_flow_authorized':
      return isAuthDeviceFlowAuthorizedData(event.data)
        ? (event as DaemonAuthDeviceFlowAuthorizedEvent)
        : undefined;
    case 'auth_device_flow_failed':
      return isAuthDeviceFlowFailedData(event.data)
        ? (event as DaemonAuthDeviceFlowFailedEvent)
        : undefined;
    case 'auth_device_flow_cancelled':
      return isAuthDeviceFlowCancelledData(event.data)
        ? (event as DaemonAuthDeviceFlowCancelledEvent)
        : undefined;
    case 'approval_mode_changed':
      return isApprovalModeChangedData(event.data)
        ? (event as DaemonApprovalModeChangedEvent)
        : undefined;
    case 'tool_toggled':
      return isToolToggledData(event.data)
        ? (event as DaemonToolToggledEvent)
        : undefined;
    case 'settings_changed':
      return isSettingsChangedData(event.data)
        ? (event as DaemonSettingsChangedEvent)
        : undefined;
    case 'trust_change_requested':
      return isTrustChangeRequestedData(event.data)
        ? (event as DaemonTrustChangeRequestedEvent)
        : undefined;
    case 'workspace_initialized':
      return isWorkspaceInitializedData(event.data)
        ? (event as DaemonWorkspaceInitializedEvent)
        : undefined;
    case 'github_setup_completed':
      return isGithubSetupCompletedData(event.data)
        ? (event as DaemonGithubSetupCompletedEvent)
        : undefined;
    case 'mcp_server_restarted':
      return isMcpServerRestartedData(event.data)
        ? (event as DaemonMcpServerRestartedEvent)
        : undefined;
    case 'mcp_server_restart_refused':
      return isMcpServerRestartRefusedData(event.data)
        ? (event as DaemonMcpServerRestartRefusedEvent)
        : undefined;
    case 'mcp_server_changed':
      return isMcpServerChangedData(event.data)
        ? (event as DaemonMcpServerChangedEvent)
        : undefined;
    case 'settings_reloaded':
      return event.data != null && typeof event.data === 'object'
        ? (event as DaemonSettingsReloadedEvent)
        : undefined;
    case 'followup_suggestion':
      return isFollowupSuggestionData(event.data)
        ? (event as DaemonFollowupSuggestionEvent)
        : undefined;
    case 'mod_log':
      return isModLogData(event.data)
        ? (event as DaemonModLogEvent)
        : undefined;
    case 'channel_delivery_result':
      return isChannelDeliveryResultData(event.data)
        ? (event as DaemonChannelDeliveryResultEvent)
        : undefined;
    case 'mcp_server_added':
      return isMcpServerAddedData(event.data)
        ? (event as DaemonMcpServerAddedEvent)
        : undefined;
    case 'mcp_server_removed':
      return isMcpServerRemovedData(event.data)
        ? (event as DaemonMcpServerRemovedEvent)
        : undefined;
    case 'sub_session_prepare':
      return isSubSessionPrepareData(event.data)
        ? (event as DaemonSubSessionPrepareEvent)
        : undefined;
    case 'extensions_changed':
      return isExtensionsChangedData(event.data)
        ? (event as DaemonExtensionsChangedEvent)
        : undefined;
    case 'turn_complete':
      return isTurnCompleteData(event.data)
        ? (event as DaemonTurnCompleteEvent)
        : undefined;
    case 'turn_error':
      return isTurnErrorData(event.data)
        ? (event as DaemonTurnErrorEvent)
        : undefined;
    case 'session_messages_deleted':
      return isSessionMessagesDeletedData(event.data)
        ? (event as DaemonSessionMessagesDeletedEvent)
        : undefined;
    case 'session_rewound':
      return isSessionRewoundData(event.data)
        ? (event as DaemonSessionRewoundEvent)
        : undefined;
    case 'session_snapshot':
      return isSessionSnapshotData(event.data)
        ? (event as DaemonSessionSnapshotEvent)
        : undefined;
    case 'session_branched':
      return isSessionBranchedData(event.data)
        ? (event as DaemonSessionBranchedEvent)
        : undefined;
    default:
      return undefined;
  }
}

function isSessionMessagesDeletedData(
  value: unknown,
): value is DaemonSessionMessagesDeletedData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['sessionId']) &&
    Array.isArray(value['deletedGroupIds']) &&
    value['deletedGroupIds'].every((id) => typeof id === 'string') &&
    Array.isArray(value['deletedPromptIds']) &&
    value['deletedPromptIds'].every((id) => typeof id === 'string')
  );
}

function isSessionRewoundData(
  value: unknown,
): value is DaemonSessionRewoundData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['sessionId']) &&
    isNonEmptyString(value['promptId']) &&
    isFiniteNumber(value['targetTurnIndex']) &&
    (value['replay'] === undefined ||
      (Array.isArray(value['replay']) &&
        value['replay'].every(
          (event) =>
            isRecord(event) &&
            event['v'] === 1 &&
            isNonEmptyString(event['type']) &&
            event['type'] !== 'session_rewound' &&
            'data' in event &&
            (!isRecord(event['data']) ||
              event['data']['sessionId'] === undefined ||
              event['data']['sessionId'] === value['sessionId'] ||
              (event['type'] === 'approval_mode_changed' &&
                event['data']['persisted'] === true)),
        ))) &&
    Array.isArray(value['filesChanged']) &&
    Array.isArray(value['filesFailed'])
  );
}

export function reduceDaemonSessionEvent(
  state: DaemonSessionViewState,
  rawEvent: DaemonEvent,
): DaemonSessionViewState {
  const base = advanceLastEventId(state, rawEvent.id);
  const event = asKnownDaemonEvent(rawEvent);
  if (!event) {
    if (!isKnownDaemonEventTypeName(rawEvent.type)) return base;
    return {
      ...base,
      unrecognizedKnownEventCount: base.unrecognizedKnownEventCount + 1,
      lastUnrecognizedKnownEvent: rawEvent,
    };
  }

  // When `awaitingResync` is set, the consumer's accumulated view
  // state is known stale -- the daemon's ring evicted events between
  // the consumer's last delivered id and reconnect. Auto-skip
  // non-terminal delta events (still advance `lastEventId` via
  // `base`) so the consumer doesn't render against stale state.
  // Terminal lifecycle events still apply -- they're critical
  // end-of-stream signals that don't depend on prior state. The
  // flag clears when the consumer calls `loadSession` and
  // reconstructs view state via `createDaemonSessionViewState`.
  if (base.awaitingResync && !RESYNC_PASSTHROUGH_TYPES.has(event.type)) {
    return base;
  }

  switch (event.type) {
    case 'session_update':
      return {
        ...base,
        // ACP SessionNotification carries sessionId at the top level today;
        // keep this aligned with httpAcpBridge's emission shape.
        sessionId: getString(event.data, 'sessionId') ?? base.sessionId,
        lastSessionUpdate: event.data,
      };
    case 'permission_request': {
      const isExistingRequest = event.data.requestId in base.pendingPermissions;
      if (
        !isExistingRequest &&
        Object.keys(base.pendingPermissions).length >= MAX_PENDING_PER_SESSION
      ) {
        return {
          ...base,
          droppedPermissionRequestCount: base.droppedPermissionRequestCount + 1,
          lastDroppedPermissionRequestId: event.data.requestId,
        };
      }
      return {
        ...base,
        sessionId: event.data.sessionId,
        pendingPermissions: {
          ...base.pendingPermissions,
          [event.data.requestId]: clonePermissionRequestData(event.data),
        },
      };
    }
    case 'permission_resolved': {
      // Even on the unmatched path (SDK reconnected mid-permission
      // and missed `permission_request`), clear any orphan progress
      // entry that a `permission_partial_vote` may have left behind.
      // Otherwise `permissionVoteProgress[requestId]` persists until
      // session end. The matched path also clears it (below).
      const permissionVoteProgress = { ...base.permissionVoteProgress };
      delete permissionVoteProgress[event.data.requestId];
      if (!(event.data.requestId in base.pendingPermissions)) {
        return {
          ...base,
          permissionVoteProgress,
          unmatchedPermissionResolutionCount:
            base.unmatchedPermissionResolutionCount + 1,
          lastUnmatchedPermissionResolutionId: event.data.requestId,
        };
      }
      const pendingPermissions = { ...base.pendingPermissions };
      delete pendingPermissions[event.data.requestId];
      return { ...base, pendingPermissions, permissionVoteProgress };
    }
    case 'permission_already_resolved': {
      // Same as permission_resolved: unconditionally clear any orphan
      // progress entry on the unmatched / matched paths.
      const permissionVoteProgress = { ...base.permissionVoteProgress };
      delete permissionVoteProgress[event.data.requestId];
      if (!(event.data.requestId in base.pendingPermissions)) {
        return {
          ...base,
          permissionVoteProgress,
          unmatchedPermissionResolutionCount:
            base.unmatchedPermissionResolutionCount + 1,
          lastUnmatchedPermissionResolutionId: event.data.requestId,
        };
      }
      const pendingPermissions = { ...base.pendingPermissions };
      delete pendingPermissions[event.data.requestId];
      return { ...base, pendingPermissions, permissionVoteProgress };
    }
    case 'permission_partial_vote': {
      // Accumulate consensus vote progress. If the requestId isn't in
      // `pendingPermissions` (race / replay misalignment because the
      // SDK reconnected mid-permission and missed
      // `permission_request`), still record progress here. Both
      // `permission_resolved` and `permission_already_resolved`
      // reducer cases above unconditionally clear any orphan
      // `permissionVoteProgress` entry, so a missed-request reconnect
      // is recovered as soon as the corresponding resolution frame
      // arrives.
      //
      // Stamp the envelope's `originatorClientId` (prompt originator)
      // onto the stored data so view-state consumers can attribute
      // the partial vote to the prompting client. Mirrors the
      // `mergeOriginator` pattern used by approval-mode / tool-toggle
      // / workspace-init / mcp-restart reducer cases.
      return {
        ...base,
        permissionVoteProgress: {
          ...base.permissionVoteProgress,
          [event.data.requestId]: mergeOriginator(event.data, event),
        },
      };
    }
    case 'permission_forbidden': {
      // Append to bounded history and bump count. Same
      // mergeOriginator treatment as the partial-vote case above.
      // `event.data` carries the BLOCKED voter's clientId; the
      // envelope's `originatorClientId` carries the prompt originator.
      // Both are useful -- consumers reading view state need the
      // prompt originator without having to keep the original event
      // around.
      const next = base.forbiddenVotes.slice();
      next.push(mergeOriginator(event.data, event));
      while (next.length > MAX_FORBIDDEN_VOTES_PER_SESSION) {
        next.shift();
      }
      return {
        ...base,
        forbiddenVotes: next,
        forbiddenVoteCount: base.forbiddenVoteCount + 1,
      };
    }
    case 'model_switched':
      return {
        ...base,
        sessionId: event.data.sessionId,
        currentModelId: event.data.modelId || undefined,
        lastModelSwitchFailure: undefined,
      };
    case 'model_switch_failed':
      return {
        ...base,
        sessionId: event.data.sessionId,
        lastModelSwitchFailure: event.data,
      };
    case 'session_died':
      return {
        ...base,
        sessionId: event.data.sessionId,
        alive: false,
        terminalEvent: chooseTerminalEvent(base.terminalEvent, event),
        pendingPermissions: {},
        permissionVoteProgress: {},
        // Terminal events must also drop `forbiddenVotes` history so
        // adapters reading view state for a dead session don't render
        // stale rejection data.
        forbiddenVotes: [],
        forbiddenVoteCount: 0,
      };
    case 'session_closed':
      return {
        ...base,
        sessionId: event.data.sessionId,
        alive: false,
        terminalEvent: chooseTerminalEvent(base.terminalEvent, event),
        pendingPermissions: {},
        permissionVoteProgress: {},
        // See session_died: clear forbiddenVotes on terminal events.
        forbiddenVotes: [],
        forbiddenVoteCount: 0,
      };
    case 'session_metadata_updated':
      return {
        ...base,
        sessionId: event.data.sessionId,
        displayName: event.data.displayName,
      };
    case 'client_evicted':
      return {
        ...base,
        alive: false,
        terminalEvent: chooseTerminalEvent(base.terminalEvent, event),
        pendingPermissions: {},
        permissionVoteProgress: {},
        // See session_died: clear forbiddenVotes on terminal events.
        forbiddenVotes: [],
        forbiddenVoteCount: 0,
      };
    case 'slow_client_warning':
      // Non-terminal: warning precedes eviction but doesn't close
      // the stream on its own. Count + capture the latest snapshot
      // so adapters can render lag UI (or pre-emptively detach).
      // `alive` and `pendingPermissions` are unchanged.
      return {
        ...base,
        slowClientWarningCount: base.slowClientWarningCount + 1,
        lastSlowClientWarning: event.data,
      };
    case 'stream_error':
      return {
        ...base,
        alive: false,
        terminalEvent: chooseTerminalEvent(base.terminalEvent, event),
        streamError: event.data,
        pendingPermissions: {},
        permissionVoteProgress: {},
        // See session_died: clear forbiddenVotes on terminal events.
        forbiddenVotes: [],
        forbiddenVoteCount: 0,
      };
    case 'state_resync_required':
      // Mark the accumulated
      // view state as stale; subsequent non-terminal deltas are
      // auto-skipped at the top-of-reducer gate above until consumer
      // recovery via `loadSession` + `createDaemonSessionViewState`.
      // `alive` and `terminalEvent` are NOT touched — the stream is
      // still healthy; only the consumer's local accumulation is
      // suspect. `pendingPermissions` is intentionally preserved
      // (cleared by `loadSession`-driven recovery, not by the
      // resync signal itself) so we don't synthesize a no-op
      // "permission no longer pending" state transition while the
      // consumer is still figuring out what's real.
      return {
        ...base,
        awaitingResync: true,
        resyncRequiredCount: base.resyncRequiredCount + 1,
        lastResyncRequired: event.data,
      };
    case 'history_truncated':
      return {
        ...base,
        historyTruncatedCount: base.historyTruncatedCount + 1,
        lastHistoryTruncated: event.data,
      };
    case 'mcp_budget_warning':
      // Non-terminal: budget pressure is a status signal, not a stream
      // close. Count + capture latest so adapters can render
      // "MCP pressure" UI; `alive` and `pendingPermissions` unchanged.
      return {
        ...base,
        mcpBudgetWarningCount: base.mcpBudgetWarningCount + 1,
        lastMcpBudgetWarning: event.data,
      };
    case 'mcp_child_refused_batch':
      // Non-terminal: refusals are operator-actionable signals (raise
      // budget / drop servers), not stream lifecycle events. The
      // session keeps running with a smaller MCP fleet.
      return {
        ...base,
        mcpChildRefusedBatchCount: base.mcpChildRefusedBatchCount + 1,
        lastMcpChildRefusedBatch: event.data,
      };
    case 'memory_changed':
      // Non-terminal: adapters render a "memory just changed" hint and
      // re-fetch `GET /workspace/memory` to get the canonical state. We
      // don't append to a list — the latest event is enough since the
      // route's read-after-write contract is the source of truth.
      return {
        ...base,
        lastWorkspaceMutation: event.data,
        lastWorkspaceMutationType: 'memory_changed',
      };
    case 'agent_changed':
      // Same shape as `memory_changed` — non-terminal hint that
      // triggers a `GET /workspace/agents` re-fetch.
      return {
        ...base,
        lastWorkspaceMutation: event.data,
        lastWorkspaceMutationType: 'agent_changed',
      };
    // Auth device-flow events are workspace-scoped; the session reducer
    // is a no-op (consume `lastEventId` via `base` and otherwise pass
    // state through). Workspace-level state lives in `DaemonAuthState`
    // and is projected by `reduceDaemonAuthEvent`.
    case 'auth_device_flow_started':
    case 'auth_device_flow_throttled':
    case 'auth_device_flow_authorized':
    case 'auth_device_flow_failed':
    case 'auth_device_flow_cancelled':
      return base;
    // For the 5 mutation events, copy `event.originatorClientId`
    // (envelope-level) into the stored snapshot. Without this,
    // consumers reading `lastApprovalModeChange` / `lastToolToggle` /
    // `lastWorkspaceInit` / `lastMcpRestart{,Refused}` cannot tell
    // whether the mutation originated from themselves -- even though
    // the raw event carried that information at the envelope level.
    // `mergeOriginator` preserves any pre-existing
    // `data.originatorClientId` (which the daemon does NOT currently
    // populate, but the field exists on the Data interfaces) and falls
    // back to the envelope.
    case 'approval_mode_changed':
      if (
        base.sessionId &&
        event.data.sessionId &&
        event.data.sessionId !== base.sessionId
      ) {
        return {
          ...base,
          ignoredForeignApprovalModeCount:
            base.ignoredForeignApprovalModeCount + 1,
          lastIgnoredForeignApprovalModeChange: event.data,
        };
      }
      return {
        ...base,
        approvalMode: event.data.next,
        planExecutionMode:
          event.data.next === 'plan' ? event.data.planExecutionMode : undefined,
        approvalModeChangedCount: base.approvalModeChangedCount + 1,
        lastApprovalModeChange: mergeOriginator(event.data, event),
      };
    case 'tool_toggled':
      return {
        ...base,
        toolToggleCount: base.toolToggleCount + 1,
        lastToolToggle: mergeOriginator(event.data, event),
      };
    case 'settings_changed':
      return base;
    case 'trust_change_requested':
      return base;
    case 'workspace_initialized':
      // Workspace-scoped fan-out. Non-terminal — just records that a
      // QWEN.md scaffold was performed.
      return {
        ...base,
        workspaceInitCount: base.workspaceInitCount + 1,
        lastWorkspaceInit: mergeOriginator(event.data, event),
      };
    case 'github_setup_completed':
      return base;
    case 'mcp_server_restarted':
      return {
        ...base,
        mcpRestartCount: base.mcpRestartCount + 1,
        lastMcpRestart: mergeOriginator(event.data, event),
      };
    case 'mcp_server_restart_refused':
      return {
        ...base,
        mcpRestartRefusedCount: base.mcpRestartRefusedCount + 1,
        lastMcpRestartRefused: mergeOriginator(event.data, event),
      };
    case 'followup_suggestion': {
      // Daemon assist push: latest suggestion replaces any prior one
      // for this session. Best-effort UX hint — non-terminal,
      // doesn't touch `alive` / `pendingPermissions`. Clients
      // self-invalidate on next sendPrompt (no wire round-trip), so
      // we don't emit "cleared" events on prompt boundaries.
      // Sanitize `suggestions` here so a malformed list on an otherwise valid
      // single-hint frame never leaks non-string entries into reducer state.
      const rawSuggestions = (event.data as { suggestions?: unknown })
        .suggestions;
      const sanitizedSuggestions = Array.isArray(rawSuggestions)
        ? rawSuggestions
            .filter((item): item is string => isNonEmptyString(item))
            .slice(0, 3)
        : [];
      const sanitizedData: DaemonFollowupSuggestionData = {
        ...event.data,
        suggestions:
          sanitizedSuggestions.length > 0 ? sanitizedSuggestions : undefined,
      };
      return {
        ...base,
        lastFollowupSuggestion: sanitizedData,
      };
    }
    case 'turn_complete':
      return {
        ...base,
        lastTurnComplete: event.data,
      };
    case 'turn_error':
      return {
        ...base,
        lastTurnError: event.data,
      };
    // `mid_turn_message_injected` is a transient UX signal (the browser dedupes
    // its own pending queue); like these mcp/settings notices it carries no
    // reduced session-view state.
    case 'session_messages_deleted':
    case 'mcp_server_added':
    case 'mcp_server_removed':
    case 'mcp_server_changed':
    case 'settings_reloaded':
    case 'extensions_changed':
    case 'artifact_changed':
    case 'source_changed':
    case SWARM_UPDATED_EVENT:
    case 'sub_session_task_changed':
    case 'sub_session_prepare':
    case MID_TURN_MESSAGE_INJECTED_EVENT:
    case MID_TURN_MESSAGES_REORDERED_EVENT:
    case WORKSPACE_REGISTRATION_CHANGED_EVENT:
    case PENDING_PROMPT_ADDED_EVENT:
    case PENDING_PROMPT_STARTED_EVENT:
    case PENDING_PROMPT_COMPLETED_EVENT:
    case 'channel_delivery_result':
      return base;
    case 'session_rewound':
      return {
        ...base,
        rewindCount: base.rewindCount + 1,
        lastRewind: mergeOriginator(event.data, event),
      };
    case 'session_snapshot':
      return {
        ...base,
        sessionId: event.data.sessionId,
        ...(event.data.currentModelId != null
          ? { currentModelId: event.data.currentModelId }
          : {}),
        ...(event.data.currentApprovalMode != null
          ? {
              approvalMode: event.data.currentApprovalMode,
              planExecutionMode:
                event.data.currentApprovalMode === 'plan'
                  ? event.data.planExecutionMode
                  : undefined,
            }
          : {}),
        ...(event.data.recordingDegraded !== undefined
          ? { recordingDegraded: event.data.recordingDegraded }
          : {}),
      };
    case 'session_recording_degraded':
      return {
        ...base,
        sessionId: event.data.sessionId,
        recordingDegraded: true,
      };
    case 'session_branched':
      return {
        ...base,
        lastBranch: mergeOriginator(event.data, event),
      };
    case 'mod_log':
      // A transcript line, drawn from the transcript; no view state.
      return base;
    default: {
      const _exhaustive: never = event;
      return _exhaustive;
    }
  }
}

export function reduceDaemonSessionEvents(
  events: Iterable<DaemonEvent>,
  initialState: DaemonSessionViewState = createDaemonSessionViewState(),
): DaemonSessionViewState {
  let state = initialState;
  for (const event of events) state = reduceDaemonSessionEvent(state, event);
  return state;
}

/** Workspace-scoped auth device-flow state. One entry per provider;
 *  the registry's per-provider singleton constraint is reflected here so
 *  adapters can render `state.flows[providerId]` without worrying about
 *  concurrent flows for the same provider. */
export interface DaemonDeviceFlowReducerState {
  deviceFlowId: string;
  status: DaemonAuthDeviceFlowStatus;
  errorKind?: DaemonAuthDeviceFlowErrorKind;
  hint?: string;
  /** Most recent `intervalMs` reported by `auth_device_flow_throttled`. */
  intervalMs?: number;
  /** Most recent SSE event id observed for this flow (NOT a wall-clock
   *  timestamp). Used as a monotonic counter so out-of-order delivery
   *  doesn't let a stale frame overwrite a newer one. `undefined` if
   *  the underlying envelope omitted `id` (synthetic / SDK-internal
   *  frames). Typed as `number | undefined` rather than defaulting to
   *  0 because the daemon-side EventBus assigns ids >= 1, so `0` has
   *  no meaning in real traffic and would break the monotonic gate for
   *  synthetic frames. The gate already short-circuits on
   *  `existing.lastSeenEventId !== undefined`, so undefined is safe. */
  lastSeenEventId: number | undefined;
  /** Set on `authorized` to the credential's expiry, when known. */
  authorizedExpiresAt?: number;
  /** Best-effort non-PII account label echoed from `authorized`. */
  accountAlias?: string;
}

export interface DaemonAuthState {
  flows: Partial<
    Record<DaemonAuthDeviceFlowProviderId, DaemonDeviceFlowReducerState>
  >;
}

export function createDaemonAuthState(
  seed: Partial<DaemonAuthState> = {},
): DaemonAuthState {
  return { flows: { ...(seed.flows ?? {}) } };
}

/**
 * Apply a single auth device-flow event to a workspace-scoped auth state.
 * Non-auth events (sessions, control, lifecycle) pass through unchanged so
 * adapters can fan one event stream into both `reduceDaemonSessionEvent`
 * (per session) and `reduceDaemonAuthEvent` (workspace-wide) without
 * filtering ahead of time.
 *
 * Edge cases:
 *   - `throttled` / `authorized` / `failed` / `cancelled` for a deviceFlowId
 *     not matching the current `flows[providerId]` are dropped: by the time
 *     they arrive, that flow's terminal-grace window has already expired or
 *     the SDK has rebased onto a newer flow. Silently ignoring stale events
 *     is the correct behavior here (events are non-authoritative; the
 *     daemon's GET .../device-flow/:id is the source of truth).
 */
export function reduceDaemonAuthEvent(
  state: DaemonAuthState,
  rawEvent: DaemonEvent,
): DaemonAuthState {
  const event = asKnownDaemonEvent(rawEvent);
  if (!event) return state;
  switch (event.type) {
    case 'auth_device_flow_started': {
      // Gate stale `started` frames the same way as the matching-flow
      // handlers. SSE reconnect with `Last-Event-ID < started.id`
      // would otherwise replay an old started for the SAME
      // deviceFlowId after the SDK reducer already advanced to a
      // terminal state, resetting the visible status to 'pending'.
      // A stale started for an OLDER flow (different deviceFlowId,
      // lower id than the current flow's lastSeenEventId) similarly
      // gets ignored.
      const providerId = event.data.providerId;
      const existing = state.flows[providerId];
      if (
        existing !== undefined &&
        rawEvent.id !== undefined &&
        existing.lastSeenEventId !== undefined &&
        rawEvent.id <= existing.lastSeenEventId
      ) {
        return state;
      }
      return {
        flows: {
          ...state.flows,
          [providerId]: {
            deviceFlowId: event.data.deviceFlowId,
            status: 'pending',
            lastSeenEventId: rawEvent.id ?? existing?.lastSeenEventId,
          },
        },
      };
    }
    case 'auth_device_flow_throttled': {
      const updated = updateMatchingFlow(
        state,
        event.data.deviceFlowId,
        rawEvent.id,
        (flow) => ({
          ...flow,
          intervalMs: event.data.intervalMs,
          lastSeenEventId: rawEvent.id ?? flow.lastSeenEventId,
        }),
      );
      return updated ?? state;
    }
    case 'auth_device_flow_authorized': {
      const providerId = event.data.providerId;
      const existing = state.flows[providerId];
      if (!existing || existing.deviceFlowId !== event.data.deviceFlowId) {
        return state;
      }
      // Enforce monotonicity here too. The deviceFlowId equality
      // check above narrows to "this frame is for the current flow";
      // the id gate then refuses out-of-order replay (e.g. a delayed
      // `authorized` arriving after a more recent `failed` for the
      // same flow, which the daemon's transitionTerminal would never
      // produce but a malformed/synthetic stream could).
      if (
        rawEvent.id !== undefined &&
        existing.lastSeenEventId !== undefined &&
        rawEvent.id <= existing.lastSeenEventId
      ) {
        return state;
      }
      const next: DaemonDeviceFlowReducerState = {
        ...existing,
        status: 'authorized',
        authorizedExpiresAt: event.data.expiresAt,
        accountAlias: event.data.accountAlias,
        errorKind: undefined,
        lastSeenEventId: rawEvent.id ?? existing.lastSeenEventId,
      };
      return { flows: { ...state.flows, [providerId]: next } };
    }
    case 'auth_device_flow_failed': {
      // The daemon's status machine reserves 'expired' for the time-based
      // path (now >= expiresAt). Upstream RFC 8628 errors — including
      // `expired_token` — go to 'error' with `errorKind` carrying the
      // distinction. Earlier drafts collapsed `errorKind: 'expired_token'`
      // to status 'expired', which gave SDK consumers a different
      // status than the daemon's GET endpoint reported. Code-reviewer
      // P1-9 / silent-failure D2: align with daemon, surface errorKind
      // separately.
      const updated = updateMatchingFlow(
        state,
        event.data.deviceFlowId,
        rawEvent.id,
        (flow) => ({
          ...flow,
          status: 'error',
          errorKind: event.data.errorKind,
          hint: event.data.hint,
          lastSeenEventId: rawEvent.id ?? flow.lastSeenEventId,
        }),
      );
      return updated ?? state;
    }
    case 'auth_device_flow_cancelled': {
      const updated = updateMatchingFlow(
        state,
        event.data.deviceFlowId,
        rawEvent.id,
        (flow) => ({
          ...flow,
          status: 'cancelled',
          lastSeenEventId: rawEvent.id ?? flow.lastSeenEventId,
        }),
      );
      return updated ?? state;
    }
    default:
      return state;
  }
}

export function reduceDaemonAuthEvents(
  events: Iterable<DaemonEvent>,
  initialState: DaemonAuthState = createDaemonAuthState(),
): DaemonAuthState {
  let state = initialState;
  for (const event of events) state = reduceDaemonAuthEvent(state, event);
  return state;
}

function updateMatchingFlow(
  state: DaemonAuthState,
  deviceFlowId: string,
  rawEventId: number | undefined,
  patch: (flow: DaemonDeviceFlowReducerState) => DaemonDeviceFlowReducerState,
): DaemonAuthState | undefined {
  const entries = Object.entries(state.flows) as Array<
    [DaemonAuthDeviceFlowProviderId, DaemonDeviceFlowReducerState | undefined]
  >;
  for (const [providerId, flow] of entries) {
    if (flow && flow.deviceFlowId === deviceFlowId) {
      // Enforce the monotonicity guarantee that `lastSeenEventId`'s
      // JSDoc documents. Out-of-order delivery (SSE replay-then-live
      // mixing) could otherwise let a stale frame overwrite a newer
      // terminal state. Synthetic frames without an envelope `id`
      // (rawEventId === undefined) bypass the gate -- they originate
      // inside the SDK reducer machinery (e.g. fallback paths) and
      // aren't subject to replay ordering.
      if (
        rawEventId !== undefined &&
        flow.lastSeenEventId !== undefined &&
        rawEventId <= flow.lastSeenEventId
      ) {
        return state;
      }
      return {
        flows: { ...state.flows, [providerId]: patch(flow) },
      };
    }
  }
  return undefined;
}

function isKnownDaemonEventTypeName(
  type: string,
): type is DaemonKnownEventType {
  return DAEMON_KNOWN_EVENT_TYPES.has(type);
}

// Session-lifecycle terminals outrank stream-local terminals in
// `terminalEvent`; they prove the underlying daemon session ended.
type TerminalEvent =
  | DaemonSessionDiedEvent
  | DaemonSessionClosedEvent
  | DaemonClientEvictedEvent
  | DaemonStreamErrorEvent;

function isSessionLifecycleTerminal(type: string): boolean {
  return type === 'session_died' || type === 'session_closed';
}

function chooseTerminalEvent(
  current: TerminalEvent | undefined,
  next: TerminalEvent,
): TerminalEvent {
  if (!current) return next;
  if (
    !isSessionLifecycleTerminal(current.type) &&
    isSessionLifecycleTerminal(next.type)
  ) {
    return next;
  }
  return current;
}

function isPermissionRequestData(
  value: unknown,
): value is DaemonPermissionRequestData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['requestId']) &&
    isNonEmptyString(value['sessionId']) &&
    isRecord(value['toolCall']) &&
    Array.isArray(value['options']) &&
    value['options'].every(isPermissionOption)
  );
}

function isPermissionResolvedData(
  value: unknown,
): value is DaemonPermissionResolvedData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['requestId']) &&
    isPermissionOutcome(value['outcome'])
  );
}

function isPermissionAlreadyResolvedData(
  value: unknown,
): value is DaemonPermissionAlreadyResolvedData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['requestId']) &&
    isNonEmptyString(value['sessionId']) &&
    isPermissionOutcome(value['outcome'])
  );
}

function isPermissionPartialVoteData(
  value: unknown,
): value is DaemonPermissionPartialVoteData {
  // Use `isFiniteNumber` (and integer + non-negative checks) for
  // tally counters so malformed frames carrying NaN / Infinity /
  // fractional values are rejected and counted via
  // `unrecognizedKnownEventCount` instead of landing in reducer state.
  // Matches the validation posture of the sibling
  // `isMcpBudgetWarningData` / `isSlowClientWarningData` helpers.
  if (
    !isRecord(value) ||
    !isNonEmptyString(value['requestId']) ||
    !isNonEmptyString(value['sessionId']) ||
    !isFiniteNumber(value['votesReceived']) ||
    !isFiniteNumber(value['votesNeeded']) ||
    !isFiniteNumber(value['quorum']) ||
    !Number.isInteger(value['votesReceived']) ||
    !Number.isInteger(value['votesNeeded']) ||
    !Number.isInteger(value['quorum']) ||
    (value['votesReceived'] as number) < 0 ||
    (value['votesNeeded'] as number) < 0 ||
    (value['quorum'] as number) < 1 ||
    !isRecord(value['optionTallies'])
  ) {
    return false;
  }
  // Validate the optionTallies map values are non-negative integers.
  for (const tally of Object.values(
    value['optionTallies'] as Record<string, unknown>,
  )) {
    if (typeof tally !== 'number' || !Number.isInteger(tally) || tally < 0) {
      return false;
    }
  }
  return true;
}

function isPermissionForbiddenData(
  value: unknown,
): value is DaemonPermissionForbiddenData {
  if (
    !isRecord(value) ||
    !isNonEmptyString(value['requestId']) ||
    !isNonEmptyString(value['sessionId'])
  ) {
    return false;
  }
  const reason = value['reason'];
  if (reason !== 'designated_mismatch' && reason !== 'remote_not_allowed') {
    return false;
  }
  // `clientId` is optional but if present must be a non-empty string.
  const clientId = value['clientId'];
  if (
    clientId !== undefined &&
    (typeof clientId !== 'string' || clientId.length === 0)
  ) {
    return false;
  }
  return true;
}

function isModelSwitchedData(value: unknown): value is DaemonModelSwitchedData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['sessionId']) &&
    (isNonEmptyString(value['modelId']) ||
      (value['modelId'] === '' && value['subscriptionSignedOut'] === true))
  );
}

function isModelSwitchFailedData(
  value: unknown,
): value is DaemonModelSwitchFailedData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['sessionId']) &&
    isNonEmptyString(value['requestedModelId']) &&
    isNonEmptyString(value['error'])
  );
}

function isSessionDiedData(value: unknown): value is DaemonSessionDiedData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['sessionId']) &&
    isNonEmptyString(value['reason']) &&
    isOptionalNumberOrNull(value['exitCode']) &&
    isOptionalStringOrNull(value['signalCode'])
  );
}

function isSessionClosedData(value: unknown): value is DaemonSessionClosedData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['sessionId']) &&
    isNonEmptyString(value['reason']) &&
    isOptionalStringOrNull(value['closedBy']) &&
    isOptionalNumberOrNull(value['exitCode']) &&
    isOptionalStringOrNull(value['signalCode']) &&
    (value['cause'] === undefined || typeof value['cause'] === 'string') &&
    (value['persistenceUnconfirmed'] === undefined ||
      typeof value['persistenceUnconfirmed'] === 'boolean')
  );
}

function isSessionMetadataUpdatedData(
  value: unknown,
): value is DaemonSessionMetadataUpdatedData {
  if (
    !isRecord(value) ||
    !isNonEmptyString(value['sessionId']) ||
    !isOptionalStringOrNull(value['displayName']) ||
    (value['titleSource'] !== undefined &&
      value['titleSource'] !== 'manual' &&
      value['titleSource'] !== 'auto')
  ) {
    return false;
  }
  const prs = value['prs'];
  return (
    prs === undefined ||
    (Array.isArray(prs) && prs.every(isDaemonSessionPrInfo))
  );
}

function isArtifactChangedData(
  value: unknown,
): value is DaemonArtifactChangedData {
  if (!isRecord(value) || !isNonEmptyString(value['sessionId'])) {
    return false;
  }
  const change = value['change'];
  if (!isRecord(change) || !isNonEmptyString(change['artifactId'])) {
    return false;
  }
  return (
    isNonEmptyString(change['action']) &&
    (change['reason'] === undefined || isNonEmptyString(change['reason']))
  );
}

function asMidTurnMessageInjectedData(
  value: unknown,
): DaemonMidTurnMessageInjectedData | undefined {
  if (
    !isRecord(value) ||
    !isNonEmptyString(value['sessionId']) ||
    !Array.isArray(value['messages']) ||
    !value['messages'].every((message) => typeof message === 'string')
  ) {
    return undefined;
  }
  const messageIds = value['messageIds'];
  // `messageIds` is an optional enrichment: a misaligned or malformed batch is
  // dropped (mirroring `parseSidechannelMidTurnInjected`) rather than rejecting
  // the whole event, so a buggy daemon can't silently lose the injection signal.
  const alignedMessageIds =
    Array.isArray(messageIds) &&
    messageIds.length === value['messages'].length &&
    messageIds.every(isNonEmptyString)
      ? (messageIds as string[])
      : undefined;
  // Strip the raw `messageIds` before spreading so a malformed batch OMITS the
  // key (matching `parseSidechannelMidTurnInjected`) instead of leaving a
  // present `undefined` that breaks `'messageIds' in data` checks.
  const { messageIds: _rawMessageIds, ...rest } =
    value as DaemonMidTurnMessageInjectedData;
  return {
    ...rest,
    messages: value['messages'] as string[],
    ...(alignedMessageIds ? { messageIds: alignedMessageIds } : {}),
  };
}

function isPendingPromptAddedData(
  value: unknown,
): value is DaemonPendingPromptAddedData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['sessionId']) &&
    isNonEmptyString(value['promptId']) &&
    typeof value['text'] === 'string' &&
    typeof value['queuedAt'] === 'number'
  );
}

function isPendingPromptStartedData(
  value: unknown,
): value is DaemonPendingPromptStartedData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['sessionId']) &&
    isNonEmptyString(value['promptId']) &&
    typeof value['text'] === 'string'
  );
}

function isPendingPromptCompletedData(
  value: unknown,
): value is DaemonPendingPromptCompletedData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['sessionId']) &&
    isNonEmptyString(value['promptId']) &&
    (value['state'] === 'completed' || value['state'] === 'removed')
  );
}

function isClientEvictedData(value: unknown): value is DaemonClientEvictedData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['reason']) &&
    isOptionalNumber(value['droppedAfter']) &&
    isOptionalNumber(value['queueSize']) &&
    isOptionalNumber(value['maxQueued']) &&
    isOptionalNumber(value['queuedBytes']) &&
    isOptionalNumber(value['maxQueuedBytes']) &&
    isOptionalNumber(value['eventBytes'])
  );
}

function isStateResyncRequiredData(
  value: unknown,
): value is DaemonStateResyncRequiredData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['reason']) &&
    isFiniteNumber(value['lastDeliveredId']) &&
    isFiniteNumber(value['earliestAvailableId'])
  );
}

function isHistoryTruncatedData(
  value: unknown,
): value is DaemonHistoryTruncatedData {
  if (
    !isRecord(value) ||
    value['reason'] !== 'replay_window_exceeded' ||
    !isFiniteNumber(value['truncatedEvents']) ||
    !isFiniteNumber(value['retainedEvents']) ||
    !isFiniteNumber(value['maxBytes']) ||
    typeof value['fullTranscriptAvailable'] !== 'boolean'
  ) {
    return false;
  }
  const truncatedTurns = value['truncatedTurns'];
  const scope = value['scope'];
  const maxEvents = value['maxEvents'];
  return (
    isNonNegativeInteger(value['truncatedEvents']) &&
    isNonNegativeInteger(value['retainedEvents']) &&
    isNonNegativeInteger(value['maxBytes']) &&
    (scope === undefined || isNonEmptyString(scope)) &&
    (maxEvents === undefined || isNonNegativeInteger(maxEvents)) &&
    (truncatedTurns === undefined || isNonNegativeInteger(truncatedTurns))
  );
}

function isSlowClientWarningData(
  value: unknown,
): value is DaemonSlowClientWarningData {
  // Mirror the sibling predicates' finite-number guard
  // (`isOptionalNumber` → `isFiniteNumber`): `typeof NaN === 'number'`
  // and `typeof Infinity === 'number'` both pass a bare `typeof`
  // check but would be schema garbage for a queue-size measurement.
  if (!isRecord(value)) return false;
  const threshold = value['threshold'];
  return (
    isFiniteNumber(value['queueSize']) &&
    isFiniteNumber(value['maxQueued']) &&
    isFiniteNumber(value['lastEventId']) &&
    isOptionalNumber(value['queuedBytes']) &&
    isOptionalNumber(value['maxQueuedBytes']) &&
    (threshold === undefined ||
      threshold === 'frames' ||
      threshold === 'bytes' ||
      threshold === 'frames_and_bytes')
  );
}

function isStreamErrorData(value: unknown): value is DaemonStreamErrorData {
  return isRecord(value) && isNonEmptyString(value['error']);
}

function isMcpBudgetWarningData(
  value: unknown,
): value is DaemonMcpBudgetWarningData {
  // `thresholdRatio` is validated as a finite number, NOT pinned to
  // the literal `0.75`. The SDK's role here is wire-shape validation;
  // threshold semantics are owned by the daemon's
  // `MCP_BUDGET_WARN_FRACTION` constant. Pinning the literal in the
  // SDK would mean a daemon-side change to e.g. 0.80 silently routes
  // every warning through `unrecognizedKnownEventCount` -- a
  // cross-package coordination hazard with no operator-visible failure
  // mode.
  return (
    isRecord(value) &&
    isFiniteNumber(value['liveCount']) &&
    isFiniteNumber(value['reservedCount']) &&
    isFiniteNumber(value['budget']) &&
    isFiniteNumber(value['thresholdRatio']) &&
    (value['mode'] === 'warn' || value['mode'] === 'enforce')
  );
}

function isMcpRefusedServerEntry(
  value: unknown,
): value is DaemonMcpRefusedServer {
  if (!isRecord(value)) return false;
  if (!isNonEmptyString(value['name'])) return false;
  if (value['reason'] !== 'budget_exhausted') return false;
  // Transport family must be one of the known kinds. Reject silently
  // for forward-compat: a daemon emitting an unknown transport is
  // likely speaking a newer wire than this SDK release.
  const transport = value['transport'];
  return (
    transport === 'stdio' ||
    transport === 'sse' ||
    transport === 'http' ||
    transport === 'websocket' ||
    transport === 'sdk' ||
    transport === 'unknown'
  );
}

function isMcpChildRefusedBatchData(
  value: unknown,
): value is DaemonMcpChildRefusedBatchData {
  return (
    isRecord(value) &&
    Array.isArray(value['refusedServers']) &&
    value['refusedServers'].every(isMcpRefusedServerEntry) &&
    isFiniteNumber(value['budget']) &&
    isFiniteNumber(value['liveCount']) &&
    isFiniteNumber(value['reservedCount']) &&
    // `mode` is a literal `'enforce'` — `warn` mode never refuses, so
    // `'warn'`-tagged refusal payloads are protocol garbage. Reject
    // them so the reducer sees the raw event under the
    // `unrecognizedKnownEventCount` branch instead of silently
    // accepting a malformed shape.
    value['mode'] === 'enforce'
  );
}

function isMemoryChangedData(value: unknown): value is DaemonMemoryChangedData {
  if (!isRecord(value)) return false;
  const scope = value['scope'];
  if (scope === 'managed') {
    const touchedScopes = value['touchedScopes'];
    return (
      isNonEmptyString(value['source']) &&
      isNonEmptyString(value['taskId']) &&
      Array.isArray(touchedScopes) &&
      touchedScopes.every((s) => s === 'user' || s === 'project')
    );
  }
  const mode = value['mode'];
  return (
    (scope === 'workspace' || scope === 'global') &&
    isNonEmptyString(value['filePath']) &&
    (mode === 'append' || mode === 'replace') &&
    isFiniteNumber(value['bytesWritten'])
  );
}

function isAgentChangedData(value: unknown): value is DaemonAgentChangedData {
  if (!isRecord(value)) return false;
  const change = value['change'];
  const level = value['level'];
  return (
    (change === 'created' || change === 'updated' || change === 'deleted') &&
    isNonEmptyString(value['name']) &&
    (level === 'project' || level === 'user')
  );
}

function isAuthDeviceFlowStartedData(
  value: unknown,
): value is DaemonAuthDeviceFlowStartedData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['deviceFlowId']) &&
    isNonEmptyString(value['providerId']) &&
    isFiniteNumber(value['expiresAt'])
  );
}

function isAuthDeviceFlowThrottledData(
  value: unknown,
): value is DaemonAuthDeviceFlowThrottledData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['deviceFlowId']) &&
    isFiniteNumber(value['intervalMs'])
  );
}

function isAuthDeviceFlowAuthorizedData(
  value: unknown,
): value is DaemonAuthDeviceFlowAuthorizedData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['deviceFlowId']) &&
    isNonEmptyString(value['providerId']) &&
    isOptionalNumber(value['expiresAt']) &&
    isOptionalStringOrNull(value['accountAlias'])
  );
}

function isAuthDeviceFlowFailedData(
  value: unknown,
): value is DaemonAuthDeviceFlowFailedData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['deviceFlowId']) &&
    isAuthDeviceFlowErrorKind(value['errorKind']) &&
    isOptionalStringOrNull(value['hint'])
  );
}

function isAuthDeviceFlowCancelledData(
  value: unknown,
): value is DaemonAuthDeviceFlowCancelledData {
  return isRecord(value) && isNonEmptyString(value['deviceFlowId']);
}

function isAuthDeviceFlowErrorKind(
  value: unknown,
): value is DaemonAuthDeviceFlowErrorKind {
  // Forward-compat: accept ANY non-empty string. The earlier closed
  // allowlist would silently drop a daemon-emitted `failed` event with
  // a future errorKind (e.g. `rate_limited`) — `asKnownDaemonEvent`
  // would treat it as malformed and `reduceDaemonAuthEvent` never
  // transitions the flow's status, leaving SDK consumers stuck on
  // `pending`. The known literals still narrow
  // exhaustively in consumer `switch` statements; unknown kinds fall
  // into the `(string & {})` arm of the union for graceful handling.
  return typeof value === 'string' && value.length > 0;
}

/**
 * Mutation events carry `originatorClientId` at the SSE envelope
 * level, separate from `event.data`. Reducer snapshots store only
 * `event.data`, leaving consumers unable to tell self-originated
 * mutations apart. This helper stamps the envelope's originator onto
 * the stored snapshot, preserving any pre-existing
 * `data.originatorClientId` (which the daemon does not currently
 * populate, but the field is declared on the Data interfaces).
 */
function mergeOriginator<T extends { originatorClientId?: string }>(
  data: T,
  event: { originatorClientId?: string },
): T {
  if (data.originatorClientId !== undefined) return data;
  if (event.originatorClientId === undefined) return data;
  return { ...data, originatorClientId: event.originatorClientId };
}

function isApprovalModeChangedData(
  value: unknown,
): value is DaemonApprovalModeChangedData {
  // `previous` and `next` are typed as bare strings in the public
  // shape (forward-compat for a future fifth approval-mode literal),
  // so the predicate only checks the structural envelope here.
  return (
    isRecord(value) &&
    isNonEmptyString(value['sessionId']) &&
    isNonEmptyString(value['previous']) &&
    isNonEmptyString(value['next']) &&
    (value['planExecutionMode'] === undefined ||
      isNonEmptyString(value['planExecutionMode'])) &&
    typeof value['persisted'] === 'boolean'
  );
}

function isToolToggledData(value: unknown): value is DaemonToolToggledData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['toolName']) &&
    typeof value['enabled'] === 'boolean'
  );
}

function isDaemonSkillToggleMutation(
  value: unknown,
): value is DaemonSkillToggleMutation {
  if (!isRecord(value)) return false;
  const activation = value['activation'];
  const skills = value['skills'];
  return (
    isNonEmptyString(value['id']) &&
    value['kind'] === 'skill_toggle' &&
    Array.isArray(skills) &&
    skills.length > 0 &&
    skills.every(
      (skill) =>
        isRecord(skill) &&
        isNonEmptyString(skill['name']) &&
        typeof skill['enabled'] === 'boolean',
    ) &&
    (activation === 'applied' ||
      activation === 'deferred' ||
      activation === 'reconciling' ||
      activation === 'partial') &&
    isFiniteNumber(value['sessionsRefreshed']) &&
    isFiniteNumber(value['sessionsFailed'])
  );
}

export function isSettingsChangedData(
  value: unknown,
): value is DaemonSettingsChangedData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['key']) &&
    (value['scope'] === undefined || typeof value['scope'] === 'string') &&
    (value['mutation'] === undefined ||
      isDaemonSkillToggleMutation(value['mutation']))
  );
}

function isTrustChangeRequestedData(
  value: unknown,
): value is DaemonTrustChangeRequestedData {
  if (!isRecord(value)) return false;
  const desiredState = value['desiredState'];
  return (
    isNonEmptyString(value['workspaceCwd']) &&
    (desiredState === 'trusted' || desiredState === 'untrusted') &&
    (value['reason'] === undefined || typeof value['reason'] === 'string')
  );
}

function isWorkspaceInitializedData(
  value: unknown,
): value is DaemonWorkspaceInitializedData {
  if (!isRecord(value)) return false;
  if (!isNonEmptyString(value['path'])) return false;
  const action = value['action'];
  return action === 'created' || action === 'overwrote' || action === 'noop';
}

function isGithubSetupCompletedData(
  value: unknown,
): value is DaemonGithubSetupCompletedData {
  if (!isRecord(value)) return false;
  if (!isNonEmptyString(value['releaseTag'])) return false;
  if (!isNonEmptyString(value['readmeUrl'])) return false;
  if (!Array.isArray(value['workflows'])) return false;
  if (!value['workflows'].every(isGithubSetupWorkflowResult)) return false;
  if (!isGithubSetupGitignoreResult(value['gitignore'])) return false;
  return (
    Array.isArray(value['warnings']) &&
    value['warnings'].every((warning) => typeof warning === 'string')
  );
}

function isGithubSetupWorkflowResult(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (!isNonEmptyString(value['path'])) return false;
  const status = value['status'];
  if (status !== 'written' && status !== 'failed') return false;
  if (value['sizeBytes'] !== undefined && !isFiniteNumber(value['sizeBytes'])) {
    return false;
  }
  return value['error'] === undefined || typeof value['error'] === 'string';
}

function isGithubSetupGitignoreResult(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value['path'] !== '.gitignore') return false;
  const status = value['status'];
  return (
    status === 'created' ||
    status === 'updated' ||
    status === 'unchanged' ||
    status === 'failed' ||
    status === 'skipped'
  );
}

function isMcpServerRestartedData(
  value: unknown,
): value is DaemonMcpServerRestartedData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['serverName']) &&
    isFiniteNumber(value['durationMs'])
  );
}

const MCP_RESTART_REFUSED_REASONS: ReadonlySet<string> = new Set([
  'in_flight',
  'disabled',
  'budget_would_exceed',
  'authentication_required',
  // Pool-mode hard restart failure (entry's `client.connect()` or
  // rediscover threw). Carried alongside the soft-skip reasons so
  // SDK reducers maintain a single union for narrowing the event's
  // `reason` field.
  'restart_failed',
]);

function isMcpServerRestartRefusedData(
  value: unknown,
): value is DaemonMcpServerRestartRefusedData {
  if (!isRecord(value)) return false;
  if (!isNonEmptyString(value['serverName'])) return false;
  return (
    typeof value['reason'] === 'string' &&
    MCP_RESTART_REFUSED_REASONS.has(value['reason'])
  );
}

export function isModLogData(value: unknown): value is DaemonModLogData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['sessionId']) &&
    isNonEmptyString(value['plugin']) &&
    typeof value['text'] === 'string'
  );
}

function isFollowupSuggestionData(
  value: unknown,
): value is DaemonFollowupSuggestionData {
  // `suggestion` may be empty only when the additive `suggestions` chip list
  // is non-empty; an event with neither carries no hint and is protocol
  // garbage. `suggestions`, when present, must be an array of non-empty
  // strings; it is validated separately so a malformed chip list does not
  // discard an otherwise valid ghost-text suggestion.
  if (
    !isRecord(value) ||
    !isNonEmptyString(value['sessionId']) ||
    typeof value['suggestion'] !== 'string' ||
    !isNonEmptyString(value['promptId']) ||
    (value['daemonPromptId'] !== undefined &&
      !isNonEmptyString(value['daemonPromptId']))
  ) {
    return false;
  }
  // A malformed chip list is treated as absent, not as a bad event: keeping a
  // valid `suggestion` is what the comment above promises. Without a usable
  // list the frame must still carry ghost text, which keeps a bare
  // `{ suggestion: '' }` frame a protocol error.
  const list = value['suggestions'];
  const usableList =
    Array.isArray(list) && list.every((item) => isNonEmptyString(item))
      ? list
      : [];
  return value['suggestion'].length > 0 || usableList.length > 0;
}

// Independent copy of the canonical set in acp-bridge bridgeOptions.ts;
// cross-checked by the daemonEvents test suite.
const CHANNEL_DELIVERY_ERROR_CODES: ReadonlySet<string> = new Set([
  'channel_worker_unavailable',
  'channel_delivery_timeout',
  'channel_delivery_invalid',
  'channel_delivery_rejected',
  'channel_delivery_queue_full',
  'channel_delivery_failed',
]);

function isChannelDeliveryResultData(
  value: unknown,
): value is DaemonChannelDeliveryResultData {
  if (
    !isRecord(value) ||
    !isNonEmptyString(value['sessionId']) ||
    !isNonEmptyString(value['deliveryId']) ||
    (value['status'] !== 'delivered' &&
      value['status'] !== 'failed' &&
      value['status'] !== 'skipped') ||
    !Object.keys(value).every((key) =>
      [
        'sessionId',
        'deliveryId',
        'source',
        'status',
        'promptId',
        'taskId',
        'firedAt',
        'channelName',
        'code',
        'error',
      ].includes(key),
    )
  ) {
    return false;
  }
  const correlationValid =
    (value['source'] === 'prompt' &&
      isNonEmptyString(value['promptId']) &&
      value['channelName'] === undefined &&
      value['taskId'] === undefined &&
      value['firedAt'] === undefined) ||
    (value['source'] === 'scheduled' &&
      isNonEmptyString(value['taskId']) &&
      isFiniteNumber(value['firedAt']) &&
      (value['channelName'] === undefined ||
        isNonEmptyString(value['channelName'])) &&
      value['promptId'] === undefined);
  if (!correlationValid) return false;
  if (value['status'] === 'failed') {
    return (
      typeof value['code'] === 'string' &&
      CHANNEL_DELIVERY_ERROR_CODES.has(value['code']) &&
      isNonEmptyString(value['error'])
    );
  }
  return value['code'] === undefined && value['error'] === undefined;
}

function isMcpServerAddedData(
  value: unknown,
): value is DaemonMcpServerAddedData {
  if (!isRecord(value)) return false;
  if (!isNonEmptyString(value['name'])) return false;
  if (typeof value['replaced'] !== 'boolean') return false;
  if (typeof value['shadowedSettings'] !== 'boolean') return false;
  if (!isFiniteNumber(value['toolCount'])) return false;
  if (!isNonEmptyString(value['originatorClientId'])) return false;
  // Transport family must be one of the known kinds. Reject silently
  // for forward-compat (mirrors `isMcpRefusedServerEntry`).
  const transport = value['transport'];
  return (
    transport === 'stdio' ||
    transport === 'sse' ||
    transport === 'http' ||
    transport === 'websocket' ||
    transport === 'sdk' ||
    transport === 'unknown'
  );
}

function isSubSessionPrepareData(
  value: unknown,
): value is DaemonSubSessionPrepareData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['sessionId']) &&
    isNonEmptyString(value['requestId']) &&
    isNonEmptyString(value['parentSessionId']) &&
    isNonEmptyString(value['childSessionId']) &&
    isNonEmptyString(value['workspaceCwd']) &&
    isNonEmptyString(value['parentWorkspaceCwd'])
  );
}

function isTurnCompleteData(value: unknown): value is DaemonTurnCompleteData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['sessionId']) &&
    isNonEmptyString(value['stopReason'])
  );
}

function isTurnErrorData(value: unknown): value is DaemonTurnErrorData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['sessionId']) &&
    isNonEmptyString(value['message'])
  );
}

function isMcpServerRemovedData(
  value: unknown,
): value is DaemonMcpServerRemovedData {
  if (!isRecord(value)) return false;
  if (!isNonEmptyString(value['name'])) return false;
  if (typeof value['wasShadowingSettings'] !== 'boolean') return false;
  if (!isNonEmptyString(value['originatorClientId'])) return false;
  return true;
}

function isMcpServerChangedData(
  value: unknown,
): value is DaemonMcpServerChangedData {
  if (!isRecord(value) || !isNonEmptyString(value['serverName'])) {
    return false;
  }
  return (
    value['action'] === 'approve' ||
    value['action'] === 'enable' ||
    value['action'] === 'disable' ||
    value['action'] === 'authenticate' ||
    value['action'] === 'clear-auth'
  );
}

function isExtensionsChangedData(
  value: unknown,
): value is DaemonExtensionsChangedData {
  if (!isRecord(value)) return false;
  if (typeof value['refreshed'] !== 'number') return false;
  if (typeof value['failed'] !== 'number') return false;
  if (
    value['status'] !== undefined &&
    value['status'] !== 'installed' &&
    value['status'] !== 'enabled' &&
    value['status'] !== 'disabled' &&
    value['status'] !== 'updated' &&
    value['status'] !== 'uninstalled' &&
    value['status'] !== 'failed'
  ) {
    return false;
  }
  if (value['source'] !== undefined && typeof value['source'] !== 'string') {
    return false;
  }
  if (value['name'] !== undefined && typeof value['name'] !== 'string') {
    return false;
  }
  if (value['version'] !== undefined && typeof value['version'] !== 'string') {
    return false;
  }
  if (value['error'] !== undefined && typeof value['error'] !== 'string') {
    return false;
  }
  return true;
}

function isSessionBranchedData(
  value: unknown,
): value is DaemonSessionBranchedData {
  if (!isRecord(value)) return false;
  return (
    isNonEmptyString(value['sourceSessionId']) &&
    isNonEmptyString(value['newSessionId']) &&
    isNonEmptyString(value['displayName'])
  );
}

function isSessionSnapshotData(
  value: unknown,
): value is DaemonSessionSnapshotData {
  // `currentModelId` / `currentApprovalMode` are `string | null` on the
  // wire. Validate the types here, not just `sessionId`: the reducer
  // propagates these into `state.currentModelId` / `state.approvalMode`
  // on a `!= null` check alone, so an unchecked non-string (e.g. `42`,
  // `{}`) would land in state and crash downstream `.trim()`-style calls.
  if (!isRecord(value) || !isNonEmptyString(value['sessionId'])) return false;
  const model = value['currentModelId'];
  const mode = value['currentApprovalMode'];
  const recordingDegraded = value['recordingDegraded'];
  return (
    (model === null || typeof model === 'string') &&
    (mode === null || typeof mode === 'string') &&
    (value['planExecutionMode'] === undefined ||
      isNonEmptyString(value['planExecutionMode'])) &&
    (recordingDegraded === undefined || typeof recordingDegraded === 'boolean')
  );
}

function isSessionRecordingDegradedData(
  value: unknown,
): value is DaemonSessionRecordingDegradedData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['sessionId']) &&
    value['reason'] === 'write_failed'
  );
}

function isPermissionOption(value: unknown): value is DaemonPermissionOption {
  return isRecord(value) && isNonEmptyString(value['optionId']);
}

function isPermissionOutcome(value: unknown): value is PermissionOutcome {
  if (!isRecord(value)) return false;
  if (value['outcome'] === 'cancelled') return true;
  // Empty option ids are intentionally rejected even though the structural
  // type is just string; daemon permission options must be selectable.
  return value['outcome'] === 'selected' && isNonEmptyString(value['optionId']);
}

function getString(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

function isOptionalNumber(value: unknown): boolean {
  return value === undefined || isFiniteNumber(value);
}

function isOptionalNumberOrNull(value: unknown): boolean {
  return value === undefined || value === null || isFiniteNumber(value);
}

function isNonNegativeInteger(value: unknown): boolean {
  return isFiniteNumber(value) && Number.isInteger(value) && value >= 0;
}

function isOptionalStringOrNull(value: unknown): boolean {
  return value === undefined || value === null || typeof value === 'string';
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function advanceLastEventId(
  state: DaemonSessionViewState,
  eventId: number | undefined,
): DaemonSessionViewState {
  if (eventId === undefined || !Number.isFinite(eventId)) return state;
  const lastEventId = Math.max(state.lastEventId ?? 0, eventId);
  if (lastEventId === state.lastEventId) return state;
  return { ...state, lastEventId };
}

function clonePermissionRequestData(
  data: DaemonPermissionRequestData,
): DaemonPermissionRequestData {
  return {
    ...data,
    options: data.options.map((option) => ({ ...option })),
  };
}
