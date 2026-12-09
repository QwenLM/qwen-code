/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import type { GoalRecoveryRecord } from '../goals/goal-persistence.js';
import type { UiEvent } from '../telemetry/uiTelemetry.js';
import type { HistoryGap } from '../utils/conversation-chain.js';
import type { TelemetryDeletionIds } from '../utils/message-group-deletion.js';
import type {
  ChatRecord,
  SessionApprovalModeRecordPayload,
  SessionModelRecordPayload,
  SessionWorkflowModeRecordPayload,
  TitleSource,
} from './chatRecordingService.js';
import type { AttributionSnapshot } from './commitAttribution.js';
import type { FileHistorySnapshot } from './fileHistoryService.js';
import type { RebuiltSessionArtifactSnapshot } from './session-artifact-persistence.js';
import type {
  SessionExecutionEngine,
  SessionExecutionEngineState,
} from './session-execution-engine.js';
import type { SessionNotesState } from './session-notes-state.js';
import type { ResumeTokenCounts } from './session-resume-token-counts.js';
import type { SessionSourcesRestoreState } from './session-sources.js';
import type { PersistedTranscriptFileIdentity as SessionTranscriptFileIdentity } from './session-transcript-index-cache.js';

export const SESSION_TRANSCRIPT_CURSOR_VERSION = 1 as const;
export const SESSION_TRANSCRIPT_TURN_INDEX_VERSION = 1 as const;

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

export type SessionTranscriptLimitDimension =
  | 'snapshot'
  | 'line'
  | 'index'
  | 'replay'
  | 'artifact_library';

export class SessionTranscriptTooLargeError extends Error {
  readonly dimension: SessionTranscriptLimitDimension;
  readonly measuredBytes?: number;
  readonly retryable?: boolean;

  constructor(
    readonly sessionId: string,
    readonly snapshotSize: number,
    readonly maxBytes: number,
    details?: {
      dimension?: SessionTranscriptLimitDimension;
      measuredBytes?: number;
      retryable?: boolean;
    },
  ) {
    const dimension = details?.dimension ?? 'snapshot';
    const measuredBytes = details?.measuredBytes;
    const message =
      dimension === 'snapshot'
        ? `Transcript snapshot for session ${sessionId} is too large to index (${snapshotSize} bytes, max ${maxBytes} bytes)`
        : `Transcript ${dimension} for session ${sessionId} exceeds limit (${measuredBytes ?? snapshotSize} bytes, max ${maxBytes} bytes; file size ${snapshotSize} bytes)`;
    super(message);
    this.name = 'SessionTranscriptTooLargeError';
    this.dimension = dimension;
    if (measuredBytes !== undefined) {
      this.measuredBytes = measuredBytes;
    }
    if (details?.retryable !== undefined) {
      this.retryable = details.retryable;
    }
  }
}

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

export interface SessionTranscriptCursorState {
  v: typeof SESSION_TRANSCRIPT_CURSOR_VERSION;
  sessionId: string;
  fileIdentity: SessionTranscriptFileIdentity;
  snapshotSize: number;
  position: number;
  /** Omitted for legacy oldest-to-newest cursors. */
  direction?: 'backward';
  leafUuid: string;
  startTime: string;
  lastUpdated: string;
  replay?: unknown;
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
}

export interface SessionTranscriptTurnIndexPage {
  v: typeof SESSION_TRANSCRIPT_TURN_INDEX_VERSION;
  sessionId: string;
  snapshot: string;
  totalTurns: number;
  start: number;
  turns: SessionTranscriptNavigationTurn[];
  startTime?: string;
  lastUpdated?: string;
}

export interface SessionTranscriptReadPageOptions {
  cursor?: string;
  /** Start a forward page containing this navigation turn record. */
  atRecordId?: string;
  /** Freeze an explicit anchor to a turn-index snapshot. */
  snapshot?: string;
  /** Start a newest-to-oldest snapshot immediately before this active record. */
  beforeRecordId?: string;
  /** Start at the persisted tail and page newest-to-oldest. */
  direction?: 'backward';
  limit?: number;
  maxBytes?: number;
  signal?: AbortSignal;
}

export interface SessionTranscriptRecordPage {
  sessionId: string;
  filePath: string;
  records: ChatRecord[];
  gaps: HistoryGap[];
  hasMore: boolean;
  direction?: 'backward';
  nextCursorState?: SessionTranscriptCursorState;
  replay?: unknown;
  startTime: string;
  lastUpdated: string;
  branchPointsByAssistantUuid?: Readonly<Record<string, string>>;
  targetRecordId?: string;
  hasOlder?: boolean;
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
    sessionNotes?: SessionNotesState;
    lastCompletedUuid: string;
    turnParentUuids: Array<string | null>;
    turnPromptIds?: Array<string | undefined>;
    turnDaemonPromptIds?: Array<string | undefined>;
    customTitle?: string;
    titleSource?: TitleSource;
    parentSessionId?: string;
    sourceType?: string;
    sourceId?: string;
    sessionModel?: SessionModelRecordPayload;
    sessionApprovalMode?: SessionApprovalModeRecordPayload;
    sessionWorkflowMode?: SessionWorkflowModeRecordPayload;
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

export interface RestoreProjectionReadOptions {
  validateFirstRecord?: (record: ChatRecord) => boolean | Promise<boolean>;
  signal?: AbortSignal;
}

export interface LastUserPromptReadOptions {
  preferCache?: boolean;
  signal?: AbortSignal;
  allowSidecarWrite?: boolean;
  validateFirstRecord?: (
    record: Pick<ChatRecord, 'sessionId' | 'cwd'>,
  ) => boolean | Promise<boolean>;
}

export interface LastUserPromptSnapshot {
  lastUserPromptAt?: string;
  firstRecordOwner?: Pick<ChatRecord, 'sessionId' | 'cwd'>;
}

export function assertManagedProjectedBodyBudget(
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
