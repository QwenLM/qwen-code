/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { BundledGeneratedUiStatus } from '@qwen-code/qwen-code-core/config/generated-ui.js';
import type {
  EffectiveAutomaticMemoryPolicy,
  SessionAutomaticMemoryPolicy,
} from '@qwen-code/qwen-code-core/memory/automatic-memory-policy.js';
import type { ChannelWorkflowOrigin } from '@qwen-code/qwen-code-core/utils/invocation-context.js';
import type {
  ApprovalMode,
  McpAppToolResult,
  BackgroundNotificationTurn,
  ManagedToolV2Client,
  GoalControlRequest,
  GoalSnapshotV2,
  GoalStateResponse,
  GoalStatus,
  SessionGroupPresetColor,
  SessionSourceInput,
  SessionSourcesResult,
  SessionSourceUpsertResult,
  SessionSourceRemoveResult,
  GeneratedUiStateSnapshot,
  GeneratedUiStateWriteResult,
  TurnResultCode,
  TurnResultErrorPayload,
  SessionExternalRecordRequest,
  SessionExternalRecordResponse,
  SessionPromptReconciliationResult,
  SessionPromptReconciliationTarget,
} from '@qwen-code/qwen-code-core';
import type {
  CancelNotification,
  ContentBlock,
  LoadSessionResponse,
  McpServer,
  PromptRequest,
  PromptResponse,
  RequestPermissionResponse,
  ResumeSessionResponse,
  SetSessionModelRequest,
  SetSessionModelResponse,
  SetSessionConfigOptionRequest,
  SetSessionConfigOptionResponse,
  SessionUpdate,
} from '@agentclientprotocol/sdk';
import type {
  BridgeEvent,
  LiveReplayMode,
  SessionReplaySnapshot,
  SubscribeOptions,
} from './eventBus.js';
import type { PermissionPolicy } from './permission/permission.js';
import type { BridgeChannelUnavailableReason } from './bridgeErrors.js';
import type { BridgeExecutionEngine } from './bridgeOptions.js';
import type {
  DaemonSessionArtifact,
  SessionArtifactInput,
  SessionArtifactListFilter,
  SessionArtifactMutationResult,
  SessionArtifactsEnvelope,
} from './session/sessionArtifacts.js';
import type {
  SessionAttachmentReference,
  SessionAttachmentUploadMetadata,
} from './session/sessionAttachments.js';
import type {
  BridgeModRowAnswer,
  ServeSessionAgentsStatus,
  ServeSessionTeamStatus,
  ServeSessionAgentTrace,
  ServeSessionContextStatus,
  ServeSessionHooksStatus,
  ServeSessionLspStatus,
  ServeSessionResourcesStatus,
  ServeSessionSavedWorkflowStatus,
  ServeSessionSupportedCommandsStatus,
  ServeSessionTaskRuntimeStatus,
  ServeSessionTasksStatus,
  ServeSessionWorkflowTaskStatus,
  ServeWorkflowActionInput,
  ServeWorkspaceExtensionsStatus,
  ServeWorkspaceHooksStatus,
  ServeWorkspaceMcpToolsStatus,
  ServeWorkspaceMcpResourcesStatus,
  ServeWorkspaceToolsStatus,
  ServeSessionContextUsageStatus,
  ServeSessionStatsStatus,
  SessionModelUsage,
} from './status.js';

import type {
  SessionStartupConfig,
  SessionStartupConfigApplied,
} from './session/session-startup-config.js';

export interface RewindSnapshotInfo {
  promptId: string;
  daemonPromptId?: string;
  turnIndex: number;
  timestamp: string;
  diffStats: { filesChanged: number; insertions: number; deletions: number };
}

/**
 * An ACP child's lifetime V8 old-generation high-water marks, self-reported
 * through the `workspaceResource` extMethod.
 *
 * Observational. Nothing here sizes a child, refuses a spawn, or widens
 * `limits.memory.enforced` — these exist so a future child-heap policy can be
 * judged against real workloads instead of against a refusal count that cannot
 * answer whether a child would survive a smaller ceiling.
 *
 * Every figure covers the **old generation**, the thing
 * `--max-old-space-size` actually bounds, and not `old_space` alone: a child
 * can OOM against its ceiling with `old_space` at 3 MB while
 * `large_object_space` holds everything.
 */
export interface ChildHeapReport {
  /** High-water committed old-generation bytes. Rises with the ceiling the
   *  child was given, so read it as an upper bound on what the workload needs
   *  rather than as its requirement. */
  peakOldGenerationBytes: number;
  /** High-water old-generation bytes still live after a major GC, i.e. what
   *  the workload retains. Independent of the ceiling, which is what makes it
   *  the figure able to say a child cannot fit one. An upper bound rather than
   *  an exact live set: GC entries arrive asynchronously, so allocation
   *  between the collection and the read is counted. 0 when no major GC has
   *  been observed — not a measured zero. */
  peakLiveSetBytes: number;
  /** High-water `total_heap_size`. A cross-check needing no space name; it
   *  includes the young generation, so it cannot localise a missing space. */
  peakTotalHeapBytes: number;
  /** Major collections over the child's lifetime. */
  majorGcCount: number;
  /** Total major-GC pause time in ms — the cost side of a smaller ceiling. */
  majorGcMs: number;
  /** Heap spaces the child could classify as neither old- nor young-
   *  generation. Non-empty means the sums above are incomplete and must not be
   *  read as a full measurement. */
  unclassifiedSpaceNames: string[];
}

export type BridgePromptContentBlock =
  | ContentBlock
  | SessionAttachmentReference;

export type BridgePromptRequest = Omit<PromptRequest, 'prompt'> & {
  prompt: BridgePromptContentBlock[];
  /** Per-prompt projection before ring retention and fan-out; defaults to full. */
  eventDetailMode?: LiveReplayMode;
};

export interface BridgeManagedRuntimeToolManifest {
  capabilityDigest: string;
  tools: unknown[];
}

export interface BridgeManagedRuntimeToolExecuteRequest {
  executionId: string;
  turnId: string;
  toolCallId: string;
  capabilityDigest: string;
  toolName: string;
  input: Record<string, unknown>;
}

export interface BridgeManagedRuntimeToolExecuteResult {
  responseParts: unknown[];
  executionStatus?: 'not_started' | 'success' | 'error' | 'cancelled';
  error?: { message: string; type?: string };
}

/** Private Hosted Harness capability for one Session's durable store. */
export interface BridgeManagedSessionStore {
  baseUrl: string;
  tenantId: string;
  workspaceId: string;
  writerId: string;
  /** Broker-provisioned writer credential; the client self-mints when absent. */
  writerToken?: string;
  /** Broker opt-in for plaintext http on a trusted network. */
  allowInsecureHttp?: boolean;
  leaseDurationMs: number;
}

const MANAGED_SESSION_STORE_FIELDS = new Set([
  'baseUrl',
  'tenantId',
  'workspaceId',
  'writerId',
  'writerToken',
  'allowInsecureHttp',
  'leaseDurationMs',
]);
const MANAGED_SESSION_STORE_TENANT_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;

export function parseBridgeManagedSessionStore(
  value: unknown,
): BridgeManagedSessionStore {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('managedSessionStore must be an object');
  }
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).some((key) => !MANAGED_SESSION_STORE_FIELDS.has(key))
  ) {
    throw new TypeError('managedSessionStore contains an unsupported field');
  }
  const baseUrl = requireManagedSessionStoreString(record, 'baseUrl', 2048);
  const tenantId = requireManagedSessionStoreString(record, 'tenantId', 128);
  const workspaceId = requireManagedSessionStoreString(
    record,
    'workspaceId',
    512,
  );
  const writerId = requireManagedSessionStoreString(record, 'writerId', 512);
  if (!MANAGED_SESSION_STORE_TENANT_PATTERN.test(tenantId)) {
    throw new TypeError('managedSessionStore.tenantId is invalid');
  }
  const parsedBaseUrl = new URL(baseUrl);
  if (
    (parsedBaseUrl.protocol !== 'http:' &&
      parsedBaseUrl.protocol !== 'https:') ||
    parsedBaseUrl.username !== '' ||
    parsedBaseUrl.password !== '' ||
    parsedBaseUrl.search !== '' ||
    parsedBaseUrl.hash !== ''
  ) {
    throw new TypeError(
      'managedSessionStore.baseUrl must be an HTTP(S) URL without credentials, query, or fragment',
    );
  }
  // Type-check the opt-in before the transport gate reads it, so a mistyped
  // flag is reported as invalid rather than as a missing opt-in.
  const allowInsecureHttp = record['allowInsecureHttp'];
  if (
    allowInsecureHttp !== undefined &&
    typeof allowInsecureHttp !== 'boolean'
  ) {
    throw new TypeError('managedSessionStore.allowInsecureHttp is invalid');
  }
  if (
    parsedBaseUrl.protocol === 'http:' &&
    !isManagedSessionStoreLoopback(parsedBaseUrl.hostname) &&
    allowInsecureHttp !== true
  ) {
    throw new TypeError(
      'managedSessionStore.baseUrl must use HTTPS outside the loopback interface; pass allowInsecureHttp: true to opt in',
    );
  }
  const leaseDurationMs = record['leaseDurationMs'];
  if (
    typeof leaseDurationMs !== 'number' ||
    !Number.isInteger(leaseDurationMs) ||
    leaseDurationMs < 1_000 ||
    leaseDurationMs > 300_000
  ) {
    throw new TypeError(
      'managedSessionStore.leaseDurationMs must be an integer from 1000 through 300000',
    );
  }
  const writerToken = record['writerToken'];
  if (
    writerToken !== undefined &&
    (typeof writerToken !== 'string' ||
      !/^[A-Za-z0-9_-]{32,512}$/u.test(writerToken))
  ) {
    throw new TypeError('managedSessionStore.writerToken is invalid');
  }
  return Object.freeze({
    baseUrl: parsedBaseUrl.toString().replace(/\/$/u, ''),
    tenantId,
    workspaceId,
    writerId,
    ...(writerToken === undefined ? {} : { writerToken }),
    ...(allowInsecureHttp === undefined ? {} : { allowInsecureHttp }),
    leaseDurationMs,
  });
}

/**
 * Loopback predicate for the session-store parser. The URL parser folds
 * inet_aton short forms and case, but a four-label *name* whose labels are
 * not all numeric (`127.foo.example.test`) survives verbatim, so the
 * per-octet numeric test below is what keeps such a DNS name out of the
 * 127/8 allowance; acp-bridge cannot import the CLI's isLoopbackBind and
 * must keep this minimal. The `.localhost` arm mirrors core's
 * isLoopbackHostname — the plaintext guard of the store this descriptor
 * feeds, and the policy this parser must agree with; isLoopbackBind
 * answers a different question (whether a `--hostname` value is a bindable
 * loopback address) and correctly has no such arm. IPv4-mapped loopback
 * (`[::ffff:127.0.0.1]`, canonicalized to `[::ffff:7f00:1]`) is deliberately
 * outside this allowlist — both policies refuse the mapped spelling, so it
 * must use HTTPS.
 */
function isManagedSessionStoreLoopback(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  if (
    normalized === 'localhost' ||
    normalized.endsWith('.localhost') ||
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '[::1]'
  ) {
    return true;
  }
  const octets = normalized.split('.');
  return (
    octets.length === 4 &&
    octets[0] === '127' &&
    octets.every(
      (octet) =>
        /^\d+$/u.test(octet) && Number(octet) >= 0 && Number(octet) <= 255,
    )
  );
}

function requireManagedSessionStoreString(
  record: Readonly<Record<string, unknown>>,
  field: string,
  maxBytes: number,
): string {
  const value = record[field];
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    Buffer.byteLength(value, 'utf8') > maxBytes ||
    [...value].some((character) => {
      const codePoint = character.codePointAt(0);
      return (
        codePoint !== undefined && (codePoint < 0x20 || codePoint === 0x7f)
      );
    })
  ) {
    throw new TypeError(`managedSessionStore.${field} is invalid`);
  }
  return value;
}

export type { ManagedToolV2Client } from '@qwen-code/qwen-code-core';

export interface MessageGroupsSnapshot {
  snapshot: string;
  groups: Array<{
    id: string;
    promptId?: string;
    promptIds?: string[];
    recordIds: string[];
  }>;
}

export interface DeleteMessageGroupsRequest {
  snapshot: string;
  groupIds: string[];
}

export interface DeleteMessageGroupsResponse {
  deletedGroupIds: string[];
  deletedPromptIds: string[];
}

export interface RewindRequest {
  promptId: string;
  rewindFiles?: boolean;
}

export interface RewindResponse {
  rewound: boolean;
  targetTurnIndex: number;
  filesChanged: string[];
  filesFailed: string[];
  warnings?: string[];
}

export interface BridgeSpawnRequest {
  startupConfig?: SessionStartupConfig;
  /** Absolute path to the workspace root the child inherits as cwd. */
  workspaceCwd: string;
  /** Optional explicit model service id; falls back to settings default. */
  modelServiceId?: string;
  /**
   * Optional echo of a daemon-issued client id from a previous attach to the
   * same live session. Unknown ids are ignored on create/attach and replaced
   * with a freshly stamped id.
   */
  clientId?: string;
  /**
   * Per-request override for `sessionScope`. When set, takes precedence
   * over the bridge-wide default (`BridgeOptions.sessionScope`). When
   * omitted, the bridge-wide default applies.
   */
  sessionScope?: 'single' | 'thread';
  /**
   * Id of the session that spawned this one (a `create_sub_session` caller).
   * Recorded as the new session's immutable parent lineage, only when a fresh
   * session is created — an attach never adopts a parent. Absent for a
   * top-level session that no other session spawned.
   */
  parentSessionId?: string;
  /** Immutable attribution supplied by the creator of a fresh session. */
  sourceType?: string;
  /** Optional source-specific identifier. Valid only with `sourceType`. */
  sourceId?: string;
  approvalMode?: ApprovalMode;
  /** Enter plan mode while preserving `approvalMode` as the plan execution policy. */
  planMode?: boolean;
  /** Per-session automatic memory policy ('default' or 'off'). */
  automaticMemory?: SessionAutomaticMemoryPolicy;
  /** Worktree isolation metadata, set by the daemon route before spawn. */
  worktree?: {
    slug: string;
    path: string;
    branch: string;
    baseCommit?: string;
    baseBranch?: string;
  };
  /**
   * Optional initial working directory when a fresh session starts directly in
   * a directory other than `workspaceCwd` (e.g. a daemon-created worktree).
   */
  initialCwd?: {
    path: string;
    allowedRoots?: string[];
  };
  /**
   * Optional observer invoked when a failed spawn leaves an in-flight or
   * abandoned child session/channel whose teardown settles asynchronously
   * (or could not be confirmed). Resolves to `true` only once the child
   * session/channel is definitely gone.
   */
  onFailedSpawnTeardown?: (settlement: Promise<boolean>) => void;
  /** Branch metadata, set by the daemon route before spawn. */
  branch?: { name: string; baseBranch: string; baseCommit?: string };
  /**
   * Start commit captured at creation for a plain session (no branch/worktree
   * meta), set by the daemon route before spawn. The change overview's commit
   * fallback scopes its window to `<baseCommit>..HEAD`.
   */
  baseCommit?: string;
  /**
   * Optional caller-supplied session id. When provided, the agent uses this
   * id instead of generating a random UUID. Must be validated at the route
   * boundary since the core Config constructor uses it verbatim. Passed
   * through ACP `_meta` since the protocol's NewSessionRequest has no native
   * sessionId field.
   */
  sessionId?: string;
  /** Trusted Hosted Harness route only; forwarded through private ACP metadata. */
  managedSessionStore?: BridgeManagedSessionStore;
  /**
   * Daemon-internal: session-level MCP servers for ACP `session/new`, used
   * only when this call creates the session (an attach keeps the live
   * session's servers). No HTTP route forwards a client value here; the
   * session-agents orchestrator uses it to give a hidden agent session its
   * `session_send` tool. Absent means none (the historical `[]`).
   */
  mcpServers?: McpServer[];
}

/** Internal daemon-only creation surface for a managed standalone session. */
export interface BridgeStandaloneSpawnRequest {
  /** Runtime ownership root inherited only during provisional bootstrap. */
  workspaceCwd: string;
  /** Daemon-reserved canonical session id for the managed child directory. */
  sessionId: string;
  /** Explicit standalone parent lineage for a depth-1 sub-session. */
  parentSessionId?: string;
  /** Optional explicit model service id; falls back to settings default. */
  modelServiceId?: string;
  approvalMode?: ApprovalMode;
  automaticMemory?: SessionAutomaticMemoryPolicy;
}

export type { BackgroundNotificationTurn };

export function parseBackgroundNotificationTurn(
  value: unknown,
): BackgroundNotificationTurn | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return undefined;
  const record = value as Record<string, unknown>;
  const { turnId, taskId, kind, startedAt } = record;
  if (
    typeof turnId !== 'string' ||
    !turnId ||
    turnId.length > 256 ||
    typeof taskId !== 'string' ||
    !taskId ||
    taskId.length > 256 ||
    (kind !== 'agent' &&
      kind !== 'monitor' &&
      kind !== 'shell' &&
      kind !== 'workflow' &&
      kind !== 'video' &&
      kind !== 'peer') ||
    typeof startedAt !== 'number' ||
    !Number.isFinite(startedAt) ||
    startedAt < 0
  )
    return undefined;
  for (const key of ['toolUseId', 'sourceTurnId', 'label']) {
    if (
      record[key] !== undefined &&
      (typeof record[key] !== 'string' || (record[key] as string).length > 4096)
    )
      return undefined;
  }
  return {
    turnId,
    taskId,
    kind,
    startedAt,
    ...(record['toolUseId'] !== undefined
      ? { toolUseId: record['toolUseId'] as string }
      : {}),
    ...(record['sourceTurnId'] !== undefined
      ? { sourceTurnId: record['sourceTurnId'] as string }
      : {}),
    ...(record['label'] !== undefined
      ? { label: record['label'] as string }
      : {}),
  };
}

export interface BridgeSession {
  generatedUi?: BundledGeneratedUiStatus;
  startupConfigApplied?: SessionStartupConfigApplied;
  /** Effective automatic long-term memory policy ('on' or 'off') acknowledged by the agent. */
  automaticMemory?: EffectiveAutomaticMemoryPolicy;
  sessionId: string;
  /**
   * Runtime ownership root used for routing and persisted-session lookup.
   * This does not change when the agent session changes cwd.
   */
  workspaceCwd: string;
  /** Current agent cwd when it differs from {@link workspaceCwd}. */
  currentCwd?: string;
  /** True if this attach reused an existing session under `sessionScope: 'single'`. */
  attached: boolean;
  /**
   * Opaque daemon-issued id for the attaching HTTP client. Subsequent
   * session-scoped requests may echo it so daemon events can identify the
   * initiating client without trusting request bodies.
   */
  clientId?: string;
  /** ISO 8601 timestamp of when the session was created. */
  createdAt?: string;
  /** True while the live session has an in-flight prompt. */
  hasActivePrompt?: boolean;
  backgroundTurn?: BackgroundNotificationTurn;
  hasRunningBackgroundTasks?: boolean;
  /**
   * Only present when this spawn carried a `parentSessionId`. `true` iff the
   * parent lineage was durably written to the child's transcript (survives a
   * daemon restart); `false` means the link is live-only and will disappear
   * from the persisted session list on restart. Lets `create_sub_session` / the
   * SDK distinguish a durably linked child from a degraded one instead of
   * treating every spawn as an equally successful link.
   */
  parentSessionPersisted?: boolean;
  /** Immutable creator attribution for this session, when supplied. */
  sourceType?: string;
  /** Optional source-specific identifier paired with `sourceType`. */
  sourceId?: string;
  /** Live or persisted session display title when known at attach/restore time. */
  displayName?: string;
  /** True iff the source metadata was durably written to the transcript. */
  sourcePersisted?: boolean;
  /**
   * Only present on a fresh spawn (`attached: false`) that carried
   * `modelServiceId` or `startupConfig`. Always true for successful
   * startupConfig preparation. For legacy model selection, true confirms
   * the model switch; false means the apply failed (surfaced via
   * `model_switch_failed`) and the session is running on the agent's
   * default model. An attach omits the key or, when it coalesced with an
   * in-flight spawn, reports the spawn owner's outcome — on attach the
   * `model_switch_failed` event is the caller's signal. Lets create
   * callers distinguish a confirmed selection from a silent fallback
   * instead of assuming the requested model is live.
   */
  modelApplied?: boolean;
  /**
   * Present and true on a fresh spawn (`attached: false`) when `planMode: true`
   * was requested and applied together with `approvalMode`.
   */
  planModeApplied?: boolean;
  /** Present when the session was created with worktree isolation. */
  worktree?: {
    slug: string;
    path: string;
    branch: string;
    baseCommit?: string;
    baseBranch?: string;
    /** Read-only stack metadata persisted with the worktree binding. */
    dependsOnSessionIds?: readonly string[];
  };
  /** Set by the daemon route after durable worktree ownership is verified. */
  worktreeState?: 'persisted-v1';
  /** Present when the session was created with a new branch. */
  branch?: { name: string; baseBranch: string; baseCommit?: string };
}

export interface BridgeRestoreSessionRequest {
  /** Session id to restore through ACP `session/load` or `session/resume`. */
  sessionId: string;
  /** Absolute path to the workspace root the child inherits as cwd. */
  workspaceCwd: string;
  /** Optional echo of a daemon-issued client id for this session. */
  clientId?: string;
  /** Internal replay transport for `session/load`; defaults to stream. */
  historyReplay?: 'stream' | 'response';
  /** Optional newest persisted-record page requested for response replay. */
  historyPageSize?: number;
  /** Private cold-load request for transcript-backed prompt reconciliation. */
  promptReconciliationTarget?: SessionPromptReconciliationTarget;
  /** Load-only live-turn replay projection; defaults to the complete journal. */
  liveReplayMode?: LiveReplayMode;
  /** Load response projection for durable replay; defaults to full. */
  compactedReplayMode?: LiveReplayMode;
  /** Keep inherited fork records as model context without replaying them. */
  hideInheritedHistory?: boolean;
  approvalMode?: ApprovalMode;
  /** Trusted Hosted Harness load only; forwarded through private ACP metadata. */
  managedSessionStore?: BridgeManagedSessionStore;
  /**
   * Persisted parent lineage recovered from the transcript by the caller (the
   * serve layer reads it before restore). Re-seeds the restored live entry so a
   * restored sub-session's `getSessionSummary`/status still reports its parent
   * after a daemon restart — the entry is otherwise created without it. Absent
   * for a top-level session.
   */
  parentSessionId?: string;
  /** Persisted creator attribution recovered from the transcript. */
  sourceType?: string;
  /** Optional persisted identifier paired with `sourceType`. */
  sourceId?: string;
  /** Internal daemon route owns strict worktree sidecar validation. */
  suppressWorktreeContextRestore?: boolean;
  /** Delay ask_user_question recovery until daemon route validation finishes. */
  deferRestoreAskUserQuestionPrompt?: boolean;
  /** Hold cold-restored automatic work until the route reconciles cwd. */
  deferAutomaticWorkUntilCwdRestore?: boolean;
  /**
   * Optional initial working directory when a restored session starts directly
   * in a validated directory other than `workspaceCwd` (e.g. a persisted
   * worktree). Older ACP children ignore it and fall back to post-restore
   * `changeSessionCwd`.
   */
  initialCwd?: {
    path: string;
    allowedRoots?: string[];
  };
  /**
   * Daemon-internal: session-level MCP servers for ACP `session/load` /
   * `session/resume` (see `BridgeSpawnRequest.mcpServers`). Absent means
   * none.
   */
  mcpServers?: McpServer[];
}

/** Internal daemon-only restore surface for a managed standalone session. */
export type BridgeStandaloneRestoreSessionRequest = Omit<
  BridgeRestoreSessionRequest,
  'sourceType' | 'sourceId' | 'mcpServers' | 'initialCwd'
>;

export const LOAD_REPLAY_MODE_META_KEY = 'qwen.session.loadReplayMode';
export const LOAD_REPLAY_META_KEY = 'qwen.session.loadReplay';
export const LOAD_REPLAY_PAGE_SIZE_META_KEY = 'qwen.session.loadReplayPageSize';
export const LOAD_REPLAY_HIDE_INHERITED_META_KEY =
  'qwen.session.loadReplayHideInherited';
export const LOAD_REPLAY_BULK_MODE = 'bulk';
export const LOAD_REPLAY_VERSION = 1 as const;
export const LOAD_REPLAY_MAX_BYTES = 32 * 1024 * 1024;
export const LOAD_REPLAY_MAX_UPDATES = 10_000;

export const REQUESTED_SESSION_ID_META_KEY = 'qwen-code/sessionId';
export const MANAGED_SESSION_STORE_META_KEY = 'qwen.managedSessionStore.v1';
export const SESSION_INITIALIZATION_DEADLINE_META_KEY =
  'qwen.daemon.sessionInitializationDeadlineMs';
export const SESSION_INITIALIZATION_TIMEOUT_ERROR_KIND =
  'session_initialization_timeout';
export const SESSION_STARTUP_SUBSCRIPTION_MODEL_META_KEY =
  'qwen.session.startupSubscriptionModel';
export const SESSION_MODEL_PERSIST_DEFAULT_META_KEY =
  'qwen.session.modelPersistDefault';
export const SESSION_MODEL_SWITCH_ROUTE_META_KEY = 'qwenModelSwitchRoute';
export const MODEL_SWITCH_GUARD_META_KEY = 'qwenModelSwitchGuard';

export const CHANNEL_STARTUP_PROFILE_META_KEY =
  'qwen.daemon.channelStartupProfile';
export const CHANNEL_STARTUP_PROFILE_VERSION = 1 as const;
export const CHANNEL_LIVENESS_META_KEY = 'qwen.daemon.channelLiveness';
export const CHANNEL_LIVENESS_VERSION = 1 as const;
export const ACTIVE_WORK_HEARTBEAT_META_KEY = 'qwen.daemon.activeWorkHeartbeat';
export const ACTIVE_WORK_HEARTBEAT_VERSION = 1 as const;
/** Advertises that the daemon bridge ingests route-health notifications. */
export const MODEL_ROUTE_HEALTH_META_KEY = 'qwen.daemon.modelRouteHealth';
/** Reporting cadence the daemon asks for; the child may choose another value
 *  inside [MIN, MAX] and the daemon clamps whatever comes back. */
export const ACTIVE_WORK_HEARTBEAT_INTERVAL_MS = 15_000;
export const ACTIVE_WORK_HEARTBEAT_MIN_INTERVAL_MS = 5_000;
export const ACTIVE_WORK_HEARTBEAT_MAX_INTERVAL_MS = 60_000;
/** A channel's cached snapshot goes stale after this many report intervals. */
export const ACTIVE_WORK_STALE_INTERVALS = 3;
export const ACTIVE_WORK_NOTIFICATION_METHOD =
  'qwen/notify/channel/active-work';
export const ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM = 'onlyIfUnheld';
/** Bound on the conditional-close round trip. Its own constant rather than the
 *  handshake timeout: this runs on the automatic-cleanup path, where waiting
 *  longer buys nothing — an unanswered request is simply left for the next
 *  snapshot to settle. */
export const ACTIVE_WORK_CLOSE_TIMEOUT_MS = 10_000;
export const SHELL_COMMAND_TIMEOUT_MS = 120_000;

/**
 * The child's drain budget for a `sessionClose` round trip: strictly under
 * the daemon's outer wait so the child deadline always fires first, clamped
 * to ≥1ms so a tiny outer wait still yields a usable budget. An outer wait
 * that fires first leaves the close outcome unknown, which the close path
 * recovers by killing the whole channel — the coupling lives here exactly
 * once so the ratio cannot drift between call sites.
 */
export function sessionCloseDrainBudgetMs(outerWaitMs: number): number {
  return Math.max(1, Math.floor(outerWaitMs * 0.8));
}

/**
 * Backoff for a conditional close that keeps failing.
 *
 * One deferral is the documented recovery for a lost close response: the next
 * snapshot asks again, and a child that already closed answers `closed` for a
 * Session it no longer has. That first retry therefore stays immediate. What
 * is not recoverable is the same probe failing on every snapshot forever — a
 * Session the child can never settle would otherwise be re-probed at the
 * report cadence for the lifetime of the daemon, spending a full drain budget
 * each time. Past `GRACE` consecutive failures the next probe is deferred
 * geometrically up to `CEILING`.
 *
 * The count resets on any evidence that the world moved on — the child
 * answering a probe either way, a snapshot reporting held work, or a snapshot
 * omitting the Session because the child has let go of it — so a wedge that
 * resolves visibly is never stranded, and goes back to being probed on the
 * next snapshot exactly as it was before the run of failures began. A wedge
 * that resolves silently is not: work of a kind the child cannot report as a
 * hold (see #11118) produces none of those signals, so such a Session is
 * probed again when the rung expires instead, and `CEILING` is what bounds
 * that rather than any reset.
 */
export const ACTIVE_WORK_CLOSE_RETRY_GRACE = 1;
export const ACTIVE_WORK_CLOSE_RETRY_BASE_MS = 60_000;
export const ACTIVE_WORK_CLOSE_RETRY_CEILING_MS = 3_600_000;

/**
 * How long to defer the next conditional-close probe after `failures`
 * consecutive unanswered probes; `null` while probing stays immediate.
 */
export function activeWorkCloseRetryDelayMs(failures: number): number | null {
  if (failures <= ACTIVE_WORK_CLOSE_RETRY_GRACE) return null;
  const exponent = failures - ACTIVE_WORK_CLOSE_RETRY_GRACE - 1;
  return Math.min(
    ACTIVE_WORK_CLOSE_RETRY_BASE_MS * 2 ** exponent,
    ACTIVE_WORK_CLOSE_RETRY_CEILING_MS,
  );
}

/** Bounds on a single snapshot. Generous next to any real deployment — it
 *  exists so a version-skewed or buggy child cannot make the daemon walk an
 *  unbounded Session list per report. An oversized packet is discarded whole. */
export const ACTIVE_WORK_MAX_SNAPSHOT_SESSIONS = 1024;
/** Shared per-Session hold bound. Oversized snapshots are discarded whole;
 *  oversized close refusals retain the Session without replacing its cache. */
export const ACTIVE_WORK_MAX_SESSION_HOLDS = 1024;
export const WORKTREE_MCP_DEFER_META_KEY = 'qwen.session.deferMcpDiscovery';
export const SESSION_INITIAL_CWD_META_KEY = 'qwen.session.initialCwd';

/**
 * Work categories a child reports holds for. The category travels on every
 * hold so peers can negotiate coverage explicitly when the scope widens.
 */
export type ActiveWorkHoldCategory =
  | 'agent'
  | 'notification'
  | 'shell'
  | 'session'
  | 'workflow'
  | 'tool';

/** Categories understood by active-work v1 before category negotiation was
 * added to the daemon's initialize request. */
export const ACTIVE_WORK_LEGACY_HOLD_CATEGORIES: readonly ActiveWorkHoldCategory[] =
  ['agent', 'notification'];

export const ACTIVE_WORK_HOLD_CATEGORIES: readonly ActiveWorkHoldCategory[] = [
  'agent',
  'notification',
  'shell',
  'session',
  'workflow',
  'tool',
];

export interface ActiveWorkHeartbeatCapabilityV1 {
  v: typeof ACTIVE_WORK_HEARTBEAT_VERSION;
  intervalMs: number;
  /** Which categories this child actually reports. A daemon that cares about
   *  a category the child omits degrades its reporting grade rather than
   *  silently treating the gap as "no work". */
  categories: ActiveWorkHoldCategory[];
}

/**
 * Coerce a peer-supplied reporting cadence into the agreed range.
 *
 * Both sides call this on whatever the other side sent. Neither is treated as
 * hostile, but a version-skewed or buggy peer proposing 1ms would flood the
 * transport and one proposing hours would make the daemon's freshness grade
 * meaningless, so the value is never used raw. Anything unusable falls back to
 * the default cadence rather than disabling reporting.
 */
export function clampActiveWorkIntervalMs(raw: unknown): number {
  const value = typeof raw === 'number' && Number.isFinite(raw) ? raw : NaN;
  if (Number.isNaN(value)) return ACTIVE_WORK_HEARTBEAT_INTERVAL_MS;
  return Math.min(
    ACTIVE_WORK_HEARTBEAT_MAX_INTERVAL_MS,
    Math.max(ACTIVE_WORK_HEARTBEAT_MIN_INTERVAL_MS, Math.round(value)),
  );
}

/**
 * Collapse coverage counts into the grade `/health?deep=1` reports.
 *
 * Deliberately a function over summed counts rather than a per-runtime getter:
 * grades do not compose. A runtime with no Sessions vouches for everything it
 * has, so folding its vacuous `full` in as evidence let an empty workspace
 * vouch for another workspace's unreported Sessions. Callers sum the counts
 * across every runtime first, then grade once.
 */
export function gradeActiveWorkCoverage(totals: {
  total: number;
  covered: number;
  onNegotiatedChannel: number;
}): 'full' | 'partial' | 'none' {
  // No Sessions means nothing is unreported, so the picture is complete.
  if (totals.total === 0 || totals.covered === totals.total) return 'full';
  // `none` is reserved for "not one Session sits on a channel that negotiated
  // reporting" — the case where acting on `activeWork` is unsafe rather than
  // merely degraded.
  return totals.onNegotiatedChannel === 0 ? 'none' : 'partial';
}

export interface ActiveWorkHoldV1 {
  category: ActiveWorkHoldCategory;
  id: string;
}

export interface ActiveWorkSessionSnapshotV1 {
  sessionId: string;
  holds: ActiveWorkHoldV1[];
  hasRunningBackgroundTasks?: boolean;
  finishedBackgroundTurnId?: string;
}

/**
 * A full, channel-wide snapshot: every Session the child currently owns, with
 * every hold it currently holds. Full-snapshot (rather than incremental
 * transition) semantics are what make a dropped report self-correcting in
 * both directions, and a Session's *absence* from a fresh snapshot is
 * positive evidence the child no longer owns it.
 */
export interface ActiveWorkSnapshotV1 {
  v: typeof ACTIVE_WORK_HEARTBEAT_VERSION;
  seq: number;
  sessions: ActiveWorkSessionSnapshotV1[];
}

export interface ChannelStartupProfileV1 {
  v: typeof CHANNEL_STARTUP_PROFILE_VERSION;
  complete: boolean;
  responseBuiltAtEpochMs?: number;
  processToResponseMs?: number;
  phases: {
    processToProfilerReadyMs?: number;
    geminiImportMs?: number;
    argsParseMs?: number;
    settingsLoadMs?: number;
    configConstructionMs?: number;
    appInitializationMs?: number;
    acpImportMs?: number;
    bootstrapConfigInitializationMs?: number;
    transportSetupMs?: number;
    initializeHandlerMs?: number;
    unattributedMs?: number;
  };
  config: {
    extensionsInitialMs?: number;
    hooksMs?: number;
    skillsMs?: number;
    extensionsFinalMs?: number;
    hierarchicalMemoryMs?: number;
    toolRegistryMs?: number;
    ripgrepProbeMs?: number;
    toolWarmupMs?: number;
    otherMs?: number;
  };
}

export interface BridgeLoadReplayEnvelope {
  v: typeof LOAD_REPLAY_VERSION;
  updates: SessionUpdate[];
  anchorRecordId?: string;
  hasMore?: boolean;
  partial?: true;
  replayError?: string;
}

export type BridgeSessionState = (
  | LoadSessionResponse
  | ResumeSessionResponse
) & {
  artifactSnapshot?: unknown;
  artifactSnapshotUnavailable?: unknown;
};

export interface BridgeRestoredSession extends BridgeSession {
  /** ACP state returned by `session/load` / `session/resume`. */
  state: BridgeSessionState;
  /** Private non-enumerable cold-load verdict consumed by the serve ledger. */
  promptTerminalReconciliation?: SessionPromptReconciliationResult;
  /** Artifact restore warnings surfaced during session load/resume. */
  artifactWarnings?: string[];
  /**
   * Restored artifact snapshot embedded in the restore response so clients can
   * surface a session-level artifact entry before the replay renders. Omitted
   * when the session has no artifacts.
   */
  artifacts?: DaemonSessionArtifact[];
  /** True when response-mode history replay aborted after emitting a prefix. */
  partial?: true;
  /** Agent-provided replay failure detail when `partial` is true. */
  replayError?: string;
  /** Compacted events for all completed turns (O(turns) size). */
  compactedReplay?: BridgeEvent[];
  /** Bounded replay events for the current incomplete turn. */
  liveJournal?: BridgeEvent[];
  /** Bounded in-memory lifecycle supplement for a persisted replay page. */
  lifecycleReplay?: BridgeEvent[];
  /** The lifecycle supplement does not cover the complete retained history. */
  lifecycleReplayIncomplete?: boolean;
  /** True when persisted records exist before the returned replay page. */
  historyHasMore?: boolean;
  /**
   * Fallback pagination anchor: the oldest recordId in the last
   * persisted transcript page, read when the replay snapshot's
   * `history_truncated` marker carries none (live session whose
   * in-flight turn capped the journal
   * before any turn boundary). Clients use it as `beforeRecordId` when
   * no recordId is available in the retained window. Absent when no
   * anchor was needed or none could be read.
   */
  historyAnchorRecordId?: string;
  /** High-water mark event ID — client uses this as initial SSE cursor. */
  lastEventId?: number;
  /**
   * Epoch token of the session's event bus. Clients echo it (with
   * `lastEventId`) on SSE subscribe so a daemon restart between this
   * response and the subscribe is detected deterministically instead of
   * via the numeric heuristic.
   */
  eventEpoch?: string;
  /**
   * Publish-time summary/unverified-seed boundary in eventEpoch, captured
   * with a full in-memory load snapshot. A suffix starting after this ID
   * excludes those sources, but may still be partial, truncated or degraded.
   * Zero places the boundary before the first event; absence is not zero.
   * Omitted for summary reads and persisted-page refreshes.
   */
  replayProjectionWatermark?: number;
  /**
   * True when publication retention or compaction failed at some point, so
   * `compactedReplay`/`liveJournal` may silently miss events. Clients
   * should prefer the full transcript over this replay.
   */
  replayDegraded?: boolean;
}

export interface BridgeSessionTranscriptPageRequest {
  sessionId: string;
  cursor?: string;
  atRecordId?: string;
  snapshot?: string;
  beforeRecordId?: string;
  /** Internal newest-page read used to refresh an attached session's UI. */
  direction?: 'backward';
  limit?: number;
  /**
   * Flush the child recorder without reading or replaying transcript records.
   * Older children that do not recognize `flushOnly` ignore it and honor
   * `limit`/`direction`.
   */
  flushOnly?: boolean;
}

export interface BridgeSessionTranscriptPage {
  v: 1;
  sessionId: string;
  events: BridgeEvent[];
  nextCursor?: string;
  hasMore: boolean;
  startTime?: string;
  lastUpdated?: string;
  partial?: true;
  replayError?: string;
  targetRecordId?: string;
  hasOlder?: boolean;
}

export interface BridgeSessionTurnIndexPageRequest {
  sessionId: string;
  snapshot?: string;
  start?: number;
  limit?: number;
}

export interface BridgeSessionTurnIndexEntry {
  ordinal: number;
  turnId: string;
  kind: 'prompt' | 'realtime' | 'scheduled';
  promptId?: string;
  timestamp?: string;
  label: string;
  detail?: string;
}

export interface BridgeSessionTurnIndexPage {
  v: 1;
  sessionId: string;
  snapshot: string;
  totalTurns: number;
  start: number;
  turns: BridgeSessionTurnIndexEntry[];
  startTime?: string;
  lastUpdated?: string;
}

export interface BridgeBranchSessionRequest {
  name?: string;
  sourceType?: string;
  sourceId?: string;
  replayInheritedHistory?: boolean;
  atRecordId?: string;
  /** Daemon-internal target id used to prepare durable worktree metadata. */
  targetSessionId?: string;
  /** Persist the fork without restoring it inside the bridge. */
  persistOnly?: boolean;
}

export interface BridgeSessionExecutionSnapshot {
  workspaceCwd: string;
  effectiveCwd: string;
  worktree?: {
    slug: string;
    path: string;
    branch: string;
    baseCommit?: string;
    baseBranch?: string;
  };
  /** True when this session explicitly opted out of automatic memory (inherited by children). */
  automaticMemoryOptOut?: boolean;
}

export interface BridgePersistedBranchedSession {
  sourceWarnings?: string[];
  sessionId: string;
  displayName: string;
  forkedFrom: { sessionId: string; displayName: string };
}

export interface BridgeBranchedSession
  extends Omit<BridgeRestoredSession, 'displayName'>,
    BridgePersistedBranchedSession {}

export type BridgeBranchSessionResult =
  | BridgeBranchedSession
  | BridgePersistedBranchedSession;

export interface BridgeSideTaskSessionRequest {
  name?: string;
}

export interface BridgeSideTaskSession extends BridgeRestoredSession {
  sourceWarnings?: string[];
  displayName: string;
  parentSessionId: string;
}

export interface BridgeForkAgentResult {
  sessionId: string;
  description: string;
  launched: boolean;
}

export interface BridgeConversationDirectoryExpectation {
  canonicalSessionId: string;
  root: {
    canonicalPath: string;
    device: number;
    inode: number;
  };
  child: {
    name: string;
    canonicalPath: string;
    device: number;
    inode: number;
  };
}

export interface ChangeSessionCwdRequest {
  path: string;
  /**
   * Server-controlled containment roots. When present, the agent-side
   * sessionCd handler verifies (after its own realpath) that the
   * canonical target is under one of these roots. Only set by daemon-owned
   * relocation paths; direct user cd omits this field, preserving existing
   * behavior.
   */
  allowedRoots?: string[];
  /**
   * Private daemon capability for a Live conversation directory. The ACP
   * child validates the authenticated parent, private root, and direct child
   * before this may bypass the independent global folder-trust registry.
   */
  managedRelocation?: 'live-conversation';
  /**
   * Exact daemon-pinned identity for a standalone Conversations child.
   * The bridge forwards this proof verbatim; the ACP child validates it
   * before and after mutating the session Config.
   */
  conversationDirectoryExpectation?: BridgeConversationDirectoryExpectation;
  /**
   * Daemon-internal: the caller itself owns the reset-pending admission
   * barrier for this session (the worktree handoff arms it for the whole
   * transfer) and may relocate while it is armed. Only the handoff route
   * sets this; the user cd route constructs its request literally, so an
   * external client cannot inject the flag.
   */
  allowWhileResetPending?: boolean;
}

export interface ChangeSessionCwdResult {
  sessionId: string;
  previousCwd: string;
  newCwd: string;
  warnings: string[];
}

export type BridgeWorkspaceMemoryRememberContextMode = 'workspace' | 'clean';
export type BridgeWorkspaceMemoryRememberTargetScope = 'project' | 'user';
export type BridgeAutoMemoryTopic =
  | 'user'
  | 'feedback'
  | 'project'
  | 'reference';

export interface BridgeWorkspaceMemoryRememberRequest {
  content: string;
  contextMode: BridgeWorkspaceMemoryRememberContextMode;
  scope?: BridgeWorkspaceMemoryRememberTargetScope;
}

export interface BridgeWorkspaceMemoryRememberResult {
  summary?: string;
  filesTouched: string[];
  touchedScopes: Array<'user' | 'project'>;
}

export interface BridgeWorkspaceMemoryForgetRequest {
  query: string;
  scope?: BridgeWorkspaceMemoryRememberTargetScope;
}

export interface BridgeWorkspaceMemoryForgetMatch {
  topic: BridgeAutoMemoryTopic;
  summary: string;
  filePath: string;
}

export interface BridgeWorkspaceMemoryForgetResult {
  summary?: string;
  removedEntries: BridgeWorkspaceMemoryForgetMatch[];
  touchedTopics: BridgeAutoMemoryTopic[];
  touchedScopes: Array<'user' | 'project'>;
}

export interface BridgeWorkspaceMemoryDreamResult {
  summary?: string;
  touchedTopics: BridgeAutoMemoryTopic[];
  dedupedEntries: number;
}

/**
 * Wire-format mirror of `DaemonPendingInteraction*` in
 * `packages/sdk-typescript/src/daemon/types.ts`; keep fields synchronized.
 * Pending interaction details are exposed by live session status endpoints.
 */
export interface BridgePendingInteractionOption {
  optionId: string;
  label?: string;
  kind?: string;
}

export interface BridgePendingPermissionInteraction {
  requestId: string;
  kind: 'permission';
  createdAt: string;
  action: {
    type?: string;
    title?: string;
    content?: unknown;
    locations?: unknown;
    input?: unknown;
  };
  options: BridgePendingInteractionOption[];
}

export interface BridgePendingUserQuestion {
  /** Key to use in `PermissionResponse.answers` when voting. */
  answerKey: string;
  header?: string;
  question?: string;
  options?: Array<{
    label?: string;
    description?: string;
    recommended?: boolean;
  }>;
  multiSelect?: boolean;
  [key: string]: unknown;
}

export interface BridgePendingUserQuestionInteraction {
  requestId: string;
  kind: 'user_question';
  createdAt: string;
  title?: string;
  questions: BridgePendingUserQuestion[];
  options: BridgePendingInteractionOption[];
}

export interface BridgeIdleChannelCandidate {
  channelId: string;
  runtimeEpoch: number;
  lastUsedAt: number;
}

export interface BridgeRuntimeStopRequest {
  confirmInterruptions: true;
  expectedChannelId: string;
  expectedRuntimeEpoch: number;
  expectedStopToken: string;
  expectedSessionIds: string[];
}

export interface BridgeRuntimeStopSession {
  sessionId: string;
  displayName?: string;
  hasActivePrompt: boolean;
  queuedPrompts: number;
  isWaitingForPermission: boolean;
  isWaitingForUserQuestion: boolean;
  hasRunningBackgroundTasks?: boolean;
}

/** One live channel addressed by a workspace runtime stop. */
export interface BridgeRuntimeStopChannel {
  channelId: string;
  runtimeEpoch: number;
  executionEngine?: BridgeExecutionEngine;
}

export interface BridgeRuntimeStopResult {
  /** The first stopped channel: workspace control when it was live. */
  channelId: string;
  /** The newest epoch among the stopped channels. */
  runtimeEpoch: number;
  channels: BridgeRuntimeStopChannel[];
  stopToken: string;
  state: 'stopping' | 'stopped' | 'incomplete' | 'failed';
  stopped: boolean;
  released: boolean;
  affectedSessionIds: string[];
  closedSessionIds: string[];
  interruptedSessionIds: string[];
  remainingSessionIds: string[];
  error?: string;
}

/**
 * A stop confirmation must echo `stopToken`, `channelId`, `runtimeEpoch` and
 * the exact session IDs. Any channel started later raises `runtimeEpoch`, so a
 * confirmation never reaches a channel or session it did not preview.
 */
export interface BridgeRuntimeStopSnapshot {
  /** The first listed channel: workspace control when it is live. */
  channelId?: string;
  /** The newest epoch among the listed channels. */
  runtimeEpoch: number;
  /** Every live channel, workspace control first. */
  channels: BridgeRuntimeStopChannel[];
  stopToken: string;
  blockedReasons: string[];
  sessions: BridgeRuntimeStopSession[];
  lastStop?: BridgeRuntimeStopResult;
}

export interface BridgeWorkspaceRuntimeLifecycleSnapshot {
  /** Aggregate over every engine channel. */
  state: 'cold' | 'starting' | 'active' | 'idle' | 'stopping';
  /** Aggregate: some engine channel is live. */
  runtimeLive: boolean;
  /**
   * The workspace-control channel's own epoch while it is live; otherwise the
   * epoch source's current value.
   */
  runtimeEpoch: number;
  /** Aggregate over every engine channel. */
  activeWork: boolean;
  /**
   * Lifecycle of the Legacy channel, which serves workspace control
   * (workspace status and commands, MCP, Skills, preheat) on a paired Bridge.
   * Omitted when the Bridge has one channel: the aggregate fields describe it.
   */
  workspaceControl?: 'cold' | 'starting' | 'live' | 'stopping';
}

export type BridgePendingInteraction =
  | BridgePendingPermissionInteraction
  | BridgePendingUserQuestionInteraction;

/** Wire-format mirror of the SDK's `DaemonSessionSummary`; keep fields synchronized. */
export interface SessionRetryStatus {
  attempt: number;
  maxRetries: number;
  delayMs: number;
  retryAt: number;
  statusCode?: number;
  phase?: 'http' | 'rate_limit';
  errorMessage?: string;
}

export interface BridgeSessionSummary {
  sessionId: string;
  workspaceCwd: string;
  createdAt: string;
  updatedAt?: string;
  /** Latest logical turn start, independent of output and maintenance writes. */
  recencyAt?: string;
  /** Recorded ISO time of the latest real user input on the active main branch.
   * Absent when unavailable; never substitute createdAt or updatedAt. */
  lastUserPromptAt?: string;
  displayName?: string;
  titleSource?: 'manual' | 'auto';
  /** Id of the session that spawned this one (via `create_sub_session`), or
   * absent for a top-level session. Lets a UI link a sub-session back to its
   * parent. Immutable — set when the session is created. */
  parentSessionId?: string;
  /** Immutable creator attribution, absent on legacy/unattributed sessions. */
  sourceType?: string;
  /** Optional source-specific identifier paired with `sourceType`. */
  sourceId?: string;
  /** List-only hint for bound controllers still awaiting their first run. */
  scheduledTaskPending?: boolean;
  clientCount: number;
  hasActivePrompt: boolean;
  /** Prompts admitted but not yet finished (running + queued). Flips
   * synchronously at admission, before promptActive — covers the
   * attachment-resolution window hasActivePrompt alone misses. */
  pendingPromptCount?: number;
  /** Per-session active-work observation. `idle` is emitted only from a
   * fresh snapshot that covers every negotiated hold category. */
  activeWorkState?: 'active' | 'idle' | 'unknown' | 'unsupported';
  backgroundTurn?: BackgroundNotificationTurn;
  hasRunningBackgroundTasks?: boolean;
  /** True while a non-question permission request awaits a response. */
  isWaitingForPermission?: boolean;
  /** True while an ask_user_question request awaits a response. */
  isWaitingForUserQuestion?: boolean;
  /** Number of permission or user-question interactions awaiting a response. */
  pendingInteractionCount?: number;
  /** True when the most recently completed turn failed. */
  hasTurnError?: boolean;
  /**
   * Persisted prompt-ledger evidence that the session's latest prompt was cut
   * off mid-flight; a list-surface hint that opening the session can offer
   * "Continue execution". Absent without ledger evidence; never `false`.
   */
  needsContinuation?: boolean;
  /** Present for live sessions in status and workspace-list responses. */
  turnError?: {
    message: string;
    code?: string;
    errorKind?: string;
  };
  /** Live model-retry backoff state; absent outside an active retry wait. */
  retryStatus?: SessionRetryStatus;
  /**
   * Pending approvals/questions that can be resolved through the vote API.
   * Present for live sessions in status and workspace-list responses.
   */
  pendingInteractions?: BridgePendingInteraction[];
  isArchived?: boolean;
  /** ISO 8601 timestamp when the session was archived; absent for active or pre-upgrade legacy archives. */
  archivedAt?: string;
  isPinned?: boolean;
  pinnedAt?: string;
  groupId?: string | null;
  /** Quick color grouping tag; mutually exclusive with `groupId` in the UI. */
  color?: SessionGroupPresetColor | null;
  /** Present when the session was created with worktree isolation. */
  worktree?: {
    slug: string;
    path: string;
    branch: string;
    baseCommit?: string;
    baseBranch?: string;
    dependsOnSessionIds?: readonly string[];
    worktreeRemoved?: { archiveKey: string };
    canRestore?: boolean;
  };
  /**
   * Read-only stack metadata: the sessions this one builds on, lifted from
   * the worktree binding so a list surface does not have to reach into it.
   * Absent when the session declares no dependencies. Never orders execution.
   */
  dependsOnSessionIds?: readonly string[];
  /** Present when the session was created with a new branch. */
  branch?: { name: string; baseBranch: string; baseCommit?: string };
  /**
   * The HEAD captured at creation for a plain session (no branch/worktree
   * meta) — its immutable start commit for the change overview's commit
   * fallback. Branch/worktree sessions carry it on their meta instead.
   */
  baseCommit?: string;
  /**
   * GitHub PRs bound to the session, in binding order (last = latest). A
   * session can produce several PRs (stacked or follow-up work).
   */
  prs?: SessionPrInfo[];
  /**
   * Session artifact count, present when non-zero. Live entries carry the
   * live public count; there, absent means ZERO — the in-memory store is
   * authoritative, and the list merge drops a stale sidecar-derived count
   * when the live entry omits the field — EXCEPT while
   * `artifactCountPending` is true (see there). Persisted summaries are
   * enriched best-effort from the artifact summary sidecar with the
   * restorable count; there, absent means unknown (no sidecar / older
   * daemon), not zero.
   */
  artifactCount?: number;
  /**
   * True while the session's artifact restore is still in flight: the
   * entry is live, but its store is not hydrated yet, so `artifactCount`
   * is omitted and MUST NOT be read as zero. The list merge keeps the
   * sidecar-enriched count for such rows. Absent once the restore settles.
   */
  artifactCountPending?: boolean;
  /**
   * List-facing projection of the session's Goal, read from the goal
   * sidecar on disk — present for unloaded and archived sessions too,
   * unlike the live-only Goals listing. Absent when the session has no
   * goal (or none journaled yet).
   */
  goal?: BridgeSessionGoalInfo;
}

/**
 * The goal sidecar's wire projection: identity + lifecycle state, no
 * budgets or spend (the Goals page remains the detail surface).
 */
export interface BridgeSessionGoalInfo {
  status: GoalStatus;
  objective: string;
  /** ISO time of the goal's last transition. */
  updatedAt: string;
}

/** Original event-bus cursor captured when a prompt id was first admitted. */
export interface BridgePromptAdmissionWatermark {
  lastEventId: number;
  eventEpoch: string;
}

/**
 * In-memory equality token for daemon-observed session-catalog changes.
 * `generation` is unique to a bridge instance; `revision` increases
 * monotonically within it. The only supported operation is equality over
 * the whole pair — no revision arithmetic, no cross-generation comparison,
 * and conservative extra increments are allowed.
 */
export interface BridgeSessionCatalogVersion {
  readonly generation: string;
  readonly revision: number;
}

/**
 * In-memory equality token for live workspace session-list summaries.
 * Unlike {@link BridgeSessionCatalogVersion}, `revision` advances on EVERY
 * change that can alter `listWorkspaceSessions(workspaceCwd)` output —
 * including volatile runtime fields (`hasActivePrompt`, `pendingInteractions`,
 * `activeWorkState`, `clientCount`, `retryStatus`, `turnError`, `artifactCount`,
 * etc.) and wall-clock `activeWorkState` freshness expiry.
 */
export interface BridgeLiveSessionSummaryVersion {
  readonly generation: string;
  readonly revision: number;
  readonly workspaceMatched: boolean;
}

/**
 * A session's live canonical Goal state, as reported by the `qwen --acp`
 * child. `active` remains as a compatibility projection for existing hosts.
 */
export interface BridgeSessionGoal {
  snapshot: GoalSnapshotV2;
  active: {
    condition: string;
    /** Canonical Goal turns completed so far. */
    iterations: number;
    setAt: number;
    /** Why the Goal last stopped, or the verifier's most recent reason. */
    lastReason?: string;
  } | null;
}

export interface SessionPrCommentActivityInfo {
  id: string;
  createdAt: string;
  author?: string;
  excerpt?: string;
}

export interface SessionPrUnresolvedReviewThreadAuthorInfo {
  author: string;
  count: number;
}

export type SessionPrVerificationStatusInfo =
  | 'running'
  | 'passed'
  | 'passed_with_findings'
  | 'failed'
  | 'inconclusive'
  | 'incomplete';

export type SessionPrVerificationReasonInfo =
  | 'merge_ready'
  | 'findings'
  | 'blocked'
  | 'flaky'
  | 'build_failed'
  | 'cancelled'
  | 'timeout'
  | 'infra_error'
  | 'skipped'
  | 'unavailable'
  | 'inconclusive';

export interface SessionPrVerificationInfo {
  status: SessionPrVerificationStatusInfo;
  reason?: SessionPrVerificationReasonInfo;
  headSha?: string;
  assertionsPassed?: number;
  assertionsFailed?: number;
  assertionsTotal?: number;
  updatedAt: string;
  commentId?: string;
}

export type SessionPrReviewDecisionInfo =
  | 'approved'
  | 'changes_requested'
  | 'review_required';

export type SessionPrMergeStateStatusInfo =
  | 'behind'
  | 'blocked'
  | 'clean'
  | 'dirty'
  | 'draft'
  | 'has_hooks'
  | 'unknown'
  | 'unstable';

export interface SessionPrActivityInfo {
  observedAt: string;
  commentsObservedAt?: string;
  headSha?: string;
  isDraft?: boolean;
  mergeable?: 'mergeable' | 'conflicting' | 'unknown';
  mergeStateStatus?: SessionPrMergeStateStatusInfo;
  checks?: 'none' | 'passing' | 'failing' | 'pending';
  failingChecks?: string[];
  failingChecksTotal?: number;
  pendingChecks?: string[];
  pendingChecksTotal?: number;
  reviewDecision?: SessionPrReviewDecisionInfo;
  approvedBy?: string[];
  approvedByTotal?: number;
  changesRequestedBy?: string[];
  changesRequestedByTotal?: number;
  latestComment?: SessionPrCommentActivityInfo;
  verification?: SessionPrVerificationInfo;
  unresolvedReviewThreads?: number;
  unresolvedReviewThreadsTruncated?: true;
  unresolvedReviewThreadAuthors?: SessionPrUnresolvedReviewThreadAuthorInfo[];
  unresolvedReviewThreadAuthorsTotal?: number;
}

export interface SessionPrInfo {
  number: number;
  url: string;
  /** Snapshot of the PR's state at last bind/refresh; optional. */
  state?: 'open' | 'merged' | 'closed';
  /** Daemon-derived GitHub activity; absent until a full view succeeds. */
  activity?: SessionPrActivityInfo;
  /**
   * Binding provenance: `create`/`worktree` are the session's own delivery
   * units; `review` is a PR merely mentioned in a review/verify command and is
   * not this session's work. Absent on bindings persisted before provenance.
   */
  source?: 'create' | 'worktree' | 'review';
  /**
   * The job this session does for the PR (role-aware bound delivery);
   * assigned by the command-position backfill or the metadata route.
   * Absent means untyped.
   */
  role?: 'review' | 'verify' | 'fix';
  /** Issues the PR closes, snapshotted by the daemon refresh; optional. */
  issues?: SessionPrIssueInfo[];
  /** Head branch name of the PR, derived by daemon refresh; optional. */
  headRefName?: string;
  /** Target base branch name of the PR, derived by daemon refresh; optional. */
  baseRefName?: string;
}

export interface SessionPrIssueInfo {
  number: number;
  url: string;
  state?: 'open' | 'completed' | 'not_planned';
}

export interface SessionPrUnbindTarget {
  number: number;
  url?: string;
}

export interface SessionMetadataUpdate {
  displayName?: string;
  titleSource?: 'manual' | 'auto';
  /**
   * Persist a folded first auto title through the initial-title path
   * (recordInitialTitle, notify=false) so it does not re-broadcast a second
   * metadata event after the synchronous update.
   */
  initialTitle?: boolean;
  /** Observations are daemon-derived, never client-bound — input omits them. */
  pr?: Omit<SessionPrInfo, 'issues' | 'activity'>;
  /** Remove an existing PR binding from the session. Mutually exclusive with `pr`. */
  unbindPr?: SessionPrUnbindTarget;
  /** Full binding list after the update (return value only; ignored on input). */
  prs?: SessionPrInfo[];
  /** Removed PR binding when `unbindPr` matched a live entry (return value only). */
  unboundPr?: SessionPrInfo;
}

export type {
  SessionRetirementIdentity,
  SessionRetirementReceipt,
} from './session/session-retirement.js';
import type {
  SessionRetirementIdentity,
  SessionRetirementReceipt,
} from './session/session-retirement.js';

export interface CloseSessionOpts {
  cause?: 'workspace_runtime_stop';
  /** Explicit client close cancels active work as user intent. */
  cancelReason?: 'user';
  /**
   * Attempt to close without interrupting known active work. A negotiated
   * child confirms atomically; refusal, uncertainty, or unsafe local state
   * leaves the session live.
   */
  closeIfUnheld?: boolean;
  /** Refuse the close unless the owning runtime confirms the session is idle. */
  requireIdle?: boolean;
  /** Override the default `'client_close'` reason in the `session_closed` event. */
  reason?: string;
  /**
   * Require pending recorder writes to flush successfully. All closes await
   * the ACP child acknowledgement and may cancel in-flight turns even when
   * the close attempt ultimately fails.
   */
  requireAgentClose?: boolean;
  /**
   * Require a durable close acknowledgement before deleting session data.
   * A timed-out caller leaves the close running on its original channel.
   */
  forDeletion?: boolean;
  /**
   * Bound the agent-close round trip. The close notification is otherwise
   * unbounded (it only loses to transport close), which is correct for an
   * ordinary close but not when the caller already has reason to believe the
   * child cannot answer. A timeout lands in the same unknown-outcome recovery
   * as any other non-definitive failure. For deletion, it bounds the caller's
   * wait while the pending close continues.
   */
  agentCloseTimeoutMs?: number;
}

export interface BridgeClientRequestContext {
  /** Daemon-issued client id echoed through the HTTP transport header. */
  clientId?: string;
  /**
   * Caller-generated shell execution id for correlating a direct shell request
   * with its event stream. Transport routes validate its shape before setting.
   */
  shellExecutionId?: string;
  /** Internal permission cleanup, not a user decline. Never read from wire input. */
  abandonedPermission?: true;
  /** Set only by the authenticated local Desktop HTTP admission path. */
  localDesktopRequest?: true;
  /**
   * `true` when the request arrived from a loopback peer (kernel-stamped
   * `req.socket.remoteAddress` ∈ {`127.0.0.1`, `::1`, `::ffff:127.0.0.1`}).
   * Populated by permission-vote routes for the `local-only` mediation
   * policy; other routes leave this undefined.
   *
   * **Security**: this is NOT computed from `X-Forwarded-For` or any
   * other forwardable HTTP header — those are forgeable. Callers that
   * reverse-proxy `qwen serve` should not rely on `local-only` (use a
   * dedicated daemon or `designated` policy instead).
   */
  fromLoopback?: boolean;
  /**
   * Caller-generated correlation id for non-blocking prompt mode.
   * When present, the bridge stamps turn-scoped event envelopes with this id.
   * The legacy `turn_complete.data.promptId` / `turn_error.data.promptId`
   * fields remain populated so the SDK's `prompt()` can match the terminal
   * SSE event to the pending HTTP 202 request.
   */
  promptId?: string;
  /**
   * Set at a client-facing prompt admission boundary, and by a sub-session
   * launch that names its sending session.
   */
  userPrompt?: true;
  /** The session that sent this prompt from another session. */
  promptSource?: { sessionId: string; workspaceCwd: string };
  /**
   * Internal originator for a daemon-owned mid-turn message promoted into the
   * normal prompt FIFO. It was authenticated when the message was enqueued, so
   * promotion may still deliver it after that client detaches; turn capabilities
   * that require a live client must re-check attachment. Transport routes never
   * populate this field from request input.
   */
  promotedMidTurn?: { originatorClientId?: string };
  /**
   * Internal synchronous admission signal. The bridge invokes it only after
   * the prompt owns a pending-queue slot. Transport routes never populate it
   * from request input.
   */
  onPromptAdmitted?: () => void;
  /** Internal cancellation while a guarded prompt waits for its ACP write. */
  dispatchSignal?: AbortSignal;
  /**
   * For continuation requests, resolve accepted only after the first dispatch
   * fence succeeds and the ACP write begins. Do not wait for the turn to finish.
   */
  requireDispatchAck?: boolean;
  /** Internal signal when the prompt write begins and may reach the ACP child. */
  onPromptWriteStarted?: () => void;
  /** Internal signal after the bridge writes the queued prompt to ACP. */
  onPromptDispatched?: () => void;
  /** Internal authorization check when dequeuing a prompt and before its ACP write. */
  assertCanDispatch?: () => void;
  /**
   * Internal authorization check after the agent classifies a continuation
   * and before the bridge admits its turn. HTTP routes never receive it as
   * request input; an old workspace generation may throw to refuse the turn.
   */
  assertCanContinue?: () => void;
  /**
   * If supplied, admit only this actual interruption classification, not a
   * stale classification previously read by a recovery-listing caller.
   */
  expectedInterruption?: 'interrupted_prompt' | 'interrupted_turn';
  /** Approval mode required for the delegated turn. */
  expectedApprovalMode?: ApprovalMode;
  /** The live mode before the switch. Older children still enforce expectedApprovalMode. */
  approvalModeBeforeStart?: ApprovalMode;
  /**
   * Internal model input that replaces the public prompt only inside the
   * trusted ACP child. The bridge still echoes and persists `PromptRequest`
   * unchanged. HTTP routes never populate this from request input.
   */
  modelPrompt?: string;
  /** Server-owned child reservation, never taken from prompt metadata. */
  turnSkillLease?: string;
  /** Original text explicitly declared by a supported submission producer. */
  submittedPrompt?: string;
  /** User-facing projection supplied by an authenticated channel worker. */
  promptDisplayText?: string;
  /**
   * Trusted channel-turn classification injected by the daemon prompt route
   * after validating the channel-worker prompt authorization. Never
   * populated from caller-controlled ACP metadata: `sendPrompt` strips the
   * wire key from untrusted callers and re-injects it only from this flag.
   */
  channelPrompt?: boolean;
  channelWorkflowOrigin?: ChannelWorkflowOrigin;
  /** Trusted Channel delivery correlation injected by the daemon prompt
   * route. Never populated from caller-controlled ACP metadata. */
  channelDelivery?: {
    deliveryId: string;
    target: {
      channelName: string;
      type: 'user' | 'chat';
      id: string;
    };
  };
  /**
   * Internal: set ONLY by `continueSession` to re-arm the continuation meta
   * key that `sendPrompt` strips from untrusted callers. HTTP routes never
   * populate this from request input, so an external caller cannot use it to
   * smuggle a continuation through the prompt path.
   */
  continue?: boolean;
  /** Explicit confirmation to resume a legacy cancellation of unknown intent. */
  confirmCancellation?: string;
  /**
   * Internal recovery identity accepted only by the Hosted Harness private
   * continuation route. The ACP child verifies it against the current durable
   * `results_ready` checkpoint before the bridge admits a model continuation.
   */
  managedRuntimeContinuation?: {
    checkpointId: string;
    activationId: string;
  };
  /**
   * Internal: set ONLY after load/resume when the child hinted that a trailing
   * ask_user_question should be re-hung. HTTP routes never populate this from
   * request input.
   */
  restoreAskUserQuestion?: boolean;
  /**
   * Absolute wallclock budget (ms) for this prompt, measured from admission
   * (the 202 semantic point) and covering queue wait. When exceeded, the
   * bridge publishes a `turn_error{code:'prompt_deadline_exceeded'}` terminal,
   * releases the FIFO, and best-effort cancels the agent. Populated by the
   * REST prompt route from `resolvePromptDeadlineMs(serverMs, requestMs)`.
   */
  deadlineMs?: number;
}

export const TURN_SKILL_LEASE_META_KEY = 'qwen.daemon.turnSkillLease';
export const SESSION_RETIREMENT_RECEIPT_META_KEY =
  'qwen.dev/sessionRetirementReceipt';
export const TURN_SKILL_LEASE_METHOD = 'qwen/control/session/turnSkillLease';
export const DAEMON_MODEL_PROMPT_META_KEY = 'qwen.daemon.modelPrompt';
export const DAEMON_EXPECTED_APPROVAL_MODE_META_KEY =
  'qwen.daemon.expectedApprovalMode';
export const DAEMON_APPROVAL_MODE_BEFORE_START_META_KEY =
  'qwen.daemon.approvalModeBeforeStart';
export const DAEMON_RESTORE_ASK_USER_QUESTION_META_KEY =
  'qwen.daemon.restoreAskUserQuestion';
export const DAEMON_RESTORE_MANAGED_APPROVAL_META_KEY =
  'qwen.daemon.restoreManagedApproval';
export const DAEMON_MANAGED_RUNTIME_RECOVERY_META_KEY =
  'qwen.daemon.managedRuntimeRecovery';
/**
 * Response `_meta` key on `session/request_permission` cancellations telling
 * the child WHY the bridge resolved a cancel (`timeout` / `agent_cancelled`
 * / `session_closed`). The ACP wire frame itself only carries
 * `{outcome:'cancelled'}`; the child uses this to avoid persisting a
 * fabricated "canceled by the user" tool result when an unattended restore
 * prompt's permission wait timed out or the session closed.
 */
export const DAEMON_PERMISSION_CANCEL_REASON_META_KEY =
  'qwen.daemon.permissionCancelReason';

export const DESKTOP_PROJECT_CAPABILITY = 'qwen.desktopProject';
export const CREATE_PROJECT_TOOL_NAME = 'create_project';
export const DESKTOP_PROJECT_RESULT_META_KEY = 'qwen.desktopProjectResult';

export interface DesktopProjectRequest {
  kind: 'empty' | 'existing';
  path: string;
  name?: string;
}

export type DesktopProjectResult =
  | { cwd: string; displayName?: string }
  | { error: string };
/**
 * Request `_meta` key on the child-bound `session/load` / `session/resume`
 * telling the child NOT to emit the restore hint and NOT to skip finalizing
 * the trailing ask_user_question during replay. The daemon sets it when it
 * already knows it will decline the re-hang (no attached client, fork
 * restore) — keeping the replay skip and the re-hang decision in lockstep.
 */
export const DAEMON_SUPPRESS_RESTORE_ASK_USER_QUESTION_META_KEY =
  'qwen.daemon.suppressRestoreAskUserQuestion';
export const DAEMON_SUPPRESS_WORKTREE_CONTEXT_RESTORE_META_KEY =
  'qwen.daemon.suppressWorktreeContextRestore';
export const DAEMON_DEFER_AUTOMATIC_WORK_UNTIL_CWD_RESTORE_META_KEY =
  'qwen.daemon.deferAutomaticWorkUntilCwdRestore';
export const DAEMON_PASSIVE_MANAGED_RUNTIME_RECOVERY_META_KEY =
  'qwen.daemon.passiveManagedRuntimeRecovery';
export const DAEMON_ATTACHMENT_REFERENCES_META_KEY =
  'qwen.daemon.attachmentReferences';
export const DAEMON_ATTACHMENT_CONTEXT_META_KEY =
  'qwen.daemon.attachmentContext';
export const DAEMON_ATTACHMENT_PATH_META_KEY = 'qwen.daemon.attachmentPath';
export const MAX_TRUSTED_MODEL_PROMPT_CHARS = 64 * 1024;

export function isValidTrustedModelPrompt(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= MAX_TRUSTED_MODEL_PROMPT_CHARS
  );
}

export const DAEMON_CHANNEL_DELIVERY_META_KEY = 'qwen.daemon.channelDelivery';
export const SUBMITTED_PROMPT_META_KEY = 'qwen.submittedPrompt';
export const DAEMON_SUBMITTED_PROMPT_META_KEY = 'qwen.daemon.submittedPrompt';
export const DAEMON_USER_PROMPT_META_KEY = 'qwen.daemon.userPrompt';
export const DAEMON_PROMPT_SOURCE_META_KEY = 'qwen.daemon.promptSource';
export const DAEMON_PROMPT_DISPLAY_TEXT_META_KEY =
  'qwen.daemon.promptDisplayText';
export const IMAGE_ONLY_PROMPT_TEXT = '[image]';
// Bare (unprefixed) key by contract: the SDK wire type
// (`sdk-typescript/src/daemon/ui/types.ts`) and already-written transcripts
// pin the value, so it must stay `inputAnnotations`.
export const DAEMON_INPUT_ANNOTATIONS_META_KEY = 'inputAnnotations';
// Wire twins of channel-base's keys of the same names; the packages have no
// dependency path between them, so a cross-package test
// (`channel-prompt-wire-key.test.ts`) pins all three values.
export const CHANNEL_PROMPT_META_KEY = 'qwen.channel.prompt';
export const CHANNEL_OUTPUT_MODE_META_KEY = 'qwen.channel.outputMode';
export const CHANNEL_WORKFLOW_ORIGIN_META_KEY = 'qwen.channel.workflowOrigin';

/**
 * Returned from `recordHeartbeat`. `lastSeenAt` is the server-side
 * `Date.now()` epoch (ms) the bridge stored for this session/client
 * pair. `clientId` is echoed only when the caller provided a trusted
 * one through `X-Qwen-Client-Id`; anonymous heartbeats omit it but
 * still bump the per-session timestamp.
 */
export interface BridgeHeartbeatResult {
  sessionId: string;
  clientId?: string;
  lastSeenAt: number;
}

/**
 * Read-only snapshot of last-seen timestamps the bridge has recorded for
 * a session. `sessionLastSeenAt` is the most recent heartbeat across any
 * client (anonymous or identified). `clientLastSeenAt` maps each
 * registered `clientId` to its own last heartbeat. Returned by
 * `getHeartbeatState` for in-process diagnostics.
 */
export interface BridgeHeartbeatState {
  sessionLastSeenAt?: number;
  clientLastSeenAt: ReadonlyMap<string, number>;
}

/**
 * ACP ext-method the spawned `qwen --acp` child calls between tool batches to
 * pull user messages the browser queued mid-turn. The child-side caller
 * (`cli/src/acp-integration/session/Session.ts`) and the daemon-side answerer
 * (`bridgeClient.ts`) both import THIS single definition, so a rename can't
 * silently desync them into a runtime `-32601 methodNotFound` (which would
 * latch the drain off for the session). The desktop ACP client answers the same
 * method from its own in-memory queue; in `qwen serve` the daemon answers it
 * from `SessionEntry.midTurnMessageQueue`. Responses may also carry
 * `hasQueuedPrompt` so an armed daemon Todo guard yields to complete FIFO
 * prompts; older clients can omit it.
 */
export const MID_TURN_QUEUE_DRAIN_METHOD = 'craft/drainMidTurnQueue';
// A drain with `userInputOnly: true` (sent for send-now) takes only messages
// that are not queue-only; hosts that ignore the flag drain everything.

/**
 * Parent-to-agent request asking the agent to deliver the session's queued
 * mid-turn messages now (`{ sessionId }`), sent when the user chooses to send
 * them now. An agent streaming a model response may drain the queue at once
 * and cut that response short, so the messages reach the model now instead of
 * after the response and its tool batch. Advisory only: agents that do not
 * know the method answer `-32601`, and the queue is still drained at the next
 * tool boundary.
 */
export const MID_TURN_SEND_NOW_METHOD = 'craft/midTurnSendNow';

/** Child-to-host wait for the prompt FIFO to settle after a Send now handoff. */
export const MID_TURN_GOAL_HANDOFF_METHOD = 'craft/waitForGoalHandoff';

/**
 * Cap on each per-session mid-turn reconciliation ring.
 */
export const MID_TURN_RECONCILIATION_RING_SIZE = 200;

/**
 * Child-to-parent request that atomically assigns the next Todo Stop Guard
 * model send to the current daemon FIFO owner. `promptId`, when present, is
 * the trusted bridge invocation id or admitted background execution id,
 * rather than the provider-facing prompt id.
 */
export const TODO_STOP_GUARD_CONTINUATION_CLAIM_METHOD =
  'craft/claimTodoStopGuardContinuation';

export interface TodoStopGuardContinuationClaimRequest {
  sessionId: string;
  promptId?: string;
}

export interface TodoStopGuardContinuationClaimResponse {
  claimed: boolean;
  hasQueuedPrompt: boolean;
}

/**
 * Parent-to-agent request reporting that the daemon FIFO no longer contains the
 * complete prompt an active Todo Stop Guard yielded to. The child clears the
 * old guard instead of letting background work revive it or leaving unrelated
 * automatic turns blocked forever.
 */
export const TODO_STOP_GUARD_QUEUE_RELEASE_METHOD =
  'craft/todoStopGuardQueueReleased';

export interface TodoStopGuardQueueReleasedRequest {
  sessionId: string;
  promptId: string;
}

/** Parent-to-agent request that acknowledges prompt cancellation handling. */
export const PROMPT_CANCEL_METHOD = 'craft/cancelPendingPrompt';
export const PROMPT_CANCEL_REASON_META_KEY = 'qwen.cancelReason';
export const USER_CANCEL_ABORT_REASON = 'qwen:user-cancel';
export const INTERRUPTED_PROMPT_ABORT_REASON = 'qwen:prompt-interrupted';

export function getPromptCancelAbortReason(meta: unknown): string {
  if (
    typeof meta !== 'object' ||
    meta === null ||
    !(PROMPT_CANCEL_REASON_META_KEY in meta)
  ) {
    return USER_CANCEL_ABORT_REASON;
  }
  return meta[PROMPT_CANCEL_REASON_META_KEY] === 'user'
    ? USER_CANCEL_ABORT_REASON
    : INTERRUPTED_PROMPT_ABORT_REASON;
}

/**
 * Reverse tool channel marker (issue #5626, Phase 2). The parent serve process
 * stamps this boolean on a client-hosted (extension) MCP server's
 * runtime-MCP-add config. The `qwen --acp` child reads it in its
 * `workspaceMcpRuntimeAdd` handler to (1) KEEP `type: 'sdk'` instead of
 * stripping it and (2) let the session `McpClientManager` bind that server's
 * `sendSdkMcpMessage` to the `qwen/control/client_mcp/message` ext-method.
 * Defined here — the single contract package both the parent provider
 * (`serve/src/acp-http`) and the child handler (`cli/src/acp-integration`)
 * import — so a rename can't silently break the handshake.
 */
export const CLIENT_MCP_OVER_WS_CONFIG_FLAG = '__clientMcpOverWs';

/**
 * Typed carrier for the reverse tool channel's runtime-MCP-add config: the
 * plain `Record<string, unknown>` shape `addRuntimeMcpServer` accepts, plus the
 * optional {@link CLIENT_MCP_OVER_WS_CONFIG_FLAG} marker declared as a real
 * (boolean) property. Lets the parent provider stamp the flag and the child
 * handler read it through one shared, type-checked shape instead of an untyped
 * string-keyed access on a bare `Record`.
 */
export type ClientMcpOverWsRuntimeConfig = Record<string, unknown> & {
  [CLIENT_MCP_OVER_WS_CONFIG_FLAG]?: boolean;
};

/** One daemon-owned, session-global queued mid-turn message. */
export interface MidTurnQueueEntry {
  eventDetailMode?: LiveReplayMode;
  messageId: string;
  text: string;
  /**
   * Image content blocks attached to the message. The drain
   * combines them with `text` into structured `items` for the ACP child;
   * the promotion path sends them alongside the text block.
   */
  content?: BridgePromptContentBlock[];
  originatorClientId?: string;
  queueOnly?: boolean;
  onSettledWithoutDrain?: () => void;
}

/**
 * Reconciliation snapshot returned by `getMidTurnMessages`. `messages` is the
 * current queue content plus bounded rings for messages drained into the
 * running turn and messages promoted into the normal pending-prompt FIFO.
 */
export interface BridgeMidTurnMessagesSnapshot {
  messages: Array<Pick<MidTurnQueueEntry, 'messageId' | 'text' | 'content'>>;
  settledMessageIds: string[];
  promotedMessageIds: string[];
}

/**
 * Internal record for a prompt accepted into the per-session FIFO queue.
 * Lives on `SessionEntry.pendingPromptList` so the daemon can report
 * pending prompts and let callers remove specific items. The
 * `abortController` is wired to the caller's signal (if any) so
 * `removePendingPrompt` can cancel a queued-but-not-yet-started prompt.
 */
export interface PendingPromptEntry {
  eventDetailMode?: LiveReplayMode;
  promptId: string;
  queuedAt: number;
  startedAt?: number;
  originatorClientId?: string;
  promotedMidTurn?: true;
  text: string;
  /**
   * Image content blocks attached to this prompt. Used by
   * `getPendingPrompts` so a refreshed client can restore the full payload
   * (text + images) instead of just the text.
   */
  content?: BridgePromptContentBlock[];
  abortController: AbortController;
  state: 'queued' | 'running';
  /**
   * Exactly-once latch for the prompt's formal terminal event
   * (`turn_complete` / `turn_error`). Set by `publishPromptTerminal`;
   * later publish attempts for the same prompt are suppressed.
   */
  terminalPublished?: boolean;
  /** Cancellation handshake; duplicate callers await rather than resend it. */
  cancelForwardInitial?: Promise<void>;
  cancelForwardReason?: 'user' | 'interrupted';
  /**
   * Set when an explicit user cancel lands on an already-aborted prompt
   * before dispatch; the immutable abort reason then still names the first
   * cancel, so the post-dispatch forward reads this instead.
   */
  userCancelRequested?: true;
  /** Full cancellation handshake, used to fence the next FIFO dispatch. */
  cancelForwardDrain?: Promise<void>;
  /** Releases the cancellation fence when the prompt deadline expires. */
  cancelForwardDeadline?: Promise<void>;
  /** True after the prompt request has been handed to the ACP connection. */
  dispatched?: boolean;
  /**
   * Set when `removePendingPrompt` cancels a RUNNING prompt. The entry
   * stays on `pendingPromptList` (hidden from `getPendingPrompts`) until
   * the prompt settles, so the teardown flush can still publish its
   * terminal if the session closes before the agent cooperates.
   */
  removed?: boolean;
}

/**
 * Public projection of `PendingPromptEntry` returned by
 * `getPendingPrompts` and the HTTP API. Omits the internal
 * `abortController` and raw prompt content blocks.
 */
export interface PendingPromptSummary {
  promptId: string;
  text: string;
  /**
   * Image content blocks attached to this prompt, so a
   * refreshed client can restore the full payload (text + images) instead
   * of just the text.
   */
  content?: BridgePromptContentBlock[];
  queuedAt: number;
  state: 'queued' | 'running';
  originatorClientId?: string;
}

export interface BridgeTurnStatus {
  sessionId: string;
  state: 'idle' | 'queued' | 'running' | 'completed' | 'cancelled' | 'error';
  promptId?: string;
  promptText?: string;
  promptTextTruncated?: boolean;
  queuedAt?: number;
  startedAt?: number;
  endedAt?: number;
  stopReason?: string;
  error?: TurnResultErrorPayload;
  resultText?: string;
  resultTruncated?: boolean;
  resultCode?: TurnResultCode;
  originatorClientId?: string;
}

export type BridgeSessionTitleSuggestionReason =
  | 'empty_history'
  | 'no_model'
  | 'no_client'
  | 'empty_result'
  | 'aborted'
  | 'rate_limited'
  | 'auth_error'
  | 'network_error'
  | 'timeout'
  | 'invalid_response'
  | 'model_error'
  | 'transcript_too_large';

export interface BridgeSuggestSessionTitleOptions {
  /** Authoritative archive state resolved for a cold/persisted session. */
  archiveState?: 'active' | 'archived';
  /** Underlying storage session id when standalone storage differs. */
  storageSessionId?: string;
  /** Caller cancellation signal (e.g. HTTP client disconnect). */
  signal?: AbortSignal;
}

export interface BridgeSessionRecapResult {
  sessionId: string;
  recap: string | null;
  outcome?:
    | 'success'
    | 'insufficient_context'
    | 'model_unavailable'
    | 'generation_failed'
    | 'cancelled';
  contentVersion?: string;
}

export interface BridgeSessionTitleSuggestionResult {
  sessionId: string;
  title: string | null;
  reason?: BridgeSessionTitleSuggestionReason;
}

/** A per-turn satisfied/not-satisfied mark bound for telemetry. */
export interface BridgeSessionFeedbackRequest {
  /** The turn's admitted prompt id — the daemon's per-turn identity. */
  promptId: string;
  rating: 'up' | 'down';
}

export interface BridgeSessionFeedbackResult {
  /**
   * False when the session workspace's `ui.enableUserFeedback` setting
   * suppresses collection; true once the event reached `logUserFeedback`.
   */
  recorded: boolean;
}

export interface BridgeDaemonStatusLimits {
  maxSessions: number | null;
  maxPendingPromptsPerSession: number | null;
  eventRingSize: number;
  eventRingMaxBytes: number;
  compactedReplayMaxBytes: number;
  /**
   * Per-session BASELINE journal caps. A session's effective caps can be
   * higher mid-turn under adaptive growth — see
   * `BridgeDaemonSessionDiagnostic.maxJournalEvents` /
   * `maxJournalBytes` and `journalGrowth` below.
   */
  maxJournalEvents: number;
  maxJournalBytes: number;
  /**
   * Adaptive live-journal growth configuration, or `null` when growth is
   * disabled (fixed caps above). The pool is daemon-wide: every bridge of
   * the daemon accounts its sessions against the same aggregate.
   */
  journalGrowth: {
    poolBytes: number;
    hardCapBytes: number;
  } | null;
  channelIdleTimeoutMs: number;
  sessionIdleTimeoutMs: number;
  sessionPromptSettledCloseGraceMs: number;
  /** Per-ACP-child session sharding cap, or `null` when sharding is disabled. */
  maxSessionsPerChild?: number | null;
}

export interface BridgeDaemonSessionDiagnostic {
  sessionId: string;
  workspaceCwd: string;
  createdAt: string;
  displayName?: string;
  clientCount: number;
  subscriberCount: number;
  attachCount: number;
  pendingPromptCount: number;
  pendingPermissionCount: number;
  hasActivePrompt: boolean;
  backgroundTurn?: BackgroundNotificationTurn;
  hasRunningBackgroundTasks?: boolean;
  lastEventId: number;
  eventRingCount: number;
  eventRingBytes: number;
  eventRingEarliestEventId?: number;
  eventRingEvictedEvents: number;
  eventRingEvictedBytes: number;
  availableCommandsSnapshotBytes: number;
  lastSeenAt?: number;
  currentModelId?: string;
  currentApprovalMode?: string;
  /** Selected execution policy while the session is in Plan. */
  planExecutionMode?: string;
  /**
   * The session's EFFECTIVE live-journal caps right now — the configured
   * baseline, or higher when adaptive growth raised them mid-turn. One
   * session retains two journals (full + summary) under the SAME caps, so
   * its live-journal heap can reach twice the reported byte cap.
   */
  maxJournalEvents: number;
  maxJournalBytes: number;
}

export interface BridgeChannelQuarantineSnapshot {
  channelId: string;
  reason: BridgeChannelUnavailableReason;
  startedAt: number | null;
  drainDeadlineAt: number | null;
  exitUnverified: boolean;
  executionEngine?: BridgeExecutionEngine;
}

export interface BridgeDaemonStatusSnapshot {
  limits: BridgeDaemonStatusLimits;
  sessionCount: number;
  /** Live private threads included in `sessionCount`; they own no ACP channel. */
  privateSessionCount?: number;
  pendingPermissionCount: number;
  channelLive: boolean;
  liveChannelCount?: number;
  /** Present only when at least one ACP channel is currently quarantined. */
  quarantinedChannels?: BridgeChannelQuarantineSnapshot[];
  permissionPolicy: PermissionPolicy;
  sessions: BridgeDaemonSessionDiagnostic[];
}

export interface BridgeExtensionsChangedData {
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

export type BridgeGenerationModelSource = 'fast' | 'main';

export type BridgeGenerationStreamEvent =
  | {
      type: 'started';
      requestId: string;
      model: string;
      modelSource: BridgeGenerationModelSource;
    }
  | {
      type: 'thinking';
      requestId: string;
    }
  | {
      type: 'delta';
      requestId: string;
      seq: number;
      text: string;
    }
  | {
      /** A retry restarted the answer; text from earlier deltas is void. */
      type: 'reset';
      requestId: string;
    }
  | {
      type: 'done';
      requestId: string;
      model: string;
      modelSource: BridgeGenerationModelSource;
      inputTokens?: number;
      outputTokens?: number;
    };

export type BridgeGenerationNotificationEvent = Exclude<
  BridgeGenerationStreamEvent,
  { type: 'done' }
>;

export type BridgeWorkspaceGenerationStreamEvent =
  | {
      type: 'started';
      requestId: string;
      model: string;
      modelSource: BridgeGenerationModelSource;
    }
  | {
      type: 'thinking';
      requestId: string;
    }
  | {
      type: 'delta';
      requestId: string;
      seq: number;
      text: string;
    }
  | {
      type: 'done';
      requestId: string;
      model: string;
      modelSource: BridgeGenerationModelSource;
      inputTokens?: number;
      outputTokens?: number;
    };

export type BridgeWorkspaceGenerationNotificationEvent = Exclude<
  BridgeWorkspaceGenerationStreamEvent,
  { type: 'done' }
>;

export interface BridgeWorkspaceGenerationOptions {
  modelPolicy?: 'fast-only';
  reasoningEffort?: Exclude<SessionStartupConfig['reasoningEffort'], 'default'>;
}

/** A daemon-owned worker completion injected into its parent session. */
/**
 * `SessionExternalRecordRequest` without `sessionId` (the bridge method takes
 * it separately). Distributive, so `kind` still discriminates `payload`; a
 * plain `Omit` over the union would collapse it.
 */
export type BridgeSessionExternalRecordRequest =
  SessionExternalRecordRequest extends infer T
    ? T extends unknown
      ? Omit<T, 'sessionId'>
      : never
    : never;

export interface BridgeBackgroundNotification {
  displayText: string;
  modelText: string;
  taskId: string;
  status: 'completed' | 'failed' | 'cancelled';
  kind: 'agent';
  toolUseId?: string;
  label?: string;
  fromSession?: { sessionId: string; workspaceCwd: string };
  sentMessageContext?: string;
}

export type RuntimeMcpServerAddResult =
  | {
      name: string;
      transport: string;
      replaced: boolean;
      shadowedSettings: boolean;
      shadowedLiveSettings?: boolean;
      toolCount: number;
      originatorClientId: string;
    }
  | {
      name: string;
      skipped: true;
      reason: 'budget_warning_only' | 'runtime_name_conflict';
    };

export type RuntimeMcpServerRemoveResult =
  | {
      name: string;
      removed: true;
      wasShadowingSettings: boolean;
      originatorClientId: string;
    }
  | { name: string; skipped: true; reason: 'not_present' };

export interface WorkspaceEventPublisher {
  /**
   * Workspace-level event fan-out for mutations that change daemon-wide state.
   * Best-effort per session; closed buses silently skipped.
   */
  publishWorkspaceEvent(event: Omit<BridgeEvent, 'id' | 'v'>): void;
}

export interface WorkspaceEventBridge extends WorkspaceEventPublisher {
  /**
   * Union of every live session's `clientIds`. Used by workspace-level
   * mutation routes to validate the optional `X-Qwen-Client-Id` header.
   * Returns a snapshot — callers must not mutate.
   */
  knownClientIds(): ReadonlySet<string>;
}

export interface AcpSessionBridge extends WorkspaceEventBridge {
  retireSessionIfIdle?(
    identity: SessionRetirementIdentity,
    context?: BridgeClientRequestContext,
  ): Promise<SessionRetirementReceipt>;
  getSessionRetirement?(
    sessionId: string,
    operationId?: string,
  ): SessionRetirementReceipt | undefined;

  /**
   * Immutable proof derived at construction: this bridge's frozen
   * child-environment overrides carry the exact Conversations provenance
   * marker AND its configured channel factory is attested to forward those
   * overrides into the spawned child. The daemon requires this before it
   * enables mandatory-lease-dependent behavior for the Conversations runtime.
   */
  readonly mandatoryLeaseAttested: boolean;

  /** Read-only daemon diagnostics for status endpoints. */
  getDaemonStatusSnapshot(): BridgeDaemonStatusSnapshot;

  /**
   * Snapshot of ACP channels currently quarantined (refusing fresh sessions).
   * Cheap O(channels) read for `/health?deep=1` without serializing sessions.
   */
  getQuarantinedChannels?(): BridgeChannelQuarantineSnapshot[];

  /**
   * Installs the daemon-owned capture handler used by the dedicated Live
   * `capture_screen_context` tool. Undefined disables the child-to-daemon
   * route. The bridge authenticates the caller session before invoking it.
   */
  setLiveScreenContextCaptureHandler?(
    handler:
      | import('./bridgeOptions.js').LiveScreenContextCaptureHandler
      | undefined,
  ): void;

  /** Installs the daemon-owned handler for the five Codex-parity Live task tools. */
  setLiveTaskToolRequestHandler?(
    handler:
      | import('./bridgeOptions.js').LiveTaskToolRequestHandler
      | undefined,
  ): void;

  /** Installs the daemon-owned handler for the backend-only Live speech tool. */
  setLiveSpeakToUserHandler?(
    handler: import('./bridgeOptions.js').LiveSpeakToUserHandler | undefined,
  ): void;

  /**
   * Create a new session, or — under `sessionScope: 'single'` — attach to an
   * existing session for the same workspace.
   */
  spawnOrAttach(req: BridgeSpawnRequest): Promise<BridgeSession>;

  /** Create a fresh daemon-owned standalone session in provisional mode. */
  spawnStandaloneSession(
    req: BridgeStandaloneSpawnRequest,
  ): Promise<BridgeSession>;

  /** Restore a daemon-owned standalone session in provisional mode. */
  restoreStandaloneSession(
    action: 'load' | 'resume',
    req: BridgeStandaloneRestoreSessionRequest,
  ): Promise<BridgeRestoredSession>;

  /**
   * Load an existing persisted session and replay its history through
   * session_update notifications. Returns `attached: true` when the requested
   * session is already live in this daemon.
   */
  loadSession(req: BridgeRestoreSessionRequest): Promise<BridgeRestoredSession>;

  /**
   * Resume an existing persisted session without requesting history replay.
   * Returns `attached: true` when the requested session is already live in
   * this daemon.
   */
  resumeSession(
    req: BridgeRestoreSessionRequest,
  ): Promise<BridgeRestoredSession>;

  /** Restore forks unless persistOnly is set. */
  branchSession(
    sessionId: string,
    req: BridgeBranchSessionRequest,
    context?: BridgeClientRequestContext,
  ): Promise<BridgeBranchSessionResult>;

  /** Create a persisted side task with a snapshot of the parent's context. */
  createSideTaskSession(
    sessionId: string,
    req: BridgeSideTaskSessionRequest,
    context?: BridgeClientRequestContext,
  ): Promise<BridgeSideTaskSession>;

  /**
   * Change the working directory of a live session. The session must be
   * idle (no active prompt). Chains onto `entry.promptQueue` and updates
   * the tail to prevent concurrent mutations.
   *
   * Throws `CdWhilePromptActiveError` when a prompt is running,
   * `SessionNotFoundError` for unknown ids, and `InvalidClientIdError`
   * when the caller's client id is not bound to the session.
   */
  changeSessionCwd(
    sessionId: string,
    req: ChangeSessionCwdRequest,
    context?: BridgeClientRequestContext,
  ): Promise<ChangeSessionCwdResult>;

  commitManagedConversationBinding(
    sessionId: string,
    expectation: BridgeConversationDirectoryExpectation,
  ): Promise<void>;

  releaseManagedConversationBinding(
    sessionId: string,
    expectation: BridgeConversationDirectoryExpectation,
  ): Promise<void>;

  /**
   * Set worktree metadata on an existing session entry. Used when
   * restoring a worktree session after daemon restart — the sidecar
   * file provides the metadata, and this populates the in-memory entry
   * so `getSessionSummary` returns it.
   */
  setSessionWorktree(
    sessionId: string,
    worktree: {
      slug: string;
      path: string;
      branch: string;
      baseCommit?: string;
      baseBranch?: string;
      /**
       * Read-only stack metadata. Populated here rather than at spawn: the
       * new session's own id is only known after spawn, and a stack must not
       * record a self-edge.
       */
      dependsOnSessionIds?: readonly string[];
    },
  ): void;

  /**
   * Clear the in-memory worktree association of a live session. Used by the
   * worktree-reset transfer after the marker moved to the replacement
   * session, so the superseded session's runtime view matches the disk
   * state. No-op when the session is not live or carries no worktree.
   */
  clearSessionWorktree?(sessionId: string): void;

  /**
   * Record the immutable start commit on a live session entry that has no
   * branch/worktree meta (a current-checkout branch session, or a worktree
   * handed back to the local checkout). The change overview's commit fallback
   * scopes its window to `<baseCommit>..HEAD`; without it the fallback is
   * suppressed. No-op when the session is not live or the read failed.
   */
  setSessionBaseCommit?(sessionId: string, baseCommit: string): void;

  /**
   * Arm the worktree-reset admission barrier for a session id: while armed,
   * `sendPrompt` and the other writers that reach the session's checkout or
   * cwd (`rewindSession`, `launchSessionForkAgent`, `branchSession`,
   * `changeSessionCwd`, `executeShellCommand`, `controlSessionWorkflowTask`,
   * `controlSessionGoal`) throw `SessionResetPendingError` synchronously at
   * admission. Returns whether a live entry currently exists for the id — a
   * dormant session counts as quiescent but is still fenced against
   * re-admission. Optional so lightweight fakes may omit it.
   */
  setSessionResetPending?(sessionId: string): boolean;

  /**
   * Disarm the worktree-reset admission barrier. Idempotent; the reset route
   * calls it on every transfer outcome up to the marker flip. Past the flip
   * only a completed severance clears it, so a post-commit failure leaves the
   * barrier armed for the retry that finishes the transfer.
   */
  clearSessionResetPending?(sessionId: string): void;

  /**
   * Detach every client registered on a live session. The last detach runs
   * the normal idle-close path (transcript and persisted record survive).
   * No-op for unknown ids. Used by the worktree-reset transfer to sever the
   * superseded session's residual attaches after the ownership flip.
   *
   * Resolves whether the session entry is gone from the registry once the
   * detach drain finishes. `false` means the child refused the conditional
   * idle close because it holds work (a background shell inside the worktree,
   * for example), so the superseded session is still live, re-attachable and
   * — once the barrier is cleared — promptable. Callers must not read a
   * resolved call as "severed" without checking this.
   */
  severSessionClients?(sessionId: string): Promise<boolean>;

  /** Admit a restore question deferred by the daemon's integrity gate. */
  fireDeferredRestoreAskUserQuestionPrompt?(
    sessionId: string,
    clientId: string | undefined,
  ): boolean;

  /** Drop a restore question rejected by the daemon's integrity gate. */
  discardDeferredRestoreAskUserQuestionPrompt?(
    sessionId: string,
    clientId: string | undefined,
  ): void;

  /**
   * Forward a prompt to the agent. Concurrent prompts against the same
   * session FIFO-serialize through a per-session queue.
   *
   * Admission contract: implementations must not be `async`. Admission
   * failures — `InvalidClientIdError`, `PromptQueueFullError`, pre-aborted
   * signals, `SessionNotFoundError` (unknown or closing session), and the
   * reserved standalone working-directory check — throw synchronously so
   * HTTP routes can reject before returning 202. A rejected promise
   * normally represents a turn that WAS admitted and then failed. The one
   * pre-enqueue check that still rejects deferred (prompt-shape validation,
   * which the HTTP routes pre-validate) is an admission failure too:
   * `onPromptAdmitted` has not fired for it, and callers that dedupe retries
   * must drop the idempotency key when a rejection arrives without the
   * admission signal.
   *
   * Reserved contract (not yet implemented): promptId admission dedup — a
   * `PromptIdConflictError` admission failure class, and a rule that a
   * retry with the same `promptId` and payload returns the original
   * promise without aborting the admitted turn. No implementation provides
   * this today; the follow-up admission-dedup change must land it before
   * any caller relies on it.
   */
  sendPrompt(
    sessionId: string,
    req: BridgePromptRequest,
    signal?: AbortSignal,
    context?: BridgeClientRequestContext,
  ): Promise<PromptResponse>;

  /** Private owned-worker transport; the caller must hold the Runtime client id. */
  getManagedToolV2Client?(
    sessionId: string,
    context: BridgeClientRequestContext,
  ): ManagedToolV2Client;

  /** Read the safe Tool-only capability set pinned by a Managed Runtime. */
  getManagedRuntimeToolManifest?(
    sessionId: string,
    context?: BridgeClientRequestContext,
  ): Promise<BridgeManagedRuntimeToolManifest>;

  /** Execute one safe Tool Call in the Runtime without invoking its model. */
  executeManagedRuntimeTool?(
    sessionId: string,
    request: BridgeManagedRuntimeToolExecuteRequest,
    signal: AbortSignal,
    context?: BridgeClientRequestContext,
  ): Promise<BridgeManagedRuntimeToolExecuteResult>;

  /** Cancel one matching Tool-only Runtime execution best-effort. */
  cancelManagedRuntimeTool?(
    sessionId: string,
    executionId: string,
    context?: BridgeClientRequestContext,
  ): Promise<{ readonly cancelled: boolean }>;

  /**
   * Return the pending prompt queue for a session. Includes the currently
   * running prompt (state `'running'`) and any prompts waiting in the FIFO
   * (state `'queued'`). Throws `SessionNotFoundError` for unknown ids.
   */
  getPendingPrompts(
    sessionId: string,
    context?: BridgeClientRequestContext,
  ): readonly PendingPromptSummary[];

  /** Read an exact prompt, or the current/newest turn when omitted. */
  getSessionTurnStatus(
    sessionId: string,
    context?: BridgeClientRequestContext,
    promptId?: string,
  ): Promise<BridgeTurnStatus | undefined>;

  /**
   * Remove a specific prompt from the pending queue. For `queued` prompts,
   * aborts them so the FIFO skips dispatch. For `running` prompts, aborts
   * the in-flight turn (equivalent to cancel). Returns `{ removed: false }`
   * when the promptId is not found. Throws `SessionNotFoundError` for
   * unknown session ids.
   */
  removePendingPrompt(
    sessionId: string,
    promptId: string,
    context?: BridgeClientRequestContext,
  ): { removed: boolean };

  /**
   * Cancel the in-flight prompt on the session. Throws
   * `SessionNotFoundError` when the id is unknown.
   */
  cancelSession(
    sessionId: string,
    req?: CancelNotification,
    context?: BridgeClientRequestContext,
  ): Promise<void>;

  /**
   * Skip the active model-retry backoff wait for the session. Idempotent:
   * returns `{ skipped: false }` when no wait is active or the child runtime
   * does not support the extension. Throws `SessionNotFoundError` when the
   * id is unknown.
   */
  skipRetryDelay(
    sessionId: string,
    context?: BridgeClientRequestContext,
  ): Promise<{ skipped: boolean }>;

  /**
   * Subscribe to the session's event stream. Throws
   * `SessionNotFoundError` when the id is unknown.
   */
  subscribeEvents(
    sessionId: string,
    opts?: SubscribeOptions & {
      /** Yield a synthetic `session_snapshot` frame after replay completes. */
      snapshot?: boolean;
    },
  ): AsyncIterable<BridgeEvent>;

  /**
   * Return the most recent monotonic event id for this session's bus.
   * Used by non-blocking prompt responses to tell the client where to
   * start SSE replay so no events are missed.
   */
  getSessionLastEventId(sessionId: string): number;

  getSessionPendingPermissionIds(sessionId: string): readonly string[];

  /**
   * Return the epoch token of this session's event bus. Regenerated on
   * every bus construction (daemon restart), never persisted. Throws
   * `SessionNotFoundError` when the id is unknown.
   */
  getSessionEventEpoch(sessionId: string): string;

  /**
   * Return the original event cursor for an admitted prompt. Retries must use
   * this cursor instead of the bus tail observed at retry time, otherwise
   * events emitted after the first admission can be skipped.
   */
  getPromptAdmissionWatermark?(
    sessionId: string,
    promptId: string,
  ): BridgePromptAdmissionWatermark | undefined;

  /**
   * Return the daemon's current effective cwd for a live session without
   * exposing it through public session summaries.
   */
  getSessionCurrentCwd(sessionId: string): string;

  /**
   * Return the current compacted replay snapshot for a loaded session, when
   * the bridge has a compaction engine configured.
   */
  getSessionReplaySnapshot(
    sessionId: string,
  ): SessionReplaySnapshot | undefined;

  /**
   * Explicitly close a live session. Force-closes even when other clients are
   * attached unless `closeIfUnheld` requests a conditional close. Throws
   * `SessionNotFoundError` for unknown ids.
   */
  closeSession(
    sessionId: string,
    context?: BridgeClientRequestContext,
    opts?: CloseSessionOpts,
  ): Promise<void>;

  /** Durably anchor an eligible live default session before task binding. */
  ensureDefaultSessionPersisted?(sessionId: string): Promise<void>;

  /**
   * Update mutable session metadata. Supports `displayName` and `pr`.
   * Throws `SessionNotFoundError` for unknown ids.
   */
  updateSessionMetadata(
    sessionId: string,
    metadata: SessionMetadataUpdate,
    context?: BridgeClientRequestContext,
  ): SessionMetadataUpdate;

  initializeSessionTitle?(
    sessionId: string,
    displayName: string,
    context?: BridgeClientRequestContext,
  ): SessionMetadataUpdate;

  /** Persist a Hosted Managed title before acknowledging the control plane. */
  commitSessionTitle?(
    sessionId: string,
    title: string,
    context?: BridgeClientRequestContext,
  ): Promise<SessionMetadataUpdate>;

  /**
   * Re-hydrate the in-memory PR binding list of a live session from the
   * persisted sidecar after the entry was re-created empty (daemon
   * restart, close/reload, archive/restore). No-op when the entry is
   * unknown or already holds bindings, so this-daemon-lifetime state
   * always wins. Callers own sidecar I/O; the bridge stays
   * storage-agnostic. Optional so lightweight fakes may omit it.
   */
  seedSessionPrs?(sessionId: string, prs: SessionPrInfo[]): void;

  /**
   * Replace the in-memory PR binding list of a live session with the
   * authoritative persisted one after a rewrite that can evict bindings
   * (the backfill cap trim). Unlike {@link seedSessionPrs}, overwrites an
   * entry that already holds bindings, so the summary merge cannot
   * resurrect evicted numbers from a stale entry. No-op when the entry is
   * unknown (session not live). Callers own sidecar I/O; the bridge stays
   * storage-agnostic. Optional so lightweight fakes may omit it.
   */
  setSessionPrs?(
    sessionId: string,
    prs: SessionPrInfo[],
    options?: { forceNotify?: boolean },
  ): void;

  /**
   * Reconcile the in-memory PR bindings of a live session with a freshly read
   * sidecar list on read paths (`GET /session/:id/status`), adopting fresher
   * activity snapshots, terminal states, and explicit empty tombstones without
   * regressing newer in-memory snapshots or clobbering unpersisted metadata
   * writes. No-op when the session is not live. Optional so lightweight fakes
   * may omit it.
   */
  reconcileSessionPrs?(sessionId: string, prs: SessionPrInfo[]): void;

  getSessionSources(
    sessionId: string,
    context?: BridgeClientRequestContext,
  ): Promise<SessionSourcesResult>;

  upsertSessionSource(
    sessionId: string,
    input: SessionSourceInput,
    context: BridgeClientRequestContext,
  ): Promise<SessionSourceUpsertResult>;

  removeSessionSource(
    sessionId: string,
    sourceId: string,
    context: BridgeClientRequestContext,
  ): Promise<SessionSourceRemoveResult>;

  /**
   * List the structured artifacts registered for a live session. Throws
   * `SessionNotFoundError` when the id is unknown.
   */
  getSessionArtifacts(
    sessionId: string,
    context?: BridgeClientRequestContext,
    filter?: SessionArtifactListFilter,
  ): Promise<SessionArtifactsEnvelope>;

  /**
   * Register a client-supplied artifact for the session. Client artifacts use
   * the daemon-issued client id from the request context for retention/audit;
   * request bodies cannot self-assign client ids.
   */
  addSessionArtifact(
    sessionId: string,
    artifact: SessionArtifactInput,
    context?: BridgeClientRequestContext,
  ): Promise<SessionArtifactMutationResult>;

  /**
   * Only for management routes with strict mutation and workspace ownership
   * checks; clients cannot grant themselves this authority.
   */
  removeSessionArtifactForWorkspaceOwner(
    sessionId: string,
    artifactId: string,
  ): Promise<SessionArtifactMutationResult>;

  /**
   * Remove an artifact from the session. Missing artifact ids are idempotent
   * no-ops; unknown session ids still throw `SessionNotFoundError`.
   */
  removeSessionArtifact(
    sessionId: string,
    artifactId: string,
    context?: BridgeClientRequestContext,
  ): Promise<SessionArtifactMutationResult>;

  /**
   * Cast a vote on a pending `permission_request` (first-responder wins).
   */
  respondToPermission(
    requestId: string,
    response: RequestPermissionResponse,
    context?: BridgeClientRequestContext,
  ): boolean;

  /**
   * Cast a vote scoped to an explicit session route.
   */
  respondToSessionPermission(
    sessionId: string,
    requestId: string,
    response: RequestPermissionResponse,
    context?: BridgeClientRequestContext,
  ): boolean;

  /**
   * List all live sessions whose canonical workspace path matches the
   * supplied cwd. Empty array (not throw) when no sessions exist.
   */
  listWorkspaceSessions(workspaceCwd: string): BridgeSessionSummary[];

  /**
   * Read the current in-memory session-catalog version. The returned value
   * is an immutable snapshot — a later {@link markSessionCatalogChanged}
   * call never mutates a previously returned version.
   */
  getSessionCatalogVersion(): BridgeSessionCatalogVersion;
  /**
   * Current live-summary revision token for `workspaceCwd`. Callers caching
   * derived fingerprints of `listWorkspaceSessions(workspaceCwd)` may reuse a
   * cached value only when the full `(generation, revision, workspaceMatched)`
   * tuple matches before and after the snapshot read.
   */
  getLiveSessionSummaryVersion?(
    workspaceCwd: string,
  ): BridgeLiveSessionSummaryVersion;

  /**
   * Advance the session-catalog revision. Marks daemon-observed catalog
   * membership and static-metadata changes that the bridge does not track
   * internally (e.g. persisted mutations performed by serve-layer helpers).
   * Conservative extra increments are safe and preferred over a missed mark.
   */
  markSessionCatalogChanged(): void;

  /**
   * Live status summary for a single session by id — the same shape
   * `listWorkspaceSessions` produces per item. Throws
   * `SessionNotFoundError` when no live session with that id exists on
   * this daemon. Lets a caller that already holds a session id poll
   * `hasActivePrompt` / `clientCount` without scanning the whole list.
   */
  getSessionSummary(sessionId: string): BridgeSessionSummary;

  /**
   * Private native sessions participate in ownership, never ordinary routing.
   * Call `publish` once ready, `markActivityChanged` on every busy/idle flip
   * observed by `active`, and `release` when the worker is gone.
   */
  reservePrivateSession?(
    sessionId: string,
    workspaceCwd: string,
    operation: 'spawn' | 'resume',
    close: () => Promise<void>,
  ): {
    publish(sourceId: string, createdAt: string, active: () => boolean): void;
    markActivityChanged(): void;
    release(): void;
  };

  /** Includes cold restores and explicit-id spawns before they become live. */
  hasSessionOrPendingRegistration(sessionId: string): boolean;

  /**
   * Enumerates the same members `hasSessionOrPendingRegistration` answers for,
   * so housekeeping can exclude a cold restore's auxiliary directories before
   * the session registers in `byId`. Ids are returned exactly as registered;
   * the lookup helper additionally folds case, so a caller comparing against
   * on-disk names must use these raw ids rather than a normalized form.
   */
  getLiveAndPendingSessionIds(): string[];

  /** Daemon-internal execution location; never populated from client input. */
  getSessionExecutionSnapshot(
    sessionId: string,
  ): BridgeSessionExecutionSnapshot;

  /**
   * Record a client heartbeat for the session. Throws
   * `SessionNotFoundError` for unknown ids and `InvalidClientIdError`
   * when the supplied `clientId` is not registered for this session.
   */
  recordHeartbeat(
    sessionId: string,
    context?: BridgeClientRequestContext,
  ): BridgeHeartbeatResult;

  /**
   * Read the bridge's recorded last-seen timestamps for a session.
   * Returns `undefined` for unknown sessions.
   */
  getHeartbeatState(sessionId: string): BridgeHeartbeatState | undefined;

  /**
   * Generic workspace-status query delegated through the live ACP channel.
   * Returns `idle()` when no child is running. Used by DaemonWorkspaceService
   * to forward status methods without coupling to their concrete shapes.
   */
  queryWorkspaceStatus<T>(
    method: string,
    idle: () => T,
    params?: Record<string, unknown>,
  ): Promise<T>;

  /**
   * Generic workspace command invocation delegated through the live ACP
   * channel. Throws `SessionNotFoundError` when no child is running (no
   * idle fallback). Used by DaemonWorkspaceService for mutations that
   * require an active channel (e.g. MCP restart).
   */
  invokeWorkspaceCommand<T>(
    method: string,
    params?: Record<string, unknown>,
    opts?: { timeoutMs?: number },
  ): Promise<T>;

  /**
   * Run a hidden workspace-level managed-memory remember task. This
   * ensures the ACP child exists but must not create/load/resume an ACP
   * session or touch the per-session prompt queue.
   */
  runWorkspaceMemoryRemember(
    request: BridgeWorkspaceMemoryRememberRequest,
  ): Promise<BridgeWorkspaceMemoryRememberResult>;

  /**
   * Run a hidden workspace-level managed-memory forget task. This
   * ensures the ACP child exists but must not create/load/resume an ACP
   * session or touch the per-session prompt queue.
   */
  runWorkspaceMemoryForget(
    request: BridgeWorkspaceMemoryForgetRequest,
  ): Promise<BridgeWorkspaceMemoryForgetResult>;

  /**
   * Run a hidden workspace-level managed-memory dream task. This
   * ensures the ACP child exists but must not create/load/resume an ACP
   * session or touch the per-session prompt queue.
   */
  runWorkspaceMemoryDream(): Promise<BridgeWorkspaceMemoryDreamResult>;

  /**
   * Check whether the ACP child can run managed-memory remember for the
   * current workspace. Used by HTTP POST to return a synchronous 409 in
   * bare/unavailable modes without creating a session.
   */
  isWorkspaceMemoryRememberAvailable(): Promise<boolean>;

  /**
   * Start workspace-scoped MCP discovery without creating an ACP session.
   * The result only confirms the background task was accepted; callers read
   * progress from the normal workspace MCP status endpoint.
   */
  initializeWorkspaceMcp(): Promise<{ accepted: boolean }>;

  /** Reload persisted MCP settings into workspace and active session configs. */
  reloadWorkspaceMcp(options?: {
    forceReconnectAll?: boolean;
    forceReconnectWhich?: string[];
  }): Promise<{ accepted: boolean }>;

  /**
   * Read discovered MCP tools for one server from the live ACP registry.
   * (New in upstream — kept in bridge pending workspace service migration.)
   */
  getWorkspaceMcpToolsStatus(
    serverName: string,
  ): Promise<ServeWorkspaceMcpToolsStatus>;

  /**
   * Read discovered MCP resources (`resources/list`) for one server from
   * the live ACP registry. Drill-down companion to
   * `getWorkspaceMcpToolsStatus`; the per-server `resourceCount` rides
   * the base `/workspace/mcp` status.
   */
  getWorkspaceMcpResourcesStatus(
    serverName: string,
  ): Promise<ServeWorkspaceMcpResourcesStatus>;

  /**
   * Read the live built-in tool registry for the bound workspace.
   * (New in upstream — kept in bridge pending workspace service migration.)
   */
  getWorkspaceToolsStatus(): Promise<ServeWorkspaceToolsStatus>;

  /** Read the current ACP context/config state for a live session. */
  getSessionContextStatus(
    sessionId: string,
  ): Promise<ServeSessionContextStatus>;

  /**
   * Read context/config state after pending model changes settle and verify
   * the snapshot matches the bridge's confirmed current model.
   */
  getConfirmedSessionContextStatus?(
    sessionId: string,
  ): Promise<ServeSessionContextStatus>;

  /** Capture a guard for a live approval-mode read used by the daemon. */
  captureSessionApprovalModeGuard(sessionId: string): () => void;

  /** Read structured context-window usage for a live session. */
  getSessionContextUsageStatus(
    sessionId: string,
    opts?: { detail?: boolean },
  ): Promise<ServeSessionContextUsageStatus>;

  /** Read slash-command/skill command availability for a live session. */
  getSessionSupportedCommandsStatus(
    sessionId: string,
  ): Promise<ServeSessionSupportedCommandsStatus>;

  /** Read the live background task snapshot for a live session. */
  getSessionTasksStatus(
    sessionId: string,
    opts?: { includeWorkflows?: boolean; includeMonitorEvents?: boolean },
  ): Promise<ServeSessionTasksStatus>;

  /**
   * Read on-demand runtime detail for one shell task: the process-tree RSS,
   * the captured-output size/mtime, and the output tail. Read-only; returns
   * `runtime: null` for an unknown/evicted task or a non-shell task.
   */
  getSessionTaskRuntime(
    sessionId: string,
    taskId: string,
    options?: { tailBytes?: number },
  ): Promise<ServeSessionTaskRuntimeStatus>;

  /** Read persisted and live subagents for a live session. */
  getSessionAgentsStatus(sessionId: string): Promise<ServeSessionAgentsStatus>;

  /** Read live Agent Team state for a live session, when supported. */
  getSessionTeamStatus?(
    sessionId: string,
    opts?: { teamName?: string; createdAt?: number },
  ): Promise<ServeSessionTeamStatus>;

  /** Read the persisted subagent lineage for a live session. */
  getSessionAgentTrace(
    sessionId: string,
    rootAgentId?: string,
  ): Promise<ServeSessionAgentTrace>;

  /** Read sanitized LSP server status for a live session. */
  getSessionLspStatus(sessionId: string): Promise<ServeSessionLspStatus>;

  /**
   * Read one Generated UI card's saved view state on the session's active
   * branch. A card that was never saved has revision 0 and value null. Throws
   * `GeneratedUiStateError` when the state cannot be read.
   */
  getGeneratedUiState(
    sessionId: string,
    cardId: string,
    context: { clientId: string },
  ): Promise<GeneratedUiStateSnapshot>;

  /**
   * Save one card's view state if `baseRevision` is still current; a stale or
   * oversized write is reported in the result, not thrown.
   */
  setGeneratedUiState(
    sessionId: string,
    cardId: string,
    write: { baseRevision: number; value: unknown },
    context: { clientId: string },
  ): Promise<GeneratedUiStateWriteResult>;

  /** Execute an App-visible tool through the bound session permission pipeline. */
  callMcpAppTool(
    sessionId: string,
    request: BridgeMcpAppToolCall,
    signal: AbortSignal,
    context: { clientId: string },
  ): Promise<McpAppToolResult>;

  readonly supportsTurnExtensionStoreLease?: true;
  /** Reserve or release native skill files and optional extension generation before prompt admission. */
  updateTurnSkillLease?(
    sessionId: string,
    key: string,
    action: 'prepare' | 'release',
    expectedDigest?: string,
    expectedExtensionGeneration?: number,
  ): Promise<{
    digest?: string;
    extensionGeneration?: number;
    unsupportedExtensionComponent?: true;
    sessionSkillEffectsCompatible?: boolean;
  }>;
  /** Read sanitized Skill and MCP snapshots for a live session. */
  getSessionResourcesStatus(
    sessionId: string,
  ): Promise<ServeSessionResourcesStatus>;

  /**
   * Read one saved workflow definition visible to a live session. The
   * envelope's `workflow` is null when the name is unknown or Workflow
   * controls are unavailable.
   */
  getSessionSavedWorkflow(
    sessionId: string,
    name: string,
  ): Promise<ServeSessionSavedWorkflowStatus>;

  /**
   * Read a page of persisted transcript replay events through the ACP child.
   * This is workspace-scoped and read-only: implementations must not attach a
   * session client, seed the EventBus, or create a live SessionEntry.
   */
  getSessionTranscriptPage(
    req: BridgeSessionTranscriptPageRequest,
  ): Promise<BridgeSessionTranscriptPage>;

  /** Flush pending transcript writes for a live session. */
  flushSessionTranscript?(sessionId: string): Promise<void>;
  /** Committed registrations without refreshing the filesystem or pruning entries. */
  getCommittedSessionArtifacts?(
    sessionId: string,
  ): Promise<DaemonSessionArtifact[]>;

  /** Read a sparse page of persisted navigation turns through the ACP child. */
  getSessionTurnIndexPage(
    req: BridgeSessionTurnIndexPageRequest,
  ): Promise<BridgeSessionTurnIndexPage>;

  retryVideoDownload?(
    sessionId: string,
    taskId: string,
    context?: BridgeClientRequestContext,
  ): Promise<{ retried: boolean }>;

  /** Cancel a background task or session-scoped cron/wakeup in a live session. */
  cancelSessionTask(
    sessionId: string,
    taskId: string,
    taskKind: 'agent' | 'shell' | 'monitor' | 'workflow' | 'cron',
    context?: BridgeClientRequestContext,
    source?: 'cron' | 'wakeup',
  ): Promise<{ cancelled: boolean }>;

  /**
   * Control a run, delete history, or start a new one — from a saved
   * definition (`run-saved`, where `taskId` is the definition name) or from a
   * script the caller supplies (`run-script`, where `taskId` is the caller's
   * own start key). `input` carries what the two start actions run with.
   */
  controlSessionWorkflowTask(
    sessionId: string,
    taskId: string,
    action:
      | 'pause'
      | 'resume'
      | 'retry'
      | 'rerun'
      | 'delete-history'
      | 'run-saved'
      | 'run-script',
    context?: BridgeClientRequestContext,
    input?: ServeWorkflowActionInput,
  ): Promise<{
    changed: boolean;
    status?: ServeSessionWorkflowTaskStatus['status'];
    taskId?: string;
  }>;

  /** Clear an active goal in a live session without cancelling the running prompt. */
  clearSessionGoal(
    sessionId: string,
  ): Promise<{ cleared: boolean; condition?: string }>;

  /** Atomically apply a typed Goal lifecycle control in a live session. */
  controlSessionGoal(
    sessionId: string,
    request: GoalControlRequest,
    context?: BridgeClientRequestContext,
  ): Promise<GoalStateResponse>;

  /**
   * Read a live session's Goal state. Throws `SessionNotFoundError` when the
   * session is not resident because this route addresses the selected runtime.
   */
  getSessionGoal(sessionId: string): Promise<BridgeSessionGoal>;

  /**
   * Resume a live session's unfinished previous turn — an interrupted prompt
   * (model never answered) or a turn left with dangling tool calls — without
   * injecting a synthetic "continue" user message. Idempotent no-op when the
   * last turn ended cleanly. Mirrors the SDK's `continueLastTurn` and the core
   * `detectTurnInterruption` classification.
   */
  continueSession(
    sessionId: string,
    context?: BridgeClientRequestContext,
  ): Promise<{
    accepted: boolean;
    interruption: 'none' | 'interrupted_prompt' | 'interrupted_turn';
    /** Present only when admission refused the actual interruption type. */
    reason?: 'interruption_mismatch';
    /**
     * Replay cursor + correlation id for an accepted continuation, mirroring
     * the `POST /session/:id/prompt` 202 body. Present only when `accepted` —
     * the continuation runs as a tracked async turn, so clients use `promptId`
     * to correlate turn-scoped events, including `turn_complete` /
     * `turn_error`, while `lastEventId` resumes events emitted before they
     * (re)attach the SSE stream.
     */
    promptId?: string;
    lastEventId?: number;
    /**
     * Epoch token of the event bus that produced `lastEventId`, mirroring
     * the `POST /session/:id/prompt` 202 envelope: a client seeding its SSE
     * resume position from an accepted continuation must also learn the bus
     * epoch so a daemon restart in between is detected (DAEMON-001).
     */
    eventEpoch?: string;
  }>;

  /** Read structured session usage stats (tokens, tools, files). */
  getSessionStatsStatus(sessionId: string): Promise<ServeSessionStatsStatus>;

  /** Read workspace-level hook configuration status. */
  getWorkspaceHooksStatus(options?: {
    includeHealth?: boolean;
  }): Promise<ServeWorkspaceHooksStatus>;

  /** Read session-scoped hook status for a live session. */
  getSessionHooksStatus(
    sessionId: string,
    options?: { includeHealth?: boolean },
  ): Promise<ServeSessionHooksStatus>;

  /** Read workspace-level installed extension status. */
  getWorkspaceExtensionsStatus(): Promise<ServeWorkspaceExtensionsStatus>;

  /**
   * Refresh selected active sessions, or all when sessionIds is omitted,
   * and emit an `extensions_changed` workspace event when complete.
   */
  refreshExtensionsForAllSessions(
    data?: Omit<BridgeExtensionsChangedData, 'refreshed' | 'failed'>,
    options?: { skillsOnly?: boolean; sessionIds?: readonly string[] },
  ): Promise<{
    refreshed: number;
    failed: number;
  }>;

  /** Emit an extension lifecycle event without refreshing sessions. */
  broadcastExtensionsChanged(data: BridgeExtensionsChangedData): void;

  /**
   * Switch the active model service for a session. Throws
   * `SessionNotFoundError` for unknown ids.
   */
  setSessionModel(
    sessionId: string,
    req: SetSessionModelRequest,
    context?: BridgeClientRequestContext,
  ): Promise<SetSessionModelResponse>;

  /** Change one advertised ACP configuration option for a live session. */
  setSessionConfigOption(
    sessionId: string,
    req: SetSessionConfigOptionRequest,
    context?: BridgeClientRequestContext,
    assertCanCommit?: () => void,
  ): Promise<SetSessionConfigOptionResponse>;

  /**
   * Switch UI language and optionally LLM output language for a live
   * session, then broadcast a `language_changed` event.  When
   * `syncOutputLanguage` is true the handler also refreshes every
   * session's system prompt so the next LLM call uses the new language.
   */
  setSessionLanguage(
    sessionId: string,
    params: { language: string; syncOutputLanguage: boolean },
    context?: BridgeClientRequestContext,
  ): Promise<{
    language: string;
    outputLanguage: string | null;
    refreshed: boolean;
  }>;

  /**
   * Sessionless user-level language sync (daemon `POST /language`). The
   * daemon process has already persisted the user-scope settings and the
   * global output-language file; the runtime only switches its own process
   * UI language, reloads user-scope settings from disk, and — when
   * `syncOutputLanguage` is true — refreshes every local session's system
   * prompt. Project-bound output-language files are intentionally left
   * alone: a session with its own registered path keeps its override.
   *
   * Runs on whatever ACP channel is already live; throws
   * `SessionNotFoundError` when no channel is up, which callers must treat
   * as "runtime skipped" (nothing to refresh — the next channel spawn
   * reads the persisted files).
   */
  setUserLanguage(params: {
    language: string;
    syncOutputLanguage: boolean;
    /** Reload workspace settings too after a workspace-owned UI language write. */
    scope?: 'workspace';
    /**
     * The call clears a removed workspace override rather than recording a
     * remembered `scope: 'workspace'` language for later Managed channels.
     */
    workspaceOverrideRemoved?: boolean;
    /** Refresh project instructions without changing the UI locale. */
    outputOnly?: boolean;
  }): Promise<{
    language: string;
    sessions: number;
    failed: number;
  }>;

  /** Apply Codex's realtime-active world-state transition to one session. */
  setSessionLiveConversationActive(
    sessionId: string,
    active: boolean,
  ): Promise<void>;

  /** Persist Realtime-owned dialogue without starting a backend model turn. */
  appendSessionLiveTranscript(
    sessionId: string,
    entries: ReadonlyArray<{
      role: 'user' | 'assistant';
      text: string;
    }>,
    model: string,
  ): Promise<void>;

  /** Add a daemon-side model call (Live, voice) to the session's usage. */
  recordSessionModelUsage(
    sessionId: string,
    usage: SessionModelUsage,
  ): Promise<void>;

  /**
   * Change the approval mode of a live session and broadcast an
   * `approval_mode_changed` event. The mode is session-local and may be
   * restored from that session's transcript; `opts.persist === true` also
   * writes `tools.approvalMode` to workspace settings.
   */
  setSessionApprovalMode(
    sessionId: string,
    mode: ApprovalMode,
    opts: { persist: boolean; planMode?: boolean },
    context?: BridgeClientRequestContext,
  ): Promise<{
    sessionId: string;
    mode: ApprovalMode;
    previous: ApprovalMode;
    persisted: boolean;
    planExecutionMode?: ApprovalMode;
  }>;

  /**
   * Generate a one-sentence "where did I leave off" recap of a live
   * session. Forwards through `qwen/control/session/recap`, which
   * invokes `SessionRecapGenerator` (`core/services/sessionRecap.ts`) in
   * the ACP child against the per-session chat history.
   *
   * Best-effort: the helper returns `null` when history is too short or
   * the underlying side-query fails — both surface as a 200 response
   * with `recap: null`. Hard errors (unknown session, ACP transport
   * down) throw as usual.
   */
  generateSessionRecap(
    sessionId: string,
    context?: BridgeClientRequestContext & { trigger?: 'automatic' },
  ): Promise<BridgeSessionRecapResult>;

  generateSessionChapterTitle?(
    sessionId: string,
    chapter: { cacheKey: string; dialogue: string },
    context?: BridgeClientRequestContext,
  ): Promise<string | null>;

  /**
   * Generate a suggested title for a live or persisted (active/archived)
   * session without mutating session state. Prefers the fast model and falls
   * back to the workspace/session main model when unset.
   */
  suggestSessionTitle?(
    sessionId: string,
    options?: BridgeSuggestSessionTitleOptions,
    context?: BridgeClientRequestContext,
  ): Promise<BridgeSessionTitleSuggestionResult>;

  /**
   * Ask a live session's Mods for a transcript row the client draws,
   * through `qwen/control/session/mod_row`. The child builds the row's
   * envelope and answers once its hooks did, or once the ask timed out.
   */
  askSessionModRow(
    sessionId: string,
    row: { component: string; props: Record<string, unknown> },
    context?: BridgeClientRequestContext,
  ): Promise<BridgeModRowAnswer>;

  /**
   * Record a per-turn satisfied/not-satisfied mark into the owning
   * session's telemetry pipeline. Thin pass-through to
   * `qwen/control/session/feedback`: the ACP child maps the rating onto
   * `UserFeedbackRating` and calls `logUserFeedback` with its own session
   * Config, so model and approval mode come from the session's authority,
   * not the caller. Throws `SessionNotFoundError` for unknown ids.
   */
  rateSessionTurn(
    sessionId: string,
    req: BridgeSessionFeedbackRequest,
    context?: BridgeClientRequestContext,
  ): Promise<BridgeSessionFeedbackResult>;

  /**
   * Run a stateless, tool-free text generation request in the ACP child and
   * stream model deltas back only to this caller. The child prefers the
   * configured fast model and falls back to the session's main model.
   */
  generateSessionContent?(
    sessionId: string,
    prompt: string,
    signal: AbortSignal,
    context?: BridgeClientRequestContext,
  ): AsyncIterable<BridgeGenerationStreamEvent>;

  /** Stream a tool-free side answer using the session's conversation context. */
  generateSessionBtwStream?(
    sessionId: string,
    question: string,
    signal: AbortSignal,
    context?: BridgeClientRequestContext,
  ): AsyncIterable<BridgeGenerationStreamEvent>;

  /**
   * Run a side question (/btw) against the session's conversation context.
   * Uses runForkedAgent (cache path) for a single-turn, tool-free LLM call.
   * Returns `answer: null` on empty/failed generation.
   */
  generateSessionBtw(
    sessionId: string,
    question: string,
    signal?: AbortSignal,
    context?: BridgeClientRequestContext,
  ): Promise<{ sessionId: string; answer: string | null }>;

  /**
   * Launch a background fork agent that inherits the live session's current
   * conversation context. This is CLI `/fork`, not ACP `session/fork`
   * (which maps to `/branch`).
   */
  launchSessionForkAgent(
    sessionId: string,
    directive: string,
    context?: BridgeClientRequestContext,
  ): Promise<BridgeForkAgentResult>;

  /**
   * Queue a daemon-owned mid-turn user message. The ACP child drains it between
   * tool batches while a turn is active; a message admitted after the session
   * becomes idle is promoted into the normal prompt FIFO. A full queue returns
   * `{ accepted: false }` without taking ownership. `context.clientId` is
   * authorized against the session like `/prompt` and `/btw` — throws
   * `InvalidClientIdError` when the id is not bound to the session, and
   * `SessionNotFoundError` for unknown ids. Ownership is session-wide.
   * With `options.rejectIfIdle` an idle session rejects instead of taking
   * ownership. A message accepted while busy keeps the ordinary public queue
   * semantics: it is echoed when drained and promoted if the turn settles
   * first. `options.queueOnly` is reserved for internal live steering; if a
   * busy session settles before draining one of those messages,
   * `onSettledWithoutDrain` lets that internal caller drive the next turn.
   * `options.content` carries image blocks with the message;
   * an empty `message` is admitted when media blocks are present.
   */
  enqueueMidTurnMessage(
    sessionId: string,
    message: string,
    context?: BridgeClientRequestContext,
    messageId?: string,
    options?: {
      rejectIfIdle?: boolean;
      queueOnly?: boolean;
      onSettledWithoutDrain?: () => void;
      /** Applied only if the message is promoted into a new prompt. */
      eventDetailMode?: LiveReplayMode;
      content?: readonly BridgePromptContentBlock[];
    },
  ): {
    accepted: boolean;
    messageId?: string;
    reason?: 'session_idle';
    duplicate?: boolean;
  };

  createSessionAttachmentUpload(
    sessionId: string,
    metadata: SessionAttachmentUploadMetadata,
    context?: BridgeClientRequestContext,
  ): { uploadId: string };

  appendSessionAttachmentUpload(
    sessionId: string,
    uploadId: string,
    offset: number,
    data: Buffer,
    context?: BridgeClientRequestContext,
  ): { offset: number };

  completeSessionAttachmentUpload(
    sessionId: string,
    uploadId: string,
    context?: BridgeClientRequestContext,
    assertCanCommit?: () => void,
  ): Promise<SessionAttachmentReference>;

  cancelSessionAttachmentUpload(
    sessionId: string,
    uploadId: string,
    context?: BridgeClientRequestContext,
  ): void;

  storeSessionAttachment(
    sessionId: string,
    data: Uint8Array,
    mimeType: string,
    context?: BridgeClientRequestContext,
    name?: string,
  ): Promise<SessionAttachmentReference>;

  readSessionAttachment(
    sessionId: string,
    attachmentId: string,
    context?: BridgeClientRequestContext,
  ): Promise<{ data: Buffer; mimeType: string } | undefined>;

  /** List every attachment currently stored for the session, upload order. */
  listSessionAttachments(
    sessionId: string,
    context?: BridgeClientRequestContext,
  ): Promise<SessionAttachmentReference[]>;

  /** Check the selected bridge's live or persisted attachment store for maintenance. */
  hasSessionAttachments(sessionId: string): Promise<boolean>;

  removeSessionAttachment(
    sessionId: string,
    attachmentId: string,
    context?: BridgeClientRequestContext,
  ): Promise<boolean>;

  /** Delete all persisted attachments after the session itself is deleted. */
  deleteSessionAttachments(
    sessionId: string,
    options?: { assertCanCommit?: () => void },
  ): Promise<void>;

  /**
   * Ask the agent to deliver the session's queued mid-turn messages now: a
   * model response that a foreground turn is streaming is cut short so they
   * reach the model in this round trip. During tool calls, the agent ends the
   * foreground turn and the messages follow the prompt FIFO. When another
   * prompt is already queued, it can drain the messages at a tool boundary or
   * promote them on settlement. Channel, cron and background turns keep
   * tool-boundary delivery. `requested` is true
   * when user messages were waiting and the agent was asked, not that a
   * response was cut; it is false when none were waiting. Authorized like
   * the sibling mid-turn methods.
   */
  sendMidTurnMessagesNow(
    sessionId: string,
    context?: BridgeClientRequestContext,
  ): { requested: boolean };

  /** Move a visible message across a target only in the requested direction. */
  reorderMidTurnMessages(
    sessionId: string,
    messageId: string,
    targetId: string,
    position: 'before' | 'after',
    context?: BridgeClientRequestContext,
  ): { reordered: boolean };

  /** Remove a queued or promoted mid-turn message. */
  removeMidTurnMessage(
    sessionId: string,
    messageId: string,
    context?: BridgeClientRequestContext,
  ): { removed: boolean };

  /**
   * Queue a daemon-owned worker completion in its live parent session. The
   * session records the notification and runs its normal automatic follow-up
   * turn, matching the return path used by in-process background agents.
   */
  enqueueBackgroundNotification(
    sessionId: string,
    notification: BridgeBackgroundNotification,
  ): Promise<{ sessionId: string; accepted: boolean }>;

  /**
   * Session multi-agent: ask the session's ACP child to write an
   * `agent_mention` / `agent_message` record (durable + main-model history)
   * without starting a turn. Idempotent per `recordKey` within the child's
   * lifetime. Rejects with `SessionNotFoundError` for unknown/dying sessions,
   * and with the child's error otherwise (a Managed session refuses).
   */
  appendExternalRecord(
    sessionId: string,
    request: BridgeSessionExternalRecordRequest,
  ): Promise<SessionExternalRecordResponse>;

  /**
   * Return the mid-turn reconciliation snapshot for a session: messages still
   * waiting in the queue plus bounded terminal id rings. Lets clients project
   * daemon state after a page refresh or a missed event frame.
   * `context.clientId` is authorized against the session like the sibling
   * mid-turn routes; throws `InvalidClientIdError` when the id is not bound
   * to the session, and `SessionNotFoundError` for unknown ids.
   */
  getMidTurnMessages(
    sessionId: string,
    context?: BridgeClientRequestContext,
  ): BridgeMidTurnMessagesSnapshot;

  /**
   * Execute a shell command directly on the daemon (no LLM involvement).
   * Streams output through the session's SSE bus and injects the
   * command+result into the LLM's chat history via extMethod.
   * Throws `SessionShellDisabledError` when direct shell is not enabled,
   * `SessionShellClientRequiredError` when no session-bound client id is
   * provided, `InvalidClientIdError` when the client id is not bound to the
   * session, and `SessionNotFoundError` for unknown ids.
   */
  executeShellCommand(
    sessionId: string,
    command: string,
    signal?: AbortSignal,
    context?: BridgeClientRequestContext,
  ): Promise<ShellCommandResult>;

  /** List persisted message groups after previously admitted history mutations. */
  getMessageGroups(sessionId: string): Promise<MessageGroupsSnapshot>;
  deleteMessageGroups(
    sessionId: string,
    req: DeleteMessageGroupsRequest,
    context?: BridgeClientRequestContext,
  ): Promise<DeleteMessageGroupsResponse>;

  /**
   * List rewindable snapshots for a session with per-turn diff stats.
   * Answered after previously admitted history mutations.
   */
  getRewindSnapshots(
    sessionId: string,
  ): Promise<{ snapshots: RewindSnapshotInfo[] }>;

  /**
   * Rewind a session to a previous turn: truncates conversation history
   * and restores files. File restore is best-effort — if the snapshot
   * is missing, conversation is still rewound and `filesChanged` is empty.
   */
  rewindSession(
    sessionId: string,
    req: RewindRequest,
    context?: BridgeClientRequestContext,
  ): Promise<RewindResponse>;

  /**
   * T2.8 (#4514): Add a runtime MCP server through the ACP child's
   * `McpClientManager.addRuntimeMcpServer`. On success, broadcasts an
   * `mcp_server_added` event to every session bus. Soft-refuse
   * (`budget_warning_only` skip) does NOT emit an event — the caller
   * receives the skip shape and decides locally.
   *
   * Throws `SessionNotFoundError` when no ACP channel is live (caller
   * should spawn or attach first). Typed ACP errors (budget-exceeded,
   * spawn-failed, invalid-config) are re-instantiated from the
   * JSON-RPC `data.errorKind` so the route's `sendBridgeError` can
   * map them to stable HTTP status codes.
   */
  addRuntimeMcpServer(
    name: string,
    config: Record<string, unknown>,
    originatorClientId?: string,
  ): Promise<RuntimeMcpServerAddResult>;

  /**
   * Remove a runtime MCP server through the ACP child's
   * `McpClientManager.removeRuntimeMcpServer`. On success, broadcasts
   * an `mcp_server_removed` event. Idempotent skip (`not_present`)
   * does NOT emit — the caller receives the skip shape.
   *
   * Throws `SessionNotFoundError` when no ACP channel is live.
   */
  removeRuntimeMcpServer(
    name: string,
    originatorClientId?: string,
  ): Promise<RuntimeMcpServerRemoveResult>;

  /**
   * Whether this workspace runtime holds any MCP server that was added at
   * runtime and is still registered. A paired Bridge reads it while it
   * evaluates whether the Managed engine can reproduce the runtime's
   * configuration: a Managed child starts without those servers, so a session
   * must not select Managed while one is registered.
   */
  hasRuntimeMcpServers(): boolean;

  /**
   * Add a runtime MCP server to one live session only. This does not mutate
   * workspace bootstrap state, affect sibling sessions, or emit a workspace
   * event.
   */
  addSessionRuntimeMcpServer(
    sessionId: string,
    name: string,
    config: Record<string, unknown>,
    originatorClientId?: string,
    options?: { firstParty?: boolean },
  ): Promise<RuntimeMcpServerAddResult>;

  /** Remove a runtime MCP server from one live session only. */
  removeSessionRuntimeMcpServer(
    sessionId: string,
    name: string,
    originatorClientId?: string,
    options?: { firstParty?: boolean },
  ): Promise<RuntimeMcpServerRemoveResult>;

  manageMcpServer(
    serverName: string,
    action: 'approve' | 'enable' | 'disable' | 'authenticate' | 'clear-auth',
    originatorClientId: string | undefined,
  ): Promise<{
    serverName: string;
    action: 'approve' | 'enable' | 'disable' | 'authenticate' | 'clear-auth';
    ok: true;
    changed?: boolean;
    messages?: string[];
    authUrl?: string;
    pending?: boolean;
  }>;

  generateWorkspaceAgent(
    description: string,
    originatorClientId: string | undefined,
  ): Promise<{
    name: string;
    description: string;
    systemPrompt: string;
  }>;

  /** Run stateless, tool-free generation in the resolved workspace runtime. */
  generateWorkspaceContent?(
    prompt: string,
    signal: AbortSignal,
    originatorClientId: string | undefined,
    options?: BridgeWorkspaceGenerationOptions,
  ): AsyncIterable<BridgeWorkspaceGenerationStreamEvent>;

  /**
   * Tear down a session — kill the child, drop from maps, publish
   * `session_died`. Idempotent on already-dead sessions.
   *
   * `requireZeroAttaches: true` makes the call a no-op when at
   * least one other client has called `spawnOrAttach` for this
   * entry and got `attached: true`.
   *
   * Returns true only when this call removed the live session.
   */
  killSession(
    sessionId: string,
    opts?: { requireZeroAttaches?: boolean },
  ): Promise<boolean>;

  /**
   * Roll back a prior attach: decrement `attachCount` and reap if the
   * session has no other live attaches/subscribers.
   */
  detachClient(sessionId: string, clientId?: string): Promise<void>;

  /** Release detached grace entries, oldest first, under daemon memory pressure. */
  releaseDetachedRetainedSessions?(): Promise<void>;

  /**
   * Suspend one disconnected ACP registration for designated workflow
   * approvals while its foreground prompt finishes. Returns the release
   * callback used on stream reattach or before detaching that registration.
   */
  suspendClientWorkflowApprovals(
    sessionId: string,
    clientId: string,
  ): (() => void) | undefined;

  /** Test/inspection hook: number of live sessions. */
  readonly sessionCount: number;

  /**
   * Whether an ACP channel of any engine is currently live (spawned and not
   * dying). Distinct from `sessionCount > 0`: a channel can be live with zero
   * attached sessions during the cold-spawn window, and conversely a
   * killed channel may briefly retain sessions before reaping.
   */
  isChannelLive(): boolean;

  /**
   * Whether the channel that serves workspace control is live: Legacy on a
   * paired Bridge. Consumers that talk to workspace control (the workspace
   * service's `acpChannelLive` fields, preheat results) use this. Bridges that
   * omit it have one channel, so `isChannelLive()` answers the same question.
   */
  isWorkspaceControlLive?(): boolean;

  /**
   * Atomic physical lifecycle snapshot. Optional only for compatibility with
   * older injected/embedded Bridge implementations; hosts must not advertise
   * workspace runtime control when it is absent.
   */
  getWorkspaceRuntimeLifecycleSnapshot?(): BridgeWorkspaceRuntimeLifecycleSnapshot;

  getRuntimeStopSnapshot?(): BridgeRuntimeStopSnapshot;
  /** Captured cleanup completion; may outlive a failed stop response. */
  getRuntimeStopCompletion?(): Promise<BridgeRuntimeStopResult> | undefined;
  stopWorkspaceRuntime?(
    request: BridgeRuntimeStopRequest,
    timeoutMs?: number,
  ): Promise<BridgeRuntimeStopResult>;

  getIdleChannelCandidate?(): BridgeIdleChannelCandidate | undefined;
  reclaimIdleChannel?(
    candidate: BridgeIdleChannelCandidate,
    signal?: AbortSignal,
  ): Promise<boolean>;

  /** Number of sessions with an active prompt. */
  readonly activePromptCount: number;

  /** Whether daemon-owned or child-reported Session work is unsettled. */
  readonly activeWork: boolean;

  /**
   * How much of `activeWork` this runtime can vouch for, as counts rather than
   * a grade.
   *
   * Counts, because the daemon-wide grade cannot be assembled from per-runtime
   * grades: a runtime with zero Sessions vouches for everything it has and is
   * therefore vacuously complete, which must not count as evidence that some
   * *other* runtime's unreported Sessions are covered. Summing counts and
   * grading once at the end is the only composition that gets that right.
   *
   * A Session counts as covered only when its owning channel negotiated
   * reporting, reports every category, and its last snapshot is still inside
   * the freshness window, or when it is a daemon-owned private thread whose
   * activity the bridge tracks directly. Without this a controller cannot tell
   * "nothing is running" from "nobody told me what is running", and those must
   * not lead to the same decision.
   */
  readonly activeWorkCoverage: {
    /** Live Sessions in this runtime, including private threads. */
    total: number;
    /** Of those, how many `activeWork` actually speaks for. */
    covered: number;
    /** Of those, how many sit on a channel that negotiated reporting at all.
     *  Zero is what distinguishes `none` from `partial`. */
    onNegotiatedChannel: number;
    /** Epoch ms of the oldest snapshot among the *covered* Sessions, or null
     *  when none are covered. Diagnostic: the freshness decision is already
     *  folded into `covered`, because only the daemon knows each channel's
     *  negotiated cadence. */
    oldestCoveredReportAt: number | null;
  };

  /** Queued prompts across all sessions — accepted but not yet dispatched,
   *  excluding the one running per session — i.e. the queue-depth gauge for the
   *  Daemon Status charts (distinct from `activePromptCount`). Optional: a
   *  bridge injected via `RunQwenServeDeps.bridge` may predate these Daemon
   *  Status hooks, so the sampler treats them as absent (→ 0 / skipped). */
  readonly pendingPromptTotal?: number;

  /** Number of live ACP channels (spawned and not dying): one per engine
   *  that has a child, so up to two on a paired Bridge. Optional — see
   *  {@link pendingPromptTotal}; absent means at most one. */
  readonly liveChannelCount?: number;

  /** Latest self-reported ACP-child rss/cpu (Daemon Status child-resource
   *  chart), or undefined before the first successful poll / when no child is
   *  live. On a paired Bridge it combines the fresh reading of each live
   *  child: rss and cpu are summed, the age is the oldest, heap marks keep
   *  their maxima. Synchronous cache read for the metrics sampler. Optional —
   *  see {@link pendingPromptTotal}. */
  getChildResourceSnapshot?():
    | {
        rssBytes: number;
        cpuPercent: number;
        /** How old this reading is, in ms. Absent on bridges predating the
         *  field — see {@link pendingPromptTotal} — so a caller aggregating
         *  several children must treat it as unknown rather than as fresh. */
        ageMs?: number;
        /** The child's lifetime old-generation high-water marks. Absent when
         *  the child does not report them — a child predating the fields, or
         *  one spawned outside the daemon. Never substituted with zeros: a
         *  measured zero and an unmeasured child are different claims, and
         *  only the first may be read as "this child needed no heap". */
        heap?: ChildHeapReport;
        /** How many children the reading covers. Absent on bridges predating
         *  the field, which cover exactly one. */
        children?: number;
        /** How many of those children contributed to `heap`. Absent on
         *  bridges predating the field: one when `heap` is present. */
        heapReported?: number;
      }
    | undefined;
  /** Poll each live child's resource extMethod and refresh the cache that
   *  {@link getChildResourceSnapshot} reads. Fired fire-and-forget by the
   *  sampler each tick. Optional — see {@link pendingPromptTotal}. */
  refreshChildResource?(): Promise<void>;

  /**
   * Epoch-ms timestamp of the last "activity" event (prompt start/end,
   * session spawn/restore). `null` when the daemon has never processed
   * any activity since boot.
   */
  readonly lastActivityAt: number | null;

  /**
   * Milliseconds since the last activity event (`Date.now() - lastActivityAt`).
   * `null` when no activity has occurred since boot. Computed atomically to
   * avoid race windows between reading `lastActivityAt` and `Date.now()`.
   */
  readonly idleSinceMs: number | null;

  /** Test/inspection hook: number of permission requests awaiting a vote. */
  readonly pendingPermissionCount: number;

  /**
   * Active permission mediation policy. Reflects
   * the value `runQwenServe` resolved from
   * `settings.policy.permissionStrategy` (or the
   * `'first-responder'` default). Surfaced through the
   * `/capabilities` envelope's `policy.permission` field so SDK
   * clients can feature-detect at runtime which strategy is in
   * effect, distinct from the build-supported set advertised on
   * the `permission_mediation` capability tag.
   */
  readonly permissionPolicy: PermissionPolicy;

  /**
   * Synchronous force-kill of every live channel. Called by signal
   * handlers when the operator double-taps Ctrl+C.
   */
  killAllSync(): void;

  /** Close all live child processes; called on daemon/workspace shutdown. */
  shutdown(options?: BridgeShutdownOptions): Promise<void>;

  /**
   * Eagerly spawn the ACP child so the first session doesn't pay
   * cold-start latency. Fire-and-forget; failures are logged and the
   * first session falls back to lazy spawn.
   */
  preheat(options?: {
    keepAliveMs?: number;
    signal?: AbortSignal;
  }): Promise<void>;
}

export interface BridgeShutdownOptions {
  reason?: 'daemon_shutdown' | 'workspace_removed' | 'trust_reconfigured';
}

export interface ShellCommandResult {
  exitCode: number | null;
  output: string;
  aborted: boolean;
  timedOut: boolean;
}

/** @deprecated Use `AcpSessionBridge` instead. */
export type HttpAcpBridge = AcpSessionBridge;

export interface BridgeMcpAppToolCall {
  serverName: string;
  resourceUri: string;
  name: string;
  arguments: Record<string, unknown>;
}

export type BridgeMcpAppToolResult = McpAppToolResult;
