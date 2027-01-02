/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  applySessionStartupConfig,
  isSessionStartupConfigError,
  parseSessionStartupConfig,
  type SessionStartupConfig,
  SessionStartupConfigError,
} from '@qwen-code/acp-bridge/sessionStartupConfig';
import { createHash, randomUUID } from 'node:crypto';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import {
  CdWhilePromptActiveError,
  RequestedSessionIdRejectedError,
  SessionArchivingError,
  SessionNotFoundError,
  StandaloneSessionSpawnError,
} from '@qwen-code/acp-bridge/bridgeErrors';
import type {
  AcpSessionBridge,
  BridgeConversationDirectoryExpectation,
  BridgeRestoredSession,
  BridgeRestoreSessionRequest,
  BridgeSession,
  BridgeSessionSummary,
  BridgeSessionTitleSuggestionResult,
  BridgeStandaloneRestoreSessionRequest,
} from '@qwen-code/acp-bridge/bridgeTypes';
import {
  BridgeChannelClosedError,
  BridgeTimeoutError,
  type ServeWorkspaceProvidersStatus,
} from '@qwen-code/acp-bridge/status';
import {
  isScheduledTaskRunSource,
  isWorkspaceSubSessionSourceType,
  STANDALONE_SESSION_SOURCE_TYPE,
} from '@qwen-code/acp-bridge/sessionSource';
import {
  prefetchBridgeTranscriptTailUuid,
  withPrimedTranscriptTailUuid,
} from '../prompt-terminal-ledger.js';
import {
  SessionIdCaseConflictError,
  SessionStorageEntryError,
  SessionTranscriptDurabilityError,
} from '@qwen-code/qwen-code-core/services/session-errors.js';
import { readSessionPrs } from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import {
  SessionTranscriptChangedError,
  SessionWriterError,
  SessionWriterLostError,
  SessionWriterUnavailableError,
} from '@qwen-code/qwen-code-core/services/session-writer-lease.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import type {
  ApprovalMode,
  SessionArchiveState,
  SessionListItem,
  SessionService,
  SessionWriterErrorKind,
  SessionWriterLease,
} from '@qwen-code/qwen-code-core';
import {
  AcpChildCapacityExceededError,
  SystemOverloadedError,
  type AcpChildCapacity,
} from '@qwen-code/acp-bridge/bridgeErrors';
import {
  parseCallerSuppliedSessionId,
  normalizeSessionIdForLookup,
  type CallerSuppliedSessionIdParseResult,
} from '../support/config/session-id.js';
import { isHiddenCatalogSource } from '../support/runtime/agent-session-source.js';
import {
  readLoadableConversationSession,
  type LoadableConversationSession,
} from '../support/runtime/live-session-source.js';
import {
  assertExactConversationRootIdentity,
  ConversationDirectoryIdentityError,
  type ConversationRootIdentity,
  isSameConversationPath,
  type ConversationDirectoryIdentity,
} from '../support/utils/conversation-directory-identity.js';
import type { RequestedSessionIdAdmission } from '../session-id-admission.js';
import type { SessionArchiveCoordinator } from '../server/session-archive.js';
import {
  exportSessionTranscript,
  type SessionExportFormat,
  type SessionExportResult,
} from '../server/session-export.js';
import {
  getPersistedSessionListCacheVersions,
  getSessionListCacheClearEpoch,
  isBridgeSessionRetirementFenced,
  listWorkspaceSessionsForResponse,
  peekFreshPersistedSessionListVersions,
} from '../server/session-list.js';
import {
  computeSessionListBodyEtag,
  matchesIfNoneMatch,
} from '../server/session-list-etag.js';
import { runWithConcurrency } from '../concurrency.js';
import { laterActivityTimestamp } from '../server/activity-timestamp.js';
import { resolveRuntimeWorktreeRootSetting } from '../server/worktree-root.js';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
} from '../workspace-runtime-storage.js';
import { hydrateSessionDisplayName } from '../server/session-display-name.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import type { ConversationWorkspace } from './conversation-workspace.js';
import {
  ConversationRuntimeOwnershipError,
  conversationRootCompromisedError,
} from './conversation-runtime-errors.js';
import { OverlayDirectoryPin } from '../support/utils/overlay-directory-pin.js';
import {
  StandaloneDeletionJournalError,
  type StandaloneDeletionJournal,
  type StandaloneDeletionRecordV2,
} from './standalone-deletion-journal.js';

import type { DaemonLogger } from '../daemon-logger.js';
import {
  emitDaemonLog,
  recordDaemonError,
} from '@qwen-code/qwen-code-core/telemetry/daemon-tracing.js';

interface CreationDiagnostic {
  sessionId: string;
  relatedSessionId?: string;
  workspaceId?: string;
  phase:
    | 'runtime'
    | 'parent_validation'
    | 'directory_prepare'
    | 'spawn_pre_dispatch'
    | 'spawn_dispatched'
    | 'source_persistence'
    | 'durable_validation'
    | 'model_selection'
    | 'binding'
    | 'initial_prompt';
  reason:
    | 'unknown'
    | 'rpc_timeout'
    | 'transport_closed'
    | 'runtime_changed'
    | 'source_not_confirmed';
  dispatchState: 'not_dispatched' | 'dispatched' | 'unknown';
  cleanupOutcome:
    | 'not_needed'
    | 'rolled_back'
    | 'closed'
    | 'quarantined'
    | 'unknown';
}

interface CreationAttempt {
  diagnostic: CreationDiagnostic;
  cause?: unknown;
}

const debugLogger = createDebugLogger('STANDALONE_SESSION_SERVICE');

export type StandaloneSessionServiceErrorCode =
  | 'invalid_request'
  | 'standalone_session_not_found'
  | 'standalone_session_conflict'
  | 'standalone_session_operation_failed'
  | 'session_archived'
  | 'session_busy'
  | 'model_selection_failed'
  | 'standalone_creation_rolled_back'
  | 'standalone_creation_outcome_unknown'
  | 'managed_engine_quarantined'
  | 'working_directory_missing'
  | 'working_directory_compromised'
  | 'deletion_recovery_compromised'
  | 'transcript_deletion_failed'
  | 'transcript_deletion_outcome_unknown'
  | 'working_directory_recovery_failed';

export class StandaloneSessionServiceError extends Error {
  override readonly name = 'StandaloneSessionServiceError';
  creationDiagnostic?: Readonly<CreationDiagnostic>;

  constructor(
    readonly code: StandaloneSessionServiceErrorCode,
    readonly sessionId: string | undefined,
    message: string,
    readonly retryable = false,
    readonly capacity?: AcpChildCapacity,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export interface CreateStandaloneSessionRequest {
  startupConfig?: SessionStartupConfig;
  sessionId: string;
  modelServiceId?: string;
  approvalMode?: ApprovalMode;
  automaticMemory?: 'default' | 'off';
}

export interface CreateStandaloneChildSessionRequest
  extends CreateStandaloneSessionRequest {
  parentSessionId: string;
  promptId: string;
  sourceType?: string;
  sourceId?: string;
}

export interface CreatedStandaloneSession {
  session: BridgeSession;
  projectlessOutputDirectory: string;
  workingDirectory: { state: 'ready' };
}

export type StandaloneSessionOptions = Omit<
  ServeWorkspaceProvidersStatus,
  'workspaceCwd' | 'acpChannelLive'
>;

export interface StandaloneSessionDirectoryResult {
  sessionId: string;
  projectlessOutputDirectory: string;
  workingDirectory: {
    state: 'ready' | 'recreated';
    warnings?: string[];
  };
}

export interface StandaloneSessionMetadataResult {
  sessionId: string;
  displayName: string;
}

export interface StandaloneBatchError {
  sessionId: string;
  code: StandaloneSessionServiceErrorCode | SessionWriterErrorKind;
  message: string;
}

export interface ArchiveStandaloneSessionsResult {
  archived: string[];
  alreadyArchived: string[];
  notFound: string[];
  errors: StandaloneBatchError[];
}

export interface UnarchiveStandaloneSessionsResult {
  unarchived: string[];
  alreadyActive: string[];
  notFound: string[];
  errors: StandaloneBatchError[];
}

export interface DeleteStandaloneSessionsResult {
  removed: string[];
  notFound: string[];
  errors: StandaloneBatchError[];
  fileCleanupPending: string[];
}

export interface CreatedStandaloneChildSession
  extends CreatedStandaloneSession {
  initialPrompt: {
    promptId: string;
    lastEventId: number;
    turn: ReturnType<AcpSessionBridge['sendPrompt']>;
  };
}

type CreatedStandaloneSessionInternal = CreatedStandaloneSession & {
  initialPrompt?: CreatedStandaloneChildSession['initialPrompt'];
};

export interface StandaloneSessionSummary extends BridgeSessionSummary {
  sessionId: string;
  sourceType: typeof STANDALONE_SESSION_SOURCE_TYPE;
  context: { kind: 'standalone' };
}

export interface StandaloneSessionCreating {
  sessionId: string;
  state: 'creating';
}

export type StandaloneSessionLookup =
  | StandaloneSessionSummary
  | StandaloneSessionCreating;

export interface ListStandaloneSessionsOptions {
  sortBy?:
    | 'updatedAt'
    | 'lastUserPromptAt'
    | 'recencyAt'
    | 'createdAt'
    | 'archivedAt'
    | 'alphabetical';
  cursor?: string;
  size?: number;
  archiveState?: SessionArchiveState;
  signal?: AbortSignal;
}

export interface ListStandaloneSessionsResult {
  sessions: StandaloneSessionSummary[];
  nextCursor?: string;
  liveMergeFailed?: boolean;
  truncated?: boolean;
}

export interface ConditionalStandaloneSessionsResult {
  etag: string;
  result?: ListStandaloneSessionsResult;
}

export type RestoreStandaloneSessionOptions = Pick<
  BridgeRestoreSessionRequest,
  | 'clientId'
  | 'historyPageSize'
  | 'liveReplayMode'
  | 'compactedReplayMode'
  | 'hideInheritedHistory'
  | 'approvalMode'
>;

export interface RestoredStandaloneSession extends BridgeRestoredSession {
  sourceType: typeof STANDALONE_SESSION_SOURCE_TYPE;
  context: { kind: 'standalone' };
  projectlessOutputDirectory: string;
  workingDirectory: {
    state: 'ready' | 'recreated';
    warnings?: string[];
  };
}

export interface StandaloneSessionServiceOptions {
  daemonLog?: Pick<DaemonLogger, 'warn'>;
  /**
   * Channel label for standalone transcript exports, resolved once per
   * daemon at boot (same value as the workspace-session export route) so
   * both export surfaces bucket identically.
   */
  exportChannel?: string;
  ensureRuntime(resident?: WorkspaceRuntime): Promise<WorkspaceRuntime>;
  assertRuntimeCurrent(runtime: WorkspaceRuntime): void;
  quarantineRuntime(runtime: WorkspaceRuntime): Promise<void>;
  runRuntimeActivity<T>(
    runtime: WorkspaceRuntime,
    operation: () => Promise<T>,
  ): Promise<T>;
  workspace: Pick<
    ConversationWorkspace,
    | 'assertExactRoot'
    | 'prepareStandaloneDirectory'
    | 'discardEmptyConversationDirectory'
    | 'inspectStandaloneDirectory'
    | 'ensureStandaloneDirectory'
    | 'inspectStandaloneDeletionPaths'
    | 'createStandaloneDeletionExpectation'
    | 'stageStandaloneDirectory'
    | 'restoreStagedStandaloneDirectory'
    | 'removeStagedStandaloneDirectory'
    | 'confirmStandaloneRootDurability'
  >;
  deletionJournal: StandaloneDeletionJournal;
  lifecycle: SessionArchiveCoordinator;
  requestedSessionIdAdmission: RequestedSessionIdAdmission;
  hasForeignSessionOwner(
    runtime: WorkspaceRuntime,
    sessionId: string,
  ): Promise<boolean>;
  invalidateSessionListCache(runtime: WorkspaceRuntime): void;
}

interface CreatingEntry {
  readonly canonicalSessionId: string;
  readonly runtime: WorkspaceRuntime;
  readonly scope: 'top-level' | 'child';
  state: 'running' | 'quarantine-frozen';
  reservation?: { release(): void };
}

interface DirectoryState {
  pinned: ConversationDirectoryIdentity;
  agentBound?: {
    eventEpoch: string;
    released: boolean;
    pin?: OverlayDirectoryPin;
  };
}

interface PreparedRestoreDirectory {
  identity: ConversationDirectoryIdentity;
  state: 'ready' | 'recreated';
}

type StoredStandaloneState =
  | { kind: 'missing' }
  | { kind: 'conflict' }
  | { kind: 'foreign' }
  | {
      kind: 'standalone';
      storageSessionId: string;
      location: SessionArchiveState;
      source: LoadableConversationSession;
      validationFingerprint?: string;
    };

const STANDALONE_VALIDATION_CONCURRENCY = 8;
const MAX_DURABLE_CACHE_ENTRIES = 512;
const MAX_CONDITIONAL_LIST_ENTRIES = 32;
const MAX_JOURNAL_ENTRIES = 100;
const UNWATCHED_LIST_MAX_AGE_MS = 2_000;
const CONDITIONAL_DEGRADATION_LOG_INTERVAL_MS = 60_000;

type ConditionalDegradationStage = 'journal' | 'check' | 'record';

type CachedStandalone = Extract<StoredStandaloneState, { kind: 'standalone' }>;

interface DurableValidation {
  sessionId: string;
  durable: CachedStandalone;
  fingerprint: string;
}

interface PersistedListVersions {
  contentVersion: number;
  sidecarVersion: number;
}

interface ConditionalListRecord {
  etag: string;
  archiveState: SessionArchiveState;
  liveFingerprint: string;
  pageSessionIds: readonly string[];
  directoryFingerprint: string;
  persistedVersions: Partial<
    Record<SessionArchiveState, PersistedListVersions>
  >;
  missingArchiveState?: SessionArchiveState;
  journalFingerprint: string;
  durableValidations: ReadonlyArray<{
    sessionId: string;
    validation: DurableValidation;
  }>;
  recordedAt: number;
}

interface StandaloneListObservation {
  liveSessions?: readonly BridgeSessionSummary[];
  persistedVersions?: PersistedListVersions;
  directoryFingerprint?: string;
  pageSessionIds: readonly string[];
  fencedSessionIds?: readonly string[];
  hasConflictedIds: boolean;
  hasUnvalidatedRawRows: boolean;
  validations: ReadonlyArray<DurableValidation | undefined>;
}

interface StandaloneListCaches {
  durable: Map<string, DurableValidation>;
  conditional: Map<string, ConditionalListRecord>;
}

type ChatsDirectoryEntrySnapshot =
  | {
      kind: 'present';
      path: string;
      dev: bigint;
      ino: bigint;
      byLowerName: ReadonlyMap<string, readonly string[]>;
    }
  | {
      kind: 'missing';
      path: string;
    };

type ChatsDirectorySnapshots = Record<
  SessionArchiveState,
  ChatsDirectoryEntrySnapshot
>;

class TerminalQuarantineSignal extends Error {
  constructor(
    readonly completion: Promise<void>,
    cause?: unknown,
  ) {
    super('Terminal Conversations runtime quarantine started', { cause });
  }
}

/**
 * Whether a bridge refusal is the Managed engine's liftable quarantine
 * refusal: pending proof, never a terminal verdict a runtime freeze should
 * follow.
 */
function isManagedEngineQuarantineRefusal(error: unknown): boolean {
  const data =
    typeof error === 'object' && error !== null
      ? (error as { data?: unknown }).data
      : undefined;
  return (
    typeof data === 'object' &&
    data !== null &&
    (data as { errorKind?: unknown }).errorKind === 'managed_engine_quarantined'
  );
}

function invalidRequest(): StandaloneSessionServiceError {
  return new StandaloneSessionServiceError(
    'invalid_request',
    undefined,
    '`sessionId` must be an RFC UUID v1-v5.',
  );
}

function parseRequiredSessionId(
  value: unknown,
): Extract<CallerSuppliedSessionIdParseResult, { kind: 'valid' }> {
  const parsed = parseCallerSuppliedSessionId(value);
  if (parsed.kind !== 'valid') throw invalidRequest();
  return parsed;
}

function serviceError(
  code: StandaloneSessionServiceErrorCode,
  sessionId: string,
  retryable = code === 'working_directory_missing',
  cause?: unknown,
): StandaloneSessionServiceError {
  const messages: Record<StandaloneSessionServiceErrorCode, string> = {
    invalid_request: 'The standalone session request is invalid.',
    standalone_session_not_found: 'The standalone session was not found.',
    standalone_session_conflict:
      'The standalone session id or durable state conflicts with an existing session.',
    standalone_session_operation_failed:
      'The standalone session operation failed.',
    session_archived: 'The standalone session is archived.',
    session_busy: 'The standalone session is busy.',
    model_selection_failed:
      'The selected model could not be applied to the standalone session.',
    standalone_creation_rolled_back:
      'Standalone session creation failed before durable source persistence and was rolled back.',
    standalone_creation_outcome_unknown:
      'Standalone session creation could not be safely completed or rolled back.',
    managed_engine_quarantined:
      'The Managed engine is quarantined while a Runtime worker stop stays unproven; retry once it proves.',
    working_directory_missing: 'The standalone working directory is missing.',
    working_directory_compromised:
      'The standalone working directory identity is compromised.',
    deletion_recovery_compromised:
      'Standalone session deletion recovery is compromised.',
    transcript_deletion_failed:
      'The standalone transcript could not be deleted.',
    transcript_deletion_outcome_unknown:
      'The standalone transcript deletion outcome is unknown.',
    working_directory_recovery_failed:
      'The standalone working directory could not be recovered.',
  };
  return new StandaloneSessionServiceError(
    code,
    sessionId,
    messages[code],
    retryable,
    undefined,
    { cause },
  );
}

function toBridgeExpectation(
  canonicalSessionId: string,
  identity: ConversationDirectoryIdentity,
): BridgeConversationDirectoryExpectation {
  return {
    canonicalSessionId,
    root: {
      canonicalPath: identity.root.canonicalRoot,
      device: identity.root.device,
      inode: identity.root.inode,
    },
    child: {
      name: identity.name,
      canonicalPath: identity.canonicalPath,
      device: identity.device,
      inode: identity.inode,
    },
  };
}

function toStandaloneSummary(
  item: SessionListItem,
  workspaceCwd: string,
  canonicalSessionId: string,
  isArchived: boolean,
  source: LoadableConversationSession,
): StandaloneSessionSummary {
  const displayName = item.customTitle || item.prompt || undefined;
  return {
    sessionId: canonicalSessionId,
    workspaceCwd,
    createdAt: item.startTime,
    updatedAt: new Date(item.mtime).toISOString(),
    ...(displayName ? { displayName } : {}),
    ...(item.customTitle && item.titleSource
      ? { titleSource: item.titleSource }
      : {}),
    sourceType: STANDALONE_SESSION_SOURCE_TYPE,
    context: { kind: 'standalone' },
    ...(source.metadata.parentSessionId !== undefined
      ? {
          parentSessionId: normalizeSessionIdForLookup(
            source.metadata.parentSessionId,
          ),
        }
      : {}),
    clientCount: 0,
    hasActivePrompt: false,
    isArchived,
    ...(item.archivedAt !== undefined ? { archivedAt: item.archivedAt } : {}),
  };
}

function laterTimestamp(
  first: string | undefined,
  second: string | undefined,
): string | undefined {
  if (!first) return second;
  if (!second) return first;
  return Date.parse(first) >= Date.parse(second) ? first : second;
}

function mergeLiveStandaloneSummary(
  persisted: StandaloneSessionSummary,
  live: BridgeSessionSummary,
): StandaloneSessionSummary {
  const merged: StandaloneSessionSummary = {
    ...persisted,
    ...(live.displayName !== undefined
      ? { displayName: live.displayName }
      : {}),
    updatedAt: laterTimestamp(live.updatedAt, persisted.updatedAt),
    recencyAt: laterActivityTimestamp(live.recencyAt, persisted.recencyAt),
    clientCount: live.clientCount,
    hasActivePrompt: live.hasActivePrompt,
    ...(live.activeWorkState !== undefined
      ? { activeWorkState: live.activeWorkState }
      : {}),
    backgroundTurn: live.backgroundTurn,
    hasRunningBackgroundTasks: live.hasRunningBackgroundTasks,
    ...(live.isWaitingForPermission !== undefined
      ? { isWaitingForPermission: live.isWaitingForPermission }
      : {}),
    ...(live.isWaitingForUserQuestion !== undefined
      ? { isWaitingForUserQuestion: live.isWaitingForUserQuestion }
      : {}),
    ...(live.pendingInteractionCount !== undefined
      ? { pendingInteractionCount: live.pendingInteractionCount }
      : {}),
    ...(live.hasTurnError !== undefined
      ? { hasTurnError: live.hasTurnError }
      : {}),
    ...(live.turnError ? { turnError: live.turnError } : {}),
    ...(live.pendingInteractions
      ? { pendingInteractions: live.pendingInteractions }
      : {}),
    isArchived: false,
  };
  if (persisted.prs || live.prs) {
    const livePrs = live.prs ?? [];
    merged.prs = [
      ...(persisted.prs ?? []).filter(
        (persistedPr) =>
          !livePrs.some((livePr) => livePr.number === persistedPr.number),
      ),
      ...livePrs,
    ];
  }
  return merged;
}

function isSameDirectoryIdentity(
  first: ConversationDirectoryIdentity,
  second: ConversationDirectoryIdentity,
): boolean {
  return (
    first.storageSessionId === second.storageSessionId &&
    first.name === second.name &&
    first.canonicalPath === second.canonicalPath &&
    first.device === second.device &&
    first.inode === second.inode &&
    first.root.canonicalRoot === second.root.canonicalRoot &&
    first.root.device === second.root.device &&
    first.root.inode === second.root.inode
  );
}

export class StandaloneSessionService {
  private readonly responseCreateRuntimes = new WeakMap<
    CreatedStandaloneSession,
    WorkspaceRuntime
  >();
  private readonly responseRestoreRuntimes = new WeakMap<
    RestoredStandaloneSession,
    WorkspaceRuntime
  >();
  private readonly pendingLifecycleLeaseReleases = new Map<
    string,
    SessionWriterLease
  >();
  private readonly creating = new Map<string, CreatingEntry>();
  private readonly directoryStates = new Map<string, DirectoryState>();
  private readonly reconciliations = new WeakMap<
    WorkspaceRuntime,
    Promise<void>
  >();
  private readonly listCaches = new WeakMap<
    WorkspaceRuntime,
    StandaloneListCaches
  >();
  private readonly conditionalDegradationLogAt = new WeakMap<
    WorkspaceRuntime,
    Partial<Record<ConditionalDegradationStage, number>>
  >();
  private terminal = false;
  private rootBinding?: {
    runtime: WorkspaceRuntime;
    identity: ConversationRootIdentity;
    pin?: OverlayDirectoryPin;
  };

  constructor(private readonly options: StandaloneSessionServiceOptions) {}

  private async pinRoot(runtime: WorkspaceRuntime): Promise<void> {
    const identity = await this.options.workspace.assertExactRoot(
      runtime.workspaceCwd,
    );
    if (this.rootBinding || this.terminal) return;
    const pin = await OverlayDirectoryPin.capture(
      identity.canonicalRoot,
      identity,
    );
    if (this.rootBinding || this.terminal) pin?.close();
    else this.rootBinding = { runtime, identity, pin };
  }

  // Never publish an observed inode into the shared Live boot promise. Only
  // the runtime that established this pin can use it for a standalone request.
  private async access(allowRecovery: boolean): Promise<{
    runtime: WorkspaceRuntime;
    recoveredRoot?: ConversationRootIdentity;
  }> {
    const binding = allowRecovery && this.rootBinding;
    if (binding && binding.pin) {
      const inode = await binding.pin.changedInode();
      if (inode !== undefined) {
        const runtime = await this.options.ensureRuntime(binding.runtime);
        if (runtime !== binding.runtime || this.rootBinding !== binding) {
          throw conversationRootCompromisedError();
        }
        return { runtime, recoveredRoot: { ...binding.identity, inode } };
      }
    }
    return { runtime: await this.options.ensureRuntime() };
  }

  private async assertAccessRoot(
    runtime: WorkspaceRuntime,
    recoveredRoot?: ConversationRootIdentity,
  ): Promise<void> {
    if (!recoveredRoot) return this.pinRoot(runtime);
    try {
      await assertExactConversationRootIdentity(
        recoveredRoot,
        runtime.workspaceCwd,
      );
    } catch (error) {
      throw conversationRootCompromisedError(error);
    }
  }

  private setDirectoryState(id: string, state?: DirectoryState): void {
    this.directoryStates.get(id)?.agentBound?.pin?.close();
    if (state) this.directoryStates.set(id, state);
    else this.directoryStates.delete(id);
  }

  releaseDirectoryPin(rawSessionId: string, bridge?: AcpSessionBridge): void {
    if (bridge && this.rootBinding?.runtime.bridge !== bridge) return;
    const id = normalizeSessionIdForLookup(rawSessionId);
    const state = this.directoryStates.get(id);
    if (state?.agentBound) this.setDirectoryState(id, { pinned: state.pinned });
  }

  disposeDirectoryPins(): void {
    this.terminal = true;
    this.rootBinding?.pin?.close();
    this.rootBinding = undefined;
    for (const state of this.directoryStates.values())
      state.agentBound?.pin?.close();
    this.directoryStates.clear();
  }

  private listCacheFor(runtime: WorkspaceRuntime): StandaloneListCaches {
    let cache = this.listCaches.get(runtime);
    if (!cache) {
      cache = { durable: new Map(), conditional: new Map() };
      this.listCaches.set(runtime, cache);
    }
    return cache;
  }

  private invalidateListCaches(runtime: WorkspaceRuntime): void {
    this.listCaches.delete(runtime);
    this.options.invalidateSessionListCache(runtime);
  }

  private warnConditionalDegradation(
    runtime: WorkspaceRuntime,
    stage: ConditionalDegradationStage,
    error: unknown,
  ): void {
    const now = Date.now();
    let stages = this.conditionalDegradationLogAt.get(runtime);
    if (!stages) {
      stages = {};
      this.conditionalDegradationLogAt.set(runtime, stages);
    }
    const last = stages[stage];
    if (
      last !== undefined &&
      now >= last &&
      now - last < CONDITIONAL_DEGRADATION_LOG_INTERVAL_MS
    ) {
      return;
    }
    stages[stage] = now;
    try {
      this.options.daemonLog?.warn(
        `Standalone conditional list ${stage} degraded to full validation`,
        {
          route: 'GET /standalone/sessions',
          stage,
          workspace: runtime.workspaceCwd,
          error: error instanceof Error ? error.message : String(error),
        },
      );
    } catch {
      /* Best effort. */
    }
  }

  async getOptions(): Promise<StandaloneSessionOptions> {
    const runtime = await this.options.ensureRuntime();
    return this.options.runRuntimeActivity(runtime, async () => {
      this.options.assertRuntimeCurrent(runtime);
      await this.options.workspace.assertExactRoot(runtime.workspaceCwd);
      this.options.assertRuntimeCurrent(runtime);
      const status = await runtime.workspaceService.getWorkspaceProvidersStatus(
        {
          route: 'GET /standalone/session-options',
          workspaceCwd: runtime.workspaceCwd,
        },
      );
      this.options.assertRuntimeCurrent(runtime);
      if (status.workspaceCwd !== runtime.workspaceCwd) {
        throw new ConversationRuntimeOwnershipError(
          'conversation_runtime_ownership_compromised',
          false,
        );
      }
      return {
        v: status.v,
        initialized: status.initialized,
        ...(status.current !== undefined ? { current: status.current } : {}),
        ...(status.approvalMode !== undefined
          ? { approvalMode: status.approvalMode }
          : {}),
        providers: status.providers,
        ...(status.errors !== undefined ? { errors: status.errors } : {}),
      };
    });
  }

  freezeForTerminalQuarantine(runtime: WorkspaceRuntime): void {
    this.terminal = true;
    for (const entry of this.creating.values()) {
      if (entry.runtime === runtime) entry.state = 'quarantine-frozen';
    }
  }

  get(rawSessionId: string): Promise<StandaloneSessionLookup> {
    return this.getWithRequiredScope(rawSessionId, 'top-level');
  }

  getForInternalTask(rawSessionId: string): Promise<StandaloneSessionLookup> {
    return this.getWithRequiredScope(rawSessionId, 'any');
  }

  private async getWithRequiredScope(
    rawSessionId: string,
    requiredScope: 'top-level' | 'any',
  ): Promise<StandaloneSessionLookup> {
    const { sessionId } = parseRequiredSessionId(rawSessionId);
    const creating = this.creating.get(sessionId);
    if (
      creating !== undefined &&
      (requiredScope === 'any' || creating.scope === 'top-level')
    ) {
      return { sessionId, state: 'creating' };
    }
    if (creating) {
      throw serviceError('standalone_session_not_found', sessionId);
    }
    const { runtime, recoveredRoot } = await this.access(
      requiredScope === 'top-level',
    );
    try {
      return await this.options.runRuntimeActivity(runtime, async () => {
        this.options.assertRuntimeCurrent(runtime);
        await this.assertAccessRoot(runtime, recoveredRoot);
        this.options.assertRuntimeCurrent(runtime);
        return this.options.lifecycle.runSharedMany([sessionId], async () => {
          this.options.assertRuntimeCurrent(runtime);
          const persisted = await this.readStandaloneSummary(
            runtime,
            sessionId,
            requiredScope,
          );
          if (await this.options.deletionJournal.hasRecord(sessionId)) {
            throw serviceError('standalone_session_conflict', sessionId, true);
          }
          this.options.assertRuntimeCurrent(runtime);
          if (persisted.isArchived) return persisted;
          let live: BridgeSessionSummary;
          try {
            live = runtime.bridge.getSessionSummary(sessionId);
          } catch (error) {
            if (error instanceof SessionNotFoundError) return persisted;
            throw error;
          }
          if (
            live.sourceType !== STANDALONE_SESSION_SOURCE_TYPE ||
            live.sourceId !== undefined ||
            normalizeSessionIdForLookup(live.parentSessionId ?? '') !==
              normalizeSessionIdForLookup(persisted.parentSessionId ?? '') ||
            live.worktree !== undefined ||
            live.branch !== undefined
          ) {
            throw serviceError('standalone_session_conflict', sessionId);
          }
          this.options.assertRuntimeCurrent(runtime);
          return mergeLiveStandaloneSummary(persisted, live);
        });
      });
    } catch (error) {
      if (error instanceof SessionIdCaseConflictError) {
        throw serviceError('standalone_session_conflict', sessionId);
      }
      throw error;
    }
  }

  async list(
    options: ListStandaloneSessionsOptions = {},
  ): Promise<ListStandaloneSessionsResult> {
    const { result } = await this.runListOperation((runtime) =>
      this.listObserved(runtime, options),
    );
    return result;
  }

  async listConditional(
    options: ListStandaloneSessionsOptions = {},
    ifNoneMatch?: string,
  ): Promise<ConditionalStandaloneSessionsResult> {
    return this.runListOperation(async (runtime) => {
      const cache = this.listCacheFor(runtime);
      const cacheKey = JSON.stringify([
        getSessionListCacheClearEpoch(),
        runtime.sessionRuntimeBaseDir,
        runtime.workspaceCwd,
        resolveRuntimeWorktreeRootSetting(runtime),
        runtime.trusted !== false,
        options.sortBy ?? '',
        options.cursor ?? '',
        options.size ?? '',
        options.archiveState ?? 'active',
      ]);
      const fastEtag = await this.checkConditionalList(
        runtime,
        cache.conditional.get(cacheKey),
        ifNoneMatch,
        options.signal,
      );
      if (fastEtag !== undefined) {
        const record = cache.conditional.get(cacheKey);
        if (record !== undefined) {
          cache.conditional.delete(cacheKey);
          cache.conditional.set(cacheKey, record);
        }
        return { etag: fastEtag };
      }

      const armRecord = ifNoneMatch !== undefined;
      const journalBefore = armRecord
        ? await this.readJournalFingerprint(runtime)
        : undefined;
      const { result, observation } = await this.listObserved(
        runtime,
        options,
        armRecord,
      );
      const journalAfter = armRecord
        ? await this.readJournalFingerprint(runtime)
        : undefined;
      const etag = computeSessionListBodyEtag(JSON.stringify(result));
      if (armRecord) {
        await this.recordConditionalList(
          runtime,
          cache,
          cacheKey,
          etag,
          result,
          observation,
          journalBefore,
          journalAfter,
          options.archiveState ?? 'active',
          options.signal,
        );
      }
      options.signal?.throwIfAborted();
      return { etag, result };
    });
  }

  private runListOperation<T>(
    operation: (runtime: WorkspaceRuntime) => Promise<T>,
  ): Promise<T> {
    return this.access(true).then(({ runtime, recoveredRoot }) =>
      this.options.runRuntimeActivity(runtime, async () => {
        this.options.assertRuntimeCurrent(runtime);
        await this.assertAccessRoot(runtime, recoveredRoot);
        this.options.assertRuntimeCurrent(runtime);
        return operation(runtime);
      }),
    );
  }

  private async listObserved(
    runtime: WorkspaceRuntime,
    options: ListStandaloneSessionsOptions,
    armRecord = false,
  ): Promise<{
    result: ListStandaloneSessionsResult;
    observation: StandaloneListObservation;
  }> {
    const observation: StandaloneListObservation = {
      pageSessionIds: [],
      hasConflictedIds: false,
      hasUnvalidatedRawRows: false,
      validations: [],
    };
    const result = await listWorkspaceSessionsForResponse(
      runtime.bridge,
      runtime.workspaceCwd,
      {
        conversationKind: 'standalone-top-level',
        ...(options.sortBy !== undefined ? { sortBy: options.sortBy } : {}),
        ...(options.cursor !== undefined ? { cursor: options.cursor } : {}),
        ...(options.size !== undefined ? { size: options.size } : {}),
        ...(options.archiveState !== undefined
          ? { archiveState: options.archiveState }
          : {}),
      },
      {
        runtimeBaseDir: runtime.sessionRuntimeBaseDir,
        worktreeRoot: resolveRuntimeWorktreeRootSetting(runtime),
        ...(runtime.trusted === false ? { allowSidecarWrite: false } : {}),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
        onLiveSessionsObserved: (sessions) =>
          (observation.liveSessions = sessions),
        onCatalogVersionsObserved: (versions) =>
          (observation.persistedVersions = versions),
      },
    );
    this.options.assertRuntimeCurrent(runtime);
    observation.pageSessionIds = result.sessions.map(
      (session) => session.sessionId,
    );
    if (armRecord) {
      observation.fencedSessionIds = observation.pageSessionIds
        .filter((id) => isBridgeSessionRetirementFenced(runtime.bridge, id))
        .sort();
    }
    const byCanonicalId = new Map<string, StandaloneSessionSummary>();
    const conflictedIds = new Set<string>();
    for (const raw of result.sessions) {
      const parsed = parseCallerSuppliedSessionId(raw.sessionId);
      if (
        parsed.kind !== 'valid' ||
        raw.sourceId !== undefined ||
        raw.parentSessionId !== undefined ||
        raw.worktree !== undefined ||
        raw.branch !== undefined
      ) {
        observation.hasUnvalidatedRawRows = true;
        continue;
      }
      if (conflictedIds.has(parsed.sessionId)) continue;
      if (byCanonicalId.has(parsed.sessionId)) {
        byCanonicalId.delete(parsed.sessionId);
        conflictedIds.add(parsed.sessionId);
        continue;
      }
      const {
        sourceId: _sourceId,
        parentSessionId: _parentSessionId,
        ...summary
      } = raw;
      byCanonicalId.set(parsed.sessionId, {
        ...summary,
        sessionId: parsed.sessionId,
        workspaceCwd: runtime.workspaceCwd,
        sourceType: STANDALONE_SESSION_SOURCE_TYPE,
        context: { kind: 'standalone' },
      });
    }
    observation.hasConflictedIds = conflictedIds.size > 0;
    const candidates = [...byCanonicalId.values()];
    const validations: Array<DurableValidation | undefined> = Array.from({
      length: candidates.length,
    });
    const stable: Array<boolean | undefined> = Array.from({
      length: candidates.length,
    });
    const dirSnapshots =
      (await this.readChatsDirectorySnapshots(runtime)) ?? null;
    observation.directoryFingerprint =
      armRecord && dirSnapshots
        ? this.fingerprintChatsDirectorySnapshots(dirSnapshots)
        : undefined;
    await runWithConcurrency(
      candidates,
      STANDALONE_VALIDATION_CONCURRENCY,
      async (summary, index) => {
        options.signal?.throwIfAborted();
        let accepted = false;
        try {
          accepted = await this.options.lifecycle.runSharedMany(
            [summary.sessionId],
            async () => {
              options.signal?.throwIfAborted();
              if (
                await this.options.deletionJournal.hasRecord(summary.sessionId)
              ) {
                return false;
              }
              options.signal?.throwIfAborted();
              const durable = await this.inspectStoredStandaloneForList(
                runtime,
                summary.sessionId,
                dirSnapshots,
              );
              const matchesArchiveState =
                durable.kind === 'standalone' &&
                durable.source.metadata.parentSessionId === undefined &&
                (durable.location === 'archived') ===
                  (summary.isArchived === true);
              if (
                matchesArchiveState &&
                durable.validationFingerprint !== undefined
              ) {
                validations[index] = {
                  sessionId: summary.sessionId,
                  durable,
                  fingerprint: durable.validationFingerprint,
                };
              }
              options.signal?.throwIfAborted();
              return matchesArchiveState;
            },
          );
        } catch (error) {
          if (!(error instanceof SessionArchivingError)) throw error;
        }
        stable[index] = accepted;
        options.signal?.throwIfAborted();
      },
      { signal: options.signal },
    );
    observation.validations = validations;
    return {
      result: {
        sessions: candidates.filter(
          (_summary, index) => stable[index] === true,
        ),
        ...(result.nextCursor !== undefined
          ? { nextCursor: result.nextCursor }
          : {}),
        ...(result.liveMergeFailed ? { liveMergeFailed: true } : {}),
        ...(result.truncated ? { truncated: true } : {}),
      },
      observation,
    };
  }

  private async checkConditionalList(
    runtime: WorkspaceRuntime,
    record: ConditionalListRecord | undefined,
    ifNoneMatch: string | undefined,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    signal?.throwIfAborted();
    if (
      record === undefined ||
      ifNoneMatch === undefined ||
      !matchesIfNoneMatch(ifNoneMatch, record.etag)
    ) {
      return undefined;
    }
    try {
      const currentLive =
        record.archiveState === 'active'
          ? runtime.bridge.listWorkspaceSessions(runtime.workspaceCwd)
          : undefined;
      const liveFingerprint = this.computeConditionalLiveFingerprint(
        runtime.bridge,
        record.archiveState,
        currentLive,
        record.pageSessionIds,
      );
      if (
        liveFingerprint === undefined ||
        liveFingerprint !== record.liveFingerprint
      ) {
        return undefined;
      }

      const journalBefore = await this.readJournalFingerprint(runtime);
      if (journalBefore !== record.journalFingerprint) return undefined;
      const [active, archived] = await Promise.all(
        (['active', 'archived'] as const).map((archiveState) =>
          record.missingArchiveState === archiveState
            ? Promise.resolve(undefined)
            : this.readFreshPersistedListVersions(
                runtime,
                archiveState,
                signal,
              ),
        ),
      );
      for (const [archiveState, fresh] of [
        ['active', active],
        ['archived', archived],
      ] as const) {
        if (record.missingArchiveState === archiveState) {
          if (
            !(await this.isMissingChatsDirectory(runtime, archiveState, signal))
          ) {
            return undefined;
          }
          continue;
        }
        const expected = record.persistedVersions[archiveState];
        if (
          !fresh ||
          !expected ||
          fresh.contentVersion !== expected.contentVersion ||
          fresh.sidecarVersion !== expected.sidecarVersion
        ) {
          return undefined;
        }
      }
      const hasHealthyWatcher =
        record.missingArchiveState !== undefined
          ? record.missingArchiveState === 'active'
            ? archived?.hasHealthyWatcher === true
            : active?.hasHealthyWatcher === true
          : active?.hasHealthyWatcher === true &&
            archived?.hasHealthyWatcher === true;
      if (
        !hasHealthyWatcher &&
        Date.now() - record.recordedAt >= UNWATCHED_LIST_MAX_AGE_MS
      ) {
        return undefined;
      }

      const dirSnapshots = await this.readChatsDirectorySnapshots(runtime);
      if (
        !dirSnapshots ||
        this.fingerprintChatsDirectorySnapshots(dirSnapshots) !==
          record.directoryFingerprint
      ) {
        return undefined;
      }
      let changed = false;
      if (record.durableValidations.length > 0) {
        await runWithConcurrency(
          record.durableValidations,
          STANDALONE_VALIDATION_CONCURRENCY,
          async ({ sessionId, validation }) => {
            const stable = await this.options.lifecycle.runSharedMany(
              [sessionId],
              async () =>
                (await this.readStoredStandaloneFingerprint(
                  runtime,
                  validation.durable.storageSessionId,
                  validation.durable.location,
                  dirSnapshots,
                )) === validation.fingerprint,
            );
            if (!stable) changed = true;
          },
          { signal, shouldStop: () => changed },
        );
      }
      signal?.throwIfAborted();
      if (
        changed ||
        (await this.readJournalFingerprint(runtime)) !==
          record.journalFingerprint
      ) {
        return undefined;
      }
      this.options.assertRuntimeCurrent(runtime);
      return record.etag;
    } catch (error) {
      signal?.throwIfAborted();
      this.warnConditionalDegradation(runtime, 'check', error);
      return undefined;
    }
  }

  private async recordConditionalList(
    runtime: WorkspaceRuntime,
    cache: StandaloneListCaches,
    cacheKey: string,
    etag: string,
    result: ListStandaloneSessionsResult,
    observation: StandaloneListObservation,
    journalBefore: string | undefined,
    journalAfter: string | undefined,
    archiveState: SessionArchiveState,
    signal?: AbortSignal,
  ): Promise<void> {
    try {
      const directoryFingerprint = observation.directoryFingerprint;
      if (
        result.liveMergeFailed ||
        result.truncated ||
        observation.hasConflictedIds ||
        observation.hasUnvalidatedRawRows ||
        (archiveState === 'active' && observation.liveSessions === undefined) ||
        observation.persistedVersions === undefined ||
        directoryFingerprint === undefined ||
        journalBefore === undefined ||
        journalBefore !== journalAfter ||
        observation.validations.some((validation) => validation === undefined)
      ) {
        return;
      }
      const versions = getPersistedSessionListCacheVersions({
        runtimeBaseDir: runtime.sessionRuntimeBaseDir,
        workspaceCwd: runtime.workspaceCwd,
        archiveState,
      });
      if (
        !versions ||
        versions.contentVersion !==
          observation.persistedVersions.contentVersion ||
        versions.sidecarVersion !== observation.persistedVersions.sidecarVersion
      ) {
        return;
      }
      const reverseArchiveState =
        archiveState === 'active' ? 'archived' : 'active';
      const other = await this.captureReversePersistedListVersions(
        runtime,
        reverseArchiveState,
        archiveState,
        signal,
      );
      if (!other || (!other.missingArchive && !other.versions)) return;
      const durableValidations = observation.validations
        .filter(
          (validation): validation is DurableValidation =>
            validation !== undefined,
        )
        .map((validation) => ({
          sessionId: validation.sessionId,
          validation,
        }));
      const observedFenced = observation.fencedSessionIds;
      if (observedFenced === undefined) return;
      const currentFenced = observation.pageSessionIds
        .filter((id) => isBridgeSessionRetirementFenced(runtime.bridge, id))
        .sort();
      if (
        currentFenced.length !== observedFenced.length ||
        currentFenced.some((id, index) => id !== observedFenced[index])
      ) {
        return;
      }
      const liveFingerprint = this.computeConditionalLiveFingerprint(
        runtime.bridge,
        archiveState,
        observation.liveSessions,
        observation.pageSessionIds,
        observedFenced,
      );
      if (liveFingerprint === undefined) return;
      const record: ConditionalListRecord = {
        etag,
        archiveState,
        liveFingerprint,
        pageSessionIds: observation.pageSessionIds,
        directoryFingerprint,
        persistedVersions: {
          active:
            archiveState === 'active'
              ? observation.persistedVersions
              : other.versions,
          archived:
            archiveState === 'archived'
              ? observation.persistedVersions
              : other.versions,
        },
        ...(other.missingArchive
          ? { missingArchiveState: reverseArchiveState }
          : {}),
        journalFingerprint: journalAfter,
        durableValidations,
        recordedAt: Date.now(),
      };
      if (
        cache.conditional.size >= MAX_CONDITIONAL_LIST_ENTRIES &&
        !cache.conditional.has(cacheKey)
      ) {
        const oldest = cache.conditional.keys().next().value;
        if (oldest !== undefined) cache.conditional.delete(oldest);
      }
      cache.conditional.delete(cacheKey);
      cache.conditional.set(cacheKey, record);
    } catch (error) {
      signal?.throwIfAborted();
      this.warnConditionalDegradation(runtime, 'record', error);
      cache.conditional.delete(cacheKey);
    }
  }

  private computeConditionalLiveFingerprint(
    bridge: AcpSessionBridge,
    archiveState: SessionArchiveState,
    liveSessions: readonly BridgeSessionSummary[] | undefined,
    pageSessionIds: readonly string[],
    precomputedFenced?: readonly string[],
  ): string | undefined {
    const fenced =
      precomputedFenced ??
      pageSessionIds
        .filter((id) => isBridgeSessionRetirementFenced(bridge, id))
        .sort();
    if (archiveState === 'archived') {
      return fenced.length === 0 ? 'no-live' : `fenced:${fenced.join(',')}`;
    }
    if (liveSessions === undefined) return undefined;
    const visible = liveSessions.filter(
      (session) => !isHiddenCatalogSource(session.sourceType),
    );
    const hash = createHash('sha256').update(
      JSON.stringify(
        [...visible].sort((a, b) => a.sessionId.localeCompare(b.sessionId)),
      ),
    );
    if (fenced.length > 0) {
      hash.update('|f:');
      hash.update(fenced.join(','));
    }
    return hash.digest('hex').slice(0, 24);
  }

  private async captureReversePersistedListVersions(
    runtime: WorkspaceRuntime,
    archiveState: SessionArchiveState,
    currentArchiveState: SessionArchiveState,
    signal?: AbortSignal,
  ): Promise<
    | {
        versions: PersistedListVersions | undefined;
        missingArchive: boolean;
      }
    | undefined
  > {
    const fresh = await this.readFreshPersistedListVersions(
      runtime,
      archiveState,
      signal,
    );
    if (fresh) return { versions: fresh, missingArchive: false };
    if (await this.isMissingChatsDirectory(runtime, archiveState, signal)) {
      return { versions: undefined, missingArchive: true };
    }
    const currentFresh = await this.readFreshPersistedListVersions(
      runtime,
      currentArchiveState,
      signal,
    );
    if (currentFresh?.hasHealthyWatcher !== true) return undefined;
    let observed: PersistedListVersions | undefined;
    await listWorkspaceSessionsForResponse(
      runtime.bridge,
      runtime.workspaceCwd,
      { conversationKind: 'standalone-top-level', archiveState, size: 1 },
      {
        runtimeBaseDir: runtime.sessionRuntimeBaseDir,
        worktreeRoot: resolveRuntimeWorktreeRootSetting(runtime),
        allowSidecarWrite: false,
        ...(signal !== undefined ? { signal } : {}),
        onCatalogVersionsObserved: (versions) => (observed = versions),
      },
    );
    return observed === undefined
      ? undefined
      : { versions: observed, missingArchive: false };
  }

  private async isMissingChatsDirectory(
    runtime: WorkspaceRuntime,
    archiveState: SessionArchiveState,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const directory = runWithWorkspaceRuntimeStorage(runtime, () =>
      createWorkspaceRuntimeSessionService(runtime).getChatsDirForArchiveState(
        archiveState,
      ),
    );
    try {
      signal?.throwIfAborted();
      await fsPromises.lstat(directory);
      return false;
    } catch (error) {
      signal?.throwIfAborted();
      return (error as NodeJS.ErrnoException).code === 'ENOENT';
    }
  }

  private async readFreshPersistedListVersions(
    runtime: WorkspaceRuntime,
    archiveState: SessionArchiveState,
    signal?: AbortSignal,
  ): Promise<
    (PersistedListVersions & { hasHealthyWatcher: boolean }) | undefined
  > {
    const chatsDir = runWithWorkspaceRuntimeStorage(runtime, () =>
      createWorkspaceRuntimeSessionService(runtime).getChatsDirForArchiveState(
        archiveState,
      ),
    );
    return peekFreshPersistedSessionListVersions(
      {
        runtimeBaseDir: runtime.sessionRuntimeBaseDir,
        workspaceCwd: runtime.workspaceCwd,
        archiveState,
      },
      chatsDir,
      signal,
    );
  }

  private async readJournalFingerprint(
    runtime: WorkspaceRuntime,
  ): Promise<string | undefined> {
    let ids: readonly string[];
    try {
      ids = await this.options.deletionJournal.listSessionIds(
        MAX_JOURNAL_ENTRIES + 1,
      );
    } catch (error) {
      this.warnConditionalDegradation(runtime, 'journal', error);
      return undefined;
    }
    return ids.length <= MAX_JOURNAL_ENTRIES ? JSON.stringify(ids) : undefined;
  }

  async repairDirectory(
    rawSessionId: string,
  ): Promise<StandaloneSessionDirectoryResult> {
    const clientId = randomUUID();
    const restored = await this.restore('resume', rawSessionId, { clientId });
    try {
      await this.cleanupDisconnectedRestore(restored);
    } catch {
      try {
        await this.cleanupDisconnectedRestore(restored);
      } catch {
        throw serviceError(
          'working_directory_recovery_failed',
          restored.sessionId,
          true,
        );
      }
    }
    return {
      sessionId: restored.sessionId,
      projectlessOutputDirectory: restored.projectlessOutputDirectory,
      workingDirectory: restored.workingDirectory,
    };
  }

  async rename(
    rawSessionId: string,
    displayName: string,
    clientId?: string,
  ): Promise<StandaloneSessionMetadataResult> {
    const { sessionId } = parseRequiredSessionId(rawSessionId);
    this.assertDisplayName(displayName);
    const runtime = await this.options.ensureRuntime();
    return this.options.runRuntimeActivity(runtime, async () => {
      this.options.assertRuntimeCurrent(runtime);
      await this.options.workspace.assertExactRoot(runtime.workspaceCwd);
      await this.reconcilePendingDeletions(runtime);
      return this.options.lifecycle.runExclusiveAfterShared(
        sessionId,
        async () => {
          await this.reconcileDeletionUnderExclusive(runtime, sessionId);
          const durable = await this.requireTopLevelStoredStandalone(
            runtime,
            sessionId,
          );
          let live: BridgeSessionSummary | undefined;
          try {
            live = runtime.bridge.getSessionSummary(sessionId);
          } catch (error) {
            if (!(error instanceof SessionNotFoundError)) throw error;
          }
          if (live) {
            this.assertMatchingLiveStandalone(live, durable, sessionId);
            runtime.bridge.updateSessionMetadata(
              sessionId,
              { displayName },
              clientId !== undefined ? { clientId } : undefined,
            );
          } else {
            await runWithWorkspaceRuntimeStorage(runtime, async () => {
              const service = createWorkspaceRuntimeSessionService(runtime);
              const lease = await this.acquireLifecycleLease(
                service,
                durable.storageSessionId,
              );
              try {
                const renamed = await service.renameSessionForLifecycle(
                  durable.storageSessionId,
                  displayName,
                  'manual',
                  durable.location,
                  {
                    assertStorageUnchanged: () =>
                      lease.assertOwnedAndUnchanged(),
                    assertCanMutate: () =>
                      this.options.assertRuntimeCurrent(runtime),
                  },
                );
                if (!renamed) {
                  throw serviceError('standalone_session_not_found', sessionId);
                }
              } catch (error) {
                await this.releaseLifecycleLease(
                  lease,
                  durable.storageSessionId,
                );
                throw error;
              }
              if (
                !(await this.releaseLifecycleLease(
                  lease,
                  durable.storageSessionId,
                ))
              ) {
                throw new SessionWriterUnavailableError();
              }
            });
            runtime.bridge.markSessionCatalogChanged();
          }
          this.invalidateListCaches(runtime);
          return { sessionId, displayName };
        },
      );
    });
  }

  async suggestTitle(
    rawSessionId: string,
    clientId?: string,
    signal?: AbortSignal,
  ): Promise<BridgeSessionTitleSuggestionResult> {
    const { sessionId } = parseRequiredSessionId(rawSessionId);
    const runtime = await this.options.ensureRuntime();
    return this.options.runRuntimeActivity(runtime, async () => {
      this.options.assertRuntimeCurrent(runtime);
      await this.options.workspace.assertExactRoot(runtime.workspaceCwd);
      await this.reconcilePendingDeletions(runtime);
      return this.options.lifecycle.runSharedMany([sessionId], async () => {
        const durable = await this.requireTopLevelStoredStandalone(
          runtime,
          sessionId,
        );
        if (await this.options.deletionJournal.hasRecord(sessionId)) {
          throw serviceError('standalone_session_conflict', sessionId, true);
        }
        let live: BridgeSessionSummary | undefined;
        try {
          live = runtime.bridge.getSessionSummary(sessionId);
        } catch (error) {
          if (!(error instanceof SessionNotFoundError)) throw error;
        }
        if (live) {
          this.assertMatchingLiveStandalone(live, durable, sessionId);
        }
        if (!runtime.bridge.suggestSessionTitle) {
          throw serviceError(
            'standalone_session_operation_failed',
            sessionId,
            false,
            new Error(
              'Session title suggestion is not supported by this runtime',
            ),
          );
        }
        return await runtime.bridge.suggestSessionTitle(
          sessionId,
          {
            archiveState: durable.location,
            storageSessionId: durable.storageSessionId,
            ...(signal ? { signal } : {}),
          },
          clientId !== undefined ? { clientId } : undefined,
        );
      });
    });
  }

  async getTitleHistory(
    rawSessionId: string,
    options?: { archived?: boolean; signal?: AbortSignal },
  ): Promise<{
    sessionId: string;
    current: {
      displayName: string;
      source: 'manual' | 'auto' | 'prompt';
      updatedAt: string;
    } | null;
    history: Array<{
      displayName: string;
      source: 'manual' | 'auto' | 'prompt';
      updatedAt: string;
    }>;
  }> {
    const { sessionId } = parseRequiredSessionId(rawSessionId);
    const runtime = await this.options.ensureRuntime();
    return this.options.runRuntimeActivity(runtime, async () => {
      this.options.assertRuntimeCurrent(runtime);
      await this.options.workspace.assertExactRoot(runtime.workspaceCwd);
      return this.options.lifecycle.runSharedMany([sessionId], async () => {
        const durable = await this.requireTopLevelStoredStandalone(
          runtime,
          sessionId,
        );
        if (
          options?.archived !== undefined &&
          (durable.location === 'archived') !== options.archived
        ) {
          throw serviceError('standalone_session_not_found', sessionId);
        }
        if (await this.options.deletionJournal.hasRecord(sessionId)) {
          throw serviceError('standalone_session_conflict', sessionId, true);
        }
        return await runWithWorkspaceRuntimeStorage(runtime, async () => {
          const sessionService = createWorkspaceRuntimeSessionService(runtime);
          const result = await sessionService.getSessionTitleHistory(
            durable.storageSessionId,
            {
              archived: durable.location === 'archived',
              ...(options?.signal ? { signal: options.signal } : {}),
            },
          );
          return {
            sessionId,
            current: result?.current ?? null,
            history: result?.history ?? [],
          };
        });
      });
    });
  }

  async export(
    rawSessionId: string,
    format: SessionExportFormat,
    signal?: AbortSignal,
  ): Promise<SessionExportResult> {
    const { sessionId } = parseRequiredSessionId(rawSessionId);
    const runtime = await this.options.ensureRuntime();
    return this.options.runRuntimeActivity(runtime, async () => {
      this.options.assertRuntimeCurrent(runtime);
      await this.options.workspace.assertExactRoot(runtime.workspaceCwd);
      return this.options.lifecycle.runSharedMany([sessionId], async () => {
        const durable = await this.requireTopLevelStoredStandalone(
          runtime,
          sessionId,
        );
        if (await this.options.deletionJournal.hasRecord(sessionId)) {
          throw serviceError('standalone_session_conflict', sessionId, true);
        }
        return exportSessionTranscript({
          workspaceCwd: runtime.workspaceCwd,
          sessionId: durable.storageSessionId,
          format,
          archiveState: durable.location,
          runtimeBaseDir: runtime.sessionRuntimeBaseDir,
          config: { getChannel: () => this.options.exportChannel },
          preferStream: true,
          ...(signal ? { signal } : {}),
        });
      });
    });
  }

  archive(rawSessionIds: string[]): Promise<ArchiveStandaloneSessionsResult> {
    const sessionIds = this.parseSessionIds(rawSessionIds);
    return this.archiveMany(sessionIds);
  }

  unarchive(
    rawSessionIds: string[],
  ): Promise<UnarchiveStandaloneSessionsResult> {
    const sessionIds = this.parseSessionIds(rawSessionIds);
    return this.unarchiveMany(sessionIds);
  }

  delete(rawSessionIds: string[]): Promise<DeleteStandaloneSessionsResult> {
    const sessionIds = this.parseSessionIds(rawSessionIds);
    return this.deleteMany(sessionIds);
  }

  async cleanupDisconnectedCreate(
    created: CreatedStandaloneSession,
  ): Promise<void> {
    const runtime = this.responseCreateRuntimes.get(created);
    if (!runtime || created.session.clientId === undefined) {
      throw serviceError(
        'standalone_session_operation_failed',
        created.session.sessionId,
      );
    }
    await runtime.bridge.detachClient(
      created.session.sessionId,
      created.session.clientId,
    );
    this.responseCreateRuntimes.delete(created);
  }

  async cleanupDisconnectedRestore(
    restored: RestoredStandaloneSession,
  ): Promise<void> {
    const runtime = this.responseRestoreRuntimes.get(restored);
    if (!runtime) {
      throw serviceError(
        'standalone_session_operation_failed',
        restored.sessionId,
      );
    }
    await runtime.bridge.detachClient(restored.sessionId, restored.clientId);
    this.responseRestoreRuntimes.delete(restored);
  }

  load(
    rawSessionId: string,
    options: RestoreStandaloneSessionOptions = {},
  ): Promise<RestoredStandaloneSession> {
    return this.restore('load', rawSessionId, options);
  }

  resume(
    rawSessionId: string,
    options: RestoreStandaloneSessionOptions = {},
  ): Promise<RestoredStandaloneSession> {
    return this.restore('resume', rawSessionId, options);
  }

  resumeForInternalTask(
    rawSessionId: string,
    options: RestoreStandaloneSessionOptions = {},
  ): Promise<RestoredStandaloneSession> {
    return this.restore('resume', rawSessionId, options, 'any', 'any');
  }

  restoreLegacyForCompatibility(
    action: 'load' | 'resume',
    rawSessionId: string,
    options: RestoreStandaloneSessionOptions = {},
  ): Promise<RestoredStandaloneSession> {
    return this.restore(action, rawSessionId, options, 'legacy', 'any');
  }

  async assertCwdReadyUnderShared(
    expectedRuntime: WorkspaceRuntime,
    rawSessionId: string,
    allowRecovery = false,
    recoveredRoot?: ConversationRootIdentity,
  ): Promise<string> {
    const { sessionId } = parseRequiredSessionId(rawSessionId);
    this.options.assertRuntimeCurrent(expectedRuntime);
    await this.assertAccessRoot(expectedRuntime, recoveredRoot);
    this.options.assertRuntimeCurrent(expectedRuntime);
    const durable = await this.assertActiveStandaloneSession(
      expectedRuntime,
      sessionId,
      'any',
      'any',
    );
    const state = this.directoryStates.get(sessionId);
    if (!state) throw serviceError('working_directory_missing', sessionId);
    await this.assertPinnedDirectory(
      sessionId,
      state.pinned,
      allowRecovery,
      recoveredRoot,
    );
    this.options.assertRuntimeCurrent(expectedRuntime);
    const summary = expectedRuntime.bridge.getSessionSummary(sessionId);
    if (
      summary.sourceType !== STANDALONE_SESSION_SOURCE_TYPE ||
      summary.sourceId !== undefined ||
      normalizeSessionIdForLookup(summary.parentSessionId ?? '') !==
        normalizeSessionIdForLookup(
          durable.source.metadata.parentSessionId ?? '',
        ) ||
      summary.worktree !== undefined ||
      summary.branch !== undefined
    ) {
      throw serviceError('standalone_session_conflict', sessionId);
    }
    this.options.assertRuntimeCurrent(expectedRuntime);
    const currentCwd = expectedRuntime.bridge.getSessionCurrentCwd(sessionId);
    if (!isSameConversationPath(currentCwd, state.pinned.canonicalPath)) {
      throw serviceError('working_directory_compromised', sessionId);
    }
    this.options.assertRuntimeCurrent(expectedRuntime);
    const eventEpoch = expectedRuntime.bridge.getSessionEventEpoch(sessionId);
    if (!this.isReusableBinding(sessionId, state.pinned, eventEpoch)) {
      throw serviceError('working_directory_missing', sessionId);
    }
    this.options.assertRuntimeCurrent(expectedRuntime);
    return durable.storageSessionId;
  }

  async dispatchPrompt<T>(
    rawSessionId: string,
    dispatch: (
      runtime: WorkspaceRuntime,
      canonicalSessionId: string,
      onPromptAdmitted: () => void,
    ) => Promise<T>,
    allowRecovery = false,
  ): Promise<T> {
    const { sessionId } = parseRequiredSessionId(rawSessionId);
    const { runtime, recoveredRoot } = await this.access(allowRecovery);
    let result!: Promise<T>;
    await this.options.runRuntimeActivity(runtime, async () => {
      this.options.assertRuntimeCurrent(runtime);
      await this.options.lifecycle.runSharedMany([sessionId], async () => {
        await this.assertCwdReadyUnderShared(
          runtime,
          sessionId,
          allowRecovery,
          recoveredRoot,
        );
        let resolveAdmission!: () => void;
        const admission = new Promise<void>((resolve) => {
          resolveAdmission = resolve;
        });
        let admitted = false;
        const onPromptAdmitted = () => {
          if (admitted) return;
          admitted = true;
          resolveAdmission();
        };
        result = dispatch(runtime, sessionId, onPromptAdmitted);
        void result.then(resolveAdmission, resolveAdmission);
        await admission;
      });
    });
    return result;
  }

  async continueSession<T>(
    rawSessionId: string,
    dispatch: (
      runtime: WorkspaceRuntime,
      canonicalSessionId: string,
    ) => Promise<T>,
    allowRecovery = false,
  ): Promise<T> {
    const { sessionId } = parseRequiredSessionId(rawSessionId);
    const { runtime, recoveredRoot } = await this.access(allowRecovery);
    return this.options.runRuntimeActivity(runtime, async () => {
      this.options.assertRuntimeCurrent(runtime);
      return this.options.lifecycle.runSharedMany([sessionId], async () => {
        await this.assertCwdReadyUnderShared(
          runtime,
          sessionId,
          allowRecovery,
          recoveredRoot,
        );
        this.options.assertRuntimeCurrent(runtime);
        const result = await dispatch(runtime, sessionId);
        this.options.assertRuntimeCurrent(runtime);
        return result;
      });
    });
  }

  private reconcilePendingDeletions(runtime: WorkspaceRuntime): Promise<void> {
    const existing = this.reconciliations.get(runtime);
    if (existing) return existing;
    const pending = (async () => {
      const sessionIds = await this.options.deletionJournal.listSessionIds(32);
      for (const sessionId of sessionIds) {
        try {
          await this.options.lifecycle.runExclusiveAfterShared(
            sessionId,
            async () => {
              await this.reconcileDeletionUnderExclusive(runtime, sessionId);
            },
          );
        } catch {
          // A compromised or temporarily unavailable record is isolated to
          // its UUID. The exact operation for that UUID will surface the
          // structured failure while other sessions remain usable.
        }
      }
    })();
    this.reconciliations.set(runtime, pending);
    const clearPending = () => {
      if (this.reconciliations.get(runtime) === pending) {
        this.reconciliations.delete(runtime);
      }
    };
    void pending.then(clearPending, clearPending);
    return pending;
  }

  private async reconcileDeletionUnderExclusive(
    runtime: WorkspaceRuntime,
    sessionId: string,
    allowCommittedCleanupPending = false,
  ): Promise<'none' | 'rolled-back' | 'committed' | 'cleanup-pending'> {
    this.options.assertRuntimeCurrent(runtime);
    const root = await this.options.workspace.assertExactRoot(
      runtime.workspaceCwd,
    );
    let journal;
    try {
      journal = await this.options.deletionJournal.read(sessionId, root);
    } catch (error) {
      if (error instanceof StandaloneDeletionJournalError) {
        throw serviceError('deletion_recovery_compromised', sessionId);
      }
      throw error;
    }
    if (!journal) return 'none';

    if (await this.options.hasForeignSessionOwner(runtime, sessionId)) {
      throw serviceError('deletion_recovery_compromised', sessionId);
    }

    try {
      runtime.bridge.getSessionSummary(sessionId);
      throw serviceError('deletion_recovery_compromised', sessionId);
    } catch (error) {
      if (!(error instanceof SessionNotFoundError)) throw error;
    }

    const record = journal.prepared;
    const expected =
      record.directory.kind === 'present'
        ? await this.options.workspace.createStandaloneDeletionExpectation(
            sessionId,
            record.directory,
          )
        : undefined;
    const paths = await this.options.workspace.inspectStandaloneDeletionPaths(
      sessionId,
      expected,
    );
    if (paths.status === 'compromised') {
      throw serviceError('deletion_recovery_compromised', sessionId);
    }

    return runWithWorkspaceRuntimeStorage(runtime, async () => {
      const service = createWorkspaceRuntimeSessionService(runtime);
      const lease = await this.acquireLifecycleLease(
        service,
        record.storageSessionId,
      );
      const mapRecoveryError = (error: unknown): never => {
        if (error instanceof StandaloneSessionServiceError) throw error;
        if (error instanceof SessionTranscriptDurabilityError) {
          throw serviceError('transcript_deletion_outcome_unknown', sessionId);
        }
        if (
          error instanceof ConversationDirectoryIdentityError ||
          error instanceof SessionStorageEntryError ||
          error instanceof StandaloneDeletionJournalError
        ) {
          throw serviceError('deletion_recovery_compromised', sessionId);
        }
        throw serviceError(
          'working_directory_recovery_failed',
          sessionId,
          true,
        );
      };

      let durable: StoredStandaloneState;
      try {
        durable = await this.inspectStoredStandalone(runtime, sessionId);
        await lease.assertOwnedAndUnchanged();
        if (durable.kind === 'conflict' || durable.kind === 'foreign') {
          throw serviceError('deletion_recovery_compromised', sessionId);
        }
        if (record.version === 1 && durable.kind !== 'standalone') {
          const physical =
            await service.getSessionTranscriptLocationForLifecycle(
              record.storageSessionId,
            );
          if (physical === undefined) {
            throw serviceError(
              'transcript_deletion_outcome_unknown',
              sessionId,
            );
          }
          if (physical !== record.transcriptLocation) {
            throw serviceError('deletion_recovery_compromised', sessionId);
          }
          if (record.directory.kind === 'absent') {
            if (paths.status !== 'absent') {
              throw serviceError('deletion_recovery_compromised', sessionId);
            }
          } else if (paths.status === 'staged') {
            await this.options.workspace.restoreStagedStandaloneDirectory(
              sessionId,
              expected!,
            );
          } else if (paths.status !== 'normal') {
            throw serviceError('deletion_recovery_compromised', sessionId);
          }
          await this.options.workspace.confirmStandaloneRootDurability(root);
          await lease.assertOwnedAndUnchanged();
          if (
            !(await this.releaseLifecycleLease(lease, record.storageSessionId))
          ) {
            throw serviceError(
              'working_directory_recovery_failed',
              sessionId,
              true,
            );
          }
          try {
            await this.options.deletionJournal.clear(sessionId, root);
          } catch (error) {
            return mapRecoveryError(error);
          }
          return 'rolled-back';
        }
        if (durable.kind === 'standalone') {
          if (
            durable.storageSessionId !== record.storageSessionId ||
            durable.location !== record.transcriptLocation ||
            durable.source.metadata.parentSessionId !== undefined
          ) {
            throw serviceError('deletion_recovery_compromised', sessionId);
          }
          if (record.directory.kind === 'absent') {
            if (paths.status !== 'absent') {
              throw serviceError('deletion_recovery_compromised', sessionId);
            }
          } else if (paths.status === 'staged') {
            await this.options.workspace.restoreStagedStandaloneDirectory(
              sessionId,
              expected!,
            );
          } else if (paths.status !== 'normal') {
            throw serviceError('deletion_recovery_compromised', sessionId);
          }
          await this.options.workspace.confirmStandaloneRootDurability(root);
          await lease.assertOwnedAndUnchanged();
        } else {
          if (record.version !== 2) {
            throw serviceError('deletion_recovery_compromised', sessionId);
          }
          const physical =
            await service.getSessionTranscriptLocationForLifecycle(
              record.storageSessionId,
            );
          if (
            physical === 'conflict' ||
            (physical !== undefined && physical !== record.transcriptLocation)
          ) {
            throw serviceError('deletion_recovery_compromised', sessionId);
          }
          if (physical === record.transcriptLocation) {
            const removed = await service.removeSessionTranscriptForLifecycle(
              record.storageSessionId,
              record.transcriptLocation,
              record.transcriptParent,
              {
                assertStorageUnchanged: () => lease.assertOwnedAndUnchanged(),
                assertCanMutate: () =>
                  this.options.assertRuntimeCurrent(runtime),
              },
            );
            if (
              !removed ||
              (await service.getSessionTranscriptLocationForLifecycle(
                record.storageSessionId,
              )) !== undefined
            ) {
              throw serviceError('deletion_recovery_compromised', sessionId);
            }
          }
          await service.confirmSessionTranscriptDeletionForLifecycle(
            record.transcriptLocation,
            record.transcriptParent,
          );
        }
      } catch (error) {
        await this.releaseLifecycleLease(lease, record.storageSessionId);
        return mapRecoveryError(error);
      }

      if (durable.kind === 'standalone') {
        if (
          !(await this.releaseLifecycleLease(lease, record.storageSessionId))
        ) {
          throw serviceError(
            'working_directory_recovery_failed',
            sessionId,
            true,
          );
        }
        try {
          await this.options.deletionJournal.clear(sessionId, root);
        } catch (error) {
          return mapRecoveryError(error);
        }
        return 'rolled-back';
      }

      let cleanupPending = false;
      if (record.directory.kind === 'absent') {
        if (paths.status !== 'absent') {
          await this.releaseLifecycleLease(lease, record.storageSessionId);
          throw serviceError('deletion_recovery_compromised', sessionId);
        }
        try {
          await this.options.workspace.confirmStandaloneRootDurability(root);
        } catch (error) {
          if (error instanceof ConversationDirectoryIdentityError) {
            await this.releaseLifecycleLease(lease, record.storageSessionId);
            throw serviceError('deletion_recovery_compromised', sessionId);
          }
          cleanupPending = true;
        }
      } else if (paths.status === 'staged') {
        try {
          await this.options.workspace.removeStagedStandaloneDirectory(
            sessionId,
            expected!,
          );
        } catch (error) {
          if (error instanceof ConversationDirectoryIdentityError) {
            await this.releaseLifecycleLease(lease, record.storageSessionId);
            throw serviceError('deletion_recovery_compromised', sessionId);
          }
          cleanupPending = true;
        }
      } else if (paths.status !== 'absent') {
        await this.releaseLifecycleLease(lease, record.storageSessionId);
        throw serviceError('deletion_recovery_compromised', sessionId);
      } else {
        try {
          await this.options.workspace.confirmStandaloneRootDurability(root);
        } catch (error) {
          if (error instanceof ConversationDirectoryIdentityError) {
            await this.releaseLifecycleLease(lease, record.storageSessionId);
            throw serviceError('deletion_recovery_compromised', sessionId);
          }
          cleanupPending = true;
        }
      }
      let cleanupOwnershipLost = false;
      try {
        await service.cleanupRemovedSessionStateForLifecycle(
          record.storageSessionId,
          {
            assertCanMutate: () => this.options.assertRuntimeCurrent(runtime),
            assertCleanupOwned: () => {
              this.options.assertRuntimeCurrent(runtime);
              lease.assertCleanupOwned();
            },
          },
        );
      } catch (error) {
        cleanupPending = true;
        cleanupOwnershipLost =
          error instanceof SessionWriterError ||
          error instanceof ConversationRuntimeOwnershipError;
      }
      if (!cleanupOwnershipLost) {
        try {
          await runtime.bridge.deleteSessionAttachments(sessionId, {
            assertCanCommit: () => this.options.assertRuntimeCurrent(runtime),
          });
        } catch {
          cleanupPending = true;
        }
      }
      if (!(await this.releaseLifecycleLease(lease, record.storageSessionId))) {
        cleanupPending = true;
      }
      if (!cleanupPending) {
        try {
          await this.options.deletionJournal.clear(sessionId, root);
        } catch {
          cleanupPending = true;
        }
      }
      this.setDirectoryState(sessionId);
      runtime.bridge.markSessionCatalogChanged();
      this.invalidateListCaches(runtime);
      if (cleanupPending) {
        if (allowCommittedCleanupPending) return 'cleanup-pending';
        throw serviceError(
          'working_directory_recovery_failed',
          sessionId,
          true,
        );
      }
      return 'committed';
    });
  }

  private async inspectStoredStandalone(
    runtime: WorkspaceRuntime,
    sessionId: string,
    dirSnapshots: ChatsDirectorySnapshots | null = null,
  ): Promise<StoredStandaloneState> {
    try {
      return await runWithWorkspaceRuntimeStorage(runtime, async () => {
        const service = createWorkspaceRuntimeSessionService(runtime);
        const storageSessionId =
          await service.findSessionIdIgnoringCase(sessionId);
        if (storageSessionId === undefined) return { kind: 'missing' };
        const location = await service.getSessionLocation(storageSessionId);
        if (location === 'conflict') return { kind: 'conflict' };
        if (location !== 'active' && location !== 'archived') {
          return { kind: 'missing' };
        }
        const fingerprintBefore =
          dirSnapshots !== null
            ? await this.readStoredStandaloneFingerprint(
                runtime,
                storageSessionId,
                location,
                dirSnapshots,
              )
            : undefined;
        const source = await readLoadableConversationSession(
          storageSessionId,
          service,
        );
        if (source?.kind !== 'standalone') return { kind: 'foreign' };
        const fingerprintAfter =
          dirSnapshots !== null && fingerprintBefore !== undefined
            ? await this.readStoredStandaloneFingerprint(
                runtime,
                storageSessionId,
                location,
                dirSnapshots,
              )
            : undefined;
        return {
          kind: 'standalone',
          storageSessionId,
          location,
          source,
          ...(fingerprintBefore !== undefined &&
          fingerprintBefore === fingerprintAfter
            ? { validationFingerprint: fingerprintAfter }
            : {}),
        };
      });
    } catch (error) {
      if (error instanceof SessionIdCaseConflictError) {
        return { kind: 'conflict' };
      }
      throw error;
    }
  }

  private async inspectStoredStandaloneForList(
    runtime: WorkspaceRuntime,
    sessionId: string,
    dirSnapshots: ChatsDirectorySnapshots | null,
  ): Promise<StoredStandaloneState> {
    const cache = this.listCacheFor(runtime).durable;
    const cached = cache.get(sessionId);
    if (cached) {
      const current = await this.readStoredStandaloneFingerprint(
        runtime,
        cached.durable.storageSessionId,
        cached.durable.location,
        dirSnapshots,
      );
      if (current === cached.fingerprint) {
        cache.delete(sessionId);
        cache.set(sessionId, cached);
        return cached.durable;
      }
      cache.delete(sessionId);
    }

    const durable = await this.inspectStoredStandalone(
      runtime,
      sessionId,
      dirSnapshots,
    );
    if (
      durable.kind === 'standalone' &&
      durable.source.metadata.parentSessionId === undefined &&
      durable.validationFingerprint !== undefined
    ) {
      if (cache.size >= MAX_DURABLE_CACHE_ENTRIES && !cache.has(sessionId)) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(sessionId, {
        sessionId,
        durable,
        fingerprint: durable.validationFingerprint,
      });
    }
    return durable;
  }

  private readChatsDirectorySnapshots(
    runtime: WorkspaceRuntime,
  ): Promise<ChatsDirectorySnapshots | undefined> {
    return runWithWorkspaceRuntimeStorage(runtime, async () => {
      const service = createWorkspaceRuntimeSessionService(runtime);
      const entries = await Promise.all(
        (['active', 'archived'] as const).map(async (state) => {
          const directory = service.getChatsDirForArchiveState(state);
          try {
            const stats = await fsPromises.lstat(directory, { bigint: true });
            if (stats.ino === 0n || !stats.isDirectory()) return undefined;
            const names = await fsPromises.readdir(directory);
            const byLowerName = new Map<string, string[]>();
            for (const name of names) {
              const lower = name.toLowerCase();
              const bucket = byLowerName.get(lower);
              if (bucket) bucket.push(name);
              else byLowerName.set(lower, [name]);
            }
            for (const bucket of byLowerName.values()) {
              if (bucket.length > 1) bucket.sort();
            }
            return [
              state,
              {
                kind: 'present' as const,
                path: directory,
                dev: stats.dev,
                ino: stats.ino,
                byLowerName,
              },
            ] as const;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
              return [
                state,
                { kind: 'missing' as const, path: directory },
              ] as const;
            }
            return undefined;
          }
        }),
      );
      const active = entries[0]?.[1];
      const archived = entries[1]?.[1];
      return active && archived ? { active, archived } : undefined;
    });
  }

  private fingerprintChatsDirectorySnapshots(
    snapshots: ChatsDirectorySnapshots,
  ): string {
    const hash = createHash('sha256');
    for (const state of ['active', 'archived'] as const) {
      const dir = snapshots[state];
      hash.update(`${state}:`);
      if (dir.kind === 'missing') {
        hash.update('missing');
        continue;
      }
      hash.update(`${dir.dev}:${dir.ino}:`);
      const keys = [...dir.byLowerName.keys()].sort();
      hash.update(`${keys.length}`);
      for (const key of keys) {
        hash.update(`\0${key}`);
        const names = dir.byLowerName.get(key) ?? [];
        hash.update(`\0${names.length}`);
        for (const name of names) hash.update(`\0${name}`);
      }
    }
    return hash.digest('hex').slice(0, 24);
  }

  private readStoredStandaloneFingerprint(
    runtime: WorkspaceRuntime,
    storageSessionId: string,
    expectedLocation: SessionArchiveState,
    dirSnapshots: ChatsDirectorySnapshots | null,
  ): Promise<string | undefined> {
    return runWithWorkspaceRuntimeStorage(runtime, async () => {
      if (dirSnapshots === null) return undefined;
      const directories = dirSnapshots;
      const targetFilename = `${storageSessionId}.jsonl`;
      const lowerFilename = targetFilename.toLowerCase();
      const snapshots = await Promise.all(
        (['active', 'archived'] as const).map(async (state) => {
          const dir = directories[state];
          let dirPart: string;
          if (dir.kind === 'missing') {
            if (state === expectedLocation) return undefined;
            dirPart = [dir.path, 'directory', state, 'missing'].join(':');
          } else {
            const caseNames = dir.byLowerName.get(lowerFilename) ?? [];
            if (
              caseNames.length > 1 ||
              (state === expectedLocation && caseNames[0] !== targetFilename) ||
              (state !== expectedLocation && caseNames.length > 0)
            ) {
              return undefined;
            }
            dirPart = [
              dir.path,
              'directory',
              dir.dev,
              dir.ino,
              ...caseNames,
            ].join(':');
          }
          const filePath = path.join(dir.path, targetFilename);
          let filePart: string;
          try {
            const stats = await fsPromises.lstat(filePath, { bigint: true });
            if (stats.ino === 0n || !stats.isFile() || stats.nlink !== 1n) {
              return undefined;
            }
            if (state !== expectedLocation) return undefined;
            filePart = [
              filePath,
              'file',
              stats.dev,
              stats.ino,
              stats.size,
              stats.mtimeNs,
              stats.ctimeNs,
            ].join(':');
          } catch (error) {
            if (
              (error as NodeJS.ErrnoException).code !== 'ENOENT' ||
              state === expectedLocation
            ) {
              return undefined;
            }
            filePart = [filePath, 'file', 'missing'].join(':');
          }
          return `${dirPart}|${filePart}`;
        }),
      );
      return snapshots.every((snapshot) => snapshot !== undefined)
        ? JSON.stringify(snapshots)
        : undefined;
    });
  }

  private async acquireLifecycleLease(
    service: SessionService,
    storageSessionId: string,
  ): Promise<SessionWriterLease> {
    const pendingKey = normalizeSessionIdForLookup(storageSessionId);
    const pending = this.pendingLifecycleLeaseReleases.get(pendingKey);
    if (
      pending &&
      !(await this.releaseLifecycleLease(pending, storageSessionId)) &&
      this.pendingLifecycleLeaseReleases.get(pendingKey) === pending
    ) {
      throw new SessionWriterUnavailableError({
        message: 'A previous session writer lease is still being released.',
      });
    }
    // Parent-side lifecycle and maintenance acquisitions on the
    // Conversations runtime share the ACP writer's hardened local policy so a
    // provably dead same-domain writer does not fence recovery forever.
    const leaseOptions = {
      processKind: 'daemon' as const,
      reclaimPolicy: 'local' as const,
      takeoverPolicy: 'certified' as const,
    };
    try {
      return await service.acquireSessionWriterLease(
        storageSessionId,
        leaseOptions,
      );
    } catch (error) {
      if (
        !(error instanceof SessionWriterUnavailableError) &&
        !(error instanceof SessionTranscriptChangedError)
      ) {
        throw error;
      }
      return service.acquireSessionMaintenanceLease(
        storageSessionId,
        leaseOptions,
      );
    }
  }

  private async releaseLifecycleLease(
    lease: SessionWriterLease,
    storageSessionId: string,
  ): Promise<boolean> {
    const pendingKey = normalizeSessionIdForLookup(storageSessionId);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await lease.release();
        if (this.pendingLifecycleLeaseReleases.get(pendingKey) === lease) {
          this.pendingLifecycleLeaseReleases.delete(pendingKey);
        }
        return true;
      } catch (error) {
        if (error instanceof SessionWriterLostError) {
          if (this.pendingLifecycleLeaseReleases.get(pendingKey) === lease) {
            this.pendingLifecycleLeaseReleases.delete(pendingKey);
          }
          return false;
        }
        // The lease clears retryable terminal failures itself.
      }
    }
    if (!lease.isReleased || lease.isReleaseDurabilityPending) {
      this.pendingLifecycleLeaseReleases.set(pendingKey, lease);
    } else if (this.pendingLifecycleLeaseReleases.get(pendingKey) === lease) {
      this.pendingLifecycleLeaseReleases.delete(pendingKey);
    }
    return false;
  }

  private parseSessionIds(rawSessionIds: string[]): string[] {
    if (rawSessionIds.length === 0 || rawSessionIds.length > 100) {
      throw invalidRequest();
    }
    const sessionIds: string[] = [];
    const seen = new Set<string>();
    for (const rawSessionId of rawSessionIds) {
      const { sessionId } = parseRequiredSessionId(rawSessionId);
      if (!seen.has(sessionId)) {
        seen.add(sessionId);
        sessionIds.push(sessionId);
      }
    }
    return sessionIds;
  }

  private assertDisplayName(displayName: string): void {
    if (
      typeof displayName !== 'string' ||
      displayName.trim().length === 0 ||
      displayName.length > 256 ||
      /\p{Cc}/u.test(displayName)
    ) {
      throw new StandaloneSessionServiceError(
        'invalid_request',
        undefined,
        '`displayName` must be a non-empty string of at most 256 characters without control characters.',
      );
    }
  }

  private async requireTopLevelStoredStandalone(
    runtime: WorkspaceRuntime,
    sessionId: string,
  ): Promise<Extract<StoredStandaloneState, { kind: 'standalone' }>> {
    const durable = await this.inspectStoredStandalone(runtime, sessionId);
    if (durable.kind === 'missing') {
      throw serviceError('standalone_session_not_found', sessionId);
    }
    if (
      durable.kind !== 'standalone' ||
      durable.storageSessionId.toLowerCase() !== sessionId ||
      durable.source.metadata.parentSessionId !== undefined
    ) {
      throw serviceError('standalone_session_conflict', sessionId);
    }
    return durable;
  }

  private assertMatchingLiveStandalone(
    live: BridgeSessionSummary,
    durable: Extract<StoredStandaloneState, { kind: 'standalone' }>,
    sessionId: string,
  ): void {
    if (
      live.sourceType !== STANDALONE_SESSION_SOURCE_TYPE ||
      live.sourceId !== undefined ||
      live.parentSessionId !== undefined ||
      durable.source.metadata.parentSessionId !== undefined ||
      live.worktree !== undefined ||
      live.branch !== undefined
    ) {
      throw serviceError('standalone_session_conflict', sessionId);
    }
  }

  private async closeLiveStandaloneIfPresent(
    runtime: WorkspaceRuntime,
    durable: Extract<StoredStandaloneState, { kind: 'standalone' }>,
    sessionId: string,
  ): Promise<void> {
    let live: BridgeSessionSummary;
    try {
      live = runtime.bridge.getSessionSummary(sessionId);
    } catch (error) {
      if (error instanceof SessionNotFoundError) return;
      throw error;
    }
    this.assertMatchingLiveStandalone(live, durable, sessionId);
    if (live.hasActivePrompt || live.clientCount > 0) {
      throw serviceError('session_busy', sessionId, true);
    }
    try {
      const closed = await runtime.bridge.killSession(sessionId, {
        requireZeroAttaches: true,
      });
      if (!closed) throw serviceError('session_busy', sessionId, true);
    } catch (error) {
      if (error instanceof StandaloneSessionServiceError) throw error;
      throw serviceError('session_busy', sessionId, true);
    }
    try {
      runtime.bridge.getSessionSummary(sessionId);
      throw serviceError('session_busy', sessionId, true);
    } catch (error) {
      if (!(error instanceof SessionNotFoundError)) throw error;
    }
    this.releaseDirectoryPin(sessionId);
  }

  private batchError(sessionId: string, error: unknown): StandaloneBatchError {
    if (error instanceof StandaloneSessionServiceError) {
      return { sessionId, code: error.code, message: error.message };
    }
    // Preserve the session-writer protocol kind so a batch caller can
    // distinguish a fenced same-session conflict from a storage failure.
    if (error instanceof SessionWriterError) {
      return { sessionId, code: error.errorKind, message: error.message };
    }
    const mapped = serviceError(
      'standalone_session_operation_failed',
      sessionId,
    );
    return { sessionId, code: mapped.code, message: mapped.message };
  }

  private async reconcileCatalogAfterLifecycleError(
    runtime: WorkspaceRuntime,
    sessionId: string,
    expectedLocation: 'active' | 'archived',
  ): Promise<void> {
    try {
      const durable = await this.inspectStoredStandalone(runtime, sessionId);
      if (
        durable.kind !== 'standalone' ||
        durable.location !== expectedLocation
      ) {
        return;
      }
      runtime.bridge.markSessionCatalogChanged();
      this.invalidateListCaches(runtime);
    } catch {
      return;
    }
  }

  private async archiveMany(
    sessionIds: string[],
  ): Promise<ArchiveStandaloneSessionsResult> {
    const result: ArchiveStandaloneSessionsResult = {
      archived: [],
      alreadyArchived: [],
      notFound: [],
      errors: [],
    };
    const runtime = await this.options.ensureRuntime();
    await this.options.runRuntimeActivity(runtime, async () => {
      await this.options.workspace.assertExactRoot(runtime.workspaceCwd);
      await this.reconcilePendingDeletions(runtime);
      for (const sessionId of sessionIds) {
        try {
          const outcome = await this.options.lifecycle.runExclusiveAfterShared(
            sessionId,
            async () => {
              await this.reconcileDeletionUnderExclusive(runtime, sessionId);
              const durable = await this.requireTopLevelStoredStandalone(
                runtime,
                sessionId,
              );
              if (durable.location === 'archived') return 'alreadyArchived';
              await this.closeLiveStandaloneIfPresent(
                runtime,
                durable,
                sessionId,
              );
              return runWithWorkspaceRuntimeStorage(runtime, async () => {
                const service = createWorkspaceRuntimeSessionService(runtime);
                const lease = await this.acquireLifecycleLease(
                  service,
                  durable.storageSessionId,
                );
                let archiveOutcome: 'archived' | 'alreadyArchived';
                try {
                  const locked = await this.requireTopLevelStoredStandalone(
                    runtime,
                    sessionId,
                  );
                  if (locked.location === 'archived') {
                    archiveOutcome = 'alreadyArchived';
                  } else {
                    await lease.assertOwnedAndUnchanged();
                    const archived = await service.archiveSessions(
                      [locked.storageSessionId],
                      {
                        knownLocation: 'active',
                        resolveConflicts: false,
                        assertStorageUnchanged: () =>
                          lease.assertOwnedAndUnchanged(),
                        assertCanMutate: () =>
                          this.options.assertRuntimeCurrent(runtime),
                        assertCleanupOwned: () => {
                          this.options.assertRuntimeCurrent(runtime);
                          lease.assertCleanupOwned();
                        },
                      },
                    );
                    if (archived.errors[0]) throw archived.errors[0].error;
                    archiveOutcome =
                      archived.archived.length > 0
                        ? 'archived'
                        : 'alreadyArchived';
                  }
                } catch (error) {
                  await this.releaseLifecycleLease(
                    lease,
                    durable.storageSessionId,
                  );
                  throw error;
                }
                if (
                  !(await this.releaseLifecycleLease(
                    lease,
                    durable.storageSessionId,
                  ))
                ) {
                  throw new SessionWriterUnavailableError();
                }
                return archiveOutcome;
              });
            },
          );
          result[outcome].push(sessionId);
          runtime.bridge.markSessionCatalogChanged();
          this.invalidateListCaches(runtime);
        } catch (error) {
          await this.reconcileCatalogAfterLifecycleError(
            runtime,
            sessionId,
            'archived',
          );
          if (
            error instanceof StandaloneSessionServiceError &&
            error.code === 'standalone_session_not_found'
          ) {
            result.notFound.push(sessionId);
          } else {
            result.errors.push(this.batchError(sessionId, error));
          }
        }
      }
    });
    return result;
  }

  private async unarchiveMany(
    sessionIds: string[],
  ): Promise<UnarchiveStandaloneSessionsResult> {
    const result: UnarchiveStandaloneSessionsResult = {
      unarchived: [],
      alreadyActive: [],
      notFound: [],
      errors: [],
    };
    const runtime = await this.options.ensureRuntime();
    await this.options.runRuntimeActivity(runtime, async () => {
      await this.options.workspace.assertExactRoot(runtime.workspaceCwd);
      await this.reconcilePendingDeletions(runtime);
      for (const sessionId of sessionIds) {
        try {
          const outcome = await this.options.lifecycle.runExclusiveAfterShared(
            sessionId,
            async () => {
              await this.reconcileDeletionUnderExclusive(runtime, sessionId);
              const durable = await this.requireTopLevelStoredStandalone(
                runtime,
                sessionId,
              );
              if (durable.location === 'active') return 'alreadyActive';
              try {
                runtime.bridge.getSessionSummary(sessionId);
                throw serviceError('standalone_session_conflict', sessionId);
              } catch (error) {
                if (!(error instanceof SessionNotFoundError)) throw error;
              }
              return runWithWorkspaceRuntimeStorage(runtime, async () => {
                const service = createWorkspaceRuntimeSessionService(runtime);
                const lease = await this.acquireLifecycleLease(
                  service,
                  durable.storageSessionId,
                );
                let unarchiveOutcome: 'unarchived' | 'alreadyActive';
                try {
                  const locked = await this.requireTopLevelStoredStandalone(
                    runtime,
                    sessionId,
                  );
                  if (locked.location === 'active') {
                    unarchiveOutcome = 'alreadyActive';
                  } else {
                    await lease.assertOwnedAndUnchanged();
                    const unarchived = await service.unarchiveSessions(
                      [locked.storageSessionId],
                      {
                        knownLocation: 'archived',
                        resolveConflicts: false,
                        assertStorageUnchanged: () =>
                          lease.assertOwnedAndUnchanged(),
                        assertCanMutate: () =>
                          this.options.assertRuntimeCurrent(runtime),
                        assertCleanupOwned: () => {
                          this.options.assertRuntimeCurrent(runtime);
                          lease.assertCleanupOwned();
                        },
                      },
                    );
                    if (unarchived.errors[0]) throw unarchived.errors[0].error;
                    unarchiveOutcome =
                      unarchived.unarchived.length > 0
                        ? 'unarchived'
                        : 'alreadyActive';
                  }
                } catch (error) {
                  await this.releaseLifecycleLease(
                    lease,
                    durable.storageSessionId,
                  );
                  throw error;
                }
                if (
                  !(await this.releaseLifecycleLease(
                    lease,
                    durable.storageSessionId,
                  ))
                ) {
                  throw new SessionWriterUnavailableError();
                }
                return unarchiveOutcome;
              });
            },
          );
          result[outcome].push(sessionId);
          runtime.bridge.markSessionCatalogChanged();
          this.invalidateListCaches(runtime);
        } catch (error) {
          await this.reconcileCatalogAfterLifecycleError(
            runtime,
            sessionId,
            'active',
          );
          if (
            error instanceof StandaloneSessionServiceError &&
            error.code === 'standalone_session_not_found'
          ) {
            result.notFound.push(sessionId);
          } else {
            result.errors.push(this.batchError(sessionId, error));
          }
        }
      }
    });
    return result;
  }

  private async deleteMany(
    sessionIds: string[],
  ): Promise<DeleteStandaloneSessionsResult> {
    const result: DeleteStandaloneSessionsResult = {
      removed: [],
      notFound: [],
      errors: [],
      fileCleanupPending: [],
    };
    const runtime = await this.options.ensureRuntime();
    await this.options.runRuntimeActivity(runtime, async () => {
      await this.options.workspace.assertExactRoot(runtime.workspaceCwd);
      await this.reconcilePendingDeletions(runtime);
      for (const sessionId of sessionIds) {
        try {
          const outcome = await this.options.lifecycle.runExclusiveAfterShared(
            sessionId,
            () => this.deleteUnderExclusive(runtime, sessionId),
          );
          if (outcome === 'notFound') {
            result.notFound.push(sessionId);
          } else {
            result.removed.push(sessionId);
            if (outcome === 'cleanupPending') {
              result.fileCleanupPending.push(sessionId);
            }
          }
        } catch (error) {
          if (
            error instanceof StandaloneSessionServiceError &&
            error.code === 'standalone_session_not_found'
          ) {
            result.notFound.push(sessionId);
          } else {
            result.errors.push(this.batchError(sessionId, error));
          }
        }
      }
    });
    return result;
  }

  private async deleteUnderExclusive(
    runtime: WorkspaceRuntime,
    sessionId: string,
  ): Promise<'removed' | 'cleanupPending' | 'notFound'> {
    const recovered = await this.reconcileDeletionUnderExclusive(
      runtime,
      sessionId,
      true,
    );
    if (recovered === 'committed') return 'removed';
    if (recovered === 'cleanup-pending') return 'cleanupPending';
    let durable: Extract<StoredStandaloneState, { kind: 'standalone' }>;
    try {
      durable = await this.requireTopLevelStoredStandalone(runtime, sessionId);
    } catch (error) {
      if (
        error instanceof StandaloneSessionServiceError &&
        error.code === 'standalone_session_not_found'
      ) {
        return 'notFound';
      }
      throw error;
    }
    if (await this.options.hasForeignSessionOwner(runtime, sessionId)) {
      throw serviceError('standalone_session_conflict', sessionId);
    }
    await this.closeLiveStandaloneIfPresent(runtime, durable, sessionId);
    const root = await this.options.workspace.assertExactRoot(
      runtime.workspaceCwd,
    );

    return runWithWorkspaceRuntimeStorage(runtime, async () => {
      const service = createWorkspaceRuntimeSessionService(runtime);
      const lease = await this.acquireLifecycleLease(
        service,
        durable.storageSessionId,
      );
      let transcriptCommitted = false;
      let directoryWasStaged = false;
      let cleanupPending = false;
      let leaseReleased = false;
      try {
        const locked = await this.requireTopLevelStoredStandalone(
          runtime,
          sessionId,
        );
        if (
          locked.storageSessionId !== durable.storageSessionId ||
          locked.location !== durable.location
        ) {
          throw serviceError('standalone_session_conflict', sessionId);
        }
        await lease.assertOwnedAndUnchanged();
        const transcriptParent =
          await service.getSessionTranscriptParentIdentityForLifecycle(
            locked.location,
          );
        // The local session was closed above and the lifecycle lease is now
        // held, so capture the directory identity fresh rather than trusting
        // a pin that may predate another participant's legitimate recreation.
        const pinned = this.effectiveDirectoryPin(runtime, sessionId);
        const paths =
          await this.options.workspace.inspectStandaloneDeletionPaths(
            sessionId,
            pinned,
          );
        if (paths.status === 'compromised' || paths.status === 'staged') {
          throw serviceError('working_directory_compromised', sessionId);
        }
        const directory: StandaloneDeletionRecordV2['directory'] =
          paths.status === 'normal'
            ? {
                kind: 'present',
                normalName: paths.identity.name,
                stagedName: `${paths.identity.name}.deleting`,
                device: paths.identity.device,
                inode: paths.identity.inode,
                inodeVerifiable: paths.identity.inode !== 0,
              }
            : { kind: 'absent' };
        const prepared: StandaloneDeletionRecordV2 = {
          version: 2,
          phase: 'prepared',
          sessionId,
          storageSessionId: locked.storageSessionId,
          transcriptLocation: locked.location,
          transcriptParent,
          root: {
            canonicalPath: root.canonicalRoot,
            device: root.device,
            inode: root.inode,
            inodeVerifiable: root.inodeVerifiable,
          },
          directory,
        };
        await this.options.deletionJournal.writePrepared(prepared, root);
        if (paths.status === 'normal') {
          try {
            await this.options.workspace.stageStandaloneDirectory(
              sessionId,
              paths.identity,
            );
            directoryWasStaged = true;
            await this.options.deletionJournal.writeStaged(
              { ...prepared, phase: 'staged' },
              root,
            );
          } catch (error) {
            await this.rollbackPreparedDeletion(
              sessionId,
              root,
              paths.identity,
            );
            throw error;
          }
        }

        try {
          transcriptCommitted =
            await service.removeSessionTranscriptForLifecycle(
              locked.storageSessionId,
              locked.location,
              prepared.transcriptParent,
              {
                assertStorageUnchanged: () => lease.assertOwnedAndUnchanged(),
                assertCanMutate: () =>
                  this.options.assertRuntimeCurrent(runtime),
              },
            );
        } catch (error) {
          if (error instanceof SessionTranscriptDurabilityError) {
            throw serviceError(
              'transcript_deletion_outcome_unknown',
              sessionId,
            );
          }
          let physical: SessionArchiveState | 'conflict' | undefined;
          try {
            physical = await service.getSessionTranscriptLocationForLifecycle(
              locked.storageSessionId,
            );
          } catch {
            throw serviceError(
              'transcript_deletion_outcome_unknown',
              sessionId,
            );
          }
          if (physical === locked.location) {
            await this.rollbackPreparedDeletion(
              sessionId,
              root,
              paths.status === 'normal' ? paths.identity : undefined,
            );
            throw serviceError('transcript_deletion_failed', sessionId, true);
          }
          if (physical === undefined) {
            try {
              await service.confirmSessionTranscriptDeletionForLifecycle(
                locked.location,
                prepared.transcriptParent,
              );
            } catch {
              throw serviceError(
                'transcript_deletion_outcome_unknown',
                sessionId,
              );
            }
            transcriptCommitted = true;
          } else {
            throw serviceError(
              'transcript_deletion_outcome_unknown',
              sessionId,
            );
          }
        }
        if (!transcriptCommitted) {
          let physical: SessionArchiveState | 'conflict' | undefined;
          try {
            physical = await service.getSessionTranscriptLocationForLifecycle(
              locked.storageSessionId,
            );
          } catch {
            throw serviceError(
              'transcript_deletion_outcome_unknown',
              sessionId,
            );
          }
          if (physical === undefined) {
            try {
              await service.confirmSessionTranscriptDeletionForLifecycle(
                locked.location,
                prepared.transcriptParent,
              );
            } catch {
              throw serviceError(
                'transcript_deletion_outcome_unknown',
                sessionId,
              );
            }
            transcriptCommitted = true;
          } else if (physical === locked.location) {
            await this.rollbackPreparedDeletion(
              sessionId,
              root,
              paths.status === 'normal' ? paths.identity : undefined,
            );
            throw serviceError('transcript_deletion_failed', sessionId, true);
          } else {
            throw serviceError(
              'transcript_deletion_outcome_unknown',
              sessionId,
            );
          }
        }

        let cleanupOwnershipLost = false;
        try {
          await service.cleanupRemovedSessionStateForLifecycle(
            locked.storageSessionId,
            {
              assertCanMutate: () => this.options.assertRuntimeCurrent(runtime),
              assertCleanupOwned: () => {
                this.options.assertRuntimeCurrent(runtime);
                lease.assertCleanupOwned();
              },
            },
          );
        } catch (error) {
          cleanupPending = true;
          cleanupOwnershipLost =
            error instanceof SessionWriterError ||
            error instanceof ConversationRuntimeOwnershipError;
        }
        if (!cleanupOwnershipLost) {
          try {
            await runtime.bridge.deleteSessionAttachments(sessionId, {
              assertCanCommit: () => this.options.assertRuntimeCurrent(runtime),
            });
          } catch {
            cleanupPending = true;
          }
          if (directoryWasStaged && paths.status === 'normal') {
            try {
              await this.options.workspace.removeStagedStandaloneDirectory(
                sessionId,
                paths.identity,
              );
            } catch {
              cleanupPending = true;
            }
          }
        }
        if (
          !(await this.releaseLifecycleLease(lease, durable.storageSessionId))
        ) {
          cleanupPending = true;
        }
        leaseReleased = true;
        if (!cleanupPending) {
          try {
            await this.options.deletionJournal.clear(sessionId, root);
          } catch {
            cleanupPending = true;
          }
        }
        this.setDirectoryState(sessionId);
        runtime.bridge.markSessionCatalogChanged();
        this.invalidateListCaches(runtime);
        return cleanupPending ? 'cleanupPending' : 'removed';
      } finally {
        if (!leaseReleased) {
          await this.releaseLifecycleLease(lease, durable.storageSessionId);
        }
      }
    });
  }

  private async rollbackPreparedDeletion(
    sessionId: string,
    root: ConversationDirectoryIdentity['root'],
    expected?: ConversationDirectoryIdentity,
  ): Promise<void> {
    try {
      if (expected) {
        const paths =
          await this.options.workspace.inspectStandaloneDeletionPaths(
            sessionId,
            expected,
          );
        if (paths.status === 'staged') {
          await this.options.workspace.restoreStagedStandaloneDirectory(
            sessionId,
            expected,
          );
        } else if (paths.status !== 'normal') {
          throw serviceError('deletion_recovery_compromised', sessionId);
        }
      }
      await this.options.workspace.confirmStandaloneRootDurability(root);
      await this.options.deletionJournal.clear(sessionId, root);
    } catch (error) {
      if (error instanceof StandaloneSessionServiceError) throw error;
      throw serviceError('working_directory_recovery_failed', sessionId, true);
    }
  }

  private async restore(
    action: 'load' | 'resume',
    rawSessionId: string,
    options: RestoreStandaloneSessionOptions,
    requiredPersistence: 'any' | 'legacy' = 'any',
    requiredScope: 'top-level' | 'any' = 'top-level',
  ): Promise<RestoredStandaloneSession> {
    const { sessionId } = parseRequiredSessionId(rawSessionId);
    const { runtime, recoveredRoot } = await this.access(
      requiredScope === 'top-level',
    );
    let reservation: { release(): void } | undefined;
    try {
      return await this.options.runRuntimeActivity(runtime, async () => {
        this.options.assertRuntimeCurrent(runtime);
        await this.assertAccessRoot(runtime, recoveredRoot);
        this.options.assertRuntimeCurrent(runtime);
        if (!recoveredRoot) await this.reconcilePendingDeletions(runtime);
        this.options.assertRuntimeCurrent(runtime);
        reservation = this.options.requestedSessionIdAdmission.reserveRestore(
          sessionId,
          {
            bridge: runtime.bridge,
            workspaceCwd: runtime.workspaceCwd,
            workspaceId: runtime.workspaceId,
          },
        );
        this.options.assertRuntimeCurrent(runtime);
        return this.options.lifecycle.runExclusiveAfterShared(
          sessionId,
          async () => {
            if (recoveredRoot) {
              if (await this.options.deletionJournal.hasRecord(sessionId)) {
                throw serviceError(
                  'standalone_session_conflict',
                  sessionId,
                  true,
                );
              }
            } else {
              await this.reconcileDeletionUnderExclusive(runtime, sessionId);
            }
            const durable = await this.assertActiveStandaloneSession(
              runtime,
              sessionId,
              requiredPersistence,
              requiredScope,
            );

            let existing: BridgeSessionSummary | undefined;
            let existingEpoch: string | undefined;
            let existingCurrentCwd: string | undefined;
            try {
              existing = runtime.bridge.getSessionSummary(sessionId);
              this.options.assertRuntimeCurrent(runtime);
              existingEpoch = runtime.bridge.getSessionEventEpoch(sessionId);
              this.options.assertRuntimeCurrent(runtime);
              existingCurrentCwd =
                runtime.bridge.getSessionCurrentCwd(sessionId);
              this.options.assertRuntimeCurrent(runtime);
            } catch (error) {
              if (!(error instanceof SessionNotFoundError)) throw error;
              if (existing) this.beginTerminalQuarantine(runtime);
            }
            const existingIsLegacyStandalone =
              existing !== undefined &&
              requiredPersistence === 'legacy' &&
              existing.sourceId === undefined &&
              (existing.sourceType === undefined ||
                existing.sourceType === 'default' ||
                isWorkspaceSubSessionSourceType(existing.sourceType)) &&
              normalizeSessionIdForLookup(existing.parentSessionId ?? '') ===
                normalizeSessionIdForLookup(
                  durable.source.metadata.parentSessionId ?? '',
                ) &&
              existing.worktree === undefined &&
              existing.branch === undefined;
            if (existing && existingIsLegacyStandalone) {
              if (existing.hasActivePrompt || existing.clientCount > 0) {
                throw serviceError('session_busy', sessionId, true);
              }
              try {
                const closed = await runtime.bridge.killSession(sessionId, {
                  requireZeroAttaches: true,
                });
                this.options.assertRuntimeCurrent(runtime);
                if (!closed) {
                  throw serviceError('session_busy', sessionId, true);
                }
              } catch (error) {
                if (error instanceof StandaloneSessionServiceError) throw error;
                throw serviceError('session_busy', sessionId, true);
              }
              existing = undefined;
              existingEpoch = undefined;
              existingCurrentCwd = undefined;
            }
            if (
              existing &&
              (existing.sourceType !== STANDALONE_SESSION_SOURCE_TYPE ||
                existing.sourceId !== undefined ||
                normalizeSessionIdForLookup(existing.parentSessionId ?? '') !==
                  normalizeSessionIdForLookup(
                    durable.source.metadata.parentSessionId ?? '',
                  ) ||
                existing.worktree !== undefined ||
                existing.branch !== undefined)
            ) {
              throw serviceError('standalone_session_conflict', sessionId);
            }
            const prepared = await this.prepareRestoreDirectory(
              runtime,
              sessionId,
              requiredScope === 'top-level',
              recoveredRoot,
              async () => {
                if (!existing) return;
                if (existing.hasActivePrompt || existing.clientCount > 0) {
                  throw serviceError('session_busy', sessionId, true);
                }
                try {
                  const closed = await runtime.bridge.killSession(sessionId, {
                    requireZeroAttaches: true,
                  });
                  this.options.assertRuntimeCurrent(runtime);
                  if (!closed) {
                    throw serviceError('session_busy', sessionId, true);
                  }
                } catch (error) {
                  if (error instanceof StandaloneSessionServiceError) {
                    throw error;
                  }
                  throw serviceError('session_busy', sessionId, true);
                }
                existing = undefined;
                existingEpoch = undefined;
                existingCurrentCwd = undefined;
              },
            );
            this.options.assertRuntimeCurrent(runtime);
            const reusableBeforeAttach =
              existingEpoch !== undefined &&
              this.isReusableBinding(
                sessionId,
                prepared.identity,
                existingEpoch,
              ) &&
              existingCurrentCwd !== undefined &&
              isSameConversationPath(
                existingCurrentCwd,
                prepared.identity.canonicalPath,
              );
            if (existing?.hasActivePrompt && !reusableBeforeAttach) {
              throw serviceError('session_busy', sessionId, true);
            }

            this.options.assertRuntimeCurrent(runtime);
            const request: BridgeStandaloneRestoreSessionRequest = {
              sessionId,
              workspaceCwd: runtime.workspaceCwd,
              ...(durable.source.metadata.parentSessionId !== undefined
                ? {
                    parentSessionId: normalizeSessionIdForLookup(
                      durable.source.metadata.parentSessionId,
                    ),
                  }
                : {}),
              ...(options.clientId !== undefined
                ? { clientId: options.clientId }
                : {}),
              ...(action === 'load' && options.historyPageSize !== undefined
                ? { historyPageSize: options.historyPageSize }
                : {}),
              ...(action === 'load' && options.compactedReplayMode !== undefined
                ? { compactedReplayMode: options.compactedReplayMode }
                : {}),
              ...(action === 'load' && options.liveReplayMode !== undefined
                ? { liveReplayMode: options.liveReplayMode }
                : {}),
              ...(options.hideInheritedHistory !== undefined
                ? { hideInheritedHistory: options.hideInheritedHistory }
                : {}),
              ...(options.approvalMode !== undefined
                ? { approvalMode: options.approvalMode }
                : {}),
              ...(action === 'load' ? { historyReplay: 'response' } : {}),
            };
            const restored = await runtime.bridge.restoreStandaloneSession(
              action,
              request,
            );
            this.assertRuntimeCurrentOrQuarantine(runtime);
            if (
              restored.sessionId !== sessionId ||
              restored.sourceType !== STANDALONE_SESSION_SOURCE_TYPE ||
              restored.sourceId !== undefined ||
              restored.worktree !== undefined ||
              restored.branch !== undefined ||
              (existing === undefined && restored.attached) ||
              (existing !== undefined && !restored.attached)
            ) {
              await this.discardUntrustedSpawnResult(runtime.bridge, restored);
              this.beginTerminalQuarantine(runtime);
            }
            let restoredSummary: BridgeSessionSummary;
            try {
              restoredSummary = runtime.bridge.getSessionSummary(sessionId);
            } catch {
              await this.discardRestoreResult(runtime, sessionId, restored);
              this.beginTerminalQuarantine(runtime);
            }
            const expectedParent = durable.source.metadata.parentSessionId;
            if (
              restoredSummary.sourceType !== STANDALONE_SESSION_SOURCE_TYPE ||
              restoredSummary.sourceId !== undefined ||
              normalizeSessionIdForLookup(
                restoredSummary.parentSessionId ?? '',
              ) !== normalizeSessionIdForLookup(expectedParent ?? '') ||
              restoredSummary.worktree !== undefined ||
              restoredSummary.branch !== undefined
            ) {
              await this.discardRestoreResult(runtime, sessionId, restored);
              this.beginTerminalQuarantine(runtime);
            }
            this.options.assertRuntimeCurrent(runtime);
            const eventEpoch = runtime.bridge.getSessionEventEpoch(sessionId);
            if (existingEpoch !== undefined && existingEpoch !== eventEpoch) {
              await this.discardRestoreResult(runtime, sessionId, restored);
              this.beginTerminalQuarantine(runtime);
            }

            const canReuse =
              restored.attached &&
              this.isReusableBinding(
                sessionId,
                prepared.identity,
                eventEpoch,
              ) &&
              restored.currentCwd !== undefined &&
              isSameConversationPath(
                restored.currentCwd,
                prepared.identity.canonicalPath,
              );
            if (canReuse) {
              try {
                await this.assertPinnedDirectory(
                  sessionId,
                  prepared.identity,
                  requiredScope === 'top-level',
                  recoveredRoot,
                );
              } catch (error) {
                await this.discardRestoreResult(runtime, sessionId, restored);
                throw error;
              }
            } else {
              if (restored.hasActivePrompt) {
                await this.discardRestoreResult(runtime, sessionId, restored);
                throw serviceError('session_busy', sessionId, true);
              }
              try {
                this.options.assertRuntimeCurrent(runtime);
                await this.bindAndRelease(
                  runtime,
                  sessionId,
                  prepared.identity,
                  undefined,
                  recoveredRoot,
                );
                restored.currentCwd = prepared.identity.canonicalPath;
              } catch (error) {
                if (error instanceof TerminalQuarantineSignal) throw error;
                await this.discardRestoreResult(runtime, sessionId, restored);
                if (error instanceof StandaloneSessionServiceError) {
                  throw error;
                }
                if (error instanceof CdWhilePromptActiveError) {
                  throw serviceError('session_busy', sessionId, true);
                }
                throw serviceError('working_directory_compromised', sessionId);
              }
            }
            const hydratedDisplayName = await hydrateSessionDisplayName({
              liveDisplayName:
                restored.displayName ?? restoredSummary.displayName,
              storageSessionId: durable.storageSessionId,
              sessionService: createWorkspaceRuntimeSessionService(runtime),
            });
            this.options.assertRuntimeCurrent(runtime);
            const response: RestoredStandaloneSession = {
              ...restored,
              ...(hydratedDisplayName
                ? { displayName: hydratedDisplayName }
                : {}),
              sessionId,
              workspaceCwd: runtime.workspaceCwd,
              currentCwd: prepared.identity.canonicalPath,
              sourceType: STANDALONE_SESSION_SOURCE_TYPE,
              context: { kind: 'standalone' },
              projectlessOutputDirectory: prepared.identity.canonicalPath,
              workingDirectory: {
                state: prepared.state,
                ...(prepared.state === 'recreated'
                  ? {
                      warnings: [
                        'The previous standalone working directory was missing and was recreated; its files could not be recovered.',
                      ],
                    }
                  : {}),
              },
            };
            this.responseRestoreRuntimes.set(response, runtime);
            return response;
          },
        );
      });
    } catch (error) {
      if (error instanceof TerminalQuarantineSignal) {
        await error.completion.catch(() => undefined);
        throw serviceError('standalone_session_conflict', sessionId);
      }
      if (error instanceof SessionIdCaseConflictError) {
        if (requiredPersistence === 'legacy') throw error;
        throw serviceError('standalone_session_conflict', sessionId);
      }
      throw error;
    } finally {
      reservation?.release();
    }
  }

  async createWithInitialPrompt(
    request: CreateStandaloneSessionRequest,
    prompt: string,
  ): Promise<CreatedStandaloneSession> {
    const created = await this.createInternal(request, prompt);
    return {
      session: created.session,
      projectlessOutputDirectory: created.projectlessOutputDirectory,
      workingDirectory: created.workingDirectory,
    };
  }

  create(
    request: CreateStandaloneSessionRequest,
  ): Promise<CreatedStandaloneSession> {
    return this.createInternal(request);
  }

  async createChildWithInitialPrompt(
    request: CreateStandaloneChildSessionRequest,
    prompt: string,
  ): Promise<CreatedStandaloneChildSession> {
    const created = await this.createInternal(
      request,
      prompt,
      request,
      request.promptId,
    );
    if (!created.initialPrompt) {
      throw serviceError(
        'standalone_creation_outcome_unknown',
        normalizeSessionIdForLookup(request.sessionId),
      );
    }
    return { ...created, initialPrompt: created.initialPrompt };
  }

  private async createInternal(
    request: CreateStandaloneSessionRequest,
    prompt?: string,
    parentRequest?: Pick<
      CreateStandaloneChildSessionRequest,
      'parentSessionId'
    >,
    promptId: string = randomUUID(),
  ): Promise<CreatedStandaloneSessionInternal> {
    const startupConfig = parseSessionStartupConfig(
      request.startupConfig,
      request,
    );
    request = { ...request, ...(startupConfig ? { startupConfig } : {}) };
    const { sessionId } = parseRequiredSessionId(request.sessionId);
    let entry: CreatingEntry | undefined;
    const attempt: CreationAttempt = {
      diagnostic: {
        sessionId,
        phase: 'runtime',
        reason: 'unknown',
        dispatchState: 'not_dispatched',
        cleanupOutcome: 'not_needed',
      },
    };
    try {
      if (parentRequest !== undefined)
        attempt.diagnostic.phase = 'parent_validation';
      const parentSessionId =
        parentRequest === undefined
          ? undefined
          : parseRequiredSessionId(parentRequest.parentSessionId).sessionId;
      if (parentSessionId !== undefined) {
        attempt.diagnostic.phase = 'parent_validation';
        attempt.diagnostic.relatedSessionId = parentSessionId;
        if (parentSessionId === sessionId)
          throw serviceError('standalone_session_conflict', parentSessionId);
      }
      attempt.diagnostic.phase = 'runtime';
      const runtime = await this.options.ensureRuntime();
      attempt.diagnostic.workspaceId = runtime.workspaceId;
      return await this.options.runRuntimeActivity(runtime, async () => {
        this.options.assertRuntimeCurrent(runtime);
        await this.pinRoot(runtime);
        this.options.assertRuntimeCurrent(runtime);
        await this.reconcilePendingDeletions(runtime);
        this.options.assertRuntimeCurrent(runtime);
        const creatingEntry = this.insertCreating(
          sessionId,
          runtime,
          parentSessionId === undefined ? 'top-level' : 'child',
        );
        entry = creatingEntry;
        creatingEntry.reservation =
          await this.options.requestedSessionIdAdmission.reserveCreate(
            sessionId,
            {
              bridge: runtime.bridge,
              workspaceCwd: runtime.workspaceCwd,
              workspaceId: runtime.workspaceId,
            },
          );
        this.options.assertRuntimeCurrent(runtime);
        const create = async (persistedParentSessionId?: string) => {
          const created = await this.options.lifecycle.runExclusiveAfterShared(
            sessionId,
            () =>
              this.createUnderExclusive(
                runtime,
                sessionId,
                request,
                prompt,
                promptId,
                attempt,
                persistedParentSessionId,
              ),
          );
          this.responseCreateRuntimes.set(created, runtime);
          return created;
        };
        if (parentSessionId === undefined) return create();
        return this.options.lifecycle.runSharedMany(
          [parentSessionId],
          async () => {
            attempt.diagnostic.phase = 'parent_validation';
            const persistedParentSessionId =
              await this.assertCwdReadyUnderShared(runtime, parentSessionId);
            const parent = runtime.bridge.getSessionSummary(parentSessionId);
            if (
              parent.sourceType !== STANDALONE_SESSION_SOURCE_TYPE ||
              parent.sourceId !== undefined ||
              parent.parentSessionId !== undefined
            ) {
              throw serviceError(
                'standalone_session_conflict',
                parentSessionId,
              );
            }
            return create(persistedParentSessionId);
          },
        );
      });
    } catch (error) {
      if (error instanceof TerminalQuarantineSignal) {
        attempt.cause ??= error.cause ?? error;
        attempt.diagnostic.cleanupOutcome = 'unknown';
        await error.completion.then(
          () => {
            attempt.diagnostic.cleanupOutcome = 'quarantined';
          },
          () => undefined,
        );
        const outcome = serviceError(
          'standalone_creation_outcome_unknown',
          sessionId,
          false,
          attempt.cause,
        );
        this.recordCreationFailure(attempt, outcome);
        throw outcome;
      }
      const loadRefusal =
        error instanceof SystemOverloadedError
          ? error
          : error instanceof StandaloneSessionSpawnError &&
              error.cause instanceof SystemOverloadedError
            ? error.cause
            : undefined;
      if (loadRefusal) {
        // Expected backpressure, not a creation defect: answer the retryable
        // 503 without creation-failure diagnostics operators alert on.
        attempt.cause ??= loadRefusal;
        throw loadRefusal;
      }
      attempt.cause ??= error;
      this.recordCreationFailure(attempt, error);
      throw error;
    } finally {
      const ownedEntry = entry;
      if (
        ownedEntry &&
        ownedEntry.state !== 'quarantine-frozen' &&
        this.creating.get(sessionId) === ownedEntry
      ) {
        this.creating.delete(sessionId);
        ownedEntry.reservation?.release();
      }
    }
  }

  private recordCreationFailure(
    attempt: CreationAttempt,
    error: unknown,
  ): void {
    const diagnostic = attempt.diagnostic;
    const cause =
      attempt.cause instanceof StandaloneSessionSpawnError
        ? attempt.cause.cause
        : attempt.cause;
    if (diagnostic.reason === 'unknown') {
      if (cause instanceof BridgeTimeoutError)
        diagnostic.reason = 'rpc_timeout';
      else if (cause instanceof BridgeChannelClosedError)
        diagnostic.reason = 'transport_closed';
      else if (cause instanceof ConversationRuntimeOwnershipError)
        diagnostic.reason = 'runtime_changed';
    }
    if (error instanceof StandaloneSessionServiceError) {
      error.creationDiagnostic = { ...diagnostic };
    }
    const message = 'Standalone session creation failed.';
    const attributes = {
      'session.id': diagnostic.sessionId,
      'creation.phase': diagnostic.phase,
      'creation.reason': diagnostic.reason,
      'creation.dispatch_state': diagnostic.dispatchState,
      'creation.cleanup_outcome': diagnostic.cleanupOutcome,
      ...(diagnostic.relatedSessionId
        ? { 'creation.related_session_id': diagnostic.relatedSessionId }
        : {}),
      ...(diagnostic.workspaceId
        ? { 'workspace.id': diagnostic.workspaceId }
        : {}),
    };
    try {
      recordDaemonError(undefined, new Error(message), attributes);
      emitDaemonLog(message, attributes);
    } catch {
      /* Diagnostics must not affect creation. */
    }
    try {
      this.options.daemonLog?.warn(message, { ...diagnostic });
    } catch {
      /* Best effort. */
    }
  }

  private insertCreating(
    canonicalSessionId: string,
    runtime: WorkspaceRuntime,
    scope: 'top-level' | 'child',
  ): CreatingEntry {
    if (this.terminal) {
      this.options.assertRuntimeCurrent(runtime);
      throw serviceError(
        'standalone_creation_outcome_unknown',
        canonicalSessionId,
      );
    }
    if (this.creating.has(canonicalSessionId)) {
      throw serviceError(
        'standalone_session_conflict',
        canonicalSessionId,
        true,
      );
    }
    const entry: CreatingEntry = {
      canonicalSessionId,
      runtime,
      scope,
      state: 'running',
    };
    this.creating.set(canonicalSessionId, entry);
    return entry;
  }

  private async createUnderExclusive(
    runtime: WorkspaceRuntime,
    sessionId: string,
    request: CreateStandaloneSessionRequest & {
      sourceType?: string;
      sourceId?: string;
    },
    prompt: string | undefined,
    promptId: string,
    attempt: CreationAttempt,
    parentSessionId?: string,
  ): Promise<CreatedStandaloneSessionInternal> {
    attempt.diagnostic.phase = 'durable_validation';
    this.options.assertRuntimeCurrent(runtime);
    await this.reconcileDeletionUnderExclusive(runtime, sessionId);
    this.options.assertRuntimeCurrent(runtime);
    await this.assertPersistedSessionAbsent(runtime, sessionId);
    this.options.assertRuntimeCurrent(runtime);
    attempt.diagnostic.phase = 'directory_prepare';
    const prepared =
      await this.options.workspace.prepareStandaloneDirectory(sessionId);
    this.options.assertRuntimeCurrent(runtime);
    this.setDirectoryState(sessionId, { pinned: prepared.identity });

    attempt.diagnostic.phase = 'spawn_pre_dispatch';
    attempt.diagnostic.dispatchState = 'unknown';
    let session: BridgeSession;
    try {
      session = await runtime.bridge.spawnStandaloneSession({
        workspaceCwd: runtime.workspaceCwd,
        sessionId,
        ...(parentSessionId !== undefined ? { parentSessionId } : {}),
        ...(request.modelServiceId !== undefined
          ? { modelServiceId: request.modelServiceId }
          : {}),
        ...(request.approvalMode !== undefined
          ? { approvalMode: request.approvalMode }
          : {}),
        ...(request.automaticMemory !== undefined
          ? { automaticMemory: request.automaticMemory }
          : {}),
      });
    } catch (error) {
      attempt.cause = error;
      attempt.diagnostic.dispatchState =
        error instanceof StandaloneSessionSpawnError
          ? error.dispatched
            ? 'dispatched'
            : 'not_dispatched'
          : 'unknown';
      if (attempt.diagnostic.dispatchState !== 'not_dispatched')
        attempt.diagnostic.phase = 'spawn_dispatched';
      if (error instanceof StandaloneSessionSpawnError && !error.dispatched) {
        // A paired Bridge refuses an ID a direct creator registered after
        // shared admission. Nothing was dispatched, so nothing is rolled back,
        // and the live owner's transcript on disk is expected.
        const conflict =
          error.cause instanceof RequestedSessionIdRejectedError &&
          error.cause.errorKind === 'session_id_conflict';
        if (!conflict) {
          try {
            await this.assertPersistedSessionAbsent(runtime, sessionId);
          } catch {
            this.beginTerminalQuarantine(runtime);
          }
        }
        if (error.cause instanceof SystemOverloadedError) {
          // Load backpressure is a retryable refusal, not a creation defect:
          // keep the 503 system_overloaded contract instead of a 500 rollback.
          throw error.cause;
        }
        const outcome = conflict
          ? serviceError('standalone_session_conflict', sessionId, false, error)
          : serviceError(
              'standalone_creation_rolled_back',
              sessionId,
              true,
              error,
            );
        if (!conflict) attempt.diagnostic.cleanupOutcome = 'rolled_back';
        if (error.cause instanceof AcpChildCapacityExceededError) {
          throw new StandaloneSessionServiceError(
            outcome.code,
            sessionId,
            outcome.message,
            outcome.retryable,
            {
              code: error.cause.code,
              maxConcurrentChildren: error.cause.maxConcurrentChildren,
              committedAcpChildren: error.cause.committedAcpChildren,
            },
            { cause: error },
          );
        }
        throw outcome;
      }
      this.beginTerminalQuarantine(runtime);
    }
    attempt.diagnostic.dispatchState = 'dispatched';
    attempt.diagnostic.phase = 'spawn_dispatched';
    this.assertRuntimeCurrentOrQuarantine(runtime);
    if (
      session.attached ||
      session.sessionId !== sessionId ||
      session.sourceType !== STANDALONE_SESSION_SOURCE_TYPE ||
      session.sourceId !== undefined ||
      session.worktree !== undefined ||
      session.branch !== undefined ||
      (parentSessionId === undefined
        ? session.parentSessionPersisted !== undefined
        : session.parentSessionPersisted !== true)
    ) {
      await this.discardUntrustedSpawnResult(runtime.bridge, session);
      this.beginTerminalQuarantine(runtime);
    }
    if (session.sourcePersisted !== true) {
      attempt.diagnostic.phase = 'source_persistence';
      attempt.diagnostic.reason = 'source_not_confirmed';
      const outcome = serviceError(
        'standalone_creation_rolled_back',
        sessionId,
        true,
      );
      attempt.cause = outcome;
      attempt.diagnostic.cleanupOutcome = 'unknown';
      await this.cleanRollbackBeforePersistence(runtime, sessionId);
      attempt.diagnostic.cleanupOutcome = 'rolled_back';
      throw outcome;
    }
    attempt.diagnostic.phase = 'durable_validation';

    try {
      await this.assertDurableStandaloneSession(
        runtime,
        sessionId,
        parentSessionId,
      );
    } catch (error) {
      if (error instanceof TerminalQuarantineSignal) throw error;
      attempt.cause = error;
      this.beginTerminalQuarantine(runtime);
    }
    this.assertRuntimeCurrentOrQuarantine(runtime);
    if (
      isScheduledTaskRunSource(request) &&
      request.modelServiceId !== undefined &&
      session.modelApplied === false
    ) {
      attempt.diagnostic.phase = 'model_selection';
      attempt.cause = serviceError('model_selection_failed', sessionId, true);
      attempt.diagnostic.cleanupOutcome = 'unknown';
      await this.rollbackSessionAndDiscardDirectory(runtime, sessionId);
      attempt.diagnostic.cleanupOutcome = 'rolled_back';
      throw serviceError('model_selection_failed', sessionId, true);
    }
    let initialPrompt:
      | CreatedStandaloneChildSession['initialPrompt']
      | undefined;
    const startupConfig = request.startupConfig;
    let startupPreparationFailed = false;
    attempt.diagnostic.phase = 'binding';
    try {
      await this.bindAndRelease(
        runtime,
        sessionId,
        prepared.identity,
        startupConfig
          ? async () => {
              const startupConfigApplied = await applySessionStartupConfig(
                runtime.bridge,
                sessionId,
                startupConfig,
              ).catch((error: unknown) => {
                startupPreparationFailed = isSessionStartupConfigError(error);
                throw error;
              });
              if (
                parentSessionId &&
                startupConfigApplied.modelServiceId !==
                  startupConfig.modelServiceId
              ) {
                startupPreparationFailed = true;
                throw new SessionStartupConfigError(
                  'startup_config_rejected',
                  'The sub-session did not confirm the inherited model.',
                  sessionId,
                );
              }
              this.assertRuntimeCurrentOrQuarantine(runtime);
              session = {
                ...session,
                modelApplied: true,
                startupConfigApplied,
              };
            }
          : undefined,
      );
      if (prompt !== undefined) {
        attempt.diagnostic.phase = 'initial_prompt';
        initialPrompt = await this.admitInitialPrompt(
          runtime.bridge,
          sessionId,
          prompt,
          promptId,
        );
      }
      this.assertRuntimeCurrentOrQuarantine(runtime);
    } catch (error) {
      if (error instanceof TerminalQuarantineSignal) throw error;
      attempt.cause = error;
      if (startupPreparationFailed) {
        attempt.diagnostic.cleanupOutcome = 'unknown';
        await this.rollbackSessionAndDiscardDirectory(runtime, sessionId);
        attempt.diagnostic.cleanupOutcome = 'rolled_back';
        throw error;
      }
      attempt.diagnostic.cleanupOutcome = 'unknown';
      await this.closeOwnedSessionOrQuarantine(runtime, sessionId);
      attempt.diagnostic.cleanupOutcome = 'closed';
      // bindAndRelease already translates its quarantine refusals at the
      // throw site: let the classification through rather than rewrapping
      // it as a creation-outcome failure.
      if (
        error instanceof StandaloneSessionServiceError &&
        error.code === 'managed_engine_quarantined'
      ) {
        throw error;
      }
      if (isManagedEngineQuarantineRefusal(error)) {
        throw serviceError(
          'managed_engine_quarantined',
          sessionId,
          true,
          error,
        );
      }
      throw serviceError(
        'standalone_creation_outcome_unknown',
        sessionId,
        false,
        error,
      );
    }

    try {
      runtime.bridge.markSessionCatalogChanged();
      this.invalidateListCaches(runtime);
    } catch {
      // The durable session and admitted prompt are already committed.
    }
    return {
      session: {
        ...session,
        currentCwd: prepared.identity.canonicalPath,
      },
      projectlessOutputDirectory: prepared.identity.canonicalPath,
      workingDirectory: { state: 'ready' },
      ...(initialPrompt ? { initialPrompt } : {}),
    };
  }

  private async bindAndRelease(
    runtime: WorkspaceRuntime,
    sessionId: string,
    pinned: ConversationDirectoryIdentity,
    beforeRelease?: () => Promise<void>,
    recoveredRoot?: ConversationRootIdentity,
  ): Promise<void> {
    const expectation = toBridgeExpectation(sessionId, pinned);
    const changed = await runtime.bridge.changeSessionCwd(sessionId, {
      path: pinned.canonicalPath,
      allowedRoots: [runtime.workspaceCwd],
      managedRelocation: 'live-conversation',
      conversationDirectoryExpectation: expectation,
    });
    this.assertRuntimeCurrentOrQuarantine(runtime);
    if (!isSameConversationPath(changed.newCwd, pinned.canonicalPath)) {
      throw serviceError('working_directory_compromised', sessionId);
    }
    await this.assertPinnedDirectory(sessionId, pinned, false, recoveredRoot);
    this.assertRuntimeCurrentOrQuarantine(runtime);
    const eventEpoch = runtime.bridge.getSessionEventEpoch(sessionId);
    this.assertRuntimeCurrentOrQuarantine(runtime);
    try {
      await runtime.bridge.commitManagedConversationBinding(
        sessionId,
        expectation,
      );
    } catch (error) {
      if (error instanceof TerminalQuarantineSignal) throw error;
      try {
        this.assertRuntimeCurrentOrQuarantine(runtime);
        await runtime.bridge.commitManagedConversationBinding(
          sessionId,
          expectation,
        );
      } catch (retryError) {
        if (retryError instanceof TerminalQuarantineSignal) {
          throw new TerminalQuarantineSignal(retryError.completion, error);
        }
        // A quarantined-engine refusal lifts once its stop proves: keeping
        // the activation retryable, not freezing the runtime that might
        // lift seconds later. Translate at the throw site, once, so every
        // caller — create and restore alike — sees one classification.
        if (isManagedEngineQuarantineRefusal(retryError)) {
          throw serviceError(
            'managed_engine_quarantined',
            sessionId,
            true,
            retryError,
          );
        }
        this.beginTerminalQuarantine(runtime, error);
      }
    }
    this.assertRuntimeCurrentOrQuarantine(runtime);
    await this.assertPinnedDirectory(sessionId, pinned, false, recoveredRoot);
    this.assertRuntimeCurrentOrQuarantine(runtime);
    if (runtime.bridge.getSessionEventEpoch(sessionId) !== eventEpoch) {
      this.beginTerminalQuarantine(runtime);
    }
    this.setDirectoryState(sessionId, {
      pinned,
      agentBound: { eventEpoch, released: false },
    });
    if (beforeRelease) {
      await beforeRelease();
      this.assertRuntimeCurrentOrQuarantine(runtime);
    }
    try {
      this.assertRuntimeCurrentOrQuarantine(runtime);
      await runtime.bridge.releaseManagedConversationBinding(
        sessionId,
        expectation,
      );
    } catch (error) {
      if (error instanceof TerminalQuarantineSignal) throw error;
      try {
        this.assertRuntimeCurrentOrQuarantine(runtime);
        await runtime.bridge.releaseManagedConversationBinding(
          sessionId,
          expectation,
        );
      } catch (retryError) {
        if (retryError instanceof TerminalQuarantineSignal) {
          throw new TerminalQuarantineSignal(retryError.completion, error);
        }
        // Same one-shot translation as the commit arm above: the release
        // path's callers classify a liftable quarantine once.
        if (isManagedEngineQuarantineRefusal(retryError)) {
          throw serviceError(
            'managed_engine_quarantined',
            sessionId,
            true,
            retryError,
          );
        }
        this.setDirectoryState(sessionId, { pinned });
        this.beginTerminalQuarantine(runtime, error);
      }
    }
    this.assertRuntimeCurrentOrQuarantine(runtime);
    if (runtime.bridge.getSessionEventEpoch(sessionId) !== eventEpoch) {
      this.setDirectoryState(sessionId, { pinned });
      this.beginTerminalQuarantine(runtime);
    }
    // A cold load during drift bound ACP to the current observation. The
    // daemon keeps its original root so a return to that inode works too.
    const bound: DirectoryState = {
      pinned:
        recoveredRoot && this.rootBinding
          ? { ...pinned, root: this.rootBinding.identity }
          : pinned,
      agentBound: { eventEpoch, released: true },
    };
    this.setDirectoryState(sessionId, bound);
    const pin = await OverlayDirectoryPin.capture(pinned.canonicalPath, pinned);
    if (this.directoryStates.get(sessionId) !== bound || !bound.agentBound) {
      pin?.close();
      throw serviceError('working_directory_missing', sessionId);
    }
    bound.agentBound.pin = pin;
  }

  private async inspectBinding(
    sessionId: string,
    expected: ConversationDirectoryIdentity | undefined,
    allowRecovery: boolean,
    recoveredRoot?: ConversationRootIdentity,
  ) {
    const state = this.directoryStates.get(sessionId);
    const inode =
      allowRecovery && state?.pinned === expected && state?.agentBound?.released
        ? await state.agentBound.pin?.changedInode()
        : undefined;
    if (
      (inode || recoveredRoot) &&
      (await this.options.deletionJournal.hasRecord(sessionId))
    ) {
      throw serviceError('standalone_session_conflict', sessionId, true);
    }
    const observed =
      expected && (inode || recoveredRoot)
        ? {
            ...expected,
            inode: inode ?? expected.inode,
            root: recoveredRoot
              ? { ...expected.root, inode: recoveredRoot.inode }
              : expected.root,
          }
        : expected;
    const result = recoveredRoot
      ? await this.options.workspace.inspectStandaloneDirectory(
          sessionId,
          observed,
          recoveredRoot.inode,
        )
      : await this.options.workspace.inspectStandaloneDirectory(
          sessionId,
          observed,
        );
    // Keep the released binding (including its embedded root) stable. Only the
    // path checks in this operation may use the independently verified numbers.
    if (result.status === 'ready' && expected && observed !== expected) {
      if (this.directoryStates.get(sessionId) !== state)
        throw serviceError('working_directory_compromised', sessionId);
      return { status: 'ready' as const, identity: expected };
    }
    return result;
  }

  private async assertPinnedDirectory(
    sessionId: string,
    pinned: ConversationDirectoryIdentity,
    allowRecovery: boolean,
    recoveredRoot?: ConversationRootIdentity,
  ): Promise<void> {
    const inspected = await this.inspectBinding(
      sessionId,
      pinned,
      allowRecovery,
      recoveredRoot,
    );
    if (inspected.status === 'missing') {
      throw serviceError('working_directory_missing', sessionId);
    }
    if (inspected.status === 'compromised') {
      throw serviceError('working_directory_compromised', sessionId);
    }
  }

  private async assertPersistedSessionAbsent(
    runtime: WorkspaceRuntime,
    sessionId: string,
  ): Promise<void> {
    const existing = await runWithWorkspaceRuntimeStorage(runtime, () =>
      createWorkspaceRuntimeSessionService(runtime).findSessionIdIgnoringCase(
        sessionId,
      ),
    );
    if (existing !== undefined) {
      throw serviceError('standalone_session_conflict', sessionId);
    }
  }

  private async assertActiveStandaloneSession(
    runtime: WorkspaceRuntime,
    sessionId: string,
    requiredPersistence: 'any' | 'legacy' = 'any',
    requiredScope: 'top-level' | 'any' = 'top-level',
  ): Promise<{
    storageSessionId: string;
    source: LoadableConversationSession;
  }> {
    const result = await runWithWorkspaceRuntimeStorage(runtime, async () => {
      const service = createWorkspaceRuntimeSessionService(runtime);
      const storageSessionId =
        await service.findSessionIdIgnoringCase(sessionId);
      if (storageSessionId === undefined) return { kind: 'not-found' } as const;
      const location = await service.getSessionLocation(storageSessionId);
      if (location === 'conflict') return { kind: 'conflict' } as const;
      if (location !== 'active' && location !== 'archived') {
        return { kind: 'not-found' } as const;
      }
      const source = await readLoadableConversationSession(
        storageSessionId,
        service,
      );
      if (
        source?.kind !== 'standalone' ||
        (requiredPersistence === 'legacy' && source.persistence !== 'legacy') ||
        (requiredScope === 'top-level' &&
          source.metadata.parentSessionId !== undefined)
      ) {
        return { kind: 'not-found' } as const;
      }
      if (location === 'archived') return { kind: 'archived' } as const;
      return { kind: 'active', storageSessionId, source } as const;
    });
    if (result.kind === 'conflict') {
      throw serviceError('standalone_session_conflict', sessionId);
    }
    if (result.kind === 'archived') {
      throw serviceError('session_archived', sessionId);
    }
    if (result.kind !== 'active') {
      throw serviceError('standalone_session_not_found', sessionId);
    }
    return result;
  }

  /**
   * A pin is authoritative only while its matching local bridge session
   * generation remains resident. A bare pin left by a terminal close, an
   * entry whose session an idle reap dropped, or a replaced event epoch is
   * daemon-local history: discard it rather than condemning a directory
   * another participant may have legitimately recreated. An indeterminate
   * bridge probe fails closed by propagating.
   */
  private effectiveDirectoryPin(
    runtime: WorkspaceRuntime,
    sessionId: string,
  ): ConversationDirectoryIdentity | undefined {
    const state = this.directoryStates.get(sessionId);
    if (!state) return undefined;
    const bound = state.agentBound;
    if (!bound) {
      this.setDirectoryState(sessionId);
      return undefined;
    }
    let eventEpoch: string;
    try {
      eventEpoch = runtime.bridge.getSessionEventEpoch(sessionId);
    } catch (error) {
      if (error instanceof SessionNotFoundError) {
        this.setDirectoryState(sessionId);
        return undefined;
      }
      throw error;
    }
    if (eventEpoch !== bound.eventEpoch) {
      this.setDirectoryState(sessionId);
      return undefined;
    }
    return state.pinned;
  }

  private async prepareRestoreDirectory(
    runtime: WorkspaceRuntime,
    sessionId: string,
    allowRecovery: boolean,
    recoveredRoot?: ConversationRootIdentity,
    beforeRecreate?: () => Promise<void>,
  ): Promise<PreparedRestoreDirectory> {
    const expected = this.effectiveDirectoryPin(runtime, sessionId);
    const inspected = await this.inspectBinding(
      sessionId,
      expected,
      allowRecovery,
      recoveredRoot,
    );
    if (inspected.status === 'compromised') {
      throw serviceError('working_directory_compromised', sessionId);
    }
    if (inspected.status === 'ready') {
      if (!this.directoryStates.get(sessionId)) {
        this.setDirectoryState(sessionId, { pinned: inspected.identity });
      }
      return { identity: inspected.identity, state: 'ready' };
    }

    if (recoveredRoot)
      throw serviceError('working_directory_missing', sessionId);
    await beforeRecreate?.();
    const ensured = await this.options.workspace.ensureStandaloneDirectory(
      sessionId,
      expected,
    );
    if (ensured.status === 'compromised') {
      throw serviceError('working_directory_compromised', sessionId);
    }
    this.setDirectoryState(sessionId, { pinned: ensured.identity });
    return { identity: ensured.identity, state: 'recreated' };
  }

  private isReusableBinding(
    sessionId: string,
    pinned: ConversationDirectoryIdentity,
    eventEpoch: string,
  ): boolean {
    const state = this.directoryStates.get(sessionId);
    return (
      state !== undefined &&
      isSameDirectoryIdentity(state.pinned, pinned) &&
      state.agentBound?.released === true &&
      state.agentBound.eventEpoch === eventEpoch
    );
  }

  private async discardRestoreResult(
    runtime: WorkspaceRuntime,
    sessionId: string,
    session: BridgeRestoredSession,
  ): Promise<void> {
    this.releaseDirectoryPin(sessionId);
    try {
      this.options.assertRuntimeCurrent(runtime);
      if (session.attached) {
        await runtime.bridge.detachClient(session.sessionId, session.clientId);
        return;
      }
      const closed = await runtime.bridge.killSession(session.sessionId, {
        requireZeroAttaches: true,
      });
      if (closed) return;
    } catch (error) {
      if (error instanceof TerminalQuarantineSignal) throw error;
    }
    this.beginTerminalQuarantine(runtime);
  }

  private async readStandaloneSummary(
    runtime: WorkspaceRuntime,
    sessionId: string,
    requiredScope: 'top-level' | 'any',
  ): Promise<StandaloneSessionSummary> {
    const durable = await runWithWorkspaceRuntimeStorage(runtime, async () => {
      const service = createWorkspaceRuntimeSessionService(runtime);
      const storageSessionId =
        await service.findSessionIdIgnoringCase(sessionId);
      if (storageSessionId === undefined) return undefined;
      const location = await service.getSessionLocation(storageSessionId);
      if (location === 'conflict') {
        throw serviceError('standalone_session_conflict', sessionId);
      }
      if (location === undefined) return undefined;
      const source = await readLoadableConversationSession(
        storageSessionId,
        service,
      );
      if (source?.kind !== 'standalone') {
        return undefined;
      }
      if (
        requiredScope === 'top-level' &&
        source.metadata.parentSessionId !== undefined
      ) {
        return undefined;
      }
      const item = await service.getSessionListItem(storageSessionId, location);
      if (!item) return undefined;
      let prs: Awaited<ReturnType<typeof readSessionPrs>>;
      try {
        prs = await readSessionPrs(
          service.getPrSessionPathForArchiveState(storageSessionId, location),
        );
      } catch {
        prs = null;
      }
      const recencyAt = await service
        .getSessionRecencyAt(storageSessionId, location, {
          allowSidecarWrite: runtime.trusted !== false,
        })
        .catch(() => undefined);
      return { item, location, source, prs, recencyAt };
    });
    if (!durable) {
      throw serviceError('standalone_session_not_found', sessionId);
    }
    if (durable.item.sessionId.toLowerCase() !== sessionId) {
      throw serviceError('standalone_session_conflict', sessionId);
    }
    const summary = toStandaloneSummary(
      durable.item,
      runtime.workspaceCwd,
      sessionId,
      durable.location === 'archived',
      durable.source,
    );
    summary.recencyAt = durable.recencyAt ?? summary.createdAt;
    return durable.prs
      ? {
          ...summary,
          prs: durable.prs.map(({ number, url }) => ({ number, url })),
        }
      : summary;
  }

  private async assertDurableStandaloneSession(
    runtime: WorkspaceRuntime,
    sessionId: string,
    parentSessionId?: string,
  ): Promise<void> {
    const durable = await runWithWorkspaceRuntimeStorage(runtime, async () => {
      const service = createWorkspaceRuntimeSessionService(runtime);
      const storageSessionId =
        await service.findSessionIdIgnoringCase(sessionId);
      if (storageSessionId !== sessionId) return undefined;
      const location = await service.getSessionLocation(storageSessionId);
      if (location !== 'active') return undefined;
      const metadata = await service.readCreationMetadataIfReadable(
        storageSessionId,
        'active',
      );
      return { metadata };
    });
    if (
      durable?.metadata?.sourceType !== STANDALONE_SESSION_SOURCE_TYPE ||
      durable.metadata.sourceId !== undefined ||
      normalizeSessionIdForLookup(durable.metadata.parentSessionId ?? '') !==
        normalizeSessionIdForLookup(parentSessionId ?? '')
    ) {
      this.beginTerminalQuarantine(runtime);
    }
  }

  private async cleanRollbackBeforePersistence(
    runtime: WorkspaceRuntime,
    sessionId: string,
  ): Promise<void> {
    try {
      await this.closeOwnedSessionOrQuarantine(runtime, sessionId);
      const absent = await runWithWorkspaceRuntimeStorage(runtime, async () => {
        const service = createWorkspaceRuntimeSessionService(runtime);
        const removed = await service.removeSession(sessionId);
        if (removed) runtime.bridge.markSessionCatalogChanged();
        return (
          (await service.findSessionIdIgnoringCase(sessionId)) === undefined
        );
      });
      if (!absent) this.beginTerminalQuarantine(runtime);
      this.invalidateListCaches(runtime);
    } catch (error) {
      if (error instanceof TerminalQuarantineSignal) throw error;
      this.beginTerminalQuarantine(runtime);
    }
  }

  private async rollbackSessionAndDiscardDirectory(
    runtime: WorkspaceRuntime,
    sessionId: string,
  ): Promise<void> {
    await this.cleanRollbackBeforePersistence(runtime, sessionId);
    try {
      await this.options.workspace.discardEmptyConversationDirectory(sessionId);
    } catch (error) {
      debugLogger.warn(
        `Could not discard the rolled-back standalone directory for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    this.setDirectoryState(sessionId);
  }

  private async closeOwnedSessionOrQuarantine(
    runtime: WorkspaceRuntime,
    sessionId: string,
  ): Promise<void> {
    try {
      const closed = await runtime.bridge.killSession(sessionId, {
        requireZeroAttaches: true,
      });
      if (closed) return;
    } catch {
      // Unknown close outcome requires terminal containment.
    }
    this.beginTerminalQuarantine(runtime);
  }

  private async discardUntrustedSpawnResult(
    bridge: AcpSessionBridge,
    session: BridgeSession,
  ): Promise<void> {
    try {
      if (session.attached) {
        await bridge.detachClient(session.sessionId, session.clientId);
      } else {
        await bridge.killSession(session.sessionId, {
          requireZeroAttaches: true,
        });
      }
    } catch {
      // Terminal quarantine below owns the unknown cleanup outcome.
    }
  }

  private async admitInitialPrompt(
    bridge: AcpSessionBridge,
    sessionId: string,
    prompt: string,
    promptId: string,
  ): Promise<CreatedStandaloneChildSession['initialPrompt']> {
    const primedTailUuid = await prefetchBridgeTranscriptTailUuid(
      bridge,
      sessionId,
    );
    const lastEventId = bridge.getSessionLastEventId(sessionId);
    let resolveAdmission!: () => void;
    const admission = new Promise<void>((resolve) => {
      resolveAdmission = resolve;
    });
    let admitted = false;
    const turn = withPrimedTranscriptTailUuid(
      bridge,
      sessionId,
      primedTailUuid,
      () =>
        bridge.sendPrompt(
          sessionId,
          { sessionId, prompt: [{ type: 'text', text: prompt }] },
          undefined,
          {
            promptId,
            onPromptAdmitted: () => {
              if (admitted) return;
              admitted = true;
              resolveAdmission();
            },
          },
        ),
    );
    let admissionFailure: unknown;
    void turn.then(resolveAdmission, (error: unknown) => {
      admissionFailure = error;
      resolveAdmission();
    });
    await admission;
    if (!admitted) {
      throw new Error('Initial prompt was not admitted', {
        cause: admissionFailure,
      });
    }
    return { promptId, lastEventId, turn };
  }

  private beginTerminalQuarantine(
    runtime: WorkspaceRuntime,
    cause?: unknown,
  ): never {
    try {
      this.options.assertRuntimeCurrent(runtime);
    } catch (error) {
      this.freezeForTerminalQuarantine(runtime);
      throw new TerminalQuarantineSignal(Promise.reject(error), cause ?? error);
    }
    let completion: Promise<void>;
    try {
      completion = this.options.quarantineRuntime(runtime);
    } catch (error) {
      this.freezeForTerminalQuarantine(runtime);
      completion = Promise.reject(error);
    }
    if (!this.terminal) this.freezeForTerminalQuarantine(runtime);
    throw new TerminalQuarantineSignal(completion, cause);
  }

  private assertRuntimeCurrentOrQuarantine(runtime: WorkspaceRuntime): void {
    try {
      this.options.assertRuntimeCurrent(runtime);
    } catch (error) {
      this.freezeForTerminalQuarantine(runtime);
      throw new TerminalQuarantineSignal(Promise.reject(error), error);
    }
  }
}
