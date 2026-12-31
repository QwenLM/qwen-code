/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { HookTurnPage } from '../telemetry/hook-lifecycle-contract.js';

import {
  restoreSessionSources,
  type SessionSourcesRestoreState,
} from './session-sources.js';
import type { GeneratedUiStateRestore } from './generated-ui-state.js';
import {
  isValidSessionAutomaticMemoryPayload,
  type SessionAutomaticMemoryRecordPayload,
} from '../memory/automatic-memory-policy.js';
import {
  SESSION_TRANSCRIPT_CURSOR_VERSION,
  type SessionTranscriptCursorState,
  type SessionTranscriptReadPageOptions,
  type SessionTranscriptRecordPage,
} from './session-transcript-page-types.js';
import {
  clearSideRecordUnavailableCache,
  forEachAggregatedRecordFromSegments as forEachAggregatedRecordFromSegmentsInFile,
  getSideRecordUnavailableCacheStatsForTest,
  readGeneratedUiStatesFromTranscript,
  readSegmentRecords as readSegmentRecordsFromFile,
  readSessionSourcesFromTranscript,
  type CachedPhysicalLine,
  type SideRecordFirstOwner,
  type SideRecordReaderDeps,
} from './session-transcript-side-records.js';

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { getHeapSizeLimit } from '../utils/heap-size-limit.js';
import type { Content } from '@google/genai';
import { Storage } from '../config/storage.js';
import { userPromptTimestamp } from './last-user-prompt-time.js';
import {
  getRustTranscriptIndexMinBytes,
  RustTranscriptLineTooLargeError,
} from './session-scanner.js';
import {
  INDEX_CONTAINER_BASE_BYTES,
  INDEX_ENTRY_BASE_BYTES,
  INDEX_HINT_BASE_BYTES,
  INDEX_MAP_ENTRY_BYTES,
  clearWarmPromptPrefixCache,
  estimatePromptScanNodeBytes,
  estimateStringBytes,
  finalizePromptScanActiveChain,
  isPromptTimeSidecarEligibleForFastPath,
  parsePromptScanEnvelope,
  rememberWarmPromptPrefixState,
  resolvePromptChunkDigestFromIndexState,
  setPromptTimeChunkDigestMinBytesForTesting,
  shouldEmitPromptChunkDigest,
  tryScanPromptTimeWithRust,
  verifyAndExtendPromptPrefix,
  type PrefetchedPromptTimeIdentity,
  type PromptScanNode,
  type PromptTimeScanLimits,
  type WarmPromptPrefixState,
} from './session-prompt-time-scanner.js';
import * as harnessReader from './session-transcript-reader-harness.js';
import {
  estimatePrefixHashMetadataBytes,
  isValidPrefixChunkDigest,
  OpenSslPrefixChunkHasher,
  openRegularTranscriptFile,
  PREFIX_SHA256_HEX_LENGTH,
  PREFIX_SHA256_PLACEHOLDER,
  recordIndexCacheAdmissionForTest as noteAdmission,
  shouldAvoidPureJsMidstateDelta,
  toPrefixChunkDigest,
  TranscriptDeltaHasher,
  tryRunRustTranscriptIndexPass,
  verifyByteIsNewline,
  verifyIncrementalBasePrefix,
  verifyPrefixSha256,
  type FinalizedPrefixHashState,
  type VerifiedIncrementalPrefix,
} from './session-transcript-prefix-hash.js';
import * as jsonl from '../utils/jsonl-utils.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { addDaemonRequestAttribute } from '../telemetry/daemon-tracing.js';
import {
  localManagedSessionKey,
  readSessionTitleInfoFromFileSync,
} from '../utils/sessionStorageUtils.js';
import {
  readSessionAttributionSidecarAsync,
  sessionAttributionSidecarPath,
} from './session-attribution-sidecar.js';
import { collectReplayUiTelemetryEvents } from './session-telemetry-sidecar.js';
import {
  mergePageTelemetry,
  mergeReplayTelemetry,
  readActiveTelemetry,
  readProjectedHookTurn,
  resolveTelemetryBeforeRecordPosition,
} from './session-transcript-telemetry.js';
import {
  assertTranscriptSnapshotIndexable,
  withTranscriptAutoCompact,
} from './session-transcript-compactor.js';
import {
  SESSION_TRANSCRIPT_MAX_INDEX_BYTES,
  SessionTranscriptTooLargeError,
  isIndexBudgetRefusal,
  type SessionTranscriptLimitDimension,
} from './session-transcript-limits.js';
import {
  ManagedSessionProjectionLimitError,
  readManagedSessionRecordsAndTitle,
} from '../managed-runtime/managed-session-message-projection.js';
import {
  MANAGED_SESSION_HEADER_SUBTYPE,
  ManagedSessionRecordError,
} from '../managed-runtime/managed-session-records.js';
import type { HistoryGap } from '../utils/conversation-chain.js';
import { parseGoalStateRecordPayloadV2 } from '../goals/goal-reducer.js';
import type { GoalStateRecordPayloadV2 } from '../goals/goal-protocol.js';
import {
  isValidSessionApprovalModePayload,
  isValidSessionWorkflowModePayload,
  isValidSessionModelPayload,
  isTurnResultRecordPayload,
  normalizeSessionApprovalModePayload,
  type SessionModelRecordPayload,
  type SessionApprovalModeRecordPayload,
  type SessionWorkflowModeRecordPayload,
} from './chat-record-validators.js';
import type {
  AttributionSnapshotPayload,
  ChatRecord,
  ParentSessionRecordPayload,
  SessionSourceRecordPayload,
  TitleSource,
  UiTelemetryRecordPayload,
} from './chatRecordingService.js';
import {
  getBackgroundNotificationReplayTaskId,
  isApiHistoryCompressionCandidate,
  selectApiHistoryRecordUuids,
  SessionApiHistoryAccumulator,
} from './session-api-history.js';
import {
  isResumeTokenCountsCandidate,
  ResumeTokenCountsAccumulator,
  type ResumeTokenCounts,
} from './session-resume-token-counts.js';
import {
  getLatestSessionPromptTurn,
  getSessionTurnRecordHint,
  SessionTurnStateAccumulator,
} from './session-turn-state.js';
import {
  goalStateRecordingFields,
  goalStateTurnCountFromHints,
} from './goal-state-rewind.js';
import {
  isGoalRecoveryCandidate,
  normalizeGoalRecoveryRecord,
  selectGoalRecoveryFromRecords,
  type GoalRecoveryRecord,
  type GoalRecoverySelection,
} from '../goals/goal-persistence.js';
import type { UiEvent } from '../telemetry/uiTelemetry.js';
import {
  readDeletedTelemetryIds,
  TELEMETRY_DELETION_FIELDS,
  type TelemetryDeletionIds,
} from '../utils/message-group-deletion.js';
import type { AttributionSnapshot } from './commitAttribution.js';
import type { FileHistorySnapshot } from './fileHistoryService.js';
import { SessionFileHistoryAccumulator } from './session-file-history-state.js';
import {
  SessionExecutionEngineAccumulator,
  type SessionExecutionEngine,
  type SessionExecutionEngineState,
} from './session-execution-engine.js';
import {
  withSessionPromptReconciliation,
  type SessionPromptReconciliationResult,
  type SessionPromptReconciliationTarget,
} from './session-prompt-reconciliation.js';
import {
  addPromptUuidToBloom,
  buildPromptUuidBloom,
  decodePromptUuidBloom,
  encodePromptUuidBloom,
  isMetadataReanchorRecord,
  promptUuidBloomMayContain,
  readSessionPromptTimeSidecarAsync,
  resolveSidecarLeaf,
  sessionPromptTimeSidecarPath,
  writeSessionPromptTimeSidecarIfFreshAsync,
  type SessionPromptTimeChunkDigest,
  type SessionPromptTimeSidecar,
  type SessionPromptTimeUuidBloom,
} from './session-prompt-time-sidecar.js';
import {
  selectActiveSideArtifactRecordUuids,
  SessionArtifactSnapshotAccumulator,
  type RebuiltSessionArtifactSnapshot,
} from './session-artifact-persistence.js';
import {
  aggregateTranscriptRecordFragments,
  isLifecycleUiTelemetryEvent,
  isTranscriptConversationRecord,
  projectUserTranscriptForDisplay,
  type TranscriptRecordInput,
  validateTranscriptRecord,
  walkTranscriptUuidChain,
} from '../utils/transcript-records.js';
import {
  appendSparseBranchPointRecord,
  resolveBranchPointsForReplayChain,
  type BranchPointRecord,
} from './branch-points.js';
import {
  beginTurnProjectionWarm,
  getPersistedTranscriptIndexCacheMinBytes,
  isPersistedTranscriptIndexCacheDisabled,
  lookupPersistedTranscriptIndex,
  makeTranscriptSnapshotCacheKey as makeCacheKey,
  persistedTranscriptIndexCacheDir,
  persistedTranscriptIndexCachePath,
  persistedTranscriptTurnProjectionCachePath,
  persistTranscriptIndex,
  resetPersistedTranscriptIndexCacheConfigForTest,
  setPersistedTranscriptIndexBodyDecodeHookForTest,
  setPersistedTranscriptIndexCacheMinBytesForTest,
  type PersistedIncrementalIndexState as IncrementalIndexState,
  type PersistedPhysicalRecordHint as PhysicalRecordHint,
  type PersistedRecordSegment as RecordSegment,
  type PersistedTranscriptFileIdentity as SessionTranscriptFileIdentity,
  type PersistedTranscriptIndex as TranscriptIndex,
  type PersistedTranscriptNavigationTurnHint as TranscriptNavigationTurnHint,
  type PersistedUuidIndexEntry as UuidIndexEntry,
} from './session-transcript-index-cache.js';
import type { PersistedTranscriptReadDeps } from './session-transcript-context.js';
import {
  buildCompactTurnHookProjectionFromIndex,
  buildHookTurnAggregate,
  clearTurnProjectionCache,
  createTurnIndexPreview,
  getCachedTurnProjection,
  getTurnProjectionCacheStatsForTest,
  isAssistantPreviewCandidate,
  managedNavigationTurns,
  navigationKindForRecord,
  persistTurnHookProjection,
  putCachedTurnProjection,
  resolveCompactTurnProjectionSnapshot,
  setTurnProjectionModeHookForTest,
  type CachedHookTurnAggregate,
  type CompactTurnHookProjection,
  type TurnProjectionModeEvent,
} from './session-transcript-turn-projection.js';
import {
  configurePersistedTranscriptWriteDebounceMs,
  flushPersistedTranscriptWrites,
  getPersistedTranscriptWriteDebounceMs,
  resetPersistedTranscriptWriteSchedulerForTest,
  setPersistedTranscriptWriteDebounceMsForTest,
} from './session-transcript-persist-scheduler.js';
import { clearSessionTelemetrySidecarCacheForTest } from './session-telemetry-sidecar.js';
import type { SessionTurnChapter } from './session-turn-chapters.js';
import {
  readSessionBookmarksForTranscript,
  type SessionTranscriptTurnBookmark,
} from './session-bookmarks-sidecar.js';

import {
  backwardPageBytesFit,
  findBoundaryAtOrBefore,
  isNativeTranscriptSelectEligible,
  isReplayPageStart,
  isReplayTurnStartType,
  recordSegmentBytes,
  resetNativeTranscriptSelectForTest,
  selectAnchoredPageUuids,
  selectionOrphansToolResult,
  selectPageUuids,
  tryReadPageWithRustSelect,
  tryReadRestoreProjectionWithRustSelect,
} from './session-transcript-native-select.js';
import {
  getSessionTranscriptBuildSemaphoreStatsForTest,
  prefetchTranscriptPromptTime,
  setSessionTranscriptMaxConcurrentBuildsForTest,
  transcriptBuildSemaphore,
} from './session-transcript-build-semaphore.js';
import {
  hasColdNativeSelectAccess,
  isColdNativeSelectAccessSuppressed,
  noteColdNativeAdmissionRefusal,
  noteColdNativeIndexRefusal,
  noteColdNativeRestoreAndWarm,
  noteColdNativeSelectAccess,
  resetColdNativeSelectWarmStateForTest,
} from './session-transcript-native-warm.js';
import { readRestoredPageRecords } from './transcript-page-restored-budget.js';

export {
  findBoundaryAtOrBefore,
  isReplayTurnStartType,
  navigationKindForRecord,
  SESSION_TRANSCRIPT_CURSOR_VERSION,
};
export type {
  SessionTranscriptCursorState,
  SessionTranscriptReadPageOptions,
  SessionTranscriptRecordPage,
};

// `limit` counts active ChatRecords (replay uuids), not replay events: one
// record can produce several events, and a backward page may expand past
// `limit` to keep turn and tool-call/result boundaries intact.
export const SESSION_TRANSCRIPT_DEFAULT_LIMIT = 100;
export const SESSION_TRANSCRIPT_MAX_LIMIT = 500;
export const SESSION_TRANSCRIPT_TURN_INDEX_VERSION = 1 as const;
export const SESSION_TRANSCRIPT_MAX_LINE_BYTES = 32 * 1024 * 1024;
export const SESSION_TRANSCRIPT_MAX_ALL_REPLAY_BYTES = 256 * 1024 * 1024;
const SESSION_TRANSCRIPT_MAX_PROMPT_TIME_BYTES = 256 * 1024 * 1024;
export const SESSION_TRANSCRIPT_MAX_PAGE_BYTES = 4 * 1024 * 1024;
// Hard source-byte ceiling for one backward page, counting everything the
// turn-alignment and pair extensions add above the soft `maxBytes`
// selection budget. It is a backstop, not the only bound: each expansion is
// also capped at a bounded multiple of the caller's `maxBytes`. The
// workspace route caps serialized responses at twice this value, leaving
// headroom for the envelope; a single aggregated record can still exceed
// both caps (the always-take-one-record rule admits it so pagination
// cannot dead-end), in which case that anchor reports
// transcript_page_too_large.
export const SESSION_TRANSCRIPT_MAX_EXPANDED_PAGE_BYTES = 16 * 1024 * 1024;

export class InvalidSessionTranscriptCursorError extends Error {
  constructor(message = 'Invalid transcript cursor') {
    super(message);
    this.name = 'InvalidSessionTranscriptCursorError';
  }
}

export class InvalidSessionTranscriptTurnAnchorError extends Error {
  constructor(message = 'Invalid transcript turn anchor') {
    super(message);
    this.name = 'InvalidSessionTranscriptTurnAnchorError';
  }
}

export class SessionTranscriptSnapshotUnavailableError extends Error {
  constructor(sessionId: string) {
    super(`Transcript snapshot is unavailable for session ${sessionId}`);
    this.name = 'SessionTranscriptSnapshotUnavailableError';
  }
}

export class EmptySessionTranscriptError extends SessionTranscriptSnapshotUnavailableError {}

export { SESSION_TRANSCRIPT_MAX_INDEX_BYTES, SessionTranscriptTooLargeError };
export type { SessionTranscriptLimitDimension };

export class SessionTranscriptPageTooLargeError extends Error {
  constructor(
    readonly sessionId: string,
    readonly pageBytes: number,
    readonly maxBytes: number,
  ) {
    super(
      `Transcript page for session ${sessionId} exceeds the page budget (${pageBytes} bytes, max ${maxBytes} bytes)`,
    );
    this.name = 'SessionTranscriptPageTooLargeError';
  }
}

export interface SessionTranscriptSnapshotState {
  v: typeof SESSION_TRANSCRIPT_TURN_INDEX_VERSION;
  kind: 'turn_index';
  sessionId: string;
  fileIdentity: SessionTranscriptFileIdentity;
  snapshotSize: number;
  leafUuid: string;
  startTime: string;
  lastUpdated: string;
}

export type SessionTranscriptNavigationTurnKind =
  | 'prompt'
  | 'realtime'
  | 'scheduled';

export interface SessionTranscriptNavigationTurn {
  ordinal: number;
  turnId: string;
  kind: SessionTranscriptNavigationTurnKind;
  promptId?: string;
  historyPromptId?: string;
  timestamp?: string;
  label: string;
  detail?: string;
}

export interface SessionTranscriptReadTurnIndexOptions {
  snapshot?: string;
  start?: number;
  limit?: number;
  signal?: AbortSignal;
  chapterTimeZone?: string;
  includeBookmarks?: boolean;
}

export interface SessionTranscriptTurnIndexPage {
  v: typeof SESSION_TRANSCRIPT_TURN_INDEX_VERSION;
  sessionId: string;
  snapshot: string;
  totalTurns: number;
  start: number;
  turns: SessionTranscriptNavigationTurn[];
  chapters?: SessionTurnChapter[];
  bookmarks?: SessionTranscriptTurnBookmark[];
  startTime?: string;
  lastUpdated?: string;
}

export type SessionRestoreReplaySelection =
  | { kind: 'none' }
  | { kind: 'all'; hideInheritedHistory: boolean }
  | {
      kind: 'recent';
      limit: number;
      hideInheritedHistory: boolean;
    };

export interface SelectiveSessionRestoreOptions {
  replay: SessionRestoreReplaySelection;
  promptReconciliation?: SessionPromptReconciliationTarget;
}

export interface SessionRestoreReplayPage {
  records: ChatRecord[];
  gaps: HistoryGap[];
  hasMore: boolean;
  anchorRecordId?: string;
  replay?: unknown;
  branchPointsByAssistantUuid?: Readonly<Record<string, string>>;
  goalRecoverySourceUuid?: string;
  goalBootstrapRecords?: GoalRecoveryRecord[];
}

export interface SessionRuntimeResumeState extends SessionSourcesRestoreState {
  apiHistory: Content[];
  completedToolCallIds?: string[];
  resumeTokenCounts?: ResumeTokenCounts;
  uiTelemetryEvents: UiEvent[];
  /** Original conversation clock, retained after the outer projection is consumed. */
  conversationStartTime?: string;
  attributionSnapshot?: AttributionSnapshot;
  historyGaps?: HistoryGap[];
  recording: TelemetryDeletionIds & {
    lastCompletedUuid: string;
    summaryTurns?: number[];
    turnParentUuids: Array<string | null>;
    turnPromptIds?: Array<string | undefined>;
    rejectedPromptIds?: string[];
    turnDaemonPromptIds?: Array<string | undefined>;
    customTitle?: string;
    titleSource?: TitleSource;
    parentSessionId?: string;
    sourceType?: string;
    sourceId?: string;
    sessionModel?: SessionModelRecordPayload;
    sessionApprovalMode?: SessionApprovalModeRecordPayload;
    sessionWorkflowMode?: SessionWorkflowModeRecordPayload;
    sessionAutomaticMemory?: SessionAutomaticMemoryRecordPayload;
    goalState?: GoalStateRecordPayloadV2;
    goalStateAnchor?: {
      recordUuid: string;
      turnCount: number;
      cursorTurnCount?: number;
    };
    lastAssistantModel?: string;
    executionEngine?: SessionExecutionEngine;
  };
  fileHistorySnapshots?: FileHistorySnapshot[];
  artifactSnapshot?: RebuiltSessionArtifactSnapshot;
  /** Damage warnings from the artifact rebuild, present even when no
   * readable record produced a snapshot (an all-refused journal). The
   * first-open seed gates on these like the load funnel does. */
  artifactJournalWarnings?: readonly string[];
  /** Whether the transcript read completed (no torn tail). The first-open
   * projection seed gates on this exactly like the load seed's
   * sourceReadComplete; sourcesUnavailable is broader (it also flags a
   * damaged sources snapshot, which does not narrow artifact delivery). */
  sourceReadComplete?: boolean;
  goalRecords: GoalRecoveryRecord[];
  goalRecoverySourceUuid?: string;
  initialTurn: number;
  backgroundNotificationTaskIds: string[];
  pendingBackgroundNotificationTaskIds?: string[];
}

export interface SessionRestoreProjection {
  sessionId: string;
  filePath: string;
  startTime: string;
  lastUpdated: string;
  runtime: SessionRuntimeResumeState;
  executionEngine?: SessionExecutionEngineState;
  replay?: SessionRestoreReplayPage;
  promptReconciliation?: SessionPromptReconciliationResult;
}

interface ManagedSessionRestoreProjectionInput {
  readonly sessionId: string;
  readonly records: readonly ChatRecord[];
  readonly replay: SessionRestoreReplaySelection;
  readonly filePath: string;
  readonly startTime: string;
  readonly lastUpdated: string;
  readonly executionEngine: SessionExecutionEngineState;
  readonly fallbackLastCompletedUuid: string;
  readonly customTitle?: string;
  readonly titleSource?: TitleSource;
  readonly promptReconciliation?: SessionPromptReconciliationTarget;
}

/** Rebuilds the existing runtime resume shape from a durable Managed journal. */
function buildManagedSessionRestoreProjection(
  input: ManagedSessionRestoreProjectionInput,
): SessionRestoreProjection {
  validateRestoreReplaySelection(input.replay);
  const records = [...input.records];
  const apiHistory = new SessionApiHistoryAccumulator({
    recoverPendingNotifications: true,
  });
  const resumeTokenCounts = new ResumeTokenCountsAccumulator();
  const turnState = new SessionTurnStateAccumulator(input.sessionId);
  const fileHistory = new SessionFileHistoryAccumulator();
  const uiTelemetryEvents: UiEvent[] = [];
  const goalRecords: GoalRecoveryRecord[] = [];
  let attributionSnapshot: AttributionSnapshot | undefined;
  let lastAssistantModel: string | undefined;
  let lastTokenCountsRecord: ChatRecord | undefined;
  let sessionSource: SessionSourceRecordPayload | undefined;
  const turnCountByUuid = new Map<string, number>();
  for (const record of records) {
    if (record.sessionId !== input.sessionId) {
      throw new ManagedSessionRecordError(
        'Managed Session projection contains a record from another session.',
      );
    }
    turnState.addHint(getSessionTurnRecordHint(record, input.sessionId));
    turnCountByUuid.set(record.uuid, turnState.finish().turnParentUuids.length);
    apiHistory.add(record);
    try {
      fileHistory.add(record);
    } catch (error) {
      // The sink admits any file_history_snapshot carrying a systemPayload
      // and publishes it unvalidated, so a malformed batch does reach here;
      // skip it as the Legacy dispatch path does rather than failing the
      // whole restore.
      debugLogger.warn(
        `restore projection: skipping malformed file_history_snapshot: ${error}`,
      );
    }
    if (isResumeTokenCountsCandidate(record)) lastTokenCountsRecord = record;
    if (isGoalRecoveryCandidate(record)) {
      const normalized = normalizeGoalRecoveryRecord(record);
      if (normalized) goalRecords.push(normalized);
    }
    if (record.subtype === 'ui_telemetry') {
      const uiEvent = (
        record.systemPayload as UiTelemetryRecordPayload | undefined
      )?.uiEvent;
      if (uiEvent && !isLifecycleUiTelemetryEvent(uiEvent)) {
        uiTelemetryEvents.push(uiEvent as UiEvent);
      }
    }
    if (record.subtype === 'attribution_snapshot') {
      const snapshot = (
        record.systemPayload as AttributionSnapshotPayload | undefined
      )?.snapshot;
      if (snapshot && typeof snapshot === 'object') {
        attributionSnapshot = snapshot;
      }
    }
    // The last one, as a Legacy restore reads it.
    if (record.type === 'system' && record.subtype === 'session_source') {
      sessionSource = record.systemPayload as
        | SessionSourceRecordPayload
        | undefined;
    }
    if (
      record.type === 'assistant' &&
      typeof record.model === 'string' &&
      record.model.trim()
    ) {
      lastAssistantModel = record.model;
    }
  }
  if (lastTokenCountsRecord) resumeTokenCounts.add(lastTokenCountsRecord);
  const turnStateValue = turnState.finish();
  const goalRecovery = selectGoalRecoveryFromRecords(goalRecords);
  const restoredTokenCounts = resumeTokenCounts.finish();
  const restoredFileHistory = fileHistory.finish();
  const runtime: SessionRuntimeResumeState = {
    apiHistory: apiHistory.finish(),
    // The managed projection rebuilds from the committed journal in full,
    // so the first-open seed's read-completeness gate holds by construction
    // (keeps the seed's managed behavior identical to the load funnel's).
    sourceReadComplete: true,
    ...(restoredTokenCounts ? { resumeTokenCounts: restoredTokenCounts } : {}),
    uiTelemetryEvents,
    ...(attributionSnapshot ? { attributionSnapshot } : {}),
    recording: {
      lastCompletedUuid:
        records[records.length - 1]?.uuid ?? input.fallbackLastCompletedUuid,
      ...apiHistory.getSummaryTurnState(),
      turnParentUuids: turnStateValue.turnParentUuids,
      turnPromptIds: turnStateValue.turnPromptIds,
      ...(apiHistory.rejectedPromptIds.size && {
        rejectedPromptIds: [...apiHistory.rejectedPromptIds],
      }),
      turnDaemonPromptIds: turnStateValue.turnDaemonPromptIds,
      ...(input.customTitle !== undefined
        ? { customTitle: input.customTitle }
        : {}),
      ...(input.titleSource !== undefined
        ? { titleSource: input.titleSource }
        : {}),
      ...(sessionSource?.sourceType !== undefined
        ? { sourceType: sessionSource.sourceType }
        : {}),
      ...(sessionSource?.sourceId !== undefined
        ? { sourceId: sessionSource.sourceId }
        : {}),
      ...(lastAssistantModel !== undefined ? { lastAssistantModel } : {}),
      ...goalStateRecordingFields(goalRecovery, (uuid) =>
        turnCountByUuid.get(uuid),
      ),
      ...(input.executionEngine.status === 'verified' &&
      input.executionEngine.recorded
        ? { executionEngine: input.executionEngine.engine }
        : {}),
    },
    goalRecords,
    ...(goalRecovery.sourceUuid
      ? { goalRecoverySourceUuid: goalRecovery.sourceUuid }
      : {}),
    ...(restoredFileHistory
      ? { fileHistorySnapshots: restoredFileHistory }
      : {}),
    initialTurn: turnStateValue.initialTurn,
    backgroundNotificationTaskIds: turnStateValue.backgroundNotificationTaskIds,
    pendingBackgroundNotificationTaskIds:
      apiHistory.getPendingBackgroundNotificationTaskIds(),
  };
  const replay = managedReplayPage(records, input.replay);
  return withSessionPromptReconciliation(
    {
      sessionId: input.sessionId,
      filePath: input.filePath,
      startTime: input.startTime,
      lastUpdated: input.lastUpdated,
      runtime,
      executionEngine: input.executionEngine,
      ...(replay ? { replay } : {}),
    },
    input.promptReconciliation,
    records,
    apiHistory.getCompletedToolCallIds(),
  );
}

export interface SessionLiveRestoreProjection
  extends SessionSourcesRestoreState {
  sessionId: string;
  startTime: string;
  lastUpdated: string;
  replay?: SessionRestoreReplayPage;
  artifactSnapshot?: RebuiltSessionArtifactSnapshot;
  goalRecords?: GoalRecoveryRecord[];
  goalRecoverySourceUuid?: string;
}

interface RestoreProjectionReadOptions {
  validateFirstRecord?: (record: ChatRecord) => boolean | Promise<boolean>;
  signal?: AbortSignal;
}

interface LastUserPromptReadOptions {
  preferCache?: boolean;
  signal?: AbortSignal;
  allowSidecarWrite?: boolean;
  validateFirstRecord?: (
    record: Pick<ChatRecord, 'sessionId' | 'cwd'>,
  ) => boolean | Promise<boolean>;
}

interface LastUserPromptSnapshot {
  lastUserPromptAt?: string;
  firstRecordOwner?: Pick<ChatRecord, 'sessionId' | 'cwd'>;
}

interface AggregatedRecordReadContext {
  handle: fsp.FileHandle;
  scheduler: CooperativeReadScheduler;
  lineCache: { value?: CachedPhysicalLine };
  preloadedRecords?: Map<string, ChatRecord>;
  signal?: AbortSignal;
}

interface CacheEntry {
  expiresAt: number;
  byteSize?: number;
  value?: TranscriptIndex;
  pending?: Promise<TranscriptIndex>;
  task?: SharedAbortableTask<TranscriptIndex>;
  hookTurns?: Map<
    string,
    Pick<HookTurnPage, 'executions' | 'summary' | 'coverage'>
  >;
}

const INDEX_CACHE_MAX_ENTRIES = 32;
const INDEX_CACHE_MAX_BYTES = 64 * 1024 * 1024;
// Refusing indexes above the shared budget outright made every page of a
// large session reparse the whole JSONL (#17889): the one session that most
// needs the cache could never enter it. Oversized indexes get their own
// bounded budget instead, so the shared byte budget keeps capping
// small-session retention exactly as before while a large session's index
// survives across requests. Worst-case byte retention is the sum of both
// budgets. Still O(snapshot) per page: an index estimated above this cap
// (dense short records reach it well below the file-size cap), and a session
// refused while the class is full — refusal keeps the resident indexes
// instead of thrashing between them. The 32-entry count cap stays global, so
// an oversized entry can take a slot a warm small index held (at most three
// oversized entries fit the class budget).
const INDEX_CACHE_OVERSIZED_MAX_BYTES = 256 * 1024 * 1024;
// Hard refusal ceiling for dense-record index builds, decoupled from the
// 256 MiB cache-admission budget so terse 60-120 MiB transcripts continue to
// serve uncached (as on base) while extreme multi-million-record dense files
// still fail closed before exhausting a 1 GiB heap.
export const SESSION_TRANSCRIPT_MAX_INDEX_ESTIMATE_BYTES = 512 * 1024 * 1024;
const INDEX_CACHE_TTL_MS = 5 * 60 * 1000;
const INDEX_SEGMENT_BYTES = 64;
const INDEX_CONTAINER_SLOT_BYTES = 8;
export const READ_CHUNK_SIZE = 64 * 1024;
const COOPERATIVE_READ_BYTE_BUDGET = 2 * 1024 * 1024;
const COOPERATIVE_READ_TIME_BUDGET_MS = 8;
const CURSOR_HMAC_KEY_BYTES = 32;
const CURSOR_HMAC_KEY_FILENAME = 'session-transcript-cursor-key';
const SESSION_TRANSCRIPT_SESSION_ID_PATTERN = /^[0-9a-fA-F-]{32,36}$/;

const debugLogger = createDebugLogger('SESSION_TRANSCRIPT');

function recordRestoreStage(stage: string, startedAt: number): void {
  const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;
  if (Number.isFinite(durationMs) && durationMs >= 0) {
    addDaemonRequestAttribute(
      `qwen-code.daemon.session_restore.${stage}_ms`,
      durationMs,
    );
  }
}

function recordRestoreIndexAttributes(index: TranscriptIndex): void {
  addDaemonRequestAttribute(
    'qwen-code.daemon.session_restore.transcript_bytes',
    index.snapshotSize,
  );
  addDaemonRequestAttribute(
    'qwen-code.daemon.session_restore.records_indexed',
    index.byUuid.size,
  );
  addDaemonRequestAttribute(
    'qwen-code.daemon.session_restore.active_records',
    index.runtimeUuids.length,
  );
}

function selectedRecordBytes(
  index: TranscriptIndex,
  uuids: Iterable<string>,
): number {
  const offsets = new Set<number>();
  let bytes = 0;
  for (const uuid of uuids) {
    const entry = index.byUuid.get(uuid);
    if (!entry) continue;
    for (const segment of entry.segments) {
      if (offsets.has(segment.offset)) continue;
      offsets.add(segment.offset);
      bytes += segment.length;
    }
  }
  return bytes;
}

function recordRestoreSelectionAttributes(
  index: TranscriptIndex,
  selectedUuids: ReadonlySet<string>,
  replayUuids: ReadonlySet<string>,
): void {
  addDaemonRequestAttribute(
    'qwen-code.daemon.session_restore.selected_records',
    selectedUuids.size,
  );
  addDaemonRequestAttribute(
    'qwen-code.daemon.session_restore.selected_bytes',
    selectedRecordBytes(index, selectedUuids),
  );
  addDaemonRequestAttribute(
    'qwen-code.daemon.session_restore.replay_records',
    replayUuids.size,
  );
  addDaemonRequestAttribute(
    'qwen-code.daemon.session_restore.replay_bytes',
    selectedRecordBytes(index, replayUuids),
  );
}

const indexCache = new Map<string, CacheEntry>();

// Retained alongside cached indexes only while accounted within the entry's
// budget class; uncached indexes release their pending state automatically.
const incrementalIndexStates = new WeakMap<
  TranscriptIndex,
  IncrementalIndexState
>();
const pendingIncrementalIndexStates = new WeakMap<
  TranscriptIndex,
  IncrementalIndexState
>();

const MAX_TAIL_HASH_BUFFER_BYTES = 1024 * 1024;

export type TranscriptIndexBuildModeEvent = {
  filePath: string;
  mode: 'full' | 'incremental';
  startOffset: number;
  snapshotSize: number;
};

export type TranscriptReadStreamBytesEvent = {
  filePath: string;
  startOffset: number;
  bytesRead: number;
};

export type PromptTimeScanModeEvent = {
  filePath: string;
  mode:
    | 'sidecar_exact'
    | 'sidecar_tail'
    | 'index_cache'
    | 'lightweight_scan'
    | 'managed_scan';
  startOffset: number;
  snapshotSize: number;
};

interface SharedAbortableTask<T> {
  readonly promise: Promise<T>;
  readonly aborted: () => boolean;
  attach(signal?: AbortSignal): Promise<T>;
}

function createSharedAbortableTask<T>(
  run: (signal: AbortSignal) => Promise<T>,
  onAllAborted?: () => void,
): SharedAbortableTask<T> {
  const controller = new AbortController();
  let waiters = 0;
  let settled = false;
  const promise = run(controller.signal).finally(() => {
    settled = true;
  });
  // Detaching every waiter via AbortSignal can leave the underlying run to
  // reject with AbortError after no caller is listening.
  promise.catch(() => undefined);

  const abortIfAbandoned = (reason?: unknown) => {
    if (waiters > 0 || settled || controller.signal.aborted) return;
    controller.abort(
      reason ?? new DOMException('No active transcript waiters', 'AbortError'),
    );
    onAllAborted?.();
  };

  const attach = (signal?: AbortSignal): Promise<T> => {
    if (signal?.aborted) {
      abortIfAbandoned(signal.reason);
      return Promise.reject(signal.reason);
    }
    waiters += 1;
    return new Promise<T>((resolve, reject) => {
      let done = false;
      const finish = (cb: () => void) => {
        if (done) return;
        done = true;
        signal?.removeEventListener('abort', onAbort);
        waiters -= 1;
        if (waiters === 0) {
          abortIfAbandoned(signal?.reason);
        }
        cb();
      };
      const onAbort = () => {
        finish(() => reject(signal?.reason));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (value) => finish(() => resolve(value)),
        (error: unknown) => finish(() => reject(error)),
      );
    });
  };

  return {
    promise,
    aborted: () => controller.signal.aborted,
    attach,
  };
}

interface LastUserPromptCacheEntry {
  fileIdentity: SessionTranscriptFileIdentity;
  size: number;
  lastUpdated: string;
  snapshot: Promise<LastUserPromptSnapshot>;
  task?: SharedAbortableTask<LastUserPromptSnapshot>;
  pendingSidecar?: Omit<SessionPromptTimeSidecar, 'version'>;
}

const lastUserPromptScopes = new Map<
  string,
  Map<string, LastUserPromptCacheEntry>
>();
const lastUserPromptUpdates = new Map<string, object>();
const LAST_USER_PROMPT_CACHE_MAX_ENTRIES = 100_000;

function promptTimeScope(filePath: string, workspaceCwd: string) {
  const key = JSON.stringify([path.dirname(filePath), workspaceCwd]);
  let entries = lastUserPromptScopes.get(key);
  if (!entries) entries = new Map();
  lastUserPromptScopes.delete(key);
  lastUserPromptScopes.set(key, entries);
  while (lastUserPromptScopes.size > 64) {
    lastUserPromptScopes.delete(lastUserPromptScopes.keys().next().value!);
  }
  return entries;
}

function trimPromptTimeScopes(): void {
  let count = [...lastUserPromptScopes.values()].reduce(
    (sum, entries) => sum + entries.size,
    0,
  );
  while (count > LAST_USER_PROMPT_CACHE_MAX_ENTRIES) {
    const oldest = lastUserPromptScopes.keys().next().value!;
    count -= lastUserPromptScopes.get(oldest)!.size;
    lastUserPromptScopes.delete(oldest);
  }
}
// Per-workspace HMAC signing keys are cached for the daemon's lifetime (keyed by
// key-file path). Rotating a key file externally therefore requires a daemon
// restart to take effect — the only in-process invalidation is the corrupt
// (wrong-length) key replacement in readCursorHmacKey. This is acceptable: the
// key protects cursor integrity across workspaces, not against a local adversary
// who can already read the key file next to the transcripts it signs.
const cursorHmacKeys = new Map<string, Buffer>();
let configuredIndexCacheMaxBytes: number | undefined;
let configuredIndexCacheOversizedMaxBytes: number | undefined;
let indexCacheMaxBytesForTest: number | undefined;
let indexCacheOversizedMaxBytesForTest: number | undefined;
let maxIndexEstimateBytesForTest: number | undefined;
let availableHeapBudgetForTest: number | undefined;
let maxLineBytesForTest: number | undefined;
let maxAllReplayBytesForTest: number | undefined;
let expandedPageBytesForTest: number | undefined;
let cooperativeReadByteBudgetForTest: number | undefined;
let cooperativeReadTimeBudgetMsForTest: number | undefined;
let cooperativeYieldHookForTest: (() => void | Promise<void>) | undefined;
let selectedLineReadHookForTest:
  | ((offset: number, length: number) => void | Promise<void>)
  | undefined;
let indexBuildCompleteHookForTest:
  | ((filePath: string) => void | Promise<void>)
  | undefined;
let indexBuildModeHookForTest:
  | ((event: TranscriptIndexBuildModeEvent) => void)
  | undefined;
let promptTimeScanModeHookForTest:
  | ((event: PromptTimeScanModeEvent) => void)
  | undefined;
let readStreamBytesHookForTest:
  | ((event: TranscriptReadStreamBytesEvent) => void)
  | undefined;
let maxPromptTailRecordsForTest: number | undefined;

class CooperativeReadScheduler {
  private processedBytes = 0;
  private startedAt = performance.now();

  async afterUnit(sourceBytes: number, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.processedBytes += sourceBytes;
    const byteBudget =
      cooperativeReadByteBudgetForTest ?? COOPERATIVE_READ_BYTE_BUDGET;
    const timeBudgetMs =
      cooperativeReadTimeBudgetMsForTest ?? COOPERATIVE_READ_TIME_BUDGET_MS;
    if (
      this.processedBytes < byteBudget &&
      performance.now() - this.startedAt < timeBudgetMs
    ) {
      return;
    }

    const yieldResult = cooperativeYieldHookForTest?.();
    if (yieldResult) await yieldResult;
    await new Promise<void>((resolve) => setImmediate(resolve));
    signal?.throwIfAborted();
    this.processedBytes = 0;
    this.startedAt = performance.now();
  }
}

function getExpandedPageBytes(): number {
  return expandedPageBytesForTest ?? SESSION_TRANSCRIPT_MAX_EXPANDED_PAGE_BYTES;
}

function makeSessionTranscriptNotFoundError(
  sessionId: string,
): NodeJS.ErrnoException {
  const error = new Error(
    `ENOENT: no such file or directory, open '${sessionId}.jsonl'`,
  ) as NodeJS.ErrnoException;
  error.code = 'ENOENT';
  error.errno = -2;
  error.syscall = 'open';
  return error;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFileMissingError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

function isAttributionSnapshotCandidate(record: ChatRecord): boolean {
  return (
    record.subtype === 'attribution_snapshot' &&
    isObjectRecord(record.systemPayload) &&
    'snapshot' in record.systemPayload
  );
}

function isRestoreUiTelemetryCandidate(record: ChatRecord): boolean {
  if (record.type !== 'system' || record.subtype !== 'ui_telemetry') {
    return false;
  }
  const uiEvent = (record.systemPayload as UiTelemetryRecordPayload | undefined)
    ?.uiEvent;
  return isObjectRecord(uiEvent) && !isLifecycleUiTelemetryEvent(uiEvent);
}

function isFiniteNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

// Windows derives `Stats.ino` from a 64-bit file index that routinely exceeds
// 2^53, so a safe-integer check would reject every cursor there. Above 2^53 the
// value loses precision, so file identity on Windows is approximate; a bigint
// stat would be the durable fix. Byte offsets (snapshotSize/position) are still
// arithmetic operands and stay safe-integer via isFiniteNonNegativeInteger.
function isFiniteNonNegativeFileId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function cursorPayload(
  state: SessionTranscriptCursorState,
): Record<string, unknown> {
  return {
    v: state.v,
    sessionId: state.sessionId,
    fileIdentity: {
      dev: state.fileIdentity.dev,
      ino: state.fileIdentity.ino,
    },
    snapshotSize: state.snapshotSize,
    position: state.position,
    ...(state.direction === 'backward' ? { direction: 'backward' } : {}),
    leafUuid: state.leafUuid,
    startTime: state.startTime,
    lastUpdated: state.lastUpdated,
    ...(state.replay !== undefined ? { replay: state.replay } : {}),
  };
}

function snapshotPayload(
  state: SessionTranscriptSnapshotState,
): Record<string, unknown> {
  return {
    v: state.v,
    kind: state.kind,
    sessionId: state.sessionId,
    fileIdentity: {
      dev: state.fileIdentity.dev,
      ino: state.fileIdentity.ino,
    },
    snapshotSize: state.snapshotSize,
    leafUuid: state.leafUuid,
    startTime: state.startTime,
    lastUpdated: state.lastUpdated,
  };
}

function getCursorHmacKeyPath(workspaceCwd: string): string {
  // This key binds cursors to one workspace and prevents remote cursor
  // tampering or cross-workspace replay. It is not intended to protect against
  // a local user who can already read the project directory and transcripts.
  return path.join(
    new Storage(workspaceCwd).getProjectDir(),
    CURSOR_HMAC_KEY_FILENAME,
  );
}

function readCursorHmacKey(keyPath: string): Buffer | undefined {
  try {
    const key = Buffer.from(
      fs.readFileSync(keyPath, 'utf8').trim(),
      'base64url',
    );
    if (key.length === CURSOR_HMAC_KEY_BYTES) {
      return key;
    }
    debugLogger.warn(
      `invalid cursor signing key at ${keyPath}; replacing persisted key`,
    );
    return undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

function writeCursorHmacKey(keyPath: string, key: Buffer): Buffer {
  const encoded = `${key.toString('base64url')}\n`;
  fs.mkdirSync(path.dirname(keyPath), { recursive: true, mode: 0o700 });
  try {
    const fd = fs.openSync(keyPath, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, encoded, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      const existing = readCursorHmacKey(keyPath);
      if (existing) {
        return existing;
      }
      fs.writeFileSync(keyPath, encoded, { encoding: 'utf8', mode: 0o600 });
    } else {
      throw error;
    }
  }
  return key;
}

function getCursorHmacKey(workspaceCwd: string): Buffer {
  const keyPath = getCursorHmacKeyPath(workspaceCwd);
  const cached = cursorHmacKeys.get(keyPath);
  if (cached) return cached;
  const key =
    readCursorHmacKey(keyPath) ??
    writeCursorHmacKey(keyPath, crypto.randomBytes(CURSOR_HMAC_KEY_BYTES));
  cursorHmacKeys.set(keyPath, key);
  return key;
}

function signCursorPayloadWithKey(
  payload: Record<string, unknown>,
  key: Uint8Array,
): string {
  return crypto
    .createHmac('sha256', key)
    .update(JSON.stringify(payload))
    .digest('base64url');
}

function hasValidCursorMacWithKey(
  payload: Record<string, unknown>,
  mac: string,
  key: Uint8Array,
): boolean {
  const expected = Buffer.from(signCursorPayloadWithKey(payload, key), 'utf8');
  const actual = Buffer.from(mac, 'utf8');
  return (
    expected.length === actual.length &&
    crypto.timingSafeEqual(expected, actual)
  );
}

function encodeCursorState(
  state: SessionTranscriptCursorState,
  key: Uint8Array,
): string {
  const payload = cursorPayload(state);
  return Buffer.from(
    JSON.stringify({
      ...payload,
      mac: signCursorPayloadWithKey(payload, key),
    }),
    'utf8',
  ).toString('base64url');
}

function decodeCursorState(
  cursor: string,
  key: Uint8Array,
): SessionTranscriptCursorState {
  try {
    const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
    const parsed = JSON.parse(decoded) as unknown;
    if (!isObjectRecord(parsed)) {
      throw new InvalidSessionTranscriptCursorError();
    }
    const fileIdentity = parsed['fileIdentity'];
    if (
      parsed['v'] !== SESSION_TRANSCRIPT_CURSOR_VERSION ||
      typeof parsed['sessionId'] !== 'string' ||
      !isObjectRecord(fileIdentity) ||
      !isFiniteNonNegativeFileId(fileIdentity['dev']) ||
      !isFiniteNonNegativeFileId(fileIdentity['ino']) ||
      !isFiniteNonNegativeInteger(parsed['snapshotSize']) ||
      !isFiniteNonNegativeInteger(parsed['position']) ||
      (parsed['direction'] !== undefined &&
        parsed['direction'] !== 'backward') ||
      typeof parsed['leafUuid'] !== 'string' ||
      typeof parsed['startTime'] !== 'string' ||
      typeof parsed['lastUpdated'] !== 'string' ||
      typeof parsed['mac'] !== 'string'
    ) {
      debugLogger.debug('cursor decode failed: invalid payload shape');
      throw new InvalidSessionTranscriptCursorError();
    }
    const state = {
      v: SESSION_TRANSCRIPT_CURSOR_VERSION,
      sessionId: parsed['sessionId'],
      fileIdentity: {
        dev: fileIdentity['dev'],
        ino: fileIdentity['ino'],
      },
      snapshotSize: parsed['snapshotSize'],
      position: parsed['position'],
      ...(parsed['direction'] === 'backward'
        ? { direction: 'backward' as const }
        : {}),
      leafUuid: parsed['leafUuid'],
      startTime: parsed['startTime'],
      lastUpdated: parsed['lastUpdated'],
      ...(parsed['replay'] !== undefined ? { replay: parsed['replay'] } : {}),
    };
    if (!hasValidCursorMacWithKey(cursorPayload(state), parsed['mac'], key)) {
      debugLogger.debug(
        `cursor decode failed: mac mismatch session=${state.sessionId} ` +
          `position=${state.position} snapshotSize=${state.snapshotSize}`,
      );
      throw new InvalidSessionTranscriptCursorError();
    }
    debugLogger.debug(
      `cursor decoded session=${state.sessionId} position=${state.position} ` +
        `snapshotSize=${state.snapshotSize}`,
    );
    return state;
  } catch (error) {
    if (error instanceof InvalidSessionTranscriptCursorError) {
      throw error;
    }
    debugLogger.debug(
      `cursor decode failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    throw new InvalidSessionTranscriptCursorError();
  }
}

function encodeSnapshotState(
  state: SessionTranscriptSnapshotState,
  key: Uint8Array,
): string {
  const payload = snapshotPayload(state);
  return Buffer.from(
    JSON.stringify({
      ...payload,
      mac: signCursorPayloadWithKey(payload, key),
    }),
    'utf8',
  ).toString('base64url');
}

function decodeSnapshotState(
  snapshot: string,
  key: Uint8Array,
): SessionTranscriptSnapshotState {
  try {
    const parsed = JSON.parse(
      Buffer.from(snapshot, 'base64url').toString('utf8'),
    ) as unknown;
    if (!isObjectRecord(parsed)) {
      throw new InvalidSessionTranscriptCursorError();
    }
    const fileIdentity = parsed['fileIdentity'];
    if (
      parsed['v'] !== SESSION_TRANSCRIPT_TURN_INDEX_VERSION ||
      parsed['kind'] !== 'turn_index' ||
      typeof parsed['sessionId'] !== 'string' ||
      !isObjectRecord(fileIdentity) ||
      !isFiniteNonNegativeFileId(fileIdentity['dev']) ||
      !isFiniteNonNegativeFileId(fileIdentity['ino']) ||
      !isFiniteNonNegativeInteger(parsed['snapshotSize']) ||
      typeof parsed['leafUuid'] !== 'string' ||
      typeof parsed['startTime'] !== 'string' ||
      typeof parsed['lastUpdated'] !== 'string' ||
      typeof parsed['mac'] !== 'string'
    ) {
      throw new InvalidSessionTranscriptCursorError();
    }
    const state: SessionTranscriptSnapshotState = {
      v: SESSION_TRANSCRIPT_TURN_INDEX_VERSION,
      kind: 'turn_index',
      sessionId: parsed['sessionId'],
      fileIdentity: {
        dev: fileIdentity['dev'],
        ino: fileIdentity['ino'],
      },
      snapshotSize: parsed['snapshotSize'],
      leafUuid: parsed['leafUuid'],
      startTime: parsed['startTime'],
      lastUpdated: parsed['lastUpdated'],
    };
    if (!hasValidCursorMacWithKey(snapshotPayload(state), parsed['mac'], key)) {
      throw new InvalidSessionTranscriptCursorError();
    }
    return state;
  } catch (error) {
    if (error instanceof InvalidSessionTranscriptCursorError) throw error;
    throw new InvalidSessionTranscriptCursorError();
  }
}

export class SessionTranscriptCursorCodec {
  private readonly key: Buffer;

  constructor(key: Uint8Array) {
    if (key.byteLength !== CURSOR_HMAC_KEY_BYTES) {
      throw new RangeError(
        `Transcript cursor signing key must be ${CURSOR_HMAC_KEY_BYTES} bytes`,
      );
    }
    this.key = Buffer.from(key);
  }

  encode(state: SessionTranscriptCursorState): string {
    return encodeCursorState(state, this.key);
  }

  decode(cursor: string): SessionTranscriptCursorState {
    return decodeCursorState(cursor, this.key);
  }

  encodeSnapshot(state: SessionTranscriptSnapshotState): string {
    return encodeSnapshotState(state, this.key);
  }

  decodeSnapshot(snapshot: string): SessionTranscriptSnapshotState {
    return decodeSnapshotState(snapshot, this.key);
  }
}

export function encodeSessionTranscriptCursor(
  state: SessionTranscriptCursorState,
  workspaceCwd: string,
): string {
  return encodeCursorState(state, getCursorHmacKey(workspaceCwd));
}

export function decodeSessionTranscriptCursor(
  cursor: string,
  workspaceCwd: string,
): SessionTranscriptCursorState {
  return decodeCursorState(cursor, getCursorHmacKey(workspaceCwd));
}

export function encodeSessionTranscriptSnapshot(
  state: SessionTranscriptSnapshotState,
  workspaceCwd: string,
): string {
  return encodeSnapshotState(state, getCursorHmacKey(workspaceCwd));
}

export function decodeSessionTranscriptSnapshot(
  snapshot: string,
  workspaceCwd: string,
): SessionTranscriptSnapshotState {
  return decodeSnapshotState(snapshot, getCursorHmacKey(workspaceCwd));
}

function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined) return SESSION_TRANSCRIPT_DEFAULT_LIMIT;
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > SESSION_TRANSCRIPT_MAX_LIMIT
  ) {
    throw new RangeError(
      `Transcript limit must be an integer from 1 to ${SESSION_TRANSCRIPT_MAX_LIMIT}`,
    );
  }
  return limit;
}

function normalizeMaxBytes(maxBytes: number | undefined): number | undefined {
  if (maxBytes === undefined) return undefined;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new RangeError(
      'Transcript page byte limit must be a positive integer',
    );
  }
  return maxBytes;
}

function isReplayTurnStart(index: TranscriptIndex, uuid: string): boolean {
  const entry = index.byUuid.get(uuid);
  return isReplayTurnStartType(entry?.type, entry?.subtype);
}

function findReplayBoundaryAtOrBefore(
  index: TranscriptIndex,
  from: number,
  floor: number,
  isBoundary: (index: TranscriptIndex, uuid: string) => boolean,
): number {
  return findBoundaryAtOrBefore(index.replayUuids, from, floor, (uuid) =>
    isBoundary(index, uuid),
  );
}

// Selects one backward page. Worst case the page holds 3 * limit records:
// the requested window, one turn-alignment window, and one pair-extension
// window. Each expansion is additionally capped at one extra byte budget —
// a bounded multiple of the soft `maxBytes` budget, clamped to the hard
// page ceiling — so chained pages stay bounded relative to the caller's
// budget instead of jumping straight to the ceiling.
function selectBackwardPageUuids(
  index: TranscriptIndex,
  sessionId: string,
  position: number,
  limit: number,
  maxBytes: number | undefined,
): { uuids: string[]; nextPosition: number } {
  if (position === 0) return { uuids: [], nextPosition: 0 };
  // One extra byte budget per expansion: enough to admit a small
  // over-budget turn or absorb a result batch whole, but bounded relative
  // to the caller's soft budget so chained pages cannot balloon to the
  // absolute ceiling.
  const expansionByteBudget =
    maxBytes === undefined
      ? getExpandedPageBytes()
      : Math.min(2 * maxBytes, getExpandedPageBytes());

  let start = Math.max(0, position - limit);
  for (let i = start; i < position; i++) {
    if (isReplayTurnStart(index, index.replayUuids[i]!)) {
      start = i;
      break;
    }
  }
  // Turn-boundary alignment may expand the page past the requested window,
  // but never without bound: a transcript dominated by a single long turn
  // (e.g. one in-flight prompt with thousands of records) would otherwise
  // turn EVERY backward page into the whole transcript — ignoring `limit`
  // and making anchor-based pagination dead-end at the file head. Allow at
  // most one extra window (`limit` records) of expansion, and only when it
  // reaches a real boundary: otherwise keep the requested window so pages
  // inside a long turn stay `limit` records, not `2 * limit`.
  const expansionFloor = Math.max(0, position - 2 * limit);
  const expandedStart = findReplayBoundaryAtOrBefore(
    index,
    start,
    expansionFloor,
    isReplayTurnStart,
  );
  if (isReplayTurnStart(index, index.replayUuids[expandedStart]!)) {
    start = expandedStart;
  }

  let selectedStart = position;
  let selectedBytes = 0;
  for (let i = position - 1; i >= start; i--) {
    const uuid = index.replayUuids[i]!;
    const bytes = recordSegmentBytes(index, uuid);
    // Always take at least one record so backward pagination cannot
    // dead-end.
    if (
      selectedStart < position &&
      maxBytes !== undefined &&
      selectedBytes + bytes > maxBytes
    ) {
      break;
    }
    selectedStart = i;
    selectedBytes += bytes;
  }

  // Turn-alignment expansion admits a whole turn even when it overshoots
  // the soft `maxBytes` budget, but never past the expansion byte budget:
  // a page the workspace route cannot serialize would fail at its response
  // cap and dead-end backward pagination at this anchor on every retry.
  const logTurnExpansionSkipped = (reason: string): void => {
    debugLogger.debug(
      `backward turn expansion skipped session=${sessionId} ` +
        `start=${index.replayUuids[selectedStart]!} reason=${reason}`,
    );
  };
  let alignedToReplayBoundary = false;
  for (let i = selectedStart; i < position; i++) {
    if (isReplayTurnStart(index, index.replayUuids[i]!)) {
      selectedStart = i;
      alignedToReplayBoundary = true;
      break;
    }
  }
  if (alignedToReplayBoundary && selectedStart > 0) {
    const previousTurnStart = findReplayBoundaryAtOrBefore(
      index,
      selectedStart - 1,
      -1,
      isReplayTurnStart,
    );
    if (previousTurnStart < 0) {
      // No earlier turn start anywhere: the file head is the only boundary
      // below. Absorb the leading prefix only when it lies inside the same
      // record and byte budgets as every other expansion, so a long
      // synthetic prefix cannot balloon the page past the 3 * limit worst
      // case.
      if (
        expansionFloor === 0 &&
        backwardPageBytesFit(index, 0, position, expansionByteBudget)
      ) {
        selectedStart = 0;
      } else {
        logTurnExpansionSkipped(
          expansionFloor === 0 ? 'byte-budget' : 'record-budget',
        );
      }
    }
  } else if (!alignedToReplayBoundary) {
    // Expansion only pays off when it reaches a turn boundary; otherwise
    // keep the limit/maxBytes-respecting selection.
    const candidate = findReplayBoundaryAtOrBefore(
      index,
      selectedStart,
      expansionFloor,
      isReplayTurnStart,
    );
    if (isReplayTurnStart(index, index.replayUuids[candidate]!)) {
      if (
        backwardPageBytesFit(index, candidate, position, expansionByteBudget)
      ) {
        selectedStart = candidate;
      } else {
        logTurnExpansionSkipped('byte-budget');
      }
    }
  }

  // Backward replay finalizes each page independently, so a page boundary
  // between a tool call and its persisted result would render the completed
  // call as failed ("result missing") on the older page and the result as an
  // orphan block on the newer one. When the selection starts mid-pair,
  // extend the page down to the owning assistant record (or turn boundary)
  // so the pair stays on a single page. The extension runs only when a
  // tool_result in the selection actually lost its call: system records and
  // mid-turn user records are not page starts either, but walking further
  // down gains nothing when there is no pair to keep together. The walk is
  // bounded to one window below the selection: one assistant record can own
  // an arbitrarily long contiguous tool_result run (a persisted parallel
  // batch), and an uncapped walk would balloon the page far past `limit` —
  // reintroducing the unbounded growth this function exists to cap. The
  // budget covers only the records the extension adds beyond the owner —
  // the selection above already respected `maxBytes`, and the owner itself
  // is exempt the way the selection loop exempts its forced first record,
  // so a single oversized owner (which the next page would force-take
  // anyway) cannot fail the check by construction and split the pair.
  // Records between the owner and the selection — a result batch — still
  // count against the budget; an extension that would absorb more than the
  // budget keeps the bounded selection, accepting a mid-pair boundary in
  // that edge. The skip is logged so such a report stays diagnosable
  // without re-deriving the budget arithmetic.
  if (
    selectedStart > 0 &&
    selectionOrphansToolResult(index, selectedStart, position)
  ) {
    const pairFloor = Math.max(0, selectedStart - limit);
    const pairStart = findReplayBoundaryAtOrBefore(
      index,
      selectedStart,
      pairFloor,
      isReplayPageStart,
    );
    if (!isReplayPageStart(index, index.replayUuids[pairStart]!)) {
      debugLogger.debug(
        `backward pair extension skipped session=${sessionId} ` +
          `start=${index.replayUuids[selectedStart]!} reason=record-budget`,
      );
    } else if (
      !backwardPageBytesFit(
        index,
        pairStart + 1,
        selectedStart,
        expansionByteBudget,
      )
    ) {
      debugLogger.debug(
        `backward pair extension skipped session=${sessionId} ` +
          `start=${index.replayUuids[selectedStart]!} reason=byte-budget`,
      );
    } else {
      selectedStart = pairStart;
    }
  }

  return {
    uuids: index.replayUuids.slice(selectedStart, position),
    nextPosition: selectedStart,
  };
}

function fileIdentityFromStats(stats: fs.Stats): SessionTranscriptFileIdentity {
  return { dev: stats.dev, ino: stats.ino };
}

// `ino: 0` (FAT/exFAT, some SMB mounts) is not proof that two stats describe
// the same file, but it is not treated as unverifiable here the way
// `FileReadCache` and the writer lease treat it. Those two compare identities
// that can belong to *different* files — a global `dev:ino` cache key, and an
// open handle against the path it was opened from — so a zero-inode match
// there is a false positive with real consequences.
//
// This reader only ever compares the same session's transcript path against
// itself across time, and the cursor carries a content-derived proof
// (`leafUuid` + `snapshotSize` + `lastUpdated`, all re-checked below) that
// already detects the replacement an inode comparison would catch. Refusing
// zero here bought nothing and broke pagination outright: `readPage` hands
// back a cursor built from the current identity, so on such a filesystem
// every continuation rejected the cursor the reader itself had just issued.
//
// Comparing the raw values still catches a zero/non-zero transition, which
// does mean the file changed.
function sameFileIdentity(
  a: SessionTranscriptFileIdentity,
  b: SessionTranscriptFileIdentity,
): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function getIndexCacheMaxBytes(): number {
  return (
    indexCacheMaxBytesForTest ??
    configuredIndexCacheMaxBytes ??
    INDEX_CACHE_MAX_BYTES
  );
}

function getIndexCacheOversizedMaxBytes(): number {
  return (
    indexCacheOversizedMaxBytesForTest ??
    configuredIndexCacheOversizedMaxBytes ??
    INDEX_CACHE_OVERSIZED_MAX_BYTES
  );
}

export function configureSessionTranscriptIndexCacheLimits(limits: {
  maxBytes?: number;
  oversizedMaxBytes?: number;
  persistedWriteDebounceMs?: number;
}): void {
  if (limits.maxBytes !== undefined && limits.maxBytes > 0) {
    configuredIndexCacheMaxBytes = limits.maxBytes;
  }
  if (limits.oversizedMaxBytes !== undefined && limits.oversizedMaxBytes > 0) {
    configuredIndexCacheOversizedMaxBytes = limits.oversizedMaxBytes;
  }
  if (limits.persistedWriteDebounceMs !== undefined) {
    configurePersistedTranscriptWriteDebounceMs(
      limits.persistedWriteDebounceMs,
    );
  }
  pruneCache();
}

export const getSessionTranscriptIndexCacheLimitsForTest = () => ({
  maxBytes: getIndexCacheMaxBytes(),
  oversizedMaxBytes: getIndexCacheOversizedMaxBytes(),
  persistedWriteDebounceMs: getPersistedTranscriptWriteDebounceMs(),
});

function getMaxIndexEstimateBytes(): number {
  return (
    maxIndexEstimateBytesForTest ?? SESSION_TRANSCRIPT_MAX_INDEX_ESTIMATE_BYTES
  );
}

export function getSessionTranscriptMaxLineBytes(): number {
  return maxLineBytesForTest ?? SESSION_TRANSCRIPT_MAX_LINE_BYTES;
}

function getMaxAllReplayBytes(): number {
  return maxAllReplayBytesForTest ?? SESSION_TRANSCRIPT_MAX_ALL_REPLAY_BYTES;
}

function estimatePhysicalRecordHintBytes(record: PhysicalRecordHint): number {
  return (
    INDEX_HINT_BASE_BYTES +
    estimateStringBytes(record.uuid) +
    estimateStringBytes(record.parentUuid) +
    estimateStringBytes(record.type) +
    estimateStringBytes(record.subtype)
  );
}

function estimateUuidIndexEntryBytes(
  uuid: string,
  entry: UuidIndexEntry,
): number {
  return (
    INDEX_ENTRY_BASE_BYTES +
    INDEX_HINT_BASE_BYTES * 2 +
    INDEX_MAP_ENTRY_BYTES +
    INDEX_CONTAINER_BASE_BYTES +
    entry.segments.length * INDEX_CONTAINER_SLOT_BYTES +
    estimateStringBytes(uuid) +
    estimateStringBytes(entry.parentUuid) +
    estimateStringBytes(entry.lastUserPromptAt) +
    estimateStringBytes(entry.navigationTimestamp) +
    estimateStringBytes(entry.type) +
    estimateStringBytes(entry.subtype) +
    estimateStringBytes(entry.navigationKind) +
    estimateStringBytes(entry.turnResultPromptId) +
    estimateStringBytes(entry.daemonPromptId) +
    estimateStringBytes(entry.backgroundNotificationReplayTaskId) +
    estimateStringBytes(entry.turnHint.turnParentUuid) +
    estimateStringBytes(entry.turnHint.turnPromptId) +
    estimateStringBytes(entry.turnHint.turnDaemonPromptId) +
    estimateStringBytes(entry.turnHint.backgroundNotificationTaskId) +
    estimateStringBytes(entry.turnHint.hookTurn?.promptId) +
    estimateStringBytes(entry.turnHint.hookTurn?.parentUuid) +
    entry.segments.length * INDEX_SEGMENT_BYTES
  );
}

function estimateIndexCacheBytes(index: TranscriptIndex): number {
  let total =
    INDEX_ENTRY_BASE_BYTES +
    INDEX_CONTAINER_BASE_BYTES * 7 +
    (index.physicalRecords.length +
      index.runtimeUuids.length +
      index.replayUuids.length +
      index.navigationTurns.length +
      index.goalStatePositions.length +
      index.gaps.length) *
      INDEX_CONTAINER_SLOT_BYTES +
    estimateStringBytes(index.filePath) +
    estimateStringBytes(index.leafUuid) +
    estimateStringBytes(index.firstRecordUuid) +
    estimateStringBytes(index.restoreStartTime) +
    estimateStringBytes(index.startTime) +
    estimateStringBytes(index.lastUpdated);

  for (const record of index.physicalRecords) {
    total += estimatePhysicalRecordHintBytes(record);
  }
  for (const ids of Object.values(index.deletedTelemetry ?? {})) {
    total += INDEX_CONTAINER_BASE_BYTES;
    for (const id of ids) {
      total += INDEX_MAP_ENTRY_BYTES + estimateStringBytes(id);
    }
  }

  for (const uuid of index.runtimeUuids) {
    total += estimateStringBytes(uuid);
  }
  for (const uuid of index.replayUuids) {
    total += estimateStringBytes(uuid);
  }
  total += index.goalStatePositions.length * 8;
  for (const gap of index.gaps) {
    total +=
      INDEX_ENTRY_BASE_BYTES +
      estimateStringBytes(gap.childUuid) +
      estimateStringBytes(gap.missingParentUuid);
  }
  for (const [uuid, entry] of index.byUuid) {
    total += estimateUuidIndexEntryBytes(uuid, entry);
  }
  for (const turn of index.navigationTurns) {
    total +=
      INDEX_HINT_BASE_BYTES +
      INDEX_CONTAINER_SLOT_BYTES +
      estimateStringBytes(turn.turnId) +
      estimateStringBytes(turn.kind) +
      estimateStringBytes(turn.timestamp) +
      estimateStringBytes(turn.promptId) +
      estimateStringBytes(turn.finalAssistantRecordId);
  }
  for (const [
    assistantUuid,
    checkpointUuid,
  ] of index.branchPointsByAssistantUuid) {
    total +=
      INDEX_ENTRY_BASE_BYTES +
      estimateStringBytes(assistantUuid) +
      estimateStringBytes(checkpointUuid);
  }
  return (
    total +
    harnessReader.estimateProjectedRecordsCacheBytes(
      index,
      INDEX_CONTAINER_BASE_BYTES,
      INDEX_MAP_ENTRY_BYTES,
      estimateStringBytes,
    )
  );
}

function getIndexCacheBytes(): number {
  let total = 0;
  for (const entry of indexCache.values()) {
    total += entry.byteSize ?? 0;
  }
  return total;
}

// An entry's class follows the current shared budget, not the budget it was
// admitted under, so lowering the budget reclassifies and prunes consistently.
function getIndexCacheBytesByClass(): { shared: number; oversized: number } {
  const sharedBudget = getIndexCacheMaxBytes();
  let shared = 0;
  let oversized = 0;
  for (const entry of indexCache.values()) {
    if (!entry.byteSize) continue;
    if (entry.byteSize > sharedBudget) oversized += entry.byteSize;
    else shared += entry.byteSize;
  }
  return { shared, oversized };
}

// Whether growing a cached entry by extraBytes fits the budget class the
// entry belongs to AFTER the addition — the same class rule
// getIndexCacheBytesByClass and pruneCacheByteBudget apply to live entries.
// A shared entry whose projection or hook aggregate pushes it past the
// shared budget moves into the oversized class instead of being refused
// against a budget it no longer belongs to. When superseded snapshots of
// the same file block the target class (an old prefix whose retained
// projection holds it), they are reclaimed only if the addition fits after
// the reclaim — the same fit-before-evict judgment `getCachedIndex`'s
// admission door uses.
// current describes the file state the reclaim may trust: frozen-prefix growth
// (hook aggregates, projections decoded under a frozen cursor) passes a fresh
// stat of the live file, and a failed stat passes undefined so reclaim is
// skipped (only additions that already fit without reclaim are retained)
// rather than reclaiming blind. The entry being grown is excluded from the
// reclaim scan — under a frozen snapshot it can itself be shorter than the
// live file.
function cacheAdditionFitsClassBudget(
  entry: CacheEntry,
  extraBytes: number,
  current: ReclaimContext | undefined,
): boolean {
  const sharedBudget = getIndexCacheMaxBytes();
  const currentBytes = entry.byteSize ?? 0;
  const totalBytes = currentBytes + extraBytes;
  const oversized = totalBytes > sharedBudget;
  const classBudget = oversized
    ? getIndexCacheOversizedMaxBytes()
    : sharedBudget;
  const classBytes = getIndexCacheBytesByClass();
  const classTotal = oversized ? classBytes.oversized : classBytes.shared;
  // The entry's current bytes already count toward its current class; when
  // the addition crosses the class boundary they move with it.
  const staysInClass = currentBytes > sharedBudget === oversized;
  const added = staysInClass ? extraBytes : totalBytes;
  if (classTotal + added <= classBudget) return true;
  const value = entry.value;
  if (!value) return false;
  const reclaimable = supersededSnapshotBytes(
    value.filePath,
    value.snapshotSize,
    value.lastUpdated,
    value.fileIdentity,
    current,
    oversized,
    entry,
  );
  if (classTotal - reclaimable + added > classBudget) return false;
  evictSupersededSnapshots(
    value.filePath,
    value.snapshotSize,
    value.lastUpdated,
    value.fileIdentity,
    current,
    oversized,
    entry,
  );
  return true;
}

function pruneCache(now = Date.now()): void {
  for (const [key, entry] of indexCache) {
    if (entry.expiresAt <= now) {
      indexCache.delete(key);
      debugLogger.debug(`index cache expired ${key}`);
    }
  }
  while (indexCache.size > INDEX_CACHE_MAX_ENTRIES) {
    // In-flight build placeholders hold no bytes and are bounded by their
    // own TTL; evicting one discards a completed index when its build
    // finishes (the stale-completion path returns it uncached). The count
    // cap stays authoritative over completed entries: skip placeholders
    // while their build is still awaited.
    let oldestValue: string | undefined;
    for (const [key, entry] of indexCache) {
      if (entry.value) {
        oldestValue = key;
        break;
      }
    }
    if (oldestValue === undefined) break;
    indexCache.delete(oldestValue);
    debugLogger.debug(`index cache evicted LRU ${oldestValue}`);
  }
  pruneCacheByteBudget(false);
  pruneCacheByteBudget(true);
}

// Evicts least-recently-used entries of one class until that class fits its
// own budget. The classes never evict each other by byte budget: an oversized
// index must not push warm small-session indexes out of the shared budget
// (#17889). The 32-entry count cap in pruneCache remains global.
function pruneCacheByteBudget(oversizedClass: boolean): void {
  const sharedBudget = getIndexCacheMaxBytes();
  const budget = oversizedClass
    ? getIndexCacheOversizedMaxBytes()
    : sharedBudget;
  const inClass = (byteSize: number) =>
    byteSize > sharedBudget === oversizedClass;
  let total = 0;
  for (const entry of indexCache.values()) {
    if (entry.byteSize && inClass(entry.byteSize)) total += entry.byteSize;
  }
  while (total > budget) {
    let evicted = false;
    for (const [key, entry] of indexCache) {
      if (!entry.byteSize || !inClass(entry.byteSize)) continue;
      total -= entry.byteSize;
      indexCache.delete(key);
      debugLogger.debug(`index cache evicted by byte budget ${key}`);
      evicted = true;
      break;
    }
    if (!evicted) break;
  }
}

// The file state a reclaim decision may trust. verified means the incoming
// snapshot was just checked against the file (admission re-verification), so
// the unreachable clauses apply; a frozen-prefix growth caller only knows a
// fresh stat of the live file (verified false), and a failed stat leaves the
// context undefined.
type ReclaimContext = { size: number; verified: boolean };

// A snapshot of the same file that the incoming one supersedes, or that
// the current file state has left unreachable. The unreachable clauses
// need a verified current file state: a changed identity (the identity
// guard rejects their cursors, even when a backup restored an older
// mtime), a length beyond the current file (the size guard rejects them,
// even when a same-millisecond truncation kept the mtime), or an equal
// size at a different mtime (the mtime guard rejects them). Supersession
// itself is decided by length, never by mtime order: an in-place sync can
// append and then restore an older source timestamp, so a newer mtime
// does not make a shorter prefix live, and an older mtime does not make a
// longer index dead. Under the append-only read model a same-identity
// strictly shorter prefix is contained in the incoming snapshot and
// reclaimable fit-before-evict; a longer same-identity index still serves
// the frozen offsets and is protected. Frozen-prefix growth compares
// against the LIVE file length instead of the frozen snapshot: an
// in-place truncation during the frozen read can leave the current full
// index shorter than the frozen snapshot at the same identity, and that
// entry is the live index, not a historical prefix — only entries
// strictly shorter than the live file are reclaimable. Without a current
// state (failed stat) nothing is reclaimed and retention is refused.
function isSupersededSnapshot(
  value: TranscriptIndex,
  filePath: string,
  snapshotSize: number,
  lastUpdated: string,
  fileIdentity: SessionTranscriptFileIdentity,
  current: ReclaimContext | undefined,
): boolean {
  if (value.filePath !== filePath) return false;
  const sameIdentity =
    value.fileIdentity.dev === fileIdentity.dev &&
    value.fileIdentity.ino === fileIdentity.ino;
  if (current?.verified) {
    if (!sameIdentity) return true;
    if (value.snapshotSize > current.size) return true;
    if (
      value.snapshotSize === snapshotSize &&
      value.lastUpdated !== lastUpdated
    ) {
      return true;
    }
    return value.snapshotSize < snapshotSize;
  }
  if (current) {
    // The live index always equals the current file length, so strictly
    // shorter entries are historical prefixes (or unreachable orphans of
    // a replaced file) regardless of identity; entries at or beyond the
    // current length may be the live index and are protected.
    return value.snapshotSize < current.size;
  }
  return false;
}

// The bytes evictSupersededSnapshots would free, so admission can check the
// new snapshot fits after the reclaim before evicting anything.
function supersededSnapshotBytes(
  filePath: string,
  snapshotSize: number,
  lastUpdated: string,
  fileIdentity: SessionTranscriptFileIdentity,
  current: ReclaimContext | undefined,
  oversizedClass: boolean,
  exclude?: CacheEntry,
): number {
  const sharedBudget = getIndexCacheMaxBytes();
  let bytes = 0;
  for (const entry of indexCache.values()) {
    if (entry === exclude) continue;
    const value = entry.value;
    if (!value || !entry.byteSize) continue;
    if (entry.byteSize > sharedBudget !== oversizedClass) continue;
    if (
      isSupersededSnapshot(
        value,
        filePath,
        snapshotSize,
        lastUpdated,
        fileIdentity,
        current,
      )
    ) {
      bytes += entry.byteSize;
    }
  }
  return bytes;
}

// Evicts superseded snapshots of the same transcript when a newer one cannot
// be admitted: a superseded frozen prefix would otherwise hold the class
// budget and force every page of the live snapshot to reparse the whole
// JSONL. Frozen cursors to an evicted prefix rebuild on demand; eviction
// itself costs latency only, since page bodies are read from the live file
// at the frozen offsets whether or not the index is cached. That read model
// assumes append-only writes: an in-place rewrite followed by an append
// serves rewritten prefix bytes under a frozen cursor (see the design doc's
// Compatibility and limits section). Cross-class eviction is deliberately absent: freeing
// shared bytes does not admit an oversized index, and the class-full refusal
// keeps resident indexes instead of thrashing between them.
function evictSupersededSnapshots(
  filePath: string,
  snapshotSize: number,
  lastUpdated: string,
  fileIdentity: SessionTranscriptFileIdentity,
  current: ReclaimContext | undefined,
  oversizedClass: boolean,
  exclude?: CacheEntry,
): boolean {
  const sharedBudget = getIndexCacheMaxBytes();
  let evicted = false;
  for (const [key, entry] of indexCache) {
    if (entry === exclude) continue;
    const value = entry.value;
    if (!value || !entry.byteSize) continue;
    if (entry.byteSize > sharedBudget !== oversizedClass) continue;
    if (
      !isSupersededSnapshot(
        value,
        filePath,
        snapshotSize,
        lastUpdated,
        fileIdentity,
        current,
      )
    ) {
      continue;
    }
    indexCache.delete(key);
    debugLogger.debug(`index cache evicted superseded snapshot ${key}`);
    evicted = true;
  }
  return evicted;
}

function estimateBranchPointRecordBytes(record: BranchPointRecord): number {
  let total =
    INDEX_HINT_BASE_BYTES +
    INDEX_MAP_ENTRY_BYTES +
    estimateStringBytes(record.uuid) +
    estimateStringBytes(record.parentUuid) +
    estimateStringBytes(record.type) +
    estimateStringBytes(record.subtype);
  if (isObjectRecord(record.systemPayload)) {
    total +=
      INDEX_HINT_BASE_BYTES +
      estimateStringBytes(
        typeof record.systemPayload['startExclusiveRecordUuid'] === 'string'
          ? record.systemPayload['startExclusiveRecordUuid']
          : undefined,
      ) +
      estimateStringBytes(
        typeof record.systemPayload['assistantRecordUuid'] === 'string'
          ? record.systemPayload['assistantRecordUuid']
          : undefined,
      );
  }
  const parts = record.message?.parts;
  if (parts) {
    total +=
      INDEX_CONTAINER_BASE_BYTES + parts.length * INDEX_CONTAINER_SLOT_BYTES;
    for (const part of parts) {
      total += INDEX_HINT_BASE_BYTES;
      if (part.functionCall) {
        total +=
          estimateStringBytes(part.functionCall.id) +
          estimateStringBytes(part.functionCall.name);
      }
      if (part.functionResponse) {
        total +=
          estimateStringBytes(part.functionResponse.id) +
          estimateStringBytes(part.functionResponse.name);
      }
    }
  }
  return total;
}

function estimateIncrementalIndexStateBytes(
  state: IncrementalIndexState,
): number {
  let total =
    INDEX_CONTAINER_BASE_BYTES +
    estimateStringBytes(state.prefixSha256 || PREFIX_SHA256_PLACEHOLDER) +
    estimateStringBytes(state.firstRecordTimestamp) +
    estimateStringBytes(state.rawStartTime) +
    estimateStringBytes(state.executionEngine.reason) +
    estimatePrefixHashMetadataBytes(state);
  for (const record of state.branchPointRecords.values()) {
    total += estimateBranchPointRecordBytes(record);
  }
  return total;
}

function resolveAdmissionSizeAndIncrementalState(index: TranscriptIndex): {
  byteSize: number;
  oversized: boolean;
  classBudget: number;
  incrementalState: IncrementalIndexState | undefined;
} {
  const baseBytes = estimateIndexCacheBytes(index);
  const sharedBudget = getIndexCacheMaxBytes();
  const oversizedBudget = getIndexCacheOversizedMaxBytes();
  const pendingState = pendingIncrementalIndexStates.get(index);
  if (pendingState) {
    const withIncremental =
      baseBytes + estimateIncrementalIndexStateBytes(pendingState);
    const baseOversized = baseBytes > sharedBudget;
    const withOversized = withIncremental > sharedBudget;
    const combinedBudget = withOversized ? oversizedBudget : sharedBudget;
    // Keep incremental continuation state inside the atomic admission size
    // unless adding it alone would cross the shared->oversized boundary or
    // exceed the entry's own class cap.
    if (baseOversized === withOversized && withIncremental <= combinedBudget) {
      return {
        byteSize: withIncremental,
        oversized: withOversized,
        classBudget: combinedBudget,
        incrementalState: pendingState,
      };
    }
  }
  const oversized = baseBytes > sharedBudget;
  return {
    byteSize: baseBytes,
    oversized,
    classBudget: oversized ? oversizedBudget : sharedBudget,
    incrementalState: undefined,
  };
}

function findExtendableBaseIndex(
  filePath: string,
  fileIdentity: SessionTranscriptFileIdentity,
  snapshotSize: number,
  now: number,
): { index: TranscriptIndex; state: IncrementalIndexState } | undefined {
  if (fileIdentity.ino === 0) return undefined;
  let best:
    | { index: TranscriptIndex; state: IncrementalIndexState }
    | undefined;
  for (const entry of indexCache.values()) {
    if (!entry.value || entry.expiresAt <= now) continue;
    const candidate = entry.value;
    if (
      candidate.filePath !== filePath ||
      candidate.projectedRecords !== undefined ||
      candidate.snapshotSize <= 0 ||
      candidate.snapshotSize >= snapshotSize ||
      !sameFileIdentity(candidate.fileIdentity, fileIdentity)
    ) {
      continue;
    }
    const state = incrementalIndexStates.get(candidate);
    if (
      !state ||
      !state.endsWithNewline ||
      (!state.prefixSha256 && !state.chunkState && !state.chunkDigest)
    ) {
      continue;
    }
    if (!best || candidate.snapshotSize > best.index.snapshotSize) {
      best = { index: candidate, state };
    }
  }
  return best;
}

async function forEachLineInSnapshot(
  filePath: string,
  snapshotSize: number,
  sessionId: string,
  onLine: (
    line: Buffer,
    offset: number,
    length: number,
  ) => boolean | void | Promise<boolean | void>,
  options: {
    startOffset?: number;
    signal?: AbortSignal;
    onRawChunk?: (chunk: Buffer) => void;
  } = {},
): Promise<void> {
  const startOffset = options.startOffset ?? 0;
  const signal = options.signal;
  signal?.throwIfAborted();
  const handle = await openRegularTranscriptFile(filePath, signal);
  if (!handle) {
    throw new SessionTranscriptSnapshotUnavailableError(sessionId);
  }
  if (snapshotSize <= startOffset) {
    await handle.close().catch(() => {});
    return;
  }
  const maxLineBytes = getSessionTranscriptMaxLineBytes();
  const scheduler = new CooperativeReadScheduler();
  let pending: Buffer[] = [];
  let pendingLength = 0;
  let pendingOffset = startOffset;
  let streamOffset = startOffset;
  let bytesReadTotal = 0;
  let stoppedEarly = false;

  const makePendingLine = (): Buffer =>
    pending.length === 1 ? pending[0]! : Buffer.concat(pending, pendingLength);

  try {
    while (streamOffset < snapshotSize) {
      signal?.throwIfAborted();
      const toRead = Math.min(READ_CHUNK_SIZE, snapshotSize - streamOffset);
      const readBuf = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await handle.read(readBuf, 0, toRead, streamOffset);
      signal?.throwIfAborted();
      if (bytesRead === 0) break;
      bytesReadTotal += bytesRead;
      const buffer = readBuf.subarray(0, bytesRead);
      options.onRawChunk?.(buffer);
      let lineStart = 0;
      while (lineStart < buffer.length) {
        const lineEnd = buffer.indexOf(0x0a, lineStart);
        if (lineEnd === -1) break;
        const lineOffset =
          pendingLength > 0 ? pendingOffset : streamOffset + lineStart;
        const currentLine = buffer.subarray(lineStart, lineEnd);
        const totalLineLength = pendingLength + currentLine.length;
        if (totalLineLength > maxLineBytes) {
          throw new SessionTranscriptPageTooLargeError(
            sessionId,
            totalLineLength,
            maxLineBytes,
          );
        }
        const rawLine =
          pendingLength > 0
            ? Buffer.concat([...pending, currentLine], totalLineLength)
            : currentLine;
        const line =
          rawLine.length > 0 && rawLine[rawLine.length - 1] === 0x0d
            ? rawLine.subarray(0, rawLine.length - 1)
            : rawLine;
        const keepGoing = await onLine(line, lineOffset, line.length);
        if (keepGoing === false) {
          stoppedEarly = true;
          break;
        }
        await scheduler.afterUnit(line.length, signal);
        pending = [];
        pendingLength = 0;
        lineStart = lineEnd + 1;
      }
      if (stoppedEarly) break;

      if (lineStart < buffer.length) {
        if (pendingLength === 0) {
          pendingOffset = streamOffset + lineStart;
        }
        const tail = buffer.subarray(lineStart);
        const nextPendingLength = pendingLength + tail.length;
        if (nextPendingLength > maxLineBytes) {
          throw new SessionTranscriptPageTooLargeError(
            sessionId,
            nextPendingLength,
            maxLineBytes,
          );
        }
        pending.push(tail);
        pendingLength = nextPendingLength;
      }
      streamOffset += buffer.length;
    }

    signal?.throwIfAborted();
    if (!stoppedEarly && pendingLength > 0) {
      const rawLine = makePendingLine();
      const line =
        rawLine[rawLine.length - 1] === 0x0d
          ? rawLine.subarray(0, rawLine.length - 1)
          : rawLine;
      const keepGoing = await onLine(line, pendingOffset, line.length);
      if (keepGoing !== false) {
        await scheduler.afterUnit(line.length, signal);
      }
    }
  } catch (error) {
    if (signal?.aborted) {
      throw signal.reason;
    }
    throw error;
  } finally {
    readStreamBytesHookForTest?.({
      filePath,
      startOffset,
      bytesRead: bytesReadTotal,
    });
    await handle.close().catch(() => {});
  }
}

function readSegmentRecords(
  handle: fsp.FileHandle,
  filePath: string,
  segment: RecordSegment,
  uuid: string,
  lineCache: { value?: CachedPhysicalLine },
): Promise<ChatRecord[]> {
  return readSegmentRecordsFromFile(
    handle,
    filePath,
    segment,
    uuid,
    lineCache,
    (sessionId) => new SessionTranscriptSnapshotUnavailableError(sessionId),
    selectedLineReadHookForTest,
  );
}

function forEachAggregatedRecordFromSegments(
  filePath: string,
  items: ReadonlyArray<{ uuid: string; segments: readonly RecordSegment[] }>,
  onRecord: (record: ChatRecord) => void | Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  const scheduler = new CooperativeReadScheduler();
  return forEachAggregatedRecordFromSegmentsInFile(
    filePath,
    items,
    onRecord,
    (sessionId) => new SessionTranscriptSnapshotUnavailableError(sessionId),
    (bytes, s) => scheduler.afterUnit(bytes, s),
    selectedLineReadHookForTest,
    signal,
  );
}

async function forEachAggregatedRecord(
  index: TranscriptIndex,
  uuids: string[],
  onRecord: (record: ChatRecord) => boolean | void | Promise<boolean | void>,
  readOpt?: AggregatedRecordReadContext | AbortSignal,
): Promise<void> {
  if (!readOpt || !('handle' in readOpt)) {
    readOpt?.throwIfAborted();
    return withAggregatedRecordReadContext(
      index,
      (rc) => forEachAggregatedRecord(index, uuids, onRecord, rc),
      readOpt,
    );
  }
  const context = readOpt;
  for (const uuid of uuids) {
    context.signal?.throwIfAborted();
    const entry = index.byUuid.get(uuid);
    if (!entry) continue;
    const projectedRecord = index.projectedRecords?.get(uuid);
    if (projectedRecord) {
      if ((await onRecord(projectedRecord)) === false) return;
      continue;
    }
    const preloadedRecord = context.preloadedRecords?.get(uuid);
    if (preloadedRecord) {
      context.preloadedRecords?.delete(uuid);
      if ((await onRecord(preloadedRecord)) === false) return;
      continue;
    }
    const physicalRecords: ChatRecord[] = [];
    for (const segment of entry.segments) {
      context.signal?.throwIfAborted();
      physicalRecords.push(
        ...(await readSegmentRecords(
          context.handle,
          index.filePath,
          segment,
          uuid,
          context.lineCache,
        )),
      );
    }
    if (physicalRecords.length > 0) {
      if (
        (await onRecord(
          aggregateTranscriptRecordFragments(physicalRecords),
        )) === false
      ) {
        return;
      }
    }
    await context.scheduler.afterUnit(
      entry.segments.reduce((total, segment) => total + segment.length, 0),
      context.signal,
    );
  }
}

async function withAggregatedRecordReadContext<T>(
  index: TranscriptIndex,
  callback: (context: AggregatedRecordReadContext) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const handle = await openRegularTranscriptFile(index.filePath, signal);
  if (!handle) {
    throw new SessionTranscriptSnapshotUnavailableError(
      path.basename(index.filePath, '.jsonl'),
    );
  }
  const context: AggregatedRecordReadContext = {
    handle,
    scheduler: new CooperativeReadScheduler(),
    lineCache: {},
    signal,
    ...(index.projectedRecords
      ? { preloadedRecords: new Map(index.projectedRecords) }
      : {}),
  };
  try {
    return await callback(context);
  } finally {
    await context.handle.close().catch(() => {});
  }
}

async function readAggregatedRecords(
  index: TranscriptIndex,
  uuids: string[],
  signal?: AbortSignal,
): Promise<ChatRecord[]> {
  const records: ChatRecord[] = [];
  const push = (r: ChatRecord) => void records.push(r);
  await forEachAggregatedRecord(index, uuids, push, signal);
  return records;
}

async function readGoalStatePayloadBeforePosition(
  index: TranscriptIndex,
  position: number,
  signal?: AbortSignal,
): Promise<GoalStateRecordPayloadV2 | undefined> {
  let low = 0;
  let high = index.goalStatePositions.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (index.goalStatePositions[middle]! < position) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  const goalStatePosition = index.goalStatePositions[low - 1];
  if (goalStatePosition === undefined) return undefined;
  const uuid = index.replayUuids[goalStatePosition]!;
  const [record] = await readAggregatedRecords(index, [uuid], signal);
  return parseGoalStateRecordPayloadV2(record?.systemPayload);
}

function lastUserPromptFromIndex(index: TranscriptIndex): string | undefined {
  for (let position = index.replayUuids.length - 1; position >= 0; position--) {
    const timestamp = index.byUuid.get(
      index.replayUuids[position]!,
    )?.lastUserPromptAt;
    if (timestamp !== undefined) return timestamp;
  }
  return undefined;
}

/**
 * The index entry for one record's first fragment.
 *
 * Shared so a projection-backed index answers navigation, goal and turn
 * questions exactly the way the physical scanner does; two copies of this field
 * list would drift and give a Managed session a different history than a legacy
 * one.
 */
function newIndexEntry(
  record: ChatRecord,
  sessionId: string,
  segments: RecordSegment[],
): UuidIndexEntry {
  const navigationKind = navigationKindForRecord(record);
  return {
    parentUuid: record.parentUuid,
    lastUserPromptAt: userPromptTimestamp(record),
    sessionIdMatchesFile: record.sessionId === sessionId,
    type: record.type,
    ...(record.subtype !== undefined ? { subtype: record.subtype } : {}),
    inherited: record.forkedFrom !== undefined,
    sideTaskSource:
      record.type === 'system' &&
      record.subtype === 'session_source' &&
      isObjectRecord(record.systemPayload) &&
      record.systemPayload['sourceType'] === 'side_task',
    apiHistoryCompressionCandidate: isApiHistoryCompressionCandidate(record),
    backgroundNotificationReplayTaskId:
      getBackgroundNotificationReplayTaskId(record),
    resumeTokenCountsCandidate: isResumeTokenCountsCandidate(record),
    attributionSnapshotCandidate: isAttributionSnapshotCandidate(record),
    uiTelemetryCandidate: isRestoreUiTelemetryCandidate(record),
    goalRecoveryCandidate: isGoalRecoveryCandidate(record),
    turnHint: getSessionTurnRecordHint(record, sessionId),
    ...(navigationKind
      ? { navigationKind, navigationTimestamp: record.timestamp ?? '' }
      : {}),
    ...(typeof record.daemonPromptId === 'string'
      ? { daemonPromptId: record.daemonPromptId }
      : {}),
    navigationTextSuppressed:
      record.subtype === 'cron' ||
      projectUserTranscriptForDisplay(record).displayText !== undefined,
    assistantPreviewCandidate: isAssistantPreviewCandidate(record),
    ...(record.subtype === 'turn_result' &&
    isTurnResultRecordPayload(record.systemPayload)
      ? { turnResultPromptId: record.systemPayload.promptId }
      : {}),
    segments,
  };
}

function computeIndexHeapBudgets(): {
  buildHeapUsedStart: number;
  maxIndexEstimateBytes: number;
  maxHeapGrowthBytes: number;
  maxIndexBuildBytes: number;
  transientHeapPressure: boolean;
} {
  const maxIndexEstimateBytes = getMaxIndexEstimateBytes();
  const buildHeapUsedStart = process.memoryUsage().heapUsed;
  const heapSizeLimit = getHeapSizeLimit();
  const availableHeapBytes = Math.max(0, heapSizeLimit - buildHeapUsedStart);
  const remainingHeapBudget =
    availableHeapBudgetForTest ??
    Math.max(64 * 1024, Math.floor(availableHeapBytes / 2));
  // V8's heap_size_limit exceeds --max-old-space-size by a platform-dependent
  // margin (~96 MiB on x86_64 Node 26; larger on aarch64/Node 24, where a
  // 192 MiB old space can report roughly 2x that in heap_size_limit). Deducting
  // 96 MiB keeps 256+ MiB heaps below Mark-Compact OOM while giving ~512+ MiB
  // heaps 5/8 headroom above GC noise; smaller heaps on such platforms remain
  // subject to V8's pre-existing OOM limitation, matching base.
  const estimatedOldSpaceAvailableBytes = Math.max(
    0,
    availableHeapBytes - 96 * 1024 * 1024,
  );
  const maxHeapGrowthBytes =
    availableHeapBudgetForTest ??
    Math.max(
      64 * 1024,
      Math.min(
        Math.floor((availableHeapBytes * 5) / 8),
        Math.floor((estimatedOldSpaceAvailableBytes * 3) / 4),
      ),
    );
  const maxIndexBuildBytes = Math.min(
    maxIndexEstimateBytes,
    remainingHeapBudget,
  );
  // Only mark a heap-limited estimate rejection retryable when live heap
  // occupancy is elevated (or a test injects a constrained headroom). An idle
  // process with a small fixed --max-old-space-size will reject the same file
  // on every retry.
  const transientHeapPressure =
    availableHeapBudgetForTest !== undefined
      ? remainingHeapBudget < maxIndexEstimateBytes
      : remainingHeapBudget < maxIndexEstimateBytes &&
        buildHeapUsedStart >= Math.floor(heapSizeLimit / 4);
  return {
    buildHeapUsedStart,
    maxIndexEstimateBytes,
    maxHeapGrowthBytes,
    maxIndexBuildBytes,
    transientHeapPressure,
  };
}

function assertIndexWithinHeapBudget(
  sessionId: string,
  snapshotSize: number,
  index: TranscriptIndex,
  budgets: ReturnType<typeof computeIndexHeapBudgets>,
): void {
  const finalEstimatedBytes = estimateIndexCacheBytes(index);
  if (finalEstimatedBytes > budgets.maxIndexBuildBytes) {
    const retryable =
      budgets.transientHeapPressure &&
      finalEstimatedBytes <= budgets.maxIndexEstimateBytes;
    throw new SessionTranscriptTooLargeError(
      sessionId,
      snapshotSize,
      budgets.maxIndexBuildBytes,
      {
        dimension: 'index',
        measuredBytes: finalEstimatedBytes,
        ...(retryable ? { retryable: true } : {}),
      },
    );
  }
  const finalHeapGrowth =
    process.memoryUsage().heapUsed - budgets.buildHeapUsedStart;
  if (finalHeapGrowth > budgets.maxHeapGrowthBytes) {
    throw new SessionTranscriptTooLargeError(
      sessionId,
      snapshotSize,
      budgets.maxHeapGrowthBytes,
      {
        dimension: 'index',
        measuredBytes: finalHeapGrowth,
        retryable: true,
      },
    );
  }
}

async function buildIndex(params: {
  filePath: string;
  fileIdentity: SessionTranscriptFileIdentity;
  snapshotSize: number;
  lastUpdated: string;
  signal?: AbortSignal;
  base?: { index: TranscriptIndex; state: IncrementalIndexState };
  heldPermit?: { release: () => void };
}): Promise<TranscriptIndex> {
  const { filePath, fileIdentity, snapshotSize, lastUpdated, signal } = params;
  signal?.throwIfAborted();
  const sessionId = path.basename(filePath, '.jsonl');
  assertTranscriptSnapshotIndexable(sessionId, snapshotSize);

  let builtIndex: TranscriptIndex;
  let usedBase:
    | { index: TranscriptIndex; state: IncrementalIndexState }
    | undefined;
  let scanStartOffset = 0;

  const releaseBuild = params.heldPermit
    ? params.heldPermit.release
    : await transcriptBuildSemaphore.acquire(signal);
  try {
    signal?.throwIfAborted();
    const harnessIndex = await harnessReader.tryBuildHarnessIndex(
      params,
      sessionId,
      SESSION_TRANSCRIPT_MAX_INDEX_BYTES,
      newIndexEntry,
      managedNavigationTurns,
      computeIndexHeapBudgets,
      assertIndexWithinHeapBudget,
      hasSnapshotSignature,
    );
    if (harnessIndex) {
      indexBuildModeHookForTest?.({
        filePath,
        mode: 'full',
        startOffset: 0,
        snapshotSize,
      });
      await indexBuildCompleteHookForTest?.(filePath);
      return harnessIndex;
    }

    let verifiedBase: VerifiedIncrementalPrefix | undefined;
    if (
      params.base &&
      params.base.index.snapshotSize > 0 &&
      params.base.index.snapshotSize < snapshotSize
    ) {
      const expectedBaseSha256 = params.base.state.prefixSha256;
      const baseChunkDigest =
        params.base.state.chunkState ?? params.base.state.chunkDigest;
      if (
        expectedBaseSha256.length === PREFIX_SHA256_HEX_LENGTH ||
        isValidPrefixChunkDigest(
          baseChunkDigest,
          params.base.index.snapshotSize,
        )
      ) {
        const verifyScheduler = new CooperativeReadScheduler();
        const deltaBytes = snapshotSize - params.base.index.snapshotSize;
        verifiedBase = await verifyIncrementalBasePrefix({
          filePath,
          baseSize: params.base.index.snapshotSize,
          expectedSha256: expectedBaseSha256,
          linearMidstate: params.base.state.linearMidstate,
          chunkState: params.base.state.chunkState,
          chunkDigest: params.base.state.chunkDigest,
          preferMidstate: deltaBytes >= getRustTranscriptIndexMinBytes(),
          signal,
          afterChunk: (bytes, s) => verifyScheduler.afterUnit(bytes, s),
        });
        if (verifiedBase) {
          usedBase = params.base;
          scanStartOffset = usedBase.index.snapshotSize;
        }
      }
    }
    let lastByte = usedBase ? 0x0a : -1;

    debugLogger.debug(
      `index build start session=${sessionId} snapshotSize=${snapshotSize}` +
        (usedBase ? ` incrementalFrom=${scanStartOffset}` : ''),
    );

    const createScanAccumulators = () => {
      const deletedTelemetry: Partial<
        Record<keyof TelemetryDeletionIds, Set<string>>
      > = {};
      for (const field of TELEMETRY_DELETION_FIELDS) {
        const ids = usedBase?.index.deletedTelemetry?.[field];
        if (ids) deletedTelemetry[field] = new Set(ids);
      }
      return {
        executionEngine: usedBase
          ? SessionExecutionEngineAccumulator.fromSnapshot(
              sessionId,
              usedBase.state.executionEngine,
            )
          : new SessionExecutionEngineAccumulator(sessionId),
        byUuid: usedBase
          ? new Map(usedBase.index.byUuid)
          : new Map<string, UuidIndexEntry>(),
        // Retain only the fields required by the shared branch resolver while the
        // frozen snapshot is parsed, so page reads never reopen the full active chain.
        branchPointRecords: usedBase
          ? new Map(usedBase.state.branchPointRecords)
          : new Map<string, BranchPointRecord>(),
        sequence: usedBase ? usedBase.index.physicalRecords.length : 0,
        deltaRecords: 0,
        physicalRecords: usedBase
          ? usedBase.index.physicalRecords.slice()
          : ([] as PhysicalRecordHint[]),
        deletedTelemetry,
        sourceReadComplete: usedBase ? usedBase.index.sourceReadComplete : true,
        leafUuid: usedBase?.index.leafUuid as string | undefined,
        firstRecordUuid: usedBase?.index.firstRecordUuid as string | undefined,
        firstRecordTimestamp: usedBase?.state.firstRecordTimestamp as
          | string
          | undefined,
        startTime: usedBase?.state.rawStartTime as string | undefined,
        estimatedIndexBytes: usedBase
          ? usedBase.state.loopEstimatedBytes
          : INDEX_ENTRY_BASE_BYTES +
            INDEX_CONTAINER_BASE_BYTES * 7 +
            estimateStringBytes(filePath),
      };
    };

    let acc = createScanAccumulators();

    const budgets = computeIndexHeapBudgets();
    const {
      buildHeapUsedStart,
      maxIndexEstimateBytes,
      maxHeapGrowthBytes,
      maxIndexBuildBytes,
      transientHeapPressure,
    } = budgets;

    const processTrimmedLine = (
      text: string,
      offset: number,
      length: number,
    ) => {
      if (text.length === 0) return;
      let fragmentIndex = 0;
      for (const { record } of acc.executionEngine.parseLine(text, filePath, {
        restoreToolResultDisplay: false,
      })) {
        if (!record) {
          acc.sourceReadComplete = false;
          continue;
        }
        if (acc.firstRecordUuid === undefined) {
          acc.firstRecordUuid = record.uuid;
          acc.firstRecordTimestamp = record.timestamp;
        }
        const existing = acc.byUuid.get(record.uuid);
        if (isTranscriptConversationRecord(record)) {
          appendSparseBranchPointRecord(
            acc.branchPointRecords,
            record as unknown as ChatRecord,
            existing,
          );
          if (record.timestamp) acc.startTime ??= record.timestamp;
          acc.leafUuid = record.uuid;
        }
        const physicalHint: PhysicalRecordHint = {
          uuid: record.uuid,
          parentUuid: record.parentUuid,
          type: record.type,
          ...(record.subtype !== undefined ? { subtype: record.subtype } : {}),
        };
        acc.physicalRecords.push(physicalHint);
        acc.estimatedIndexBytes +=
          INDEX_CONTAINER_SLOT_BYTES +
          estimatePhysicalRecordHintBytes(physicalHint);
        if (record.type === 'system' && record.sessionId === sessionId) {
          for (const field of TELEMETRY_DELETION_FIELDS) {
            const deletedIds = readDeletedTelemetryIds(record, field);
            if (!deletedIds?.length) continue;
            if (!acc.deletedTelemetry[field]) {
              acc.deletedTelemetry[field] = new Set();
              acc.estimatedIndexBytes += INDEX_CONTAINER_BASE_BYTES;
            }
            const ids = acc.deletedTelemetry[field];
            for (const id of deletedIds) {
              if (ids.has(id)) continue;
              ids.add(id);
              acc.estimatedIndexBytes +=
                INDEX_MAP_ENTRY_BYTES + estimateStringBytes(id);
            }
          }
        }
        const segment = {
          offset,
          length,
          sequence: acc.sequence++,
          fragmentIndex,
        };
        fragmentIndex++;
        if (existing) {
          const target: UuidIndexEntry = usedBase
            ? {
                ...existing,
                segments: [...existing.segments, segment],
                turnHint: { ...existing.turnHint },
              }
            : existing;
          if (usedBase) {
            acc.byUuid.set(record.uuid, target);
          } else {
            target.segments.push(segment);
          }
          const fragmentRecord = {
            ...(record as unknown as ChatRecord),
            type: target.type,
            subtype: target.subtype,
            systemPayload: target.navigationTextSuppressed
              ? { displayText: '', hookContext: '' }
              : undefined,
          } as ChatRecord;
          acc.estimatedIndexBytes +=
            INDEX_CONTAINER_SLOT_BYTES + INDEX_SEGMENT_BYTES;
          target.sessionIdMatchesFile &&= record.sessionId === sessionId;
          target.navigationKind ??= navigationKindForRecord(fragmentRecord);
          if (
            target.navigationTimestamp !== undefined &&
            typeof record.timestamp === 'string' &&
            record.timestamp > target.navigationTimestamp
          ) {
            target.navigationTimestamp = record.timestamp;
          }
          target.assistantPreviewCandidate ||=
            isAssistantPreviewCandidate(fragmentRecord);
          target.uiTelemetryCandidate ||= isRestoreUiTelemetryCandidate({
            ...(record as unknown as ChatRecord),
            type: target.type,
            subtype: target.subtype,
          } as ChatRecord);
          if (target.type === 'assistant' && record.usageMetadata) {
            target.resumeTokenCountsCandidate = isResumeTokenCountsCandidate({
              ...(record as unknown as ChatRecord),
              type: target.type,
              subtype: target.subtype,
            } as unknown as ChatRecord);
          }
          target.turnHint.countsAsUserPrompt ||= getSessionTurnRecordHint(
            record as unknown as ChatRecord,
            sessionId,
          ).countsAsUserPrompt;
        } else {
          const chatRecord = record as unknown as ChatRecord;
          const entry = newIndexEntry(chatRecord, sessionId, [segment]);
          acc.byUuid.set(record.uuid, entry);
          acc.estimatedIndexBytes += estimateUuidIndexEntryBytes(
            record.uuid,
            entry,
          );
        }
        if (acc.estimatedIndexBytes > maxIndexBuildBytes) {
          const retryable =
            transientHeapPressure &&
            acc.estimatedIndexBytes <= maxIndexEstimateBytes;
          throw new SessionTranscriptTooLargeError(
            sessionId,
            snapshotSize,
            maxIndexBuildBytes,
            {
              dimension: 'index',
              measuredBytes: acc.estimatedIndexBytes,
              ...(retryable ? { retryable: true } : {}),
            },
          );
        }
        // The cache estimate intentionally stays unchanged. For the hard
        // build ceiling, periodically sample real heap growth as well —
        // short-record retention can cost materially more than the estimate
        // on some runtimes, and estimation alone must not free a 1 GiB heap.
        // Always sample the first record so a depleted process cannot admit
        // a build even if there are fewer than 1024 records.
        if ((++acc.deltaRecords & 1023) === 1) {
          const heapGrowth =
            process.memoryUsage().heapUsed - buildHeapUsedStart;
          if (heapGrowth > maxHeapGrowthBytes) {
            throw new SessionTranscriptTooLargeError(
              sessionId,
              snapshotSize,
              maxHeapGrowthBytes,
              {
                dimension: 'index',
                measuredBytes: heapGrowth,
                retryable: true,
              },
            );
          }
        }
      }
    };

    let finalizedHash: FinalizedPrefixHashState | undefined;
    let rustMutatedAccumulators = false;

    try {
      const rustScheduler = new CooperativeReadScheduler();
      const rustResult = await tryRunRustTranscriptIndexPass({
        filePath,
        scanStartOffset,
        snapshotSize,
        maxLineBytes: getSessionTranscriptMaxLineBytes(),
        verifiedBase,
        verifySnapshotStable: () =>
          hasSnapshotSignature(
            filePath,
            fileIdentity,
            snapshotSize,
            lastUpdated,
          ),
        signal,
        afterUnit: (bytes, s) => rustScheduler.afterUnit(bytes, s),
        onLine: (text, offset, length) => {
          rustMutatedAccumulators = true;
          processTrimmedLine(text, offset, length);
        },
      });
      if (rustResult) {
        lastByte = rustResult.endsWithNewline ? 0x0a : 0x00;
        finalizedHash = rustResult;
        readStreamBytesHookForTest?.({
          filePath,
          startOffset: scanStartOffset,
          bytesRead: rustResult.bytesRead,
        });
      } else if (rustMutatedAccumulators) {
        acc = createScanAccumulators();
      }
    } catch (error) {
      if (error instanceof RustTranscriptLineTooLargeError) {
        throw new SessionTranscriptPageTooLargeError(
          sessionId,
          error.measuredBytes,
          getSessionTranscriptMaxLineBytes(),
        );
      }
      if (
        signal?.aborted ||
        error instanceof SessionTranscriptTooLargeError ||
        error instanceof SessionTranscriptPageTooLargeError
      ) {
        throw error;
      }
      if (rustMutatedAccumulators) acc = createScanAccumulators();
    }

    if (!finalizedHash) {
      let jsVerifiedBase = verifiedBase;
      const deltaBytes = snapshotSize - scanStartOffset;
      // Only midstate bases take this recovery: resetting a chunk_only base would
      // drop its chunkState, leaving a linear SHA only and losing the parallel
      // chunk-root verify for every later append. On scanner-less hosts a large
      // delta then still hashes in pure JS with no ceiling — the predicate below
      // only flags the regime for the midstate arm, it caps nothing here. Keeping
      // the digest is the deliberate trade-off, not a silent downgrade.
      if (
        usedBase &&
        jsVerifiedBase?.kind === 'midstate' &&
        shouldAvoidPureJsMidstateDelta(deltaBytes, scanStartOffset)
      ) {
        // Mirror the base-side pure-JS size guard when the delta is both above
        // the cap and large enough relative to the base (delta*16 >= base) that
        // hashing natively beats pure-JS double hashing.
        const resetToFull = (outcome: string): void => {
          debugLogger.debug(
            `index build large-delta native re-verify session=${sessionId} baseBytes=${scanStartOffset} deltaBytes=${deltaBytes} outcome=${outcome}`,
          );
          usedBase = undefined;
          scanStartOffset = 0;
          lastByte = -1;
          acc = createScanAccumulators();
          jsVerifiedBase = undefined;
        };
        const reverifyScheduler = new CooperativeReadScheduler();
        const nativeHash = await verifyPrefixSha256(
          filePath,
          scanStartOffset,
          usedBase.state.prefixSha256,
          signal,
          (bytes, s) => reverifyScheduler.afterUnit(bytes, s),
        );
        if (nativeHash) {
          debugLogger.debug(
            `index build large-delta native re-verify session=${sessionId} baseBytes=${scanStartOffset} deltaBytes=${deltaBytes} outcome=legacy`,
          );
          jsVerifiedBase = { kind: 'legacy', hash: nativeHash };
        } else {
          resetToFull('reset_to_full');
        }
      }
      const deltaHasher = new TranscriptDeltaHasher(jsVerifiedBase);
      try {
        await forEachLineInSnapshot(
          filePath,
          snapshotSize,
          sessionId,
          (line, offset, length) => {
            processTrimmedLine(line.toString('utf8').trim(), offset, length);
          },
          {
            startOffset: scanStartOffset,
            signal,
            onRawChunk: (chunk) => {
              if (chunk.length > 0) {
                deltaHasher.update(chunk);
                lastByte = chunk[chunk.length - 1]!;
              }
            },
          },
        );
      } catch (error) {
        if (isFileMissingError(error)) {
          throw new SessionTranscriptSnapshotUnavailableError(sessionId);
        }
        throw error;
      }
      finalizedHash = deltaHasher.finalize();
    }

    const {
      executionEngine,
      byUuid,
      branchPointRecords,
      physicalRecords,
      deletedTelemetry,
      leafUuid,
      firstRecordUuid,
      firstRecordTimestamp,
      startTime,
      estimatedIndexBytes,
    } = acc;
    const sourceReadComplete =
      acc.sourceReadComplete && executionEngine.sourceComplete;

    for (const [uuid, entry] of byUuid) {
      if (!entry.sessionIdMatchesFile) {
        debugLogger.warn(
          `transcript session mismatch session=${sessionId} uuid=${uuid}`,
        );
        throw new SessionTranscriptSnapshotUnavailableError(sessionId);
      }
    }

    if (!leafUuid || !firstRecordUuid) {
      debugLogger.warn(
        `index build failed: no active transcript records session=${sessionId}`,
      );
      throw new EmptySessionTranscriptError(sessionId);
    }
    const rawStartTime = startTime;
    const resolvedStartTime = startTime ?? lastUpdated;
    const restoreStartTime = firstRecordTimestamp ?? resolvedStartTime;

    const chain = walkTranscriptUuidChain(leafUuid, (uuid) => {
      const entry = byUuid.get(uuid);
      return entry && isTranscriptConversationRecord(entry)
        ? {
            uuid,
            parentUuid: entry.parentUuid,
            sessionId,
            timestamp: resolvedStartTime,
            type: 'system',
          }
        : undefined;
    });
    const runtimeUuids = [...chain.uuids];
    const sourceBoundary = runtimeUuids.findIndex(
      (uuid) => byUuid.get(uuid)?.sideTaskSource === true,
    );
    const replayUuids =
      sourceBoundary >= 0
        ? runtimeUuids
            .slice(sourceBoundary)
            .filter((uuid) => byUuid.get(uuid)?.inherited !== true)
        : [...runtimeUuids];
    const goalStatePositions: number[] = [];
    const navigationTurns: TranscriptNavigationTurnHint[] = [];
    let currentPromptTurn: TranscriptNavigationTurnHint | undefined;
    let currentRealtimeTurn: TranscriptNavigationTurnHint | undefined;
    for (let position = 0; position < replayUuids.length; position++) {
      const uuid = replayUuids[position]!;
      const entry = byUuid.get(uuid);
      if (entry?.type === 'system' && entry.subtype === 'goal_state') {
        goalStatePositions.push(position);
      }
      if (entry?.navigationKind) {
        const turn: TranscriptNavigationTurnHint = {
          turnId: uuid,
          replayPosition: position,
          kind: entry.navigationKind,
          ...(entry.navigationTimestamp !== undefined
            ? { timestamp: entry.navigationTimestamp }
            : {}),
          ...(entry.daemonPromptId ? { promptId: entry.daemonPromptId } : {}),
        };
        const ordinal = navigationTurns.length;
        if (entry.navigationOrdinal !== ordinal) {
          if (usedBase) {
            byUuid.set(uuid, { ...entry, navigationOrdinal: ordinal });
          } else {
            entry.navigationOrdinal = ordinal;
          }
        }
        navigationTurns.push(turn);
        if (entry.navigationKind === 'realtime') {
          currentRealtimeTurn = turn;
        } else {
          currentPromptTurn = turn;
          currentRealtimeTurn = undefined;
        }
        continue;
      }
      if (entry?.assistantPreviewCandidate) {
        const targetTurn =
          entry.subtype === 'realtime_message'
            ? currentRealtimeTurn
            : currentPromptTurn;
        if (targetTurn) targetTurn.finalAssistantRecordId = uuid;
      }
      if (entry?.turnResultPromptId && currentPromptTurn) {
        currentPromptTurn.promptId ??= entry.turnResultPromptId;
        currentPromptTurn = undefined;
      }
    }
    if (usedBase) {
      const activeTurnIds = new Set(navigationTurns.map((turn) => turn.turnId));
      for (const previousTurn of usedBase.index.navigationTurns) {
        if (activeTurnIds.has(previousTurn.turnId)) continue;
        const staleEntry = byUuid.get(previousTurn.turnId);
        if (staleEntry && staleEntry.navigationOrdinal !== undefined) {
          const cleared = { ...staleEntry };
          delete cleared.navigationOrdinal;
          byUuid.set(previousTurn.turnId, cleared);
        }
      }
    }
    const gaps: HistoryGap[] = [...chain.gaps];
    if (chain.cycleUuid) {
      debugLogger.debug(
        `active chain terminated: cycle session=${sessionId} uuid=${chain.cycleUuid}`,
      );
    }

    const branchPointsByAssistantUuid = resolveBranchPointsForReplayChain(
      replayUuids,
      byUuid,
      branchPointRecords,
    );

    debugLogger.debug(
      `index build complete session=${sessionId} mode=${usedBase ? 'incremental' : 'full'} ` +
        `startOffset=${scanStartOffset} records=${byUuid.size} ` +
        `runtime=${runtimeUuids.length} replay=${replayUuids.length} ` +
        `turns=${navigationTurns.length} gaps=${gaps.length} ` +
        `branchPoints=${branchPointsByAssistantUuid.size}`,
    );

    builtIndex = {
      executionEngine: executionEngine.finish({
        filePath,
        ...fileIdentity,
        size: snapshotSize,
        lastUpdated,
      }),
      filePath,
      fileIdentity,
      snapshotSize,
      leafUuid,
      firstRecordUuid,
      physicalRecords,
      deletedTelemetry,
      sourceReadComplete,
      runtimeUuids,
      replayUuids,
      navigationTurns,
      goalStatePositions,
      gaps,
      restoreStartTime,
      startTime: resolvedStartTime,
      lastUpdated,
      byUuid,
      branchPointsByAssistantUuid,
    };
    assertIndexWithinHeapBudget(sessionId, snapshotSize, builtIndex, budgets);

    const incrementalState: IncrementalIndexState = {
      branchPointRecords,
      executionEngine: executionEngine.snapshot(),
      firstRecordTimestamp,
      rawStartTime,
      loopEstimatedBytes: estimatedIndexBytes,
      prefixSha256: finalizedHash.prefixSha256,
      linearMidstate: finalizedHash.linearMidstate,
      chunkState: finalizedHash.chunkState,
      ...(finalizedHash.chunkState
        ? { chunkDigest: toPrefixChunkDigest(finalizedHash.chunkState) }
        : {}),
      endsWithNewline: lastByte === 0x0a,
    };
    pendingIncrementalIndexStates.set(builtIndex, incrementalState);
  } finally {
    releaseBuild();
  }

  indexBuildModeHookForTest?.({
    filePath,
    mode: usedBase ? 'incremental' : 'full',
    startOffset: scanStartOffset,
    snapshotSize,
  });
  await indexBuildCompleteHookForTest?.(filePath);

  return builtIndex;
}

async function canUseColdNativeSelect(
  filePath: string,
  fileIdentity: SessionTranscriptFileIdentity,
  snapshotSize: number,
  lastUpdated: string,
  runtimeBaseDir?: string,
): Promise<boolean> {
  if (
    snapshotSize > SESSION_TRANSCRIPT_MAX_INDEX_BYTES ||
    !isNativeTranscriptSelectEligible(snapshotSize) ||
    computeIndexHeapBudgets().maxIndexBuildBytes < getMaxIndexEstimateBytes()
  ) {
    return false;
  }
  const now = Date.now();
  if (hasColdNativeSelectAccess(filePath, fileIdentity, now)) return false;
  const cached = indexCache.get(
    makeCacheKey(filePath, fileIdentity, snapshotSize, lastUpdated),
  );
  if (
    cached &&
    cached.expiresAt > now &&
    (cached.value !== undefined ||
      (cached.pending !== undefined && !cached.task?.aborted()))
  ) {
    return false;
  }
  // A prefix would keep rebuilding the same rejected index after an append.
  if (isColdNativeSelectAccessSuppressed(filePath, fileIdentity, now))
    return true;
  if (findExtendableBaseIndex(filePath, fileIdentity, snapshotSize, now))
    return false;
  if (
    runtimeBaseDir &&
    snapshotSize >= getPersistedTranscriptIndexCacheMinBytes() &&
    !isPersistedTranscriptIndexCacheDisabled()
  ) {
    try {
      await fsp.lstat(
        persistedTranscriptIndexCachePath(runtimeBaseDir, filePath),
      );
      return false;
    } catch (error) {
      return isFileMissingError(error);
    }
  }
  return true;
}

function makeNativeSelectErrorFactories() {
  return {
    acquireBuildPermit: (signal?: AbortSignal) =>
      transcriptBuildSemaphore.acquire(signal),
    createEmptyTranscriptError: (sid: string) =>
      new EmptySessionTranscriptError(sid),
    createSnapshotUnavailableError: (sid: string) =>
      new SessionTranscriptSnapshotUnavailableError(sid),
    createInvalidCursorError: () => new InvalidSessionTranscriptCursorError(),
    createInvalidTurnAnchorError: () =>
      new InvalidSessionTranscriptTurnAnchorError(),
    createReplayTooLargeError: (
      sid: string,
      size: number,
      max: number,
      measuredBytes: number,
    ) =>
      new SessionTranscriptTooLargeError(sid, size, max, {
        dimension: 'replay',
        measuredBytes,
      }),
  };
}

async function getCachedIndex(
  params: Parameters<typeof getCachedIndexOnce>[0],
  options: { allowAutoCompact?: boolean } = {},
): Promise<TranscriptIndex> {
  if (options.allowAutoCompact === false) {
    return getCachedIndexOnce(params);
  }
  return withTranscriptAutoCompact(params, getCachedIndexOnce);
}

async function getCachedIndexOnce(params: {
  filePath: string;
  fileIdentity: SessionTranscriptFileIdentity;
  snapshotSize: number;
  lastUpdated: string;
  runtimeBaseDir?: string;
  allowPersistedIndexCache?: boolean;
  signal?: AbortSignal;
  onCacheState?: (state: 'hit' | 'pending' | 'disk_hit' | 'miss') => void;
}): Promise<TranscriptIndex> {
  params.signal?.throwIfAborted();
  const now = Date.now();
  pruneCache(now);
  const key = makeCacheKey(
    params.filePath,
    params.fileIdentity,
    params.snapshotSize,
    params.lastUpdated,
  );
  const cached = indexCache.get(key);
  if (cached?.value && cached.expiresAt > now) {
    indexCache.delete(key);
    indexCache.set(key, cached);
    debugLogger.debug(`index cache hit ${key}`);
    params.onCacheState?.('hit');
    return cached.value;
  }
  if (cached?.pending && cached.expiresAt > now && !cached.task?.aborted()) {
    debugLogger.debug(`index cache pending hit ${key}`);
    params.onCacheState?.('pending');
    return cached.task ? cached.task.attach(params.signal) : cached.pending;
  }

  debugLogger.debug(`index cache miss ${key}`);
  const base = findExtendableBaseIndex(
    params.filePath,
    params.fileIdentity,
    params.snapshotSize,
    now,
  );
  // Waiters share the verified completion, not the raw build: a snapshot
  // rewritten under the build must fail every sharer closed, not only the
  // initiator's cache admission.
  const owner: { task?: SharedAbortableTask<TranscriptIndex> } = {};
  const clearIfOwned = () => {
    if (owner.task && indexCache.get(key)?.task === owner.task) {
      indexCache.delete(key);
    }
  };
  const task = createSharedAbortableTask(async (taskSignal) => {
    let finishWarm: (() => Promise<void>) | undefined;
    try {
      const diskEligible =
        params.allowPersistedIndexCache === true &&
        params.runtimeBaseDir !== undefined &&
        params.snapshotSize >= getPersistedTranscriptIndexCacheMinBytes() &&
        !isPersistedTranscriptIndexCacheDisabled();
      let value: TranscriptIndex;
      let hydratedFromDisk = false;
      let releasePermit: (() => void) | undefined;
      const releaseOnce = () => {
        const fn = releasePermit;
        releasePermit = undefined;
        fn?.();
      };
      try {
        let diskLookup: Awaited<
          ReturnType<typeof lookupPersistedTranscriptIndex>
        > = { kind: 'miss' };
        if (diskEligible) {
          const sessionIdForError = path.basename(params.filePath, '.jsonl');
          releasePermit = await transcriptBuildSemaphore.acquire(taskSignal);
          const budgets = computeIndexHeapBudgets();
          diskLookup = await lookupPersistedTranscriptIndex({
            runtimeBaseDir: params.runtimeBaseDir!,
            filePath: params.filePath,
            fileIdentity: params.fileIdentity,
            snapshotSize: params.snapshotSize,
            lastUpdated: params.lastUpdated,
            minPrefixSize: base?.index.snapshotSize,
            heapBudget: {
              maxIndexBuildBytes: budgets.maxIndexBuildBytes,
              maxHeapGrowthBytes: budgets.maxHeapGrowthBytes,
              transientHeapPressure: budgets.transientHeapPressure,
            },
            signal: taskSignal,
          });
          if (diskLookup.kind === 'budget_exceeded') {
            throw new SessionTranscriptTooLargeError(
              sessionIdForError,
              params.snapshotSize,
              diskLookup.limitBytes,
              {
                dimension: 'index',
                measuredBytes: diskLookup.measuredBytes,
                ...(diskLookup.retryable ? { retryable: true } : {}),
              },
            );
          }
          const hydratedIndex =
            diskLookup.kind === 'exact'
              ? diskLookup.hydrated.index
              : diskLookup.kind === 'prefix'
                ? diskLookup.base.index
                : undefined;
          if (hydratedIndex) {
            assertIndexWithinHeapBudget(
              sessionIdForError,
              params.snapshotSize,
              hydratedIndex,
              budgets,
            );
          }
        }
        if (diskLookup.kind === 'exact') {
          value = diskLookup.hydrated.index;
          if (diskLookup.hydrated.incrementalState) {
            pendingIncrementalIndexStates.set(
              value,
              diskLookup.hydrated.incrementalState,
            );
          }
          hydratedFromDisk = true;
          releaseOnce();
          debugLogger.debug(`index disk cache hit ${key}`);
        } else {
          const effectiveBase =
            diskLookup.kind === 'prefix' ? diskLookup.base : base;
          if (diskLookup.kind === 'prefix') {
            debugLogger.debug(
              `index disk cache prefix base ${key} baseSize=${diskLookup.base.index.snapshotSize}`,
            );
          }
          // Advertise the actual cold build, including one started by a
          // foreground reader before the warm timer fires. Debounced writes
          // can outlive this task, so they cannot signal publication here.
          if (
            diskEligible &&
            !effectiveBase &&
            getPersistedTranscriptWriteDebounceMs() === 0 &&
            hasColdNativeSelectAccess(params.filePath, params.fileIdentity)
          ) {
            finishWarm = await beginTurnProjectionWarm({
              ...params,
              runtimeBaseDir: params.runtimeBaseDir!,
            });
            taskSignal.throwIfAborted();
          }
          params.onCacheState?.('miss');
          // Carry the same permit through prefix decode + buildIndex so queued
          // incremental requests do not accumulate decoded prefixes in memory.
          value = await buildIndex({
            ...params,
            signal: taskSignal,
            base: effectiveBase,
            ...(releasePermit ? { heldPermit: { release: releaseOnce } } : {}),
          });
        }
      } finally {
        releaseOnce();
      }
      taskSignal.throwIfAborted();
      // A build can complete after the file was rewritten or replaced under it
      // (equal-size mtime move, identity change, truncation). Re-verify the
      // frozen snapshot before ANY early return or admission: cache-entry
      // ownership only governs cache writes and deletes, never whether the
      // built index is safe to serve, so every sharer of the build fails
      // closed together. allowAppend keeps a prefix frozen across a concurrent
      // append valid.
      let verifiedSize: number | undefined;
      try {
        verifiedSize = await verifiedSnapshotSize(
          params.filePath,
          params.fileIdentity,
          params.snapshotSize,
          params.lastUpdated,
          true,
        );
      } catch (error) {
        // A transient stat error (EMFILE/EIO/EACCES) leaves the file state
        // unknown: serve the built snapshot uncached rather than fail a page
        // that was ready. ENOENT maps to undefined inside verifiedSnapshotSize.
        clearIfOwned();
        noteAdmission('io_error', value.byUuid.size);
        debugLogger.debug(
          `index cache skipped verify after stat error ${key}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        if (hydratedFromDisk) {
          params.onCacheState?.('disk_hit');
        }
        return value;
      }
      if (verifiedSize === undefined) {
        clearIfOwned();
        noteAdmission('snapshot_changed', value.byUuid.size);
        debugLogger.debug(`index cache skipped changed snapshot ${key}`);
        if (hydratedFromDisk) {
          params.onCacheState?.('miss');
        }
        throw new SessionTranscriptSnapshotUnavailableError(
          path.basename(params.filePath, '.jsonl'),
        );
      }
      taskSignal.throwIfAborted();
      if (hydratedFromDisk) {
        params.onCacheState?.('disk_hit');
      }
      const incrementalForPersist =
        !hydratedFromDisk &&
        diskEligible &&
        value.projectedRecords === undefined
          ? pendingIncrementalIndexStates.get(value)
          : undefined;
      // The signature check yielded; the pending entry may have been replaced
      // (TTL expiry or the 32-entry LRU). The verified value is still safe to
      // serve, but this completion no longer owns the cache slot. Everything
      // from here to the cache write is synchronous: the ownership check, the
      // class budget math and the reclaim all see one consistent cache state,
      // and the reclaim uses the length the signature was verified against
      // instead of a second stat that could fail or observe a newer file.
      let admittedOrHandledInMemory = false;
      let admissionRefusedByBudget = false;
      if (indexCache.get(key)?.task !== owner.task) {
        noteAdmission('stale', value.byUuid.size);
        debugLogger.debug(`index cache skipped stale completion ${key}`);
        admittedOrHandledInMemory = true;
      }
      if (!admittedOrHandledInMemory) {
        const { byteSize, oversized, classBudget, incrementalState } =
          resolveAdmissionSizeAndIncrementalState(value);
        pendingIncrementalIndexStates.delete(value);
        if (byteSize > classBudget) {
          clearIfOwned();
          noteAdmission('budget_rejected_index', value.byUuid.size);
          noteColdNativeAdmissionRefusal(params.filePath, params.fileIdentity, {
            permanent: true,
          });
          admissionRefusedByBudget = true;
          debugLogger.debug(
            `index cache skipped oversized entry ${key} byteSize=${byteSize}`,
          );
          admittedOrHandledInMemory = true;
        }
        if (!admittedOrHandledInMemory) {
          const classBytes = getIndexCacheBytesByClass();
          if (
            (oversized ? classBytes.oversized : classBytes.shared) + byteSize >
            classBudget
          ) {
            // Evict superseded prefixes only when the new snapshot fits after
            // the reclaim; otherwise the eviction would force their
            // still-readable frozen cursors to rebuild for an admission that is
            // refused anyway. The verified current file length decides whether
            // a longer cached prefix is unreachable (a same-millisecond
            // truncation keeps the mtime).
            const reclaimable = supersededSnapshotBytes(
              params.filePath,
              params.snapshotSize,
              params.lastUpdated,
              params.fileIdentity,
              { size: verifiedSize, verified: true },
              oversized,
            );
            if (
              (oversized ? classBytes.oversized : classBytes.shared) -
                reclaimable +
                byteSize >
              classBudget
            ) {
              indexCache.delete(key);
              noteAdmission('budget_rejected_index', value.byUuid.size);
              noteColdNativeAdmissionRefusal(
                params.filePath,
                params.fileIdentity,
                { permanent: false, ttlMs: INDEX_CACHE_TTL_MS },
              );
              admissionRefusedByBudget = true;
              debugLogger.debug(
                `index cache skipped byte-budget admission ${key} byteSize=${byteSize}`,
              );
              admittedOrHandledInMemory = true;
            } else {
              evictSupersededSnapshots(
                params.filePath,
                params.snapshotSize,
                params.lastUpdated,
                params.fileIdentity,
                { size: verifiedSize, verified: true },
                oversized,
              );
            }
          }
        }
        if (!admittedOrHandledInMemory) {
          // Map.set updates an existing key in place; the placeholder has held
          // its insertion position through the build while the count-cap prune
          // skipped it. Delete first so the completion lands at the MRU tail
          // instead of being the prune's first eviction candidate.
          indexCache.delete(key);
          const cacheEntry: CacheEntry = {
            value,
            byteSize,
            expiresAt: Date.now() + INDEX_CACHE_TTL_MS,
          };
          indexCache.set(key, cacheEntry);
          if (incrementalState) {
            incrementalIndexStates.set(value, incrementalState);
          }
          const reason = incrementalState
            ? 'admitted'
            : 'budget_dropped_incremental';
          noteAdmission(reason, value.byUuid.size);
          pruneCache();
        }
      }
      if (
        !hydratedFromDisk &&
        diskEligible &&
        !admissionRefusedByBudget &&
        value.projectedRecords === undefined
      ) {
        await persistTranscriptIndex({
          runtimeBaseDir: params.runtimeBaseDir!,
          index: value,
          incrementalState: incrementalForPersist,
          estimatedIndexBytes: estimateIndexCacheBytes(value),
        });
        if (!indexHasManagedHeader(value)) {
          const projection = buildCompactTurnHookProjectionFromIndex(
            value,
            incrementalForPersist,
          );
          putCachedTurnProjection(projection);
          await persistTurnHookProjection({
            runtimeBaseDir: params.runtimeBaseDir!,
            projection,
          });
        }
      }
      return value;
    } catch (error) {
      clearIfOwned();
      noteColdNativeIndexRefusal(error, params.filePath, params.fileIdentity);
      debugLogger.debug(
        `index cache completion rejected ${key}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      throw error;
    } finally {
      if (finishWarm) await finishWarm();
    }
  }, clearIfOwned);
  owner.task = task;
  indexCache.set(key, {
    pending: task.promise,
    task,
    expiresAt: now + INDEX_CACHE_TTL_MS,
  });
  return task.attach(params.signal);
}

function makeReplayIndex(
  index: TranscriptIndex,
  hideInheritedHistory: boolean,
): TranscriptIndex {
  const replayUuids = hideInheritedHistory
    ? index.replayUuids.filter(
        (uuid) => index.byUuid.get(uuid)?.inherited !== true,
      )
    : index.replayUuids;
  if (replayUuids === index.replayUuids) return index;
  const goalStatePositions: number[] = [];
  for (let position = 0; position < replayUuids.length; position++) {
    const entry = index.byUuid.get(replayUuids[position]!);
    if (entry?.type === 'system' && entry.subtype === 'goal_state') {
      goalStatePositions.push(position);
    }
  }
  return { ...index, replayUuids, goalStatePositions };
}

function selectRestoreReplayUuids(
  index: TranscriptIndex,
  sessionId: string,
  replay: SessionRestoreReplaySelection,
):
  | {
      index: TranscriptIndex;
      uuids: string[];
      hasMore: boolean;
      nextPosition: number;
    }
  | undefined {
  if (replay.kind === 'none') return undefined;
  const replayIndex = makeReplayIndex(index, replay.hideInheritedHistory);
  if (replay.kind === 'all') {
    const maxAllReplayBytes = getMaxAllReplayBytes();
    let totalReplayBytes = 0;
    for (const uuid of replayIndex.replayUuids) {
      const entry = replayIndex.byUuid.get(uuid);
      if (!entry) continue;
      for (const segment of entry.segments) {
        totalReplayBytes += segment.length;
      }
      if (totalReplayBytes > maxAllReplayBytes) {
        throw new SessionTranscriptTooLargeError(
          sessionId,
          index.snapshotSize,
          maxAllReplayBytes,
          { dimension: 'replay', measuredBytes: totalReplayBytes },
        );
      }
    }
    return {
      index: replayIndex,
      uuids: replayIndex.replayUuids,
      hasMore: false,
      nextPosition: 0,
    };
  }
  const limit = normalizeLimit(replay.limit);
  const selected = selectBackwardPageUuids(
    replayIndex,
    sessionId,
    replayIndex.replayUuids.length,
    limit,
    SESSION_TRANSCRIPT_MAX_PAGE_BYTES,
  );
  return {
    index: replayIndex,
    uuids: selected.uuids,
    hasMore: selected.nextPosition > 0,
    nextPosition: selected.nextPosition,
  };
}

function validateRestoreReplaySelection(
  replay: SessionRestoreReplaySelection,
): void {
  if (replay.kind === 'recent') normalizeLimit(replay.limit);
}

async function assertIndexSnapshotUnchanged(
  index: TranscriptIndex,
  sessionId: string,
): Promise<void> {
  if (
    !(await hasSnapshotSignature(
      index.filePath,
      index.fileIdentity,
      index.snapshotSize,
      index.lastUpdated,
    ))
  ) {
    throw new SessionTranscriptSnapshotUnavailableError(sessionId);
  }
}

// The verified current file length, or undefined when the file no longer
// matches the snapshot signature. ENOENT maps to undefined; a transient
// stat error throws so the caller can choose its degradation. Admission
// reuses the returned length instead of stat-ing again, keeping the
// ownership check, budget math and cache writes synchronous with the
// verification — no second syscall can fail uncaught or observe a file
// state newer than the one the signature was verified against.
async function verifiedSnapshotSize(
  filePath: string,
  fileIdentity: SessionTranscriptFileIdentity,
  snapshotSize: number,
  lastUpdated: string,
  allowAppend = false,
): Promise<number | undefined> {
  let stats: fs.Stats;
  try {
    stats = await fsp.stat(filePath);
  } catch (error) {
    if (isFileMissingError(error)) return undefined;
    throw error;
  }
  const matches =
    (stats.size === snapshotSize ||
      (allowAppend && stats.size > snapshotSize)) &&
    sameFileIdentity(fileIdentityFromStats(stats), fileIdentity) &&
    ((allowAppend && stats.size > snapshotSize) ||
      new Date(stats.mtimeMs).toISOString() === lastUpdated);
  return matches ? stats.size : undefined;
}

async function hasSnapshotSignature(
  filePath: string,
  fileIdentity: SessionTranscriptFileIdentity,
  snapshotSize: number,
  lastUpdated: string,
  allowAppend = false,
): Promise<boolean> {
  return (
    (await verifiedSnapshotSize(
      filePath,
      fileIdentity,
      snapshotSize,
      lastUpdated,
      allowAppend,
    )) !== undefined
  );
}

export async function readSessionTranscriptSnapshot(
  filePath: string,
  sessionId: string,
  collectRecords = true,
): Promise<
  | {
      records: ChatRecord[];
      firstRecord?: ChatRecord;
      executionEngine: SessionExecutionEngineState;
      stats: fs.Stats;
      /** False when any line did not parse whole. */
      sourceReadComplete: boolean;
    }
  | undefined
> {
  return harnessReader.readTranscriptSnapshotWithHarness(
    filePath,
    sessionId,
    collectRecords,
    {
      isFileMissingError,
      fileIdentityFromStats,
      hasSnapshotSignature,
      forEachLineInSnapshot,
      createEngineAccumulator: (sid) =>
        new SessionExecutionEngineAccumulator(sid),
    },
  );
}

// A fresh read of the live file length for frozen-prefix growth reclaim.
// The frozen snapshot is NOT re-verified here — the page already passed
// its snapshot guards, and a truncation or replacement under the read is
// exactly what the reclaim must see. Any stat failure leaves the context
// undefined: reclaim is skipped rather than reclaiming blind.
async function frozenReclaimContext(
  filePath: string,
): Promise<ReclaimContext | undefined> {
  try {
    const stats = await fsp.stat(filePath);
    return { size: stats.size, verified: false };
  } catch {
    return undefined;
  }
}

function lastUuidMatching(
  index: TranscriptIndex,
  predicate: (entry: UuidIndexEntry) => boolean,
): string | undefined {
  for (
    let position = index.runtimeUuids.length - 1;
    position >= 0;
    position--
  ) {
    const uuid = index.runtimeUuids[position]!;
    const entry = index.byUuid.get(uuid);
    if (entry && predicate(entry)) return uuid;
  }
  return undefined;
}

function selectArtifactUuids(index: TranscriptIndex): string[] {
  return selectActiveSideArtifactRecordUuids(
    index.physicalRecords,
    index.runtimeUuids,
  );
}

// Null prototype: record uuids are untrusted, and '__proto__' would silently
// drop the entry on a plain object.
function branchPointsForRecords(
  index: TranscriptIndex,
  records: readonly ChatRecord[],
): Record<string, string> | undefined {
  let branchPoints: Record<string, string> | undefined;
  for (const record of records) {
    const checkpointUuid = index.branchPointsByAssistantUuid.get(record.uuid);
    if (checkpointUuid !== undefined) {
      (branchPoints ??= Object.create(null))[record.uuid] = checkpointUuid;
    }
  }
  return branchPoints;
}

function indexHasManagedHeader(index: TranscriptIndex): boolean {
  return index.physicalRecords.some(
    (record) => record.subtype === MANAGED_SESSION_HEADER_SUBTYPE,
  );
}

function assertManagedProjectedBodyBudget(
  records: readonly ChatRecord[],
  sessionId: string,
  snapshotSize: number,
  maxBodyBytes: number | undefined,
): void {
  if (maxBodyBytes === undefined) return;
  let total = 0;
  for (const record of records) {
    total += Buffer.byteLength(JSON.stringify(record), 'utf8');
    if (total > maxBodyBytes) {
      throw new SessionTranscriptTooLargeError(
        sessionId,
        snapshotSize,
        maxBodyBytes,
        { dimension: 'replay', measuredBytes: total },
      );
    }
  }
}

function assertManagedAllReplayBudget(
  records: readonly ChatRecord[],
  sessionId: string,
  snapshotSize: number,
  replay: SessionRestoreReplaySelection,
): void {
  if (replay.kind !== 'all') return;
  assertManagedProjectedBodyBudget(
    records,
    sessionId,
    snapshotSize,
    getMaxAllReplayBytes(),
  );
}

/**
 * Builds a replay page over projected records.
 *
 * There is nothing to select by uuid here: the projection is already the
 * committed history in order, so the selection is a suffix of it. Inherited
 * history has nothing to hide either -- forking a Managed session is refused, so
 * no record in the log belongs to another session.
 */
function managedReplayPage(
  records: ChatRecord[],
  selection: SessionRestoreReplaySelection,
): SessionRestoreReplayPage | undefined {
  if (selection.kind === 'none') return undefined;
  const selected =
    selection.kind === 'recent' ? records.slice(-selection.limit) : records;
  const hasMore = selected.length < records.length;
  return {
    records: selected,
    gaps: [],
    hasMore,
    ...(hasMore && selected[0] ? { anchorRecordId: selected[0].uuid } : {}),
  };
}

/**
 * Projections of the snapshots the index cache still holds.
 *
 * Weakly keyed so it inherits that cache's invalidation exactly: a new file
 * identity or snapshot size builds a new index, which misses here.
 */
const managedProjections = new WeakMap<
  TranscriptIndex,
  {
    readonly records: ChatRecord[];
    readonly titleInfo: { title?: string; source?: 'auto' | 'manual' };
  }
>();
// Session title metadata is a few bytes and is never what the class byte
// budget is sizing; keep it in a separate WeakMap so refusing to retain the
// decoded bodies does not drop customTitle/titleSource from the restore
// payload (while still deleting the bodies from managedProjections so a
// follow-up read re-decodes instead of seeing an empty record list).
const managedProjectionTitles = new WeakMap<
  TranscriptIndex,
  { title?: string; source?: 'auto' | 'manual' }
>();

function estimateManagedProjectionBytes(projection: {
  readonly records: ChatRecord[];
  readonly titleInfo: { title?: string; source?: 'auto' | 'manual' };
}): number {
  // Fold per record rather than stringifying the whole history at once: a
  // single giant JSON string would transiently allocate hundreds of MiB on
  // the event loop for a large managed session. Same UTF-16 caliber as the
  // index and hook estimates; the omitted array brackets/commas are
  // negligible against the bodies.
  let bytes =
    INDEX_CONTAINER_BASE_BYTES +
    estimateStringBytes(JSON.stringify(projection.titleInfo));
  for (const record of projection.records) {
    bytes += estimateStringBytes(JSON.stringify(record));
  }
  return bytes;
}

// Accounts retained Managed projection bodies against the cached index entry's
// budget class, or drops them from managedProjections when they do not fit.
// current follows cacheAdditionFitsClassBudget: a frozen-prefix decode passes
// a fresh stat of the live file (or undefined when the stat failed) so
// retention never reclaims the live index.
function accountManagedProjection(
  index: TranscriptIndex,
  entry: CacheEntry,
  current: ReclaimContext | undefined,
) {
  const projection = managedProjections.get(index);
  if (!projection) return;
  const projectionBytes = estimateManagedProjectionBytes(projection);
  if (cacheAdditionFitsClassBudget(entry, projectionBytes, current)) {
    entry.byteSize = (entry.byteSize ?? 0) + projectionBytes;
  } else {
    managedProjections.delete(index);
  }
}

/**
 * An index over projected records, shaped like the physical one.
 *
 * Selection, navigation anchors, goal positions and branch points all read the
 * index rather than the file, so giving the projection the same shape is what
 * lets paging work on a Managed log without a second copy of those rules. The
 * snapshot identity stays the physical one: the turn reader issues snapshots
 * from it, and a client anchors a page with them.
 */
function managedPageIndex(
  index: TranscriptIndex,
  records: ChatRecord[],
): TranscriptIndex {
  const sessionId = path.basename(index.filePath, '.jsonl');
  const byUuid = new Map<string, UuidIndexEntry>();
  const branchPointRecords = new Map<string, BranchPointRecord>();
  const goalStatePositions: number[] = [];
  const projectedRecords = new Map<string, ChatRecord>();
  for (const [position, record] of records.entries()) {
    if (
      validateTranscriptRecord(record as unknown as TranscriptRecordInput)
        .record === undefined ||
      record.sessionId !== sessionId
    ) {
      debugLogger.warn(
        `projected record rejected session=${sessionId} position=${position}`,
      );
      throw new SessionTranscriptSnapshotUnavailableError(sessionId);
    }
    // The projection is already the whole record, so the segment carries no
    // offset to read from; its length is what the page byte budget measures.
    const entry = newIndexEntry(record, sessionId, [
      {
        offset: 0,
        length: Buffer.byteLength(JSON.stringify(record), 'utf8'),
        sequence: position,
        fragmentIndex: 0,
      },
    ]);
    const existing = byUuid.get(record.uuid);
    byUuid.set(record.uuid, entry);
    projectedRecords.set(record.uuid, record);
    appendSparseBranchPointRecord(branchPointRecords, record, existing);
    if (entry.type === 'system' && entry.subtype === 'goal_state') {
      goalStatePositions.push(position);
    }
  }
  const navigationTurns = managedNavigationTurns(records);
  for (const [ordinal, turn] of navigationTurns.entries()) {
    const entry = byUuid.get(turn.turnId);
    if (entry) {
      entry.navigationOrdinal = ordinal;
    }
  }
  const replayUuids = records.map((record) => record.uuid);
  return {
    ...index,
    runtimeUuids: replayUuids,
    replayUuids,
    navigationTurns,
    goalStatePositions,
    // The committed prefix is contiguous by construction, so a projected page
    // never reports a hole the way a broken physical chain does.
    gaps: [],
    byUuid,
    branchPointsByAssistantUuid: resolveBranchPointsForReplayChain(
      replayUuids,
      byUuid,
      branchPointRecords,
    ),
    projectedRecords,
  };
}

interface PromptTimeResolution {
  snapshot: LastUserPromptSnapshot;
  leafUuid?: string;
  anchorLeafUuid?: string;
  prefixSha256?: string;
  prefixChunkDigest?: SessionPromptTimeChunkDigest;
  prefixUuidBloom?: SessionPromptTimeUuidBloom;
  managed?: boolean;
  shouldPersistSidecar: boolean;
}

const MAX_PROMPT_TAIL_EXTENSION_RECORDS = 10_000;

function promptTimeFromProjectedRecords(
  records: readonly ChatRecord[],
  sessionId: string,
): string | undefined {
  // projectManagedSessionRecords already validates every record via
  // validateTranscriptRecord; verify session ownership and scan backwards with
  // last-wins UUID semantics without allocating an index-sized Map.
  for (const [position, record] of records.entries()) {
    if (record.sessionId !== sessionId) {
      debugLogger.warn(
        `projected prompt-time record rejected session=${sessionId} position=${position}`,
      );
      throw new SessionTranscriptSnapshotUnavailableError(sessionId);
    }
  }
  const seen = new Set<string>();
  for (let position = records.length - 1; position >= 0; position--) {
    const record = records[position]!;
    if (seen.has(record.uuid)) continue;
    seen.add(record.uuid);
    const ts = userPromptTimestamp(record);
    if (ts !== undefined) return ts;
  }
  return undefined;
}

export interface SessionTranscriptReaderOptions {
  allowPersistedIndexCache?: boolean;
}

export class SessionTranscriptReader {
  private readonly storage: Storage;
  private readonly allowPersistedIndexCache: boolean;

  constructor(
    private readonly workspaceCwd: string,
    private readonly cursorCodec?: SessionTranscriptCursorCodec,
    runtimeBaseDir?: string,
    options?: SessionTranscriptReaderOptions,
  ) {
    this.storage = new Storage(workspaceCwd, runtimeBaseDir);
    this.allowPersistedIndexCache = options?.allowPersistedIndexCache !== false;
  }

  getSessionFilePath(
    sessionId: string,
    archiveState: 'active' | 'archived' = 'active',
  ): string {
    if (!SESSION_TRANSCRIPT_SESSION_ID_PATTERN.test(sessionId)) {
      debugLogger.debug(`invalid session id for transcript read: ${sessionId}`);
      throw makeSessionTranscriptNotFoundError(sessionId);
    }
    return harnessReader.resolveReaderSessionFilePath(
      this.storage,
      sessionId,
      archiveState,
    );
  }

  private async readManagedPromptTime(
    sessionId: string,
    filePath: string,
    snapshotSize: number,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    signal?.throwIfAborted();
    let projection: Awaited<
      ReturnType<typeof readManagedSessionRecordsAndTitle>
    >;
    try {
      projection = await readManagedSessionRecordsAndTitle({
        transcriptPath: filePath,
        runtimeBaseDir: this.storage.getRuntimeBaseDir(),
        sessionKey: localManagedSessionKey(
          this.storage.getProjectRoot(),
          sessionId,
        ),
        maxBytes: snapshotSize,
        maxBodyBytes: getMaxAllReplayBytes(),
        ...(signal !== undefined ? { signal } : {}),
      });
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (error instanceof ManagedSessionProjectionLimitError) {
        throw new SessionTranscriptTooLargeError(
          sessionId,
          snapshotSize,
          error.maxBytes,
          {
            dimension: 'replay',
            measuredBytes: error.measuredBytes,
          },
        );
      }
      if (error instanceof ManagedSessionRecordError) {
        throw new SessionTranscriptSnapshotUnavailableError(sessionId);
      }
      throw error;
    }
    signal?.throwIfAborted();
    return promptTimeFromProjectedRecords(projection.records, sessionId);
  }

  private async tryTailExtendPromptTime(params: {
    sessionId: string;
    filePath: string;
    fileIdentity: SessionTranscriptFileIdentity;
    snapshotSize: number;
    lastUpdated: string;
    sidecar: {
      snapshotSize: number;
      lastUserPromptAt: string | null;
      leafUuid: string;
      anchorLeafUuid?: string;
      firstRecordOwner: { sessionId: string; cwd: string };
      prefixSha256?: string;
      prefixChunkDigest?: SessionPromptTimeChunkDigest;
      prefixUuidBloom?: SessionPromptTimeUuidBloom;
    };
    signal: AbortSignal;
  }): Promise<PromptTimeResolution | undefined> {
    const {
      sessionId,
      filePath,
      fileIdentity,
      snapshotSize,
      lastUpdated,
      sidecar,
      signal,
    } = params;
    // Require both a prefix UUID Bloom filter (zero false negatives against
    // duplicate UUIDs) and a prefix integrity digest (SHA-256 or chunk digest).
    const bloom = sidecar.prefixUuidBloom
      ? decodePromptUuidBloom(sidecar.prefixUuidBloom)
      : undefined;
    if (!bloom || (!sidecar.prefixSha256 && !sidecar.prefixChunkDigest)) {
      return undefined;
    }
    let linear = true;
    let hasManagedHeader = false;
    let sessionIdMismatch = false;
    // Accept both legacy-chained metadata records (next record chains off the
    // title/source UUID) and sibling re-anchors (next record chains off the
    // preceding conversation tail) as linear continuations.
    let baseLeafUuid = sidecar.leafUuid;
    let anchorLeafUuid = sidecar.anchorLeafUuid;
    let allowedParents = new Set<string>(
      anchorLeafUuid !== undefined
        ? [baseLeafUuid, anchorLeafUuid]
        : [baseLeafUuid],
    );
    let latestPrompt = sidecar.lastUserPromptAt ?? undefined;
    let tailConversationRecords = 0;
    let tailChunks: Buffer[] | undefined = [];
    let tailBufferedBytes = 0;
    let nextPrefixSha256: string | undefined;
    let nextPrefixChunkDigest: SessionPromptTimeChunkDigest | undefined;
    let nextWarmPrefixState: WarmPromptPrefixState | undefined;

    const releaseBuild = await transcriptBuildSemaphore.acquire(signal);
    try {
      signal.throwIfAborted();
      if (
        !(await verifyByteIsNewline(filePath, sidecar.snapshotSize - 1, signal))
      ) {
        return undefined;
      }
      await forEachLineInSnapshot(
        filePath,
        snapshotSize,
        sessionId,
        (line) => {
          if (!linear) return false;
          const text = line.toString('utf8').trim();
          if (text.length === 0) return;
          const parsed = jsonl.parseLineTolerantWithIntegrity<unknown>(
            text,
            filePath,
          );
          for (const value of parsed.records) {
            const envelope = parsePromptScanEnvelope(value);
            if (!envelope) continue;
            if (envelope.sessionId !== sessionId) {
              sessionIdMismatch = true;
            }
            if (envelope.subtype === MANAGED_SESSION_HEADER_SUBTYPE) {
              hasManagedHeader = true;
              linear = false;
              return false;
            }
            if (promptUuidBloomMayContain(bloom, envelope.uuid)) {
              linear = false;
              return false;
            }
            if (!isTranscriptConversationRecord(envelope)) {
              addPromptUuidToBloom(bloom, envelope.uuid);
              continue;
            }
            if (isMetadataReanchorRecord(envelope)) {
              if (
                envelope.parentUuid === null ||
                !allowedParents.has(envelope.parentUuid)
              ) {
                linear = false;
                return false;
              }
              addPromptUuidToBloom(bloom, envelope.uuid);
              allowedParents.add(envelope.uuid);
              anchorLeafUuid = envelope.uuid;
              continue;
            }
            const maxTailRecords =
              maxPromptTailRecordsForTest ?? MAX_PROMPT_TAIL_EXTENSION_RECORDS;
            if (
              tailConversationRecords >= maxTailRecords ||
              envelope.parentUuid === null ||
              !allowedParents.has(envelope.parentUuid)
            ) {
              linear = false;
              return false;
            }
            addPromptUuidToBloom(bloom, envelope.uuid);
            tailConversationRecords += 1;
            baseLeafUuid = envelope.uuid;
            anchorLeafUuid = undefined;
            allowedParents = new Set([envelope.uuid]);
            if (envelope.lastUserPromptAt !== undefined) {
              latestPrompt = envelope.lastUserPromptAt;
            }
          }
          return true;
        },
        {
          startOffset: sidecar.snapshotSize,
          signal,
          onRawChunk: (chunk) => {
            if (!tailChunks || chunk.length === 0) return;
            tailBufferedBytes += chunk.length;
            if (tailBufferedBytes > MAX_TAIL_HASH_BUFFER_BYTES) {
              tailChunks = undefined;
              return;
            }
            tailChunks.push(Buffer.from(chunk));
          },
        },
      );
      if (!linear || hasManagedHeader) {
        return undefined;
      }
      if (sessionIdMismatch) {
        throw new SessionTranscriptSnapshotUnavailableError(sessionId);
      }
      // Verify the entire prefix digest only after the tail passed linear and
      // Bloom checks, so early-invalidating rewinds never spend I/O hashing
      // the prefix.
      const hashScheduler = new CooperativeReadScheduler();
      const verified = await verifyAndExtendPromptPrefix({
        filePath,
        fileIdentity,
        prefixSize: sidecar.snapshotSize,
        snapshotSize,
        expectedSha256: sidecar.prefixSha256,
        expectedChunkDigest: sidecar.prefixChunkDigest,
        tailChunks,
        tailBufferedBytes,
        signal,
        afterHashUnit: hashScheduler.afterUnit.bind(hashScheduler),
      });
      if (!verified.matched) return undefined;
      nextPrefixSha256 = verified.nextPrefixSha256;
      nextPrefixChunkDigest = verified.nextPrefixChunkDigest;
      nextWarmPrefixState = verified.nextWarmState;
    } catch (error) {
      if (isFileMissingError(error)) {
        throw new SessionTranscriptSnapshotUnavailableError(sessionId);
      }
      throw error;
    } finally {
      releaseBuild();
    }

    promptTimeScanModeHookForTest?.({
      filePath,
      mode: 'sidecar_tail',
      startOffset: sidecar.snapshotSize,
      snapshotSize,
    });
    await indexBuildCompleteHookForTest?.(filePath);
    if (
      !(await hasSnapshotSignature(
        filePath,
        fileIdentity,
        snapshotSize,
        lastUpdated,
        true,
      ))
    ) {
      throw new SessionTranscriptSnapshotUnavailableError(sessionId);
    }
    if (nextWarmPrefixState) {
      rememberWarmPromptPrefixState(filePath, nextWarmPrefixState);
    }
    const nextBloom = encodePromptUuidBloom(bloom);
    return {
      snapshot: {
        lastUserPromptAt: latestPrompt,
        firstRecordOwner: sidecar.firstRecordOwner,
      },
      leafUuid: baseLeafUuid,
      ...(anchorLeafUuid !== undefined ? { anchorLeafUuid } : {}),
      ...(nextPrefixSha256 !== undefined
        ? { prefixSha256: nextPrefixSha256 }
        : {}),
      ...(nextPrefixChunkDigest !== undefined
        ? { prefixChunkDigest: nextPrefixChunkDigest }
        : {}),
      ...(nextBloom !== undefined ? { prefixUuidBloom: nextBloom } : {}),
      managed: false,
      shouldPersistSidecar: true,
    };
  }

  private async scanLastUserPromptAt(params: {
    sessionId: string;
    filePath: string;
    fileIdentity: SessionTranscriptFileIdentity;
    snapshotSize: number;
    lastUpdated: string;
    signal: AbortSignal;
  }): Promise<PromptTimeResolution> {
    const {
      sessionId,
      filePath,
      fileIdentity,
      snapshotSize,
      lastUpdated,
      signal,
    } = params;
    const {
      buildHeapUsedStart,
      maxIndexEstimateBytes,
      maxHeapGrowthBytes,
      maxIndexBuildBytes,
      transientHeapPressure,
    } = computeIndexHeapBudgets();
    const maxLineBytes = getSessionTranscriptMaxLineBytes();

    let leafUuid: string | undefined;
    let anchorLeafUuid: string | undefined;
    let firstRecordOwner: Pick<ChatRecord, 'sessionId' | 'cwd'> | undefined;
    let hasManagedHeader = false;
    let timestamp: string | undefined;
    let prefixSha256: string | undefined;
    let prefixChunkDigest: SessionPromptTimeChunkDigest | undefined;
    let prefixUuidBloom: SessionPromptTimeUuidBloom | undefined;

    const releaseBuild = await transcriptBuildSemaphore.acquire(signal);
    try {
      signal.throwIfAborted();
      const rustResult = await tryScanPromptTimeWithRust({
        filePath,
        expectedSessionId: sessionId,
        snapshotSize,
        dev: fileIdentity.dev,
        ino: fileIdentity.ino,
        lastUpdated,
        maxLineBytes,
        maxIndexBuildBytes,
        signal,
      });
      signal.throwIfAborted();
      if (rustResult) {
        if (rustResult.status === 'line_too_large') {
          throw new SessionTranscriptPageTooLargeError(
            sessionId,
            rustResult.measuredBytes,
            maxLineBytes,
          );
        }
        if (rustResult.status === 'index_too_large') {
          const retryable =
            transientHeapPressure &&
            rustResult.measuredBytes <= maxIndexEstimateBytes;
          throw new SessionTranscriptTooLargeError(
            sessionId,
            snapshotSize,
            maxIndexBuildBytes,
            {
              dimension: 'index',
              measuredBytes: rustResult.measuredBytes,
              ...(retryable ? { retryable: true } : {}),
            },
          );
        }
        if (rustResult.status === 'session_mismatch') {
          throw new SessionTranscriptSnapshotUnavailableError(sessionId);
        }
        if (rustResult.status === 'empty') {
          throw new EmptySessionTranscriptError(sessionId);
        }
        readStreamBytesHookForTest?.({
          filePath,
          startOffset: 0,
          bytesRead: snapshotSize,
        });
        if (rustResult.status === 'managed') {
          hasManagedHeader = true;
          leafUuid = rustResult.leafUuid;
          firstRecordOwner = rustResult.firstRecordOwner;
          signal.throwIfAborted();
          timestamp = await this.readManagedPromptTime(
            sessionId,
            filePath,
            snapshotSize,
            signal,
          );
        } else if (rustResult.status === 'ok') {
          timestamp = rustResult.lastUserPromptAt;
          leafUuid = rustResult.leafUuid;
          anchorLeafUuid = rustResult.anchorLeafUuid;
          firstRecordOwner = rustResult.firstRecordOwner;
          prefixSha256 = rustResult.prefixSha256;
          prefixUuidBloom = rustResult.prefixUuidBloom;
        }
      } else {
        let estimatedBytes =
          INDEX_ENTRY_BASE_BYTES +
          INDEX_CONTAINER_BASE_BYTES * 2 +
          estimateStringBytes(filePath);
        const nodes = new Map<string, PromptScanNode>();
        let recordCount = 0;
        let sessionIdMismatch = false;
        const prefixHash = crypto.createHash('sha256');
        const prefixChunkHasher = shouldEmitPromptChunkDigest(snapshotSize)
          ? OpenSslPrefixChunkHasher.create()
          : undefined;
        try {
          await forEachLineInSnapshot(
            filePath,
            snapshotSize,
            sessionId,
            (line) => {
              const text = line.toString('utf8').trim();
              if (text.length === 0) return;
              const parsed = jsonl.parseLineTolerantWithIntegrity<unknown>(
                text,
                filePath,
              );
              for (const value of parsed.records) {
                const envelope = parsePromptScanEnvelope(value);
                if (!envelope) continue;
                recordCount += 1;
                if (firstRecordOwner === undefined) {
                  firstRecordOwner = {
                    sessionId: envelope.sessionId,
                    cwd: envelope.cwd as string,
                  };
                }
                if (envelope.sessionId !== sessionId) {
                  sessionIdMismatch = true;
                }
                if (envelope.subtype === MANAGED_SESSION_HEADER_SUBTYPE) {
                  hasManagedHeader = true;
                }
                const conversation = isTranscriptConversationRecord(envelope);
                const metadataReanchor = isMetadataReanchorRecord(envelope);
                if (conversation) {
                  leafUuid = envelope.uuid;
                }
                if (!nodes.has(envelope.uuid)) {
                  const node: PromptScanNode = {
                    parentUuid: envelope.parentUuid,
                    conversation,
                    ...(metadataReanchor ? { metadataReanchor: true } : {}),
                    ...(envelope.lastUserPromptAt !== undefined
                      ? { lastUserPromptAt: envelope.lastUserPromptAt }
                      : {}),
                  };
                  nodes.set(envelope.uuid, node);
                  estimatedBytes += estimatePromptScanNodeBytes(
                    envelope.uuid,
                    node,
                  );
                }
                if (estimatedBytes > maxIndexBuildBytes) {
                  const retryable =
                    transientHeapPressure &&
                    estimatedBytes <= maxIndexEstimateBytes;
                  throw new SessionTranscriptTooLargeError(
                    sessionId,
                    snapshotSize,
                    maxIndexBuildBytes,
                    {
                      dimension: 'index',
                      measuredBytes: estimatedBytes,
                      ...(retryable ? { retryable: true } : {}),
                    },
                  );
                }
                if ((recordCount & 1023) === 1) {
                  const heapGrowth =
                    process.memoryUsage().heapUsed - buildHeapUsedStart;
                  if (heapGrowth > maxHeapGrowthBytes) {
                    throw new SessionTranscriptTooLargeError(
                      sessionId,
                      snapshotSize,
                      maxHeapGrowthBytes,
                      {
                        dimension: 'index',
                        measuredBytes: heapGrowth,
                        retryable: true,
                      },
                    );
                  }
                }
              }
            },
            {
              signal,
              onRawChunk: (chunk) => {
                if (chunk.length > 0) {
                  prefixHash.update(chunk);
                  prefixChunkHasher?.update(chunk);
                }
              },
            },
          );
        } catch (error) {
          if (isFileMissingError(error)) {
            throw new SessionTranscriptSnapshotUnavailableError(sessionId);
          }
          throw error;
        }

        if (sessionIdMismatch) {
          throw new SessionTranscriptSnapshotUnavailableError(sessionId);
        }
        if (!leafUuid || !firstRecordOwner) {
          throw new EmptySessionTranscriptError(sessionId);
        }

        if (hasManagedHeader) {
          signal.throwIfAborted();
          timestamp = await this.readManagedPromptTime(
            sessionId,
            filePath,
            snapshotSize,
            signal,
          );
        } else {
          const finalized = finalizePromptScanActiveChain(nodes, leafUuid);
          timestamp = finalized.timestamp;
          leafUuid = finalized.leafUuid;
          anchorLeafUuid = finalized.anchorLeafUuid;
          prefixUuidBloom = finalized.prefixUuidBloom;
          prefixSha256 = prefixHash.digest('hex');
          prefixChunkDigest = prefixChunkHasher?.toSerializedDigest();
        }

        const finalHeapGrowth =
          process.memoryUsage().heapUsed - buildHeapUsedStart;
        if (finalHeapGrowth > maxHeapGrowthBytes) {
          throw new SessionTranscriptTooLargeError(
            sessionId,
            snapshotSize,
            maxHeapGrowthBytes,
            {
              dimension: 'index',
              measuredBytes: finalHeapGrowth,
              retryable: true,
            },
          );
        }
      }
    } finally {
      releaseBuild();
    }

    promptTimeScanModeHookForTest?.({
      filePath,
      mode: hasManagedHeader ? 'managed_scan' : 'lightweight_scan',
      startOffset: 0,
      snapshotSize,
    });
    await indexBuildCompleteHookForTest?.(filePath);
    if (
      !(await hasSnapshotSignature(
        filePath,
        fileIdentity,
        snapshotSize,
        lastUpdated,
        true,
      ))
    ) {
      throw new SessionTranscriptSnapshotUnavailableError(sessionId);
    }
    return {
      snapshot: {
        lastUserPromptAt: timestamp,
        firstRecordOwner: firstRecordOwner!,
      },
      leafUuid: leafUuid!,
      ...(anchorLeafUuid !== undefined ? { anchorLeafUuid } : {}),
      ...(prefixSha256 !== undefined ? { prefixSha256 } : {}),
      ...(prefixChunkDigest !== undefined ? { prefixChunkDigest } : {}),
      ...(prefixUuidBloom !== undefined ? { prefixUuidBloom } : {}),
      managed: hasManagedHeader,
      shouldPersistSidecar: true,
    };
  }

  private async resolvePromptTimeCold(params: {
    sessionId: string;
    filePath: string;
    fileIdentity: SessionTranscriptFileIdentity;
    snapshotSize: number;
    lastUpdated: string;
    signal: AbortSignal;
  }): Promise<PromptTimeResolution> {
    const {
      sessionId,
      filePath,
      fileIdentity,
      snapshotSize,
      lastUpdated,
      signal,
    } = params;
    signal.throwIfAborted();

    const harnessPromptTime =
      await harnessReader.tryResolveHarnessPromptTimeCold(
        params,
        SESSION_TRANSCRIPT_MAX_PROMPT_TIME_BYTES,
        hasSnapshotSignature,
      );
    if (harnessPromptTime) return harnessPromptTime;

    // Reuse an already warm exact-match dense index before touching disk.
    const indexKey = makeCacheKey(
      filePath,
      fileIdentity,
      snapshotSize,
      lastUpdated,
    );
    const cachedIndexEntry = indexCache.get(indexKey);
    if (cachedIndexEntry?.value && cachedIndexEntry.expiresAt > Date.now()) {
      const index = cachedIndexEntry.value;
      const [firstRecord] = await readAggregatedRecords(index, [
        index.firstRecordUuid,
      ]);
      signal.throwIfAborted();
      if (!firstRecord) {
        throw new SessionTranscriptSnapshotUnavailableError(sessionId);
      }
      const managed = indexHasManagedHeader(index);
      const timestamp = managed
        ? promptTimeFromProjectedRecords(
            await this.readManagedRecords(
              sessionId,
              index,
              { signal },
              getMaxAllReplayBytes(),
            ),
            sessionId,
          )
        : lastUserPromptFromIndex(index);
      signal.throwIfAborted();
      if (
        !(await hasSnapshotSignature(
          filePath,
          fileIdentity,
          snapshotSize,
          lastUpdated,
          true,
        ))
      ) {
        throw new SessionTranscriptSnapshotUnavailableError(sessionId);
      }
      const indexIncrementalState = incrementalIndexStates.get(index);
      const resolvedPrefixSha256 =
        !managed && indexIncrementalState
          ? indexIncrementalState.prefixSha256
          : '';
      const prefixSha256 =
        resolvedPrefixSha256.length === PREFIX_SHA256_HEX_LENGTH
          ? resolvedPrefixSha256
          : undefined;
      const prefixChunkDigest = resolvePromptChunkDigestFromIndexState({
        filePath,
        fileIdentity,
        snapshotSize,
        managed,
        prefixSha256,
        linearMidstate: indexIncrementalState?.linearMidstate,
        chunkState: indexIncrementalState?.chunkState,
        chunkDigest: indexIncrementalState?.chunkDigest,
      });
      const prefixUuidBloom = managed
        ? undefined
        : buildPromptUuidBloom(index.byUuid.keys(), index.byUuid.size);
      const resolvedLeaf = managed
        ? { leafUuid: index.leafUuid }
        : resolveSidecarLeaf(index.leafUuid, (uuid) => {
            const entry = index.byUuid.get(uuid);
            return entry
              ? {
                  parentUuid: entry.parentUuid,
                  conversation: isTranscriptConversationRecord(entry),
                  metadataReanchor: isMetadataReanchorRecord(entry),
                }
              : undefined;
          });
      promptTimeScanModeHookForTest?.({
        filePath,
        mode: 'index_cache',
        startOffset: snapshotSize,
        snapshotSize,
      });
      return {
        snapshot: {
          lastUserPromptAt: timestamp,
          firstRecordOwner: {
            sessionId: firstRecord.sessionId,
            cwd: firstRecord.cwd,
          },
        },
        leafUuid: resolvedLeaf.leafUuid,
        ...(resolvedLeaf.anchorLeafUuid !== undefined
          ? { anchorLeafUuid: resolvedLeaf.anchorLeafUuid }
          : {}),
        ...(prefixSha256 !== undefined ? { prefixSha256 } : {}),
        ...(prefixChunkDigest !== undefined ? { prefixChunkDigest } : {}),
        ...(prefixUuidBloom !== undefined ? { prefixUuidBloom } : {}),
        managed,
        shouldPersistSidecar:
          managed ||
          !indexIncrementalState ||
          prefixSha256 !== undefined ||
          prefixChunkDigest !== undefined,
      };
    }

    const sidecarPath = sessionPromptTimeSidecarPath(
      path.dirname(filePath),
      sessionId,
    );
    const sidecar = await readSessionPromptTimeSidecarAsync(sidecarPath, {
      signal,
    });
    if (sidecar && sameFileIdentity(sidecar.fileIdentity, fileIdentity)) {
      if (
        snapshotSize === sidecar.snapshotSize &&
        lastUpdated === sidecar.lastUpdated
      ) {
        promptTimeScanModeHookForTest?.({
          filePath,
          mode: 'sidecar_exact',
          startOffset: snapshotSize,
          snapshotSize,
        });
        return {
          snapshot: {
            lastUserPromptAt: sidecar.lastUserPromptAt ?? undefined,
            firstRecordOwner: sidecar.firstRecordOwner,
          },
          leafUuid: sidecar.leafUuid,
          managed: sidecar.managed ?? false,
          shouldPersistSidecar: false,
        };
      }
      if (
        fileIdentity.ino !== 0 &&
        snapshotSize > sidecar.snapshotSize &&
        !sidecar.managed
      ) {
        const extended = await this.tryTailExtendPromptTime({
          sessionId,
          filePath,
          fileIdentity,
          snapshotSize,
          lastUpdated,
          sidecar,
          signal,
        });
        if (extended) return extended;
      }
    }

    return this.scanLastUserPromptAt({
      sessionId,
      filePath,
      fileIdentity,
      snapshotSize,
      lastUpdated,
      signal,
    });
  }

  private async maybePersistPromptTimeSidecar(
    entry: LastUserPromptCacheEntry,
    filePath: string,
    sessionId: string,
    key: string,
    readOptions: LastUserPromptReadOptions,
  ): Promise<void> {
    if (readOptions.allowSidecarWrite === false) return;
    const pending = entry.pendingSidecar;
    if (!pending) return;
    if (promptTimeScope(filePath, this.workspaceCwd).get(key) !== entry) return;
    const ownerMatches = readOptions.validateFirstRecord
      ? await readOptions.validateFirstRecord(pending.firstRecordOwner)
      : pending.firstRecordOwner.sessionId.toLowerCase() ===
          sessionId.toLowerCase() &&
        pending.firstRecordOwner.cwd === this.workspaceCwd;
    if (!ownerMatches) return;
    const sidecarPath = sessionPromptTimeSidecarPath(
      path.dirname(filePath),
      sessionId,
    );
    if (promptTimeScope(filePath, this.workspaceCwd).get(key) !== entry) return;
    if (entry.pendingSidecar !== pending) return;
    entry.pendingSidecar = undefined;
    const outcome = await writeSessionPromptTimeSidecarIfFreshAsync(
      sidecarPath,
      filePath,
      pending,
    );
    if (outcome === 'failed') {
      debugLogger.debug(
        `prompt-time sidecar write skipped session=${sessionId} path=${sidecarPath}`,
      );
    }
  }

  getPromptTimeScanLimits(): PromptTimeScanLimits {
    return {
      maxLineBytes: getSessionTranscriptMaxLineBytes(),
      maxIndexBuildBytes: computeIndexHeapBudgets().maxIndexBuildBytes,
    };
  }

  async resolveColdPromptTimeScanCandidate(
    sessionId: string,
    archiveState: 'active' | 'archived' = 'active',
    options: { preferCache?: boolean; signal?: AbortSignal } = {},
  ): Promise<PrefetchedPromptTimeIdentity | undefined> {
    options.signal?.throwIfAborted();
    const filePath = this.getSessionFilePath(sessionId, archiveState);
    const key = JSON.stringify([filePath, this.workspaceCwd]);
    if (options.preferCache) {
      const warm = promptTimeScope(filePath, this.workspaceCwd).get(key);
      if (warm && !warm.task?.aborted()) return undefined;
    }
    const stats = await fsp.stat(filePath).catch(() => undefined);
    options.signal?.throwIfAborted();
    if (
      !stats ||
      stats.size <= 0 ||
      stats.size > SESSION_TRANSCRIPT_MAX_PROMPT_TIME_BYTES
    ) {
      return undefined;
    }
    if (await harnessReader.isHarnessFile(filePath, options.signal)) {
      return undefined;
    }
    const fileIdentity = fileIdentityFromStats(stats);
    if (process.platform !== 'win32' && fileIdentity.ino <= 0) return undefined;
    const lastUpdated = new Date(stats.mtimeMs).toISOString();
    const cached = promptTimeScope(filePath, this.workspaceCwd).get(key);
    if (
      cached &&
      !cached.task?.aborted() &&
      ((fileIdentity.ino === 0 &&
        cached.fileIdentity.ino === 0 &&
        (stats.size !== cached.size || lastUpdated !== cached.lastUpdated)) ||
        (sameFileIdentity(cached.fileIdentity, fileIdentity) &&
          stats.size >= cached.size &&
          (stats.size !== cached.size || lastUpdated === cached.lastUpdated)))
    ) {
      return undefined;
    }
    const indexKey = makeCacheKey(
      filePath,
      fileIdentity,
      stats.size,
      lastUpdated,
    );
    const cachedIndexEntry = indexCache.get(indexKey);
    if (cachedIndexEntry?.value && cachedIndexEntry.expiresAt > Date.now()) {
      return undefined;
    }
    const sidecar = await readSessionPromptTimeSidecarAsync(
      sessionPromptTimeSidecarPath(path.dirname(filePath), sessionId),
      { signal: options.signal },
    );
    if (
      isPromptTimeSidecarEligibleForFastPath(
        sidecar,
        fileIdentity,
        stats.size,
        lastUpdated,
      )
    ) {
      return undefined;
    }
    return {
      filePath,
      expectedSessionId: sessionId,
      size: stats.size,
      dev: fileIdentity.dev,
      ino: fileIdentity.ino,
      lastUpdated,
    };
  }

  async getLastUserPromptAt(
    sessionId: string,
    archiveState: 'active' | 'archived' = 'active',
    readOptions: LastUserPromptReadOptions = {},
  ): Promise<string | undefined> {
    readOptions.signal?.throwIfAborted();
    const filePath = this.getSessionFilePath(sessionId, archiveState);
    let lastUserPromptCache = promptTimeScope(filePath, this.workspaceCwd);
    const key = JSON.stringify([filePath, this.workspaceCwd]);
    const warm = readOptions.preferCache
      ? lastUserPromptCache.get(key)
      : undefined;
    if (warm && !warm.task?.aborted()) {
      let snapshot = warm.task
        ? await warm.task.attach(readOptions.signal)
        : await warm.snapshot;
      let activeEntry = warm;
      const current = promptTimeScope(filePath, this.workspaceCwd).get(key);
      if (current && current !== warm && !current.task?.aborted()) {
        activeEntry = current;
        snapshot = current.task
          ? await current.task.attach(readOptions.signal)
          : await current.snapshot;
      }
      await this.maybePersistPromptTimeSidecar(
        activeEntry,
        filePath,
        sessionId,
        key,
        readOptions,
      );
      return readOptions.validateFirstRecord &&
        (!snapshot.firstRecordOwner ||
          !(await readOptions.validateFirstRecord(snapshot.firstRecordOwner)))
        ? undefined
        : snapshot.lastUserPromptAt;
    }
    const stats = await fsp.stat(filePath);
    readOptions.signal?.throwIfAborted();
    lastUserPromptCache = promptTimeScope(filePath, this.workspaceCwd);
    const fileIdentity = fileIdentityFromStats(stats);
    const lastUpdated = new Date(stats.mtimeMs).toISOString();
    const cached = lastUserPromptCache.get(key);
    if (
      cached &&
      !cached.task?.aborted() &&
      fileIdentity.ino === 0 &&
      cached.fileIdentity.ino === 0 &&
      (stats.size !== cached.size || lastUpdated !== cached.lastUpdated)
    )
      return undefined;
    if (
      cached &&
      !cached.task?.aborted() &&
      sameFileIdentity(cached.fileIdentity, fileIdentity) &&
      stats.size >= cached.size &&
      (stats.size !== cached.size || lastUpdated === cached.lastUpdated)
    ) {
      lastUserPromptCache.delete(key);
      lastUserPromptCache.set(key, cached);
      let snapshot = cached.task
        ? await cached.task.attach(readOptions.signal)
        : await cached.snapshot;
      let activeEntry = cached;
      const current = promptTimeScope(filePath, this.workspaceCwd).get(key);
      if (current && current !== cached && !current.task?.aborted()) {
        activeEntry = current;
        snapshot = current.task
          ? await current.task.attach(readOptions.signal)
          : await current.snapshot;
      }
      cached.size = stats.size;
      cached.lastUpdated = lastUpdated;
      await this.maybePersistPromptTimeSidecar(
        activeEntry,
        filePath,
        sessionId,
        key,
        readOptions,
      );
      return readOptions.validateFirstRecord &&
        (!snapshot.firstRecordOwner ||
          !(await readOptions.validateFirstRecord(snapshot.firstRecordOwner)))
        ? undefined
        : snapshot.lastUserPromptAt;
    }
    // Preserve the base O(1) behavior of session-list enrichment on very
    // large transcripts. Restore/paging reads use the expanded limit below;
    // prompt timestamps are optional metadata, not worth an entire index scan.
    if (stats.size > SESSION_TRANSCRIPT_MAX_PROMPT_TIME_BYTES) return undefined;

    const owner: { entry?: LastUserPromptCacheEntry } = {};
    const clearIfOwned = () => {
      if (!owner.entry) return;
      const currentScope = promptTimeScope(filePath, this.workspaceCwd);
      if (currentScope.get(key) === owner.entry) currentScope.delete(key);
    };
    const task = createSharedAbortableTask<LastUserPromptSnapshot>(
      async (taskSignal) => {
        try {
          let resolved: PromptTimeResolution;
          try {
            resolved = await this.resolvePromptTimeCold({
              sessionId,
              filePath,
              fileIdentity,
              snapshotSize: stats.size,
              lastUpdated,
              signal: taskSignal,
            });
          } catch (error) {
            if (taskSignal.aborted) throw error;
            if (
              error instanceof SessionTranscriptTooLargeError &&
              error.retryable === true
            ) {
              // Memory available to this process may change. Do not retain a
              // missing prompt timestamp until the session file is rewritten.
              throw error;
            }
            if (
              (error instanceof EmptySessionTranscriptError ||
                error instanceof SessionTranscriptTooLargeError ||
                error instanceof SessionTranscriptPageTooLargeError) &&
              (await hasSnapshotSignature(
                filePath,
                fileIdentity,
                stats.size,
                lastUpdated,
                true,
              ))
            ) {
              return {};
            }
            throw error;
          }

          if (
            owner.entry &&
            resolved.shouldPersistSidecar &&
            resolved.leafUuid &&
            resolved.snapshot.firstRecordOwner &&
            promptTimeScope(filePath, this.workspaceCwd).get(key) ===
              owner.entry
          ) {
            owner.entry.pendingSidecar = {
              fileIdentity,
              snapshotSize: stats.size,
              lastUpdated,
              lastUserPromptAt: resolved.snapshot.lastUserPromptAt ?? null,
              leafUuid: resolved.leafUuid,
              ...(resolved.anchorLeafUuid !== undefined
                ? { anchorLeafUuid: resolved.anchorLeafUuid }
                : {}),
              firstRecordOwner: resolved.snapshot.firstRecordOwner,
              ...(resolved.prefixSha256 !== undefined
                ? { prefixSha256: resolved.prefixSha256 }
                : {}),
              ...(resolved.prefixChunkDigest !== undefined
                ? { prefixChunkDigest: resolved.prefixChunkDigest }
                : {}),
              ...(resolved.prefixUuidBloom !== undefined
                ? { prefixUuidBloom: resolved.prefixUuidBloom }
                : {}),
              ...(resolved.managed ? { managed: true } : {}),
            };
            await this.maybePersistPromptTimeSidecar(
              owner.entry,
              filePath,
              sessionId,
              key,
              readOptions,
            );
          }

          return resolved.snapshot;
        } catch (error) {
          clearIfOwned();
          throw error;
        }
      },
      clearIfOwned,
    );
    const entry: LastUserPromptCacheEntry = {
      fileIdentity,
      size: stats.size,
      lastUpdated,
      snapshot: task.promise,
      task,
    };
    owner.entry = entry;
    lastUserPromptCache.set(key, entry);
    trimPromptTimeScopes();
    let snapshot = await task.attach(readOptions.signal);
    const current = promptTimeScope(filePath, this.workspaceCwd).get(key);
    if (current && current !== entry && !current.task?.aborted()) {
      snapshot = current.task
        ? await current.task.attach(readOptions.signal)
        : await current.snapshot;
    }
    return readOptions.validateFirstRecord &&
      (!snapshot.firstRecordOwner ||
        !(await readOptions.validateFirstRecord(snapshot.firstRecordOwner)))
      ? undefined
      : snapshot.lastUserPromptAt;
  }

  invalidateLastUserPromptAt(sessionId: string): void {
    for (const state of ['active', 'archived'] as const) {
      const filePath = this.getSessionFilePath(sessionId, state);
      const key = JSON.stringify([filePath, this.workspaceCwd]);
      lastUserPromptUpdates.delete(key);
      promptTimeScope(filePath, this.workspaceCwd).delete(key);
    }
  }

  async setLastUserPromptAt(
    sessionId: string,
    timestamp: string | undefined,
  ): Promise<void> {
    const filePath = this.getSessionFilePath(sessionId);
    let lastUserPromptCache = promptTimeScope(filePath, this.workspaceCwd);
    const key = JSON.stringify([filePath, this.workspaceCwd]);
    if (timestamp === undefined) {
      this.invalidateLastUserPromptAt(sessionId);
      return;
    }
    const update = {};
    lastUserPromptUpdates.set(key, update);
    try {
      const stats = await fsp.stat(filePath);
      if (lastUserPromptUpdates.get(key) !== update) return;
      lastUserPromptCache = promptTimeScope(filePath, this.workspaceCwd);
      lastUserPromptCache.delete(key);
      lastUserPromptCache.set(key, {
        fileIdentity: fileIdentityFromStats(stats),
        size: stats.size,
        lastUpdated: new Date(stats.mtimeMs).toISOString(),
        snapshot: Promise.resolve({
          lastUserPromptAt: timestamp,
          firstRecordOwner: { sessionId, cwd: this.workspaceCwd },
        }),
      });
      trimPromptTimeScopes();
    } catch (error) {
      if (lastUserPromptUpdates.get(key) === update)
        promptTimeScope(filePath, this.workspaceCwd).delete(key);
      throw error;
    } finally {
      if (lastUserPromptUpdates.get(key) === update)
        lastUserPromptUpdates.delete(key);
    }
  }

  private decodeSnapshot(snapshot: string): SessionTranscriptSnapshotState {
    return (
      this.cursorCodec?.decodeSnapshot(snapshot) ??
      decodeSessionTranscriptSnapshot(snapshot, this.workspaceCwd)
    );
  }

  private encodeSnapshot(state: SessionTranscriptSnapshotState): string {
    return (
      this.cursorCodec?.encodeSnapshot(state) ??
      encodeSessionTranscriptSnapshot(state, this.workspaceCwd)
    );
  }

  private async readTurnIndexSnapshot(
    sessionId: string,
    encodedSnapshot?: string,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    const snapshot =
      encodedSnapshot === undefined
        ? undefined
        : this.decodeSnapshot(encodedSnapshot);
    if (snapshot && snapshot.sessionId !== sessionId) {
      throw new InvalidSessionTranscriptCursorError();
    }

    const filePath = this.getSessionFilePath(sessionId);
    const stats = await fsp.stat(filePath);
    signal?.throwIfAborted();
    const currentIdentity = fileIdentityFromStats(stats);
    const snapshotSize = snapshot?.snapshotSize ?? stats.size;
    const fileIdentity = snapshot?.fileIdentity ?? currentIdentity;
    if (
      stats.size < snapshotSize ||
      !sameFileIdentity(currentIdentity, fileIdentity) ||
      (snapshot &&
        stats.size === snapshotSize &&
        new Date(stats.mtimeMs).toISOString() !== snapshot.lastUpdated)
    ) {
      throw new SessionTranscriptSnapshotUnavailableError(sessionId);
    }
    const lastUpdated =
      snapshot?.lastUpdated ?? new Date(stats.mtimeMs).toISOString();

    const exactKey = makeCacheKey(
      filePath,
      fileIdentity,
      snapshotSize,
      lastUpdated,
    );
    const warmIndexEntry = indexCache.get(exactKey);
    const hasWarmFullIndex =
      warmIndexEntry?.value !== undefined &&
      warmIndexEntry.expiresAt > Date.now();

    let projection: CompactTurnHookProjection | undefined;
    if (
      snapshotSize > 0 &&
      !hasWarmFullIndex &&
      !(await harnessReader.isHarnessFile(filePath, signal))
    ) {
      const scheduler = new CooperativeReadScheduler();
      projection = await resolveCompactTurnProjectionSnapshot({
        sessionId,
        filePath,
        fileIdentity,
        snapshotSize,
        maxSnapshotBytes: SESSION_TRANSCRIPT_MAX_INDEX_BYTES,
        lastUpdated,
        isFrozen: snapshot !== undefined,
        expectedLeafUuid: snapshot?.leafUuid,
        runtimeBaseDir: this.storage.getRuntimeBaseDir(),
        allowPersistedIndexCache: this.allowPersistedIndexCache,
        maxLineBytes: getSessionTranscriptMaxLineBytes(),
        signal,
        acquireBuildPermit: (s) => transcriptBuildSemaphore.acquire(s),
        computeHeapBudgets: computeIndexHeapBudgets,
        createTooLargeError: (measuredBytes, limitBytes, retryable) =>
          new SessionTranscriptTooLargeError(
            sessionId,
            snapshotSize,
            limitBytes,
            { dimension: 'index', measuredBytes, retryable },
          ),
        hasSnapshotSignature: async (allowAppend) => {
          try {
            const lst = await fsp.lstat(filePath);
            if (!lst.isFile() || lst.isSymbolicLink()) return false;
          } catch {
            return false;
          }
          return hasSnapshotSignature(
            filePath,
            fileIdentity,
            snapshotSize,
            lastUpdated,
            allowAppend,
          );
        },
        createSnapshotUnavailableError: () =>
          new SessionTranscriptSnapshotUnavailableError(sessionId),
        forEachLineInRange: async (
          fp,
          startOffset,
          endSize,
          _maxLineBytes,
          onLine,
          onRawChunk,
          s,
        ) => {
          let bytesRead = 0;
          let lastByte = -1;
          try {
            await forEachLineInSnapshot(
              fp,
              endSize,
              sessionId,
              (line, offset, length) =>
                onLine(line.toString('utf8').trim(), offset, length),
              {
                startOffset,
                signal: s,
                onRawChunk: (chunk) => {
                  if (chunk.length > 0) {
                    bytesRead += chunk.length;
                    lastByte = chunk[chunk.length - 1]!;
                    onRawChunk(chunk);
                  }
                },
              },
            );
          } catch (error) {
            if (isFileMissingError(error)) {
              throw new SessionTranscriptSnapshotUnavailableError(sessionId);
            }
            throw error;
          }
          return { bytesRead, lastByte };
        },
        afterUnit: (bytes, s) => scheduler.afterUnit(bytes, s),
        onProjectionBuildComplete: async (startOffset, cold) => {
          indexBuildModeHookForTest?.({
            filePath,
            mode: cold ? 'full' : 'incremental',
            startOffset,
            snapshotSize,
          });
          await indexBuildCompleteHookForTest?.(filePath);
        },
      });
    }

    if (projection) {
      const snapshotState: SessionTranscriptSnapshotState = {
        v: SESSION_TRANSCRIPT_TURN_INDEX_VERSION,
        kind: 'turn_index',
        sessionId,
        fileIdentity,
        snapshotSize,
        leafUuid: projection.leafUuid,
        startTime: projection.startTime,
        lastUpdated,
      };
      return { projection, snapshotState };
    }

    let index: TranscriptIndex | undefined;
    try {
      index = await getCachedIndex({
        filePath,
        fileIdentity,
        snapshotSize,
        lastUpdated,
        runtimeBaseDir: this.storage.getRuntimeBaseDir(),
        allowPersistedIndexCache: this.allowPersistedIndexCache,
        signal,
      });
    } catch (error) {
      if (!(error instanceof EmptySessionTranscriptError)) throw error;
    }
    signal?.throwIfAborted();
    if (snapshot && snapshot.leafUuid !== (index?.leafUuid ?? '')) {
      throw new SessionTranscriptSnapshotUnavailableError(sessionId);
    }
    if (
      index &&
      !indexHasManagedHeader(index) &&
      index.projectedRecords === undefined &&
      this.allowPersistedIndexCache &&
      index.snapshotSize >= getPersistedTranscriptIndexCacheMinBytes() &&
      !getCachedTurnProjection({
        filePath,
        fileIdentity: index.fileIdentity,
        snapshotSize: index.snapshotSize,
        lastUpdated: index.lastUpdated,
      })
    ) {
      const healed = buildCompactTurnHookProjectionFromIndex(
        index,
        incrementalIndexStates.get(index),
      );
      putCachedTurnProjection(healed);
      await persistTurnHookProjection({
        runtimeBaseDir: this.storage.getRuntimeBaseDir(),
        projection: healed,
      });
    }

    const startTime = index?.startTime ?? snapshot?.startTime ?? lastUpdated;
    const snapshotState: SessionTranscriptSnapshotState = {
      v: SESSION_TRANSCRIPT_TURN_INDEX_VERSION,
      kind: 'turn_index',
      sessionId,
      fileIdentity: index?.fileIdentity ?? fileIdentity,
      snapshotSize: index?.snapshotSize ?? snapshotSize,
      leafUuid: index?.leafUuid ?? '',
      startTime,
      lastUpdated: index?.lastUpdated ?? lastUpdated,
    };
    return { index, snapshotState };
  }

  async readTurnIndexPage(
    sessionId: string,
    options: SessionTranscriptReadTurnIndexOptions = {},
  ): Promise<SessionTranscriptTurnIndexPage> {
    const limit = normalizeLimit(options.limit);
    if (options.start !== undefined && options.snapshot === undefined) {
      throw new InvalidSessionTranscriptCursorError();
    }
    if (
      options.start !== undefined &&
      !isFiniteNonNegativeInteger(options.start)
    ) {
      throw new RangeError('Transcript turn index start must be non-negative');
    }
    const { index, projection, snapshotState, projected, navigationTurns } =
      await this.readNavigationTurns(
        sessionId,
        options.signal,
        options.snapshot,
      );
    const { startTime, lastUpdated } = snapshotState;
    const totalTurns = navigationTurns.length;
    const start =
      options.start ?? Math.max(0, totalTurns - Math.min(limit, totalTurns));
    if (start > totalTurns) {
      throw new InvalidSessionTranscriptCursorError();
    }
    const persistedBookmarks =
      options.start === undefined && options.includeBookmarks
        ? readSessionBookmarksForTranscript(
            this.getSessionFilePath(sessionId),
            sessionId,
          )
        : undefined;
    const preview = createTurnIndexPreview(
      navigationTurns,
      start,
      limit,
      options.start === undefined ? options.chapterTimeZone : undefined,
      options.signal,
      persistedBookmarks,
    );
    options.signal?.throwIfAborted();
    if (projection) {
      await forEachAggregatedRecordFromSegments(
        projection.filePath,
        preview.projectionSegments(projection),
        preview.collect,
        options.signal,
      );
    } else if (projected) {
      for (const record of projected) {
        if (preview.recordIds.has(record.uuid)) preview.collect(record);
      }
    } else if (index) {
      await forEachAggregatedRecord(
        index,
        [...preview.recordIds],
        preview.collect,
        options.signal,
      );
    }
    options.signal?.throwIfAborted();
    const turns = preview.selectedTurns.map((turn, offset) => {
      const label = preview.labels.get(turn.turnId);
      const historyPromptId = projection
        ? projection.navigationTurns[start + offset]?.historyPromptId
        : projected
          ? undefined
          : index?.byUuid.get(turn.turnId)?.turnHint.turnPromptId;
      const detail = turn.finalAssistantRecordId
        ? preview.details.get(turn.finalAssistantRecordId)
        : undefined;
      return {
        ordinal: start + offset,
        turnId: turn.turnId,
        kind: turn.kind,
        ...(turn.promptId ? { promptId: turn.promptId } : {}),
        ...(historyPromptId ? { historyPromptId } : {}),
        ...(label?.timestamp ? { timestamp: label.timestamp } : {}),
        label: label
          ? label.label
          : turn.kind === 'scheduled'
            ? 'Scheduled prompt'
            : turn.kind === 'realtime'
              ? 'Realtime message'
              : 'Prompt',
        ...(detail ? { detail } : {}),
      } satisfies SessionTranscriptNavigationTurn;
    });

    return {
      v: SESSION_TRANSCRIPT_TURN_INDEX_VERSION,
      sessionId,
      snapshot: this.encodeSnapshot(snapshotState),
      totalTurns,
      start,
      turns,
      ...preview.chapters(),
      ...preview.bookmarks(),
      startTime,
      lastUpdated,
    };
  }

  private async readNavigationTurns(
    sessionId: string,
    signal?: AbortSignal,
    snapshot?: string,
  ) {
    const snap = await this.readTurnIndexSnapshot(sessionId, snapshot, signal);
    signal?.throwIfAborted();
    const projected =
      snap.index !== undefined && indexHasManagedHeader(snap.index)
        ? await this.readManagedRecords(sessionId, snap.index, { signal })
        : undefined;
    signal?.throwIfAborted();
    const navigationTurns = snap.projection
      ? snap.projection.navigationTurns
      : projected
        ? managedNavigationTurns(projected)
        : (snap.index?.navigationTurns ?? []);
    return { ...snap, projected, navigationTurns };
  }

  async readNavigationTurnIds(id: string, signal?: AbortSignal) {
    const { navigationTurns } = await this.readNavigationTurns(id, signal);
    return new Set(navigationTurns.map((t) => t.turnId));
  }

  async readTurnHooksPage(
    sessionId: string,
    promptId: string,
    options: SessionTranscriptReadTurnIndexOptions = {},
  ): Promise<HookTurnPage | undefined> {
    options.signal?.throwIfAborted();
    const limit = normalizeLimit(options.limit ?? 50);
    const start = options.start ?? 0;
    if (
      (options.start !== undefined && options.snapshot === undefined) ||
      !isFiniteNonNegativeInteger(start)
    )
      throw new InvalidSessionTranscriptCursorError();
    const { index, projection, snapshotState } =
      await this.readTurnIndexSnapshot(
        sessionId,
        options.snapshot,
        options.signal,
      );
    options.signal?.throwIfAborted();
    if (!index && !projection) return undefined;
    const base = {
      sessionId,
      promptId,
      snapshot: this.encodeSnapshot(snapshotState),
      start,
    };
    const estimateHookTurnBytes = (turn: CachedHookTurnAggregate): number =>
      INDEX_CONTAINER_BASE_BYTES +
      INDEX_MAP_ENTRY_BYTES +
      turn.executions.length *
        (INDEX_ENTRY_BASE_BYTES + INDEX_CONTAINER_SLOT_BYTES) +
      estimateStringBytes(promptId) +
      estimateStringBytes(JSON.stringify(turn));

    let turn: CachedHookTurnAggregate | undefined;
    if (projection) {
      turn = await readProjectedHookTurn(
        this.storage,
        sessionId,
        projection,
        promptId,
        estimateHookTurnBytes,
        (onRecord) =>
          forEachAggregatedRecordFromSegments(
            projection.filePath,
            projection.hookRecordsByPromptId.get(promptId) ?? [],
            onRecord,
            options.signal,
          ),
        () =>
          getCachedIndex({
            filePath: projection.filePath,
            fileIdentity: projection.fileIdentity,
            snapshotSize: projection.snapshotSize,
            lastUpdated: projection.lastUpdated,
            runtimeBaseDir: this.storage.getRuntimeBaseDir(),
            allowPersistedIndexCache: this.allowPersistedIndexCache,
            signal: options.signal,
          }).catch((error) => {
            if (error instanceof EmptySessionTranscriptError) return undefined;
            throw error;
          }),
      );
    } else if (index) {
      if (indexHasManagedHeader(index)) {
        return {
          ...base,
          totalExecutions: 0,
          executions: [],
          summary: null,
          coverage: 'unsupported',
        };
      }
      const { sidecar: sidecarHooks } = await readActiveTelemetry(
        this.storage,
        sessionId,
        index,
        promptId,
      );
      const cacheKey = makeCacheKey(
        index.filePath,
        index.fileIdentity,
        index.snapshotSize,
        index.lastUpdated,
      );
      const cached = indexCache.get(cacheKey);
      turn =
        sidecarHooks.length === 0 && cached?.value === index
          ? cached.hookTurns?.get(promptId)
          : undefined;
      if (!turn) {
        turn = await buildHookTurnAggregate({
          sessionId,
          promptId,
          initialPartial: !index.sourceReadComplete || index.gaps.length > 0,
          hasTurnPromptId: () =>
            index.replayUuids.some(
              (uuid) =>
                index.byUuid.get(uuid)?.turnHint.turnPromptId === promptId,
            ),
          forEachRecord: (onRecord) =>
            forEachAggregatedRecord(
              index,
              index.replayUuids.filter(
                (uuid) =>
                  index.byUuid.get(uuid)?.turnHint.hookTurn?.promptId ===
                  promptId,
              ),
              onRecord,
            ),
          extraRecords: sidecarHooks,
        });
        if (!turn) return undefined;
        if (
          sidecarHooks.length === 0 &&
          cached?.value === index &&
          indexCache.get(cacheKey) === cached &&
          !cached.hookTurns?.has(promptId)
        ) {
          const byteSize = estimateHookTurnBytes(turn);
          const current = await frozenReclaimContext(index.filePath);
          if (
            indexCache.get(cacheKey) === cached &&
            cached.value === index &&
            !cached.hookTurns?.has(promptId) &&
            cacheAdditionFitsClassBudget(cached, byteSize, current)
          ) {
            cached.hookTurns ??= new Map();
            cached.hookTurns.set(promptId, turn);
            cached.byteSize = (cached.byteSize ?? 0) + byteSize;
          }
        }
      }
    }
    if (!turn) return undefined;
    const entries = turn.executions;
    if (start > entries.length) throw new InvalidSessionTranscriptCursorError();
    const executions = entries.slice(start, start + limit);
    return {
      ...base,
      totalExecutions: entries.length,
      ...structuredClone({ executions, summary: turn.summary }),
      ...(start + executions.length < entries.length
        ? { nextStart: start + executions.length }
        : {}),
      coverage: turn.coverage,
    };
  }

  async readRestoreProjection(
    sessionId: string,
    options: SelectiveSessionRestoreOptions,
    readOptions: RestoreProjectionReadOptions = {},
  ): Promise<SessionRestoreProjection | undefined> {
    const filePath = this.getSessionFilePath(sessionId);
    validateRestoreReplaySelection(options.replay);
    addDaemonRequestAttribute(
      'qwen-code.daemon.session_restore.replay_mode',
      options.replay.kind,
    );
    let stats: fs.Stats;
    try {
      stats = await fsp.stat(filePath);
    } catch (error) {
      if (isFileMissingError(error)) {
        throw new SessionTranscriptSnapshotUnavailableError(sessionId);
      }
      throw error;
    }
    const fileIdentity = fileIdentityFromStats(stats);
    const lastUpdated = new Date(stats.mtimeMs).toISOString();
    const indexBase = {
      filePath,
      fileIdentity,
      snapshotSize: stats.size,
      lastUpdated,
      runtimeBaseDir: this.storage.getRuntimeBaseDir(),
      allowPersistedIndexCache: this.allowPersistedIndexCache,
    };
    const tryNativeRestore = () =>
      tryReadRestoreProjectionWithRustSelect({
        runtimeBaseDir:
          this.allowPersistedIndexCache &&
          process.env['QWEN_CODE_SERVE'] === '1'
            ? indexBase.runtimeBaseDir
            : undefined,
        sessionId,
        filePath,
        fileIdentity,
        snapshotSize: stats.size,
        lastUpdated,
        options,
        readOptions,
        replayLimit:
          options.replay.kind === 'recent'
            ? normalizeLimit(options.replay.limit)
            : SESSION_TRANSCRIPT_DEFAULT_LIMIT,
        replayMaxBytes: SESSION_TRANSCRIPT_MAX_PAGE_BYTES,
        maxAllReplayBytes: getMaxAllReplayBytes(),
        expandedPageBytes: getExpandedPageBytes(),
        maxLineBytes: getSessionTranscriptMaxLineBytes(),
        hasSnapshotSignature,
        onSelectedLineRead: selectedLineReadHookForTest,
        ...makeNativeSelectErrorFactories(),
      });
    let triedNativeRestore = false;
    if (
      !(await harnessReader.isHarnessFile(filePath, readOptions.signal)) &&
      (await canUseColdNativeSelect(
        filePath,
        fileIdentity,
        stats.size,
        lastUpdated,
        this.allowPersistedIndexCache
          ? this.storage.getRuntimeBaseDir()
          : undefined,
      ))
    ) {
      triedNativeRestore = true;
      const nativeResult = await tryNativeRestore();
      if (nativeResult.kind === 'ok') {
        if (nativeResult.projection !== undefined) {
          noteColdNativeRestoreAndWarm(indexBase, INDEX_CACHE_TTL_MS, (p) =>
            getCachedIndex(p, { allowAutoCompact: false }),
          );
        }
        return nativeResult.projection;
      }
    }
    const nowBeforeIndex = Date.now();
    const cachedBeforeIndex = indexCache.get(
      makeCacheKey(filePath, fileIdentity, stats.size, lastUpdated),
    );
    const divertedFromNative =
      !triedNativeRestore &&
      (hasColdNativeSelectAccess(filePath, fileIdentity, nowBeforeIndex) ||
        Boolean(
          cachedBeforeIndex &&
            cachedBeforeIndex.expiresAt > nowBeforeIndex &&
            cachedBeforeIndex.value === undefined &&
            cachedBeforeIndex.pending !== undefined &&
            !cachedBeforeIndex.task?.aborted(),
        ));
    let index: TranscriptIndex;
    const indexStartedAt = performance.now();
    try {
      index = await getCachedIndex(
        {
          ...indexBase,
          onCacheState: (state) =>
            addDaemonRequestAttribute(
              'qwen-code.daemon.session_restore.index_cache_state',
              state,
            ),
        },
        { allowAutoCompact: false },
      );
    } catch (error) {
      if (error instanceof EmptySessionTranscriptError) {
        if (
          await hasSnapshotSignature(
            filePath,
            fileIdentity,
            stats.size,
            lastUpdated,
          )
        ) {
          return undefined;
        }
      }
      // If a cold access marker or in-flight warm diverted this restore away
      // from native selection and the index build exceeded its budget, recover
      // once via bounded native selection without re-warming.
      if (
        divertedFromNative &&
        isIndexBudgetRefusal(error) &&
        stats.size <= SESSION_TRANSCRIPT_MAX_INDEX_BYTES &&
        isNativeTranscriptSelectEligible(stats.size)
      ) {
        const nativeFallback = await tryNativeRestore();
        if (nativeFallback.kind === 'ok') {
          return nativeFallback.projection;
        }
      }
      throw error;
    } finally {
      recordRestoreStage('transcript_index', indexStartedAt);
    }
    recordRestoreIndexAttributes(index);
    if (indexHasManagedHeader(index)) {
      return this.readManagedRestoreProjection(
        sessionId,
        index,
        options,
        readOptions,
      );
    }
    const selectionStartedAt = performance.now();
    let replaySelection: ReturnType<typeof selectRestoreReplayUuids>;
    try {
      replaySelection = selectRestoreReplayUuids(
        index,
        sessionId,
        options.replay,
      );
    } finally {
      recordRestoreStage('resume_state_select', selectionStartedAt);
    }
    const replaySet = new Set(replaySelection?.uuids ?? []);
    const { modelSet, compressionPosition } =
      selectApiHistoryRecordUuids(index);
    addDaemonRequestAttribute(
      'qwen-code.daemon.session_restore.compression_selected',
      compressionPosition >= 0,
    );
    addDaemonRequestAttribute(
      'qwen-code.daemon.session_restore.legacy_full_model_history',
      compressionPosition < 0,
    );

    const tokenUuid = lastUuidMatching(
      index,
      (entry) => entry.resumeTokenCountsCandidate,
    );
    const sidecarAttribution = await readSessionAttributionSidecarAsync(
      sessionAttributionSidecarPath(path.dirname(filePath), sessionId),
    );
    const attributionUuid = sidecarAttribution
      ? undefined
      : lastUuidMatching(index, (entry) => entry.attributionSnapshotCandidate);
    const parentSessionUuid = lastUuidMatching(
      index,
      (entry) => entry.type === 'system' && entry.subtype === 'parent_session',
    );
    const sessionSourceUuid = lastUuidMatching(
      index,
      (entry) => entry.type === 'system' && entry.subtype === 'session_source',
    );
    const sessionModelUuids = index.runtimeUuids.filter((uuid) => {
      const entry = index.byUuid.get(uuid);
      return entry?.type === 'system' && entry.subtype === 'session_model';
    });
    const sessionModelSet = new Set(sessionModelUuids);
    const sessionApprovalModeUuids = index.runtimeUuids.filter((uuid) => {
      const entry = index.byUuid.get(uuid);
      return (
        entry?.type === 'system' && entry.subtype === 'session_approval_mode'
      );
    });
    const sessionApprovalModeSet = new Set(sessionApprovalModeUuids);
    const sessionWorkflowModeUuids = index.runtimeUuids.filter((uuid) => {
      const entry = index.byUuid.get(uuid);
      return (
        entry?.type === 'system' && entry.subtype === 'session_workflow_mode'
      );
    });
    const sessionWorkflowModeSet = new Set(sessionWorkflowModeUuids);
    const sessionAutomaticMemoryUuids = index.runtimeUuids.filter((uuid) => {
      const entry = index.byUuid.get(uuid);
      return (
        entry?.type === 'system' && entry.subtype === 'session_automatic_memory'
      );
    });
    const sessionAutomaticMemorySet = new Set(sessionAutomaticMemoryUuids);
    // The legacy-model fallback reads the last assistant record's `model`.
    // Without an explicit selection it is only dispatched when it happens to
    // land in the replay/model read sets, so on a resume whose tail is a
    // chat_compression candidate the record is excluded and the fallback
    // silently never fires.
    const lastAssistantUuid = lastUuidMatching(
      index,
      (entry) => entry.type === 'assistant',
    );
    const uiTelemetrySet = new Set(
      index.runtimeUuids.filter(
        (uuid) => index.byUuid.get(uuid)?.uiTelemetryCandidate === true,
      ),
    );
    const fileHistorySet = new Set(
      index.runtimeUuids.filter((uuid) => {
        const entry = index.byUuid.get(uuid);
        return (
          entry?.type === 'system' && entry.subtype === 'file_history_snapshot'
        );
      }),
    );
    const goalSet = new Set(
      index.runtimeUuids.filter(
        (uuid) => index.byUuid.get(uuid)?.goalRecoveryCandidate === true,
      ),
    );
    const replayGoalSet = new Set(
      replaySelection
        ? replaySelection.index.replayUuids.filter(
            (uuid) => index.byUuid.get(uuid)?.goalRecoveryCandidate === true,
          )
        : [],
    );
    const sourcesUuid = index.physicalRecords.findLast(
      (record) =>
        record.type === 'system' &&
        record.subtype === 'session_sources_snapshot',
    )?.uuid;
    const sourceRecords: ChatRecord[] = [];
    const artifactUuids = selectArtifactUuids(index);
    const artifactSet = new Set(artifactUuids);
    const metadataSet = new Set(
      [
        parentSessionUuid,
        sessionSourceUuid,
        ...sessionModelUuids,
        ...sessionApprovalModeUuids,
        ...sessionWorkflowModeUuids,
        ...sessionAutomaticMemoryUuids,
        lastAssistantUuid,
      ].filter((uuid): uuid is string => uuid !== undefined),
    );
    const apiHistory = new SessionApiHistoryAccumulator({
      recoverPendingNotifications: true,
    });
    const resumeTokenCounts = new ResumeTokenCountsAccumulator();
    const turnState = new SessionTurnStateAccumulator(sessionId);
    for (const uuid of index.runtimeUuids) {
      const hint = index.byUuid.get(uuid)?.turnHint;
      if (hint) turnState.addHint(hint);
    }
    const uiTelemetryEvents: UiEvent[] = [];
    const fileHistory = new SessionFileHistoryAccumulator();
    const artifacts = new SessionArtifactSnapshotAccumulator(sessionId);
    const goalRecords: GoalRecoveryRecord[] = [];
    const goalStatePayloads = new Map<
      string,
      GoalStateRecordPayloadV2 | undefined
    >();
    const replayRecordsByUuid = new Map<string, ChatRecord>();
    const reconciliationRecords = options.promptReconciliation
      ? new Map<string, ChatRecord>()
      : undefined;
    let attributionSnapshot: AttributionSnapshot | undefined =
      sidecarAttribution?.snapshot;
    let parentSessionId: string | undefined;
    let sourceType: string | undefined;
    let sourceId: string | undefined;
    let sessionModel: SessionModelRecordPayload | undefined;
    let sessionApprovalMode: SessionApprovalModeRecordPayload | undefined;
    let sessionWorkflowMode: SessionWorkflowModeRecordPayload | undefined;
    let sessionAutomaticMemory: SessionAutomaticMemoryRecordPayload | undefined;
    let lastAssistantModel: string | undefined;
    let firstRecordSeen = false;
    const deferredPreReadRecords = new Map<string, ChatRecord>();
    const dispatchRecord = (record: ChatRecord): void => {
      reconciliationRecords?.set(record.uuid, record);
      if (modelSet.has(record.uuid) || record.uuid === sessionSourceUuid) {
        apiHistory.add(record);
      }
      if (record.uuid === tokenUuid) resumeTokenCounts.add(record);
      if (uiTelemetrySet.has(record.uuid)) {
        const uiEvent = (
          record.systemPayload as UiTelemetryRecordPayload | undefined
        )?.uiEvent;
        if (uiEvent && !isLifecycleUiTelemetryEvent(uiEvent)) {
          uiTelemetryEvents.push(uiEvent as UiEvent);
        }
      }
      if (record.uuid === attributionUuid) {
        const snapshot = (
          record.systemPayload as AttributionSnapshotPayload | undefined
        )?.snapshot;
        if (snapshot && typeof snapshot === 'object') {
          attributionSnapshot = snapshot;
        }
      }
      if (record.uuid === parentSessionUuid) {
        parentSessionId = (
          record.systemPayload as ParentSessionRecordPayload | undefined
        )?.parentSessionId;
      } else if (record.uuid === sessionSourceUuid) {
        const payload = record.systemPayload as
          | SessionSourceRecordPayload
          | undefined;
        sourceType = payload?.sourceType;
        sourceId = payload?.sourceId;
      } else if (sessionModelSet.has(record.uuid)) {
        if (isValidSessionModelPayload(record.systemPayload)) {
          sessionModel = record.systemPayload;
        }
      } else if (sessionWorkflowModeSet.has(record.uuid)) {
        if (isValidSessionWorkflowModePayload(record.systemPayload)) {
          sessionWorkflowMode = { enabled: record.systemPayload.enabled };
        }
      } else if (sessionAutomaticMemorySet.has(record.uuid)) {
        if (isValidSessionAutomaticMemoryPayload(record.systemPayload)) {
          sessionAutomaticMemory = { policy: record.systemPayload.policy };
        }
      } else if (sessionApprovalModeSet.has(record.uuid)) {
        if (isValidSessionApprovalModePayload(record.systemPayload)) {
          sessionApprovalMode = normalizeSessionApprovalModePayload(
            record.systemPayload,
          );
        }
      }
      if (
        record.type === 'assistant' &&
        typeof record.model === 'string' &&
        record.model.trim()
      ) {
        lastAssistantModel = record.model;
      }
      if (fileHistorySet.has(record.uuid)) {
        try {
          fileHistory.add(record);
        } catch (error) {
          debugLogger.warn(
            `restore projection: skipping malformed file_history_snapshot: ${error}`,
          );
        }
      }
      if (record.uuid === sourcesUuid) sourceRecords.push(record);
      if (artifactSet.has(record.uuid)) artifacts.add(record);
      if (replaySet.has(record.uuid)) {
        replayRecordsByUuid.set(record.uuid, record);
      }
    };
    const preReadUuids = Array.from(
      new Set([
        index.firstRecordUuid,
        ...index.runtimeUuids.filter((uuid) => goalSet.has(uuid)),
      ]),
    );
    const selectedReadsStartedAt = performance.now();
    const selectedReadSet = new Set(preReadUuids);
    let goalRecovery: { selectedGoalRecovery: GoalRecoverySelection };
    try {
      goalRecovery = await withAggregatedRecordReadContext(
        index,
        async (readContext) => {
          await forEachAggregatedRecord(
            index,
            preReadUuids,
            async (record) => {
              reconciliationRecords?.set(record.uuid, record);
              if (record.uuid === index.firstRecordUuid) {
                if (
                  readOptions.validateFirstRecord &&
                  !(await readOptions.validateFirstRecord(record))
                ) {
                  throw new SessionTranscriptSnapshotUnavailableError(
                    sessionId,
                  );
                }
                firstRecordSeen = true;
              }
              if (goalSet.has(record.uuid)) {
                const normalized = normalizeGoalRecoveryRecord(record);
                if (normalized) {
                  goalRecords.push(normalized);
                  if (record.subtype === 'goal_state') {
                    goalStatePayloads.set(
                      record.uuid,
                      parseGoalStateRecordPayloadV2(normalized.systemPayload),
                    );
                  }
                }
              }
              if (replaySet.has(record.uuid)) {
                replayRecordsByUuid.set(record.uuid, record);
              }
              const needsDeferredDispatch =
                modelSet.has(record.uuid) ||
                record.uuid === tokenUuid ||
                record.uuid === attributionUuid ||
                metadataSet.has(record.uuid) ||
                uiTelemetrySet.has(record.uuid) ||
                fileHistorySet.has(record.uuid) ||
                artifactSet.has(record.uuid) ||
                record.uuid === sourcesUuid;
              if (needsDeferredDispatch) {
                if (
                  record.uuid === index.firstRecordUuid &&
                  artifactSet.has(record.uuid)
                ) {
                  artifacts.add(record);
                } else {
                  deferredPreReadRecords.set(record.uuid, record);
                }
              }
            },
            readContext,
          );
          if (!firstRecordSeen) {
            throw new SessionTranscriptSnapshotUnavailableError(sessionId);
          }

          const selectedGoalRecovery =
            selectGoalRecoveryFromRecords(goalRecords);
          const selectedRuntimeUuids = index.runtimeUuids.filter(
            (uuid) =>
              options.promptReconciliation !== undefined ||
              modelSet.has(uuid) ||
              uuid === tokenUuid ||
              uuid === attributionUuid ||
              metadataSet.has(uuid) ||
              uiTelemetrySet.has(uuid) ||
              fileHistorySet.has(uuid) ||
              replaySet.has(uuid),
          );
          const preReadSet = new Set(preReadUuids);
          readContext.preloadedRecords = deferredPreReadRecords;
          const remainingUuids = Array.from(
            new Set([
              ...selectedRuntimeUuids,
              ...artifactUuids,
              ...(sourcesUuid ? [sourcesUuid] : []),
            ]),
          ).filter(
            (uuid) => !preReadSet.has(uuid) || deferredPreReadRecords.has(uuid),
          );
          for (const uuid of remainingUuids) selectedReadSet.add(uuid);
          await forEachAggregatedRecord(
            index,
            remainingUuids,
            dispatchRecord,
            readContext,
          );

          return { selectedGoalRecovery };
        },
      );
    } finally {
      recordRestoreStage('selected_record_read', selectedReadsStartedAt);
    }
    recordRestoreSelectionAttributes(index, selectedReadSet, replaySet);

    const persistedTitle = harnessReader.readPersistedTitleSync(
      index,
      sessionId,
      readSessionTitleInfoFromFileSync,
      isFileMissingError,
    );
    const customTitle = persistedTitle.title;
    const titleSource = persistedTitle.source;

    const turnStateValue = turnState.finish();
    const replayRecords = replaySelection
      ? replaySelection.uuids
          .map((uuid) => replayRecordsByUuid.get(uuid))
          .filter((record): record is ChatRecord => record !== undefined)
      : [];
    const { deletedTelemetry, sidecar, anchorRecordId } =
      await mergeReplayTelemetry(this.storage, sessionId, index, replayRecords);
    const replayGoalRecords = replaySelection
      ? goalRecords.filter((record) => replayGoalSet.has(record.uuid))
      : [];
    const replayGoalRecoverySourceUuid = replaySelection
      ? selectGoalRecoveryFromRecords(replayGoalRecords).sourceUuid
      : goalRecovery.selectedGoalRecovery.sourceUuid;
    let replay: SessionRestoreReplayPage | undefined;
    if (replaySelection) {
      const goalStatePosition =
        replaySelection.index.goalStatePositions.findLast(
          (position) => position < replaySelection.nextPosition,
        );
      const goalStateUuid =
        goalStatePosition === undefined
          ? undefined
          : replaySelection.index.replayUuids[goalStatePosition];
      const goalState = goalStateUuid
        ? goalStatePayloads.get(goalStateUuid)
        : undefined;
      const replayBranchPoints = branchPointsForRecords(index, replayRecords);
      replay = {
        records: replayRecords,
        gaps: index.gaps,
        hasMore: replaySelection.hasMore,
        ...(replaySelection.hasMore && anchorRecordId
          ? { anchorRecordId }
          : {}),
        ...(replayBranchPoints
          ? { branchPointsByAssistantUuid: replayBranchPoints }
          : {}),
        ...(replayGoalRecoverySourceUuid &&
        !replaySet.has(replayGoalRecoverySourceUuid)
          ? { goalBootstrapRecords: replayGoalRecords }
          : {}),
        ...(replayGoalRecoverySourceUuid
          ? { goalRecoverySourceUuid: replayGoalRecoverySourceUuid }
          : {}),
        ...(goalState
          ? {
              replay: {
                goalState: goalState.snapshot,
                goalCause: goalState.cause,
              },
            }
          : {}),
      };
    }

    const restoredTokenCounts = resumeTokenCounts.finish();
    const restoredFileHistory = fileHistory.finish();
    const artifactSnapshot = artifacts.finish();
    const completedToolCallIds = apiHistory.getCompletedToolCallIds();
    uiTelemetryEvents.push(...collectReplayUiTelemetryEvents(sidecar));
    const runtime: SessionRuntimeResumeState = {
      apiHistory: apiHistory.finish(),
      ...(completedToolCallIds.length > 0 ? { completedToolCallIds } : {}),
      ...(restoredTokenCounts
        ? { resumeTokenCounts: restoredTokenCounts }
        : {}),
      uiTelemetryEvents,
      ...(attributionSnapshot ? { attributionSnapshot } : {}),
      ...(index.gaps.length > 0 ? { historyGaps: index.gaps } : {}),
      recording: {
        lastCompletedUuid: index.leafUuid,
        ...apiHistory.getSummaryTurnState(),
        turnParentUuids: turnStateValue.turnParentUuids,
        turnPromptIds: turnStateValue.turnPromptIds,
        ...(apiHistory.rejectedPromptIds.size && {
          rejectedPromptIds: [...apiHistory.rejectedPromptIds],
        }),
        turnDaemonPromptIds: turnStateValue.turnDaemonPromptIds,
        ...deletedTelemetry,
        ...(customTitle !== undefined ? { customTitle } : {}),
        ...(titleSource !== undefined ? { titleSource } : {}),
        ...(parentSessionId !== undefined ? { parentSessionId } : {}),
        ...(sourceType !== undefined ? { sourceType } : {}),
        ...(sourceId !== undefined ? { sourceId } : {}),
        ...(sessionModel !== undefined ? { sessionModel } : {}),
        ...(sessionApprovalMode !== undefined ? { sessionApprovalMode } : {}),
        ...(sessionWorkflowMode !== undefined ? { sessionWorkflowMode } : {}),
        ...(sessionAutomaticMemory !== undefined
          ? { sessionAutomaticMemory }
          : {}),
        ...goalStateRecordingFields(
          goalRecovery.selectedGoalRecovery,
          (sourceUuid) =>
            goalStateTurnCountFromHints(
              index.runtimeUuids,
              (uuid) => index.byUuid.get(uuid)?.turnHint,
              sessionId,
              sourceUuid,
            ),
        ),
        ...(lastAssistantModel !== undefined ? { lastAssistantModel } : {}),
        ...(index.executionEngine.status === 'verified' &&
        index.executionEngine.recorded
          ? { executionEngine: index.executionEngine.engine }
          : {}),
      },
      ...(restoredFileHistory
        ? { fileHistorySnapshots: restoredFileHistory }
        : {}),
      ...(index.sourceReadComplete
        ? restoreSessionSources(sourceRecords, sessionId)
        : { sourcesUnavailable: true as const }),
      ...(artifactSnapshot ? { artifactSnapshot } : {}),
      ...(artifacts.warningList().length > 0
        ? { artifactJournalWarnings: artifacts.warningList() }
        : {}),
      sourceReadComplete: index.sourceReadComplete,
      goalRecords,
      ...(goalRecovery.selectedGoalRecovery.sourceUuid
        ? {
            goalRecoverySourceUuid:
              goalRecovery.selectedGoalRecovery.sourceUuid,
          }
        : {}),
      initialTurn: Math.max(
        turnStateValue.initialTurn,
        getLatestSessionPromptTurn(
          index.deletedTelemetry?.deletedTelemetryPromptIds ?? [],
          sessionId,
        ) ?? 0,
      ),
      backgroundNotificationTaskIds:
        turnStateValue.backgroundNotificationTaskIds,
      pendingBackgroundNotificationTaskIds:
        apiHistory.getPendingBackgroundNotificationTaskIds(),
    };
    await assertIndexSnapshotUnchanged(index, sessionId);
    return withSessionPromptReconciliation(
      {
        sessionId,
        filePath,
        startTime: index.restoreStartTime,
        lastUpdated: index.lastUpdated,
        runtime,
        executionEngine: index.executionEngine,
        ...(replay ? { replay } : {}),
      },
      options.promptReconciliation,
      reconciliationRecords,
      completedToolCallIds,
      index.runtimeUuids,
    );
  }

  /**
   * Restores a Managed session from its committed events.
   *
   * The index locates physical records by byte offset, but a Managed log keeps
   * the conversation in resource bodies the index cannot see, so selecting uuids
   * from it would restore the wrapper records. The projected records are the
   * whole history, so the accumulators run over them directly.
   *
   * Record shapes the sink does not admit, such as artifacts, the parent
   * session and the session model, cannot appear in a Managed log at all, so
   * they are absent here by construction.
   */
  private async readManagedRestoreProjection(
    sessionId: string,
    index: TranscriptIndex,
    options: SelectiveSessionRestoreOptions,
    readOptions: RestoreProjectionReadOptions,
  ): Promise<SessionRestoreProjection> {
    const records = await this.readManagedRecords(
      sessionId,
      index,
      readOptions,
      options.replay.kind === 'all' ? getMaxAllReplayBytes() : undefined,
    );
    assertManagedAllReplayBudget(
      records,
      sessionId,
      index.snapshotSize,
      options.replay,
    );
    // Read from the whole log: a session whose title the session list no
    // longer finds in its windows must not restore, and then re-anchor, an
    // older one. Read from managedProjectionTitles first so a budget refusal
    // that deleted the decoded bodies from managedProjections still preserves
    // customTitle/titleSource.
    const persistedTitle =
      managedProjectionTitles.get(index) ??
      managedProjections.get(index)?.titleInfo ??
      {};
    const projection = buildManagedSessionRestoreProjection({
      sessionId,
      records,
      replay: options.replay,
      filePath: index.filePath,
      startTime: index.restoreStartTime,
      lastUpdated: index.lastUpdated,
      executionEngine: index.executionEngine,
      fallbackLastCompletedUuid: index.leafUuid,
      ...(persistedTitle.title !== undefined
        ? { customTitle: persistedTitle.title }
        : {}),
      ...(persistedTitle.source !== undefined
        ? { titleSource: persistedTitle.source }
        : {}),
      promptReconciliation: options.promptReconciliation,
    });
    await assertIndexSnapshotUnchanged(index, sessionId);
    return projection;
  }

  /** The live counterpart, which carries the replay page only. */
  private async readManagedLiveRestoreProjection(
    sessionId: string,
    index: TranscriptIndex,
    options: SelectiveSessionRestoreOptions,
    readOptions: RestoreProjectionReadOptions,
  ): Promise<SessionLiveRestoreProjection> {
    const records = await this.readManagedRecords(
      sessionId,
      index,
      readOptions,
      options.replay.kind === 'all' ? getMaxAllReplayBytes() : undefined,
    );
    assertManagedAllReplayBudget(
      records,
      sessionId,
      index.snapshotSize,
      options.replay,
    );
    const replay = managedReplayPage(records, options.replay);
    await assertIndexSnapshotUnchanged(index, sessionId);
    return {
      sessionId,
      startTime: index.restoreStartTime,
      lastUpdated: index.lastUpdated,
      ...(replay ? { replay } : {}),
    };
  }

  private async readManagedRecords(
    sessionId: string,
    index: TranscriptIndex,
    readOptions: RestoreProjectionReadOptions,
    maxBodyBytes?: number,
  ): Promise<ChatRecord[]> {
    // Timed as the same stage the index-based path uses for its record reads:
    // for a Managed log the projection is that read, and leaving it untimed
    // would blank out the daemon's restore timings for these sessions.
    const startedAt = performance.now();
    try {
      readOptions.signal?.throwIfAborted();
      // The first physical record proves which project the session belongs to.
      // Projecting without that gate would restore another project's session.
      let firstRecordSeen = false;
      await forEachAggregatedRecord(
        index,
        [index.firstRecordUuid],
        async (record) => {
          if (record.uuid !== index.firstRecordUuid) return;
          if (
            readOptions.validateFirstRecord &&
            !(await readOptions.validateFirstRecord(record))
          ) {
            throw new SessionTranscriptSnapshotUnavailableError(sessionId);
          }
          firstRecordSeen = true;
        },
      );
      readOptions.signal?.throwIfAborted();
      if (!firstRecordSeen) {
        throw new SessionTranscriptSnapshotUnavailableError(sessionId);
      }
      // Keyed by the index, which the cache already invalidates by file
      // identity and snapshot size: paging a session would otherwise reproject
      // the whole log on every request. The gate above stays outside the cache
      // because it authorises this caller, not the projection.
      let projection = managedProjections.get(index);
      if (projection !== undefined) {
        assertManagedProjectedBodyBudget(
          projection.records,
          sessionId,
          index.snapshotSize,
          maxBodyBytes,
        );
      } else {
        try {
          projection = await readManagedSessionRecordsAndTitle({
            transcriptPath: index.filePath,
            runtimeBaseDir: this.storage.getRuntimeBaseDir(),
            sessionKey: localManagedSessionKey(
              this.storage.getProjectRoot(),
              sessionId,
            ),
            // The index froze a byte length, so the projection answers from
            // the same prefix rather than from records appended since.
            maxBytes: index.snapshotSize,
            ...(maxBodyBytes !== undefined ? { maxBodyBytes } : {}),
            ...(readOptions.signal !== undefined
              ? { signal: readOptions.signal }
              : {}),
          });
        } catch (error) {
          if (readOptions.signal?.aborted) throw readOptions.signal.reason;
          if (error instanceof ManagedSessionProjectionLimitError) {
            throw new SessionTranscriptTooLargeError(
              sessionId,
              index.snapshotSize,
              error.maxBytes,
              {
                dimension: 'replay',
                measuredBytes: error.measuredBytes,
              },
            );
          }
          // A missing or corrupt body is the same class of failure as a
          // snapshot that can no longer be served: the page contract maps
          // that to 409, not an untyped 500 from JSON.parse(null).
          if (error instanceof ManagedSessionRecordError) {
            throw new SessionTranscriptSnapshotUnavailableError(sessionId);
          }
          throw error;
        }
        managedProjectionTitles.set(index, projection.titleInfo);
        // The projection holds every decoded message body, while the cache
        // accounts only the physical hints. Retain it only while the index is
        // cache-resident and the bodies fit the entry's budget class; else
        // the bodies would outlive the request off-budget. A non-resident
        // index dies with the request, so retaining against it is
        // request-scoped and safe.
        const projectionCacheKey = makeCacheKey(
          index.filePath,
          index.fileIdentity,
          index.snapshotSize,
          index.lastUpdated,
        );
        const cachedEntry = indexCache.get(projectionCacheKey);
        if (cachedEntry?.value !== index) {
          managedProjections.set(index, projection);
        } else if (!managedProjections.has(index)) {
          // A concurrent page may have decoded and retained the projection
          // while this read was decoding; it is already accounted then.
          // The index may be a frozen prefix of a changed file: reclaim
          // compares candidates against a fresh stat of the live file, so
          // an in-place truncation under the decode cannot make the
          // current full index look like a historical prefix.
          const current = await frozenReclaimContext(index.filePath);
          // The stat yielded; re-check slot ownership and concurrent
          // retention before accounting. Set first, then let the shared
          // admission helper account or drop (it deletes from the WeakMap
          // when the bodies do not fit); the has() re-check keeps the
          // helper's unconditional byte add from double-counting an
          // already-accounted projection.
          if (!managedProjections.has(index)) {
            if (
              indexCache.get(projectionCacheKey) === cachedEntry &&
              cachedEntry.value === index
            ) {
              managedProjections.set(index, projection);
              accountManagedProjection(index, cachedEntry, current);
            } else {
              // The slot was re-owned under the stat: keep the projection
              // request-scoped, off the cache budget.
              managedProjections.set(index, projection);
            }
          }
        }
      }
      return [...projection.records];
    } finally {
      recordRestoreStage('selected_record_read', startedAt);
    }
  }

  async readLiveRestoreProjection(
    sessionId: string,
    options: SelectiveSessionRestoreOptions,
    readOptions: RestoreProjectionReadOptions = {},
  ): Promise<SessionLiveRestoreProjection | undefined> {
    const filePath = this.getSessionFilePath(sessionId);
    validateRestoreReplaySelection(options.replay);
    addDaemonRequestAttribute(
      'qwen-code.daemon.session_restore.replay_mode',
      options.replay.kind,
    );
    let stats: fs.Stats;
    try {
      stats = await fsp.stat(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    let index: TranscriptIndex;
    const fileIdentity = fileIdentityFromStats(stats);
    const lastUpdated = new Date(stats.mtimeMs).toISOString();
    const indexStartedAt = performance.now();
    try {
      index = await getCachedIndex(
        {
          filePath,
          fileIdentity,
          snapshotSize: stats.size,
          lastUpdated,
          runtimeBaseDir: this.storage.getRuntimeBaseDir(),
          allowPersistedIndexCache: this.allowPersistedIndexCache,
          onCacheState: (state) =>
            addDaemonRequestAttribute(
              'qwen-code.daemon.session_restore.index_cache_state',
              state,
            ),
        },
        { allowAutoCompact: false },
      );
    } catch (error) {
      if (error instanceof EmptySessionTranscriptError) {
        if (
          await hasSnapshotSignature(
            filePath,
            fileIdentity,
            stats.size,
            lastUpdated,
          )
        ) {
          return undefined;
        }
      }
      throw error;
    } finally {
      recordRestoreStage('transcript_index', indexStartedAt);
    }
    recordRestoreIndexAttributes(index);
    if (indexHasManagedHeader(index)) {
      return this.readManagedLiveRestoreProjection(
        sessionId,
        index,
        options,
        readOptions,
      );
    }
    const selectionStartedAt = performance.now();
    const replaySelection = selectRestoreReplayUuids(
      index,
      sessionId,
      options.replay,
    );
    const replaySet = new Set(replaySelection?.uuids ?? []);
    const goalSet = new Set(
      replaySelection
        ? replaySelection.index.replayUuids.filter(
            (uuid) => index.byUuid.get(uuid)?.goalRecoveryCandidate === true,
          )
        : [],
    );
    const goalStatePosition = replaySelection
      ? replaySelection.index.goalStatePositions.findLast(
          (position) => position < replaySelection.nextPosition,
        )
      : undefined;
    const goalStateUuid =
      goalStatePosition === undefined || !replaySelection
        ? undefined
        : replaySelection.index.replayUuids[goalStatePosition];
    const goalStateSet = new Set(goalStateUuid ? [goalStateUuid] : []);
    const sourcesUuid = index.physicalRecords.findLast(
      (record) =>
        record.type === 'system' &&
        record.subtype === 'session_sources_snapshot',
    )?.uuid;
    const sourceRecords: ChatRecord[] = [];
    const artifactUuids = selectArtifactUuids(index);
    const artifactSet = new Set(artifactUuids);
    const selectedRuntimeUuids = index.runtimeUuids.filter(
      (uuid) =>
        replaySet.has(uuid) || goalStateSet.has(uuid) || goalSet.has(uuid),
    );
    if (!selectedRuntimeUuids.includes(index.firstRecordUuid)) {
      selectedRuntimeUuids.unshift(index.firstRecordUuid);
    }
    const replayRecords: ChatRecord[] = [];
    const goalRecords: GoalRecoveryRecord[] = [];
    const goalStatePayloads = new Map<
      string,
      GoalStateRecordPayloadV2 | undefined
    >();
    const artifacts = new SessionArtifactSnapshotAccumulator(sessionId);

    recordRestoreStage('resume_state_select', selectionStartedAt);
    const selectedReadSet = new Set([
      ...selectedRuntimeUuids,
      ...artifactUuids,
      ...(sourcesUuid ? [sourcesUuid] : []),
    ]);
    const selectedReadsStartedAt = performance.now();
    try {
      await forEachAggregatedRecord(
        index,
        [...selectedReadSet],
        async (record) => {
          if (
            record.uuid === index.firstRecordUuid &&
            readOptions.validateFirstRecord &&
            !(await readOptions.validateFirstRecord(record))
          ) {
            throw new SessionTranscriptSnapshotUnavailableError(sessionId);
          }
          if (replaySet.has(record.uuid)) replayRecords.push(record);
          if (goalStateSet.has(record.uuid)) {
            goalStatePayloads.set(
              record.uuid,
              parseGoalStateRecordPayloadV2(record.systemPayload),
            );
          }
          if (goalSet.has(record.uuid)) {
            const normalized = normalizeGoalRecoveryRecord(record);
            if (normalized) goalRecords.push(normalized);
          }
          if (record.uuid === sourcesUuid) sourceRecords.push(record);
          if (artifactSet.has(record.uuid)) artifacts.add(record);
        },
      );
    } finally {
      recordRestoreStage('selected_record_read', selectedReadsStartedAt);
    }
    recordRestoreSelectionAttributes(index, selectedReadSet, replaySet);

    const anchorRecordId =
      replayRecords.length > 0
        ? (
            await mergeReplayTelemetry(
              this.storage,
              sessionId,
              index,
              replayRecords,
            )
          ).anchorRecordId
        : undefined;

    let replay: SessionRestoreReplayPage | undefined;
    if (replaySelection) {
      const goalState = goalStateUuid
        ? goalStatePayloads.get(goalStateUuid)
        : undefined;
      const replayBranchPoints = branchPointsForRecords(index, replayRecords);
      replay = {
        records: replayRecords,
        gaps: index.gaps,
        hasMore: replaySelection.hasMore,
        ...(replaySelection.hasMore && anchorRecordId
          ? { anchorRecordId }
          : {}),
        ...(replayBranchPoints
          ? { branchPointsByAssistantUuid: replayBranchPoints }
          : {}),
        ...(goalState
          ? {
              replay: {
                goalState: goalState.snapshot,
                goalCause: goalState.cause,
              },
            }
          : {}),
      };
    }
    const artifactSnapshot = artifacts.finish();
    const goalRecovery = selectGoalRecoveryFromRecords(goalRecords);
    const replayGoalRecoverySourceUuid =
      goalRecovery.sourceUuid &&
      replaySelection?.index.replayUuids.includes(goalRecovery.sourceUuid)
        ? goalRecovery.sourceUuid
        : undefined;
    await assertIndexSnapshotUnchanged(index, sessionId);
    return {
      sessionId,
      startTime: index.restoreStartTime,
      lastUpdated: index.lastUpdated,
      ...(replay ? { replay } : {}),
      ...(index.sourceReadComplete
        ? restoreSessionSources(sourceRecords, sessionId)
        : { sourcesUnavailable: true as const }),
      ...(artifactSnapshot ? { artifactSnapshot } : {}),
      ...(goalRecords.length > 0 ? { goalRecords } : {}),
      ...(replayGoalRecoverySourceUuid
        ? { goalRecoverySourceUuid: replayGoalRecoverySourceUuid }
        : {}),
    };
  }

  private sideRecordDeps(
    sessionId: string,
    validateFirstRecord?: (
      record: SideRecordFirstOwner,
    ) => boolean | Promise<boolean>,
  ): SideRecordReaderDeps {
    return {
      sessionId,
      filePath: this.getSessionFilePath(sessionId),
      runtimeBaseDir: this.storage.getRuntimeBaseDir(),
      allowPersistedIndexCache: this.allowPersistedIndexCache,
      validateFirstRecord,
      getCachedIndex,
      forEachLineInSnapshot,
      hasSnapshotSignature,
      onSelectedLineRead: selectedLineReadHookForTest,
      createSnapshotUnavailableError: (id) =>
        new SessionTranscriptSnapshotUnavailableError(id),
      isEmptyTranscriptError: (e) => e instanceof EmptySessionTranscriptError,
      isSnapshotUnavailableError: (e) =>
        e instanceof SessionTranscriptSnapshotUnavailableError,
      isTooLargeError: (e) =>
        e instanceof SessionTranscriptTooLargeError
          ? { retryable: e.retryable === true }
          : undefined,
      isPageTooLargeError: (e) =>
        e instanceof SessionTranscriptPageTooLargeError,
    };
  }

  readPersistedWith<T>(
    sessionId: string,
    archiveState: 'active' | 'archived',
    validateFirstRecord: (record: ChatRecord) => boolean | Promise<boolean>,
    reader: (deps: PersistedTranscriptReadDeps) => Promise<T>,
  ): Promise<T> {
    return reader({
      filePath: this.getSessionFilePath(sessionId, archiveState),
      readIndex: (snapshot) =>
        getCachedIndex(snapshot, { allowAutoCompact: false }),
      isMissing: (error) =>
        isFileMissingError(error) ||
        error instanceof EmptySessionTranscriptError,
      validateFirstRecord,
      readRecords: forEachAggregatedRecord,
      readLogicalIndex: async (index) =>
        indexHasManagedHeader(index)
          ? managedPageIndex(
              index,
              await this.readManagedRecords(sessionId, index, {}),
            )
          : index,
      assertUnchanged: (index) =>
        assertIndexSnapshotUnchanged(index, sessionId),
    });
  }

  readSessionSources(
    sessionId: string,
    validateFirstRecord?: (
      record: SideRecordFirstOwner,
    ) => boolean | Promise<boolean>,
  ): Promise<SessionSourcesRestoreState> {
    return readSessionSourcesFromTranscript(
      this.sideRecordDeps(sessionId, validateFirstRecord),
    );
  }

  readGeneratedUiStates(
    sessionId: string,
    validateFirstRecord?: (
      record: SideRecordFirstOwner,
    ) => boolean | Promise<boolean>,
  ): Promise<GeneratedUiStateRestore> {
    return readGeneratedUiStatesFromTranscript(
      this.sideRecordDeps(sessionId, validateFirstRecord),
    );
  }

  async readPage(
    sessionId: string,
    options: SessionTranscriptReadPageOptions = {},
  ): Promise<SessionTranscriptRecordPage> {
    const limit = normalizeLimit(options.limit);
    const maxBytes = normalizeMaxBytes(options.maxBytes);
    const cursor =
      options.cursor !== undefined
        ? (this.cursorCodec?.decode(options.cursor) ??
          decodeSessionTranscriptCursor(options.cursor, this.workspaceCwd))
        : undefined;
    const snapshot =
      options.snapshot !== undefined
        ? this.decodeSnapshot(options.snapshot)
        : undefined;
    if (
      cursor &&
      (options.beforeRecordId !== undefined ||
        options.atRecordId !== undefined ||
        options.snapshot !== undefined ||
        options.direction !== undefined)
    ) {
      throw new InvalidSessionTranscriptCursorError();
    }
    if (
      options.atRecordId !== undefined &&
      (options.beforeRecordId !== undefined ||
        options.direction !== undefined ||
        snapshot === undefined)
    ) {
      throw new InvalidSessionTranscriptCursorError();
    }
    if (
      snapshot !== undefined &&
      options.atRecordId === undefined &&
      options.beforeRecordId === undefined
    ) {
      throw new InvalidSessionTranscriptCursorError();
    }
    if (cursor && cursor.sessionId !== sessionId) {
      debugLogger.debug(
        `cursor session mismatch requested=${sessionId} cursor=${cursor.sessionId}`,
      );
      throw new InvalidSessionTranscriptCursorError();
    }
    if (snapshot && snapshot.sessionId !== sessionId) {
      throw new InvalidSessionTranscriptCursorError();
    }

    options.signal?.throwIfAborted();
    const filePath = this.getSessionFilePath(sessionId);
    const stats = await fsp.stat(filePath);
    options.signal?.throwIfAborted();
    const currentIdentity = fileIdentityFromStats(stats);
    const snapshotSize =
      cursor?.snapshotSize ?? snapshot?.snapshotSize ?? stats.size;
    const fileIdentity =
      cursor?.fileIdentity ?? snapshot?.fileIdentity ?? currentIdentity;
    if (
      stats.size < snapshotSize ||
      !sameFileIdentity(currentIdentity, fileIdentity)
    ) {
      debugLogger.warn(
        `snapshot unavailable session=${sessionId} ` +
          `currentSize=${stats.size} cursorSize=${snapshotSize} ` +
          `currentIdentity=${currentIdentity.dev}:${currentIdentity.ino} ` +
          `cursorIdentity=${fileIdentity.dev}:${fileIdentity.ino}`,
      );
      throw new SessionTranscriptSnapshotUnavailableError(sessionId);
    }
    // A cached index is keyed by the frozen mtime, so an equal-size in-place
    // rewrite would otherwise serve new bytes under the old snapshot; the
    // segment uuid check only catches rewrites of the selected records.
    // Same invariant as readTurnIndexSnapshot and hasSnapshotSignature
    // (allowAppend); kept inline to reuse the stats already taken, keep the
    // graded warn, and let a missing file propagate ENOENT rather than fold
    // into a rewrite error (hasSnapshotSignature returns false on ENOENT).
    // Pure appends (size grew) stay readable. A rewrite before the append is
    // not detected: page bodies are read from the live file at the frozen
    // offsets, so rewritten prefix bytes are served under the frozen cursor
    // even with a warm index (frozen-prefix digest validation is deferred;
    // see the design doc's Compatibility and limits section).
    const frozenLastUpdated = cursor?.lastUpdated ?? snapshot?.lastUpdated;
    if (
      frozenLastUpdated !== undefined &&
      stats.size === snapshotSize &&
      new Date(stats.mtimeMs).toISOString() !== frozenLastUpdated
    ) {
      debugLogger.warn(
        `snapshot unavailable: equal-size rewrite session=${sessionId} ` +
          `frozenUpdated=${frozenLastUpdated} ` +
          `currentUpdated=${new Date(stats.mtimeMs).toISOString()}`,
      );
      throw new SessionTranscriptSnapshotUnavailableError(sessionId);
    }

    const resolvedLastUpdated =
      cursor?.lastUpdated ??
      snapshot?.lastUpdated ??
      new Date(stats.mtimeMs).toISOString();
    if (
      !(await harnessReader.isHarnessFile(filePath, options.signal)) &&
      !options.validateFirstRecord &&
      !options.includeCurrentCursor &&
      (await canUseColdNativeSelect(
        filePath,
        fileIdentity,
        snapshotSize,
        resolvedLastUpdated,
        this.allowPersistedIndexCache
          ? this.storage.getRuntimeBaseDir()
          : undefined,
      ))
    ) {
      const nativeDirection =
        cursor?.direction ??
        options.direction ??
        (options.beforeRecordId !== undefined ? 'backward' : 'forward');
      const nativePage = await tryReadPageWithRustSelect({
        runtimeBaseDir: this.allowPersistedIndexCache
          ? this.storage.getRuntimeBaseDir()
          : undefined,
        sessionId,
        filePath,
        fileIdentity,
        snapshotSize,
        lastUpdated: resolvedLastUpdated,
        cursor,
        frozenLeafUuid: cursor?.leafUuid ?? snapshot?.leafUuid,
        direction: nativeDirection,
        limit,
        maxBytes,
        expandedPageBytes: getExpandedPageBytes(),
        maxLineBytes: getSessionTranscriptMaxLineBytes(),
        beforeRecordId: options.beforeRecordId,
        atRecordId: options.atRecordId,
        cursorVersion: SESSION_TRANSCRIPT_CURSOR_VERSION,
        signal: options.signal,
        onSelectedLineRead: selectedLineReadHookForTest,
        ...makeNativeSelectErrorFactories(),
      });
      if (nativePage.kind === 'ok') {
        noteColdNativeSelectAccess(filePath, fileIdentity, INDEX_CACHE_TTL_MS);
        return nativePage.page;
      }
    }

    const divertedByMarker = hasColdNativeSelectAccess(filePath, fileIdentity);
    const physicalIndex = await getCachedIndex({
      filePath,
      fileIdentity,
      snapshotSize,
      lastUpdated: resolvedLastUpdated,
      runtimeBaseDir: this.storage.getRuntimeBaseDir(),
      allowPersistedIndexCache: this.allowPersistedIndexCache,
      signal: options.signal,
    }).catch((error: unknown) => {
      // The refusal note cleared the diverting marker: retry once natively.
      if (!divertedByMarker || !isIndexBudgetRefusal(error)) throw error;
      return undefined;
    });
    if (physicalIndex === undefined) return this.readPage(sessionId, options);
    options.signal?.throwIfAborted();
    if (options.validateFirstRecord) {
      const [first] = await readAggregatedRecords(
        physicalIndex,
        [physicalIndex.firstRecordUuid],
        options.signal,
      );
      if (!first || !(await options.validateFirstRecord(first))) {
        throw makeSessionTranscriptNotFoundError(sessionId);
      }
    }
    // The physical lines of a Managed log are the authority's wrapper records,
    // so paging that index would hand a client those envelopes as if they were
    // the conversation. Page the projection instead, the way the restore and
    // turn readers already read it.
    const index = indexHasManagedHeader(physicalIndex)
      ? managedPageIndex(
          physicalIndex,
          await this.readManagedRecords(sessionId, physicalIndex, {
            signal: options.signal,
          }),
        )
      : physicalIndex;
    options.signal?.throwIfAborted();
    const frozenLeafUuid = cursor?.leafUuid ?? snapshot?.leafUuid;
    if (frozenLeafUuid !== undefined && frozenLeafUuid !== index.leafUuid) {
      debugLogger.warn(
        `snapshot unavailable: leaf changed session=${sessionId} ` +
          `cursorLeaf=${frozenLeafUuid} indexLeaf=${index.leafUuid}`,
      );
      throw new SessionTranscriptSnapshotUnavailableError(sessionId);
    }

    const direction =
      cursor?.direction ??
      options.direction ??
      (options.beforeRecordId !== undefined ? 'backward' : 'forward');
    let position =
      cursor?.position ??
      (direction === 'backward' ? index.replayUuids.length : 0);
    let activeTelemetry:
      | Awaited<ReturnType<typeof readActiveTelemetry>>
      | undefined;
    const getActiveTelemetry = async () => {
      if (activeTelemetry === undefined) {
        activeTelemetry = await readActiveTelemetry(
          this.storage,
          sessionId,
          index,
        );
        options.signal?.throwIfAborted();
      }
      return activeTelemetry;
    };
    if (!cursor && options.beforeRecordId !== undefined) {
      if (options.beforeRecordId.length === 0) {
        throw new InvalidSessionTranscriptCursorError();
      }
      position = index.replayUuids.indexOf(options.beforeRecordId);
      if (position < 0) {
        position = resolveTelemetryBeforeRecordPosition(
          (await getActiveTelemetry()).sidecar,
          index,
          options.beforeRecordId,
        );
      }
      if (position < 0) {
        throw new InvalidSessionTranscriptCursorError();
      }
    }
    if (!cursor && options.atRecordId !== undefined) {
      if (options.atRecordId.length === 0) {
        throw new InvalidSessionTranscriptTurnAnchorError();
      }
      const navigationOrdinal = index.byUuid.get(
        options.atRecordId,
      )?.navigationOrdinal;
      const turn =
        navigationOrdinal === undefined
          ? undefined
          : index.navigationTurns[navigationOrdinal];
      if (!turn || turn.turnId !== options.atRecordId) {
        throw new InvalidSessionTranscriptTurnAnchorError();
      }
      position = turn.replayPosition;
    }
    if (position > index.replayUuids.length) {
      debugLogger.debug(
        `cursor position out of range session=${sessionId} ` +
          `position=${position} replay=${index.replayUuids.length}`,
      );
      throw new InvalidSessionTranscriptCursorError();
    }
    const backwardPage =
      direction === 'backward'
        ? selectBackwardPageUuids(index, sessionId, position, limit, maxBytes)
        : undefined;
    const anchoredPage =
      options.atRecordId !== undefined
        ? selectAnchoredPageUuids(
            index,
            sessionId,
            position,
            limit,
            maxBytes,
            getExpandedPageBytes(),
          )
        : undefined;
    const pageUuids =
      backwardPage?.uuids ??
      anchoredPage?.uuids ??
      selectPageUuids(index, position, limit, maxBytes);
    let pageStartPosition = anchoredPage?.startPosition ?? position;
    let nextPosition =
      backwardPage?.nextPosition ?? pageStartPosition + pageUuids.length;
    const restoredPage = await readRestoredPageRecords({
      pageUuids,
      direction,
      maxBytes,
      expandedPageBytes: getExpandedPageBytes(),
      anchorUuid: options.atRecordId,
      pageStartPosition,
      nextPosition,
      backwardStartPosition: backwardPage?.nextPosition,
      forEachRecord: (uuids, onRecord) =>
        forEachAggregatedRecord(index, [...uuids], onRecord, options.signal),
    });
    options.signal?.throwIfAborted();
    ({ pageStartPosition, nextPosition } = restoredPage);
    const records = await mergePageTelemetry(
      this.storage,
      sessionId,
      index,
      restoredPage.records,
      activeTelemetry,
    );
    options.signal?.throwIfAborted();
    const pageBranchPoints = branchPointsForRecords(index, records);
    const backwardGoalState =
      direction === 'backward' || options.atRecordId !== undefined
        ? await readGoalStatePayloadBeforePosition(
            index,
            options.atRecordId !== undefined ? pageStartPosition : nextPosition,
            options.signal,
          )
        : undefined;
    const hasMore =
      direction === 'backward'
        ? nextPosition > 0
        : nextPosition < index.replayUuids.length;
    const cursorState: SessionTranscriptCursorState = {
      v: SESSION_TRANSCRIPT_CURSOR_VERSION,
      sessionId,
      fileIdentity: index.fileIdentity,
      snapshotSize: index.snapshotSize,
      position,
      ...(direction === 'backward' ? { direction } : {}),
      leafUuid: index.leafUuid,
      startTime: index.startTime,
      lastUpdated: index.lastUpdated,
    };

    debugLogger.debug(
      `read page session=${sessionId} position=${position} ` +
        `nextPosition=${nextPosition} records=${records.length} ` +
        `hasMore=${hasMore}`,
    );

    return {
      sessionId,
      filePath,
      records,
      gaps: index.gaps,
      hasMore,
      ...(direction === 'backward' ? { direction: 'backward' as const } : {}),
      ...(options.includeCurrentCursor && { currentCursorState: cursorState }),
      ...(hasMore && {
        nextCursorState: { ...cursorState, position: nextPosition },
      }),
      ...(backwardGoalState
        ? {
            replay: {
              goalState: backwardGoalState.snapshot,
              goalCause: backwardGoalState.cause,
            },
          }
        : cursor?.replay !== undefined
          ? { replay: cursor.replay }
          : {}),
      startTime: index.startTime,
      lastUpdated: index.lastUpdated,
      ...(pageBranchPoints
        ? { branchPointsByAssistantUuid: pageBranchPoints }
        : {}),
      ...(options.atRecordId !== undefined
        ? {
            targetRecordId: options.atRecordId,
            hasOlder: pageStartPosition > 0,
          }
        : {}),
    };
  }
}

export function resetSessionTranscriptIndexCacheForTest(): void {
  lastUserPromptScopes.clear();
  lastUserPromptUpdates.clear();
  clearWarmPromptPrefixCache();
  setPromptTimeChunkDigestMinBytesForTesting(undefined);
  indexCache.clear();
  clearTurnProjectionCache();
  clearSideRecordUnavailableCache();
  resetNativeTranscriptSelectForTest();
  resetColdNativeSelectWarmStateForTest();
  setTurnProjectionModeHookForTest(undefined);
  cursorHmacKeys.clear();
  indexCacheMaxBytesForTest = undefined;
  indexCacheOversizedMaxBytesForTest = undefined;
  configuredIndexCacheMaxBytes = undefined;
  configuredIndexCacheOversizedMaxBytes = undefined;
  maxIndexEstimateBytesForTest = undefined;
  availableHeapBudgetForTest = undefined;
  maxLineBytesForTest = undefined;
  maxAllReplayBytesForTest = undefined;
  expandedPageBytesForTest = undefined;
  cooperativeReadByteBudgetForTest = undefined;
  cooperativeReadTimeBudgetMsForTest = undefined;
  cooperativeYieldHookForTest = undefined;
  selectedLineReadHookForTest = undefined;
  indexBuildCompleteHookForTest = undefined;
  setSessionTranscriptMaxConcurrentBuildsForTest(undefined);
  indexBuildModeHookForTest = undefined;
  promptTimeScanModeHookForTest = undefined;
  readStreamBytesHookForTest = undefined;
  maxPromptTailRecordsForTest = undefined;
  resetPersistedTranscriptIndexCacheConfigForTest();
  resetPersistedTranscriptWriteSchedulerForTest();
  clearSessionTelemetrySidecarCacheForTest();
  noteAdmission();
}

export {
  flushPersistedTranscriptWrites as flushPersistedTranscriptIndexWrites,
  setPersistedTranscriptWriteDebounceMsForTest as setSessionTranscriptPersistedIndexWriteDebounceMsForTest,
  getSideRecordUnavailableCacheStatsForTest as getSessionTranscriptSideRecordCacheStatsForTest,
  getTurnProjectionCacheStatsForTest as getSessionTranscriptTurnProjectionCacheStatsForTest,
  persistedTranscriptIndexCacheDir as getSessionTranscriptPersistedIndexCacheDirForTest,
  persistedTranscriptIndexCachePath as getSessionTranscriptPersistedIndexCachePathForTest,
  persistedTranscriptTurnProjectionCachePath as getSessionTranscriptTurnProjectionCachePathForTest,
  setPersistedTranscriptIndexBodyDecodeHookForTest as setSessionTranscriptPersistedIndexBodyDecodeHookForTest,
  setPersistedTranscriptIndexCacheMinBytesForTest as setSessionTranscriptPersistedIndexCacheMinBytesForTest,
  setTurnProjectionModeHookForTest as setSessionTranscriptTurnProjectionModeHookForTest,
  type TurnProjectionModeEvent,
};

export {
  getSessionTranscriptBuildSemaphoreStatsForTest,
  prefetchTranscriptPromptTime,
  setSessionTranscriptMaxConcurrentBuildsForTest,
};

export function setSessionTranscriptIndexBuildModeHookForTest(
  hook: ((event: TranscriptIndexBuildModeEvent) => void) | undefined,
): void {
  indexBuildModeHookForTest = hook;
}

export function setSessionTranscriptPromptTimeScanModeHookForTest(
  hook: ((event: PromptTimeScanModeEvent) => void) | undefined,
): void {
  promptTimeScanModeHookForTest = hook;
}

export function setSessionTranscriptReadStreamBytesHookForTest(
  hook: ((event: TranscriptReadStreamBytesEvent) => void) | undefined,
): void {
  readStreamBytesHookForTest = hook;
}

export function setSessionTranscriptMaxPromptTailRecordsForTest(
  maxRecords: number | undefined,
): void {
  maxPromptTailRecordsForTest = maxRecords;
}

export function clearSessionTranscriptIndexCacheEntriesForTest(): void {
  indexCache.clear();
  clearTurnProjectionCache();
}

export function setSessionTranscriptCooperativeReadBudgetForTest(
  byteBudget: number,
  timeBudgetMs: number,
  onYield?: () => void | Promise<void>,
): void {
  cooperativeReadByteBudgetForTest = byteBudget;
  cooperativeReadTimeBudgetMsForTest = timeBudgetMs;
  cooperativeYieldHookForTest = onYield;
}

export function setSessionTranscriptIndexBuildCompleteHookForTest(
  hook: (filePath: string) => void | Promise<void>,
): void {
  indexBuildCompleteHookForTest = hook;
}

export function setSessionTranscriptSelectedLineReadHookForTest(
  hook: (offset: number, length: number) => void | Promise<void>,
): void {
  selectedLineReadHookForTest = hook;
}

export function setSessionTranscriptIndexCacheMaxBytesForTest(
  maxBytes: number,
): void {
  indexCacheMaxBytesForTest = maxBytes;
  pruneCache();
}

export function setSessionTranscriptIndexCacheOversizedMaxBytesForTest(
  maxBytes: number,
): void {
  indexCacheOversizedMaxBytesForTest = maxBytes;
  pruneCache();
}

export function setSessionTranscriptAvailableHeapBudgetForTest(
  maxBytes: number | undefined,
): void {
  availableHeapBudgetForTest = maxBytes;
}

export function setSessionTranscriptMaxIndexEstimateBytesForTest(
  maxBytes: number | undefined,
): void {
  maxIndexEstimateBytesForTest = maxBytes;
}

export function setSessionTranscriptMaxLineBytesForTest(
  maxBytes: number | undefined,
): void {
  maxLineBytesForTest = maxBytes;
}

export function setSessionTranscriptMaxAllReplayBytesForTest(
  maxBytes: number | undefined,
): void {
  maxAllReplayBytesForTest = maxBytes;
}

export function setSessionTranscriptExpandedPageBytesForTest(
  maxBytes: number,
): void {
  expandedPageBytesForTest = maxBytes;
}

export function getSessionTranscriptIndexCacheStatsForTest(): {
  entries: number;
  byteSize: number;
} {
  return {
    entries: indexCache.size,
    byteSize: getIndexCacheBytes(),
  };
}
