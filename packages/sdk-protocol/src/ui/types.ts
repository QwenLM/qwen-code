/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ShellResultDisplay } from '../shellResult.js';
import type { AutoApprovalSnapshot } from './normalizer.js';
export type {
  DaemonTranscriptTimingMeta,
  DaemonTranscriptToolPhaseBreakdown,
} from './utils.js';
import type {
  DaemonAuthDeviceFlowSdkErrorKind,
  DaemonAuthProviderId,
  DaemonEvent,
  DaemonBackgroundTurn,
  DaemonErrorKind,
  DaemonSessionArtifactChange,
  DaemonSkillToggleMutation,
  PermissionResponse,
  // Type-only back-reference: the daemon wire types stay single-source in the
  // SDK; erased at runtime and outside the managed-host value-import ratchet.
} from '@qwen-code/sdk/daemon/types';

export const DAEMON_PLAN_TOOL_CALL_ID = 'daemon-plan';

export type DaemonUiEventType =
  // Chat-stream events (Stage 1)
  | 'user.text.delta'
  | 'user.image.delta'
  | 'user.file.delta'
  | 'user.resource_link.delta'
  | 'user.shell.command'
  | 'user.shell.result'
  | 'assistant.text.delta'
  | 'assistant.done'
  | 'assistant.usage'
  | 'thought.text.delta'
  | 'tool.update'
  | 'shell.output'
  | 'user.shell.output'
  | 'permission.request'
  | 'permission.resolved'
  | 'model.changed'
  | 'status'
  | 'error'
  | 'debug'
  // Session-meta events
  | 'session.metadata.changed'
  | 'session.artifact.changed'
  | 'session.source.changed'
  | 'session.swarm.updated'
  | 'session.sub_session_task.changed'
  | 'session.approval_mode.changed'
  | 'session.available_commands'
  | 'session.state_resync_required'
  | 'session.replay_complete'
  | 'session.rewound'
  | 'session.branched'
  // Prompt lifecycle (cross-client)
  | 'prompt.cancelled'
  // Daemon assist push (server-side ghost-text suggestion)
  | 'followup.suggestion'
  // Workspace events (Wave 3-4)
  | 'workspace.memory.changed'
  | 'workspace.agent.changed'
  | 'workspace.tool.toggled'
  | 'workspace.settings.changed'
  | 'workspace.trust.change.requested'
  | 'workspace.initialized'
  | 'workspace.github.setup.completed'
  | 'workspace.mcp.budget_warning'
  | 'workspace.mcp.child_refused'
  | 'workspace.mcp.server_restarted'
  | 'workspace.mcp.server_restart_refused'
  | 'workspace.mcp.server_changed'
  | 'workspace.extensions.changed'
  // Auth flow events (Wave 4 OAuth)
  | 'auth.device_flow.started'
  | 'auth.device_flow.throttled'
  | 'auth.device_flow.authorized'
  | 'auth.device_flow.failed'
  | 'auth.device_flow.cancelled';

export interface DaemonUiEventBase {
  type: DaemonUiEventType;
  /**
   * Daemon-monotonic SSE cursor. Use as the **primary ordering key** when
   * sorting events or transcript blocks — independent of any clock and
   * preserved across reconnects via `Last-Event-ID` replay.
   */
  eventId?: number;
  /**
   * Daemon-authoritative wall-clock timestamp (ms since epoch). Extracted
   * from `event._meta.serverTimestamp` if present. Use as the fallback
   * ordering key when `eventId` is absent (synthetic frames). Always
   * prefer this over client clock for cross-client "X minutes ago" display
   * — multiple subscribers viewing the same session see the same value.
   *
   * Undefined when the daemon did not stamp the envelope. Forward-compat:
   * the SDK reads the field whether the daemon emits it today or not.
   */
  serverTimestamp?: number;
  /** Ordered persisted ChatRecord identities that contributed to this event. */
  sourceRecordIds?: readonly string[];
  /** Stable identity for one projected segment within a persisted record. */
  segmentId?: string;
  /** Admitted prompt identifier for events belonging to one turn. */
  promptId?: string;
  backgroundTurn?: DaemonBackgroundTurn;
  /** Durable checkpoint UUID for branching from this Assistant response. */
  branchRecordId?: string;
  originatorClientId?: string;
  shellExecutionId?: string;
  rawEvent?: DaemonEvent;
}

export interface DaemonUiTextEvent extends DaemonUiEventBase {
  type: 'user.text.delta' | 'assistant.text.delta' | 'thought.text.delta';
  text: string;
  parentToolCallId?: string;
  /**
   * The agent associated with this frame. This normally names the producer;
   * for an inter-agent message it names the recipient, matching OpenAI's
   * `agent_message` semantics. The identity uses a path such as
   * `/root/security`.
   *
   * Source: daemon stamps `_meta.agent` (see `SubAgentTracker` in the CLI).
   */
  agent?: DaemonAgentIdentity;
  meta?: DaemonTextDeltaMeta;
}

/**
 * Path-style agent identity associated with one frame.
 *
 * `agentName` is derived from the spawning agent's path plus the subagent type.
 * It is a readable role path, not a unique execution id: concurrent subagents
 * of the same type share it, and renaming the agent definition changes it. Use
 * `parentToolCallId` when a consumer must distinguish subagent executions.
 */
export interface DaemonAgentIdentity {
  agentName: string;
  depth: number;
  kind: 'root' | 'subagent' | 'teammate';
}

export interface DaemonInputReference {
  id: string;
  kind?: string;
  label?: string;
  value?: string;
  metadata?: unknown;
  serialized?: string;
  removable?: boolean;
}

export interface DaemonInputReferenceAnnotation {
  type: 'reference';
  start: number;
  end: number;
  text: string;
  reference: DaemonInputReference;
}

export type DaemonInputAnnotation = DaemonInputReferenceAnnotation;

/**
 * The session that sent this message from another session (`/send`, or a
 * sub-session launch). Normalization separates it from the wire's
 * `inputAnnotations` because it covers no text range.
 */
export interface DaemonInputSourceAnnotation {
  type: 'source';
  sessionId: string;
  workspaceCwd: string;
  title?: string;
  /** Whether a person forwarded this (`/send`) or an agent dispatched it. */
  origin?: 'agent' | 'user';
}

export interface DaemonTextDeltaMeta extends Record<string, unknown> {
  qwenDiscreteMessage?: boolean;
  inputAnnotations?: DaemonInputAnnotation[];
  sourceAnnotation?: DaemonInputSourceAnnotation;
}

export interface DaemonUiUserImageEvent extends DaemonUiEventBase {
  type: 'user.image.delta';
  data: string;
  mimeType: string;
  /** Present when the image is a session attachment; keeps it re-fetchable. */
  attachmentId?: string;
  meta?: DaemonTextDeltaMeta;
}

export interface DaemonUiUserFileEvent extends DaemonUiEventBase {
  type: 'user.file.delta';
  name: string;
  mimeType: string;
  attachmentId: string;
  meta?: DaemonTextDeltaMeta;
}

export type DaemonResourceLink = {
  type: 'resource_link';
  uri: string;
  name: string;
  mimeType?: string | null;
  size?: number | null;
  description?: string | null;
  title?: string | null;
  annotations?: {
    audience?: Array<'user' | 'assistant'> | null;
    lastModified?: string | null;
    priority?: number | null;
    _meta?: Record<string, unknown> | null;
  } | null;
  _meta?: Record<string, unknown> | null;
};

export interface DaemonUiUserResourceLinkEvent extends DaemonUiEventBase {
  type: 'user.resource_link.delta';
  resourceLink: DaemonResourceLink;
  meta?: DaemonTextDeltaMeta;
}

export interface DaemonUiUserShellCommandEvent extends DaemonUiEventBase {
  type: 'user.shell.command';
  command: string;
  cwd?: string;
}

export interface DaemonUiUserShellResultEvent extends DaemonUiEventBase {
  type: 'user.shell.result';
  exitCode?: number | null;
  signal?: number | string | null;
  aborted?: boolean;
  timedOut?: boolean;
  truncated?: boolean;
  error?: string;
}

export interface DaemonUiAssistantDoneEvent extends DaemonUiEventBase {
  type: 'assistant.done';
  reason?: string;
}

/**
 * Token usage the agent reports for one model round, carried on the daemon's
 * `agent_message_chunk._meta.usage`. A turn issues one of these per model call,
 * so a turn's total is the sum of its rounds. Sub-agent (delegated) usage is
 * included in the spawning turn because it is part of that turn's real cost.
 */
export interface DaemonTurnUsage {
  inputTokens: number;
  outputTokens: number;
  /**
   * Cached-read tokens for the round — a subset of `inputTokens` (already
   * counted in it, not additive). Absent when the round reported none.
   */
  cachedTokens?: number;
}

/**
 * Per-round token usage. Emitted from `agent_message_chunk` frames that carry
 * `_meta.usage` (their text is empty, so they surface no assistant text). The
 * reducer folds the counts onto the round's active assistant block; renderers
 * sum a turn's blocks for a per-turn total.
 */
export interface DaemonUiAssistantUsageEvent extends DaemonUiEventBase {
  type: 'assistant.usage';
  usage: DaemonTurnUsage;
  /**
   * Set for sub-agent usage; folded into its parent tool in compact mode. In
   * retain mode it is folded into the active top-level assistant block, or
   * dropped after a tool update has finalized that block.
   */
  parentToolCallId?: string;
}

/**
 * Where a tool originated. Closed enum so UI dispatch (icon, MCP server
 * badge, subagent header) doesn't depend on string-matching `toolName`.
 *
 * - `builtin`: ships with qwen-code (Bash, Edit, Read, etc.)
 * - `mcp`: provided by an MCP server (cross-reference `serverId`)
 * - `subagent`: invoked by a sub-agent delegation
 * - `unknown`: daemon did not stamp provenance — treat as unspecified
 */
export type DaemonUiToolProvenance = 'builtin' | 'mcp' | 'subagent' | 'unknown';

export interface DaemonUiToolUpdateEvent extends DaemonUiEventBase {
  type: 'tool.update';
  subagentSessionReady?: boolean;
  toolCallId: string;
  title?: string;
  /** Provenance of this event's title, not of the tool itself. */
  titleIsMachine?: boolean;
  status?: string;
  toolName?: string;
  /**
   * Set when the event only carries metadata (a late-arriving tool name
   * and/or an AUTO approval snapshot). Reducers may annotate an existing
   * block by `toolCallId` (scoped to the matching main/subagent side) or park
   * the metadata without creating a block. Activity and terminal renderers
   * should ignore it.
   */
  nameOnly?: boolean;
  /**
   * Sub-agent instance id carried by `_meta.toolLifecycle.subagentId` (or
   * explicit metadata). Disambiguates colliding `toolCallId` values between
   * main-session and sub-agent tool calls.
   */
  subagentId?: string;
  autoApproval?: AutoApprovalSnapshot;
  /** Server-measured call timing; absent in older recordings. */
  startedAt?: number;
  durationMs?: number;
  toolKind?: string;
  content?: unknown;
  locations?: unknown;
  /**
   * Provenance taxonomy — defaults to `'unknown'` when the daemon event
   * lacks the `provenance` field. Heuristic fallback: a `toolName` starting
   * with `mcp__` is treated as `'mcp'`.
   */
  provenance?: DaemonUiToolProvenance;
  /**
   * When `provenance: 'mcp'`, identifies which MCP server provides the
   * tool. Parsed from `update.serverId` when present, or extracted from
   * `mcp__<serverId>__<toolName>` naming convention as a fallback.
   */
  serverId?: string;
  /**
   * When the tool was invoked by a sub-agent delegation, the
   * `toolCallId` of the parent agent's `Task` (or equivalent) tool call.
   * Lets the reducer correlate sub-agent tool blocks under their
   * parent block for nested rendering.
   *
   * Source: daemon stamps this in `tool_call._meta.parentToolCallId`
   * (see `SubAgentTracker.getSubagentMeta()` in core).
   */
  parentToolCallId?: string;
  /**
   * Type name of the sub-agent that produced this tool call (e.g.
   * `'code-reviewer'`). Pairs with `parentToolCallId` — when both are
   * present the tool call originated inside a sub-agent run.
   *
   * Source: daemon stamps `tool_call._meta.subagentType`.
   */
  subagentType?: string;
  /**
   * The agent associated with this tool call. Normally names the non-root
   * agent that produced the call; on replayed Agent tool results it instead
   * carries the spawned child subagent's identity reconstructed from
   * `task_execution` metadata so the reducer can backfill the Agent tool
   * block. Same shape and source as `DaemonUiTextEvent.agent`.
   */
  agent?: DaemonAgentIdentity;
  details?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  /** Typed, redacted output presentation supplied by a trusted projector. */
  resultPreview?: DaemonToolResultPreview;
}

export interface DaemonUiShellOutputEvent extends DaemonUiEventBase {
  type: 'shell.output';
  text: string;
  stream?: 'stdout' | 'stderr';
}

export interface DaemonUiUserShellOutputEvent extends DaemonUiEventBase {
  type: 'user.shell.output';
  text: string;
  stream?: 'stdout' | 'stderr';
}

export interface DaemonUiPermissionOption {
  optionId: string;
  label: string;
  description?: string;
  raw: unknown;
}

export interface DaemonUiPermissionRequestEvent extends DaemonUiEventBase {
  type: 'permission.request';
  requestId: string;
  sessionId?: string;
  title: string;
  options: DaemonUiPermissionOption[];
  toolCall?: unknown;
}

export interface DaemonUiPermissionResolvedEvent extends DaemonUiEventBase {
  type: 'permission.resolved';
  requestId: string;
  outcome: string;
  /**
   * A4: the client that cast the resolving vote (canonical name). On
   * `permission_resolved` the base `originatorClientId` carries the same
   * value for back-compat — but it means the *voter* here, vs the *prompt
   * originator* on `permission_request`; prefer `voterClientId` for clarity.
   * Absent for system-initiated resolutions (timer expiry / session-closed /
   * loopback voter with no clientId). The prompt originator remains available
   * by correlating with the matching `permission.request`.
   */
  voterClientId?: string;
}

export interface DaemonUiModelChangedEvent extends DaemonUiEventBase {
  type: 'model.changed';
  modelId: string;
  previousModelId?: string;
  modelLabel?: string;
  previousModelLabel?: string;
}

/**
 * Why the normalizer produced a `debug` projection instead of a typed event.
 *
 * `unrecognized_*` means the daemon sent a frame this normalizer has no case
 * for — expected whenever the daemon runs ahead of the client, and the payload
 * is developer diagnostics rather than conversation content. `malformed_*`
 * means a frame the normalizer *does* know arrived with an unusable payload,
 * which signals an actual defect.
 *
 * Renderers should branch on this instead of pattern-matching the debug text:
 * client-dispatched debug events (e.g. Web Shell's model-switch summary) carry
 * no `debugReason` at all and must keep rendering.
 */
export const DAEMON_UI_DEBUG_REASONS = [
  'unrecognized_event',
  'unrecognized_session_update',
  'malformed_payload',
] as const;

export type DaemonUiDebugReason = (typeof DAEMON_UI_DEBUG_REASONS)[number];

/**
 * Debug reasons that classify forward-compatibility noise — frames this
 * normalizer has no case for. These diagnostics are routed to the bounded
 * `unrecognizedDiagnostics` sidechannel instead of `blocks[]`; `malformed_*`
 * diagnostics stay in the transcript because they signal an actual defect.
 *
 * A runtime const array (the package's established pattern for reason
 * unions, see `DAEMON_UI_DEBUG_REASONS`): type-only exports are erased by
 * esbuild, so a type-level subset gives the router nothing to test against,
 * and a third reason added only to the type would compile cleanly while
 * falling through to `appendStatusBlock` (#8823 review).
 */
export const DAEMON_UI_UNRECOGNIZED_DIAGNOSTIC_REASONS = [
  'unrecognized_event',
  'unrecognized_session_update',
] as const satisfies readonly DaemonUiDebugReason[];

export type DaemonUnrecognizedDiagnosticReason =
  (typeof DAEMON_UI_UNRECOGNIZED_DIAGNOSTIC_REASONS)[number];

/**
 * Membership over the runtime reason array, exported so every routing guard
 * (reducer sidechannel here, provider flush/drop guard pair in Web Shell)
 * classifies against one source. A reason added to the array routes onto the
 * sidechannel everywhere without hand-editing each consumer (#8823 review).
 */
export function isUnrecognizedDiagnosticReason(
  reason: DaemonUiDebugReason | string | undefined,
): reason is DaemonUnrecognizedDiagnosticReason {
  return (
    reason !== undefined &&
    (DAEMON_UI_UNRECOGNIZED_DIAGNOSTIC_REASONS as readonly string[]).includes(
      reason,
    )
  );
}

/**
 * One forward-compatibility diagnostic mirrored onto the transcript
 * sidechannel. Carries the normalizer classification, the correlation
 * fields `createBase` stamps onto every normalized projection, and the SSE
 * envelope coordinates a developer console needs — without ever entering
 * `blocks[]` (so it cannot finalize a streaming assistant/thought block or
 * consume the `maxBlocks` budget).
 */
export interface DaemonUnrecognizedDiagnostic {
  debugReason: DaemonUnrecognizedDiagnosticReason;
  text: string;
  promptId?: string;
  sourceRecordIds?: readonly string[];
  branchRecordId?: string;
  originatorClientId?: string;
  eventId?: number;
  serverTimestamp?: number;
  /** Reducer receive time (`state.now` at dispatch). */
  clientReceivedAt: number;
}

export interface DaemonUiStatusEvent extends DaemonUiEventBase {
  type: 'status' | 'debug';
  text: string;
  source?: string;
  data?: unknown;
  /**
   * Set only on normalizer-produced `debug` events. Absent on `status` events
   * and on debug events dispatched by clients themselves.
   */
  debugReason?: DaemonUiDebugReason;
  /**
   * Client-dispatch opt-out: `false` inserts the status block without
   * finalizing the active assistant/thought block, so read-only command
   * output dispatched mid-turn does not split a streaming answer or orphan
   * its usage frames. Daemon-emitted events leave this unset.
   */
  clearActiveText?: boolean;
}

/**
 * Loop-protection detail of a `loop_detected` turn error: the detector's
 * `loopType`, the `loopReason` when that type covers several causes, and the
 * tool-call count and limit of a `turn_tool_call_cap` stop.
 */
export interface DaemonLoopStop {
  loopType?: string;
  loopReason?: string;
  toolCallCount?: number;
  toolCallLimit?: number;
}

export interface DaemonUiErrorEvent extends DaemonUiEventBase {
  type: 'error';
  data?: unknown;
  text: string;
  recoverable?: boolean;
  code?: string;
  promptId?: string;
  source?: 'turn_error';
  /** Set on a `loop_detected` turn error that names its detector. */
  loop?: DaemonLoopStop;
  /**
   * Closed-enum error category propagated from the daemon's typed-error
   * taxonomy. Lets renderers branch on `errorKind` for "retry auth" vs
   * "check file path" affordances instead of regex-matching `text`.
   * Undefined when the originating daemon event is not categorized.
   */
  errorKind?: DaemonErrorKind;
}

/* ──────────────────────────────────────────────────────────────────────────
 * Session-meta events
 * ──────────────────────────────────────────────────────────────────────── */

export interface DaemonUiSessionMetadataChangedEvent extends DaemonUiEventBase {
  type: 'session.metadata.changed';
  sessionId: string;
  displayName?: string;
}

export interface DaemonUiSessionSourceChangedEvent extends DaemonUiEventBase {
  type: 'session.source.changed';
  sessionId: string;
  revision: number;
}

export interface DaemonUiSessionSwarmUpdatedEvent extends DaemonUiEventBase {
  type: 'session.swarm.updated';
  sessionId: string;
  swarmId: string;
  head: number;
  revision: number;
}

export interface DaemonUiSessionArtifactChangedEvent extends DaemonUiEventBase {
  type: 'session.artifact.changed';
  sessionId: string;
  change: DaemonSessionArtifactChange;
}

/** A launch reported back to `sessionId` started or settled. */
export interface DaemonUiSessionSubSessionTaskChangedEvent
  extends DaemonUiEventBase {
  type: 'session.sub_session_task.changed';
  sessionId: string;
}

export interface DaemonUiSessionApprovalModeChangedEvent
  extends DaemonUiEventBase {
  type: 'session.approval_mode.changed';
  sessionId: string;
  previous: string;
  next: string;
  persisted: boolean;
}

/**
 * Slash-command availability snapshot for the session. Fires from the
 * daemon's `available_commands_update` session-update. Renderers use it
 * to refresh command completion menus (TUI / web command palette / IDE
 * quick pick).
 */
export interface DaemonUiSessionAvailableCommandsEvent
  extends DaemonUiEventBase {
  type: 'session.available_commands';
  /** Total count exposed by the daemon; convenience for renderers. */
  count: number;
  /** Raw command objects from the daemon for downstream parsing. */
  commands: ReadonlyArray<Record<string, unknown>>;
}

export interface DaemonUiStateResyncRequiredEvent extends DaemonUiEventBase {
  type: 'session.state_resync_required';
  reason: string;
  lastDeliveredId: number;
  earliestAvailableId: number;
}

/**
 * A prompt on the session was cancelled — emitted by the daemon when a
 * client calls the cancel route OR when a prompt's originator SSE
 * connection drops mid-flight. Lets multi-client UIs surface "cancelled"
 * as a first-class event instead of inferring it from the absence of
 * further assistant chunks.
 *
 * Semantic: "cancel requested", not "cancel confirmed" — the daemon
 * publishes this before the agent has necessarily wound down. The
 * reducer treats it like an `assistant.done(cancelled)` for the purpose
 * of clearing in-flight tool spinners. `originatorClientId` (on the
 * base) identifies the cancelling client.
 */
export interface DaemonUiPromptCancelledEvent extends DaemonUiEventBase {
  type: 'prompt.cancelled';
  /** Execution time before explicit cancellation, excluding cleanup. */
  elapsedMs?: number;
  /**
   * Why the turn was cancelled. `'user'` for an explicit user stop;
   * `'forward_failed'` when the daemon synthesized the cancel because the
   * prompt forward rejected after the user echo was already published (the
   * bridge's C3 compensating broadcast). Absent means the origin was never
   * stated, which renderers must show as a neutral stop rather than read as a
   * user cancel. Lets the UI distinguish "peer cancelled" from "the request
   * failed to reach the agent".
   */
  reason?: 'user' | 'forward_failed' | (string & {});
}

/**
 * Daemon assist push: a follow-up suggestion the ACP child generated
 * after the last end_turn. Adapters render it as ghost-text in the
 * input placeholder. The suggestion is already post-filter
 * (`getFilterReason()===null`) and non-empty — the wire never
 * carries rejected suggestions. `promptId` correlates with the
 * just-completed turn, so consumers can suppress stale events that
 * race a fresh user prompt (typically by clearing local display
 * state on sendPrompt).
 */
export interface DaemonUiFollowupSuggestionEvent extends DaemonUiEventBase {
  type: 'followup.suggestion';
  sessionId: string;
  suggestion: string;
  /**
   * Additive ranked list of clickable follow-up prompts. Present only when the
   * session opted in (`ui.followupSuggestionCount > 1`); `suggestion` may be
   * empty when the list is the only hint.
   */
  suggestions?: string[];
  promptId: string;
  daemonPromptId?: string;
}

/**
 * Sentinel signalling that the daemon has finished replaying buffered
 * events after a `Last-Event-ID` resume — consumers can drop a
 * catch-up indicator deterministically. Fires on both the clean-replay
 * and ring-evicted paths, and even when nothing was replayed
 * (`replayedCount === 0`).
 */
export interface DaemonUiReplayCompleteEvent extends DaemonUiEventBase {
  type: 'session.replay_complete';
  replayedCount: number;
  /** Highest event id delivered in the replay, when any frames replayed. */
  lastReplayedEventId?: number;
}

export interface DaemonUiSessionRewoundEvent extends DaemonUiEventBase {
  type: 'session.rewound';
  sessionId?: string;
  promptId: string;
  daemonPromptId?: string;
  targetTurnIndex: number;
  replay?: DaemonUiEvent[];
}

export interface DaemonUiSessionBranchedEvent extends DaemonUiEventBase {
  type: 'session.branched';
  sourceSessionId: string;
  newSessionId: string;
  displayName: string;
}

/* ──────────────────────────────────────────────────────────────────────────
 * Workspace events (Wave 3-4)
 * ──────────────────────────────────────────────────────────────────────── */

export interface DaemonUiWorkspaceMemoryChangedEvent extends DaemonUiEventBase {
  type: 'workspace.memory.changed';
  scope: 'workspace' | 'global' | 'managed';
  filePath?: string;
  mode?: 'append' | 'replace';
  bytesWritten?: number;
  source?: string;
  taskId?: string;
  touchedScopes?: Array<'user' | 'project'>;
}

export interface DaemonUiWorkspaceAgentChangedEvent extends DaemonUiEventBase {
  type: 'workspace.agent.changed';
  change: 'created' | 'updated' | 'deleted';
  name: string;
  level: 'project' | 'user';
}

export interface DaemonUiWorkspaceToolToggledEvent extends DaemonUiEventBase {
  type: 'workspace.tool.toggled';
  toolName: string;
  enabled: boolean;
}

export interface DaemonUiWorkspaceSettingsChangedEvent
  extends DaemonUiEventBase {
  type: 'workspace.settings.changed';
  key: string;
  scope: string;
  value: unknown;
  mutation?: DaemonSkillToggleMutation;
}

export interface DaemonUiTrustChangeRequestedEvent extends DaemonUiEventBase {
  type: 'workspace.trust.change.requested';
  workspaceCwd: string;
  desiredState: 'trusted' | 'untrusted';
  reason?: string;
}

export interface DaemonUiWorkspaceInitializedEvent extends DaemonUiEventBase {
  type: 'workspace.initialized';
  path: string;
  action: 'created' | 'overwrote' | 'noop';
}

export interface DaemonUiGithubSetupCompletedEvent extends DaemonUiEventBase {
  type: 'workspace.github.setup.completed';
  releaseTag: string;
  readmeUrl: string;
  secretsUrl?: string;
  workflows: unknown[];
  gitignore: unknown;
  warnings: string[];
}

export interface DaemonUiMcpBudgetWarningEvent extends DaemonUiEventBase {
  type: 'workspace.mcp.budget_warning';
  liveCount: number;
  reservedCount: number;
  budget: number;
  thresholdRatio: number;
  mode: 'warn' | 'enforce';
}

export interface DaemonUiMcpChildRefusedEvent extends DaemonUiEventBase {
  type: 'workspace.mcp.child_refused';
  refusedServers: ReadonlyArray<{
    name: string;
    transport: string;
    reason: 'budget_exhausted';
  }>;
  budget: number;
  liveCount: number;
  reservedCount: number;
}

export interface DaemonUiMcpServerRestartedEvent extends DaemonUiEventBase {
  type: 'workspace.mcp.server_restarted';
  serverName: string;
  durationMs: number;
}

export interface DaemonUiMcpServerRestartRefusedEvent
  extends DaemonUiEventBase {
  type: 'workspace.mcp.server_restart_refused';
  serverName: string;
  reason:
    | 'in_flight'
    | 'disabled'
    | 'budget_would_exceed'
    | 'authentication_required';
}

export interface DaemonUiMcpServerChangedEvent extends DaemonUiEventBase {
  type: 'workspace.mcp.server_changed';
  serverName: string;
  action:
    | 'added'
    | 'removed'
    | 'approve'
    | 'enable'
    | 'disable'
    | 'authenticate'
    | 'clear-auth';
}

export interface DaemonUiExtensionsChangedEvent extends DaemonUiEventBase {
  type: 'workspace.extensions.changed';
  refreshed: number;
  failed: number;
  status?:
    | 'installed'
    | 'enabled'
    | 'disabled'
    | 'updated'
    | 'uninstalled'
    | 'failed';
  source?: string;
  name?: string;
  version?: string;
  error?: string;
}

/* ──────────────────────────────────────────────────────────────────────────
 * Auth device-flow events (Wave 4 OAuth, RFC 8628)
 * ──────────────────────────────────────────────────────────────────────── */

export interface DaemonUiAuthDeviceFlowStartedEvent extends DaemonUiEventBase {
  type: 'auth.device_flow.started';
  deviceFlowId: string;
  providerId: DaemonAuthProviderId;
  expiresAt: number;
}

export interface DaemonUiAuthDeviceFlowThrottledEvent
  extends DaemonUiEventBase {
  type: 'auth.device_flow.throttled';
  deviceFlowId: string;
  intervalMs: number;
}

export interface DaemonUiAuthDeviceFlowAuthorizedEvent
  extends DaemonUiEventBase {
  type: 'auth.device_flow.authorized';
  deviceFlowId: string;
  providerId: DaemonAuthProviderId;
  expiresAt?: number;
  accountAlias?: string;
}

export interface DaemonUiAuthDeviceFlowFailedEvent extends DaemonUiEventBase {
  type: 'auth.device_flow.failed';
  deviceFlowId: string;
  errorKind: DaemonAuthDeviceFlowSdkErrorKind;
  hint?: string;
}

export interface DaemonUiAuthDeviceFlowCancelledEvent
  extends DaemonUiEventBase {
  type: 'auth.device_flow.cancelled';
  deviceFlowId: string;
}

export type DaemonUiAuthDeviceFlowEvent =
  | DaemonUiAuthDeviceFlowStartedEvent
  | DaemonUiAuthDeviceFlowThrottledEvent
  | DaemonUiAuthDeviceFlowAuthorizedEvent
  | DaemonUiAuthDeviceFlowFailedEvent
  | DaemonUiAuthDeviceFlowCancelledEvent;

export type DaemonUiEvent =
  // Chat-stream events
  | DaemonUiTextEvent
  | DaemonUiUserImageEvent
  | DaemonUiUserFileEvent
  | DaemonUiUserResourceLinkEvent
  | DaemonUiUserShellCommandEvent
  | DaemonUiUserShellResultEvent
  | DaemonUiAssistantDoneEvent
  | DaemonUiAssistantUsageEvent
  | DaemonUiToolUpdateEvent
  | DaemonUiShellOutputEvent
  | DaemonUiUserShellOutputEvent
  | DaemonUiPermissionRequestEvent
  | DaemonUiPermissionResolvedEvent
  | DaemonUiModelChangedEvent
  | DaemonUiStatusEvent
  | DaemonUiErrorEvent
  // Session-meta events
  | DaemonUiSessionMetadataChangedEvent
  | DaemonUiSessionArtifactChangedEvent
  | DaemonUiSessionSubSessionTaskChangedEvent
  | DaemonUiSessionSourceChangedEvent
  | DaemonUiSessionSwarmUpdatedEvent
  | DaemonUiSessionApprovalModeChangedEvent
  | DaemonUiSessionAvailableCommandsEvent
  | DaemonUiStateResyncRequiredEvent
  | DaemonUiReplayCompleteEvent
  | DaemonUiSessionRewoundEvent
  | DaemonUiSessionBranchedEvent
  // Prompt lifecycle (cross-client)
  | DaemonUiPromptCancelledEvent
  // Daemon assist push (server-side ghost-text suggestion)
  | DaemonUiFollowupSuggestionEvent
  // Workspace events
  | DaemonUiWorkspaceMemoryChangedEvent
  | DaemonUiWorkspaceAgentChangedEvent
  | DaemonUiWorkspaceToolToggledEvent
  | DaemonUiWorkspaceSettingsChangedEvent
  | DaemonUiTrustChangeRequestedEvent
  | DaemonUiWorkspaceInitializedEvent
  | DaemonUiGithubSetupCompletedEvent
  | DaemonUiMcpBudgetWarningEvent
  | DaemonUiMcpChildRefusedEvent
  | DaemonUiMcpServerRestartedEvent
  | DaemonUiMcpServerRestartRefusedEvent
  | DaemonUiMcpServerChangedEvent
  | DaemonUiExtensionsChangedEvent
  // Auth device-flow events
  | DaemonUiAuthDeviceFlowEvent;

export interface NormalizeDaemonEventOptions {
  /**
   * Client id returned by `DaemonSessionClient`. Used only for optional
   * optimistic-echo suppression; the raw stream remains unchanged.
   */
  clientId?: string;
  /**
   * When a UI app already appended the user's own prompt optimistically,
   * suppress the matching `user_message_chunk` echo from the daemon.
   */
  suppressOwnUserEcho?: boolean;
  /** Keep raw daemon event envelopes on each UI event for debug panels. */
  includeRawEvent?: boolean;
}

export interface DaemonTranscriptQuestionOption {
  label: string;
  description?: string;
  recommended?: boolean;
  raw: unknown;
}

export interface DaemonTranscriptQuestion {
  header?: string;
  question: string;
  options: DaemonTranscriptQuestionOption[];
  raw: unknown;
}

export interface DaemonTranscriptTodoItem {
  id: string;
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
  priority?: 'high' | 'medium' | 'low';
  blockedBy?: readonly string[];
}

export interface DaemonTodoListPreview {
  kind: 'todo_list';
  entries: readonly DaemonTranscriptTodoItem[];
  /** Legacy runtime-renderer summary; document/export uses typed entries. */
  summary?: string;
  truncated?: boolean;
  planId?: string;
  revision?: number;
}

export type DaemonToolPreview =
  | {
      kind: 'ask_user_question';
      questions: DaemonTranscriptQuestion[];
    }
  | {
      kind: 'command';
      command: string;
      cwd?: string;
    }
  | {
      kind: 'file_diff';
      path: string;
      oldText?: string;
      newText?: string;
      /**
       * Optional unified-diff text. When the daemon ships a pre-computed
       * patch, prefer rendering this over recomputing in the UI.
       */
      patch?: string;
    }
  | {
      kind: 'file_read';
      path: string;
      /**
       * Optional `[startLine, endLine]` 1-based inclusive range. Undefined
       * when the tool read the entire file.
       */
      range?: readonly [number, number];
    }
  | {
      kind: 'web_fetch';
      url: string;
      /** HTTP method (defaults to GET when daemon does not stamp it). */
      method?: string;
    }
  | {
      kind: 'mcp_invocation';
      serverId: string;
      toolName: string;
      /**
       * Trimmed argument summary. Full args remain on `rawInput`; this is
       * a short string for inline display.
       */
      argsSummary?: string;
    }
  | {
      kind: 'code_block';
      /** Programming language identifier for syntax highlighting (best-effort). */
      language?: string;
      /** Code body. Renderers fence with triple-backtick markdown. */
      code: string;
      /** Optional file path / origin label, e.g., `path/to/file.ts:42`. */
      origin?: string;
    }
  | {
      kind: 'search';
      /** Query string the tool sent. */
      query: string;
      /** Match count from `resultCount` / `total` / `results.length`. */
      resultCount?: number;
      /** Up to 5 top result lines (paths, snippets). */
      top?: readonly string[];
    }
  | {
      kind: 'tabular';
      /** Column headers. Empty array when daemon doesn't stamp columns. */
      columns: readonly string[];
      /** Row values aligned with `columns`. Capped at 50 rows to bound payload. */
      rows: ReadonlyArray<readonly string[]>;
      /** Total row count if rows are truncated; undefined when full. */
      totalRows?: number;
    }
  | {
      kind: 'image_generation';
      /** Prompt that produced the image. */
      prompt: string;
      /** Optional thumbnail / URL for inline preview. */
      thumbnailUrl?: string;
      /** Optional model id (e.g., `dall-e-3`, `qwen-image`). */
      model?: string;
    }
  | {
      kind: 'subagent_delegation';
      /** Sub-agent name receiving the delegation. */
      agentName: string;
      /** Task description / prompt sent to the sub-agent. */
      task: string;
      /** Optional parent delegation id for chained subagents. */
      parentDelegationId?: string;
    }
  | {
      kind: 'key_value';
      rows: Array<{ label: string; value: string }>;
    }
  | DaemonTodoListPreview
  | {
      kind: 'generic';
      summary?: string;
    };

export type DaemonToolResultPreview =
  | { kind: 'shell_result'; result: ShellResultDisplay }
  | DaemonTodoListPreview
  | {
      kind: 'question_answers';
      text: string;
      answers: Array<{ question: string; answer: string }>;
    }
  | {
      kind: 'text';
      text: string;
    }
  | {
      kind: 'generic';
      summary?: string;
    };

export type DaemonTranscriptBlockKind =
  | 'user'
  | 'assistant'
  | 'thought'
  | 'tool'
  | 'shell'
  | 'user_shell'
  | 'permission'
  | 'status'
  | 'error'
  | 'debug'
  | 'prompt_cancelled';

export interface DaemonTranscriptBlockBase {
  id: string;
  kind: DaemonTranscriptBlockKind;
  /**
   * Daemon-monotonic SSE cursor. Primary ordering key — use this for
   * `blocks.sort((a, b) => (a.eventId ?? 0) - (b.eventId ?? 0))` instead
   * of `createdAt`, which is client-clock-based and unstable under
   * replay/reconnect (see PR-B time-schema notes).
   */
  eventId?: number;
  /**
   * Daemon-authoritative wall-clock timestamp captured when the block was
   * first observed. Mirrors the event's `serverTimestamp`. Undefined when
   * the daemon did not stamp the envelope (current state) or when the
   * block was created locally (e.g., `appendLocalUserTranscriptMessage`).
   *
   * **Prefer this** over `createdAt` for cross-client "X minutes ago"
   * display: clients viewing the same session see the same value.
   */
  serverTimestamp?: number;
  /** Ordered persisted ChatRecord identities that contributed to this block. */
  sourceRecordIds?: readonly string[];
  /** Stable projected segment identity when no daemon event cursor exists. */
  segmentId?: string;
  /** Admitted prompt identifier for content belonging to one turn. */
  promptId?: string;
  backgroundTurn?: DaemonBackgroundTurn;
  /** Durable checkpoint UUID for branching from this Assistant response. */
  branchRecordId?: string;
  /**
   * Same as the previous `createdAt` semantics — client-local clock at the
   * moment the block was first observed. Renamed for clarity:
   * - `clientReceivedAt`: when **this** client saw the event (always set)
   * - `serverTimestamp`: when the daemon emitted it (may be unset)
   *
   * Backwards-compatible field `createdAt` is set equal to
   * `clientReceivedAt` at construction time. New code should use
   * `clientReceivedAt`.
   */
  clientReceivedAt: number;
  /**
   * @deprecated Use `clientReceivedAt` instead. Preserved for backwards
   * compatibility with code written before PR-B. Always equals
   * `clientReceivedAt`.
   */
  createdAt: number;
  /** Client-local clock at the moment the block was last mutated. */
  updatedAt: number;
}

export interface DaemonTextTranscriptBlock extends DaemonTranscriptBlockBase {
  kind: 'user' | 'assistant' | 'thought';
  text: string;
  /** Images attached to this user message (base64 data URIs). */
  images?: Array<{
    data: string;
    mimeType: string;
    /** Present when the image is a session attachment; keeps it re-fetchable. */
    attachmentId?: string;
  }>;
  /** File attachments on this user message. */
  files?: Array<{
    name: string;
    mimeType: string;
    data?: Blob;
    text?: string;
    attachmentId?: string;
  }>;
  /** Original ACP resource links, with their URI and attachment metadata. */
  resourceLinks?: DaemonResourceLink[];
  streaming?: boolean;
  collapsed?: boolean;
  /** Used by the reducer for per-subAgent block routing; renderers may use it for nesting. */
  parentToolCallId?: string;
  /**
   * The agent associated with this block. This normally names the producer;
   * for an inter-agent message it names the recipient. Lets a renderer name
   * an agent by path without walking `parentToolCallId` chains.
   */
  agent?: DaemonAgentIdentity;
  /** Raw ACP update metadata used by renderers for display-only routing. */
  meta?: DaemonTextDeltaMeta;
  /**
   * Token usage folded onto this assistant block by the reducer from the
   * round's `assistant.usage` event(s). Summed across a turn's assistant blocks
   * for a per-turn total. Assistant blocks only; absent until a usage frame
   * lands (and on sessions whose agent predates usage stamping).
   */
  usage?: DaemonTurnUsage;
}

export interface DaemonToolTranscriptBlock extends DaemonTranscriptBlockBase {
  subagentSessionReady?: boolean;
  kind: 'tool';
  toolCallId: string;
  title: string;
  titleIsMachine?: boolean;
  status: string;
  toolName?: string;
  autoApproval?: AutoApprovalSnapshot;
  /** Server-measured call timing; absent in older recordings. */
  startedAt?: number;
  durationMs?: number;
  /** 服务端完成帧的时间。回放时 updatedAt 记录的是客户端加载时间。 */
  completedAt?: number;
  toolKind?: string;
  preview: DaemonToolPreview;
  /** Typed, redacted result data for explicit document/export projection. */
  resultPreview?: DaemonToolResultPreview;
  /** Safe presentation signal that this tool continues as a background task. */
  background?: boolean;
  content?: unknown;
  locations?: unknown;
  details?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  /**
   * When this tool call was invoked by a sub-agent delegation, the
   * `toolCallId` of the parent agent's `Task`-equivalent tool call.
   * Renderers can group / nest sub-agent activity under their parent
   * block.
   *
   * Mirrors `DaemonUiToolUpdateEvent.parentToolCallId`. Resolved from
   * `tool_call._meta.parentToolCallId` (see `SubAgentTracker` in core).
   */
  parentToolCallId?: string;
  /**
   * Sub-agent type label (e.g. `'code-reviewer'`). Present iff this
   * block came from a sub-agent delegation.
   */
  subagentType?: string;
  /**
   * Sub-agent instance id when carried by lifecycle or tool metadata.
   */
  subagentId?: string;
  /**
   * The agent associated with this block. Normally names the non-root agent
   * that produced the tool call; on a replayed Agent tool card it carries the
   * spawned child subagent's identity backfilled from the closing
   * `task_execution` result. Carried through from the event so renderers can
   * attribute a block by path without walking `parentToolCallId` chains.
   */
  agent?: DaemonAgentIdentity;
  /**
   * `id` of the parent transcript block, populated by the reducer when
   * `parentToolCallId` matches a block already in state. Renderers can
   * walk this for visual nesting without re-correlating IDs.
   */
  parentBlockId?: string;
}

export interface DaemonShellTranscriptBlock extends DaemonTranscriptBlockBase {
  kind: 'shell';
  text: string;
  stream?: 'stdout' | 'stderr';
}

export type DaemonUserShellStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'aborted'
  | 'timed_out';

export interface DaemonUserShellTranscriptBlock
  extends DaemonTranscriptBlockBase {
  kind: 'user_shell';
  text: string;
  command: string;
  cwd?: string;
  stream?: 'stdout' | 'stderr';
  status?: DaemonUserShellStatus;
  exitCode?: number | null;
  signal?: number | string | null;
  aborted?: boolean;
  timedOut?: boolean;
  truncated?: boolean;
  error?: string;
  startedAt?: number;
  completedAt?: number;
  durationMs?: number;
  originatorClientId?: string;
  executionId?: string;
}

export interface DaemonPermissionTranscriptBlock
  extends DaemonTranscriptBlockBase {
  kind: 'permission';
  requestId: string;
  sessionId?: string;
  title: string;
  options: DaemonUiPermissionOption[];
  toolCall?: unknown;
  preview: DaemonToolPreview;
  /** Safe tool identity retained after the raw tool call is removed. */
  toolCallId?: string;
  toolName?: string;
  toolKind?: string;
  resolved?: string;
}

export interface DaemonStatusTranscriptBlock extends DaemonTranscriptBlockBase {
  kind: 'status' | 'error' | 'debug';
  text: string;
  code?: string;
  promptId?: string;
  errorKind?: DaemonErrorKind;
  /** Mirrors `DaemonUiErrorEvent.loop`; only set on `error` blocks. */
  loop?: DaemonLoopStop;
  source?: string;
  data?: unknown;
  /** Mirrors `DaemonUiStatusEvent.debugReason`; only set on `debug` blocks. */
  debugReason?: DaemonUiDebugReason;
}

export interface DaemonPromptCancelledTranscriptBlock
  extends DaemonTranscriptBlockBase {
  kind: 'prompt_cancelled';
  reason?: string;
  elapsedMs?: number;
}

export type DaemonTranscriptBlock =
  | DaemonTextTranscriptBlock
  | DaemonToolTranscriptBlock
  | DaemonShellTranscriptBlock
  | DaemonUserShellTranscriptBlock
  | DaemonPermissionTranscriptBlock
  | DaemonStatusTranscriptBlock
  | DaemonPromptCancelledTranscriptBlock;

/**
 * PR-E sidechannel state — workspace / session state mirror that tracks
 * non-chat events without polluting the chat-stream `blocks[]`.
 */
export interface DaemonTranscriptSidechannelState {
  /**
   * `toolCallId` of the tool currently in `running` / `in_progress` /
   * `pending`. Updated by the reducer when a `tool.update` event arrives;
   * cleared when the tool terminates. Used by UI to show a "正在运行 X tool"
   * status header without scanning `blocks[]`.
   */
  currentToolCallId?: string;
  /**
   * Approval mode for the current session, mirrored from
   * `session.approval_mode.changed` events. Renderers use this to badge
   * the input area ("plan" / "default" / "auto-edit" / "yolo").
   */
  approvalMode?: string;
  /**
   * Per-tool progress map, keyed by `toolCallId`. Populated by future
   * `tool.progress` events (daemon-side emission pending — the SDK is
   * ready to consume the field shape today).
   */
  toolProgress: Record<string, { ratio?: number; step?: string }>;
  /** True after daemon reports missed SSE events and before state is reloaded. */
  awaitingResync: boolean;
  /** Count of resync-required frames observed by this transcript store. */
  resyncRequiredCount: number;
  /** Most recent daemon resync gap payload. */
  lastResyncRequired?: {
    reason: string;
    lastDeliveredId: number;
    earliestAvailableId: number;
  };
  /**
   * Daemon assist push: most recent `followup.suggestion` observed.
   * Adapters render the `suggestion` as ghost-text in the input
   * placeholder. `promptId` correlates with the turn that produced it
   * so consumers can correlate / suppress stale suggestions after a
   * fresh user prompt. Undefined until the daemon emits one for this
   * session. Self-invalidated by consumers on sendPrompt (no wire
   * round-trip). `suggestions`, when present, is the additive ranked
   * chip list (empty `suggestion` means chips-only).
   */
  lastFollowupSuggestion?: {
    suggestion: string;
    suggestions?: string[];
    promptId: string;
    daemonPromptId?: string;
  };
  /**
   * Bounded sidechannel for forward-compatibility diagnostics
   * (`unrecognized_event` / `unrecognized_session_update`). These never
   * enter `blocks[]`, so they cannot finalize a streaming assistant/thought
   * block (orphaning a subsequent `assistant.usage` frame) and cannot
   * consume the `maxBlocks` budget that real conversation content relies
   * on. Newest entries are kept; the array is capped at
   * `UNRECOGNIZED_DIAGNOSTICS_LIMIT`.
   */
  unrecognizedDiagnostics: readonly DaemonUnrecognizedDiagnostic[];
}

export interface DaemonTranscriptState
  extends DaemonTranscriptSidechannelState {
  // wenshao R5 (deepseek-v4-pro): `blocks` is frozen at the dispatch
  // boundary in `reduceDaemonTranscriptEvents` (defense against
  // consumer in-place mutation poisoning the shared snapshot under
  // lazy COW). Match the runtime contract at the type level so
  // consumers get a compile-time error for `state.blocks.sort()` /
  // `.push()` instead of a runtime `TypeError`. Internal reducer
  // mutation goes through the ownership helpers which cast away readonly after
  // copying — the only place that's allowed. The block index follows the same
  // COW contract.
  blocks: readonly DaemonTranscriptBlock[];
  lastEventId?: number;
  activeUserBlockId?: string;
  activeAssistantBlockId?: string;
  activeThoughtBlockId?: string;
  activeAssistantBlockByParent: Record<string, string>;
  activeThoughtBlockByParent: Record<string, string>;
  blockIndexById: Readonly<Record<string, number>>;
  toolBlockByCallId: Record<string, string>;
  /**
   * Late tool name keyed by JSON-encoded `[subagentId ?? null, callId]` for
   * lifecycle frames that arrive before the block they name (mid-run attach).
   * Tuple keys isolate subagent vs main-session call ids and avoid numeric-key
   * reordering in `Object.keys`. The create path consumes its entry once; the
   * oldest entry is evicted past `MAX_PENDING_TOOL_NAMES`. #16301
   */
  pendingToolNameByCallId: Record<string, string>;
  /**
   * AUTO approval snapshot keyed like `pendingToolNameByCallId` for
   * metadata-only frames that arrive before the tool block exists. The create
   * path consumes its entry once; the oldest entry is evicted past
   * `MAX_PENDING_TOOL_NAMES`.
   */
  pendingAutoApprovalByCallId: Record<string, AutoApprovalSnapshot>;
  trimmedToolNotificationByCallId: Record<string, true>;
  permissionBlockByRequestId: Record<string, string>;
  nextOrdinal: number;
  now: number;
  maxBlocks: number;
  retainSubagentBlocks: boolean;
  /**
   * Running estimate (bytes) of what `blocks` retains. Blocks carry raw tool
   * payloads, so a block-count cap alone is not a memory ceiling; trimming
   * also evicts until the estimate is back under `maxRetainedBytes`.
   */
  retainedBytes: number;
  maxRetainedBytes: number;
}

export interface DaemonTranscriptReducerOptions {
  maxBlocks?: number;
  maxRetainedBytes?: number;
  now?: number;
  retainSubagentBlocks?: boolean;
  onTruncation?: (detail: DaemonTranscriptTruncationDetail) => void;
}

export interface DaemonTranscriptBlockChangeSummary {
  /** Opaque identity of the transcript store that produced this summary. */
  source: object;
  /** Monotonic version of the store's block projection state. */
  revision: number;
  /**
   * The latest revision that was not a pure append to one streaming tail
   * block. For summaries from the same source, equal values therefore prove
   * that every intervening revision was such an append. Passive Mod log lines
   * can follow the streaming block without ending it.
   */
  tailAppendBarrierRevision: number;
  /** The streaming tail block changed at this revision, when eligible. */
  tailBlockId?: string;
}

export interface DaemonTranscriptTruncationDetail {
  kind: 'blocks' | 'text';
  blockId?: string;
  sourceRecordIds?: readonly string[];
  /**
   * Set for `kind: 'blocks'`: the oldest recordId still retained after the
   * eviction, from the oldest retained block that carries one. Undefined when
   * no retained block carries a recordId. Lets consumers reconcile exclusive
   * pagination anchors with retention trimming.
   */
  oldestRetainedRecordId?: string;
  /**
   * Set for `kind: 'blocks'`: whether the eviction removed blocks from the
   * OLDEST end of the record-bearing history. True when retention trims the
   * history prefix, false for Mod-log-only eviction or a tail-only rewind.
   * Replay replacement can also change the oldest retained anchor.
   * Consumers should only re-anchor pagination when this is true.
   */
  evictedOldest?: boolean;
  /** True when an authoritative rewind installs a replacement replay. */
  replacedReplay?: boolean;
  /**
   * Set for `kind: 'blocks'`: the post-trim window occupancy. Lets consumers
   * decide whether a previously rejected history page would now be admitted,
   * without reading a snapshot that may lag the in-flight dispatch.
   */
  blockCount?: number;
  retainedBytes?: number;
  maxBlocks?: number;
  maxRetainedBytes?: number;
}

export interface DaemonTranscriptStore {
  getSnapshot(): DaemonTranscriptState;
  getBlockChangeSummary?(): DaemonTranscriptBlockChangeSummary;
  subscribe(listener: () => void): () => void;
  dispatch(event: DaemonUiEvent | DaemonUiEvent[]): void;
  appendLocalUserMessage(
    text: string,
    images?: Array<{ data: string; mimeType: string }>,
    meta?: DaemonTextDeltaMeta,
    files?: Array<{
      name: string;
      mimeType: string;
      data?: Blob;
      text?: string;
      attachmentId?: string;
    }>,
  ): void;
  updateLocalUserMessage?(
    blockId: string,
    patch: {
      files?: Array<{
        name: string;
        mimeType: string;
        data?: Blob;
        text?: string;
        attachmentId?: string;
      }>;
    },
  ): void;
  reset(seed?: Partial<DaemonTranscriptState>): void;
  /**
   * Clear the `awaitingResync` latch that gets set when the daemon emits
   * `session.state_resync_required`.
   *
   * **Recovery flow (call BEFORE the new SSE stream starts):**
   * 1. Receive `session.state_resync_required` event → latch sets
   * 2. Call `clearAwaitingResync()` (keep blocks) OR `reset()` (clean slate)
   * 3. Re-subscribe to SSE (optionally with `Last-Event-ID: 0` for replay)
   *
   * (R6 review caught a flow bug — the earlier JSDoc said "after replay
   * drains" but while the latch is set every replay event is dropped.
   * Clear FIRST, then stream events.)
   */
  clearAwaitingResync(): void;
  /**
   * Clear `lastFollowupSuggestion` from sidechannel state. Adapters call
   * this on sendPrompt so the prior turn's ghost-text suggestion stops
   * rendering immediately (no wire round-trip — server-side
   * invalidation would waste a ring slot per prompt). Idempotent: no-op
   * when no suggestion is set.
   */
  clearFollowupSuggestion(): void;
}

export interface DaemonUiSessionActions {
  sendPrompt(text: string): Promise<unknown>;
  cancel(): Promise<void>;
  setModel(modelId: string): Promise<unknown>;
  respondToPermission(
    requestId: string,
    response: PermissionResponse,
  ): Promise<boolean>;
}
