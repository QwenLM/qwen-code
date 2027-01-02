/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isChannelWorkerClientIdHint } from '@qwen-code/acp-bridge/channelWorkerClientId';
import type { DaemonClient } from './DaemonClient.js';
import { DaemonHttpError } from './DaemonHttpError.js';
import {
  isNonBlockingAccepted,
  matchTurnEvent,
  normalizePendingPromptLimit,
  type CreateSessionRequest,
  type DaemonSseConnectReason,
  type NonBlockingPromptAccepted,
  type PromptRequest,
  type RestoreSessionRequest,
  type RestoreWorktreeSessionRequest,
  type ResumeSessionRequest,
  type SubscribeOptions,
  type WorktreeResetSessionRequest,
} from './DaemonClient.js';
import { parseDaemonBackgroundTurn } from './types.js';
import type { DaemonSessionTaskRuntimeOptions } from './task-runtime-types.js';
import type { DaemonFollowupSuggestionData } from './events.js';
import type {
  DaemonBackgroundTurn,
  DaemonForkSessionResult,
  DaemonEvent,
  DaemonMessageGroupsSnapshot,
  DaemonDeleteMessageGroupsResult,
  DaemonRewindResult,
  DaemonRewindSnapshotInfo,
  DaemonSessionBtwResult,
  DaemonSessionBtwStreamEvent,
  DaemonSessionAgentsStatus,
  DaemonAgentTrace,
  DaemonSessionArtifact,
  DaemonSessionAttachmentData,
  DaemonSessionAttachmentReference,
  DaemonSessionTranscriptPage,
  DaemonSessionTranscriptPageOptions,
  DaemonSessionTurnBookmarksResult,
  DaemonSessionTurnChapterTitleRequest,
  DaemonSessionTurnIndexPage,
  DaemonSessionTurnIndexPageOptions,
  DaemonSessionGenerationEvent,
  DaemonMidTurnMessageResult,
  DaemonMidTurnMessagesResult,
  DaemonRemoveMidTurnMessageResult,
  DaemonReorderMidTurnMessagesResult,
  DaemonSendMidTurnMessagesNowResult,
  DaemonPendingPromptsResult,
  DaemonRemovePendingPromptResult,
  DaemonSessionContextStatus,
  DaemonContinueSessionResult,
  DaemonSessionContextUsageStatus,
  DaemonSessionConfigOptionResult,
  ReasoningSelection,
  ReasoningSelectionOptions,
  DaemonSessionLspStatus,
  DaemonSessionResourcesStatus,
  DaemonSessionRecapResult,
  DaemonModRow,
  DaemonModRowAnswer,
  DaemonSessionSummary,
  DaemonShellCommandResult,
  DaemonSessionArtifactInput,
  DaemonSessionArtifactListFilter,
  DaemonSessionArtifactMutationResult,
  DaemonSessionArtifactsEnvelope,
  SessionSourceInput,
  SessionSourcesResult,
  SessionSourceUpsertResult,
  SessionSourceRemoveResult,
  DaemonSessionState,
  DaemonSession,
  DaemonRestoredSession,
  DaemonSessionStatsStatus,
  DaemonSessionSupportedCommandsStatus,
  DaemonSessionCancelableTaskKind,
  DaemonSessionTaskRuntimeStatus,
  DaemonSessionTasksStatus,
  DaemonSessionWorkflowTaskStatus,
  DaemonWorkflowActionInput,
  DaemonSessionWorkflowTasksStatus,
  DaemonSessionSavedWorkflowStatus,
  HeartbeatResult,
  GoalControlRequest,
  GoalStateResponse,
  DaemonSessionGoalStageAckRequest,
  DaemonSessionGoalStagesResponse,
  DaemonSessionTeamQuery,
  DaemonSessionTeamResponse,
  DaemonSessionSwarmQuery,
  DaemonSessionSwarmResponse,
  DaemonSessionSwarmActivateRequest,
  DaemonSessionSwarmStopResponse,
  DaemonSessionSwarmPostRequest,
  DaemonSessionSwarmPostResponse,
  DaemonSessionSwarmDirectRequest,
  DaemonSessionSwarmDirectResponse,
  PermissionResponse,
  PromptContentBlock,
  PromptResult,
  RateSessionTurnResult,
  SetModelResult,
  SessionMetadataResult,
} from './types.js';
import type {
  CreateStandaloneSessionOptions,
  DaemonRestoredStandaloneSession,
  RestoreStandaloneSessionRequest,
} from './standalone-sessions.js';

// Valid request token that cannot equal the daemon's randomUUID epoch. A
// positive cursor without provenance must trigger the existing epoch-mismatch
// replay path before any frames are filtered. Older daemons ignore the token
// and retain their numeric replay behavior.
const UNPAIRED_CURSOR_EPOCH = 'unpaired-cursor-epoch';

/** Compacted replay snapshot returned by the daemon on session load. */
export interface DaemonReplaySnapshot {
  compactedReplay: DaemonEvent[];
  liveJournal: DaemonEvent[];
  lifecycleReplay?: DaemonEvent[];
  lifecycleReplayIncomplete?: boolean;
}

/** Standalone session metadata supplied by a host without a local workspace. */
export type StandaloneSessionMetadata = Omit<DaemonSession, 'workspaceCwd'> & {
  sourceType: 'standalone';
  context: { kind: 'standalone' };
  workspaceCwd?: string;
};

export interface DaemonSessionClientOptions {
  client: DaemonClient;
  session: DaemonSession | StandaloneSessionMetadata;
  /** True when load/resume attached to a session with an in-flight prompt. */
  hasActivePrompt?: boolean;
  /** ACP state returned by load/resume; empty for create/attach clients. */
  state?: DaemonSessionState;
  /**
   * Seed replay state for callers that persisted the last seen SSE event id.
   * When omitted, the first event subscription starts live. Values must be
   * finite, non-negative integers because the daemon uses these ids as
   * `Last-Event-ID` resume cursors.
   */
  lastEventId?: number;
  /**
   * Epoch token of the event bus that produced `lastEventId` (the
   * `eventEpoch` field of load/resume responses). Paired with the cursor
   * on every subscription so a daemon restart is detected as an epoch
   * mismatch instead of a numeric guess. A positive cursor without an epoch
   * requests resynchronization from epoch-aware daemons; older daemons retain
   * numeric replay. The first subscription learns the current epoch from the
   * `X-Qwen-Event-Epoch` response header when available.
   */
  eventEpoch?: string;
  /** Compacted replay snapshot from daemon load response. */
  replaySnapshot?: DaemonReplaySnapshot;
  /** True when the load response explicitly carried both replay arrays. */
  replaySnapshotComplete?: boolean;
  /** True when persisted replay was only partially reconstructed. */
  replayPartial?: boolean;
  /** Diagnostic for a partial persisted replay. */
  replayError?: string;
  /** True when older persisted records precede the replay snapshot. */
  historyHasMore?: boolean;
  /**
   * Fallback pagination anchor from the daemon: the oldest
   * `qwen.session.recordId` in the last persisted transcript page,
   * read from the transcript when the replay
   * snapshot's `history_truncated` marker carries none (live sessions
   * whose in-flight turn capped the journal before any turn boundary).
   * Clients use it as `beforeRecordId` when no recordId is available
   * in the retained window.
   */
  historyAnchorRecordId?: string;
  /** Optional source-projection boundary from the full load snapshot. */
  replayProjectionWatermark?: number;
  /**
   * True when the daemon reported publication retention or compaction failure.
   * Consumers should prefer the full transcript over the snapshot when set.
   */
  replayDegraded?: boolean;
  /** Restored artifact snapshot embedded in the load/resume response. */
  restoredArtifacts?: DaemonSessionArtifact[];
  /** Persisted follow-up suggestion embedded in an idle load response. */
  restoredFollowupSuggestion?: DaemonFollowupSuggestionData;
  /**
   * Local per-session prompt cap. The counter is shared with the parent
   * `DaemonClient`; other session clients using the same parent instance
   * contend on the same count. Set to `null`, `0`, or `Infinity` to disable
   * the local guard. Server-side admission still applies.
   */
  maxPendingPromptsPerSession?: number | null;
  /** Worker role hint retained so a client-id heal re-arms the same role. */
  registrationHint?: string;
}

export type DaemonSessionRestoreStrategy =
  | { kind: 'workspace'; workspaceCwd: string }
  | { kind: 'standalone' };

export interface DaemonSessionSubscribeOptions
  extends Omit<
    SubscribeOptions,
    'clientId' | 'workspaceCwd' | 'previousSseStreamId' | 'onSseStreamAccepted'
  > {
  /**
   * Reuse this client's last seen SSE event id when `lastEventId` is not
   * supplied. Defaults to true so reconnecting client adapters get replay
   * behavior without carrying the id through every call.
   */
  resume?: boolean;
}

function isSessionAttachmentReference(
  value: unknown,
): value is DaemonSessionAttachmentReference {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    (record['type'] === 'image' || record['type'] === 'resource') &&
    typeof record['attachmentId'] === 'string' &&
    record['attachmentId'].length > 0 &&
    typeof record['mimeType'] === 'string' &&
    record['mimeType'].length > 0 &&
    (record['type'] !== 'image' || record['mimeType'].startsWith('image/')) &&
    typeof record['size'] === 'number' &&
    Number.isSafeInteger(record['size']) &&
    record['size'] >= 0 &&
    (record['type'] !== 'image' || record['size'] > 0)
  );
}

const MAX_ATTACHMENT_CACHE_BYTES = 32 * 1024 * 1024;
const MAX_ATTACHMENT_CACHE_ENTRIES = 128;

function createStandaloneRestoredClient(
  client: DaemonClient,
  restored: DaemonRestoredStandaloneSession,
  includeReplay: boolean,
): DaemonSessionClient {
  const {
    state,
    hasActivePrompt,
    compactedReplay,
    liveJournal,
    lifecycleReplay,
    lifecycleReplayIncomplete,
    historyHasMore,
    historyAnchorRecordId,
    replayProjectionWatermark,
    replayDegraded,
    partial,
    replayError,
    lastEventId,
    eventEpoch,
    artifacts,
    followupSuggestion,
    ...session
  } = restored;
  return new DaemonSessionClient({
    client,
    session,
    hasActivePrompt,
    state,
    lastEventId: lastEventId ?? 0,
    eventEpoch,
    restoredArtifacts: artifacts,
    restoredFollowupSuggestion: followupSuggestion,
    ...(includeReplay
      ? {
          replaySnapshot: {
            compactedReplay: compactedReplay ?? [],
            liveJournal: liveJournal ?? [],
            ...(lifecycleReplay !== undefined ? { lifecycleReplay } : {}),
            ...(lifecycleReplayIncomplete !== undefined
              ? { lifecycleReplayIncomplete }
              : {}),
          },
          replaySnapshotComplete:
            Array.isArray(compactedReplay) && Array.isArray(liveJournal),
          replayPartial: partial === true,
          replayError,
          historyHasMore,
          historyAnchorRecordId,
          replayProjectionWatermark,
          replayDegraded,
        }
      : {}),
  });
}

/**
 * Session-scoped wrapper around `DaemonClient`.
 *
 * `DaemonClient` mirrors the raw HTTP API and requires a `sessionId` on each
 * method. `DaemonSessionClient` is the adapter-facing layer for TUI, channel,
 * IDE, and web backends: it binds one daemon session, forwards the existing
 * Stage 1 routes, and preserves SSE replay state. It intentionally does not
 * interpret daemon event payloads; typed event reducers belong to the protocol
 * schema layer — see `asKnownDaemonEvent` and `reduceDaemonSessionEvent` in
 * `./events.js` for the typed consumption surface.
 */
export class DaemonSessionClient {
  readonly client: DaemonClient;
  readonly session: DaemonSession;
  readonly restoreStrategy: DaemonSessionRestoreStrategy;
  readonly state: DaemonSessionState;
  /**
   * Not `readonly`: {@link consumeReplaySnapshot} swaps it for an empty
   * snapshot once the provider has injected it into the transcript store,
   * releasing the raw wire events (tens of MiB on busy sessions) instead of
   * retaining them for the session client's lifetime.
   */
  replaySnapshot: DaemonReplaySnapshot;
  readonly replaySnapshotComplete: boolean;
  readonly replayPartial: boolean;
  readonly replayError: string | undefined;
  readonly hasActivePrompt: boolean;
  readonly backgroundTurn?: DaemonBackgroundTurn;
  readonly hasRunningBackgroundTasks?: boolean;
  readonly historyHasMore: boolean;
  /**
   * Fallback pagination anchor from the daemon load response (see
   * {@link DaemonSessionClientOptions.historyAnchorRecordId}). Undefined
   * when the retained window already carries a recordId or the daemon
   * could not read one from the persisted transcript.
   */
  readonly historyAnchorRecordId: string | undefined;
  /** Snapshot observation only; not advanced with the live SSE cursor. */
  readonly replayProjectionWatermark: number | undefined;
  /**
   * True when the load response flagged the replay snapshot as degraded
   * (`replayDegraded` — publication retention or compaction failed, so
   * `replaySnapshot` may lag behind live events). Prefer the full
   * transcript (see `fullTranscriptAvailable`) when set.
   */
  readonly replayDegraded: boolean;
  /** Restored artifact snapshot from the load/resume response, if embedded. */
  readonly restoredArtifacts?: DaemonSessionArtifact[];
  /** Persisted follow-up suggestion from an idle load response, if embedded. */
  readonly restoredFollowupSuggestion?: DaemonFollowupSuggestionData;
  private lastSeenEventId: number | undefined;
  /**
   * Epoch token paired with {@link lastSeenEventId}. Seeded from the
   * load/resume/create response when available, refreshed from every
   * subscription's `X-Qwen-Event-Epoch` response header.
   */
  private lastSeenEpoch: string | undefined;
  private cursorEpochReset = false;
  private hasAcceptedRestStream = false;
  private lastAcceptedRestStreamId: string | undefined;
  private subscriptionActive = false;
  private eventStreamReady = false;
  private eventStreamReadiness?: EventTarget;
  /** In-flight `reattach()` so concurrent prompts re-register only once. */
  private reattaching?: Promise<void>;
  private generatedUiReadGeneration = 0;
  private generatedUiRevocationRevision = 0;
  private readonly generatedUiRevocationListeners = new Set<
    (revision: number) => void
  >();
  private cancelling?: Promise<void>;
  private readonly promptLimit: number;
  private readonly attachmentCache = new Map<
    string,
    {
      pending: Promise<DaemonSessionAttachmentData>;
      size: number;
      attachmentId: string;
    }
  >();
  private attachmentCacheBytes = 0;
  private readonly attachmentCacheSignalIds = new WeakMap<
    AbortSignal,
    number
  >();
  private nextAttachmentCacheSignalId = 0;
  private readonly registrationHint?: string;
  private readonly _pendingPrompts = new Map<
    string,
    {
      resolve: (r: PromptResult) => void;
      reject: (e: unknown) => void;
    }
  >();

  constructor(opts: DaemonSessionClientOptions) {
    this.client = opts.client;
    const workspaceCwd = opts.session.workspaceCwd ?? '';
    this.restoreStrategy =
      opts.session.sourceType === 'standalone' &&
      'context' in opts.session &&
      opts.session.context?.kind === 'standalone'
        ? { kind: 'standalone' }
        : { kind: 'workspace', workspaceCwd };
    this.session = { ...opts.session, workspaceCwd };
    this.updateGeneratedUi(this.session.generatedUi);
    this.state = { ...(opts.state ?? {}) };
    this.hasActivePrompt = opts.hasActivePrompt ?? false;
    this.backgroundTurn = parseDaemonBackgroundTurn(
      opts.session.backgroundTurn,
    );
    this.hasRunningBackgroundTasks = opts.session.hasRunningBackgroundTasks;
    this.historyHasMore = opts.historyHasMore ?? false;
    this.historyAnchorRecordId = opts.historyAnchorRecordId;
    this.replayProjectionWatermark = opts.replayProjectionWatermark;
    this.replayDegraded = opts.replayDegraded ?? false;
    this.restoredArtifacts = opts.restoredArtifacts;
    this.restoredFollowupSuggestion = opts.restoredFollowupSuggestion;
    this.replaySnapshot = opts.replaySnapshot ?? {
      compactedReplay: [],
      liveJournal: [],
    };
    this.replaySnapshotComplete = opts.replaySnapshotComplete ?? false;
    this.replayPartial = opts.replayPartial ?? false;
    this.replayError = opts.replayError;
    this.lastSeenEventId = validateLastEventId(opts.lastEventId);
    this.lastSeenEpoch = opts.eventEpoch;
    this.promptLimit =
      opts.maxPendingPromptsPerSession === undefined
        ? opts.client.maxPendingPromptsPerSession
        : normalizePendingPromptLimit(opts.maxPendingPromptsPerSession);
    this.registrationHint = workerRegistrationHint(opts.registrationHint);
  }

  /** Replays the latest confirmed denial so late subscribers cannot miss it. */
  subscribeGeneratedUiRevocation(listener: (revision: number) => void) {
    this.generatedUiRevocationListeners.add(listener);
    if (this.generatedUiRevocationRevision > 0)
      listener(this.generatedUiRevocationRevision);
    return () => {
      this.generatedUiRevocationListeners.delete(listener);
    };
  }

  private updateGeneratedUi(status: DaemonSession['generatedUi']) {
    this.session.generatedUi = status;
    if (status?.version !== 1 || status.enabled !== false) return;
    const revision = ++this.generatedUiRevocationRevision;
    for (const listener of this.generatedUiRevocationListeners)
      listener(revision);
  }

  /**
   * Creates a new daemon session or attaches to an existing matching session.
   */
  static async createOrAttach(
    client: DaemonClient,
    req: CreateSessionRequest = {},
    clientId?: string,
  ): Promise<DaemonSessionClient> {
    const session = await client.createOrAttachSession(req, clientId);
    // Seed the first subscription from the daemon replay ring whenever
    // events can fire during the session-creation window — otherwise
    // they land in the per-session ring before the consumer's first
    // `events()` call and never reach the live stream.
    //
    // Two such windows exist today:
    // - **Newly-created sessions** (`session.attached === false`): the
    //   child's `newSession` handler runs MCP discovery synchronously
    //   in legacy blocking mode and as background work in progressive
    //   mode. The daemon's `mcp_budget_warning` / `mcp_child_refused_batch`
    //   push events fire during this window and are buffered on
    //   `BridgeClient.earlyEvents` until `byId.set` runs, then drained
    //   into the per-session bus before `spawnOrAttach` returns. The
    //   guardrail events advertised via `mcp_guardrail_events` are
    //   useless without this seed because they predate any live
    //   subscription.
    // - **Carve-out**: attach-time `modelServiceId` and
    //   `approvalMode` changes are reported on SSE, not only the
    //   create/attach HTTP response. The original carve-out covered
    //   just model changes; approval-mode changes have the same
    //   pre-subscription event window. The unified rule below subsumes
    //   newly-created sessions while preserving re-attach semantics for
    //   callers without attach-time state changes.
    //
    // The daemon treats Last-Event-ID: 0 as "replay from the beginning
    // of the bounded ring"; if older events have already been evicted,
    // clients receive the retained suffix and continue live from there.
    const lastEventId =
      !session.attached || req.modelServiceId || req.approvalMode
        ? 0
        : undefined;
    return new DaemonSessionClient({
      client,
      session,
      hasActivePrompt: session.hasActivePrompt,
      lastEventId,
      // Newer daemons may stamp the bus epoch on the create/attach
      // response; older ones don't — the first subscription then learns it
      // from the `X-Qwen-Event-Epoch` response header.
      eventEpoch: session.eventEpoch,
      registrationHint: workerRegistrationHint(clientId),
    });
  }

  /**
   * Loads an existing daemon session and seeds the first event subscription
   * from the start of the daemon replay ring so history replay frames emitted
   * during `session/load` are visible to this client.
   */
  static async load(
    client: DaemonClient,
    sessionId: string,
    req: RestoreSessionRequest = {},
    clientId?: string,
  ): Promise<DaemonSessionClient> {
    const restored = await client.loadSession(sessionId, req, clientId);
    return this.fromRestoredSession(
      client,
      restored,
      req.signal,
      workerRegistrationHint(clientId),
    );
  }

  /**
   * Resumes an existing daemon session without requesting history replay.
   * When the daemon returns a watermark (`lastEventId`), uses it as the
   * initial SSE cursor. Falls back to 0 for older daemons so
   * post-resume events (e.g. `available_commands_update`) are captured.
   */
  static async resume(
    client: DaemonClient,
    sessionId: string,
    req: ResumeSessionRequest = {},
    clientId?: string,
  ): Promise<DaemonSessionClient> {
    const {
      state,
      hasActivePrompt,
      lastEventId: serverLastEventId,
      eventEpoch,
      artifacts,
      ...session
    } = await client.resumeSession(sessionId, req, clientId);
    return new DaemonSessionClient({
      client,
      session,
      hasActivePrompt,
      state,
      lastEventId: serverLastEventId ?? 0,
      eventEpoch,
      restoredArtifacts: artifacts,
      registrationHint: workerRegistrationHint(clientId),
    });
  }

  /**
   * Transfer a worktree session's checkout ownership to a fresh replacement
   * session and return a client bound to the replacement's identity. Only a
   * channel-worker hint is forwarded as `X-Qwen-Client-Id`. A fresh transfer
   * always mints and registers an owner-style `clientId` for the replacement
   * and returns that minted id in the body; the hint is not registered itself
   * (an idempotent resume of a committed transfer returns none). Callers must
   * also pass `sourceType: 'channel'` in `req` — the route does not inherit
   * source metadata — for the replacement to be treated as a channel session
   * and qualify for capacity eviction and idle-TTL reaping.
   * That client carries whatever minted `clientId` the response had. The
   * registration is not an attachment (the replacement's attach count is
   * unaffected), but a non-empty client registration holds immediate idle
   * cleanup off, so detach the response's minted id if you do not keep using
   * it; the idle TTL reaper can still reclaim a channel replacement even with
   * its pump attached. A registered attachment still requires the normal
   * restore surface: load or resume the replacement, passing the minted id to
   * reuse that registration instead of adding a second one. The replacement is
   * a brand-new conversation; the
   * superseded session keeps its transcript on the daemon and is never
   * restored again (its restore surfaces `worktree_session_superseded`). The
   * existing reattach identity guard applies to the replacement client
   * unchanged.
   */
  static async resetWorktree(
    client: DaemonClient,
    sessionId: string,
    req: WorktreeResetSessionRequest = {},
    clientId?: string,
  ): Promise<DaemonSessionClient> {
    const hint = workerRegistrationHint(clientId);
    const session = await client.resetWorktreeSession(sessionId, req, hint);
    return new DaemonSessionClient({
      client,
      session,
      hasActivePrompt: session.hasActivePrompt,
      // The replacement is freshly created: seed from the start of its bus
      // so events fired during the transfer window are not skipped.
      lastEventId: 0,
      eventEpoch: session.eventEpoch,
      registrationHint: hint,
    });
  }

  /**
   * Restore this session's retained worktree, preserving its workspace owner.
   * The server performs snapshot selection and ordinary session loading before
   * this returns a client whose replay starts at the server's last event id.
   */
  static async restoreWorktree(
    client: DaemonClient,
    sessionId: string,
    req: RestoreWorktreeSessionRequest = {},
    clientId?: string,
  ): Promise<DaemonSessionClient> {
    const restored = await client.restoreWorktreeSession(
      sessionId,
      req,
      clientId,
    );
    return this.fromRestoredSession(
      client,
      restored,
      req.signal,
      workerRegistrationHint(clientId),
    );
  }

  private static async fromRestoredSession(
    client: DaemonClient,
    restored: DaemonRestoredSession,
    signal?: AbortSignal,
    registrationHint?: string,
  ): Promise<DaemonSessionClient> {
    const replaySnapshotComplete =
      Array.isArray(restored.compactedReplay) &&
      Array.isArray(restored.liveJournal);
    const {
      state,
      hasActivePrompt,
      compactedReplay,
      liveJournal,
      lifecycleReplay,
      lifecycleReplayIncomplete,
      historyHasMore,
      historyAnchorRecordId,
      replayProjectionWatermark,
      replayDegraded,
      partial,
      replayError,
      lastEventId: serverLastEventId,
      eventEpoch,
      artifacts,
      followupSuggestion,
      ...session
    } = restored;
    const result = new DaemonSessionClient({
      client,
      session,
      hasActivePrompt,
      state,
      lastEventId: serverLastEventId ?? 0,
      eventEpoch,
      restoredArtifacts: artifacts,
      restoredFollowupSuggestion: followupSuggestion,
      replaySnapshot: {
        compactedReplay: compactedReplay ?? [],
        liveJournal: liveJournal ?? [],
        ...(lifecycleReplay !== undefined ? { lifecycleReplay } : {}),
        ...(lifecycleReplayIncomplete !== undefined
          ? { lifecycleReplayIncomplete }
          : {}),
      },
      replaySnapshotComplete,
      replayPartial: partial === true,
      replayError,
      historyHasMore,
      historyAnchorRecordId,
      replayProjectionWatermark,
      replayDegraded,
      ...(registrationHint !== undefined ? { registrationHint } : {}),
    });
    await result.hydrateReplaySnapshot(signal);
    return result;
  }

  static async createStandalone(
    client: DaemonClient,
    options: CreateStandaloneSessionOptions = {},
  ): Promise<DaemonSessionClient> {
    const session = await client.createStandaloneSession(options);
    return new DaemonSessionClient({
      client,
      session,
      hasActivePrompt: session.hasActivePrompt,
      lastEventId: 0,
      eventEpoch: session.eventEpoch,
    });
  }

  static async loadStandalone(
    client: DaemonClient,
    sessionId: string,
    request: RestoreStandaloneSessionRequest = {},
    clientId?: string,
  ): Promise<DaemonSessionClient> {
    const restored = await client.loadStandaloneSession(
      sessionId,
      request,
      clientId,
    );
    const result = createStandaloneRestoredClient(client, restored, true);
    await result.hydrateReplaySnapshot();
    return result;
  }

  static async resumeStandalone(
    client: DaemonClient,
    sessionId: string,
    request: RestoreStandaloneSessionRequest = {},
    clientId?: string,
  ): Promise<DaemonSessionClient> {
    const restored = await client.resumeStandaloneSession(
      sessionId,
      request,
      clientId,
    );
    return createStandaloneRestoredClient(client, restored, false);
  }

  get sessionId(): string {
    return this.session.sessionId;
  }

  get workspaceCwd(): string {
    return this.session.workspaceCwd;
  }

  get attached(): boolean {
    return this.session.attached;
  }

  get clientId(): string | undefined {
    return this.session.clientId;
  }

  get worktree(): DaemonSession['worktree'] {
    return this.session.worktree;
  }

  get worktreeState(): DaemonSession['worktreeState'] {
    return this.session.worktreeState;
  }

  get branch(): DaemonSession['branch'] {
    return this.session.branch;
  }

  /**
   * Only present on a fresh spawn (`attached: false`) that carried
   * `modelServiceId` or `startupConfig`; an attach omits the key or, when
   * it coalesced with an in-flight spawn, reports the spawn owner's
   * outcome. Startup preparation succeeds only with true; legacy false
   * means the switch was rejected (surfaced via `model_switch_failed`)
   * and the session uses the agent default model.
   */
  get modelApplied(): DaemonSession['modelApplied'] {
    return this.session.modelApplied;
  }

  get planModeApplied(): DaemonSession['planModeApplied'] {
    return this.session.planModeApplied;
  }

  get displayName(): DaemonSession['displayName'] {
    return this.session.displayName;
  }

  get startupConfigApplied(): DaemonSession['startupConfigApplied'] {
    return this.session.startupConfigApplied;
  }

  get lastEventId(): number | undefined {
    return this.lastSeenEventId;
  }

  get eventEpoch(): string | undefined {
    return this.lastSeenEpoch;
  }

  /**
   * Returns the retained replay snapshot and drops the client's reference
   * to it. Call once the snapshot has been injected into a transcript
   * store; the raw wire events are no longer needed (SSE continues from
   * `lastEventId`, and older history is served by pagination) and can
   * otherwise pin tens of MiB per session client.
   */
  consumeReplaySnapshot(): DaemonReplaySnapshot {
    const snapshot = this.replaySnapshot;
    this.replaySnapshot = { compactedReplay: [], liveJournal: [] };
    return snapshot;
  }

  setLastEventId(lastEventId: number | undefined): void {
    this.lastSeenEventId = validateLastEventId(lastEventId);
  }

  /** Wait for an accepted live stream before a submission that has no admission cursor. */
  async waitForEventStream(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.eventStreamReady) return;
    const readiness = (this.eventStreamReadiness ??= new EventTarget());
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        readiness.removeEventListener('ready', onReady);
        signal?.removeEventListener('abort', onAbort);
      };
      const onReady = () => {
        cleanup();
        resolve();
      };
      const onAbort = () => {
        cleanup();
        reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(
          new DOMException(
            'Timed out waiting for event stream',
            'TimeoutError',
          ),
        );
      }, 30_000);
      readiness.addEventListener('ready', onReady, { once: true });
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  async prompt(
    req: PromptRequest,
    signal?: AbortSignal,
  ): Promise<PromptResult> {
    signal?.throwIfAborted();
    // The shared SSE pump cannot replay a settled turn or distinguish two
    // waiters for the same ID. Reject before reserving a slot or dispatching.
    if (req.promptId !== undefined) {
      throw new Error(
        'Use submitPrompt() for caller-supplied promptId and reconcile by turn ID',
      );
    }
    if (!this.subscriptionActive) {
      return await this.withClientIdSelfHeal(() =>
        this.client.prompt(this.sessionId, req, signal, this.clientId),
      );
    }

    const releaseAdmission = this.client.reservePromptSlot(
      this.sessionId,
      this.promptLimit,
    );
    let accepted: NonBlockingPromptAccepted | PromptResult;
    try {
      accepted = await this.withClientIdSelfHeal(() =>
        this.client.promptNonBlocking(
          this.sessionId,
          req,
          signal,
          this.clientId,
        ),
      );
      if (!isNonBlockingAccepted(accepted)) {
        releaseAdmission();
        return accepted;
      }
      if (!this.subscriptionActive) {
        throw Error('SSE stream ended');
      }
    } catch (err) {
      releaseAdmission();
      throw err;
    }

    return new Promise<PromptResult>((resolve, reject) => {
      const onAbort = () => {
        const pending = this._pendingPrompts.get(accepted.promptId);
        if (pending && this._pendingPrompts.delete(accepted.promptId)) {
          this.client
            .cancel(this.sessionId, this.clientId, {
              cancelReason: 'interrupted',
            })
            .catch(() => {});
          pending.reject(
            signal!.reason ?? new DOMException('Aborted', 'AbortError'),
          );
        }
      };
      const cleanup = () => signal?.removeEventListener('abort', onAbort);
      this._pendingPrompts.set(accepted.promptId, {
        resolve: (r) => {
          cleanup();
          releaseAdmission();
          resolve(r);
        },
        reject: (e) => {
          cleanup();
          releaseAdmission();
          reject(e);
        },
      });
      if (signal?.aborted) {
        onAbort();
      } else {
        signal?.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  /**
   * Submit a prompt and return as soon as the daemon accepts it.
   *
   * This is admission-only: it does not reserve a client-side prompt slot,
   * register the prompt in `_pendingPrompts`, or wait for the matching
   * `turn_complete` / `turn_error` SSE event. Callers that need final turn
   * results should use `prompt()` or manage SSE terminal events themselves.
   * `beforeDispatch` can reject a stale caller before each HTTP attempt,
   * including the retry after client registration recovery. An asynchronous
   * caller revalidation must settle before the request is sent. Abortion
   * interrupts that asynchronous wait as well.
   */
  async submitPrompt(
    req: PromptRequest,
    signal?: AbortSignal,
    beforeDispatch?: (clientId: string | undefined) => void | Promise<void>,
  ): Promise<NonBlockingPromptAccepted> {
    const accepted = await this.withClientIdSelfHeal(async () => {
      let guardedClientId: string | undefined;
      do {
        if (signal?.aborted) throw signal.reason;
        guardedClientId = this.clientId;
        if (beforeDispatch && signal) {
          // A signal must also settle an asynchronous caller guard before the
          // transport has a request it could abort.
          await this.waitForCallerAbort(
            () => beforeDispatch(guardedClientId),
            signal,
          );
        } else if (beforeDispatch) {
          await beforeDispatch(guardedClientId);
        }
      } while (guardedClientId !== this.clientId);
      if (signal?.aborted) throw signal.reason;
      return this.client.promptNonBlocking(
        this.sessionId,
        req,
        signal,
        guardedClientId,
      );
    }, signal);
    if (!isNonBlockingAccepted(accepted)) {
      throw new Error('Expected non-blocking prompt acceptance');
    }
    return accepted;
  }

  /** Return continuation admission; terminal results arrive on the event stream. */
  async continueSession(
    signal?: AbortSignal,
    options: { confirmCancellation?: string } = {},
  ): Promise<DaemonContinueSessionResult> {
    signal?.throwIfAborted();
    return await this.withClientIdSelfHeal(() =>
      this.client.continueSession(this.sessionId, {
        clientId: this.clientId,
        signal,
        confirmCancellation: options.confirmCancellation,
      }),
    );
  }

  async uploadAttachment(
    data: Blob,
    name: string,
    mimeType: string,
    signal?: AbortSignal,
    onProgress?: (acknowledgedBytes: number) => void,
  ): Promise<DaemonSessionAttachmentReference> {
    return await this.withClientIdSelfHeal(() =>
      this.client.uploadSessionAttachment(
        this.sessionId,
        data,
        name,
        mimeType,
        {
          ...(signal ? { signal } : {}),
          ...(this.clientId ? { clientId: this.clientId } : {}),
          ...(onProgress ? { onProgress } : {}),
        },
      ),
    );
  }

  async readAttachment(
    attachmentId: string,
    signal?: AbortSignal,
  ): Promise<DaemonSessionAttachmentData> {
    return await this.withClientIdSelfHeal(() =>
      this.client.readSessionAttachment(this.sessionId, attachmentId, {
        ...(signal ? { signal } : {}),
        ...(this.clientId ? { clientId: this.clientId } : {}),
      }),
    );
  }

  async listAttachments(
    signal?: AbortSignal,
  ): Promise<DaemonSessionAttachmentReference[]> {
    return await this.withClientIdSelfHeal(() =>
      this.client.listSessionAttachments(this.sessionId, {
        ...(signal ? { signal } : {}),
        ...(this.clientId ? { clientId: this.clientId } : {}),
      }),
    );
  }

  async removeAttachment(
    attachmentId: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const removed = await this.withClientIdSelfHeal(() =>
      this.client.removeSessionAttachment(this.sessionId, attachmentId, {
        ...(signal ? { signal } : {}),
        ...(this.clientId ? { clientId: this.clientId } : {}),
      }),
    );
    if (removed) {
      for (const [key, cached] of this.attachmentCache) {
        if (cached.attachmentId !== attachmentId) continue;
        this.attachmentCache.delete(key);
        this.attachmentCacheBytes -= cached.size;
      }
    }
    return removed;
  }

  /**
   * Cancel only this caller's wait, preserving the caller's exact reason.
   * The operation has its own lifecycle: shared reattachment and an async
   * caller-supplied guard may still settle after the wait is cancelled.
   */
  private async waitForCallerAbort<T>(
    operation: () => Promise<T> | T,
    signal: AbortSignal,
  ): Promise<T> {
    if (signal.aborted) {
      throw signal.reason;
    }
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    aborted.catch(() => {});
    try {
      return await Promise.race([operation(), aborted]);
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  /**
   * Run a prompt-admission call, recovering from a stale `clientId`.
   *
   * A daemon restart (or session reload) wipes the daemon's in-memory client
   * registration, so a prompt sent with our now-unknown `clientId` is rejected
   * at admission with `400 invalid_client_id` (see PR #5784). That rejection
   * happens before the turn is registered, so the prompt never ran — retrying
   * cannot double-execute. We re-register to obtain a fresh `clientId` and
   * retry the admission exactly once. Any other error (and a second
   * `invalid_client_id`) propagates.
   *
   * With an abort signal, caller cancellation takes precedence over this
   * classification and preserves its exact reason.
   */
  private async withClientIdSelfHeal<T>(
    fn: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (signal?.aborted) throw signal.reason;
      if (!isInvalidClientId(err)) throw err;
      if (signal) {
        await this.waitForCallerAbort(() => this.reattach(), signal);
      } else {
        await this.reattach();
      }
      return await fn();
    }
  }

  /**
   * Re-register this client against the (already-restored) session to obtain a
   * fresh daemon-assigned `clientId`. Concurrent callers coalesce onto a single
   * in-flight `resume` so we never orphan extra registrations.
   */
  private async reattach(): Promise<void> {
    if (this.reattaching) return this.reattaching;
    const generatedUiGeneration = ++this.generatedUiReadGeneration;
    // Send no stale issued clientId so the bridge issues a fresh registration;
    // a retained worker role hint keeps the channel-worker role armed. Keep
    // the original context explicit: workspace restore resolves by cwd, while
    // standalone restore must use its dedicated route and never fall back to
    // the primary runtime.
    const resume =
      this.restoreStrategy.kind === 'standalone'
        ? this.client.resumeStandaloneSession(this.sessionId)
        : this.client.resumeSession(
            this.sessionId,
            {
              workspaceCwd: this.restoreStrategy.workspaceCwd,
            },
            this.registrationHint,
          );
    this.reattaching = resume.then(async (session) => {
      if (this.session.worktreeState === 'persisted-v1') {
        if (!session.worktree) {
          // The daemon resumed the session with no worktree object at all —
          // most often a legitimate exit (exit_worktree removes the sidecar
          // without notifying this client), but also a cleared in-memory
          // association or a provenance that skips sidecar restore. The
          // client cannot distinguish these, so it drops the cached claim and
          // lets the caller's identity gate re-establish the truth on its
          // next load or selection. The heal does not gate this call's retry:
          // `withClientIdSelfHeal` re-runs the pending operation right after
          // the reattach, so one turn can still execute in a directory this
          // client can no longer attest. A caller that requires worktree
          // attestation must re-verify it before dispatching, not rely on the
          // dropped claim. A response that still carries `worktree` metadata
          // is never treated as proof of exit.
          this.session.worktree = undefined;
          this.session.worktreeState = undefined;
        } else {
          const sameWorktree =
            session.worktreeState === 'persisted-v1' &&
            session.worktree.path === this.session.worktree?.path;
          if (!sameWorktree) {
            await this.client
              .detachSession(session.sessionId, session.clientId)
              .catch(() => {});
            throw new Error(
              `Daemon lost durable worktree identity for session ${this.sessionId}`,
            );
          }
          this.session.worktree = session.worktree;
          this.session.worktreeState = session.worktreeState;
        }
      }
      // Refresh attachment identity and capabilities without moving the SSE cursor.
      if (generatedUiGeneration === this.generatedUiReadGeneration) {
        this.updateGeneratedUi(session.generatedUi);
      }
      this.session.clientId = session.clientId;
    });
    try {
      await this.reattaching;
    } finally {
      this.reattaching = undefined;
    }
  }

  /** Stop lifecycle work while preserving recovery; use cancel() for a user stop. */
  async interrupt(): Promise<void> {
    await this.client.cancel(this.sessionId, this.clientId, {
      cancelReason: 'interrupted',
    });
  }

  async cancel(options?: { cancelReason?: 'user' }): Promise<void> {
    // Preserve the empty request body for zero-argument callers while allowing
    // UI surfaces to pass an explicit user cancellation origin.
    const cancelling =
      this.cancelling ??
      (options?.cancelReason
        ? this.client.cancel(this.sessionId, this.clientId, {
            cancelReason: options.cancelReason,
          })
        : this.client.cancel(this.sessionId, this.clientId));
    this.cancelling = cancelling;
    try {
      await cancelling;
    } finally {
      if (this.cancelling === cancelling) {
        this.cancelling = undefined;
      }
    }
  }

  retryNow(): Promise<{ skipped: boolean }> {
    return this.client.retryNow(this.sessionId, this.clientId);
  }

  /**
   * Bump the daemon's last-seen bookkeeping for this session. Adapters
   * with a long-lived view of a session (TUI/IDE/web) can fire this on
   * an interval to keep diagnostics fresh and feed future revocation
   * policy. Forwards the bound `clientId` so identified clients update
   * their per-client timestamp instead of just the session-wide one.
   */
  heartbeat(): Promise<HeartbeatResult> {
    return this.client.heartbeat(this.sessionId, this.clientId);
  }

  listSources(options?: {
    includeSessions?: boolean;
  }): Promise<SessionSourcesResult> {
    return this.client.listSessionSources(
      this.sessionId,
      this.clientId,
      options,
    );
  }

  upsertSource(source: SessionSourceInput): Promise<SessionSourceUpsertResult> {
    return this.client.upsertSessionSource(
      this.sessionId,
      source,
      this.clientId,
    );
  }

  removeSource(sourceId: string): Promise<SessionSourceRemoveResult> {
    return this.client.removeSessionSource(
      this.sessionId,
      sourceId,
      this.clientId,
    );
  }

  artifacts(
    filter?: DaemonSessionArtifactListFilter,
  ): Promise<DaemonSessionArtifactsEnvelope> {
    return this.client.listSessionArtifacts(
      this.sessionId,
      this.clientId,
      filter,
    );
  }

  addArtifact(
    artifact: DaemonSessionArtifactInput,
  ): Promise<DaemonSessionArtifactMutationResult> {
    return this.client.addSessionArtifact(
      this.sessionId,
      artifact,
      this.clientId,
    );
  }

  removeArtifact(
    artifactId: string,
  ): Promise<DaemonSessionArtifactMutationResult> {
    return this.client.removeSessionArtifact(
      this.sessionId,
      artifactId,
      this.clientId,
    );
  }

  setModel(modelId: string): Promise<SetModelResult> {
    return this.client.setSessionModel(this.sessionId, modelId, this.clientId);
  }

  /**
   * Report a per-turn satisfied/not-satisfied mark to telemetry.
   * Fire-and-forget callers should swallow failures: the mark is local UI
   * state and never depends on this call's outcome.
   */
  rateSessionTurn(
    promptId: string,
    rating: 'up' | 'down',
  ): Promise<RateSessionTurnResult> {
    return this.client.rateSessionTurn(
      this.sessionId,
      promptId,
      rating,
      this.clientId,
    );
  }

  setConfigOption(
    configId: 'reasoning_effort',
    value: ReasoningSelection,
    opts?: ReasoningSelectionOptions,
  ): Promise<DaemonSessionConfigOptionResult>;
  setConfigOption(
    configId: 'workflow_mode',
    value: 'on' | 'off',
  ): Promise<DaemonSessionConfigOptionResult>;
  async setConfigOption(
    configId: 'reasoning_effort' | 'workflow_mode',
    value: ReasoningSelection | 'on' | 'off',
    opts?: ReasoningSelectionOptions,
  ): Promise<DaemonSessionConfigOptionResult> {
    if (configId === 'workflow_mode') {
      if ((value !== 'on' && value !== 'off') || opts !== undefined) {
        throw new Error(
          'Workflow mode requires on/off and does not accept persist',
        );
      }
      return this.client.setSessionConfigOption(
        this.sessionId,
        configId,
        value,
        { clientId: this.clientId },
      );
    }
    return this.client.setSessionConfigOption(
      this.sessionId,
      configId,
      value as ReasoningSelection,
      {
        clientId: this.clientId,
        persist: opts?.persist,
        ...(opts?.persistIfUnset === true ? { persistIfUnset: true } : {}),
        ...(opts?.persistModelPreference === true
          ? { persistModelPreference: true }
          : {}),
      },
    );
  }

  getMessageGroups(): Promise<DaemonMessageGroupsSnapshot> {
    return this.client.getMessageGroups(this.sessionId);
  }

  deleteMessageGroups(
    snapshot: string,
    groupIds: string[],
  ): Promise<DaemonDeleteMessageGroupsResult> {
    return this.client.deleteMessageGroups(
      this.sessionId,
      snapshot,
      groupIds,
      this.clientId,
    );
  }

  getRewindSnapshots(): Promise<{
    snapshots: DaemonRewindSnapshotInfo[];
  }> {
    return this.client.getRewindSnapshots(this.sessionId);
  }

  rewind(
    promptId: string,
    opts?: { rewindFiles?: boolean },
  ): Promise<DaemonRewindResult> {
    return this.client.rewindSession(this.sessionId, promptId, {
      clientId: this.clientId,
      ...(opts?.rewindFiles !== undefined
        ? { rewindFiles: opts.rewindFiles }
        : {}),
    });
  }

  fork(directive: string): Promise<DaemonForkSessionResult> {
    return this.client.forkSession(
      this.sessionId,
      { directive },
      this.clientId,
    );
  }

  /**
   * One-sentence "where did I leave off" recap of this session. See
   * `DaemonClient.recapSession` for the full contract: best-effort
   * (may return `recap: null`); the optional `signal` aborts only the
   * local HTTP fetch, not shared generation in the ACP child.
   */
  recap(opts?: {
    signal?: AbortSignal;
    trigger?: 'automatic';
  }): Promise<DaemonSessionRecapResult> {
    return this.client.recapSession(this.sessionId, {
      trigger: opts?.trigger,
      ...(opts?.signal ? { signal: opts.signal } : {}),
      ...(this.clientId ? { clientId: this.clientId } : {}),
    });
  }

  /** Ask this session's Mods for a row; see `DaemonClient.askSessionModRow`. */
  askModRow(
    row: DaemonModRow,
    opts?: { signal?: AbortSignal },
  ): Promise<DaemonModRowAnswer> {
    return this.client.askSessionModRow(this.sessionId, row, {
      ...(opts?.signal ? { signal: opts.signal } : {}),
      ...(this.clientId ? { clientId: this.clientId } : {}),
    });
  }

  generateContent(
    prompt: string,
    opts?: { signal?: AbortSignal },
  ): AsyncGenerator<DaemonSessionGenerationEvent> {
    return this.client.generateSessionContent(this.sessionId, prompt, {
      ...(opts?.signal ? { signal: opts.signal } : {}),
      ...(this.clientId ? { clientId: this.clientId } : {}),
    });
  }

  btwStream(
    question: string,
    opts?: { signal?: AbortSignal },
  ): AsyncGenerator<DaemonSessionBtwStreamEvent> {
    return this.client.streamSessionBtw(this.sessionId, question, {
      ...opts,
      ...(this.clientId ? { clientId: this.clientId } : {}),
    });
  }

  btw(
    question: string,
    opts?: { signal?: AbortSignal },
  ): Promise<DaemonSessionBtwResult> {
    return this.client.btwSession(this.sessionId, question, {
      ...(opts?.signal ? { signal: opts.signal } : {}),
      ...(this.clientId ? { clientId: this.clientId } : {}),
    });
  }

  /**
   * Queue a user message typed while this session's turn is still running so
   * the ACP child can drain it mid-turn. Forwards the client id bound at
   * create/attach. Accepted requests become daemon-owned even when the active
   * turn settles while the request is in flight.
   */
  enqueueMidTurnMessage(
    message: string,
    opts?: {
      signal?: AbortSignal;
      eventDetailMode?: 'full' | 'summary';
      messageId?: string;
      content?: PromptContentBlock[];
      promptLinkId?: string;
      promptLinkEdited?: boolean;
    },
  ): Promise<DaemonMidTurnMessageResult> {
    return this.client.enqueueMidTurnMessage(this.sessionId, message, {
      ...(opts?.signal ? { signal: opts.signal } : {}),
      ...(opts?.eventDetailMode !== undefined
        ? { eventDetailMode: opts.eventDetailMode }
        : {}),
      ...(opts?.messageId ? { messageId: opts.messageId } : {}),
      ...(opts?.content && opts.content.length > 0
        ? { content: opts.content }
        : {}),
      ...(opts?.promptLinkId ? { promptLinkId: opts.promptLinkId } : {}),
      ...(opts?.promptLinkEdited !== undefined
        ? { promptLinkEdited: opts.promptLinkEdited }
        : {}),
      ...(this.clientId ? { clientId: this.clientId } : {}),
    });
  }

  /**
   * Ask the daemon to deliver this session's queued mid-turn messages now.
   * See `DaemonClient.sendMidTurnMessagesNow`.
   */
  sendMidTurnMessagesNow(): Promise<DaemonSendMidTurnMessagesNowResult> {
    return this.client.sendMidTurnMessagesNow(this.sessionId, {
      ...(this.clientId ? { clientId: this.clientId } : {}),
    });
  }

  reorderMidTurnMessages(
    messageId: string,
    targetId: string,
    position: 'before' | 'after',
  ): Promise<DaemonReorderMidTurnMessagesResult> {
    return this.client.reorderMidTurnMessages(
      this.sessionId,
      messageId,
      targetId,
      position,
      this.clientId ? { clientId: this.clientId } : {},
    );
  }

  removeMidTurnMessage(
    messageId: string,
  ): Promise<DaemonRemoveMidTurnMessageResult> {
    return this.client.removeMidTurnMessage(this.sessionId, messageId, {
      ...(this.clientId ? { clientId: this.clientId } : {}),
    });
  }

  /**
   * Fetch the mid-turn reconciliation snapshot (queue + delivery-state rings) for
   * this session. Forwards the bound client id. See
   * `DaemonClient.getMidTurnMessages` — requires the daemon to advertise
   * `session_mid_turn_message_query`; older daemons reject with 404 and
   * callers preserve their current state.
   */
  async getMidTurnMessages(opts?: {
    signal?: AbortSignal;
  }): Promise<DaemonMidTurnMessagesResult> {
    const result = await this.client.getMidTurnMessages(this.sessionId, {
      ...(opts?.signal ? { signal: opts.signal } : {}),
      ...(this.clientId ? { clientId: this.clientId } : {}),
    });
    return {
      ...result,
      messages: await Promise.all(
        result.messages.map(async (message) => ({
          ...message,
          ...(message.content
            ? { content: await this.hydrateContent(message.content) }
            : {}),
        })),
      ),
    };
  }

  async getPendingPrompts(): Promise<DaemonPendingPromptsResult> {
    const result = await this.client.getPendingPrompts(this.sessionId, {
      ...(this.clientId ? { clientId: this.clientId } : {}),
    });
    return {
      pendingPrompts: await Promise.all(
        result.pendingPrompts.map(async (prompt) => ({
          ...prompt,
          ...(prompt.content
            ? { content: await this.hydrateContent(prompt.content) }
            : {}),
        })),
      ),
    };
  }

  async getTranscriptPage(
    opts: DaemonSessionTranscriptPageOptions = {},
  ): Promise<DaemonSessionTranscriptPage> {
    const page = await this.client.getSessionTranscriptPage(this.sessionId, {
      ...opts,
      clientId: opts.clientId ?? this.clientId,
    });
    return this.hydrateTranscriptPage(page);
  }

  /** Resolve image references only when a prefetched page is needed. */
  async hydrateTranscriptPage(
    page: DaemonSessionTranscriptPage,
  ): Promise<DaemonSessionTranscriptPage> {
    if (page.sessionId !== this.sessionId) {
      throw new Error('Cannot hydrate a transcript page from another session');
    }
    return {
      ...page,
      events: await Promise.all(
        page.events.map(async (event) => await this.hydrateEvent(event)),
      ),
    };
  }

  async getTurnIndexPage(
    opts: DaemonSessionTurnIndexPageOptions = {},
  ): Promise<DaemonSessionTurnIndexPage> {
    return this.client.getSessionTurnIndexPage(this.sessionId, {
      ...opts,
      clientId: opts.clientId ?? this.clientId,
    });
  }

  getTurnChapterTitle(
    chapter: DaemonSessionTurnChapterTitleRequest,
  ): Promise<{ title: string | null }> {
    return this.client.getSessionTurnChapterTitle(
      this.sessionId,
      chapter,
      this.clientId,
    );
  }

  addTurnBookmark(turnId: string): Promise<DaemonSessionTurnBookmarksResult> {
    return this.client.addSessionTurnBookmark(
      this.sessionId,
      turnId,
      this.clientId,
    );
  }

  removeTurnBookmark(
    turnId: string,
  ): Promise<DaemonSessionTurnBookmarksResult> {
    return this.client.removeSessionTurnBookmark(
      this.sessionId,
      turnId,
      this.clientId,
    );
  }

  removePendingPrompt(
    promptId: string,
  ): Promise<DaemonRemovePendingPromptResult> {
    return this.client.removePendingPrompt(this.sessionId, promptId, {
      ...(this.clientId ? { clientId: this.clientId } : {}),
    });
  }

  /**
   * Execute a direct daemon-side shell command for this session. Requires the
   * daemon to opt in to direct session shell with bearer auth or
   * trusted-loopback authority; this wrapper automatically forwards the client
   * id bound when the session was created or attached.
   */
  shellCommand(
    command: string,
    signal?: AbortSignal,
    executionId?: string,
  ): Promise<DaemonShellCommandResult> {
    return this.client.shellCommand(this.sessionId, command, {
      ...(signal ? { signal } : {}),
      ...(this.clientId ? { clientId: this.clientId } : {}),
      ...(executionId ? { executionId } : {}),
    });
  }

  async context(): Promise<DaemonSessionContextStatus> {
    const generation = ++this.generatedUiReadGeneration;
    try {
      const status = await this.client.sessionContext(
        this.sessionId,
        this.clientId,
      );
      if (generation === this.generatedUiReadGeneration) {
        const value = status.state._meta?.['generatedUi'];
        let generatedUi: DaemonSession['generatedUi'];
        if (
          status.v === 1 &&
          status.sessionId === this.sessionId &&
          value &&
          typeof value === 'object' &&
          !Array.isArray(value) &&
          'version' in value &&
          value.version === 1 &&
          'enabled' in value &&
          typeof value.enabled === 'boolean'
        ) {
          generatedUi = {
            version: 1,
            enabled: value.enabled,
            ...('reason' in value && typeof value.reason === 'string'
              ? { reason: value.reason }
              : {}),
          };
        }
        // Web Shell uses the captured capability's identity to reject stale
        // owners. An equivalent context refresh must not invalidate a click.
        const current = this.session.generatedUi;
        if (
          generatedUi?.enabled === true &&
          current?.version === 1 &&
          current.enabled === true &&
          current.reason === generatedUi.reason
        ) {
          return status;
        }
        this.updateGeneratedUi(generatedUi);
      }
      return status;
    } catch (error) {
      if (generation === this.generatedUiReadGeneration)
        this.session.generatedUi = undefined;
      throw error;
    }
  }

  status(): Promise<DaemonSessionSummary> {
    return this.client.sessionStatus(this.sessionId, this.clientId);
  }

  contextUsage(
    opts: { detail?: boolean } = {},
  ): Promise<DaemonSessionContextUsageStatus> {
    return this.client.sessionContextUsage(this.sessionId, opts, this.clientId);
  }

  supportedCommands(): Promise<DaemonSessionSupportedCommandsStatus> {
    return this.client.sessionSupportedCommands(this.sessionId, this.clientId);
  }

  tasks(
    opts: {
      includeSubSessions?: boolean;
      includeRemoteSubSessions?: boolean;
      includeManagedSubSessions?: boolean;
      includeMonitorEvents?: boolean;
    } = {},
  ): Promise<DaemonSessionTasksStatus> {
    return this.client.sessionTasks(this.sessionId, this.clientId, opts);
  }

  taskRuntime(
    taskId: string,
    options?: DaemonSessionTaskRuntimeOptions,
  ): Promise<DaemonSessionTaskRuntimeStatus> {
    return options !== undefined
      ? this.client.sessionTaskRuntime(
          this.sessionId,
          taskId,
          this.clientId,
          options,
        )
      : this.client.sessionTaskRuntime(this.sessionId, taskId, this.clientId);
  }

  agents(signal?: AbortSignal): Promise<DaemonSessionAgentsStatus> {
    return this.client.sessionAgents(this.sessionId, this.clientId, signal);
  }

  agentTrace(
    opts: { rootAgentId?: string; signal?: AbortSignal } = {},
  ): Promise<DaemonAgentTrace> {
    return this.client.sessionAgentTrace(this.sessionId, {
      ...opts,
      clientId: this.clientId,
    });
  }

  workflowTasks(): Promise<DaemonSessionWorkflowTasksStatus> {
    return this.client.sessionWorkflowTasks(this.sessionId, this.clientId);
  }

  savedWorkflow(name: string): Promise<DaemonSessionSavedWorkflowStatus> {
    return this.client.sessionSavedWorkflow(
      this.sessionId,
      name,
      this.clientId,
    );
  }

  lspStatus(): Promise<DaemonSessionLspStatus> {
    return this.client.sessionLspStatus(this.sessionId, this.clientId);
  }

  resources(): Promise<DaemonSessionResourcesStatus> {
    return this.client.sessionResources(this.sessionId, this.clientId);
  }

  cancelTask(
    taskId: string,
    kind: DaemonSessionCancelableTaskKind,
    source?: 'cron' | 'wakeup',
  ): Promise<{ cancelled: boolean }> {
    return this.client.sessionTaskCancel(
      this.sessionId,
      taskId,
      kind,
      this.clientId,
      source,
    );
  }

  controlWorkflowTask(
    taskId: string,
    action:
      | 'pause'
      | 'resume'
      | 'retry'
      | 'rerun'
      | 'delete-history'
      | 'run-saved'
      | 'run-saved-with-budget'
      | 'run-script',
    input?: DaemonWorkflowActionInput,
  ): Promise<{
    changed: boolean;
    status?: DaemonSessionWorkflowTaskStatus['status'];
    taskId?: string;
  }> {
    return this.client.sessionWorkflowTaskAction(
      this.sessionId,
      taskId,
      action,
      this.clientId,
      input,
    );
  }

  retryVideoDownload(taskId: string): Promise<{ retried: boolean }> {
    return this.client.retryVideoDownload(
      this.sessionId,
      taskId,
      this.clientId,
    );
  }

  clearGoal(): Promise<{ cleared: boolean; condition?: string }> {
    return this.client.sessionGoalClear(this.sessionId, this.clientId);
  }

  goal(): Promise<GoalStateResponse> {
    return this.client.sessionGoal(this.sessionId, this.clientId);
  }

  goalStages(): Promise<DaemonSessionGoalStagesResponse> {
    return this.client.sessionGoalStages(this.sessionId, this.clientId);
  }

  team(query?: DaemonSessionTeamQuery): Promise<DaemonSessionTeamResponse> {
    return this.client.sessionTeam(this.sessionId, query, this.clientId);
  }

  swarm(query?: DaemonSessionSwarmQuery): Promise<DaemonSessionSwarmResponse> {
    return this.client.sessionSwarm(this.sessionId, query, this.clientId);
  }

  activateSwarm(
    request?: DaemonSessionSwarmActivateRequest,
  ): Promise<DaemonSessionSwarmResponse> {
    return this.client.activateSessionSwarm(
      this.sessionId,
      request,
      this.clientId,
    );
  }

  stopSwarm(swarmId?: string): Promise<DaemonSessionSwarmStopResponse> {
    return this.client.stopSessionSwarm(this.sessionId, this.clientId, swarmId);
  }

  postSwarmMessage(
    request: DaemonSessionSwarmPostRequest,
  ): Promise<DaemonSessionSwarmPostResponse> {
    return this.client.postSessionSwarmMessage(
      this.sessionId,
      request,
      this.clientId,
    );
  }

  sendSwarmDirectMessage(
    request: DaemonSessionSwarmDirectRequest,
  ): Promise<DaemonSessionSwarmDirectResponse> {
    return this.client.sendSessionSwarmDirectMessage(
      this.sessionId,
      request,
      this.clientId,
    );
  }

  acknowledgeGoalStage(
    request?: DaemonSessionGoalStageAckRequest,
  ): Promise<DaemonSessionGoalStagesResponse> {
    return this.client.acknowledgeSessionGoalStage(
      this.sessionId,
      request,
      this.clientId,
    );
  }

  controlGoal(request: GoalControlRequest): Promise<GoalStateResponse> {
    return this.client.sessionGoalControl(
      this.sessionId,
      request,
      this.clientId,
    );
  }

  stats(): Promise<DaemonSessionStatsStatus> {
    return this.client.sessionStats(this.sessionId, this.clientId);
  }

  async respondToPermission(
    requestId: string,
    response: PermissionResponse,
  ): Promise<boolean> {
    return await this.client.respondToPermission(
      requestId,
      response,
      this.clientId,
    );
  }

  async respondToSessionPermission(
    requestId: string,
    response: PermissionResponse,
  ): Promise<boolean> {
    return await this.client.respondToSessionPermission(
      this.sessionId,
      requestId,
      response,
      this.clientId,
    );
  }

  async close(): Promise<void> {
    return await this.client.closeSession(this.sessionId, this.clientId);
  }

  async detach(opts?: { keepalive?: boolean }): Promise<void> {
    return await this.client.detachSession(this.sessionId, this.clientId, opts);
  }

  async updateMetadata(
    metadata: import('./session-pr.js').SessionMetadataInput,
  ): Promise<SessionMetadataResult> {
    const result = await this.client.updateSessionMetadata(
      this.sessionId,
      metadata,
      this.clientId,
    );
    if (result.displayName !== undefined) {
      this.session.displayName = result.displayName;
    }
    return result;
  }

  events(
    opts: DaemonSessionSubscribeOptions = {},
  ): AsyncGenerator<DaemonEvent, void, unknown> {
    return this.openEventSubscription(opts);
  }

  /**
   * @deprecated Use {@link events} instead. Both methods are equivalent.
   */
  subscribeEvents(
    opts: DaemonSessionSubscribeOptions = {},
  ): AsyncGenerator<DaemonEvent, void, unknown> {
    return this.openEventSubscription(opts);
  }

  private openEventSubscription(
    opts: DaemonSessionSubscribeOptions,
  ): AsyncGenerator<DaemonEvent, void, unknown> {
    const requestedLastEventId = validateLastEventId(opts.lastEventId);
    let started = false;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.subscriptionActive = false;
      this.eventStreamReady = false;
    };
    const acquire = () => {
      if (started) return;
      if (this.subscriptionActive) {
        throw new Error('subscription active');
      }
      this.subscriptionActive = true;
      started = true;
    };
    const iterator = this.iterateEvents(
      { ...opts, lastEventId: requestedLastEventId },
      release,
    );

    return {
      next: async (value?: unknown) => {
        if (!released) {
          acquire();
        }
        return await iterator.next(value);
      },
      return: async () => {
        try {
          return await iterator.return(undefined);
        } finally {
          release();
        }
      },
      throw: async (error?: unknown) => {
        try {
          return await iterator.throw(error);
        } finally {
          release();
        }
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    };
  }

  private async *iterateEvents(
    opts: DaemonSessionSubscribeOptions,
    release: () => void,
  ): AsyncGenerator<DaemonEvent, void, unknown> {
    try {
      const {
        resume = true,
        sseConnectReason: requestedConnectReason,
        ...sessionSubscribeOpts
      } = opts;
      // `Omit` protects TypeScript callers; sanitize the runtime object too so
      // untyped JavaScript cannot override session-owned REST stream identity.
      const subscribeOpts: SubscribeOptions = { ...sessionSubscribeOpts };
      delete subscribeOpts.clientId;
      delete subscribeOpts.workspaceCwd;
      delete subscribeOpts.previousSseStreamId;
      delete subscribeOpts.onSseStreamAccepted;
      let lastEventId =
        subscribeOpts.lastEventId ??
        (resume ? this.lastSeenEventId : undefined);
      if (
        this.cursorEpochReset &&
        subscribeOpts.lastEventId !== undefined &&
        subscribeOpts.epoch === undefined
      ) {
        // An adapter may keep presenting its pre-restart cursor. Once that
        // epoch was reset, an unpaired override cannot advance past the
        // cursor actually observed in the current epoch. An explicit pair
        // still retains the caller's seek intent.
        lastEventId = Math.min(
          subscribeOpts.lastEventId,
          this.lastSeenEventId ?? 0,
        );
      }
      // Same seeding rhythm as the cursor: an explicit caller epoch wins,
      // otherwise pair the resumed cursor with the epoch it was minted in.
      const epoch =
        subscribeOpts.epoch ??
        (resume ? this.lastSeenEpoch : undefined) ??
        (lastEventId !== undefined && lastEventId > 0
          ? UNPAIRED_CURSOR_EPOCH
          : undefined);
      const callerOnEpoch = subscribeOpts.onEpoch;
      const markReady = () => {
        if (!this.eventStreamReady) {
          this.eventStreamReady = true;
          this.eventStreamReadiness?.dispatchEvent(new Event('ready'));
        }
      };
      const restSubscription = this.client.transport.type === 'rest';
      if (!restSubscription) {
        this.hasAcceptedRestStream = false;
        this.lastAcceptedRestStreamId = undefined;
      }
      const sseConnectReason: DaemonSseConnectReason =
        requestedConnectReason ??
        (this.hasAcceptedRestStream ? 'resume' : 'initial');

      for await (const event of this.client.subscribeEvents(this.sessionId, {
        ...subscribeOpts,
        ...(this.restoreStrategy.kind === 'workspace' && this.workspaceCwd
          ? { workspaceCwd: this.workspaceCwd }
          : {}),
        lastEventId,
        ...(this.clientId ? { clientId: this.clientId } : {}),
        sseConnectReason,
        ...(this.lastAcceptedRestStreamId
          ? {
              previousSseStreamId: this.lastAcceptedRestStreamId,
            }
          : {}),
        onSseStreamAccepted: (streamId: string | undefined) => {
          this.hasAcceptedRestStream = true;
          this.lastAcceptedRestStreamId = streamId;
          markReady();
        },
        onEventStreamReady: () => {
          markReady();
          subscribeOpts.onEventStreamReady?.();
        },
        ...(epoch !== undefined ? { epoch } : {}),
        onEpoch: (learned) => {
          if (
            this.lastSeenEpoch !== learned &&
            (this.lastSeenEventId !== undefined || lastEventId !== undefined)
          ) {
            // Event ids are only ordered within one bus epoch. Keep an
            // absent cursor absent so a live-only stream does not become
            // a replay subscription after learning a new epoch.
            if (
              this.lastSeenEpoch !== undefined ||
              (this.lastSeenEventId ?? 0) > 0 ||
              (lastEventId ?? 0) > 0
            ) {
              this.cursorEpochReset = true;
            }
            this.lastSeenEventId = 0;
          }
          this.lastSeenEpoch = learned;
          callerOnEpoch?.(learned);
        },
      })) {
        markReady();
        const hydratedEvent = await this.hydrateEvent(event, opts.signal);
        this._dispatchTurnEvent(hydratedEvent);
        yield hydratedEvent;
        if (event.id !== undefined) {
          this.lastSeenEventId = Math.max(
            this.lastSeenEventId ?? 0,
            validateLastEventId(event.id),
          );
        }
      }
    } finally {
      this._rejectAllPending(new Error('SSE stream ended'));
      release();
    }
  }

  /** Resolve attachment references in the replay supplied to a restored client. */
  async hydrateReplaySnapshot(signal?: AbortSignal): Promise<void> {
    this.replaySnapshot.compactedReplay = await Promise.all(
      this.replaySnapshot.compactedReplay.map(
        async (event) => await this.hydrateEvent(event, signal),
      ),
    );
    this.replaySnapshot.liveJournal = await Promise.all(
      this.replaySnapshot.liveJournal.map(
        async (event) => await this.hydrateEvent(event, signal),
      ),
    );
  }

  private async hydrateEvent(
    event: DaemonEvent,
    signal?: AbortSignal,
  ): Promise<DaemonEvent> {
    if (!event.data || typeof event.data !== 'object') return event;
    const data = event.data as Record<string, unknown>;
    if (event.type === 'session_update') {
      const update = data['update'];
      if (update && typeof update === 'object' && !Array.isArray(update)) {
        const content = (update as Record<string, unknown>)['content'];
        const hydrated = await this.hydrateBlock(content, signal);
        if (hydrated === content) return event;
        return {
          ...event,
          data: { ...data, update: { ...update, content: hydrated } },
        };
      }
      const content = data['content'];
      const hydrated = await this.hydrateBlock(content, signal);
      if (hydrated === content) return event;
      return { ...event, data: { ...data, content: hydrated } };
    }
    if (event.type !== 'mid_turn_message_injected') return event;
    const items = data['items'];
    if (!Array.isArray(items)) return event;
    return {
      ...event,
      data: {
        ...data,
        items: await Promise.all(
          items.map(async (item) => {
            if (!item || typeof item !== 'object' || Array.isArray(item)) {
              return item;
            }
            const record = item as Record<string, unknown>;
            return Array.isArray(record['content'])
              ? {
                  ...record,
                  content: await this.hydrateContent(record['content'], signal),
                }
              : item;
          }),
        ),
      },
    };
  }

  private async hydrateContent(
    content: readonly unknown[],
    signal?: AbortSignal,
  ): Promise<PromptContentBlock[]> {
    return await Promise.all(
      content.map(async (block) => await this.hydrateBlock(block, signal)),
    );
  }

  // Pending reads are shared only within the same cancellation scope.
  private attachmentCacheKey(
    attachmentId: string,
    signal?: AbortSignal,
  ): string {
    if (!signal) return `ambient:${attachmentId}`;
    let signalId = this.attachmentCacheSignalIds.get(signal);
    if (signalId === undefined) {
      signalId = this.nextAttachmentCacheSignalId++;
      this.attachmentCacheSignalIds.set(signal, signalId);
    }
    return `signal:${signalId}:${attachmentId}`;
  }

  private async hydrateBlock(
    block: unknown,
    signal?: AbortSignal,
  ): Promise<PromptContentBlock> {
    if (!isSessionAttachmentReference(block)) {
      return block as PromptContentBlock;
    }
    if (block.type === 'resource') return block;
    const cacheKey = this.attachmentCacheKey(block.attachmentId, signal);
    let cached = this.attachmentCache.get(cacheKey);
    if (cached) {
      this.attachmentCache.delete(cacheKey);
      this.attachmentCache.set(cacheKey, cached);
    } else {
      const pending = this.withClientIdSelfHeal(() =>
        this.client.readSessionAttachment(this.sessionId, block.attachmentId, {
          ...(this.clientId ? { clientId: this.clientId } : {}),
          ...(signal ? { signal } : {}),
        }),
      );
      cached = { pending, size: block.size, attachmentId: block.attachmentId };
      this.attachmentCache.set(cacheKey, cached);
      this.attachmentCacheBytes += block.size;
      while (
        this.attachmentCache.size > MAX_ATTACHMENT_CACHE_ENTRIES ||
        this.attachmentCacheBytes > MAX_ATTACHMENT_CACHE_BYTES
      ) {
        const oldestKey = this.attachmentCache.keys().next().value;
        if (oldestKey === undefined) break;
        const evicted = this.attachmentCache.get(oldestKey);
        this.attachmentCache.delete(oldestKey);
        this.attachmentCacheBytes -= evicted?.size ?? 0;
      }
      void pending.catch(() => {
        if (this.attachmentCache.get(cacheKey)?.pending !== pending) return;
        this.attachmentCache.delete(cacheKey);
        this.attachmentCacheBytes -= block.size;
      });
    }
    try {
      const attachment = await cached.pending;
      return {
        type: 'image',
        data: attachment.data,
        mimeType: attachment.mimeType,
        // Keep the reference id on the hydrated block so message images stay
        // re-fetchable after a reload (Web Shell previews persist the id
        // instead of the data URL).
        attachmentId: block.attachmentId,
      };
    } catch (err) {
      // 404/410 means the daemon no longer holds the blob, so pin the
      // placeholder. Any other failure is transient: return the reference
      // unchanged so the snapshot keeps its attachment id and a later hydration
      // pass can retry (the failed cache entry evicted itself above).
      if (
        err instanceof DaemonHttpError &&
        (err.status === 404 || err.status === 410)
      ) {
        return {
          type: 'text',
          text: '[Attachment is no longer available]',
        };
      }
      return block;
    }
  }

  private _dispatchTurnEvent(event: DaemonEvent): void {
    if (event.type !== 'turn_complete' && event.type !== 'turn_error') return;
    const promptId = (event.data as { promptId?: string } | null | undefined)
      ?.promptId;
    if (!promptId) return;
    const pending = this._pendingPrompts.get(promptId);
    if (!pending) return;
    this._pendingPrompts.delete(promptId);
    try {
      const result = matchTurnEvent(event, promptId);
      if (result !== undefined) pending.resolve(result);
    } catch (err) {
      pending.reject(err);
    }
  }

  private _rejectAllPending(err: unknown): void {
    for (const [, pending] of this._pendingPrompts) {
      pending.reject(err);
    }
    this._pendingPrompts.clear();
  }
}

function workerRegistrationHint(
  clientId: string | undefined,
): string | undefined {
  return isChannelWorkerClientIdHint(clientId) ? clientId : undefined;
}

function validateLastEventId(lastEventId: number): number;
function validateLastEventId(lastEventId: undefined): undefined;
function validateLastEventId(
  lastEventId: number | undefined,
): number | undefined;
function validateLastEventId(
  lastEventId: number | undefined,
): number | undefined {
  if (lastEventId === undefined) return undefined;
  if (!Number.isInteger(lastEventId) || lastEventId < 0) {
    throw new TypeError('invalid lastEventId');
  }
  return lastEventId;
}

/**
 * True for the daemon's `400 invalid_client_id` prompt-admission rejection
 * (the stale-clientId signal a daemon restart / session reload produces).
 */
function isInvalidClientId(err: unknown): boolean {
  return (
    err instanceof DaemonHttpError &&
    err.status === 400 &&
    typeof err.body === 'object' &&
    err.body !== null &&
    (err.body as { code?: unknown }).code === 'invalid_client_id'
  );
}
