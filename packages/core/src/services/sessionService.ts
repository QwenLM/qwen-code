/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  getRustSessionScanMinFiles,
  scanCatalogWithRust,
  scanProjectIdsWithRust,
  type RustCatalogEntry,
} from './session-scanner.js';
import {
  restoreSessionSources,
  type SessionSourcesRestoreState,
} from './session-sources.js';
import {
  restoreGeneratedUiStates,
  type GeneratedUiStateRestore,
} from './generated-ui-state.js';

import { Storage } from '../config/storage.js';
import {
  commitUsageBeforeTranscriptDeletion,
  prepareUsageBeforeTranscriptDeletion,
  type PreparedUsageBeforeTranscriptDeletion,
} from './usageHistoryService.js';
import { getProjectHash } from '../utils/paths.js';
import {
  extractWorktreeFromPath,
  validateWorktreeRoot,
} from '../utils/worktree-root.js';
import { atomicWriteFileSync } from '../utils/atomicFileWrite.js';
import path from 'node:path';
import fs from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import type { Content, Part } from '@google/genai';
import * as jsonl from '../utils/jsonl-utils.js';
import type { HistoryGap } from '../utils/conversation-chain.js';
import {
  isGeneratedUiStateRecord,
  isLifecycleUiTelemetryEvent,
  isTranscriptConversationRecord,
  prepareTranscriptRecords,
  selectActiveGeneratedUiStateRecordUuids,
} from '../utils/transcript-records.js';
import { projectUserTranscriptForDisplay } from '../utils/transcript-records.js';
import type {
  ChatRecord,
  CustomTitleRecordPayload,
  FileHistorySnapshotRecordPayload,
  TitleSource,
  UiTelemetryRecordPayload,
  UserPromptRecordPayload,
} from './chatRecordingService.js';
import type { FileHistorySnapshot } from './fileHistoryService.js';
import {
  deserializeSnapshots,
  FILE_HISTORY_DIR,
  serializeSnapshot,
} from './fileHistoryService.js';
import {
  readFileHistorySnapshotPayload,
  SessionFileHistoryAccumulator,
} from './session-file-history-state.js';
import { uiTelemetryService, type UiEvent } from '../telemetry/uiTelemetry.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { hasVerifiableInode } from '../utils/file-identity.js';
import {
  isUnverifiableIdentityError,
  openNoFollow,
} from '../utils/no-follow-open.js';
import {
  clearRuntimeStatus,
  classifyRuntimeStatus,
  readRuntimeStatus,
} from '../utils/runtimeStatus.js';
import {
  LITE_READ_BUF_SIZE,
  extractLastJsonStringFields,
  isManagedExecutionTranscriptSync,
  isManagedOwnerRecord,
  isManagedSessionTranscriptSync,
  managedSessionResourceRoot,
  readManagedSessionTitleInfoSync,
  readManagedSessionSourceSync,
  readLastJsonStringFieldSync,
  readLastMatchingLineFieldSync,
  readSessionTitleInfoFromFileSync,
  type MatchingRecordFieldReader,
} from '../utils/sessionStorageUtils.js';
import {
  isSessionArtifactRecord,
  SESSION_ARTIFACT_PERSISTENCE_VERSION,
  getWebPreviewSnapshotId,
  hasDisqualifyingArtifactJournalWarning,
  isRestorablePersistedArtifact,
  type PersistedSessionArtifact,
  rebuildSessionArtifactSnapshot,
  remapSessionArtifactPayloadForFork,
  selectActiveSideArtifactRecordUuids,
  type RebuiltSessionArtifactSnapshot,
} from './session-artifact-persistence.js';
import { SessionOrganizationService } from './session-organization-service.js';
import {
  readDeletedTelemetryIds,
  TELEMETRY_DELETION_FIELDS,
  type TelemetryDeletionIds,
} from '../utils/message-group-deletion.js';
import {
  acquireSessionArchiveWriteLock,
  advanceSessionArchiveGeneration,
  assertSessionArchiveReadIdentity,
  readSessionArchiveReadIdentity,
  type SessionArchiveReadIdentity,
} from './session-archive-write-fence.js';
import {
  moveSessionPrSidecar,
  readSessionPrsDetailed,
} from './session-pr-service.js';
import {
  deleteSessionGoalSidecar,
  moveSessionGoalSidecar,
} from './session-goal-sidecar.js';
import {
  moveSessionTitleSidecar,
  readSessionTitleSidecar,
  removeSessionTitleSidecar,
  sessionTitleSidecarPath,
  truncateTitleForList,
  writeSessionTitleSidecar,
  type SessionTitleSidecar,
} from './session-title-sidecar.js';
import {
  moveSessionBranchSidecar,
  removeSessionBranchSidecar,
  sessionBranchSidecarPath,
} from './session-branch-sidecar.js';
import {
  moveSessionArtifactSummarySidecar,
  readSessionArtifactSummarySidecar,
  removeSessionArtifactSummarySidecar,
  sessionArtifactSummarySidecarPath,
  writeSessionArtifactSummarySidecar,
} from './session-artifact-summary-sidecar.js';
import {
  moveSessionPromptTimeSidecar,
  removeSessionPromptTimeSidecar,
  sessionPromptTimeSidecarPath,
} from './session-prompt-time-sidecar.js';
import {
  deleteArtifactSnapshot,
  retainArtifactSnapshot,
} from '../tools/artifact/artifact-snapshots.js';
import {
  getSessionTranscriptMaxLineBytes,
  SESSION_TRANSCRIPT_MAX_INDEX_BYTES,
  SessionTranscriptReader,
  SessionTranscriptTooLargeError,
  type SelectiveSessionRestoreOptions,
  type SessionLiveRestoreProjection,
  type SessionRestoreProjection,
} from './session-transcript-reader.js';
import { SessionExecutionEngineError } from './session-execution-engine.js';
import {
  getSessionWriterLockPath,
  SessionWriterError,
  SessionWriterLease,
  SessionTranscriptChangedError,
  SessionTranscriptIdentityUnavailableError,
  SessionWriterUnavailableError,
  type SealedManagedMaintenanceLease,
  type SessionWriterProcessKind,
} from './session-writer-lease.js';
import {
  parseBranchCheckpointPayload,
  resolveBranchPoints,
} from './branch-points.js';
import { recoverGoalFromRecords } from '../goals/goal-persistence.js';
import { findRunningLegacyGoalCard } from '../goals/goal-legacy-cards.js';
import { parseGoalStateRecordPayloadV2 } from '../goals/goal-reducer.js';
export {
  buildApiHistoryFromConversation,
  findApiHistoryPromptIndex,
  getApiHistoryPromptId,
  markApiHistoryPrompt,
  type BuildApiHistoryOptions,
} from './session-api-history.js';
import {
  getResumeTokenCounts,
  type ResumeTokenCounts,
} from './session-resume-token-counts.js';
export {
  getResumePromptTokenCount,
  getResumeTokenCounts,
  type ResumeTokenCounts,
} from './session-resume-token-counts.js';

const debugLogger = createDebugLogger('SESSION');

const SESSION_RELINK_SCAN_MAX_PROJECTS = 5000;
const SESSION_RELINK_ARTIFACT_SUFFIXES = [
  '.jsonl',
  '.runtime.json',
  '.worktree.json',
  '.pr.json',
  '.ledger.jsonl',
  '.title.json',
  '.prompt-time.json',
  '.branch.json',
  '.artifacts.json',
  '.goal.json',
] as const;

export type SessionRelinkBlockedReason =
  | 'active_writer'
  | 'unsupported_artifacts'
  | 'writer_status_unknown'
  | 'invalid_transcript'
  | 'managed_session'
  | 'source_directory_exists'
  | 'source_unavailable'
  | 'target_conflict'
  | 'scan_incomplete';

interface SessionRelinkFileIdentity {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

interface SessionRelinkArtifact {
  sourcePath: string;
  targetPath: string;
  sourceData: Buffer;
  data: Buffer;
  mode: number;
  identity: SessionRelinkFileIdentity;
}

export interface SessionRelinkCandidate {
  sessionId: string;
  recordedCwd: string;
  sourceTranscriptPath: string;
  sourceChatsDir: string;
  identity: SessionRelinkFileIdentity;
}

export type SessionRelinkLookupResult =
  | { status: 'not_found' }
  | { status: 'candidate'; candidate: SessionRelinkCandidate }
  | {
      status: 'ambiguous';
      matches: Array<{ recordedCwd?: string; transcriptPath: string }>;
    }
  | {
      status: 'blocked';
      reason: SessionRelinkBlockedReason;
      recordedCwd?: string;
      detail?: string;
    };

export type SessionRelinkMutationResult =
  | { status: 'relinked' }
  | {
      status: 'blocked';
      result: Extract<
        SessionRelinkLookupResult,
        { status: 'blocked' | 'ambiguous' }
      >;
    };

type RelinkTranscriptReadResult =
  | { status: 'valid'; recordedCwd: string }
  | { status: 'invalid' }
  | { status: 'unavailable'; detail: string };

function relinkFileIdentity(stats: fs.Stats): SessionRelinkFileIdentity {
  return {
    dev: stats.dev,
    ino: stats.ino,
    size: stats.size,
    mtimeMs: stats.mtimeMs,
    ctimeMs: stats.ctimeMs,
  };
}

function sameRelinkFileIdentity(
  left: SessionRelinkFileIdentity,
  right: SessionRelinkFileIdentity,
): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs
  );
}

function remapRelinkPath(
  value: unknown,
  oldRoot: string,
  newRoot: string,
): unknown {
  if (typeof value !== 'string') return value;
  const relative = path.relative(oldRoot, value);
  if (relative === '') return newRoot;
  if (
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return value;
  }
  return path.join(newRoot, relative);
}

function isManagedFirstRecord(record: ChatRecord): boolean {
  // New Managed logs write the execution-engine marker before the header.
  return (
    record.subtype === 'managed_session_header_v1' ||
    isManagedOwnerRecord(record)
  );
}

export class BranchPointInvalidError extends Error {
  constructor(readonly recordId: string) {
    super(`Invalid or inactive branch point: ${recordId}`);
    this.name = 'BranchPointInvalidError';
  }
}

export class SessionForkSourceUnavailableError extends Error {
  constructor(readonly sessionId: string) {
    super(`Source session not found or empty: ${sessionId}`);
    this.name = 'SessionForkSourceUnavailableError';
  }
}

export interface ForkSessionOptions {
  atRecordId?: string;
  title?: string;
  source?: { sourceType: string; sourceId?: string };
}

/**
 * Session item for list display.
 * Contains essential info extracted from the first record of a session file.
 */
export interface SessionListItem {
  /** Unique session identifier */
  sessionId: string;
  /** Working directory at session start */
  cwd: string;
  /** ISO 8601 timestamp when session started */
  startTime: string;
  /** File modification time (used for ordering and pagination) */
  mtime: number;
  /** First user prompt text (truncated for display) */
  prompt: string;
  /** Git branch at session start, if available */
  gitBranch?: string;
  /** Full path to the session file */
  filePath: string;
  /**
   * Number of unique-UUID user/assistant messages, when known. Listing
   * does NOT compute this — counting requires a full readline pass over
   * the JSONL and was the dominant cost of `listSessions` once a project
   * accumulated many sessions. Use {@link SessionService.countSessionMessages}
   * (or compute from the resumed conversation) when the count is needed.
   */
  messageCount?: number;
  /** Custom title set via /rename or auto-generated by the title service, if any */
  customTitle?: string;
  /**
   * Goal objective used when neither a title nor a prompt is available.
   *
   * Deliberately scoped to the /resume picker for now. Session-label
   * precedence (title > prompt > goal objective) is still resolved by each
   * consumer, so the other label surfaces keep their degraded rendering of a
   * Goal-only session: the ACP `ListSessions` title, the serve summaries'
   * `displayName`, `@`-completion labels, and `qwen sessions list`. Unifying
   * them means resolving the label once here — a computed `displayName` on
   * this interface, or a shared `sessionDisplayName(item)` helper — and
   * widening `serve/server/session-list.ts`'s `toSummary` parameter to carry
   * the field. That is a separate change; until it lands, do not assume a
   * consumer reads this.
   */
  goalObjective?: string;
  /**
   * Source of {@link customTitle}. `undefined` on legacy records without a
   * source field — consumers should treat `undefined` and `'manual'` the
   * same way for display (full-contrast). UI affordances like dimming are
   * reserved for `'auto'` so users can tell a model guess from a name they
   * chose.
   */
  titleSource?: TitleSource;
  /** Id of the session that spawned this one (via `create_sub_session`), if
   * any. Read from the transcript's `parent_session` record. Absent for a
   * top-level session. */
  parentSessionId?: string;
  /** Immutable creator attribution read from `session_source`. */
  sourceType?: string;
  /** Optional source-specific identifier paired with `sourceType`. */
  sourceId?: string;
  /** True when the item was read from the archive directory. */
  isArchived?: boolean;
}

export type SessionArchiveState = 'active' | 'archived';

export type SessionLocation = SessionArchiveState | 'conflict' | undefined;

interface MaintainableSessionFileIdentity {
  state: SessionArchiveState;
  filePath: string;
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

interface MaintainableSessionSnapshot {
  location: SessionLocation;
  identities: MaintainableSessionFileIdentity[];
}

const MAX_MAINTAINABLE_FIRST_RECORD_CODE_UNITS = 1024 * 1024;

export class SessionStorageEntryError extends Error {
  override readonly name = 'SessionStorageEntryError';

  constructor(
    readonly sessionId: string,
    readonly reason:
      | 'non_regular'
      | 'foreign_project'
      | 'unknown_project'
      | 'ambiguous_project',
  ) {
    super(
      reason === 'non_regular'
        ? `Session storage entry for "${sessionId}" is not a regular file.`
        : reason === 'foreign_project'
          ? `Session "${sessionId}" belongs to a different workspace.`
          : `Session "${sessionId}" does not have unambiguous workspace ownership.`,
    );
  }
}

export type SessionMoveRefusal =
  | 'not_found'
  | 'archived'
  | 'worktree'
  | 'managed'
  | 'channel'
  | 'artifact_snapshot'
  | 'attachments'
  | 'scheduled_task'
  | 'cross_device'
  | 'subagent_conflict'
  | 'target_exists';

export class SessionMoveError extends Error {
  override readonly name = 'SessionMoveError';

  constructor(
    readonly sessionId: string,
    readonly reason: SessionMoveRefusal,
  ) {
    super(`Session "${sessionId}" cannot be moved: ${reason}.`);
  }
}

export class SessionTranscriptDurabilityError extends Error {
  override readonly name = 'SessionTranscriptDurabilityError';

  constructor(options: { cause: unknown }) {
    super('Session transcript deletion durability could not be confirmed.', {
      cause: options.cause,
    });
  }
}

export class SessionArtifactLibraryError extends Error {
  override readonly name = 'SessionArtifactLibraryError';

  constructor(
    readonly sessionId: string,
    readonly code:
      | 'session_transcript_corrupt'
      | 'artifact_mutation_requires_managed_authority',
    message: string,
  ) {
    super(message);
  }
}

export interface SessionTranscriptParentIdentity {
  device: number;
  inode: number;
  inodeVerifiable: boolean;
}

export class SessionIdCaseConflictError extends Error {
  override readonly name = 'SessionIdCaseConflictError';

  // `candidateSessionId` is set only when one exact spelling was found
  // persisted in both active and archived states, so callers can re-check
  // the persisted spelling instead of the request-case id. `reason`
  // separates a genuinely conflicted pair from a single transcript whose
  // head is unreadable yet still occupies the id.
  constructor(
    readonly sessionId: string,
    readonly candidateSessionId?: string,
    readonly reason:
      'case_conflict' | 'unreadable_transcript' = 'case_conflict',
  ) {
    super(
      reason === 'unreadable_transcript'
        ? `Session "${candidateSessionId ?? sessionId}" is persisted but its transcript head is unreadable.`
        : candidateSessionId === undefined
          ? `Multiple persisted sessions match "${sessionId}" by case.`
          : `Session "${candidateSessionId}" is persisted in both active and archived states.`,
    );
  }
}

const SESSION_CURSOR_SEPARATOR = '|';

/** Encodes the total-order position of the last item on a page. */
function formatSessionCursor(mtime: number, name: string): string {
  return `${mtime}${SESSION_CURSOR_SEPARATOR}${name}`;
}

/**
 * Decodes a pagination cursor into a position in the listSessions order.
 *
 * A bare number is the legacy mtime-only cursor; `"<mtime>|<name>"` also pins
 * the position inside a group of files that share an mtime, which a timestamp
 * alone cannot do.
 */
function parseSessionCursor(cursor: number | string): {
  mtime: number;
  name?: string;
} {
  if (typeof cursor === 'number') return { mtime: cursor };
  const separator = cursor.indexOf(SESSION_CURSOR_SEPARATOR);
  if (separator === -1) return { mtime: Number(cursor) };
  return {
    mtime: Number(cursor.slice(0, separator)),
    name: cursor.slice(separator + 1),
  };
}

/**
 * Pagination options for listing sessions.
 */
export interface ListSessionsOptions {
  /**
   * Cursor for pagination, as returned by {@link ListSessionsResult.nextCursor}.
   * Either the composite `"<mtime>|<name>"` form, or the legacy numeric mtime
   * of the last item from the previous page (items with mtime < cursor).
   * If undefined, starts from the most recent.
   */
  cursor?: number | string;
  /**
   * Maximum number of items to return.
   * @default 20
   */
  size?: number;
  /**
   * Which session directory to list.
   * @default 'active'
   */
  archiveState?: SessionArchiveState;
  /** Aborts an in-progress catalog scan. */
  signal?: AbortSignal;
  /** Omits records carrying any of these immutable creator attributions. */
  excludeSourceTypes?: readonly string[];
  /** Use the bounded reader for daemon catalog scans. */
  forCatalog?: boolean;
}

interface CatalogTranscriptMetadata {
  records: ChatRecord[];
  source: { parentSessionId?: string; sourceType?: string; sourceId?: string };
  title: { title?: string; source?: TitleSource };
}

/**
 * Result of listing sessions with pagination info.
 */
export interface ListSessionsResult {
  /** Session items for this page */
  items: SessionListItem[];
  /**
   * Cursor for next page: the `"<mtime>|<name>"` of the last item returned.
   * The name is what makes the cursor unique when several files share an
   * mtime. Undefined if no more items.
   */
  nextCursor?: number | string;
  /** Whether there are more items after this page */
  hasMore: boolean;
  /** Count of transcripts handled by the legacy reader during a catalog scan. */
  catalogReadFallbacks?: number;
}

/**
 * Aggregate persisted-session counts for a workspace.
 *
 * Built by scanning local JSONL files. This is intentionally separate from
 * {@link listSessions} so paginated list callers are not forced into a full
 * disk walk.
 */
export interface SessionInfoCounts {
  /** Persisted active (non-archived) sessions belonging to this project. */
  active: number;
  /** Persisted archived sessions belonging to this project. */
  archived: number;
  /** `active + archived`. */
  total: number;
  /**
   * True when the scan could not classify every candidate session file, so
   * counts may be lower than the true population.
   */
  truncated: boolean;
}

/**
 * Result of removing multiple sessions.
 */
export interface RemoveSessionsResult {
  removed: string[];
  notFound: string[];
  errors: Array<{ sessionId: string; error: Error }>;
}

export interface RemoveSessionOptions {
  assertStorageUnchanged?: () => Promise<void>;
  assertCanMutate?: () => void;
  assertCleanupOwned?: () => void;
  onlyIfSubSessionStartup?: boolean;
}

export interface ArchiveSessionsResult {
  archived: string[];
  alreadyArchived: string[];
  resolvedConflicts: string[];
  notFound: string[];
  errors: Array<{ sessionId: string; error: Error }>;
}

export interface ArchiveSessionsOptions {
  knownLocation?: 'active';
  resolveConflicts?: boolean;
  assertStorageUnchanged?: () => Promise<void>;
  assertCanMutate?: () => void;
  assertCleanupOwned?: () => void;
}

export interface UnarchiveSessionsResult {
  unarchived: string[];
  alreadyActive: string[];
  resolvedConflicts: string[];
  notFound: string[];
  errors: Array<{ sessionId: string; error: Error }>;
}

export interface UnarchiveSessionsOptions {
  knownLocation?: 'archived';
  resolveConflicts?: boolean;
  assertStorageUnchanged?: () => Promise<void>;
  assertCanMutate?: () => void;
  assertCleanupOwned?: () => void;
}

export interface SessionServiceOptions {
  onWarning?: (message: string) => void;
  runtimeBaseDir?: string;
  worktreeRoot?: string;
}

/**
 * Complete conversation reconstructed from ChatRecords.
 * Used for resuming sessions and API compatibility.
 */
export interface ConversationRecord {
  sessionId: string;
  projectHash: string;
  startTime: string;
  lastUpdated: string;
  /** Messages in chronological order (reconstructed from tree) */
  messages: ChatRecord[];
}

/**
 * Data structure for resuming an existing session.
 */
export interface ResumedSessionData
  extends SessionSourcesRestoreState, TelemetryDeletionIds {
  conversation: ConversationRecord;
  filePath: string;
  /** The archive fence observed by the active transcript read. */
  archiveReadIdentity?: SessionArchiveReadIdentity;
  /** UUID of the last completed message - new messages should use this as parentUuid */
  lastCompletedUuid: string | null;
  /** Deserialized file history snapshots for resume (enables /rewind across sessions) */
  fileHistorySnapshots?: FileHistorySnapshot[];
  /** Persisted session artifact metadata reconstructed from JSONL records. */
  artifactSnapshot?: RebuiltSessionArtifactSnapshot;
  /**
   * Breaks in the persisted parentUuid chain that were detected during
   * reconstruction (an earlier segment of history was physically lost and could
   * not be recovered). Lets the surface render a visible gap divider. Undefined
   * when the chain was intact.
   */
  historyGaps?: HistoryGap[];
}

/**
 * Maximum number of files to process when listing sessions.
 * This is a safety limit to prevent performance issues with very large chat directories.
 */
const MAX_FILES_TO_PROCESS = 10000;
const SESSION_LIST_CANCEL_YIELD_INTERVAL = 128;

/**
 * Maximum character length for a session custom title.
 * Shared across CLI, browser, VS Code, and ACP clients.
 */
export const SESSION_TITLE_MAX_LENGTH = 200;

/**
 * Pattern for validating session file names.
 * Session files are named as `${sessionId}.jsonl` where sessionId is a UUID-like identifier
 * (32-36 hex characters, optionally with hyphens).
 */
const SESSION_FILE_PATTERN = /^[0-9a-fA-F-]{32,36}\.jsonl$/;
const PR_SIDECAR_FILE_PATTERN = /^[0-9a-fA-F-]{32,36}\.pr\.json$/;
/** Maximum number of lines to scan when looking for the first prompt text. */
const MAX_PROMPT_SCAN_LINES = 10;

export interface SessionContentSearchOptions {
  /** Most recent session files to scan, default 200. */
  maxFiles?: number;
  /** Maximum matching sessions to return, default 20. */
  maxResults?: number;
  signal?: AbortSignal;
}

export interface SessionContentSearchHit {
  sessionId: string;
  /** Short excerpt of the first matching message, ellipsized around the match. */
  snippet: string;
}

/** Characters of context kept before/after the match in a search snippet. */
const SEARCH_SNIPPET_CONTEXT = 40;

const HAS_LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/**
 * Unicode case folding maps Σ/σ/ς to σ, but only whole-string lowercasing
 * applies the context-sensitive word-final Σ → ς mapping — a per-code-point
 * fold produces σ instead, so the two forms disagree on Greek text ending
 * in sigma. Unify ς → σ on both sides before matching; it is
 * length-preserving, so the UTF-16 index mapping below stays valid.
 */
function normalizeSigma(text: string): string {
  return text.replace(/ς/g, 'σ');
}

/**
 * Case-insensitive indexOf returning the match position in the ORIGINAL
 * string's UTF-16 index space. Lowercasing can change string length (e.g.
 * U+0130 folds to two code units), so an index found in the lowercased
 * string cannot be used to slice the original directly. The per-code-point
 * fold keeps supplementary-plane case pairs (Deseret, Adlam, ...) matching.
 * A native whole-string pre-filter keeps the common no-match path off the
 * JS-level fold; the lone-surrogate skip is required because a per-unit /
 * whole-string fold disagree on those inputs.
 */
function indexOfCaseInsensitive(text: string, lowerQuery: string): number {
  if (
    !HAS_LONE_SURROGATE.test(lowerQuery) &&
    !normalizeSigma(text.toLowerCase()).includes(lowerQuery)
  ) {
    return -1;
  }
  let folded = '';
  const indexMap: number[] = [];
  for (let i = 0; i < text.length;) {
    const char = String.fromCodePoint(text.codePointAt(i)!);
    const foldedChar = normalizeSigma(char.toLowerCase());
    folded += foldedChar;
    for (let j = 0; j < foldedChar.length; j++) indexMap.push(i);
    i += char.length;
  }
  const index = folded.indexOf(lowerQuery);
  return index === -1 ? -1 : (indexMap[index] ?? -1);
}

/**
 * Builds a single-line excerpt around the first occurrence of `lowerQuery`.
 * `collapsed` must already be whitespace-collapsed; `matchIndex` must come
 * from {@link indexOfCaseInsensitive}. Window boundaries are clamped off
 * surrogate-pair splits so no lone surrogate lands at a snippet edge.
 */
function buildSearchSnippet(
  collapsed: string,
  lowerQuery: string,
  matchIndex: number,
): string {
  let start = Math.max(0, matchIndex - SEARCH_SNIPPET_CONTEXT);
  let end = Math.min(
    collapsed.length,
    matchIndex + lowerQuery.length + SEARCH_SNIPPET_CONTEXT * 2,
  );
  if (start > 0) {
    const code = collapsed.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) start -= 1;
  }
  if (end > start && end < collapsed.length) {
    const code = collapsed.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  let snippet = collapsed.slice(start, end);
  if (start > 0) snippet = `...${snippet}`;
  if (end < collapsed.length) snippet = `${snippet}...`;
  return snippet;
}
function joinTextParts(parts: readonly unknown[]): string {
  const texts: string[] = [];
  for (const part of parts) {
    if (
      typeof part === 'object' &&
      part !== null &&
      'text' in part &&
      typeof (part as { text: unknown }).text === 'string'
    ) {
      texts.push((part as { text: string }).text);
    }
  }
  return texts.join('\n');
}

/**
 * Maximum bytes to read from head/tail of a session file.
 * Used by readLastRecordUuid which still does its own tail read.
 */
const TAIL_READ_SIZE = 64 * 1024;

const readGoalStateObjective: MatchingRecordFieldReader = (record) => {
  if (typeof record !== 'object' || record === null) {
    return { matched: false, value: undefined };
  }
  const candidate = record as Record<string, unknown>;
  if (candidate['type'] !== 'system' || candidate['subtype'] !== 'goal_state') {
    return { matched: false, value: undefined };
  }
  const payload = parseGoalStateRecordPayloadV2(candidate['systemPayload']);
  return {
    matched: true,
    value: payload?.snapshot.goal?.objective,
  };
};

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.promises.access(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function fsyncPath(filePath: string): Promise<void> {
  const handle = await fs.promises.open(filePath, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function fsyncDirectoryBestEffort(directory: string): Promise<void> {
  try {
    await fsyncPath(directory);
  } catch (error) {
    if (process.platform !== 'win32') throw error;
  }
}

function getStorageLocation(directory: string): {
  device: number;
  mountId?: string;
} {
  for (let current = directory; ; current = path.dirname(current)) {
    const stats = fs.statSync(current, { throwIfNoEntry: false });
    if (stats) {
      if (process.platform !== 'linux') return { device: stats.dev };
      let fd: number | undefined;
      try {
        fd = fs.openSync(current, 'r');
        const info = fs.readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8');
        return {
          device: stats.dev,
          mountId: /^mnt_id:[ \t]+(\d+)$/m.exec(info)?.[1],
        };
      } catch {
        // Some Linux sandboxes do not expose fdinfo. Fall back to st_dev.
        return { device: stats.dev };
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
    }
    if (current === path.dirname(current)) {
      throw new Error(`Cannot determine the filesystem for ${directory}`);
    }
  }
}

function isSameStorageMount(source: string, target: string): boolean {
  const from = getStorageLocation(source);
  const to = getStorageLocation(target);
  return (
    from.device === to.device &&
    (from.mountId === undefined ||
      to.mountId === undefined ||
      from.mountId === to.mountId)
  );
}

function shareSessionWriterDirectory(
  sourceBase: string,
  targetBase: string,
  sessionId: string,
): boolean {
  const source = path.dirname(getSessionWriterLockPath(sourceBase, sessionId));
  const target = path.dirname(getSessionWriterLockPath(targetBase, sessionId));
  if (source === target) return true;
  const from = fs.statSync(source, { throwIfNoEntry: false });
  const to = fs.statSync(target, { throwIfNoEntry: false });
  return (
    from !== undefined &&
    to !== undefined &&
    from.isDirectory() &&
    to.isDirectory() &&
    from.dev === to.dev &&
    hasVerifiableInode(from.ino) &&
    from.ino === to.ino
  );
}

interface DurableDirectoryHandle {
  directory: string;
  handle: fs.promises.FileHandle;
  dev: number;
  ino: number;
  inodeVerifiable: boolean;
}

function sameTranscriptParentIdentity(
  left: SessionTranscriptParentIdentity,
  right: SessionTranscriptParentIdentity,
): boolean {
  return (
    left.device === right.device &&
    left.inodeVerifiable === right.inodeVerifiable &&
    (!left.inodeVerifiable || left.inode === right.inode)
  );
}

function transcriptParentIdentity(
  directory: DurableDirectoryHandle,
): SessionTranscriptParentIdentity {
  return {
    device: directory.dev,
    inode: directory.inodeVerifiable ? directory.ino : 0,
    inodeVerifiable: directory.inodeVerifiable,
  };
}

async function assertDurableDirectoryHandle(
  expected: DurableDirectoryHandle,
): Promise<void> {
  const [opened, current] = await Promise.all([
    expected.handle.stat(),
    fs.promises.stat(expected.directory),
  ]);
  const openedInodeVerifiable = hasVerifiableInode(opened.ino);
  const currentInodeVerifiable = hasVerifiableInode(current.ino);
  if (
    !opened.isDirectory() ||
    !current.isDirectory() ||
    opened.dev !== expected.dev ||
    current.dev !== expected.dev ||
    openedInodeVerifiable !== expected.inodeVerifiable ||
    currentInodeVerifiable !== expected.inodeVerifiable ||
    (expected.inodeVerifiable &&
      (opened.ino !== expected.ino || current.ino !== expected.ino))
  ) {
    throw new Error('Session transcript parent directory changed.');
  }
}

async function openDurableDirectory(
  directory: string,
  openedHandle?: fs.promises.FileHandle,
): Promise<DurableDirectoryHandle> {
  const handle =
    openedHandle ??
    (await fs.promises.open(
      directory,
      fs.constants.O_RDONLY |
        (process.platform === 'win32' ? 0 : (fs.constants.O_NOFOLLOW ?? 0)),
    ));
  try {
    const opened = await handle.stat();
    const expected = {
      directory,
      handle,
      dev: opened.dev,
      ino: opened.ino,
      inodeVerifiable: hasVerifiableInode(opened.ino),
    };
    await assertDurableDirectoryHandle(expected);
    return expected;
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

async function openDurableDirectoryIfPresent(
  directory: string,
): Promise<DurableDirectoryHandle | undefined> {
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(
      directory,
      fs.constants.O_RDONLY |
        (process.platform === 'win32' ? 0 : (fs.constants.O_NOFOLLOW ?? 0)),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  return openDurableDirectory(directory, handle);
}

async function syncDurableDirectory(
  expected: DurableDirectoryHandle,
): Promise<void> {
  await assertDurableDirectoryHandle(expected);
  try {
    await expected.handle.sync();
  } catch (error) {
    if (
      process.platform !== 'win32' ||
      !['EACCES', 'EINVAL', 'EPERM'].includes(
        (error as NodeJS.ErrnoException).code ?? '',
      )
    ) {
      throw error;
    }
  }
  await assertDurableDirectoryHandle(expected);
}

function validatedBackupPath(directory: string, name: string): string {
  if (name.length === 0 || path.basename(name) !== name) {
    throw new Error(`Invalid file-history backup name: ${name}`);
  }
  const resolvedDirectory = path.resolve(directory);
  const resolved = path.resolve(directory, name);
  if (path.dirname(resolved) !== resolvedDirectory) {
    throw new Error(`File-history backup escapes its directory: ${name}`);
  }
  return resolved;
}

async function copyFileHistoryBackupsToStaging(
  sourceSessionId: string,
  targetDirectory: string,
  backupNames: ReadonlySet<string>,
  onMissing: (name: string) => void,
): Promise<Set<string>> {
  const copiedNames = new Set<string>();
  if (backupNames.size === 0) return copiedNames;
  const sourceDir = path.join(
    Storage.getGlobalQwenDir(),
    FILE_HISTORY_DIR,
    sourceSessionId,
  );
  const copyBuffer = Buffer.alloc(64 * 1024);
  let stagingCreated = false;
  const ensureStaging = async () => {
    if (stagingCreated) return;
    await fs.promises.mkdir(targetDirectory, {
      recursive: false,
      mode: 0o700,
    });
    stagingCreated = true;
  };
  for (const name of backupNames) {
    const source = validatedBackupPath(sourceDir, name);
    const target = validatedBackupPath(targetDirectory, name);
    let sourceHandle: fs.promises.FileHandle;
    try {
      sourceHandle = await fs.promises.open(
        source,
        fs.constants.O_RDONLY |
          (process.platform === 'win32' ? 0 : fs.constants.O_NOFOLLOW),
      );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ELOOP') {
        onMissing(name);
        continue;
      }
      throw error;
    }
    try {
      const sourceStat = await sourceHandle.stat();
      let pathStat: fs.Stats;
      try {
        pathStat = await fs.promises.lstat(source);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        onMissing(name);
        continue;
      }
      if (
        !sourceStat.isFile() ||
        !pathStat.isFile() ||
        sourceStat.dev !== pathStat.dev ||
        sourceStat.ino !== pathStat.ino
      ) {
        onMissing(name);
        continue;
      }

      await ensureStaging();
      const targetHandle = await fs.promises.open(target, 'wx', 0o600);
      try {
        let sourceOffset = 0;
        while (true) {
          const { bytesRead } = await sourceHandle.read(
            copyBuffer,
            0,
            copyBuffer.length,
            sourceOffset,
          );
          if (bytesRead === 0) break;
          let written = 0;
          while (written < bytesRead) {
            const result = await targetHandle.write(
              copyBuffer,
              written,
              bytesRead - written,
              null,
            );
            if (result.bytesWritten === 0) {
              throw new Error(`Failed to copy file-history backup: ${name}`);
            }
            written += result.bytesWritten;
          }
          sourceOffset += bytesRead;
        }
        await targetHandle.chmod(sourceStat.mode & 0o7777);
        await targetHandle.sync();
      } finally {
        await targetHandle.close();
      }
      copiedNames.add(name);
    } finally {
      await sourceHandle.close();
    }
  }
  return copiedNames;
}

/**
 * Service for managing chat sessions.
 *
 * This service handles:
 * - Listing sessions with pagination (ordered by mtime)
 * - Loading full session data for resumption
 * - Removing sessions
 *
 * Sessions are stored as JSONL files, one per session.
 * File location: ~/.qwen/tmp/<project_id>/chats/
 */
export class SessionService {
  private readonly storage: Storage;
  private readonly projectHash: string;
  private readonly projectRoot: string;
  private readonly worktreeRoot: string | undefined;
  private readonly onWarning: ((message: string) => void) | undefined;
  private readonly transcriptReader: SessionTranscriptReader;
  private sessionPrBoundCallback?: (
    sessionId: string,
    pr: { number: number; url: string },
  ) => void;
  private sessionGoalChangedCallback?: (sessionId: string) => void;

  constructor(cwd: string, options: SessionServiceOptions = {}) {
    this.storage = new Storage(cwd, options.runtimeBaseDir);
    this.projectRoot = cwd;
    this.projectHash = getProjectHash(cwd);
    this.worktreeRoot = options.worktreeRoot;
    this.onWarning = options.onWarning;
    this.transcriptReader = new SessionTranscriptReader(
      cwd,
      undefined,
      options.runtimeBaseDir,
    );
  }

  /** The workspace root this service is bound to (the cwd it was constructed
   * with). Lets callers that already hold a service — e.g. the session
   * archive/delete choke points — reach per-project state such as the durable
   * scheduled-tasks file without re-plumbing the workspace path. */
  getProjectRoot(): string {
    return this.projectRoot;
  }

  getWorktreeRoot(): string | undefined {
    return this.worktreeRoot;
  }

  async acquireSessionWriterLease(
    sessionId: string,
    options: {
      processKind: SessionWriterProcessKind;
      qwenVersion?: string | null;
      reclaimPolicy: 'local' | 'never';
      takeoverPolicy?: 'never' | 'certified';
    },
  ): Promise<SessionWriterLease> {
    if (!SESSION_FILE_PATTERN.test(`${sessionId}.jsonl`)) {
      throw new SessionWriterUnavailableError();
    }
    return SessionWriterLease.acquire({
      runtimeBaseDir: this.storage.getRuntimeBaseDir(),
      sessionId,
      transcriptPath: this.getSessionFilePath(sessionId, 'active'),
      ...options,
    });
  }

  async acquireSessionMaintenanceLease(
    sessionId: string,
    options: {
      processKind: SessionWriterProcessKind;
      qwenVersion?: string | null;
      reclaimPolicy: 'local' | 'never';
    },
  ): Promise<SessionWriterLease> {
    if (!SESSION_FILE_PATTERN.test(`${sessionId}.jsonl`)) {
      throw new SessionWriterUnavailableError();
    }
    return SessionWriterLease.acquire({
      runtimeBaseDir: this.storage.getRuntimeBaseDir(),
      sessionId,
      transcriptPath: `${this.getSessionFilePath(sessionId, 'active')}.maintenance`,
      ...options,
    });
  }

  async acquireSealedManagedMaintenanceLease(
    sessionId: string,
  ): Promise<SealedManagedMaintenanceLease | undefined> {
    const location = await this.getSessionLocation(sessionId);
    if (location !== 'active' && location !== 'archived') return undefined;
    const transcriptPath = this.getSessionFilePath(sessionId, location);
    if (!isManagedSessionTranscriptSync(transcriptPath)) return undefined;
    return SessionWriterLease.acquireSealedManagedMaintenance({
      runtimeBaseDir: this.storage.getRuntimeBaseDir(),
      sessionId,
      activeTranscriptPath: this.getSessionFilePath(sessionId, 'active'),
      transcriptPath,
    });
  }

  private warn(message: string): void {
    debugLogger.warn(message);
    this.onWarning?.(message);
  }

  private getChatsDir(): string {
    return path.join(this.storage.getProjectDir(), 'chats');
  }

  private getArchiveChatsDir(): string {
    return path.join(this.getChatsDir(), 'archive');
  }

  private getChatsDirForState(state: SessionArchiveState): string {
    return state === 'archived'
      ? this.getArchiveChatsDir()
      : this.getChatsDir();
  }

  getChatsDirForArchiveState(state: SessionArchiveState): string {
    return this.getChatsDirForState(state);
  }

  private getSessionFilePath(
    sessionId: string,
    state: SessionArchiveState,
  ): string {
    return path.join(this.getChatsDirForState(state), `${sessionId}.jsonl`);
  }

  private getWorktreeSessionPathForState(
    sessionId: string,
    state: SessionArchiveState,
  ): string {
    return path.join(
      this.getChatsDirForState(state),
      `${sessionId}.worktree.json`,
    );
  }

  private getPrSessionPathForState(
    sessionId: string,
    state: SessionArchiveState,
  ): string {
    return path.join(this.getChatsDirForState(state), `${sessionId}.pr.json`);
  }

  private getArtifactSummaryPathForState(
    sessionId: string,
    state: SessionArchiveState,
  ): string {
    return sessionArtifactSummarySidecarPath(
      this.getChatsDirForState(state),
      sessionId,
    );
  }

  private getPromptTimeSidecarPathForState(
    sessionId: string,
    state: SessionArchiveState,
  ): string {
    return sessionPromptTimeSidecarPath(
      this.getChatsDirForState(state),
      sessionId,
    );
  }

  /**
   * Returns the absolute path to the sidecar JSON file that caches the
   * session's restorable artifact count for the session list. The file may
   * not exist yet — consumers must handle a missing sidecar as "unknown
   * count", not as zero artifacts.
   */
  getArtifactSummaryPathForArchiveState(
    sessionId: string,
    state: SessionArchiveState,
  ): string {
    return this.getArtifactSummaryPathForState(sessionId, state);
  }

  private getGoalSessionPathForState(
    sessionId: string,
    state: SessionArchiveState,
  ): string {
    return path.join(this.getChatsDirForState(state), `${sessionId}.goal.json`);
  }

  private getSessionTitleSidecarPathForState(
    sessionId: string,
    state: SessionArchiveState,
  ): string {
    return sessionTitleSidecarPath(this.getChatsDirForState(state), sessionId);
  }

  private getSessionBranchSidecarPathForState(
    sessionId: string,
    state: SessionArchiveState,
  ): string {
    return sessionBranchSidecarPath(this.getChatsDirForState(state), sessionId);
  }

  /**
   * Reads the list-label sidecar written when the session first got a name.
   * A missing or unreadable sidecar is normal — most legacy sessions never
   * had one.
   */
  private readSessionTitleSidecarForSession(
    sessionId: string,
    state: SessionArchiveState,
  ): SessionTitleSidecar | undefined {
    return readSessionTitleSidecar(
      this.getSessionTitleSidecarPathForState(sessionId, state),
    );
  }

  /**
   * The custom title for one transcript, with the sidecar as a fallback. A
   * `prompt`-sourced sidecar is deliberately excluded: it labels the list row,
   * it is not a title the user gave the session. Reads stay transcript-first,
   * so a rebuilt transcript that regained a `custom_title` outranks the file.
   */
  private readSessionTitleInfoWithSidecar(
    sessionId: string,
    filePath: string,
    state: SessionArchiveState,
    tailBuffer?: Buffer,
  ): { title?: string; source?: TitleSource } {
    const fromTranscript = this.readSessionTitleInfoFromFile(
      filePath,
      tailBuffer,
    );
    if (fromTranscript.title) return fromTranscript;
    const sidecar = this.readSessionTitleSidecarForSession(sessionId, state);
    if (sidecar && sidecar.source !== 'prompt') {
      return { title: sidecar.displayName, source: sidecar.source };
    }
    return fromTranscript;
  }

  private async sessionBelongsToCurrentProject(
    sessionId: string,
    recordCwd: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    signal?.throwIfAborted();
    if (getProjectHash(recordCwd) === this.projectHash) {
      return true;
    }

    // Worktree sessions record cwd as the worktree path
    // (<repoRoot>/.qwen/worktrees/<slug>), which has a different project
    // hash. Infer the repo root from the path and check its hash. This
    // is durable — it doesn't depend on the sidecar file, which is
    // transient and cleared when the worktree is removed. Pure string
    // ops, so check before the file-read runtime status below.
    // Use lastIndexOf to handle nested worktrees: for
    // /repo/.qwen/worktrees/parent/.qwen/worktrees/child, the innermost
    // marker gives repoRoot = /repo/.qwen/worktrees/parent (the workspace).
    if (
      this.worktreeRoot !== undefined &&
      validateWorktreeRoot(this.worktreeRoot) === undefined
    ) {
      const extracted = extractWorktreeFromPath(
        recordCwd,
        this.worktreeRoot,
        this.projectRoot,
      );
      if (
        extracted &&
        getProjectHash(extracted.repoRoot) === this.projectHash
      ) {
        return true;
      }
    }

    const worktreesMarker = `${path.sep}.qwen${path.sep}worktrees${path.sep}`;
    const markerIdx = recordCwd.lastIndexOf(worktreesMarker);
    if (markerIdx > 0) {
      const repoRoot = recordCwd.substring(0, markerIdx);
      if (getProjectHash(repoRoot) === this.projectHash) {
        return true;
      }
    }

    const runtimeStatusPath = this.storage.getRuntimeStatusPath(sessionId);
    const status = signal
      ? await readRuntimeStatus(runtimeStatusPath, { signal })
      : await readRuntimeStatus(runtimeStatusPath);
    signal?.throwIfAborted();
    return (
      status?.sessionId === sessionId &&
      getProjectHash(status.workDir) === this.projectHash
    );
  }

  /**
   * Returns the absolute path to the sidecar JSON file that stores
   * worktree session state for the given session id. The file may not
   * exist yet — consumers must handle ENOENT as "no active worktree".
   */
  getWorktreeSessionPath(sessionId: string): string {
    return this.getWorktreeSessionPathForState(sessionId, 'active');
  }

  /**
   * Returns the absolute path to the per-session prompt terminal ledger
   * (append-only sidecar JSONL next to the transcript), in the given
   * archive state's chats directory. The file may not exist yet —
   * consumers must treat ENOENT as "no ledger evidence".
   */
  private getPromptLedgerPathForState(
    sessionId: string,
    state: SessionArchiveState,
  ): string {
    return path.join(
      this.getChatsDirForState(state),
      `${sessionId}.ledger.jsonl`,
    );
  }

  /**
   * Returns the absolute path to the per-session prompt terminal ledger
   * (append-only sidecar JSONL next to the transcript). The file may not
   * exist yet — consumers must treat ENOENT as "no ledger evidence".
   */
  getPromptLedgerPath(sessionId: string): string {
    return this.getPromptLedgerPathForState(sessionId, 'active');
  }

  /**
   * Returns the absolute path to the active session transcript
   * (append-only JSONL). The file may not exist yet — consumers must
   * treat ENOENT as "no transcript evidence".
   */
  getSessionTranscriptPath(sessionId: string): string {
    return this.getSessionFilePath(sessionId, 'active');
  }

  /**
   * Finds an active session with the exact UUID under another project storage
   * directory. This is intentionally used only by the explicit `--resume
   * <uuid>` flow: normal listing remains scoped to the current project.
   */
  async findRelinkCandidate(
    sessionId: string,
  ): Promise<SessionRelinkLookupResult> {
    if (!SESSION_FILE_PATTERN.test(`${sessionId}.jsonl`)) {
      return { status: 'not_found' };
    }

    const localTranscriptPath = this.getSessionFilePath(sessionId, 'active');
    const localChatsDir = this.getChatsDir();
    let localTranscriptStats: fs.Stats | undefined;
    try {
      localTranscriptStats = await fs.promises.lstat(localTranscriptPath);
      if (
        !localTranscriptStats.isFile() ||
        localTranscriptStats.isSymbolicLink() ||
        localTranscriptStats.nlink !== 1
      ) {
        return { status: 'blocked', reason: 'target_conflict' };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        return {
          status: 'blocked',
          reason: 'source_unavailable',
          detail: String(error),
        };
      }
    }
    try {
      await fs.promises.lstat(this.getSessionFilePath(sessionId, 'archived'));
      return { status: 'blocked', reason: 'target_conflict' };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        return {
          status: 'blocked',
          reason: 'source_unavailable',
          detail: String(error),
        };
      }
    }

    const projectsDir = path.dirname(this.storage.getProjectDir());
    let projectEntries: fs.Dirent[];
    try {
      projectEntries = await fs.promises.readdir(projectsDir, {
        withFileTypes: true,
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { status: 'not_found' };
      }
      return {
        status: 'blocked',
        reason: 'scan_incomplete',
        detail: String(error),
      };
    }

    const projectDirectories = projectEntries.filter((entry) =>
      entry.isDirectory(),
    );
    if (projectDirectories.length > SESSION_RELINK_SCAN_MAX_PROJECTS) {
      return {
        status: 'blocked',
        reason: 'scan_incomplete',
        detail: `Found more than ${SESSION_RELINK_SCAN_MAX_PROJECTS} project storage directories.`,
      };
    }

    const currentProjectDir = this.storage.getProjectDir();
    const matches: Array<{
      transcriptPath: string;
      chatsDir: string;
      stats: fs.Stats;
    }> = localTranscriptStats
      ? [
          {
            transcriptPath: localTranscriptPath,
            chatsDir: localChatsDir,
            stats: localTranscriptStats,
          },
        ]
      : [];
    let scanIncompleteDetail: string | undefined;
    for (const entry of projectDirectories) {
      const projectDir = path.join(projectsDir, entry.name);
      if (projectDir === currentProjectDir) continue;
      const chatsDir = path.join(projectDir, 'chats');
      const transcriptPath = path.join(chatsDir, `${sessionId}.jsonl`);
      try {
        const stats = await fs.promises.lstat(transcriptPath);
        if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== 1) {
          scanIncompleteDetail ??=
            'A matching transcript is not a regular single-link file.';
          continue;
        }
        matches.push({ transcriptPath, chatsDir, stats });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          scanIncompleteDetail ??= String(error);
        }
      }
    }

    if (scanIncompleteDetail !== undefined) {
      return {
        status: 'blocked',
        reason: 'scan_incomplete',
        detail: scanIncompleteDetail,
      };
    }
    if (matches.length === 0) return { status: 'not_found' };
    if (matches.length > 1) {
      const ambiguousMatches = await Promise.all(
        matches.map(async ({ transcriptPath }) => ({
          transcriptPath,
          recordedCwd: await this.readRelinkRecordedCwd(transcriptPath),
        })),
      );
      return { status: 'ambiguous', matches: ambiguousMatches };
    }

    const match = matches[0];
    if (match.chatsDir !== localChatsDir) {
      for (const suffix of SESSION_RELINK_ARTIFACT_SUFFIXES) {
        try {
          await fs.promises.lstat(
            path.join(localChatsDir, `${sessionId}${suffix}`),
          );
          return { status: 'blocked', reason: 'target_conflict' };
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            return {
              status: 'blocked',
              reason: 'source_unavailable',
              detail: String(error),
            };
          }
        }
      }
    }
    if (isManagedSessionTranscriptSync(match.transcriptPath)) {
      return { status: 'blocked', reason: 'managed_session' };
    }
    const transcript = await this.readRelinkTranscript(
      match.transcriptPath,
      sessionId,
    );
    if (transcript.status === 'unavailable') {
      return {
        status: 'blocked',
        reason: 'source_unavailable',
        detail: transcript.detail,
      };
    }
    if (transcript.status === 'invalid') {
      return { status: 'blocked', reason: 'invalid_transcript' };
    }
    let currentStats: fs.Stats;
    try {
      currentStats = await fs.promises.lstat(match.transcriptPath);
    } catch (error) {
      return {
        status: 'blocked',
        reason: 'source_unavailable',
        detail: String(error),
      };
    }
    const identity = relinkFileIdentity(currentStats);
    if (
      !currentStats.isFile() ||
      currentStats.isSymbolicLink() ||
      currentStats.nlink !== 1 ||
      !sameRelinkFileIdentity(relinkFileIdentity(match.stats), identity)
    ) {
      return { status: 'blocked', reason: 'source_unavailable' };
    }

    const expectedSourceProjectDir = new Storage(
      transcript.recordedCwd,
      this.storage.getRuntimeBaseDir(),
    ).getProjectDir();
    if (path.dirname(match.chatsDir) !== expectedSourceProjectDir) {
      return { status: 'blocked', reason: 'invalid_transcript' };
    }

    try {
      await fs.promises.stat(transcript.recordedCwd);
      return {
        status: 'blocked',
        reason: 'source_directory_exists',
        recordedCwd: transcript.recordedCwd,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        return {
          status: 'blocked',
          reason: 'source_unavailable',
          recordedCwd: transcript.recordedCwd,
          detail: String(error),
        };
      }
    }

    const lockPath = getSessionWriterLockPath(
      this.storage.getRuntimeBaseDir(),
      sessionId,
    );
    const unsupportedPaths = [
      path.join(match.chatsDir, sessionId + '.worktree.json'),
      path.join(path.dirname(match.chatsDir), 'subagents', sessionId),
      path.join(this.storage.getProjectDir(), 'subagents', sessionId),
    ];
    for (const artifact of [lockPath, ...unsupportedPaths]) {
      try {
        await fs.promises.lstat(artifact);
        return {
          status: 'blocked',
          reason:
            artifact === lockPath ? 'active_writer' : 'unsupported_artifacts',
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          return {
            status: 'blocked',
            reason: 'source_unavailable',
            detail: String(error),
          };
        }
      }
    }

    const statusPath = path.join(match.chatsDir, `${sessionId}.runtime.json`);
    const runtimeStatus = await readRuntimeStatus(statusPath);
    const runtimeStatusState = await classifyRuntimeStatus(
      statusPath,
      sessionId,
      runtimeStatus,
    );
    if (runtimeStatusState === 'unknown') {
      const details = [statusPath];
      if (runtimeStatus) details.push(`host: ${runtimeStatus.hostname}`);
      if (runtimeStatus?.pidNs != null)
        details.push(`PID namespace: ${runtimeStatus.pidNs}`);
      return {
        status: 'blocked',
        reason: 'writer_status_unknown',
        detail: details.join(', '),
      };
    }
    if (runtimeStatusState === 'active') {
      return {
        status: 'blocked',
        reason: 'active_writer',
        recordedCwd: transcript.recordedCwd,
      };
    }

    return {
      status: 'candidate',
      candidate: {
        sessionId,
        recordedCwd: transcript.recordedCwd,
        sourceTranscriptPath: match.transcriptPath,
        sourceChatsDir: match.chatsDir,
        identity,
      },
    };
  }

  /** Move a previously confirmed session into this service's project. */
  async relinkSession(
    candidate: SessionRelinkCandidate,
  ): Promise<SessionRelinkMutationResult> {
    const refreshed = await this.findRelinkCandidate(candidate.sessionId);
    if (refreshed.status !== 'candidate') {
      return {
        status: 'blocked',
        result:
          refreshed.status === 'not_found'
            ? { status: 'blocked', reason: 'source_unavailable' }
            : refreshed,
      };
    }
    if (
      refreshed.candidate.sourceTranscriptPath !==
        candidate.sourceTranscriptPath ||
      !sameRelinkFileIdentity(refreshed.candidate.identity, candidate.identity)
    ) {
      return {
        status: 'blocked',
        result: { status: 'blocked', reason: 'source_unavailable' },
      };
    }

    let lease: SessionWriterLease;
    try {
      // A maintenance lease fences the UUID without requiring a clean append
      // boundary in the source JSONL. The move independently checks file identity.
      lease = await this.acquireSessionMaintenanceLease(candidate.sessionId, {
        processKind: 'interactive',
        reclaimPolicy: 'never',
      });
    } catch (error) {
      return {
        status: 'blocked',
        result: {
          status: 'blocked',
          reason:
            error instanceof SessionWriterError &&
            error.errorKind === 'session_writer_conflict'
              ? 'active_writer'
              : 'source_unavailable',
          detail: String(error),
        },
      };
    }
    try {
      await lease.assertOwnedAndUnchanged();
      return this.moveRelinkArtifacts(candidate);
    } finally {
      await lease.release();
    }
  }

  private moveRelinkArtifacts(
    candidate: SessionRelinkCandidate,
  ): SessionRelinkMutationResult {
    const targetChatsDir = this.getChatsDir();
    const inPlace = candidate.sourceChatsDir === targetChatsDir;
    fs.mkdirSync(targetChatsDir, { recursive: true });
    const artifacts: SessionRelinkArtifact[] = [];

    if (!inPlace) {
      for (const suffix of SESSION_RELINK_ARTIFACT_SUFFIXES) {
        const targetPath = path.join(
          targetChatsDir,
          `${candidate.sessionId}${suffix}`,
        );
        if (fs.existsSync(targetPath)) {
          return {
            status: 'blocked',
            result: { status: 'blocked', reason: 'target_conflict' },
          };
        }
      }
    }

    for (const suffix of SESSION_RELINK_ARTIFACT_SUFFIXES) {
      const sourcePath = path.join(
        candidate.sourceChatsDir,
        `${candidate.sessionId}${suffix}`,
      );
      const targetPath = path.join(
        targetChatsDir,
        `${candidate.sessionId}${suffix}`,
      );
      let stats: fs.Stats;
      try {
        stats = fs.lstatSync(sourcePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          if (suffix === '.jsonl') throw new SessionTranscriptChangedError();
          continue;
        }
        throw error;
      }
      if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== 1) {
        throw new Error(
          `Session artifact is not a regular file: ${sourcePath}`,
        );
      }
      if (suffix === '.worktree.json') {
        return {
          status: 'blocked',
          result: { status: 'blocked', reason: 'unsupported_artifacts' },
        };
      }
      if (
        suffix === '.jsonl' &&
        !sameRelinkFileIdentity(candidate.identity, relinkFileIdentity(stats))
      ) {
        throw new SessionTranscriptChangedError();
      }
      const sourceData = fs.readFileSync(sourcePath);
      let data = sourceData;
      if (suffix === '.jsonl') {
        data = Buffer.from(
          this.rewriteRelinkTranscript(
            data.toString('utf8'),
            candidate.sessionId,
            candidate.recordedCwd,
          ),
        );
      } else if (suffix === '.runtime.json') {
        data = this.rewriteRelinkJsonSidecar(data, candidate.recordedCwd);
      }
      artifacts.push({
        sourcePath,
        targetPath,
        sourceData,
        data,
        mode: stats.mode & 0o7777,
        identity: relinkFileIdentity(stats),
      });
    }

    if (inPlace) {
      const rewritten: SessionRelinkArtifact[] = [];
      try {
        for (const artifact of artifacts) {
          const current = fs.lstatSync(artifact.sourcePath);
          if (
            !current.isFile() ||
            current.isSymbolicLink() ||
            current.nlink !== 1 ||
            !sameRelinkFileIdentity(
              artifact.identity,
              relinkFileIdentity(current),
            )
          ) {
            throw new SessionTranscriptChangedError();
          }
        }
        for (const artifact of artifacts) {
          atomicWriteFileSync(artifact.targetPath, artifact.data, {
            noFollow: true,
            forceMode: true,
            mode: artifact.mode,
          });
          rewritten.push(artifact);
        }
      } catch (error) {
        for (const artifact of rewritten.reverse()) {
          try {
            atomicWriteFileSync(artifact.sourcePath, artifact.sourceData, {
              noFollow: true,
              forceMode: true,
              mode: artifact.mode,
            });
          } catch {
            this.warn(
              `Failed to restore session artifact ${artifact.sourcePath}`,
            );
          }
        }
        throw error;
      }
      return { status: 'relinked' };
    }

    const createdTargets: SessionRelinkArtifact[] = [];
    const removedSources: SessionRelinkArtifact[] = [];
    const stagedTargets: Array<{
      artifact: SessionRelinkArtifact;
      stagingPath: string;
    }> = [];
    try {
      for (const artifact of artifacts) {
        const stagingPath = `${artifact.targetPath}.relink-${randomUUID()}.tmp`;
        fs.writeFileSync(stagingPath, artifact.data, {
          flag: 'wx',
          mode: artifact.mode,
          flush: true,
        });
        stagedTargets.push({ artifact, stagingPath });
      }
      for (const artifact of artifacts) {
        const current = fs.lstatSync(artifact.sourcePath);
        if (
          !current.isFile() ||
          current.isSymbolicLink() ||
          current.nlink !== 1 ||
          !sameRelinkFileIdentity(
            artifact.identity,
            relinkFileIdentity(current),
          )
        ) {
          throw new SessionTranscriptChangedError();
        }
      }
      for (const staged of stagedTargets) {
        // Publishing a hard link is atomic and refuses an existing target.
        // The staging file lives beside the target, so both names are always
        // on the same filesystem even when the source project is elsewhere.
        fs.linkSync(staged.stagingPath, staged.artifact.targetPath);
        createdTargets.push(staged.artifact);
        fs.unlinkSync(staged.stagingPath);
      }
      for (const artifact of artifacts) {
        if (
          !sameRelinkFileIdentity(
            artifact.identity,
            relinkFileIdentity(fs.lstatSync(artifact.sourcePath)),
          )
        ) {
          throw new SessionTranscriptChangedError();
        }
        fs.unlinkSync(artifact.sourcePath);
        removedSources.push(artifact);
      }
    } catch (error) {
      for (const { stagingPath } of stagedTargets) {
        try {
          fs.unlinkSync(stagingPath);
        } catch (cleanupError) {
          if ((cleanupError as NodeJS.ErrnoException).code !== 'ENOENT') {
            this.warn(`Failed to remove staging artifact ${stagingPath}`);
          }
        }
      }
      const targetsToKeep = new Set<string>();
      for (const artifact of removedSources.reverse()) {
        try {
          fs.writeFileSync(artifact.sourcePath, artifact.sourceData, {
            flag: 'wx',
            mode: artifact.mode,
            flush: true,
          });
        } catch {
          targetsToKeep.add(artifact.targetPath);
          this.warn(
            `Failed to restore session artifact ${artifact.sourcePath}`,
          );
        }
      }
      for (const artifact of createdTargets.reverse()) {
        if (targetsToKeep.has(artifact.targetPath)) continue;
        try {
          fs.unlinkSync(artifact.targetPath);
        } catch {
          this.warn(`Failed to remove session artifact ${artifact.targetPath}`);
        }
      }
      throw error;
    }
    return { status: 'relinked' };
  }

  private async readRelinkRecordedCwd(
    transcriptPath: string,
  ): Promise<string | undefined> {
    try {
      const handle = await fs.promises.open(transcriptPath, 'r');
      try {
        const buffer = Buffer.alloc(64 * 1024);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        const firstLine = buffer
          .subarray(0, bytesRead)
          .toString('utf8')
          .split('\n')[0];
        const record: unknown = JSON.parse(firstLine);
        if (record && typeof record === 'object' && !Array.isArray(record)) {
          const cwd = (record as Record<string, unknown>)['cwd'];
          return typeof cwd === 'string' ? cwd : undefined;
        }
      } finally {
        await handle.close();
      }
    } catch {
      // Best effort only; ambiguity is already sufficient to block migration.
    }
    return undefined;
  }

  private async readRelinkTranscript(
    transcriptPath: string,
    sessionId: string,
  ): Promise<RelinkTranscriptReadResult> {
    try {
      const contents = await fs.promises.readFile(transcriptPath, 'utf8');
      const parsed = this.parseRelinkTranscript(
        contents,
        sessionId,
        transcriptPath,
      );
      return parsed === undefined
        ? { status: 'invalid' }
        : { status: 'valid', recordedCwd: parsed.recordedCwd };
    } catch (error) {
      return { status: 'unavailable', detail: String(error) };
    }
  }

  private parseRelinkTranscript(
    contents: string,
    sessionId: string,
    transcriptPath: string,
  ):
    | { recordedCwd: string; records: Array<Record<string, unknown>> }
    | undefined {
    const records: Array<Record<string, unknown>> = [];
    const lines = contents.split('\n');
    for (const [index, line] of lines.entries()) {
      if (!line.trim()) continue;
      const parsed = jsonl.parseLineTolerantWithIntegrity<
        Record<string, unknown>
      >(line, transcriptPath);
      if (!parsed.complete && index !== lines.length - 1) return undefined;
      for (const record of parsed.records) {
        if (!record || typeof record !== 'object' || Array.isArray(record)) {
          return undefined;
        }
        if (
          typeof record['sessionId'] === 'string' &&
          record['sessionId'] !== sessionId
        ) {
          return undefined;
        }
        records.push(record);
      }
    }
    const first = records[0];
    if (
      first?.['sessionId'] !== sessionId ||
      typeof first['cwd'] !== 'string' ||
      first['cwd'].length === 0
    ) {
      return undefined;
    }
    if (
      !this.reconstructHistory(
        records as unknown as ChatRecord[],
      ).messages.some((record) => record.type !== 'system')
    )
      return undefined;
    return { recordedCwd: first['cwd'], records };
  }

  private rewriteRelinkTranscript(
    contents: string,
    sessionId: string,
    oldRoot: string,
  ): string {
    const parsed = this.parseRelinkTranscript(
      contents,
      sessionId,
      '<session-relink>',
    );
    if (parsed === undefined) {
      throw new Error('Invalid session transcript record.');
    }
    const rewritten = parsed.records.map((object) => {
      if ('cwd' in object) {
        object['cwd'] = remapRelinkPath(
          object['cwd'],
          oldRoot,
          this.projectRoot,
        );
      }
      return JSON.stringify(object);
    });
    return `${rewritten.join('\n')}\n`;
  }

  private rewriteRelinkJsonSidecar(data: Buffer, oldRoot: string): Buffer {
    try {
      const parsed: unknown = JSON.parse(data.toString('utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return data;
      }
      const object = parsed as Record<string, unknown>;
      if ('work_dir' in object) {
        object['work_dir'] = remapRelinkPath(
          object['work_dir'],
          oldRoot,
          this.projectRoot,
        );
      }
      return Buffer.from(`${JSON.stringify(object, null, 2)}\n`);
    } catch {
      return data;
    }
  }

  assertLegacySessionExecution(sessionId: string): void {
    if (
      isManagedExecutionTranscriptSync(this.getSessionTranscriptPath(sessionId))
    ) {
      throw new SessionExecutionEngineError(
        sessionId,
        'belongs to managed, cannot execute with legacy',
      );
    }
  }

  getWorktreeSessionPathForArchiveState(
    sessionId: string,
    state: SessionArchiveState,
  ): string {
    return this.getWorktreeSessionPathForState(sessionId, state);
  }

  /**
   * Returns the absolute path to the sidecar JSON file that stores the
   * session's GitHub PR binding for the given session id. The file may not
   * exist yet — consumers must handle ENOENT as "no PR binding".
   */
  getPrSessionPathForArchiveState(
    sessionId: string,
    state: SessionArchiveState,
  ): string {
    return this.getPrSessionPathForState(sessionId, state);
  }

  /**
   * Returns the absolute path to the sidecar JSON file that stores the
   * immutable start commit recorded when a session was branched from a
   * checkpoint. The file may not exist yet — consumers must handle ENOENT as
   * "no recorded branch point".
   */
  getBranchSessionPathForArchiveState(
    sessionId: string,
    state: SessionArchiveState,
  ): string {
    return this.getSessionBranchSidecarPathForState(sessionId, state);
  }

  /**
   * Returns the absolute path to the sidecar JSON file that stores the
   * session's Goal list projection for the given session id. The file may
   * not exist yet — consumers must handle ENOENT as "no goal".
   */
  getGoalSessionPathForArchiveState(
    sessionId: string,
    state: SessionArchiveState,
  ): string {
    return this.getGoalSessionPathForState(sessionId, state);
  }

  /**
   * Fires when the shell tool persists a `gh pr create` binding for a
   * session (agent process). The serve host wires this to mark the session
   * catalog so clients refetch the binding; unwired it is a no-op.
   */
  setSessionPrBoundCallback(
    callback:
      | ((sessionId: string, pr: { number: number; url: string }) => void)
      | undefined,
  ): void {
    this.sessionPrBoundCallback = callback;
  }

  /**
   * Exposes the registered callback so `Config.relocateWorkingDirectory`
   * can carry it onto the replacement service when it resets this one.
   */
  getSessionPrBoundCallback():
    | ((sessionId: string, pr: { number: number; url: string }) => void)
    | undefined {
    return this.sessionPrBoundCallback;
  }

  emitSessionPrBound(
    sessionId: string,
    pr: { number: number; url: string },
  ): void {
    this.sessionPrBoundCallback?.(sessionId, pr);
  }

  /**
   * Fires when the session's Goal projection changes (agent process journal
   * hook). The serve host wires this to mark the session catalog so clients
   * refetch the marker; unwired it is a no-op. Carries only the session id:
   * the notification is a pure catalog-clock mark, and the sidecar on disk
   * is the single source of the projected values.
   */
  setSessionGoalChangedCallback(
    callback: ((sessionId: string) => void) | undefined,
  ): void {
    this.sessionGoalChangedCallback = callback;
  }

  /**
   * Exposes the registered callback so `Config.relocateWorkingDirectory`
   * can carry it onto the replacement service when it resets this one.
   */
  getSessionGoalChangedCallback(): ((sessionId: string) => void) | undefined {
    return this.sessionGoalChangedCallback;
  }

  emitSessionGoalChanged(sessionId: string): void {
    this.sessionGoalChangedCallback?.(sessionId);
  }

  /**
   * Lists session ids that have a PR sidecar in the given archive state's
   * chats dir. Unlike {@link listSessions} (transcript-driven), this also
   * sees sessions whose binding sidecar was written before their first
   * transcript flush.
   */
  listSessionIdsWithPrSidecar(archiveState: SessionArchiveState): string[] {
    const chatsDir = this.getChatsDirForState(archiveState);
    let fileNames: string[];
    try {
      fileNames = fs.readdirSync(chatsDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    return fileNames
      .filter((name) => PR_SIDECAR_FILE_PATTERN.test(name))
      .map((name) => name.slice(0, -'.pr.json'.length));
  }

  /**
   * Project-membership check for sidecar-driven callers (the PR refresh
   * sweep) that enumerate chats-dir files directly. That enumeration —
   * unlike {@link listSessions} — also sees sessions of other projects
   * whose sanitized cwds collide onto the same chats dir, so the
   * transcript head must pass the same rule listSessions applies when it
   * exists. A missing transcript is inconclusive: the sidecar may predate
   * the session's first flush, so the binding must stay refreshable.
   */
  async sessionPrSidecarBelongsToCurrentProject(
    sessionId: string,
    archiveState: SessionArchiveState,
  ): Promise<boolean> {
    let records: ChatRecord[];
    try {
      records = await jsonl.readLines<ChatRecord>(
        this.getSessionFilePath(sessionId, archiveState),
        1,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.warn(
          `sessionPrSidecarBelongsToCurrentProject: failed to read ${sessionId}: ${error}`,
        );
      }
      return true;
    }
    const head = records[0];
    if (!head || typeof head.cwd !== 'string') return true;
    return this.sessionBelongsToCurrentProject(sessionId, head.cwd);
  }

  private async readProjectSessionHead(
    sessionId: string,
    filePath: string,
  ): Promise<ChatRecord | undefined> {
    try {
      const records = await jsonl.readLines<ChatRecord>(filePath, 1);
      if (records.length === 0) {
        return undefined;
      }
      const firstRecord = records[0];
      if (
        typeof firstRecord.sessionId !== 'string' ||
        typeof firstRecord.cwd !== 'string' ||
        firstRecord.sessionId.toLowerCase() !== sessionId.toLowerCase() ||
        !(await this.sessionBelongsToCurrentProject(sessionId, firstRecord.cwd))
      ) {
        return undefined;
      }
      return firstRecord;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      }
      this.warn(`readProjectSessionHead: failed to read ${filePath}: ${error}`);
      throw error;
    }
  }

  /**
   * Reads the persisted `parentSessionId` for a single session (active or
   * archived), or undefined when it has no parent. Used to re-seed a live entry
   * on restore/resume so a restored sub-session's status still reports its
   * lineage after a daemon restart. Best-effort: a read failure returns
   * undefined rather than throwing — a missing link must never fail a restore.
   */
  async readParentSessionId(sessionId: string): Promise<string | undefined> {
    return (await this.readCreationMetadata(sessionId)).parentSessionId;
  }

  /** Reads immutable creation metadata for an active or archived session. */
  async readCreationMetadata(sessionId: string): Promise<{
    parentSessionId?: string;
    sourceType?: string;
    sourceId?: string;
  }> {
    return (
      (await this.readCreationMetadataInternal(
        sessionId,
        ['active', 'archived'],
        false,
      )) ?? {}
    );
  }

  /** Reads one location, returning undefined unless its head is fully readable. */
  async readCreationMetadataIfReadable(
    sessionId: string,
    state: SessionArchiveState,
  ): Promise<
    | {
        parentSessionId?: string;
        sourceType?: string;
        sourceId?: string;
      }
    | undefined
  > {
    return this.readCreationMetadataInternal(sessionId, [state], true);
  }

  private async readCreationMetadataInternal(
    sessionId: string,
    states: readonly SessionArchiveState[],
    requireCompleteLines: boolean,
  ): Promise<
    | {
        parentSessionId?: string;
        sourceType?: string;
        sourceId?: string;
      }
    | undefined
  > {
    for (const state of states) {
      const filePath = this.getSessionFilePath(sessionId, state);
      try {
        let records: ChatRecord[];
        if (requireCompleteLines) {
          const result = await jsonl.readLinesWithIntegrity<ChatRecord>(
            filePath,
            MAX_PROMPT_SCAN_LINES,
          );
          if (!result.complete) continue;
          records = result.records;
        } else {
          records = await jsonl.readLines<ChatRecord>(
            filePath,
            MAX_PROMPT_SCAN_LINES,
          );
        }
        if (records.length === 0) continue;
        if (
          !(await this.sessionBelongsToCurrentProject(
            records[0].sessionId,
            records[0].cwd,
          ))
        ) {
          continue;
        }
        return this.extractCreationMetadataFromFile(filePath, records);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        this.warn(
          `readCreationMetadata: failed to read ${sessionId}: ${error}`,
        );
      }
    }
    return undefined;
  }

  async getSessionLocation(sessionId: string): Promise<SessionLocation> {
    if (!SESSION_FILE_PATTERN.test(`${sessionId}.jsonl`)) {
      return undefined;
    }

    const [active, archived] = await Promise.all([
      this.readProjectSessionHead(
        sessionId,
        this.getSessionFilePath(sessionId, 'active'),
      ),
      this.readProjectSessionHead(
        sessionId,
        this.getSessionFilePath(sessionId, 'archived'),
      ),
    ]);

    if (active && archived) return 'conflict';
    if (active) return 'active';
    if (archived) return 'archived';
    return undefined;
  }

  /**
   * Classifies exact-spelling transcript files for lifecycle maintenance.
   * Unlike {@link getSessionLocation}, empty or damaged regular files still
   * occupy their state. A readable head that explicitly belongs to another
   * workspace remains unavailable to this service.
   */
  async getMaintainableSessionLocation(
    sessionId: string,
  ): Promise<SessionLocation> {
    try {
      return (await this.resolveMaintainableSessionSnapshot(sessionId, false))
        .location;
    } catch (error) {
      if (
        error instanceof SessionStorageEntryError &&
        error.reason === 'foreign_project'
      ) {
        return undefined;
      }
      throw error;
    }
  }

  async getSessionTranscriptLocationForLifecycle(
    sessionId: string,
  ): Promise<SessionLocation> {
    return (await this.resolveMaintainableSessionSnapshot(sessionId, false))
      .location;
  }

  private async resolveMaintainableSessionSnapshot(
    sessionId: string,
    captureIdentity = true,
  ): Promise<MaintainableSessionSnapshot> {
    if (!SESSION_FILE_PATTERN.test(`${sessionId}.jsonl`)) {
      return { location: undefined, identities: [] };
    }

    const identities: MaintainableSessionFileIdentity[] = [];
    let hasForeignState = false;
    for (const state of ['active', 'archived'] as const) {
      try {
        const identity = await this.readMaintainableSessionIdentity(
          sessionId,
          state,
          captureIdentity,
        );
        if (identity) identities.push(identity);
      } catch (error) {
        if (
          error instanceof SessionStorageEntryError &&
          error.reason === 'foreign_project'
        ) {
          hasForeignState = true;
          continue;
        }
        throw error;
      }
    }
    if (hasForeignState) {
      if (identities.length === 0) {
        throw new SessionStorageEntryError(sessionId, 'foreign_project');
      }
      throw new SessionStorageEntryError(sessionId, 'ambiguous_project');
    }
    const active = identities.some((identity) => identity.state === 'active');
    const archived = identities.some(
      (identity) => identity.state === 'archived',
    );
    return {
      location:
        active && archived
          ? 'conflict'
          : active
            ? 'active'
            : archived
              ? 'archived'
              : undefined,
      identities,
    };
  }

  private async readMaintainableSessionIdentity(
    sessionId: string,
    state: SessionArchiveState,
    captureIdentity: boolean,
  ): Promise<MaintainableSessionFileIdentity | undefined> {
    const filePath = this.getSessionFilePath(sessionId, state);
    let fileHandle: fs.promises.FileHandle;
    try {
      fileHandle = await fs.promises.open(
        filePath,
        fs.constants.O_RDONLY |
          (process.platform === 'win32'
            ? 0
            : (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)),
      );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return undefined;
      if (code === 'ELOOP') {
        throw new SessionStorageEntryError(sessionId, 'non_regular');
      }
      throw error;
    }

    try {
      const opened = this.maintainableSessionIdentity(
        sessionId,
        state,
        filePath,
        await fileHandle.stat(),
      );
      const firstRecord = (
        await findFirstMaintainableRecord(fileHandle, filePath)
      )?.record;
      if (firstRecord) {
        if (
          typeof firstRecord.sessionId !== 'string' ||
          typeof firstRecord.cwd !== 'string'
        ) {
          throw new SessionStorageEntryError(sessionId, 'unknown_project');
        }
        if (firstRecord.sessionId.toLowerCase() !== sessionId.toLowerCase()) {
          throw new SessionStorageEntryError(sessionId, 'foreign_project');
        }
        if (
          !(await this.sessionBelongsToCurrentProject(
            firstRecord.sessionId,
            firstRecord.cwd,
          ))
        ) {
          throw new SessionStorageEntryError(sessionId, 'foreign_project');
        }
      }

      const current = this.maintainableSessionIdentity(
        sessionId,
        state,
        filePath,
        await fs.promises.lstat(filePath),
      );
      const stillOpened = this.maintainableSessionIdentity(
        sessionId,
        state,
        filePath,
        await fileHandle.stat(),
      );
      if (
        !this.sameMaintainableSessionIdentity(opened, current) ||
        !this.sameMaintainableSessionIdentity(opened, stillOpened)
      ) {
        throw new SessionTranscriptChangedError();
      }
      return captureIdentity ? current : opened;
    } finally {
      await fileHandle.close();
    }
  }

  private maintainableSessionIdentity(
    sessionId: string,
    state: SessionArchiveState,
    filePath: string,
    stats: fs.Stats,
  ): MaintainableSessionFileIdentity {
    if (!stats.isFile()) {
      throw new SessionStorageEntryError(sessionId, 'non_regular');
    }
    if (!hasVerifiableInode(stats.ino)) {
      throw new SessionTranscriptIdentityUnavailableError();
    }
    return {
      state,
      filePath,
      dev: stats.dev,
      ino: stats.ino,
      size: stats.size,
      mtimeMs: stats.mtimeMs,
      ctimeMs: stats.ctimeMs,
    };
  }

  private sameMaintainableSessionIdentity(
    expected: MaintainableSessionFileIdentity,
    actual: MaintainableSessionFileIdentity,
  ): boolean {
    return (
      expected.state === actual.state &&
      expected.filePath === actual.filePath &&
      expected.dev === actual.dev &&
      expected.ino === actual.ino &&
      expected.size === actual.size &&
      expected.mtimeMs === actual.mtimeMs &&
      expected.ctimeMs === actual.ctimeMs
    );
  }

  private assertMaintainableSessionUnchanged(
    sessionId: string,
    snapshot: MaintainableSessionSnapshot,
  ): void {
    for (const state of ['active', 'archived'] as const) {
      const expected = snapshot.identities.find(
        (identity) => identity.state === state,
      );
      const filePath = this.getSessionFilePath(sessionId, state);
      let stats: fs.Stats;
      try {
        stats = fs.lstatSync(filePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          if (!expected) continue;
          throw new SessionTranscriptChangedError();
        }
        throw error;
      }
      if (!expected) throw new SessionTranscriptChangedError();
      const actual = this.maintainableSessionIdentity(
        sessionId,
        state,
        filePath,
        stats,
      );
      if (!this.sameMaintainableSessionIdentity(expected, actual)) {
        throw new SessionTranscriptChangedError();
      }
    }
  }

  /**
   * Finds a persisted session whose UUID filename differs only by case.
   * Legacy CLI sessions may have been written with `uuidgen`'s uppercase
   * spelling, while daemon-facing caller IDs are canonicalized to lowercase.
   */
  async findSessionIdIgnoringCase(
    sessionId: string,
  ): Promise<string | undefined> {
    const expectedFileName = `${sessionId}.jsonl`.toLowerCase();
    const candidates = new Map<string, Set<SessionArchiveState>>();
    for (const state of ['active', 'archived'] as const) {
      let fileNames: string[];
      try {
        fileNames = await fs.promises.readdir(this.getChatsDirForState(state));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      for (const fileName of fileNames) {
        if (fileName.toLowerCase() !== expectedFileName) continue;
        // `getSessionLocation` classifies only pattern-matching names, so a
        // name it would reject (agent-suffixed ids) must not be enumerated
        // here either — otherwise it reads back as occupied-but-unreadable.
        if (!SESSION_FILE_PATTERN.test(fileName)) continue;
        const candidateSessionId = fileName.slice(0, -'.jsonl'.length);
        const states = candidates.get(candidateSessionId) ?? new Set();
        states.add(state);
        candidates.set(candidateSessionId, states);
      }
    }
    // Conflict decisions are content-based, not filename-based: a file whose
    // head recovers no records (crash-mid-append tear, foreign project) still
    // occupies the id, but does not make a loadable session conflict with one.
    const readable: Array<{
      candidateSessionId: string;
      state: SessionArchiveState;
    }> = [];
    for (const candidateSessionId of candidates.keys()) {
      const location = await this.getSessionLocation(candidateSessionId);
      if (location === 'conflict') {
        throw new SessionIdCaseConflictError(sessionId, candidateSessionId);
      }
      if (location !== undefined) {
        readable.push({ candidateSessionId, state: location });
      }
    }
    if (readable.length === 1) return readable[0].candidateSessionId;
    if (readable.length > 1) {
      // On a case-insensitive filesystem every spelling opens the same physical
      // transcript, so several spellings can each report a readable location
      // while only one file exists. Collapse those aliases before calling it a
      // conflict.
      const aliased = this.resolveAliasedReadableCandidate(
        readable,
        candidates,
      );
      if (aliased !== undefined) return aliased;
      throw new SessionIdCaseConflictError(sessionId);
    }
    // No candidate recovered records. A transcript under a *different* spelling
    // still occupies the id, because minting the requested spelling beside it
    // would create the case-only twin that makes both permanently
    // unrestorable. The requested spelling's own file is a twin of nothing, so
    // it never counts as occupancy: that is how a first run which crashed
    // before its first record resumes its own 0-byte transcript, and it keeps
    // this resolver consistent with `getSessionLocation`, which already calls
    // that file nonexistent. Anything that raced away is genuinely absent.
    let occupyingSpelling: string | undefined;
    for (const [candidateSessionId, states] of candidates) {
      if (candidateSessionId === sessionId) continue;
      for (const state of states) {
        if (fs.existsSync(this.getSessionFilePath(candidateSessionId, state))) {
          occupyingSpelling = candidateSessionId;
          break;
        }
      }
      if (occupyingSpelling !== undefined) break;
    }
    if (occupyingSpelling === undefined) return undefined;
    throw new SessionIdCaseConflictError(
      sessionId,
      // Naming the single enumerated spelling is actionable; with several, no
      // one of them is the answer.
      candidates.size === 1 ? occupyingSpelling : undefined,
      'unreadable_transcript',
    );
  }

  /**
   * Collapses readable candidates that are case-variant spellings of one
   * physical transcript, as happens on case-insensitive filesystems where
   * every spelling opens the same file. Returns the spelling whose own
   * directory entry backs that file, or undefined when the candidates are
   * genuinely distinct transcripts (a real conflict) or when the filesystem
   * cannot prove otherwise. An I/O failure other than a vanished file is not
   * evidence of a conflict, so it propagates instead of being reported as one.
   */
  private resolveAliasedReadableCandidate(
    readable: Array<{
      candidateSessionId: string;
      state: SessionArchiveState;
    }>,
    candidates: Map<string, Set<SessionArchiveState>>,
  ): string | undefined {
    const identities = new Set<string>();
    const owners: string[] = [];
    for (const { candidateSessionId, state } of readable) {
      let stats: fs.Stats;
      try {
        stats = fs.statSync(this.getSessionFilePath(candidateSessionId, state));
      } catch (error) {
        // A transcript that raced away is no longer a competing spelling; any
        // other failure says nothing about aliasing and must not be laundered
        // into a permanent-looking conflict.
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      // Filesystems that do not expose inodes report 0 for every file, so
      // `dev:ino` would collapse genuinely distinct transcripts onto one
      // identity. Without that proof, report a conflict rather than pick one.
      if (!hasVerifiableInode(stats.ino)) return undefined;
      identities.add(`${stats.dev}:${stats.ino}`);
      if (identities.size > 1) return undefined;
      // The readable state was reached through a case-folded path unless this
      // spelling is itself a directory entry of that state.
      if (candidates.get(candidateSessionId)?.has(state)) {
        owners.push(candidateSessionId);
      }
    }
    return owners.length === 1 ? owners[0] : undefined;
  }

  private removeFileIfExists(filePath: string): void {
    try {
      fs.unlinkSync(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
  }

  private removeWorktreeSidecars(sessionId: string): void {
    for (const state of ['active', 'archived'] as const) {
      const sidecar = this.getWorktreeSessionPathForState(sessionId, state);
      let present = false;
      try {
        present =
          fs.lstatSync(sidecar, { throwIfNoEntry: false }) !== undefined;
      } catch {
        present = false;
      }
      if (present) {
        try {
          this.removeFileIfExists(sidecar);
        } catch (error) {
          this.warn(
            `worktree sidecar not removed: ${sidecar}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
    }
  }

  private removePrSidecars(sessionId: string): void {
    for (const state of ['active', 'archived'] as const) {
      const sidecar = this.getPrSessionPathForState(sessionId, state);
      if (fs.existsSync(sidecar)) {
        this.removeFileIfExists(sidecar);
      }
    }
  }

  private removeGoalSidecars(sessionId: string): void {
    for (const state of ['active', 'archived'] as const) {
      const sidecar = this.getGoalSessionPathForState(sessionId, state);
      if (fs.existsSync(sidecar)) {
        this.removeFileIfExists(sidecar);
      }
    }
  }

  private removeSessionTitleSidecars(sessionId: string): void {
    for (const state of ['active', 'archived'] as const) {
      removeSessionTitleSidecar(
        this.getSessionTitleSidecarPathForState(sessionId, state),
      );
    }
  }

  private removeSessionBranchSidecars(sessionId: string): void {
    for (const state of ['active', 'archived'] as const) {
      removeSessionBranchSidecar(
        this.getSessionBranchSidecarPathForState(sessionId, state),
      );
    }
  }

  private removeArtifactSummarySidecars(sessionId: string): void {
    for (const state of ['active', 'archived'] as const) {
      removeSessionArtifactSummarySidecar(
        this.getArtifactSummaryPathForState(sessionId, state),
      );
    }
  }

  private removePromptTimeSidecars(sessionId: string): void {
    for (const state of ['active', 'archived'] as const) {
      removeSessionPromptTimeSidecar(
        this.getPromptTimeSidecarPathForState(sessionId, state),
      );
    }
  }

  private removePromptLedgers(sessionId: string): void {
    for (const state of ['active', 'archived'] as const) {
      const ledger = this.getPromptLedgerPathForState(sessionId, state);
      if (fs.existsSync(ledger)) {
        this.removeFileIfExists(ledger);
      }
    }
  }

  private removeFileHistoryBackups(sessionId: string): void {
    fs.rmSync(
      path.join(Storage.getGlobalQwenDir(), FILE_HISTORY_DIR, sessionId),
      { recursive: true, force: true },
    );
  }

  private async removeSessionOrganization(
    sessionId: string,
    assertCleanupOwned?: () => void,
    propagateFailure = false,
  ): Promise<void> {
    try {
      const service = new SessionOrganizationService(
        this.projectRoot,
        (message) => {
          this.warn(message);
        },
      );
      if (assertCleanupOwned) {
        await service.removeSession(sessionId, {
          assertCanCommit: assertCleanupOwned,
        });
      } else {
        await service.removeSession(sessionId);
      }
    } catch (error) {
      if (error instanceof SessionWriterError) throw error;
      assertCleanupOwned?.();
      if (propagateFailure) throw error;
      this.warn(
        `removeSession: failed to clear session organization for ${sessionId}: ${error}`,
      );
    }
  }

  private async removeSessionOrganizations(
    sessionIds: string[],
  ): Promise<void> {
    if (sessionIds.length === 0) return;
    try {
      await new SessionOrganizationService(this.projectRoot, (message) => {
        this.warn(message);
      }).removeSessions(sessionIds);
    } catch (error) {
      this.warn(
        `removeSessions: failed to clear session organization for ${sessionIds.join(
          ', ',
        )}: ${error}`,
      );
    }
  }

  private moveOptionalFile(sourcePath: string, targetPath: string): boolean {
    if (!fs.existsSync(sourcePath)) {
      return false;
    }
    if (fs.existsSync(targetPath)) {
      throw new Error('Archive sidecar conflict: destination already exists');
    }
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.renameSync(sourcePath, targetPath);
    return true;
  }

  /**
   * Move a prompt terminal ledger sidecar across archive states. Unlike a
   * bare rename, an existing destination does not wedge the pair forever:
   * the ledger is append-only JSONL, so the older half is concatenated before
   * the newer half (preserving write order) and the source is unlinked. Throws
   * propagate to the caller, which owns the warn-only policy — a ledger
   * problem must never block the transcript move.
   */
  private moveLedgerSidecar(
    sourcePath: string,
    destinationPath: string,
    action: 'archive' | 'unarchive',
    assertCanCommit?: () => void,
  ): void {
    if (!fs.existsSync(sourcePath)) {
      return;
    }
    fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
    if (!fs.existsSync(destinationPath)) {
      fs.renameSync(sourcePath, destinationPath);
      return;
    }
    // Destination already exists (e.g. a partially completed archive
    // cycle): merge instead of wedging. Newline padding seals both
    // boundaries so lines cannot fuse into one — the ledger reader skips
    // blank lines, so a redundant newline is harmless while a fused line
    // would drop both records.
    const sourceContents = fs.readFileSync(sourcePath, 'utf8');
    if (sourceContents.length > 0) {
      const payload = sourceContents.endsWith('\n')
        ? sourceContents
        : `${sourceContents}\n`;
      if (action === 'archive') {
        assertCanCommit?.();
        fs.appendFileSync(destinationPath, `\n${payload}`, 'utf8');
      } else {
        const destinationContents = fs.readFileSync(destinationPath, 'utf8');
        atomicWriteFileSync(
          destinationPath,
          `${payload}${destinationContents.length > 0 ? '\n' : ''}${destinationContents}`,
          { encoding: 'utf8', assertCanCommit },
        );
      }
    }
    assertCanCommit?.();
    fs.unlinkSync(sourcePath);
  }

  /**
   * A conflict resolution keeps one transcript and drops the other. The kept
   * transcript's label wins: move the dropped side's sidecar in only when the
   * kept side has none, and discard it otherwise. The dropped side's artifact
   * count is always discarded: the kept transcript has a different artifact
   * set, so the count must not transfer; the kept side's own sidecar (if any)
   * stays, and the load-time seed regenerates a missing one.
   */
  private reconcileSidecarsOnConflict(
    sessionId: string,
    keptState: SessionArchiveState,
    droppedState: SessionArchiveState,
  ): void {
    const kept = this.getSessionTitleSidecarPathForState(sessionId, keptState);
    const dropped = this.getSessionTitleSidecarPathForState(
      sessionId,
      droppedState,
    );
    if (fs.existsSync(kept)) {
      removeSessionTitleSidecar(dropped);
    } else {
      moveSessionTitleSidecar(dropped, kept);
    }
    removeSessionArtifactSummarySidecar(
      this.getArtifactSummaryPathForState(sessionId, droppedState),
    );
    removeSessionPromptTimeSidecar(
      this.getPromptTimeSidecarPathForState(sessionId, droppedState),
    );
  }

  // The kept transcript's Goal is authoritative. Unlike a title label, an
  // absent goal sidecar is a VALUE: the surviving session's goal may have
  // been cleared, so adopting the dropped lineage's projection would
  // resurrect a goal the kept transcript no longer records (and an archived
  // survivor is never reloaded to repair it). Always discard the dropped
  // projection; the survivor's marker is rebuilt from its own transcript on
  // the next transition or restore — a missing marker beats a wrong one.
  private async reconcileGoalSidecarOnConflict(
    sessionId: string,
    droppedState: SessionArchiveState,
  ): Promise<void> {
    const dropped = this.getGoalSessionPathForState(sessionId, droppedState);
    await deleteSessionGoalSidecar(dropped);
  }

  /**
   * The kept transcript's recorded branch point wins; mirror the title
   * sidecar's conflict policy so a checkpoint-branch start commit follows the
   * surviving transcript.
   */
  private reconcileBranchSidecarOnConflict(
    sessionId: string,
    keptState: SessionArchiveState,
    droppedState: SessionArchiveState,
  ): void {
    const kept = this.getSessionBranchSidecarPathForState(sessionId, keptState);
    const dropped = this.getSessionBranchSidecarPathForState(
      sessionId,
      droppedState,
    );
    if (fs.existsSync(kept)) {
      removeSessionBranchSidecar(dropped);
    } else {
      moveSessionBranchSidecar(dropped, kept);
    }
  }

  private async moveArchiveSidecars(
    sessionId: string,
    action: 'archive' | 'unarchive',
    assertCleanupOwned?: () => void,
  ): Promise<void> {
    await this.moveSessionSidecars(
      sessionId,
      action,
      { service: this, state: action === 'archive' ? 'active' : 'archived' },
      { service: this, state: action === 'archive' ? 'archived' : 'active' },
      assertCleanupOwned,
    );
  }

  private async moveSessionSidecars(
    sessionId: string,
    action: 'archive' | 'unarchive' | 'move',
    source: { service: SessionService; state: SessionArchiveState },
    destination: { service: SessionService; state: SessionArchiveState },
    assertCleanupOwned?: () => void,
  ): Promise<void> {
    const from = source.service;
    const to = destination.service;
    const sourceState = source.state;
    const destinationState = destination.state;
    const sourceWorktree = from.getWorktreeSessionPathForState(
      sessionId,
      sourceState,
    );
    const destinationWorktree = to.getWorktreeSessionPathForState(
      sessionId,
      destinationState,
    );
    assertCleanupOwned?.();
    try {
      this.moveOptionalFile(sourceWorktree, destinationWorktree);
    } catch (error) {
      this.warn(
        `${action}Sessions: failed to move worktree sidecar for ${sessionId} from ${sourceWorktree} to ${destinationWorktree}: ${error}`,
      );
    }
    try {
      // The move runs under the sidecar lock covering both endpoints: the
      // session child's shell binder may hold a pending write on either
      // half, and an unlocked move would clobber and unlink it. The
      // ownership fence runs inside the lock at each mutation, and a
      // split pair is merged there (see moveSessionPrSidecar).
      await moveSessionPrSidecar(
        from.getPrSessionPathForState(sessionId, sourceState),
        to.getPrSessionPathForState(sessionId, destinationState),
        assertCleanupOwned,
      );
    } catch (error) {
      if (error instanceof SessionWriterError) throw error;
      assertCleanupOwned?.();
      this.warn(
        `${action}Sessions: failed to move pr sidecar for ${sessionId}: ${error}`,
      );
    }
    try {
      assertCleanupOwned?.();
      await moveSessionGoalSidecar(
        from.getGoalSessionPathForState(sessionId, sourceState),
        to.getGoalSessionPathForState(sessionId, destinationState),
      );
    } catch (error) {
      assertCleanupOwned?.();
      this.warn(
        `${action}Sessions: failed to move goal sidecar for ${sessionId}: ${error}`,
      );
    }
    const sourceLedger = from.getPromptLedgerPathForState(
      sessionId,
      sourceState,
    );
    const destinationLedger = to.getPromptLedgerPathForState(
      sessionId,
      destinationState,
    );
    try {
      assertCleanupOwned?.();
      this.moveLedgerSidecar(
        sourceLedger,
        destinationLedger,
        action === 'unarchive' ? 'unarchive' : 'archive',
        assertCleanupOwned,
      );
    } catch (error) {
      if (error instanceof SessionWriterError) throw error;
      assertCleanupOwned?.();
      this.warn(
        `${action}Sessions: failed to move prompt ledger for ${sessionId} from ${sourceLedger} to ${destinationLedger}: ${error}`,
      );
    }
    try {
      assertCleanupOwned?.();
      moveSessionTitleSidecar(
        from.getSessionTitleSidecarPathForState(sessionId, sourceState),
        to.getSessionTitleSidecarPathForState(sessionId, destinationState),
      );
    } catch (error) {
      assertCleanupOwned?.();
      this.warn(
        `${action}Sessions: failed to move title sidecar for ${sessionId}: ${error}`,
      );
    }
    try {
      assertCleanupOwned?.();
      moveSessionBranchSidecar(
        from.getSessionBranchSidecarPathForState(sessionId, sourceState),
        to.getSessionBranchSidecarPathForState(sessionId, destinationState),
      );
    } catch (error) {
      assertCleanupOwned?.();
      this.warn(
        `${action}Sessions: failed to move branch sidecar for ${sessionId}: ${error}`,
      );
    }
    try {
      assertCleanupOwned?.();
      moveSessionArtifactSummarySidecar(
        from.getArtifactSummaryPathForState(sessionId, sourceState),
        to.getArtifactSummaryPathForState(sessionId, destinationState),
      );
    } catch (error) {
      assertCleanupOwned?.();
      this.warn(
        `${action}Sessions: failed to move artifact summary sidecar for ${sessionId}: ${error}`,
      );
    }
    try {
      assertCleanupOwned?.();
      moveSessionPromptTimeSidecar(
        from.getPromptTimeSidecarPathForState(sessionId, sourceState),
        to.getPromptTimeSidecarPathForState(sessionId, destinationState),
      );
    } catch (error) {
      assertCleanupOwned?.();
      this.warn(
        `${action}Sessions: failed to move prompt-time sidecar for ${sessionId}: ${error}`,
      );
    }
  }

  private sessionFileMoveError(
    action: 'archive' | 'unarchive' | 'move',
    error: unknown,
  ): Error {
    const code = (error as NodeJS.ErrnoException).code ?? 'unknown error';
    return new Error(`Failed to ${action} session file: ${code}`);
  }

  /**
   * Reads the session title from a JSONL file.
   *
   * Delegates to {@link readLastJsonStringFieldSync}, which scans the tail
   * window first (fast path; almost always hits because finalize() re-appends
   * the title on every lifecycle event) and falls back to a bounded head
   * window when the tail has no match. The `custom_title` line-marker guards
   * against false matches from user content that happens to include a
   * `customTitle` field.
   */
  private readSessionTitleFromFile(
    filePath: string,
    tailBuffer?: Buffer,
  ): string | undefined {
    // Match only on actual custom_title system records. `'custom_title'` as
    // a loose substring can land on a user message that happens to contain
    // the literal "custom_title" (code review of this very file, etc.);
    // requiring the full `"subtype":"custom_title"` pattern guarantees the
    // match is on a system record written by {@link writeLineSync}, which
    // JSON.stringifies records in a predictable compact form.
    return readLastJsonStringFieldSync(
      filePath,
      'customTitle',
      '"subtype":"custom_title"',
      tailBuffer,
    );
  }

  /**
   * Reads the objective of the session's CURRENT Goal from the transcript's
   * tail window.
   *
   * Goal state is a lifecycle, not an append-only label: `/goal clear` writes
   * a `goal_state` record with `goal: null` and no `objective` at all. So the
   * newest `goal_state` line decides, including when it carries no objective
   * — reading "the last objective on any goal_state line" would keep showing
   * a goal the user cleared.
   *
   * This scan runs only when the parsed record prefix is truncated or
   * malformed. A miss stays unlabelled because an unreachable newer record
   * may have cleared the Goal.
   */
  private readSessionGoalObjectiveFromFile(
    filePath: string,
    tailBuffer?: Buffer,
  ): string | undefined {
    const scan = readLastMatchingLineFieldSync(
      filePath,
      '"subtype":"goal_state"',
      'objective',
      tailBuffer,
      undefined,
      readGoalStateObjective,
    );
    if (scan.matched) {
      return scan.value ? this.truncatePromptForDisplay(scan.value) : undefined;
    }
    return undefined;
  }

  /**
   * Single owner of the session-label goal fallback, called from both
   * producers ({@link listSessions} and {@link getSessionListItem}). Keeping
   * the policy — skip when a title or prompt already labels the session, use
   * demonstrably complete parsed records, otherwise use the bounded file scan
   * — in one place is what stops the TUI picker and the serve conversation
   * path from disagreeing about the same session.
   */
  private resolveGoalObjective(
    prompt: string,
    title: string | undefined,
    filePath: string,
    records: ChatRecord[],
    recordsComplete: boolean,
    tailBuffer?: Buffer,
  ): string | undefined {
    if (prompt || title) return undefined;
    if (recordsComplete && records.length < MAX_PROMPT_SCAN_LINES) {
      return this.extractGoalObjectiveFromRecords(records);
    }
    return this.readSessionGoalObjectiveFromFile(filePath, tailBuffer);
  }

  /**
   * Reads both the custom title and its source from a session file in a
   * single pass — the helper extracts both fields from the same matching
   * `custom_title` line, so the pair is always consistent (never one field
   * from an old record and another from a new one).
   *
   * `titleSource` is absent on legacy records written before the field was
   * introduced — callers treat `undefined` as equivalent to `'manual'` so a
   * user's pre-upgrade rename is never displayed as if it were auto-generated.
   */
  private readSessionTitleInfoFromFile(
    filePath: string,
    tailBuffer?: Buffer,
    knownManaged?: boolean,
  ): {
    title?: string;
    source?: TitleSource;
  } {
    const managed =
      knownManaged === false
        ? undefined
        : readManagedSessionTitleInfoSync(
            filePath,
            this.storage.getRuntimeBaseDir(),
            tailBuffer,
          );
    return managed ?? readSessionTitleInfoFromFileSync(filePath, tailBuffer);
  }

  /**
   * Extracts the `parent_session` record's `parentSessionId` from records
   * ALREADY read for the listing (the first {@link MAX_PROMPT_SCAN_LINES}), or
   * undefined when the session has no parent. The record is written once right
   * after the sub-session is created — before any prompt — so it is reliably
   * within that window. No extra file open, unlike the title (which re-anchors
   * at EOF and needs its own tail-then-head scan).
   */
  private extractCreationMetadataFromRecords(records: ChatRecord[]): {
    parentSessionId?: string;
    sourceType?: string;
    sourceId?: string;
  } {
    let parentSessionId: string | undefined;
    let sourceType: string | undefined;
    let sourceId: string | undefined;
    for (const record of records) {
      if (record.type === 'system' && record.subtype === 'parent_session') {
        const payload = record.systemPayload as
          { parentSessionId?: unknown } | undefined;
        if (
          parentSessionId === undefined &&
          typeof payload?.parentSessionId === 'string'
        ) {
          parentSessionId = payload.parentSessionId;
        }
      }
      if (record.type === 'system' && record.subtype === 'session_source') {
        const payload = record.systemPayload as
          { sourceType?: unknown; sourceId?: unknown } | undefined;
        if (
          sourceType === undefined &&
          typeof payload?.sourceType === 'string'
        ) {
          sourceType = payload.sourceType;
          sourceId =
            typeof payload.sourceId === 'string' ? payload.sourceId : undefined;
        }
      }
    }
    return {
      ...(parentSessionId ? { parentSessionId } : {}),
      ...(sourceType ? { sourceType } : {}),
      ...(sourceId !== undefined ? { sourceId } : {}),
    };
  }

  private extractCreationMetadataFromFile(
    filePath: string,
    records: ChatRecord[],
    tailBuffer?: Buffer,
    knownManaged?: boolean,
    catalogTailSource?: CatalogTranscriptMetadata['source'],
  ): {
    parentSessionId?: string;
    sourceType?: string;
    sourceId?: string;
  } {
    const metadata = this.extractCreationMetadataFromRecords(records);
    if (metadata.sourceType !== undefined) return metadata;

    const tailSource =
      catalogTailSource ?? this.readSessionSourceFromTail(filePath, tailBuffer);
    if (tailSource.sourceType === undefined) {
      const managedSource =
        knownManaged === false
          ? undefined
          : readManagedSessionSourceSync(
              filePath,
              this.storage.getRuntimeBaseDir(),
              tailBuffer,
            );
      return managedSource?.sourceType === undefined
        ? metadata
        : { ...metadata, ...managedSource };
    }
    return {
      ...metadata,
      ...tailSource,
    };
  }

  private readSessionSourceFromTail(
    filePath: string,
    scratchBuffer?: Buffer,
    verifiedFile?: { fd: number; size: number },
  ): { sourceType?: string; sourceId?: string } {
    let fd = verifiedFile?.fd;
    try {
      const fileSize = verifiedFile?.size ?? fs.statSync(filePath).size;
      if (fileSize === 0) return {};
      const readStart = Math.max(0, fileSize - TAIL_READ_SIZE);
      const readLength = Math.min(fileSize, TAIL_READ_SIZE);
      const buffer =
        scratchBuffer && scratchBuffer.length >= readLength
          ? scratchBuffer
          : Buffer.alloc(readLength);

      fd ??= fs.openSync(filePath, 'r');
      const bytesRead = fs.readSync(fd, buffer, 0, readLength, readStart);
      let firstSegmentIsPartial = false;
      if (readStart > 0) {
        const peek = Buffer.alloc(1);
        fs.readSync(fd, peek, 0, 1, readStart - 1);
        firstSegmentIsPartial = peek[0] !== 0x0a;
      }

      return this.extractSessionSourceFromTail(
        buffer.toString('utf8', 0, bytesRead),
        firstSegmentIsPartial,
      );
    } catch {
      return {};
    } finally {
      if (fd !== undefined && verifiedFile === undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // Best-effort after the metadata result has already been decided.
        }
      }
    }
  }

  private extractSessionSourceFromTail(
    tail: string,
    firstSegmentIsPartial: boolean,
  ): { sourceType?: string; sourceId?: string } {
    const lines = tail.split('\n');
    const start = firstSegmentIsPartial ? 1 : 0;
    for (let i = lines.length - 1; i >= start; i--) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      let record: ChatRecord;
      try {
        record = JSON.parse(trimmed) as ChatRecord;
      } catch {
        continue;
      }
      if (record.type !== 'system' || record.subtype !== 'session_source') {
        continue;
      }
      const payload = record.systemPayload as
        { sourceType?: unknown; sourceId?: unknown } | undefined;
      if (typeof payload?.sourceType !== 'string') continue;
      return {
        sourceType: payload.sourceType,
        ...(typeof payload.sourceId === 'string'
          ? { sourceId: payload.sourceId }
          : {}),
      };
    }
    return {};
  }

  /**
   * Public accessor: returns both the current custom title and its source
   * for a given session. Used by `ChatRecordingService` on resume to
   * preserve the persisted `titleSource` rather than defaulting to manual.
   *
   * @remarks Only checks active sessions. Use `getSessionLocation()` or
   * `sessionExistsInAnyState()` for archive-aware lookups.
   */
  getSessionTitleInfo(sessionId: string): {
    title?: string;
    source?: TitleSource;
  } {
    if (!SESSION_FILE_PATTERN.test(`${sessionId}.jsonl`)) {
      return {};
    }
    const chatsDir = this.getChatsDir();
    const filePath = path.join(chatsDir, `${sessionId}.jsonl`);
    return this.readSessionTitleInfoWithSidecar(sessionId, filePath, 'active');
  }

  /**
   * Reads the UUID of the last conversation record in a session JSONL file.
   * Uses a tail-read strategy for efficiency.
   *
   * Each physical line is routed through `jsonl.parseLineTolerant` so a
   * `}{`-glued tail line (#3606 corruption shape) still yields its records
   * instead of being silently skipped — otherwise `renameSession` would set
   * `custom_title.parentUuid` to a stale uuid and `reconstructHistory` would
   * truncate the chain on resume.
   */
  private readLastRecordUuid(filePath: string): string | null {
    try {
      const stats = fs.statSync(filePath);
      const fileSize = stats.size;
      for (let window = TAIL_READ_SIZE; ; window *= 2) {
        const readStart = Math.max(0, fileSize - window);
        const readLength = Math.min(fileSize, window);

        const fd = fs.openSync(filePath, 'r');
        let buffer: Buffer;
        let firstSegmentIsPartial = false;
        try {
          buffer = Buffer.alloc(readLength);
          fs.readSync(fd, buffer, 0, readLength, readStart);

          // The first split segment is partial only when the tail window
          // truly starts in the middle of a JSONL record. If the byte right
          // before `readStart` is `\n`, the window started on a record
          // boundary and the first segment is a complete line — the
          // 64-KiB-aligned case where `prev\n<exactly-64KiB-record>\n`
          // would otherwise drop the only readable record. Peek that byte
          // before deciding to shift.
          if (readStart > 0) {
            const peek = Buffer.alloc(1);
            fs.readSync(fd, peek, 0, 1, readStart - 1);
            firstSegmentIsPartial = peek[0] !== 0x0a; // 0x0a = '\n'
          }
        } finally {
          fs.closeSync(fd);
        }

        const tail = buffer.toString('utf-8');
        const lines = tail.split('\n');

        // Discard the first segment ONLY when it's a true partial fragment.
        // Running tolerant recovery on a partial would surface a balanced
        // inner `{ "uuid": ... }` object from inside the record's payload as
        // if it were a top-level uuid — `renameSession` would then anchor
        // `custom_title.parentUuid` at payload data and break the parent
        // chain. Complete physical lines (including a boundary-aligned
        // first segment) are safe to recover.
        if (firstSegmentIsPartial) {
          lines.shift();
        }

        // Walk physical lines bottom-up; on each line walk recovered records
        // bottom-up too, so a `}{`-glued tail returns the *latest* record.
        for (let i = lines.length - 1; i >= 0; i--) {
          const trimmed = lines[i].trim();
          if (!trimmed) continue;
          const records = jsonl.parseLineTolerant<ChatRecord>(
            trimmed,
            filePath,
          );
          for (let j = records.length - 1; j >= 0; j--) {
            const record = records[j];
            if (record.uuid && isTranscriptConversationRecord(record)) {
              return record.uuid;
            }
          }
        }

        if (readStart === 0) return null;
      }
    } catch {
      return null;
    }
  }

  /**
   * Extracts the first user prompt text from a Content object.
   */
  private extractPromptText(message: Content | undefined): string {
    if (!message?.parts) return '';

    for (const part of message.parts as Part[]) {
      if ('text' in part) {
        const textPart = part as { text: string };
        const text = textPart.text;
        return this.truncatePromptForDisplay(text);
      }
    }
    return '';
  }

  /**
   * Finds the first available prompt text by scanning the first N records,
   * preferring user messages. Returns an empty string if none found.
   */
  private extractFirstPromptFromRecords(records: ChatRecord[]): string {
    for (const record of records) {
      if (record.type !== 'user' || record.subtype !== undefined) continue;
      const payload = record.systemPayload as
        UserPromptRecordPayload | undefined;
      if (payload?.displayText !== undefined) {
        const displayText = payload.displayText;
        if (displayText) {
          return this.truncatePromptForDisplay(displayText);
        }
        continue;
      }
      const prompt = this.extractPromptText(record.message);
      if (prompt) {
        return prompt;
      }
    }
    return '';
  }

  private extractGoalObjectiveFromRecords(
    records: ChatRecord[],
  ): string | undefined {
    const recovery = recoverGoalFromRecords(records);
    // A build before #7895 journaled the Goal as a card, not state. The
    // runtime restores no Goal from it, but the card is still the only thing
    // that labels a session whose one prompt was `/goal`.
    const objective =
      recovery.kind === 'v2'
        ? recovery.payload.snapshot.goal?.objective
        : recovery.kind === 'none'
          ? findRunningLegacyGoalCard(records)?.condition.trim()
          : undefined;
    return objective ? this.truncatePromptForDisplay(objective) : undefined;
  }

  private truncatePromptForDisplay(text: string): string {
    return truncateTitleForList(text);
  }

  /**
   * Counts unique user/assistant message UUIDs in a session file by
   * streaming the JSONL line-by-line. Each physical line is routed
   * through `jsonl.parseLineTolerant` so a `}{`-glued line (#3606
   * corruption shape) still contributes both records, instead of being
   * silently dropped.
   *
   * Project-scoped: returns 0 if the file's first record belongs to a
   * different project. Sibling public methods (deleteSession,
   * renameSession, loadSession) apply the same first-record cwd check;
   * mirroring it here keeps lazy-count callers from accidentally
   * counting a session that lives in the shared chats directory but
   * belongs to another project.
   *
   * This is intentionally NOT called from {@link listSessions} or
   * {@link findSessionsByTitle} — it would be O(total bytes on disk) per
   * picker open, dominating wall time once a project accumulates dozens
   * of multi-MB sessions. Call this lazily, only when a specific
   * session's message count is about to be displayed (e.g., from a
   * preview panel) or computed from a resumed conversation.
   *
   * @remarks Only checks active sessions. Use `getSessionLocation()` or
   * `sessionExistsInAnyState()` for archive-aware lookups.
   */
  async countSessionMessages(sessionId: string): Promise<number> {
    if (!SESSION_FILE_PATTERN.test(`${sessionId}.jsonl`)) {
      return 0;
    }
    const chatsDir = this.getChatsDir();
    const filePath = path.join(chatsDir, `${sessionId}.jsonl`);

    try {
      const firstRecords = await jsonl.readLines<ChatRecord>(filePath, 1);
      if (firstRecords.length === 0) return 0;
      if (
        !(await this.sessionBelongsToCurrentProject(
          sessionId,
          firstRecords[0].cwd,
        ))
      ) {
        return 0;
      }
    } catch {
      return 0;
    }

    return this.countSessionMessagesFromPath(filePath);
  }

  /**
   * Searches the text of user/assistant messages across the project's active
   * sessions, most recently modified first. Streams each transcript
   * line-by-line and stops reading a file at its first match, returning one
   * snippet per matching session. Bounded by `maxFiles`/`maxResults` so a
   * debounced UI search stays responsive without a full-text index.
   */
  async searchSessionContent(
    query: string,
    options: SessionContentSearchOptions = {},
  ): Promise<SessionContentSearchHit[]> {
    const { maxFiles = 200, maxResults = 20, signal } = options;
    // Normalize whitespace the same way snippets collapse it, so matching
    // and excerpting see the same text (`a  b` matches "a b" and the query
    // `a  b` matches both). normalizeSigma keeps the query's fold aligned
    // with the per-code-point text fold (Greek final sigma).
    const lowerQuery = normalizeSigma(
      query.trim().replace(/\s+/g, ' ').toLowerCase(),
    );
    if (!lowerQuery) return [];
    signal?.throwIfAborted();

    const chatsDir = this.getChatsDirForState('active');
    let files: Array<{ name: string; mtime: number }> = [];
    try {
      const fileNames = fs.readdirSync(chatsDir);
      for (const [index, name] of fileNames.entries()) {
        if (SESSION_FILE_PATTERN.test(name)) {
          try {
            files.push({
              name,
              mtime: fs.statSync(path.join(chatsDir, name)).mtimeMs,
            });
          } catch {
            // Skip files we can't stat
          }
        }
        // Mirror listSessions: the chats dir can hold thousands of sessions
        // shared across projects, so yield and honor aborts mid-loop.
        if (signal && (index + 1) % SESSION_LIST_CANCEL_YIELD_INTERVAL === 0) {
          signal.throwIfAborted();
          await new Promise<void>((resolve) => setImmediate(resolve));
          signal.throwIfAborted();
        }
      }
    } catch (error) {
      signal?.throwIfAborted();
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    files.sort((a, b) => b.mtime - a.mtime);
    files = files.slice(0, Math.max(1, maxFiles));
    signal?.throwIfAborted();

    const hits: SessionContentSearchHit[] = [];
    for (const [index, file] of files.entries()) {
      signal?.throwIfAborted();
      if (hits.length >= maxResults) break;
      if ((index + 1) % SESSION_LIST_CANCEL_YIELD_INTERVAL === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        signal?.throwIfAborted();
      }
      const hit = await this.searchSessionFileForQuery(
        path.join(chatsDir, file.name),
        lowerQuery,
        signal,
      );
      if (hit) hits.push(hit);
    }
    return hits;
  }

  private async searchSessionFileForQuery(
    filePath: string,
    lowerQuery: string,
    signal?: AbortSignal,
  ): Promise<SessionContentSearchHit | undefined> {
    let fileStream: fs.ReadStream | undefined;
    let rl: readline.Interface | undefined;
    try {
      fileStream = fs.createReadStream(filePath);
      rl = readline.createInterface({
        input: fileStream,
        crlfDelay: Infinity,
      });
      let checkedProject = false;
      let lineCount = 0;
      for await (const line of rl) {
        if ((++lineCount & 1023) === 0) signal?.throwIfAborted();
        const trimmed = line.trim();
        if (!trimmed) continue;
        for (const record of jsonl.parseLineTolerant<ChatRecord>(
          trimmed,
          filePath,
        )) {
          if (!checkedProject) {
            checkedProject = true;
            if (
              !(await this.sessionBelongsToCurrentProject(
                record.sessionId,
                record.cwd,
                signal,
              ))
            ) {
              return undefined;
            }
          }
          const collapsed = this.extractRecordSearchText(record)
            .replace(/\s+/g, ' ')
            .trim();
          const matchIndex = collapsed
            ? indexOfCaseInsensitive(collapsed, lowerQuery)
            : -1;
          if (matchIndex === -1) continue;
          return {
            sessionId: record.sessionId,
            snippet: buildSearchSnippet(collapsed, lowerQuery, matchIndex),
          };
        }
      }
      return undefined;
    } catch (error) {
      if (signal?.aborted) throw error;
      return undefined;
    } finally {
      rl?.close();
      fileStream?.destroy();
    }
  }

  /**
   * Text a session-content search matches against for one record, mirroring
   * the user-visible display projection: the authoritative prompt display
   * text when present (an empty string is meaningful), otherwise the text
   * parts with any trailing hook-submit-context part stripped. Subtype
   * records (slash commands, telemetry, ...) are skipped like they are for
   * first-prompt extraction.
   */
  private extractRecordSearchText(record: ChatRecord): string {
    if (record.type !== 'user' && record.type !== 'assistant') return '';
    if (record.subtype !== undefined) return '';
    if (record.type === 'user') {
      const projection = projectUserTranscriptForDisplay(record);
      if (projection.displayText !== undefined) return projection.displayText;
      return joinTextParts(projection.parts);
    }
    return joinTextParts(record.message?.parts ?? []);
  }

  private async countSessionMessagesFromPath(
    filePath: string,
  ): Promise<number> {
    const uniqueUuids = new Set<string>();
    try {
      const fileStream = fs.createReadStream(filePath);
      const rl = readline.createInterface({
        input: fileStream,
        crlfDelay: Infinity,
      });

      for await (const line of rl) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        for (const record of jsonl.parseLineTolerant<ChatRecord>(
          trimmed,
          filePath,
        )) {
          if (record.type === 'user' || record.type === 'assistant') {
            uniqueUuids.add(record.uuid);
          }
        }
      }

      return uniqueUuids.size;
    } catch {
      return 0;
    }
  }

  private hasSufficientCatalogHead(records: ChatRecord[]): boolean {
    if (records.length === 0) return false;
    if (!this.extractFirstPromptFromRecords(records)) return false;
    return (
      this.extractCreationMetadataFromRecords(records).sourceType !== undefined
    );
  }

  private async readCatalogTranscript(
    filePath: string,
    buffer: Buffer,
    signal?: AbortSignal,
  ): Promise<CatalogTranscriptMetadata | null | undefined> {
    let handle: FileHandle | undefined;
    try {
      signal?.throwIfAborted();
      handle = await openNoFollow(filePath, { nonBlocking: true });
      signal?.throwIfAborted();
      const initial = await handle.stat();
      if (!initial.isFile() || initial.size === 0) return null;

      const fits = initial.size <= LITE_READ_BUF_SIZE * 2;
      const headLength = fits ? initial.size : LITE_READ_BUF_SIZE;
      const headRead = await handle.read(buffer, 0, headLength, 0);
      signal?.throwIfAborted();
      if (headRead.bytesRead !== headLength) return undefined;

      const head = buffer.toString(
        'utf8',
        0,
        Math.min(headLength, LITE_READ_BUF_SIZE),
      );
      const headComplete = initial.size <= LITE_READ_BUF_SIZE;
      const headRecords = headComplete
        ? head
        : head.slice(
            0,
            Math.max(head.lastIndexOf('\n'), head.lastIndexOf('\r')) + 1,
          );
      const records: ChatRecord[] = [];
      for (const line of headRecords.split(/\r\n|[\r\n]/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const parsed = jsonl.parseLineTolerantWithIntegrity<ChatRecord>(
          trimmed,
          filePath,
        );
        if (!parsed.complete || parsed.records.length !== 1) return undefined;
        if (records.length === 0 && isManagedFirstRecord(parsed.records[0])) {
          return undefined;
        }
        records.push(parsed.records[0]);
        if (records.length === MAX_PROMPT_SCAN_LINES) break;
      }
      if (
        !headComplete &&
        records.length < MAX_PROMPT_SCAN_LINES &&
        !this.hasSufficientCatalogHead(records)
      ) {
        return undefined;
      }
      if (records.length === 0) return null;
      const { sessionId, cwd } = records[0];
      if (
        !(await this.sessionBelongsToCurrentProject(sessionId, cwd, signal))
      ) {
        return null;
      }

      let tailOffset = Math.max(0, initial.size - LITE_READ_BUF_SIZE);
      let tailEnd = headLength;
      if (!fits) {
        // Keep the byte before the tail to distinguish a complete first line
        // from the continuation of a record that started outside the window.
        const tailRead = await handle.read(
          buffer,
          0,
          LITE_READ_BUF_SIZE + 1,
          tailOffset - 1,
        );
        if (tailRead.bytesRead !== LITE_READ_BUF_SIZE + 1) return undefined;
        tailOffset = 1;
        tailEnd = tailRead.bytesRead;
      }
      signal?.throwIfAborted();
      const current = await handle.stat();
      if (
        current.size !== initial.size ||
        current.mtimeMs !== initial.mtimeMs ||
        current.ctimeMs !== initial.ctimeMs
      ) {
        return undefined;
      }

      const tail = buffer.toString('utf8', tailOffset, tailEnd);
      const source = this.extractCreationMetadataFromRecords(records);
      if (
        source.sourceType === undefined &&
        (!headComplete ||
          records.length === MAX_PROMPT_SCAN_LINES ||
          records.some(
            (record) =>
              record.type === 'system' && record.subtype === 'session_source',
          ))
      ) {
        Object.assign(
          source,
          this.extractSessionSourceFromTail(
            tail,
            tailOffset > 0 && buffer[tailOffset - 1] !== 0x0a,
          ),
        );
      }

      const titleLine = '"subtype":"custom_title"';
      const titleFields = ['titleSource'];
      let title = extractLastJsonStringFields(
        tail,
        'customTitle',
        titleFields,
        titleLine,
      );
      if (title['customTitle'] === undefined && !headComplete) {
        title = extractLastJsonStringFields(
          head.slice(0, head.lastIndexOf('\n') + 1),
          'customTitle',
          titleFields,
          titleLine,
        );
      }
      const titleSource = title['titleSource'];
      return {
        records,
        source,
        title: title['customTitle']
          ? {
              title: title['customTitle'],
              source:
                titleSource === 'manual' || titleSource === 'auto'
                  ? titleSource
                  : undefined,
            }
          : {},
      };
    } catch (error) {
      signal?.throwIfAborted();
      const code = (error as NodeJS.ErrnoException).code;
      if (
        code === 'ENOENT' ||
        code === 'ELOOP' ||
        isUnverifiableIdentityError(error)
      ) {
        return null;
      }
      return undefined;
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  private async readCatalogTranscriptFallback(
    filePath: string,
    tailBuffer: Buffer,
    signal?: AbortSignal,
  ): Promise<
    | {
        records: ChatRecord[];
        complete: boolean;
        tailSource: CatalogTranscriptMetadata['source'];
      }
    | undefined
  > {
    let handle: FileHandle | undefined;
    try {
      signal?.throwIfAborted();
      handle = await openNoFollow(filePath, { nonBlocking: true });
      const stat = await handle.stat();
      signal?.throwIfAborted();
      if (!stat.isFile()) return undefined;
      const tailSource = this.readSessionSourceFromTail(filePath, tailBuffer, {
        fd: handle.fd,
        size: stat.size,
      });
      const stream = handle.createReadStream();
      // The line reader closes the stream and its handle.
      handle = undefined;
      const result = await jsonl.readLinesWithIntegrity<ChatRecord>(
        filePath,
        MAX_PROMPT_SCAN_LINES,
        { signal, stream },
      );
      return { ...result, tailSource };
    } catch {
      signal?.throwIfAborted();
      return undefined;
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  /**
   * Lists sessions for the current project with pagination.
   *
   * Sessions are ordered by file modification time (most recent first), with
   * the session file name as the tie-break. The cursor is the position of the
   * last item returned — see {@link ListSessionsOptions.cursor}.
   *
   * Only reads the first line of each JSONL file for efficiency.
   * Files are filtered by UUID pattern first, then by project hash.
   *
   * @param options Pagination options
   * @returns Paginated list of sessions
   */
  async listSessions(
    options: ListSessionsOptions = {},
  ): Promise<ListSessionsResult> {
    const {
      cursor,
      size = 20,
      archiveState = 'active',
      signal,
      excludeSourceTypes,
      forCatalog,
    } = options;
    const chatsDir = this.getChatsDirForState(archiveState);
    const isArchived = archiveState === 'archived';
    signal?.throwIfAborted();

    // Get all valid session files (matching UUID pattern) with their stats
    let fileNames: string[];
    try {
      fileNames = fs.readdirSync(chatsDir);
    } catch (error) {
      signal?.throwIfAborted();
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return {
          items: [],
          hasMore: false,
          ...(forCatalog ? { catalogReadFallbacks: 0 } : {}),
        };
      }
      throw error;
    }
    signal?.throwIfAborted();

    if (forCatalog) {
      let sessionFileCount = 0;
      for (const name of fileNames) {
        if (SESSION_FILE_PATTERN.test(name)) sessionFileCount++;
      }
      if (sessionFileCount >= getRustSessionScanMinFiles()) {
        const rustResult = await this.listSessionsWithRustCatalog({
          chatsDir,
          isArchived,
          cursor,
          size,
          excludeSourceTypes,
          signal,
        });
        if (rustResult !== undefined) {
          return rustResult;
        }
      }
    }

    let files: Array<{ name: string; mtime: number }> = [];
    for (const [index, name] of fileNames.entries()) {
      if (SESSION_FILE_PATTERN.test(name)) {
        const filePath = path.join(chatsDir, name);
        try {
          const stats = fs.statSync(filePath);
          files.push({ name, mtime: stats.mtimeMs });
        } catch {
          // Skip files we can't stat
        }
      }
      if (signal && (index + 1) % SESSION_LIST_CANCEL_YIELD_INTERVAL === 0) {
        signal.throwIfAborted();
        await new Promise<void>((resolve) => setImmediate(resolve));
        signal.throwIfAborted();
      }
    }
    signal?.throwIfAborted();

    // Sort by mtime descending (most recent first), with the filename as a
    // deterministic tie-breaker. An mtime alone is not unique (bulk copies,
    // restores, coarse-timestamp filesystems), and this total order is what
    // lets the cursor below resume inside a group of equal mtimes.
    files.sort((a, b) => b.mtime - a.mtime || a.name.localeCompare(b.name));
    signal?.throwIfAborted();

    // Apply cursor filter. A legacy numeric cursor keeps the strict `<`
    // boundary; the composite cursor also skips the names already returned at
    // exactly that mtime, so a tie group spanning a page boundary is not lost.
    if (cursor !== undefined) {
      const bound = parseSessionCursor(cursor);
      files = files.filter((f) => {
        if (bound.name === undefined) return f.mtime < bound.mtime;
        return f.mtime !== bound.mtime
          ? f.mtime < bound.mtime
          : f.name.localeCompare(bound.name) > 0;
      });
    }

    // Iterate through files until we have enough matching ones.
    // Different projects may share the same chats directory due to path sanitization,
    // so we need to filter by project hash and continue until we have enough items.
    const items: SessionListItem[] = [];
    let filesProcessed = 0;
    let lastProcessedMtime: number | undefined;
    let lastProcessedName: string | undefined;
    let hasMoreFiles = false;
    let catalogReadFallbacks = 0;

    // Pre-allocate the tail-read buffer once and pass it to every
    // per-file metadata read. Without pooling, each session in the
    // page allocs+GCs a fresh 64KB Buffer; for a typical page of 20
    // that's ~1.3MB churn per /resume open. The helper reuses this
    // same scratch buffer for its bounded tail and head-window reads.
    const catalogBuffer = forCatalog
      ? Buffer.alloc(LITE_READ_BUF_SIZE * 2)
      : undefined;
    const tailBuffer =
      catalogBuffer?.subarray(0, LITE_READ_BUF_SIZE) ??
      Buffer.alloc(LITE_READ_BUF_SIZE);

    for (const file of files) {
      signal?.throwIfAborted();
      // Safety limit to prevent performance issues
      if (filesProcessed >= MAX_FILES_TO_PROCESS) {
        hasMoreFiles = true;
        break;
      }

      // Stop if we have enough items
      if (items.length >= size) {
        hasMoreFiles = true;
        break;
      }

      filesProcessed++;
      lastProcessedMtime = file.mtime;
      lastProcessedName = file.name;

      const filePath = path.join(chatsDir, file.name);
      const catalog = catalogBuffer
        ? await this.readCatalogTranscript(filePath, catalogBuffer, signal)
        : undefined;
      signal?.throwIfAborted();
      if (catalog === null) continue;
      let readResult;
      let tailSource: CatalogTranscriptMetadata['source'] | undefined;
      if (catalog) {
        readResult = { records: catalog.records, complete: true };
      } else if (forCatalog) {
        catalogReadFallbacks++;
        const fallback = await this.readCatalogTranscriptFallback(
          filePath,
          tailBuffer,
          signal,
        );
        if (fallback === undefined) continue;
        readResult = fallback;
        tailSource = fallback.tailSource;
      } else {
        readResult = signal
          ? await jsonl.readLinesWithIntegrity<ChatRecord>(
              filePath,
              MAX_PROMPT_SCAN_LINES,
              { signal },
            )
          : await jsonl.readLinesWithIntegrity<ChatRecord>(
              filePath,
              MAX_PROMPT_SCAN_LINES,
            );
      }
      const records = readResult.records.slice(0, MAX_PROMPT_SCAN_LINES);
      signal?.throwIfAborted();

      if (records.length === 0) continue;
      const firstRecord = records[0];

      if (
        !catalog &&
        !(await this.sessionBelongsToCurrentProject(
          firstRecord.sessionId,
          firstRecord.cwd,
          signal,
        ))
      ) {
        continue;
      }

      const knownManaged = isManagedFirstRecord(firstRecord);
      const source =
        catalog?.source ??
        this.extractCreationMetadataFromFile(
          filePath,
          records,
          tailBuffer,
          knownManaged,
          tailSource,
        );
      if (
        excludeSourceTypes !== undefined &&
        source.sourceType !== undefined &&
        excludeSourceTypes.includes(source.sourceType)
      ) {
        continue;
      }
      const prompt = this.extractFirstPromptFromRecords(records);
      signal?.throwIfAborted();
      const titleInfo =
        catalog?.title ??
        this.readSessionTitleInfoFromFile(filePath, tailBuffer, knownManaged);
      signal?.throwIfAborted();
      // A transcript can lose its head (rebuilt after a crash, restored into
      // a fresh file, or truncated externally). The sidecar keeps the label
      // the session had before that, so the sidebar never falls back to a
      // bare session id.
      const sidecar =
        prompt && titleInfo.title
          ? undefined
          : this.readSessionTitleSidecarForSession(
              firstRecord.sessionId,
              isArchived ? 'archived' : 'active',
            );
      const fallbackPrompt =
        prompt || (sidecar?.source === 'prompt' ? sidecar.displayName : '');
      const fallbackTitle =
        titleInfo.title ||
        (sidecar && sidecar.source !== 'prompt'
          ? sidecar.displayName
          : undefined);
      const fallbackTitleSource =
        titleInfo.source ??
        (sidecar && sidecar.source !== 'prompt' ? sidecar.source : undefined);
      // The catalog response uses the Goal sidecar, not the TUI label fallback.
      const goalObjective = forCatalog
        ? undefined
        : this.resolveGoalObjective(
            fallbackPrompt,
            fallbackTitle,
            filePath,
            records,
            readResult.complete,
            tailBuffer,
          );
      items.push({
        sessionId: firstRecord.sessionId,
        cwd: firstRecord.cwd,
        startTime: firstRecord.timestamp,
        mtime: file.mtime,
        prompt: fallbackPrompt,
        gitBranch: firstRecord.gitBranch,
        filePath,
        // messageCount intentionally omitted — see SessionListItem
        // and `countSessionMessages` for the rationale.
        customTitle: fallbackTitle,
        goalObjective,
        titleSource: fallbackTitleSource,
        ...(source.parentSessionId
          ? { parentSessionId: source.parentSessionId }
          : {}),
        ...(source.sourceType ? { sourceType: source.sourceType } : {}),
        ...(source.sourceId !== undefined ? { sourceId: source.sourceId } : {}),
        isArchived,
      });
    }
    signal?.throwIfAborted();

    // Determine next cursor (position of the last processed file)
    // Only set if there are more files to process
    const nextCursor =
      hasMoreFiles &&
      lastProcessedMtime !== undefined &&
      lastProcessedName !== undefined
        ? formatSessionCursor(lastProcessedMtime, lastProcessedName)
        : undefined;

    return {
      items,
      nextCursor,
      hasMore: hasMoreFiles,
      ...(forCatalog ? { catalogReadFallbacks } : {}),
    };
  }

  private async listSessionsWithRustCatalog(options: {
    chatsDir: string;
    isArchived: boolean;
    cursor: number | string | undefined;
    size: number;
    excludeSourceTypes: readonly string[] | undefined;
    signal: AbortSignal | undefined;
  }): Promise<ListSessionsResult | undefined> {
    const { chatsDir, isArchived, cursor, size, excludeSourceTypes, signal } =
      options;
    const bound = cursor !== undefined ? parseSessionCursor(cursor) : undefined;
    // Request one extra entry beyond MAX_FILES_TO_PROCESS so we can inspect
    // whether Rust's byte-order truncation split an equal-mtime tie group.
    const rustResult = await scanCatalogWithRust(chatsDir, {
      maxFiles: MAX_FILES_TO_PROCESS + 1,
      ...(bound !== undefined
        ? {
            cursorMtime: bound.mtime,
            cursorInclusive: bound.name !== undefined,
          }
        : {}),
      signal,
    });
    if (rustResult === undefined) return undefined;
    signal?.throwIfAborted();

    let entries: RustCatalogEntry[] = rustResult.entries;
    let truncatedBeyondCap = rustResult.truncated;
    if (entries.length > MAX_FILES_TO_PROCESS) {
      if (bound?.name !== undefined) {
        // Composite-cursor boundary groups span pre-cursor entries that consume
        // Rust's cap budget; delegate >10,000-file composite pages to JS so
        // page size and localeCompare ordering match identically.
        return undefined;
      }
      entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
      if (
        entries[MAX_FILES_TO_PROCESS - 1]!.mtimeMs ===
        entries[MAX_FILES_TO_PROCESS]!.mtimeMs
      ) {
        // The cap cut falls inside an equal-mtime tie group where Rust's byte
        // order ('B' < 'a') can diverge from JS `localeCompare` ('a' < 'B')
        // and cause cursor pagination to skip entries. Delegate this page to
        // the authoritative JS path.
        return undefined;
      }
      entries = entries.slice(0, MAX_FILES_TO_PROCESS);
      truncatedBeyondCap = true;
    } else if (rustResult.truncated) {
      // Defensive fail-closed if the helper truncated without returning the
      // boundary peek entry.
      return undefined;
    }

    entries.sort(
      (a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name),
    );
    if (bound !== undefined) {
      entries = entries.filter((entry) => {
        if (bound.name === undefined) return entry.mtimeMs < bound.mtime;
        return entry.mtimeMs !== bound.mtime
          ? entry.mtimeMs < bound.mtime
          : entry.name.localeCompare(bound.name) > 0;
      });
      if (truncatedBeyondCap && entries.length === 0) {
        return undefined;
      }
    }

    const items: SessionListItem[] = [];
    let filesProcessed = 0;
    let lastProcessedMtime: number | undefined;
    let lastProcessedName: string | undefined;
    let hasMoreFiles = false;
    let catalogReadFallbacks = 0;
    let tailBuffer: Buffer | undefined;

    for (const entry of entries) {
      signal?.throwIfAborted();
      if (filesProcessed >= MAX_FILES_TO_PROCESS) {
        hasMoreFiles = true;
        break;
      }
      if (items.length >= size) {
        hasMoreFiles = true;
        break;
      }

      filesProcessed++;
      lastProcessedMtime = entry.mtimeMs;
      lastProcessedName = entry.name;

      if (entry.status === 'skip') continue;

      const filePath = path.join(chatsDir, entry.name);
      if (entry.status === 'ok') {
        if (
          !(await this.sessionBelongsToCurrentProject(
            entry.sessionId,
            entry.cwd,
            signal,
          ))
        ) {
          continue;
        }
        if (
          excludeSourceTypes !== undefined &&
          entry.sourceType !== undefined &&
          excludeSourceTypes.includes(entry.sourceType)
        ) {
          continue;
        }
        const prompt = entry.promptText
          ? this.truncatePromptForDisplay(entry.promptText)
          : '';
        const sidecar =
          prompt && entry.customTitle ? undefined : entry.titleSidecar;
        const fallbackPrompt =
          prompt || (sidecar?.source === 'prompt' ? sidecar.displayName : '');
        const fallbackTitle =
          entry.customTitle ||
          (sidecar && sidecar.source !== 'prompt'
            ? sidecar.displayName
            : undefined);
        const fallbackTitleSource =
          entry.titleSource ??
          (sidecar && sidecar.source !== 'prompt' ? sidecar.source : undefined);
        items.push({
          sessionId: entry.sessionId,
          cwd: entry.cwd,
          startTime: entry.startTime,
          mtime: entry.mtimeMs,
          prompt: fallbackPrompt,
          gitBranch: entry.gitBranch,
          filePath,
          customTitle: fallbackTitle,
          goalObjective: undefined,
          titleSource: fallbackTitleSource,
          ...(entry.parentSessionId
            ? { parentSessionId: entry.parentSessionId }
            : {}),
          ...(entry.sourceType ? { sourceType: entry.sourceType } : {}),
          ...(entry.sourceId !== undefined ? { sourceId: entry.sourceId } : {}),
          isArchived,
        });
        continue;
      }

      catalogReadFallbacks++;
      tailBuffer ??= Buffer.alloc(LITE_READ_BUF_SIZE);
      const fallback = await this.readCatalogTranscriptFallback(
        filePath,
        tailBuffer,
        signal,
      );
      if (fallback === undefined) continue;
      const records = fallback.records.slice(0, MAX_PROMPT_SCAN_LINES);
      signal?.throwIfAborted();
      if (records.length === 0) continue;
      const firstRecord = records[0];
      if (
        !(await this.sessionBelongsToCurrentProject(
          firstRecord.sessionId,
          firstRecord.cwd,
          signal,
        ))
      ) {
        continue;
      }
      const knownManaged = isManagedFirstRecord(firstRecord);
      const source = this.extractCreationMetadataFromFile(
        filePath,
        records,
        tailBuffer,
        knownManaged,
        fallback.tailSource,
      );
      if (
        excludeSourceTypes !== undefined &&
        source.sourceType !== undefined &&
        excludeSourceTypes.includes(source.sourceType)
      ) {
        continue;
      }
      const prompt = this.extractFirstPromptFromRecords(records);
      signal?.throwIfAborted();
      const titleInfo = this.readSessionTitleInfoFromFile(
        filePath,
        tailBuffer,
        knownManaged,
      );
      signal?.throwIfAborted();
      const sidecar =
        prompt && titleInfo.title
          ? undefined
          : this.readSessionTitleSidecarForSession(
              firstRecord.sessionId,
              isArchived ? 'archived' : 'active',
            );
      const fallbackPrompt =
        prompt || (sidecar?.source === 'prompt' ? sidecar.displayName : '');
      const fallbackTitle =
        titleInfo.title ||
        (sidecar && sidecar.source !== 'prompt'
          ? sidecar.displayName
          : undefined);
      const fallbackTitleSource =
        titleInfo.source ??
        (sidecar && sidecar.source !== 'prompt' ? sidecar.source : undefined);
      items.push({
        sessionId: firstRecord.sessionId,
        cwd: firstRecord.cwd,
        startTime: firstRecord.timestamp,
        mtime: entry.mtimeMs,
        prompt: fallbackPrompt,
        gitBranch: firstRecord.gitBranch,
        filePath,
        customTitle: fallbackTitle,
        goalObjective: undefined,
        titleSource: fallbackTitleSource,
        ...(source.parentSessionId
          ? { parentSessionId: source.parentSessionId }
          : {}),
        ...(source.sourceType ? { sourceType: source.sourceType } : {}),
        ...(source.sourceId !== undefined ? { sourceId: source.sourceId } : {}),
        isArchived,
      });
    }
    signal?.throwIfAborted();
    if (truncatedBeyondCap) {
      hasMoreFiles = true;
    }

    const nextCursor =
      hasMoreFiles &&
      lastProcessedMtime !== undefined &&
      lastProcessedName !== undefined
        ? formatSessionCursor(lastProcessedMtime, lastProcessedName)
        : undefined;

    return {
      items,
      nextCursor,
      hasMore: hasMoreFiles,
      catalogReadFallbacks,
    };
  }

  async getLastUserPromptAt(
    sessionId: string,
    archiveState: SessionArchiveState = 'active',
    options: {
      preferCache?: boolean;
      signal?: AbortSignal;
      allowSidecarWrite?: boolean;
    } = {},
  ): Promise<string | undefined> {
    if (!SESSION_FILE_PATTERN.test(`${sessionId}.jsonl`)) return undefined;
    try {
      return await this.transcriptReader.getLastUserPromptAt(
        sessionId,
        archiveState,
        {
          ...options,
          validateFirstRecord: (record) =>
            typeof record.sessionId === 'string' &&
            typeof record.cwd === 'string' &&
            record.sessionId.toLowerCase() === sessionId.toLowerCase() &&
            this.sessionBelongsToCurrentProject(record.sessionId, record.cwd),
        },
      );
    } catch (error) {
      if (options.signal?.aborted) throw error;
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  async setLastUserPromptAt(
    sessionId: string,
    timestamp: string | undefined,
  ): Promise<void> {
    if (!SESSION_FILE_PATTERN.test(`${sessionId}.jsonl`)) return;
    await this.transcriptReader.setLastUserPromptAt(sessionId, timestamp);
  }

  async getSessionListItem(
    sessionId: string,
    archiveState: SessionArchiveState = 'active',
  ): Promise<SessionListItem | undefined> {
    if (!SESSION_FILE_PATTERN.test(`${sessionId}.jsonl`)) return undefined;
    const filePath = this.getSessionFilePath(sessionId, archiveState);
    let stats: fs.Stats;
    try {
      stats = fs.statSync(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    const readResult = await jsonl.readLinesWithIntegrity<ChatRecord>(
      filePath,
      MAX_PROMPT_SCAN_LINES,
    );
    const records = readResult.records.slice(0, MAX_PROMPT_SCAN_LINES);
    if (records.length === 0) return undefined;
    const firstRecord = records[0];
    if (
      !(await this.sessionBelongsToCurrentProject(
        firstRecord.sessionId,
        firstRecord.cwd,
      ))
    ) {
      return undefined;
    }
    const knownManaged = isManagedFirstRecord(firstRecord);
    const titleInfo = this.readSessionTitleInfoFromFile(
      filePath,
      undefined,
      knownManaged,
    );
    const source = this.extractCreationMetadataFromFile(
      filePath,
      records,
      undefined,
      knownManaged,
    );
    const prompt = this.extractFirstPromptFromRecords(records);
    const sidecar =
      prompt && titleInfo.title
        ? undefined
        : this.readSessionTitleSidecarForSession(sessionId, archiveState);
    const fallbackPrompt =
      prompt || (sidecar?.source === 'prompt' ? sidecar.displayName : '');
    const fallbackTitle =
      titleInfo.title ||
      (sidecar && sidecar.source !== 'prompt'
        ? sidecar.displayName
        : undefined);
    return {
      sessionId: firstRecord.sessionId,
      cwd: firstRecord.cwd,
      startTime: firstRecord.timestamp,
      mtime: stats.mtimeMs,
      prompt: fallbackPrompt,
      gitBranch: firstRecord.gitBranch,
      filePath,
      customTitle: fallbackTitle,
      goalObjective: this.resolveGoalObjective(
        fallbackPrompt,
        fallbackTitle,
        filePath,
        records,
        readResult.complete,
      ),
      titleSource:
        titleInfo.source ??
        (sidecar && sidecar.source !== 'prompt' ? sidecar.source : undefined),
      ...(source.parentSessionId
        ? { parentSessionId: source.parentSessionId }
        : {}),
      ...(source.sourceType ? { sourceType: source.sourceType } : {}),
      ...(source.sourceId !== undefined ? { sourceId: source.sourceId } : {}),
      isArchived: archiveState === 'archived',
    };
  }

  /**
   * Counts persisted sessions for this project by scanning the active and
   * archived chats directories.
   *
   * Same disk-walk shape as {@link findSessionTitlesByPrefix} /
   * {@link findSessionsByTitle}: `readdir` the chats dir, cap at the
   * file-processing safety limit, then read the first JSONL record for project
   * membership. A requested source exclusion adds one bounded tail read;
   * title/prompt/message hydration is still skipped.
   *
   * Still an O(n) disk walk — callers (and HTTP clients of
   * `GET .../session-info`) must not poll this in a tight loop.
   */
  async getSessionInfoCounts(
    options: { excludeSourceTypes?: readonly string[] } = {},
  ): Promise<SessionInfoCounts> {
    const [active, archived] = await Promise.all([
      this.countSessionsInState('active', options.excludeSourceTypes),
      this.countSessionsInState('archived', options.excludeSourceTypes),
    ]);
    return {
      active: active.count,
      archived: archived.count,
      total: active.count + archived.count,
      truncated: active.truncated || archived.truncated,
    };
  }

  private async countSessionsInState(
    archiveState: SessionArchiveState,
    excludeSourceTypes?: readonly string[],
  ): Promise<{ count: number; truncated: boolean }> {
    const chatsDir = this.getChatsDirForState(archiveState);
    let fileNames: string[];
    try {
      fileNames = fs.readdirSync(chatsDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { count: 0, truncated: false };
      }
      throw error;
    }

    let count = 0;
    let filesProcessed = 0;
    let truncated = false;
    const tailBuffer =
      excludeSourceTypes === undefined
        ? undefined
        : Buffer.alloc(LITE_READ_BUF_SIZE);

    for (const name of fileNames) {
      if (!SESSION_FILE_PATTERN.test(name)) continue;
      if (filesProcessed >= MAX_FILES_TO_PROCESS) {
        truncated = true;
        break;
      }
      filesProcessed++;

      const filePath = path.join(chatsDir, name);
      // Project filter only — same first-record membership check as
      // findSessionTitlesByPrefix, without the title tail-read (every file
      // is a candidate when counting).
      try {
        const records = await jsonl.readLines<ChatRecord>(filePath, 1);
        if (records.length === 0) {
          truncated = true;
          continue;
        }
        const firstRecord = records[0]!;
        if (
          !(await this.sessionBelongsToCurrentProject(
            firstRecord.sessionId,
            firstRecord.cwd,
          ))
        ) {
          continue;
        }
        if (
          excludeSourceTypes !== undefined &&
          excludeSourceTypes.includes(
            this.extractCreationMetadataFromFile(filePath, records, tailBuffer)
              .sourceType ?? '',
          )
        ) {
          continue;
        }
        count++;
      } catch {
        truncated = true;
        continue;
      }
    }

    return { count, truncated };
  }

  /**
   * Enumerates every persisted session id of this project for one archive
   * state by reading the chats dir directly, in deterministic filename
   * order. Unlike {@link listSessions} there is no page size: a paged sweep
   * would stop at the page cap and need a cursor to resume. Membership is
   * checked the same way as {@link listSessions}.
   */
  async listAllProjectSessionIds(
    archiveState: SessionArchiveState,
  ): Promise<string[]> {
    const chatsDir = this.getChatsDirForState(archiveState);
    let fileNames: string[];
    try {
      fileNames = fs.readdirSync(chatsDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }

    let sessionFileCount = 0;
    for (const name of fileNames) {
      if (SESSION_FILE_PATTERN.test(name)) sessionFileCount++;
    }
    if (sessionFileCount >= getRustSessionScanMinFiles()) {
      const rustEntries = await scanProjectIdsWithRust(chatsDir, {
        maxFiles: MAX_FILES_TO_PROCESS,
      });
      if (rustEntries !== undefined) {
        const sessionIds: string[] = [];
        for (const entry of rustEntries) {
          if (entry.status === 'skip') continue;
          if (entry.status === 'ok') {
            if (
              await this.sessionBelongsToCurrentProject(
                entry.sessionId,
                entry.cwd,
              )
            ) {
              sessionIds.push(entry.sessionId);
            }
            continue;
          }
          const filePath = path.join(chatsDir, entry.name);
          try {
            const records = await jsonl.readLines<ChatRecord>(filePath, 1);
            if (records.length === 0) continue;
            const firstRecord = records[0]!;
            if (
              !(await this.sessionBelongsToCurrentProject(
                firstRecord.sessionId,
                firstRecord.cwd,
              ))
            ) {
              continue;
            }
            sessionIds.push(firstRecord.sessionId);
          } catch {
            continue;
          }
        }
        return sessionIds;
      }
    }

    fileNames.sort();
    const sessionIds: string[] = [];
    let filesProcessed = 0;
    for (const name of fileNames) {
      if (!SESSION_FILE_PATTERN.test(name)) continue;
      if (filesProcessed >= MAX_FILES_TO_PROCESS) break;
      filesProcessed += 1;
      const filePath = path.join(chatsDir, name);
      try {
        const records = await jsonl.readLines<ChatRecord>(filePath, 1);
        if (records.length === 0) continue;
        const firstRecord = records[0]!;
        if (
          !(await this.sessionBelongsToCurrentProject(
            firstRecord.sessionId,
            firstRecord.cwd,
          ))
        ) {
          continue;
        }
        sessionIds.push(firstRecord.sessionId);
      } catch {
        continue;
      }
    }
    return sessionIds;
  }

  /**
   * Reads all records from a session file.
   */
  private async readAllRecords(
    filePath: string,
    onIncompleteRead?: () => void,
  ): Promise<ChatRecord[]> {
    try {
      return await jsonl.read<ChatRecord>(filePath, { onIncompleteRead });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        debugLogger.error('Error reading session file:', error);
      }
      return [];
    }
  }

  /**
   * Reconstructs a linear conversation from tree-structured records.
   *
   * Delegates validation, parentUuid walking, and fragment aggregation to the
   * shared transcript record preparation module. With
   * `detectGaps`, a walk that stops on a physically-missing parent records the
   * break in the returned `gaps` (see {@link HistoryGap}) so the surface can
   * mark it — the earlier records are NOT reconstructed (reconnecting them
   * could resurrect turns the user rewound away). Without `detectGaps` the
   * result is identical to the historical walk.
   */
  private reconstructHistory(
    records: ChatRecord[],
    opts?: { leafUuid?: string; detectGaps?: boolean },
  ): { messages: ChatRecord[]; gaps: HistoryGap[] } {
    if (records.length === 0) return { messages: [], gaps: [] };
    const prepared = prepareTranscriptRecords(records, {
      ...(opts?.leafUuid !== undefined ? { leafUuid: opts.leafUuid } : {}),
    });
    return {
      messages: prepared.records.map((record) => record as ChatRecord),
      gaps: opts?.detectGaps ? [...prepared.gaps] : [],
    };
  }

  /**
   * Loads a session by its session ID.
   * Reconstructs the full conversation from tree-structured records.
   *
   * @param sessionId The session ID to load
   * @returns Session data for resumption, or undefined if not found
   * @remarks Only checks active sessions. Use `getSessionLocation()` or
   * `sessionExistsInAnyState()` for archive-aware lookups.
   */
  async loadSession(
    sessionId: string,
  ): Promise<ResumedSessionData | undefined> {
    return this.loadSessionFromState(sessionId, 'active');
  }

  private async readArtifactLibraryState(sessionId: string, forMove = false) {
    const physical = await this.resolveMaintainableSessionSnapshot(sessionId);
    if (!physical.location || (forMove && physical.location !== 'active')) {
      return undefined;
    }
    if (physical.location === 'conflict' || physical.identities.length !== 1) {
      throw new SessionTranscriptChangedError();
    }
    const identity = physical.identities[0];
    const maxBytes = SESSION_TRANSCRIPT_MAX_INDEX_BYTES;
    if (identity.size > maxBytes) {
      throw new SessionTranscriptTooLargeError(
        sessionId,
        identity.size,
        maxBytes,
      );
    }
    if (identity.size === 0) return undefined;
    const handle = await fs.promises.open(
      identity.filePath,
      fs.constants.O_RDONLY |
        (process.platform === 'win32' ? 0 : (fs.constants.O_NOFOLLOW ?? 0)),
    );
    const records: ChatRecord[] = [];
    let firstRecordMeta: { cwd: string; version: string } | undefined;
    let complete = true;
    const maxRetainedEstimateBytes =
      artifactLibraryMaxRetainedEstimateBytesForTest ??
      ARTIFACT_LIBRARY_MAX_RETAINED_ESTIMATE_BYTES;
    const maxLineBytes = getSessionTranscriptMaxLineBytes();
    let estimatedRetainedBytes = 0;
    const processLine = (rawLine: Buffer): void => {
      const trimmedBuf =
        rawLine.length > 0 && rawLine[rawLine.length - 1] === 0x0d
          ? rawLine.subarray(0, rawLine.length - 1)
          : rawLine;
      const decoded = trimmedBuf.toString('utf8');
      const line = forMove ? decoded.trim() : decoded;
      if (!line.trim()) return;
      const parsed = jsonl.parseLineTolerantWithIntegrity<ChatRecord>(
        line,
        identity.filePath,
      );
      complete &&= parsed.complete;
      for (const record of parsed.records) {
        firstRecordMeta ??= {
          cwd: record.cwd,
          version: record.version,
        };
        if (isSessionArtifactRecord(record)) {
          estimatedRetainedBytes += 256 + line.length * 2;
          if (estimatedRetainedBytes > maxRetainedEstimateBytes) {
            throw new SessionTranscriptTooLargeError(
              sessionId,
              identity.size,
              maxRetainedEstimateBytes,
              {
                dimension: 'artifact_library',
                measuredBytes: estimatedRetainedBytes,
              },
            );
          }
          records.push(record);
        } else {
          // Keep only chain-identity fields for non-artifact records so
          // large transcripts do not retain message/tool-result bodies
          // in memory while verifying history continuity.
          estimatedRetainedBytes +=
            256 +
            ((record.uuid?.length ?? 0) +
              (record.parentUuid?.length ?? 0) +
              (record.sessionId?.length ?? 0) +
              (record.timestamp?.length ?? 0) +
              (record.type?.length ?? 0) +
              (record.subtype?.length ?? 0)) *
              2;
          if (estimatedRetainedBytes > maxRetainedEstimateBytes) {
            throw new SessionTranscriptTooLargeError(
              sessionId,
              identity.size,
              maxRetainedEstimateBytes,
              {
                dimension: 'artifact_library',
                measuredBytes: estimatedRetainedBytes,
              },
            );
          }
          records.push({
            uuid: record.uuid,
            parentUuid: record.parentUuid,
            sessionId: record.sessionId,
            timestamp: record.timestamp,
            type: record.type,
            ...(record.subtype !== undefined
              ? { subtype: record.subtype }
              : {}),
            cwd: firstRecordMeta.cwd,
            version: firstRecordMeta.version,
          });
        }
      }
    };
    try {
      const stats = await handle.stat();
      if (
        stats.dev !== identity.dev ||
        stats.ino !== identity.ino ||
        stats.size !== identity.size
      ) {
        throw new SessionTranscriptChangedError();
      }
      const input = handle.createReadStream({
        start: 0,
        end: identity.size - 1,
        autoClose: false,
      });
      try {
        let pending: Buffer[] = [];
        let pendingLength = 0;
        for await (const chunk of input) {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          let lineStart = 0;
          while (lineStart < buffer.length) {
            const lineEnd = buffer.indexOf(0x0a, lineStart);
            if (lineEnd === -1) break;
            const currentLine = buffer.subarray(lineStart, lineEnd);
            const totalLineLength = pendingLength + currentLine.length;
            if (totalLineLength > maxLineBytes) {
              throw new SessionTranscriptTooLargeError(
                sessionId,
                identity.size,
                maxLineBytes,
                { dimension: 'line', measuredBytes: totalLineLength },
              );
            }
            const rawLine =
              pendingLength > 0
                ? Buffer.concat([...pending, currentLine], totalLineLength)
                : currentLine;
            processLine(rawLine);
            pending = [];
            pendingLength = 0;
            lineStart = lineEnd + 1;
          }
          if (lineStart < buffer.length) {
            const tail = buffer.subarray(lineStart);
            const nextPendingLength = pendingLength + tail.length;
            if (nextPendingLength > maxLineBytes) {
              throw new SessionTranscriptTooLargeError(
                sessionId,
                identity.size,
                maxLineBytes,
                { dimension: 'line', measuredBytes: nextPendingLength },
              );
            }
            pending.push(tail);
            pendingLength = nextPendingLength;
          }
        }
        if (pendingLength > 0) {
          const rawLine =
            pending.length === 1
              ? pending[0]!
              : Buffer.concat(pending, pendingLength);
          processLine(rawLine);
        }
      } finally {
        input.destroy();
      }
    } finally {
      await handle.close();
    }
    const stableSessionId = forMove ? sessionId.toLowerCase() : sessionId;
    if (
      (!complete && !forMove) ||
      !records.length ||
      records.some(
        (record) =>
          (forMove && typeof record.sessionId === 'string'
            ? record.sessionId.toLowerCase()
            : record.sessionId) !== stableSessionId,
      )
    ) {
      throw new SessionArtifactLibraryError(
        sessionId,
        'session_transcript_corrupt',
        'The session transcript contains incomplete or foreign records.',
      );
    }
    this.assertMaintainableSessionUnchanged(sessionId, physical);
    artifactLibraryRetainedRecordsHookForTest?.(records);
    const { messages, gaps } = this.reconstructHistory(records, {
      detectGaps: true,
    });
    const sideRecordsOnly = isSideRecordsOnlyTranscript(records);
    if ((!forMove && gaps.length) || (!messages.length && !sideRecordsOnly)) {
      throw new SessionArtifactLibraryError(
        sessionId,
        'session_transcript_corrupt',
        'The session transcript has an incomplete conversation chain.',
      );
    }
    const journalWarnings: string[] = [];
    const snapshot = rebuildSessionArtifactSnapshot(
      artifactRebuildRecords(records, messages),
      sessionId,
      journalWarnings,
    );
    return {
      physical,
      identity,
      records,
      snapshot,
      journalWarnings,
      // Parenting to side records would hide this removal on conversation replay.
      artifactParentUuid: messages.at(-1)?.uuid ?? null,
    };
  }

  async readSessionArtifactSnapshot(sessionId: string) {
    const state = await this.readArtifactLibraryState(sessionId);
    if (!state) return undefined;
    return (
      state.snapshot ??
      ({
        v: SESSION_ARTIFACT_PERSISTENCE_VERSION,
        sessionId,
        sequence: 0,
        artifacts: [],
        tombstonedIds: [],
        stickyEphemeralIds: [],
        warnings: [],
      } satisfies RebuiltSessionArtifactSnapshot)
    );
  }

  async removeSessionArtifactForLibrary(
    sessionId: string,
    artifactId: string,
    guards: {
      assertStorageUnchanged: () => Promise<void>;
      assertCanMutate: () => void;
    },
  ): Promise<boolean | undefined> {
    const removed = await this.removeSessionArtifactsForLibrary(
      sessionId,
      [artifactId],
      guards,
    );
    return removed === undefined ? undefined : removed.length > 0;
  }

  async removeSessionArtifactsForLibrary(
    sessionId: string,
    artifactIds: readonly string[],
    guards: {
      assertStorageUnchanged: () => Promise<void>;
      assertCanMutate: () => void;
    },
  ): Promise<string[] | undefined> {
    const requestedIds = new Set(artifactIds);
    if (requestedIds.size > 800) {
      throw new RangeError('Artifact removal supports at most 800 unique ids.');
    }
    const state = await this.readArtifactLibraryState(sessionId);
    if (!state) return undefined;
    if (isManagedExecutionTranscriptSync(state.identity.filePath)) {
      throw new SessionArtifactLibraryError(
        sessionId,
        'artifact_mutation_requires_managed_authority',
        'Artifact mutation must use its managed session authority.',
      );
    }
    // Threaded warnings, not the snapshot's: an all-refused journal yields
    // no snapshot but is damaged, not artifact-free (same gate as the seed).
    if (hasDisqualifyingArtifactJournalWarning(state.journalWarnings)) {
      throw new SessionArtifactLibraryError(
        sessionId,
        'session_transcript_corrupt',
        'The artifact journal cannot establish an authoritative mutation sequence.',
      );
    }
    const artifacts = (state.snapshot?.artifacts ?? []).filter((item) =>
      requestedIds.has(item.id),
    );
    if (artifacts.length === 0) return [];
    const recordedAt = new Date().toISOString();
    const first = state.records[0];
    const record: ChatRecord = {
      uuid: randomUUID(),
      parentUuid: state.artifactParentUuid,
      sessionId,
      timestamp: recordedAt,
      type: 'system',
      subtype: 'session_artifact_event',
      cwd: first.cwd,
      version: first.version,
      systemPayload: {
        v: SESSION_ARTIFACT_PERSISTENCE_VERSION,
        sessionId,
        sequence: (state.snapshot?.sequence ?? 0) + 1,
        recordedAt,
        changes: artifacts.map((artifact) => ({
          action: 'removed',
          artifactId: artifact.id,
          artifact,
          reason: 'explicit',
        })),
      },
    };
    await guards.assertStorageUnchanged();
    guards.assertCanMutate();
    this.assertMaintainableSessionUnchanged(sessionId, state.physical);
    jsonl.writeLineSync(state.identity.filePath, record);
    // Keep the derived list cache in step with the journal edit (this path
    // bypasses the recording service). Best-effort, like every sidecar
    // write. Count the restorable survivors — the same set the load seed
    // counts — not the raw rebuild minus the removed batch.
    writeSessionArtifactSummarySidecar(
      sessionArtifactSummarySidecarPath(
        path.dirname(state.identity.filePath),
        sessionId,
      ),
      (state.snapshot?.artifacts ?? []).filter(
        (artifact) =>
          !requestedIds.has(artifact.id) &&
          isRestorablePersistedArtifact(artifact),
      ).length,
    );
    const retainedSnapshots = new Set(
      (state.snapshot?.artifacts ?? [])
        .filter((artifact) => !requestedIds.has(artifact.id))
        .map(getWebPreviewSnapshotId),
    );
    const releasedSnapshots = new Set<string>();
    for (const artifact of artifacts) {
      const snapshotId = getWebPreviewSnapshotId(artifact);
      if (
        !snapshotId ||
        retainedSnapshots.has(snapshotId) ||
        releasedSnapshots.has(snapshotId)
      ) {
        continue;
      }
      releasedSnapshots.add(snapshotId);
      await deleteArtifactSnapshot(
        artifact,
        this.storage.getRuntimeBaseDir(),
        sessionId,
      );
    }
    return artifacts.map((artifact) => artifact.id);
  }

  async readSessionSources(
    sessionId: string,
  ): Promise<SessionSourcesRestoreState> {
    if (!SESSION_FILE_PATTERN.test(`${sessionId}.jsonl`))
      throw new Error('Invalid source session ID');
    const filePath = this.getSessionFilePath(sessionId, 'active');
    try {
      await fs.promises.stat(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      return { sourcesUnavailable: true };
    }
    const { records, complete } =
      await jsonl.readLinesWithIntegrity<ChatRecord>(filePath, Infinity);
    if (!complete) return { sourcesUnavailable: true };
    if (
      records[0] &&
      !(await this.sessionBelongsToCurrentProject(
        records[0].sessionId,
        records[0].cwd,
      ))
    )
      throw new Error('Source session workspace does not match');
    return restoreSessionSources(records, sessionId);
  }

  /** The latest saved view state per Generated UI card on the active branch. */
  async readGeneratedUiStates(
    sessionId: string,
  ): Promise<GeneratedUiStateRestore> {
    if (!SESSION_FILE_PATTERN.test(`${sessionId}.jsonl`))
      throw new Error('Invalid session ID');
    const filePath = this.getSessionFilePath(sessionId, 'active');
    try {
      await fs.promises.stat(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        return { states: new Map(), maxRevision: 0 };
      return { unavailable: true };
    }
    const { records, complete } =
      await jsonl.readLinesWithIntegrity<ChatRecord>(filePath, Infinity);
    if (!complete) return { unavailable: true };
    if (
      records[0] &&
      !(await this.sessionBelongsToCurrentProject(
        records[0].sessionId,
        records[0].cwd,
      ))
    )
      throw new Error('Session workspace does not match');
    const prepared = prepareTranscriptRecords(records);
    const activeUuids = prepared.records.map((record) => record.uuid);
    if (
      prepared.diagnostics.some(
        ({ code, recordId }) =>
          code === 'history_gap' ||
          code === 'parent_cycle' ||
          (code === 'conflicting_parent_uuid' &&
            recordId !== undefined &&
            activeUuids.includes(recordId)),
      )
    ) {
      return { unavailable: true };
    }
    return restoreGeneratedUiStates(records, activeUuids);
  }

  async readRestoreProjection(
    sessionId: string,
    options: SelectiveSessionRestoreOptions,
  ): Promise<SessionRestoreProjection | undefined> {
    const projection = await this.transcriptReader.readRestoreProjection(
      sessionId,
      options,
      {
        validateFirstRecord: (record) =>
          this.sessionBelongsToCurrentProject(record.sessionId, record.cwd),
      },
    );
    // The daemon/ACP restore funnel reads selectively and never calls
    // loadSession (the writer-lease path consumes the projection even when
    // it is undefined), so the first-open seed must run here too. A missing
    // projection is NOT a restore candidate: the index builder found no
    // conversation record at all, so no downstream path carries an
    // artifactSnapshot for it and a count written here would advertise a
    // set no cold open can deliver. For a defined projection with an empty
    // apiHistory (the metadata-bearing side-records shape), count exactly
    // the set THIS projection delivers and heal an existing sidecar to
    // that count. The side-record selector includes every artifact record
    // for a metadata-only active chain, so this delivery matches the
    // whole-transcript rebuild the load funnel counts and the recorder
    // stamps — one delivered-set definition across all three writers.
    // The authority gates mirror the load seed: an incomplete read
    // (sourceReadComplete — the same signal the load seed gates on;
    // sourcesUnavailable is broader and also flags a damaged sources
    // snapshot, which does not narrow artifact delivery), a broken history
    // chain, or a damaged artifact journal must not overwrite a correct
    // count — the library mutation guard refuses the same journal, and the
    // load seed keeps the last known good count on refusal. Counting the
    // delivery needs no auxiliary read: the reader already paid the
    // indexing cost. Sessions with a conversation are not seeded here;
    // their count arrives via the recorder stamp and the CLI load funnel
    // (a daemon-only first open of a legacy conversation session without a
    // sidecar is a pre-existing #17518 limitation, tracked as a follow-up).
    if (
      projection &&
      projection.runtime.apiHistory.length === 0 &&
      projection.runtime.sourceReadComplete === true &&
      !projection.runtime.historyGaps?.length &&
      !hasDisqualifyingArtifactJournalWarning(
        projection.runtime.artifactJournalWarnings ?? [],
      )
    ) {
      const count =
        projection.runtime.artifactSnapshot?.artifacts.filter(
          isRestorablePersistedArtifact,
        ).length ?? 0;
      const summaryPath = this.getArtifactSummaryPathForState(
        sessionId,
        'active',
      );
      const existing = readSessionArtifactSummarySidecar(summaryPath);
      if (
        existing?.artifactCount !== count &&
        (count > 0 || existing !== undefined)
      ) {
        writeSessionArtifactSummarySidecar(summaryPath, count);
      }
    }
    return projection;
  }

  /**
   * First-open seed for conversation-less transcripts in the load funnel,
   * owning the size cap, ownership, shape and authority gates in one
   * place. The load funnel passes the records it already read for the
   * conversation; the cap still governs the seed. (The projection funnel
   * does not read here — it counts the artifactSnapshot its own selective
   * read already delivers, so count and delivery share one source.) The
   * boundary is inclusive, matching the library mutation read's
   * `size > maxBytes` refusal; a failed size probe skips the seed.
   * Returns the rebuilt snapshot when the seed runs, or undefined when a
   * gate declines; the gates decide the sidecar COUNT only — the load
   * funnel falls back to a payload-only rebuild on a decline so the restore
   * payload still carries the active-branch artifacts (round-9 R9-1).
   */
  private async seedSideRecordsOnlyTranscript(
    sessionId: string,
    state: SessionArchiveState,
    filePath: string,
    readRecords: () => Promise<{
      records: ChatRecord[];
      sourceReadComplete: boolean;
    }>,
  ): Promise<RebuiltSessionArtifactSnapshot | undefined> {
    let size: number | undefined;
    try {
      size = (await fs.promises.stat(filePath)).size;
    } catch {
      size = undefined;
    }
    if (size === undefined || size > MAX_TRANSCRIPT_READ_BYTES) {
      debugLogger.debug(
        `artifact summary seed: size gate declined for ${sessionId} ` +
          `(size=${size ?? 'unavailable'})`,
      );
      return undefined;
    }
    const { records, sourceReadComplete } = await readRecords();
    const firstRecord = records[0];
    if (!firstRecord) {
      debugLogger.debug(
        `artifact summary seed: empty transcript for ${sessionId}`,
      );
      return undefined;
    }
    if (
      !(await this.sessionBelongsToCurrentProject(
        firstRecord.sessionId,
        firstRecord.cwd,
      ))
    ) {
      debugLogger.debug(
        `artifact summary seed: foreign project for ${sessionId}`,
      );
      return undefined;
    }
    if (!isSideRecordsOnlyTranscript(records)) {
      debugLogger.debug(
        `artifact summary seed: shape gate declined for ${sessionId} ` +
          '(raw records are not all system metadata)',
      );
      return undefined;
    }
    const { messages, gaps } = this.reconstructHistory(records, {
      detectGaps: true,
    });
    // No reconstructable message means no restore path can open this
    // transcript (loadSession returns undefined, the projection is
    // undefined): seeding a count here would advertise artifacts the
    // opened session can never show. Metadata-bearing side-records
    // transcripts reconstruct their creation records as messages and pass.
    if (messages.length === 0) {
      debugLogger.debug(
        `artifact summary seed: no reconstructable message for ${sessionId}`,
      );
      return undefined;
    }
    return this.seedArtifactSummaryFromRecords(
      sessionId,
      state,
      records,
      messages,
      gaps,
      sourceReadComplete,
    );
  }

  /**
   * Seeds the derived list cache so legacy sessions (journal records
   * predating the sidecar) and forks gain a count on their first open.
   * Shared by both restore funnels (loadSession and the daemon/ACP
   * projection read). Best-effort and only from an authoritative read: a
   * partial transcript must not publish an undercount, a broken history
   * chain can orphan artifact events off the active branch (same
   * undercount), and a journal with record-level damage is one the library
   * mutation guard refuses — the seed refuses it too rather than clobbering
   * a correct sidecar. The journal stays authoritative. Skip the write
   * when the sidecar already carries this count so a warm load adds no disk
   * write to the restore path. A zero count heals an existing stale sidecar
   * (a failed best-effort zero write must not leave a phantom count forever)
   * but never creates one for an artifact-free session. An undefined
   * snapshot with NO warnings (no artifact records on the active branch at
   * all) is a zero count for healing purposes; an undefined snapshot whose
   * records were all refused is damaged, and the gate refuses it via the
   * threaded warnings. Returns the rebuilt snapshot for the restore
   * payload.
   */
  private seedArtifactSummaryFromRecords(
    sessionId: string,
    state: SessionArchiveState,
    records: ChatRecord[],
    messages: ChatRecord[],
    gaps: HistoryGap[],
    sourceReadComplete: boolean,
  ): RebuiltSessionArtifactSnapshot | undefined {
    const artifactJournalWarnings: string[] = [];
    const artifactSnapshot = rebuildSessionArtifactSnapshot(
      artifactRebuildRecords(records, messages),
      sessionId,
      artifactJournalWarnings,
    );
    if (
      sourceReadComplete &&
      gaps.length === 0 &&
      !hasDisqualifyingArtifactJournalWarning(artifactJournalWarnings)
    ) {
      // Count the set a cold open restores, not the raw rebuild: the
      // bridge drops non-snapshot published file locators on restore
      // (whatever their kind or id) and they must not inflate the row's
      // count — the same shared predicate the bridge's own count uses.
      const count =
        artifactSnapshot?.artifacts.filter((artifact) =>
          isRestorablePersistedArtifact(artifact),
        ).length ?? 0;
      const summaryPath = this.getArtifactSummaryPathForState(sessionId, state);
      const existing = readSessionArtifactSummarySidecar(summaryPath);
      if (
        existing?.artifactCount !== count &&
        (count > 0 || existing !== undefined)
      ) {
        writeSessionArtifactSummarySidecar(summaryPath, count);
      }
    }
    return artifactSnapshot;
  }

  async readLiveRestoreProjection(
    sessionId: string,
    options: SelectiveSessionRestoreOptions,
  ): Promise<SessionLiveRestoreProjection | undefined> {
    return this.transcriptReader.readLiveRestoreProjection(sessionId, options, {
      validateFirstRecord: (record) =>
        this.sessionBelongsToCurrentProject(record.sessionId, record.cwd),
    });
  }

  /**
   * Reads an archived session without changing its archive state.
   * Daemon load/resume paths must continue to use {@link loadSession}.
   */
  async loadArchivedSession(
    sessionId: string,
    options: { maxBytes: number },
  ): Promise<ResumedSessionData | undefined> {
    if (!SESSION_FILE_PATTERN.test(`${sessionId}.jsonl`)) {
      return undefined;
    }
    const filePath = this.getSessionFilePath(sessionId, 'archived');
    let stats: fs.Stats;
    try {
      stats = fs.statSync(filePath);
      if (stats.size > options.maxBytes) {
        throw new SessionTranscriptTooLargeError(
          sessionId,
          stats.size,
          options.maxBytes,
        );
      }
    } catch (error) {
      if (error instanceof SessionTranscriptTooLargeError) {
        throw error;
      }
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
      return undefined;
    }
    return this.loadSessionFromState(sessionId, 'archived', stats);
  }

  private async loadSessionFromState(
    sessionId: string,
    state: SessionArchiveState,
    stats?: fs.Stats,
  ): Promise<ResumedSessionData | undefined> {
    const filePath = this.getSessionFilePath(sessionId, state);
    const archiveReadIdentity =
      state === 'active' ? readSessionArchiveReadIdentity(filePath) : undefined;
    if (state === 'active' && !archiveReadIdentity) return undefined;

    let sourceReadComplete = true;
    const records = await this.readAllRecords(filePath, () => {
      sourceReadComplete = false;
    });
    if (records.length === 0) {
      return;
    }

    const firstRecord = records[0];
    if (
      !(await this.sessionBelongsToCurrentProject(
        firstRecord.sessionId,
        firstRecord.cwd,
      ))
    ) {
      return;
    }
    if (archiveReadIdentity) {
      assertSessionArchiveReadIdentity(filePath, archiveReadIdentity);
    }

    // Reconstruct linear history
    const { messages, gaps } = this.reconstructHistory(records, {
      detectGaps: true,
    });

    // Runs before the empty-conversation early return: artifacts can be
    // registered before the first prompt, and those side-records-only
    // sessions are listable even though they have no conversation to load.
    // Dispatch on a real conversation turn, not on a non-empty messages:
    // creation-time metadata (custom_title, session_source, session_model)
    // reconstructs messages too, and the raw records are unvalidated, so
    // neither messages.length nor the raw-array shape decides "has a
    // conversation". Only a transcript with a user/assistant/tool_result
    // turn takes the uncapped seed — its read is the load itself, and the
    // restore payload's embedded snapshot must not depend on the sidecar
    // cap. Everything else goes through the shared capped helper, whose
    // shape gate refuses a mixed raw array (a validator-dropped record
    // alongside metadata) and whose empty-message refusal covers the
    // artifact-only shape no restore path can open — seeding either from
    // an empty active set would heal a correct sidecar to zero.
    const hasConversationTurn = messages.some(
      (message) => message.type !== 'system',
    );
    // The helper's size and shape gates are sidecar-COUNT policies: they
    // decide whether to write the derived count, not whether the restore
    // payload carries artifacts. The load read is the authoritative restore
    // itself, so when the helper declines (an oversized journal, or a raw
    // file holding rewound-away conversation records beside a metadata-only
    // active chain) fall back to a payload-only rebuild — the resumed
    // session must still see its active-branch artifacts, while the sidecar
    // stays untouched (review round-9 R9-1). The empty-message refusal needs
    // no fallback: messages.length === 0 returns below before the payload is
    // used, and no restore path can open that shape anyway.
    const artifactSnapshot = hasConversationTurn
      ? this.seedArtifactSummaryFromRecords(
          sessionId,
          state,
          records,
          messages,
          gaps,
          sourceReadComplete,
        )
      : ((await this.seedSideRecordsOnlyTranscript(
          sessionId,
          state,
          filePath,
          async () => ({ records, sourceReadComplete }),
        )) ??
        rebuildSessionArtifactSnapshot(
          artifactRebuildRecords(records, messages),
          sessionId,
          [],
        ));

    if (messages.length === 0) {
      return;
    }

    if (gaps.length > 0) {
      debugLogger.warn(
        `loadSession: detected ${gaps.length} unrecoverable history gap(s) ` +
          `for session ${sessionId}: ` +
          gaps
            .map(
              (g) =>
                `child=${g.childUuid} missingParent=${g.missingParentUuid}`,
            )
            .join('; '),
      );
    }

    const lastMessage = messages[messages.length - 1];
    stats ??= await fs.promises.stat(filePath);

    const conversation: ConversationRecord = {
      sessionId: firstRecord.sessionId,
      projectHash: this.projectHash,
      startTime: firstRecord.timestamp,
      lastUpdated: new Date(stats.mtimeMs).toISOString(),
      messages,
    };

    // Extract file history snapshots for /rewind across resume
    const fileHistoryAccumulator = new SessionFileHistoryAccumulator();
    for (const msg of messages) {
      try {
        fileHistoryAccumulator.add(msg);
      } catch (e) {
        debugLogger.warn(
          `loadSession: skipping malformed file_history_snapshot: ${e}`,
        );
      }
    }
    const fileHistorySnapshots = fileHistoryAccumulator.finish();
    const deletedTelemetry: TelemetryDeletionIds = {};
    for (const field of TELEMETRY_DELETION_FIELDS) {
      const deletedIds = new Set<string>();
      for (const record of records) {
        if (record.sessionId !== sessionId) continue;
        for (const id of readDeletedTelemetryIds(record, field) ?? []) {
          deletedIds.add(id);
        }
      }
      if (deletedIds.size > 0) deletedTelemetry[field] = [...deletedIds];
    }

    return {
      conversation,
      filePath,
      ...(archiveReadIdentity ? { archiveReadIdentity } : {}),
      lastCompletedUuid: lastMessage.uuid,
      ...deletedTelemetry,
      fileHistorySnapshots,
      ...(sourceReadComplete
        ? restoreSessionSources(records, firstRecord.sessionId)
        : { sourcesUnavailable: true as const }),
      ...(artifactSnapshot ? { artifactSnapshot } : {}),
      historyGaps: gaps.length > 0 ? gaps : undefined,
    };
  }

  /**
   * Removes a session by its session ID.
   *
   * @param sessionId The session ID to remove
   * @returns true if removed, false if not found
   */
  async removeSession(
    sessionId: string,
    options: RemoveSessionOptions = {},
  ): Promise<boolean> {
    const removed = await this.removeSessionTranscripts(sessionId, options);
    if (removed) {
      await this.cleanupRemovedSessionStateInternal(sessionId, options, false);
    }
    return removed;
  }

  async removeUnusedSubSession(
    sessionId: string,
    assertStillClosed: () => void,
  ): Promise<boolean> {
    const lease = await this.acquireSessionWriterLease(sessionId, {
      processKind: 'daemon',
      reclaimPolicy: 'local',
    });
    try {
      return await this.removeSession(sessionId, {
        onlyIfSubSessionStartup: true,
        assertStorageUnchanged: () => lease.assertOwnedAndUnchanged(),
        assertCanMutate: () => {
          assertStillClosed();
          lease.assertCleanupOwned();
        },
        assertCleanupOwned: () => lease.assertCleanupOwned(),
      });
    } finally {
      await lease.release();
    }
  }

  async removeSessionTranscriptForLifecycle(
    sessionId: string,
    expectedLocation: SessionArchiveState,
    expectedParentIdentity: SessionTranscriptParentIdentity,
    options: RemoveSessionOptions = {},
  ): Promise<boolean> {
    return this.removeSessionTranscripts(
      sessionId,
      options,
      expectedLocation,
      expectedParentIdentity,
    );
  }

  async getSessionTranscriptParentIdentityForLifecycle(
    expectedLocation: SessionArchiveState,
  ): Promise<SessionTranscriptParentIdentity> {
    const directory = await openDurableDirectory(
      this.getChatsDirForState(expectedLocation),
    );
    try {
      return transcriptParentIdentity(directory);
    } finally {
      await directory.handle.close().catch(() => undefined);
    }
  }

  async confirmSessionTranscriptDeletionForLifecycle(
    expectedLocation: SessionArchiveState,
    expectedParentIdentity: SessionTranscriptParentIdentity,
  ): Promise<void> {
    let directory: DurableDirectoryHandle | undefined;
    try {
      directory = await openDurableDirectory(
        this.getChatsDirForState(expectedLocation),
      );
      if (
        !sameTranscriptParentIdentity(
          transcriptParentIdentity(directory),
          expectedParentIdentity,
        )
      ) {
        throw new Error('Session transcript parent directory changed.');
      }
      await syncDurableDirectory(directory);
    } catch (error) {
      throw new SessionTranscriptDurabilityError({ cause: error });
    } finally {
      await directory?.handle.close().catch(() => undefined);
    }
  }

  async cleanupRemovedSessionState(
    sessionId: string,
    options: RemoveSessionOptions = {},
  ): Promise<void> {
    await this.cleanupRemovedSessionStateInternal(sessionId, options, true);
  }

  async cleanupRemovedSessionStateForLifecycle(
    sessionId: string,
    options: RemoveSessionOptions = {},
  ): Promise<void> {
    const parents: DurableDirectoryHandle[] = [];
    try {
      for (const directory of [
        this.getChatsDirForState('active'),
        this.getChatsDirForState('archived'),
        path.join(Storage.getGlobalQwenDir(), FILE_HISTORY_DIR),
        this.storage.getProjectDir(),
      ]) {
        const parent = await openDurableDirectoryIfPresent(directory);
        if (parent) parents.push(parent);
      }
      for (const parent of parents) {
        await assertDurableDirectoryHandle(parent);
      }
      await this.cleanupRemovedSessionStateInternal(sessionId, options, true);
      (options.assertCleanupOwned ?? options.assertCanMutate)?.();
      for (const parent of parents) {
        await syncDurableDirectory(parent);
      }
    } finally {
      await Promise.all(
        parents.map((parent) => parent.handle.close().catch(() => undefined)),
      );
    }
  }

  /**
   * Usage salvage wrapper enforcing the "never blocks deletion" contract at
   * the call site. Preparation is read-only so rejected lifecycle mutations
   * cannot pin an incomplete usage summary; commit happens only after every
   * mutation fence passes.
   */
  private async prepareUsageSalvageBestEffort(
    transcriptPath: string,
  ): Promise<PreparedUsageBeforeTranscriptDeletion | null> {
    try {
      return await prepareUsageBeforeTranscriptDeletion(transcriptPath);
    } catch (error) {
      this.warn(
        `usage salvage failed for ${transcriptPath}: ${error}; deleting anyway`,
      );
      return null;
    }
  }

  private commitUsageSalvageBestEffort(
    prepared: PreparedUsageBeforeTranscriptDeletion | null,
  ): void {
    if (!prepared) return;
    try {
      commitUsageBeforeTranscriptDeletion(prepared);
    } catch (error) {
      this.warn(`usage salvage commit failed: ${error}; deleting anyway`);
    }
  }

  private async collectSessionArtifactSnapshots(
    filePath: string,
    sessionId: string,
  ): Promise<PersistedSessionArtifact[]> {
    const artifacts = new Map<string, PersistedSessionArtifact>();
    const stream = fs.createReadStream(filePath);
    const lines = readline.createInterface({
      input: stream,
      crlfDelay: Infinity,
    });
    try {
      for await (const line of lines) {
        for (const record of jsonl.parseLineTolerant<ChatRecord>(
          line,
          filePath,
        )) {
          if (
            record.sessionId !== sessionId ||
            !isSessionArtifactRecord(record)
          )
            continue;
          for (const artifact of rebuildSessionArtifactSnapshot(
            [record],
            sessionId,
          )?.artifacts ?? []) {
            const id = getWebPreviewSnapshotId(artifact);
            if (id) artifacts.set(id, artifact);
          }
        }
      }
    } catch {
      // Unreadable history must not prevent deleting the session. Keep files
      // whose ownership cannot be established instead of scanning other projects.
    } finally {
      lines.close();
      stream.destroy();
    }
    return [...artifacts.values()];
  }

  private async removeSessionTranscripts(
    sessionId: string,
    options: RemoveSessionOptions = {},
    expectedLocation?: SessionArchiveState,
    expectedParentIdentity?: SessionTranscriptParentIdentity,
  ): Promise<boolean> {
    if (!SESSION_FILE_PATTERN.test(`${sessionId}.jsonl`)) {
      return false;
    }

    let durableParent: DurableDirectoryHandle | undefined;
    let transcriptRemoved = false;
    try {
      const physicalSnapshot =
        await this.resolveMaintainableSessionSnapshot(sessionId);
      if (physicalSnapshot.location === undefined) return false;
      if (options.onlyIfSubSessionStartup) {
        const [identity] = physicalSnapshot.identities;
        // A fresh child has only a few small startup records. Preserve any
        // history we cannot prove consists entirely of those records.
        if (
          physicalSnapshot.location !== 'active' ||
          identity.size > 64 * 1024
        ) {
          return false;
        }
        let complete = true;
        const records = await jsonl.read<Partial<ChatRecord> | null>(
          identity.filePath,
          { onIncompleteRead: () => (complete = false) },
        );
        if (
          !complete ||
          !records.length ||
          records.some((record) => {
            if (record?.sessionId !== sessionId || record.type !== 'system') {
              return true;
            }
            if (record.subtype === 'custom_title') {
              const title = record.systemPayload as
                CustomTitleRecordPayload | undefined;
              return title?.titleSource !== 'auto';
            }
            return (
              record.subtype !== 'parent_session' &&
              record.subtype !== 'session_source' &&
              record.subtype !== 'session_execution_engine' &&
              record.subtype !== 'session_model' &&
              record.subtype !== 'session_approval_mode'
            );
          })
        ) {
          return false;
        }
        const titlePath = this.getSessionTitleSidecarPathForState(
          sessionId,
          'active',
        );
        if (
          readSessionTitleSidecar(titlePath)?.source !== 'auto' &&
          fs.lstatSync(titlePath, { throwIfNoEntry: false })
        ) {
          return false;
        }
        const organization = Storage.runWithResolvedRuntimeBaseDir(
          this.storage.getRuntimeBaseDir(),
          () => new SessionOrganizationService(this.projectRoot),
        );
        if (
          (await organization.hasStoredSessionOrganization(sessionId)) !== false
        ) {
          return false;
        }
        for (const state of ['active', 'archived'] as const) {
          const bindings = await readSessionPrsDetailed(
            this.getPrSessionPathForState(sessionId, state),
          );
          if (
            bindings.status === 'invalid' ||
            (bindings.status === 'ok' && bindings.prs.length > 0)
          ) {
            return false;
          }
        }
      }
      if (
        expectedLocation !== undefined &&
        (physicalSnapshot.location !== expectedLocation ||
          physicalSnapshot.identities.length !== 1)
      ) {
        throw new SessionTranscriptChangedError();
      }
      const preparedUsage = new Map<
        string,
        PreparedUsageBeforeTranscriptDeletion
      >();
      const preparedSessionIds = new Set<string>();
      const artifactSnapshots: PersistedSessionArtifact[] = [];
      for (const identity of physicalSnapshot.identities) {
        artifactSnapshots.push(
          ...(await this.collectSessionArtifactSnapshots(
            identity.filePath,
            sessionId,
          )),
        );
        const prepared = await this.prepareUsageSalvageBestEffort(
          identity.filePath,
        );
        if (prepared && !preparedSessionIds.has(prepared.record.sessionId)) {
          preparedUsage.set(identity.filePath, prepared);
          preparedSessionIds.add(prepared.record.sessionId);
        }
      }
      if (expectedLocation !== undefined) {
        durableParent = await openDurableDirectory(
          this.getChatsDirForState(expectedLocation),
        );
        if (
          !expectedParentIdentity ||
          !sameTranscriptParentIdentity(
            transcriptParentIdentity(durableParent),
            expectedParentIdentity,
          )
        ) {
          throw new SessionTranscriptDurabilityError({
            cause: new Error('Session transcript parent directory changed.'),
          });
        }
      }
      await options.assertStorageUnchanged?.();
      options.assertCanMutate?.();
      this.assertMaintainableSessionUnchanged(sessionId, physicalSnapshot);
      if (durableParent) {
        await assertDurableDirectoryHandle(durableParent);
      }
      for (const identity of physicalSnapshot.identities) {
        this.removeFileIfExists(identity.filePath);
        this.transcriptReader.invalidateLastUserPromptAt(sessionId);
        transcriptRemoved = true;
        this.commitUsageSalvageBestEffort(
          preparedUsage.get(identity.filePath) ?? null,
        );
      }
      if (durableParent) {
        await syncDurableDirectory(durableParent);
      }
      for (const artifact of artifactSnapshots) {
        (options.assertCleanupOwned ?? options.assertCanMutate)?.();
        await deleteArtifactSnapshot(
          artifact,
          this.storage.getRuntimeBaseDir(),
          sessionId,
          undefined,
          options.assertCleanupOwned ?? options.assertCanMutate,
        );
      }
      return true;
    } catch (error) {
      if (expectedLocation !== undefined) {
        if (
          transcriptRemoved &&
          !(error instanceof SessionTranscriptDurabilityError)
        ) {
          throw new SessionTranscriptDurabilityError({ cause: error });
        }
        throw error;
      }
      if (
        error instanceof SessionStorageEntryError &&
        error.reason === 'foreign_project'
      ) {
        return false;
      }
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return false;
      }
      throw error;
    } finally {
      await durableParent?.handle.close().catch(() => undefined);
    }
  }

  private async cleanupRemovedSessionStateInternal(
    sessionId: string,
    options: RemoveSessionOptions,
    propagateOrganizationFailure: boolean,
  ): Promise<void> {
    this.cleanupRemovedSessionFiles(sessionId, options);
    const assertCleanupOwned =
      options.assertCleanupOwned ?? options.assertCanMutate;
    assertCleanupOwned?.();
    await this.removeSessionOrganization(
      sessionId,
      assertCleanupOwned,
      propagateOrganizationFailure,
    );
  }

  private cleanupRemovedSessionFiles(
    sessionId: string,
    options: RemoveSessionOptions,
  ): void {
    const assertCleanupOwned =
      options.assertCleanupOwned ?? options.assertCanMutate;
    assertCleanupOwned?.();
    this.removeWorktreeSidecars(sessionId);
    assertCleanupOwned?.();
    this.removePrSidecars(sessionId);
    assertCleanupOwned?.();
    this.removeGoalSidecars(sessionId);
    assertCleanupOwned?.();
    this.removeSessionTitleSidecars(sessionId);
    assertCleanupOwned?.();
    this.removeSessionBranchSidecars(sessionId);
    assertCleanupOwned?.();
    this.removeArtifactSummarySidecars(sessionId);
    assertCleanupOwned?.();
    this.removePromptTimeSidecars(sessionId);
    assertCleanupOwned?.();
    this.removePromptLedgers(sessionId);
    assertCleanupOwned?.();
    this.removeFileHistoryBackups(sessionId);
    assertCleanupOwned?.();
    fs.rmSync(
      managedSessionResourceRoot(this.storage.getRuntimeBaseDir(), sessionId),
      { recursive: true, force: true },
    );
  }

  private async removeSessionFiles(sessionId: string): Promise<boolean> {
    const removed = await this.removeSessionTranscripts(sessionId);
    if (removed) this.cleanupRemovedSessionFiles(sessionId, {});
    return removed;
  }

  private async acquireArchiveWriteLock(activePath: string) {
    try {
      return await acquireSessionArchiveWriteLock(activePath);
    } catch (error) {
      // The lock is a sibling of the transcript: if its directory has not
      // been created, there is no active or archived session to mutate.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  async archiveSessions(
    sessionIds: string[],
    options: ArchiveSessionsOptions = {},
  ): Promise<ArchiveSessionsResult> {
    const archived: string[] = [];
    const alreadyArchived: string[] = [];
    const resolvedConflicts: string[] = [];
    const notFound: string[] = [];
    const errors: Array<{ sessionId: string; error: Error }> = [];

    for (const sessionId of [...new Set(sessionIds)]) {
      let lock:
        Awaited<ReturnType<typeof acquireSessionArchiveWriteLock>> | undefined;
      try {
        if (!SESSION_FILE_PATTERN.test(`${sessionId}.jsonl`)) {
          notFound.push(sessionId);
          continue;
        }
        const activePath = this.getSessionFilePath(sessionId, 'active');
        lock = await this.acquireArchiveWriteLock(activePath);
        if (!lock) {
          notFound.push(sessionId);
          continue;
        }
        const snapshot =
          await this.resolveMaintainableSessionSnapshot(sessionId);
        const location = snapshot.location;
        if (location === undefined) {
          notFound.push(sessionId);
          continue;
        }
        if (location === 'archived') {
          if (options.assertCleanupOwned) {
            await this.moveArchiveSidecars(sessionId, 'archive', () => {
              options.assertCanMutate?.();
              options.assertCleanupOwned?.();
            });
          }
          alreadyArchived.push(sessionId);
          continue;
        }
        if (location === 'conflict') {
          if (!options.resolveConflicts) {
            throw new Error(`Session archive conflict: ${sessionId}`);
          }
          const active = snapshot.identities.find(
            (identity) => identity.state === 'active',
          )!;
          await options.assertStorageUnchanged?.();
          options.assertCanMutate?.();
          this.assertMaintainableSessionUnchanged(sessionId, snapshot);
          lock.assertHeld();
          advanceSessionArchiveGeneration(activePath);
          this.removeFileIfExists(active.filePath);
          this.transcriptReader.invalidateLastUserPromptAt(sessionId);
          try {
            options.assertCleanupOwned?.();
            await moveSessionPrSidecar(
              this.getPrSessionPathForState(sessionId, 'active'),
              this.getPrSessionPathForState(sessionId, 'archived'),
              options.assertCleanupOwned,
            );
          } catch (sidecarError) {
            if (sidecarError instanceof SessionWriterError) {
              throw sidecarError;
            }
            options.assertCleanupOwned?.();
            this.warn(
              `archiveSessions: failed to merge active pr sidecar for ${sessionId}: ${sidecarError}`,
            );
          }
          try {
            options.assertCleanupOwned?.();
            await this.reconcileGoalSidecarOnConflict(sessionId, 'active');
          } catch (sidecarError) {
            options.assertCleanupOwned?.();
            this.warn(
              `archiveSessions: failed to reconcile active goal sidecar for ${sessionId}: ${sidecarError}`,
            );
          }
          options.assertCleanupOwned?.();
          this.removeFileIfExists(
            this.getWorktreeSessionPathForState(sessionId, 'active'),
          );
          options.assertCleanupOwned?.();
          this.removeFileIfExists(
            this.getPromptLedgerPathForState(sessionId, 'active'),
          );
          try {
            options.assertCleanupOwned?.();
            this.reconcileSidecarsOnConflict(sessionId, 'archived', 'active');
          } catch (titleSidecarError) {
            options.assertCleanupOwned?.();
            this.warn(
              `archiveSessions: failed to reconcile title sidecar for ${sessionId}: ${titleSidecarError}`,
            );
          }
          try {
            options.assertCleanupOwned?.();
            this.reconcileBranchSidecarOnConflict(
              sessionId,
              'archived',
              'active',
            );
          } catch (branchSidecarError) {
            options.assertCleanupOwned?.();
            this.warn(
              `archiveSessions: failed to reconcile branch sidecar for ${sessionId}: ${branchSidecarError}`,
            );
          }
          archived.push(sessionId);
          resolvedConflicts.push(sessionId);
          continue;
        }

        const sourcePath = this.getSessionFilePath(sessionId, 'active');
        const targetPath = this.getSessionFilePath(sessionId, 'archived');
        fs.mkdirSync(this.getArchiveChatsDir(), { recursive: true });
        await options.assertStorageUnchanged?.();
        options.assertCanMutate?.();
        this.assertMaintainableSessionUnchanged(sessionId, snapshot);
        lock.assertHeld();
        advanceSessionArchiveGeneration(activePath);
        try {
          fs.renameSync(sourcePath, targetPath);
          this.transcriptReader.invalidateLastUserPromptAt(sessionId);
        } catch (error) {
          throw this.sessionFileMoveError('archive', error);
        }
        await this.moveArchiveSidecars(
          sessionId,
          'archive',
          options.assertCleanupOwned,
        );
        archived.push(sessionId);
      } catch (error) {
        if (
          error instanceof SessionStorageEntryError &&
          error.reason === 'foreign_project'
        ) {
          notFound.push(sessionId);
          continue;
        }
        errors.push({
          sessionId,
          error: error instanceof Error ? error : new Error(String(error)),
        });
      } finally {
        await lock?.release();
      }
    }

    return {
      archived,
      alreadyArchived,
      resolvedConflicts,
      notFound,
      errors,
    };
  }

  /** Checks that sidecars can be renamed and the target id is unoccupied. */
  assertSessionMoveStorageCompatible(
    sessionId: string,
    target: SessionService,
  ): void {
    if (!SESSION_FILE_PATTERN.test(`${sessionId}.jsonl`)) {
      throw new SessionMoveError(sessionId, 'not_found');
    }
    const sourceSubagents = path.join(
      this.storage.getProjectDir(),
      'subagents',
    );
    const targetSubagents = path.join(
      target.storage.getProjectDir(),
      'subagents',
    );
    const hasSourceSubagents =
      fs.lstatSync(path.join(sourceSubagents, sessionId), {
        throwIfNoEntry: false,
      }) !== undefined;
    if (
      !isSameStorageMount(this.getChatsDir(), target.getChatsDir()) ||
      (hasSourceSubagents &&
        !isSameStorageMount(sourceSubagents, targetSubagents))
    ) {
      throw new SessionMoveError(sessionId, 'cross_device');
    }

    const filename = `${sessionId}.jsonl`.toLowerCase();
    for (const state of ['active', 'archived'] as const) {
      let entries: string[];
      try {
        entries = fs.readdirSync(target.getChatsDirForState(state));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      if (entries.some((entry) => entry.toLowerCase() === filename)) {
        throw new SessionMoveError(sessionId, 'target_exists');
      }
    }
    if (
      fs.lstatSync(path.join(targetSubagents, sessionId), {
        throwIfNoEntry: false,
      })
    ) {
      throw new SessionMoveError(sessionId, 'subagent_conflict');
    }
  }

  async assertSessionMoveSupported(
    sessionId: string,
    target: SessionService,
  ): Promise<void> {
    if (!SESSION_FILE_PATTERN.test(`${sessionId}.jsonl`)) {
      throw new SessionMoveError(sessionId, 'not_found');
    }
    let location: SessionLocation;
    try {
      location = await this.getMaintainableSessionLocation(sessionId);
    } catch (error) {
      // An in-flight write can invalidate the preflight read. The bridge's
      // idle check and the locked storage check still govern the move.
      if (error instanceof SessionTranscriptChangedError) return;
      throw error;
    }
    if (location === undefined) return;
    await this.assertStoredSessionMoveSupported(sessionId, target, location);
  }

  private async assertStoredSessionMoveSupported(
    sessionId: string,
    target: SessionService,
    location: NonNullable<SessionLocation>,
  ): Promise<void> {
    if (location !== 'active') {
      throw new SessionMoveError(sessionId, 'archived');
    }
    if (fs.existsSync(this.getWorktreeSessionPath(sessionId))) {
      throw new SessionMoveError(sessionId, 'worktree');
    }
    if (
      isManagedExecutionTranscriptSync(
        this.getSessionFilePath(sessionId, 'active'),
      )
    ) {
      throw new SessionMoveError(sessionId, 'managed');
    }
    if (
      (await this.readCreationMetadataInternal(sessionId, ['active'], false))
        ?.sourceType === 'channel'
    ) {
      throw new SessionMoveError(sessionId, 'channel');
    }
    const targetSnapshotRoot = path.join(
      target.storage.getRuntimeBaseDir(),
      'artifacts',
      'snapshots',
    );
    if (
      path.join(this.storage.getRuntimeBaseDir(), 'artifacts', 'snapshots') ===
      targetSnapshotRoot
    ) {
      return;
    }
    const state = await this.readArtifactLibraryState(sessionId, true);
    if (
      state?.snapshot?.artifacts.some((artifact) => {
        const id = getWebPreviewSnapshotId(artifact);
        return (
          id !== undefined &&
          artifact.url !==
            pathToFileURL(path.join(targetSnapshotRoot, id, 'index.html')).href
        );
      })
    ) {
      throw new SessionMoveError(sessionId, 'artifact_snapshot');
    }
  }

  /**
   * Moves an active session into `target`'s project storage. Project
   * membership is decided by the transcript's first record `cwd`, so the
   * moved copy gets the target root there; the rest of the transcript is
   * copied byte for byte. The target copy is in place before the source is
   * removed, so a crash can leave a duplicate but never lose the session.
   */
  async moveSessionToProject(
    sessionId: string,
    target: SessionService,
    options: Omit<
      ArchiveSessionsOptions,
      'knownLocation' | 'resolveConflicts'
    > = {},
  ): Promise<void> {
    if (!SESSION_FILE_PATTERN.test(`${sessionId}.jsonl`)) {
      throw new SessionMoveError(sessionId, 'not_found');
    }
    const sourcePath = this.getSessionFilePath(sessionId, 'active');
    const targetPath = target.getSessionFilePath(sessionId, 'active');
    const targetDirectory = path.dirname(targetPath);
    const lock = await this.acquireArchiveWriteLock(sourcePath);
    if (!lock) throw new SessionMoveError(sessionId, 'not_found');
    let targetLock:
      Awaited<ReturnType<typeof acquireSessionArchiveWriteLock>> | undefined;
    let targetWriter: SessionWriterLease | undefined;
    const assertCleanupOwned = () => {
      options.assertCleanupOwned?.();
      targetWriter?.assertCleanupOwned();
    };
    try {
      const snapshot = await this.resolveMaintainableSessionSnapshot(sessionId);
      if (snapshot.location === undefined) {
        throw new SessionMoveError(sessionId, 'not_found');
      }
      await this.assertStoredSessionMoveSupported(
        sessionId,
        target,
        snapshot.location,
      );
      const createdDirectory = fs.mkdirSync(targetDirectory, {
        recursive: true,
      });
      targetLock = await acquireSessionArchiveWriteLock(targetPath);
      this.assertSessionMoveStorageCompatible(sessionId, target);
      if (
        !shareSessionWriterDirectory(
          this.storage.getRuntimeBaseDir(),
          target.storage.getRuntimeBaseDir(),
          sessionId,
        )
      ) {
        // Reserve the target writer lock without binding its transcript: this
        // operation creates or rolls back that path while holding the lock.
        targetWriter = await target.acquireSessionMaintenanceLease(sessionId, {
          processKind: 'daemon',
          reclaimPolicy: 'never',
        });
      }

      const tempPath = `${targetPath}.move-${randomUUID()}.tmp`;
      let targetPublished = false;
      try {
        await copyTranscriptWithCwd(sourcePath, tempPath, target.projectRoot);
        await options.assertStorageUnchanged?.();
        options.assertCanMutate?.();
        this.assertMaintainableSessionUnchanged(sessionId, snapshot);
        lock.assertHeld();
        targetLock.assertHeld();
        targetWriter?.assertCleanupOwned();
        this.assertSessionMoveStorageCompatible(sessionId, target);
        try {
          fs.linkSync(tempPath, targetPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            throw new SessionMoveError(sessionId, 'target_exists');
          }
          throw error;
        }
        targetPublished = true;
        this.removeFileIfExists(tempPath);
        // Sync both the transcript's new directory entry and any directories
        // created to reach it before deleting the only durable copy.
        const existingParent = createdDirectory
          ? path.dirname(createdDirectory)
          : targetDirectory;
        for (
          let directory = targetDirectory;
          ;
          directory = path.dirname(directory)
        ) {
          await fsyncDirectoryBestEffort(directory);
          if (directory === existingParent) break;
        }
        await options.assertStorageUnchanged?.();
        options.assertCanMutate?.();
        this.assertMaintainableSessionUnchanged(sessionId, snapshot);
        lock.assertHeld();
        targetLock.assertHeld();
        targetWriter?.assertCleanupOwned();
        advanceSessionArchiveGeneration(sourcePath);
        try {
          fs.unlinkSync(sourcePath);
        } catch (error) {
          throw this.sessionFileMoveError('move', error);
        }
      } catch (error) {
        if (targetPublished) {
          assertCleanupOwned();
          targetLock.assertHeld();
          // A legacy recorder can have observed the temporary published copy
          // while waiting for the archive lock. Fence it before removing it.
          advanceSessionArchiveGeneration(targetPath);
          this.removeFileIfExists(targetPath);
        }
        this.removeFileIfExists(tempPath);
        throw error;
      }
      this.transcriptReader.invalidateLastUserPromptAt(sessionId);

      await this.moveSessionSidecars(
        sessionId,
        'move',
        { service: this, state: 'active' },
        { service: target, state: 'active' },
        assertCleanupOwned,
      );
      // Subagent transcripts live in `<projectDir>/subagents/<sessionId>/`
      // (see getSubagentSessionDir); session ids are hex, so no sanitizing.
      try {
        assertCleanupOwned();
        this.moveOptionalFile(
          path.join(this.storage.getProjectDir(), 'subagents', sessionId),
          path.join(target.storage.getProjectDir(), 'subagents', sessionId),
        );
      } catch (error) {
        assertCleanupOwned();
        this.warn(
          `moveSessions: failed to move subagent transcripts for ${sessionId}: ${error}`,
        );
      }
      assertCleanupOwned();
      await clearRuntimeStatus(this.storage.getRuntimeStatusPath(sessionId));
      await this.removeSessionOrganization(sessionId, assertCleanupOwned);
    } finally {
      await targetLock?.release();
      await lock.release();
      await targetWriter?.release();
    }
  }

  /**
   * Unarchiving surfaces this session in the active picker again, so if its
   * stored title is already held by an active session — reachable when a
   * session was branched to a duplicate name while this one sat archived,
   * outside the uniqueness scan — give it the next free suffix before the
   * move so the two don't read as one entry. A collision-free title is left
   * untouched.
   */
  private async retitleIfCollidesWithActive(
    sessionId: string,
    archivedFilePath: string,
    assertArchiveLockHeld: () => void,
  ): Promise<void> {
    // The archived row can be named only by its sidecar after a transcript
    // rebuild; the collision check must see that name too, or unarchiving
    // leaves two rows reading the same.
    const currentTitle =
      this.readSessionTitleInfoWithSidecar(
        sessionId,
        archivedFilePath,
        'archived',
      ).title ??
      (await this.readSessionDisplayNameFromFile(archivedFilePath).catch(
        () => undefined,
      ));
    if (!currentTitle) return;
    const normalizedTitle = currentTitle.toLowerCase().trim();
    const activeTitles = new Set(
      (
        await this.findSessionTitlesByPrefixInState(normalizedTitle, 'active')
      ).map((title) => title.toLowerCase().trim()),
    );
    if (!activeTitles.has(normalizedTitle)) return;
    const baseName = normalizeDerivedBranchTitle(currentTitle) ?? currentTitle;
    const uniqueTitle = await computeUniqueBranchTitle(baseName, this);
    await this.renameSessionInternal(
      sessionId,
      uniqueTitle,
      'auto',
      'archived',
      undefined,
      assertArchiveLockHeld,
    );
  }

  async unarchiveSessions(
    sessionIds: string[],
    options: UnarchiveSessionsOptions = {},
  ): Promise<UnarchiveSessionsResult> {
    const unarchived: string[] = [];
    const alreadyActive: string[] = [];
    const resolvedConflicts: string[] = [];
    const notFound: string[] = [];
    const errors: Array<{ sessionId: string; error: Error }> = [];

    for (const sessionId of [...new Set(sessionIds)]) {
      let lock:
        Awaited<ReturnType<typeof acquireSessionArchiveWriteLock>> | undefined;
      try {
        if (!SESSION_FILE_PATTERN.test(`${sessionId}.jsonl`)) {
          notFound.push(sessionId);
          continue;
        }
        const activePath = this.getSessionFilePath(sessionId, 'active');
        lock = await this.acquireArchiveWriteLock(activePath);
        if (!lock) {
          notFound.push(sessionId);
          continue;
        }
        const snapshot =
          await this.resolveMaintainableSessionSnapshot(sessionId);
        const location = snapshot.location;
        if (location === undefined) {
          notFound.push(sessionId);
          continue;
        }
        if (location === 'active') {
          if (options.assertCleanupOwned) {
            await this.moveArchiveSidecars(sessionId, 'unarchive', () => {
              options.assertCanMutate?.();
              options.assertCleanupOwned?.();
            });
          }
          alreadyActive.push(sessionId);
          continue;
        }
        if (location === 'conflict') {
          if (!options.resolveConflicts) {
            throw new Error(`Session archive conflict: ${sessionId}`);
          }
          const archived = snapshot.identities.find(
            (identity) => identity.state === 'archived',
          )!;
          await options.assertStorageUnchanged?.();
          options.assertCanMutate?.();
          this.assertMaintainableSessionUnchanged(sessionId, snapshot);
          lock.assertHeld();
          advanceSessionArchiveGeneration(activePath);
          this.removeFileIfExists(archived.filePath);
          this.transcriptReader.invalidateLastUserPromptAt(sessionId);
          try {
            options.assertCleanupOwned?.();
            await moveSessionPrSidecar(
              this.getPrSessionPathForState(sessionId, 'archived'),
              this.getPrSessionPathForState(sessionId, 'active'),
              options.assertCleanupOwned,
            );
          } catch (sidecarError) {
            if (sidecarError instanceof SessionWriterError) {
              throw sidecarError;
            }
            options.assertCleanupOwned?.();
            this.warn(
              `unarchiveSessions: failed to merge archived pr sidecar for ${sessionId}: ${sidecarError}`,
            );
          }
          try {
            options.assertCleanupOwned?.();
            await this.reconcileGoalSidecarOnConflict(sessionId, 'archived');
          } catch (sidecarError) {
            options.assertCleanupOwned?.();
            this.warn(
              `unarchiveSessions: failed to reconcile archived goal sidecar for ${sessionId}: ${sidecarError}`,
            );
          }
          options.assertCleanupOwned?.();
          this.removeFileIfExists(
            this.getWorktreeSessionPathForState(sessionId, 'archived'),
          );
          options.assertCleanupOwned?.();
          this.removeFileIfExists(
            this.getPromptLedgerPathForState(sessionId, 'archived'),
          );
          try {
            options.assertCleanupOwned?.();
            this.reconcileSidecarsOnConflict(sessionId, 'active', 'archived');
          } catch (titleSidecarError) {
            options.assertCleanupOwned?.();
            this.warn(
              `unarchiveSessions: failed to reconcile title sidecar for ${sessionId}: ${titleSidecarError}`,
            );
          }
          try {
            options.assertCleanupOwned?.();
            this.reconcileBranchSidecarOnConflict(
              sessionId,
              'active',
              'archived',
            );
          } catch (branchSidecarError) {
            options.assertCleanupOwned?.();
            this.warn(
              `unarchiveSessions: failed to reconcile branch sidecar for ${sessionId}: ${branchSidecarError}`,
            );
          }
          unarchived.push(sessionId);
          resolvedConflicts.push(sessionId);
          continue;
        }

        const sourcePath = this.getSessionFilePath(sessionId, 'archived');
        const targetPath = this.getSessionFilePath(sessionId, 'active');
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        await options.assertStorageUnchanged?.();
        options.assertCanMutate?.();
        this.assertMaintainableSessionUnchanged(sessionId, snapshot);
        await this.retitleIfCollidesWithActive(
          sessionId,
          sourcePath,
          lock.assertHeld,
        );
        lock.assertHeld();
        advanceSessionArchiveGeneration(activePath);
        try {
          fs.renameSync(sourcePath, targetPath);
          this.transcriptReader.invalidateLastUserPromptAt(sessionId);
        } catch (error) {
          throw this.sessionFileMoveError('unarchive', error);
        }
        await this.moveArchiveSidecars(
          sessionId,
          'unarchive',
          options.assertCleanupOwned,
        );
        unarchived.push(sessionId);
      } catch (error) {
        if (
          error instanceof SessionStorageEntryError &&
          error.reason === 'foreign_project'
        ) {
          notFound.push(sessionId);
          continue;
        }
        errors.push({
          sessionId,
          error: error instanceof Error ? error : new Error(String(error)),
        });
      } finally {
        await lock?.release();
      }
    }

    return {
      unarchived,
      alreadyActive,
      resolvedConflicts,
      notFound,
      errors,
    };
  }

  /**
   * Removes multiple sessions in one call.
   *
   * Each session is processed independently — a failure on one does not
   * abort the rest. Sessions that don't exist (or belong to a different
   * project) are reported in {@link notFound}; thrown filesystem
   * errors are surfaced per-id in {@link errors} so callers can decide
   * whether to retry.
   *
   * @param sessionIds IDs to remove. Duplicates are de-duplicated.
   * @returns Per-id outcomes: which were removed, which were not found,
   *   and which threw an error.
   */
  async removeSessions(sessionIds: string[]): Promise<RemoveSessionsResult> {
    const removed: string[] = [];
    const notFound: string[] = [];
    const errors: Array<{ sessionId: string; error: Error }> = [];

    const uniqueSessionIds = [...new Set(sessionIds)];
    const results = await Promise.allSettled(
      uniqueSessionIds.map((sessionId) => this.removeSessionFiles(sessionId)),
    );

    for (let i = 0; i < results.length; i++) {
      const sessionId = uniqueSessionIds[i];
      if (sessionId === undefined) continue;

      const result = results[i];
      if (result.status === 'fulfilled') {
        if (result.value) {
          removed.push(sessionId);
        } else {
          notFound.push(sessionId);
        }
      } else {
        errors.push({ sessionId, error: result.reason as Error });
      }
    }

    await this.removeSessionOrganizations(removed);

    return { removed, notFound, errors };
  }

  /**
   * Renames a session by appending a custom_title system record to its JSONL file.
   *
   * @param sessionId The session ID to rename
   * @param title The new custom title
   * @param titleSource Where the title came from. Defaults to `'manual'` so
   *   existing callers are unchanged — pass `'auto'` only for titles produced
   *   by the auto-title generator.
   * @param archiveState Which session store to rename. Defaults to active.
   * @returns true if renamed successfully, false if session not found
   */
  async renameSession(
    sessionId: string,
    title: string,
    titleSource: TitleSource = 'manual',
    archiveState: SessionArchiveState = 'active',
  ): Promise<boolean> {
    return this.renameSessionWithArchiveLock(
      sessionId,
      title,
      titleSource,
      archiveState,
    );
  }

  async renameSessionForLifecycle(
    sessionId: string,
    title: string,
    titleSource: TitleSource,
    expectedLocation: SessionArchiveState,
    options: {
      assertStorageUnchanged?: () => void | Promise<void>;
      assertCanMutate?: () => void;
    } = {},
  ): Promise<boolean> {
    return this.renameSessionWithArchiveLock(
      sessionId,
      title,
      titleSource,
      expectedLocation,
      options,
    );
  }

  private async renameSessionWithArchiveLock(
    sessionId: string,
    title: string,
    titleSource: TitleSource,
    archiveState: SessionArchiveState,
    lifecycleOptions?: {
      assertStorageUnchanged?: () => void | Promise<void>;
      assertCanMutate?: () => void;
    },
  ): Promise<boolean> {
    if (!SESSION_FILE_PATTERN.test(`${sessionId}.jsonl`)) return false;
    const activePath = this.getSessionFilePath(sessionId, 'active');
    const lock = await this.acquireArchiveWriteLock(activePath);
    if (!lock) return false;
    try {
      return await this.renameSessionInternal(
        sessionId,
        title,
        titleSource,
        archiveState,
        lifecycleOptions,
        lock.assertHeld,
      );
    } finally {
      await lock.release();
    }
  }

  private async renameSessionInternal(
    sessionId: string,
    title: string,
    titleSource: TitleSource,
    archiveState: SessionArchiveState,
    lifecycleOptions?: {
      assertStorageUnchanged?: () => void | Promise<void>;
      assertCanMutate?: () => void;
    },
    assertArchiveLockHeld?: () => void,
  ): Promise<boolean> {
    if (!SESSION_FILE_PATTERN.test(`${sessionId}.jsonl`)) {
      return false;
    }
    const physicalSnapshot = lifecycleOptions
      ? await this.resolveMaintainableSessionSnapshot(sessionId)
      : undefined;
    if (physicalSnapshot && physicalSnapshot.location === undefined) {
      return false;
    }
    if (
      physicalSnapshot &&
      (physicalSnapshot.location !== archiveState ||
        physicalSnapshot.identities.length !== 1)
    ) {
      throw new SessionTranscriptChangedError();
    }
    const filePath =
      physicalSnapshot?.identities[0]?.filePath ??
      this.getSessionFilePath(sessionId, archiveState);

    try {
      // Verify the file exists and belongs to this project
      const records = await jsonl.readLines<ChatRecord>(filePath, 1);
      if (records.length === 0) {
        return false;
      }

      if (
        !(await this.sessionBelongsToCurrentProject(sessionId, records[0].cwd))
      ) {
        return false;
      }

      // An owner record alone refuses too: a Managed create that stops before
      // its header leaves one, and the next Managed open completes that
      // create only while the transcript holds nothing but owner records.
      if (isManagedExecutionTranscriptSync(filePath)) {
        throw new SessionExecutionEngineError(
          sessionId,
          'belongs to managed, rename must go through its session authority',
        );
      }

      // Read the last record's UUID so the custom_title record is properly
      // chained into the parent history.  reconstructHistory() walks from the
      // tail record upward via parentUuid; a null parentUuid would sever the
      // chain and cause the session to appear empty on next load.
      const lastUuid = this.readLastRecordUuid(filePath);

      // Append a custom_title system record. `renameSession` is the
      // fallback path when no live recording service is attached (e.g., from
      // Web Shell or the VS Code extension). Callers pass `titleSource='auto'`
      // only when the title came from the auto-generator; defaults to
      // 'manual' for explicit user renames.
      const titleRecord: ChatRecord = {
        uuid: randomUUID(),
        parentUuid: lastUuid,
        sessionId,
        timestamp: new Date().toISOString(),
        type: 'system',
        subtype: 'custom_title',
        cwd: records[0].cwd,
        version: records[0].version,
        systemPayload: { customTitle: title, titleSource },
      };
      await lifecycleOptions?.assertStorageUnchanged?.();
      lifecycleOptions?.assertCanMutate?.();
      assertArchiveLockHeld?.();
      if (physicalSnapshot) {
        this.assertMaintainableSessionUnchanged(sessionId, physicalSnapshot);
      }
      jsonl.writeLineSync(filePath, titleRecord);
      // This fallback path has no live recording service to mirror the write
      // into the list-label sidecar, so persist it here as well.
      writeSessionTitleSidecar(
        sessionTitleSidecarPath(path.dirname(filePath), sessionId),
        title,
        titleSource,
      );
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return false;
      }
      throw error;
    }
  }

  /**
   * Forks a session to a new sessionId.
   *
   * Reads the source JSONL into memory, reconstructs the active record chain,
   * rewrites every record's `sessionId` to `newSessionId`, stamps `cwd` to this
   * service's project root, rebuilds the `parentUuid` chain so the fork is a
   * linear continuation, stamps `forkedFrom: { sessionId, messageUuid }` on
   * every copied record for audit, and writes the result to `<newId>.jsonl`.
   *
   * Mirrors Claude Code's `/branch` storage model: full in-memory copy + per-
   * message forkedFrom (see claude-code/src/commands/branch/branch.ts).
   *
   * The source file is not modified.
   *
   * @throws If source does not exist, source is empty, source belongs to a
   *   different project, or the target file already exists.
   * @remarks Only checks active source sessions. Use `getSessionLocation()` or
   * `sessionExistsInAnyState()` for archive-aware lookups.
   */
  async forkSession(
    sourceSessionId: string,
    newSessionId: string,
    options: ForkSessionOptions = {},
  ): Promise<{ filePath: string; copiedCount: number }> {
    if (!SESSION_FILE_PATTERN.test(`${sourceSessionId}.jsonl`)) {
      throw new Error(`Invalid source sessionId: ${sourceSessionId}`);
    }
    if (!SESSION_FILE_PATTERN.test(`${newSessionId}.jsonl`)) {
      throw new Error(`Invalid new sessionId: ${newSessionId}`);
    }

    const chatsDir = this.getChatsDir();
    const sourcePath = path.join(chatsDir, `${sourceSessionId}.jsonl`);
    const targetPath = path.join(chatsDir, `${newSessionId}.jsonl`);

    if (isManagedExecutionTranscriptSync(sourcePath)) {
      throw new SessionExecutionEngineError(
        sourceSessionId,
        'belongs to managed, cannot fork with the legacy session service',
      );
    }

    // Read + parse the full source transcript.
    const records = await jsonl.read<ChatRecord>(sourcePath);
    if (records.length === 0) {
      throw new SessionForkSourceUnavailableError(sourceSessionId);
    }

    if (
      !(await this.sessionBelongsToCurrentProject(
        sourceSessionId,
        records[0].cwd,
      ))
    ) {
      throw new Error(
        `Source session does not belong to current project: ${sourceSessionId}`,
      );
    }

    const { messages: currentActiveMessages } =
      this.reconstructHistory(records);
    let boundedRecords = records;
    let activeMessages = currentActiveMessages;
    if (options.atRecordId !== undefined) {
      const point = resolveBranchPoints(currentActiveMessages).get(
        options.atRecordId,
      );
      if (!point) throw new BranchPointInvalidError(options.atRecordId);
      // The active chain merges duplicate uuids first-wins, so a checkpoint
      // line repeated by a crash-retry still resolves above. Bound the raw
      // prefix at the first occurrence: that is where the logical checkpoint
      // committed, and anything written after it must not leak into the fork.
      const matchingIndex = records.findIndex(
        (record) => record.uuid === options.atRecordId,
      );
      if (matchingIndex < 0) {
        throw new BranchPointInvalidError(options.atRecordId);
      }
      boundedRecords = records.slice(0, matchingIndex + 1);
      activeMessages = this.reconstructHistory(boundedRecords, {
        leafUuid: options.atRecordId,
      }).messages;
      if (activeMessages.at(-1)?.uuid !== options.atRecordId) {
        throw new BranchPointInvalidError(options.atRecordId);
      }
    }

    // Copy only the selected active branch. Rewind leaves old records in the
    // JSONL as abandoned parentUuid branches; copying raw records would
    // resurrect them. The raw input is physically bounded first so side
    // artifacts after a historical checkpoint cannot leak into the fork.
    const preFilterRecords = includeActiveSideArtifactRecords(
      boundedRecords,
      activeMessages,
    );
    const sourceRecords = preFilterRecords.filter(
      // A fork is a fresh top-level session with its own creation metadata.
      // Inheriting either record would falsely attribute the fork to the
      // source session's parent or creator.
      (record) =>
        !(
          record.type === 'system' &&
          (record.subtype === 'session_sources_snapshot' ||
            record.subtype === 'parent_session' ||
            record.subtype === 'session_source' ||
            record.subtype === 'turn_result' ||
            (options.source && record.subtype === 'custom_title'))
        ),
    );
    if (sourceRecords.length === 0) {
      throw new SessionForkSourceUnavailableError(sourceSessionId);
    }

    // Rebuild the parentUuid chain in active-history order so the fork is a
    // clean linear descendant. `forkedFrom` captures the origin of each
    // message.
    const sourceRecord: ChatRecord | undefined = options.source
      ? {
          uuid: randomUUID(),
          parentUuid: null,
          sessionId: newSessionId,
          timestamp: new Date().toISOString(),
          type: 'system',
          subtype: 'session_source',
          cwd: this.projectRoot,
          version: records[0].version,
          systemPayload: {
            sourceType: options.source.sourceType,
            ...(options.source.sourceId !== undefined
              ? { sourceId: options.source.sourceId }
              : {}),
          },
        }
      : undefined;
    let prevUuid: string | null = sourceRecord?.uuid ?? null;
    const remappedArtifactIds = new Map<string, string>();
    const retainedUuids = new Set(sourceRecords.map((record) => record.uuid));
    // Map filtered record UUIDs to their nearest retained predecessor so
    // checkpoint boundaries that pointed at a filtered creation/title record
    // are remapped rather than widened to the whole chain.
    const nearestRetainedPredecessor = new Map<string, string | null>();
    {
      let lastRetained: string | null = null;
      for (const record of preFilterRecords) {
        if (retainedUuids.has(record.uuid) && !isForkSideRecord(record)) {
          lastRetained = record.uuid;
        } else {
          nearestRetainedPredecessor.set(record.uuid, lastRetained);
        }
      }
    }
    const forked: ChatRecord[] = [
      ...(sourceRecord ? [sourceRecord] : []),
      ...sourceRecords.map((record) => {
        const isSideRecord = isForkSideRecord(record);
        let systemPayload = remapSystemPayloadForFork(
          record,
          sourceSessionId,
          newSessionId,
          remappedArtifactIds,
        );
        if (record.subtype === 'branch_checkpoint') {
          const checkpoint = parseBranchCheckpointPayload(systemPayload);
          if (checkpoint) {
            let boundary = checkpoint.startExclusiveRecordUuid;
            if (boundary !== null && !retainedUuids.has(boundary)) {
              boundary = nearestRetainedPredecessor.get(boundary) ?? null;
            }
            systemPayload = {
              ...checkpoint,
              startExclusiveRecordUuid: boundary,
            };
          }
        }
        const next: ChatRecord = {
          ...record,
          sessionId: newSessionId,
          cwd: this.projectRoot,
          systemPayload,
          // Keep record identities in the fork's session namespace.
          ...(typeof record.promptId === 'string'
            ? {
                promptId: remapForkPromptId(
                  record.promptId,
                  sourceSessionId,
                  newSessionId,
                ),
              }
            : {}),
          parentUuid:
            isSideRecord &&
            record.parentUuid !== null &&
            retainedUuids.has(record.parentUuid)
              ? record.parentUuid
              : prevUuid,
          forkedFrom: {
            sessionId: sourceSessionId,
            messageUuid: record.uuid,
          },
        };
        // Forks do not carry the source session's deleted background work.
        for (const field of TELEMETRY_DELETION_FIELDS) delete next[field];
        if (!isSideRecord) {
          prevUuid = record.uuid;
        }
        return next;
      }),
    ];

    // File-history snapshots are side-channel system records used by /rewind.
    // They may not sit on the active message leaf copied above, and copied
    // records may still point at the source session's prompt ids. Remap and
    // top up snapshots explicitly so /branch sessions expose /rewind/snapshots
    // immediately after they become live.
    const sourceSession =
      options.atRecordId === undefined
        ? await this.loadSession(sourceSessionId)
        : undefined;
    const existingSnapshotPromptIds =
      collectFileHistorySnapshotPromptIds(forked);
    const remappedSnapshots = sourceSession?.fileHistorySnapshots
      ?.map((snapshot) =>
        remapSnapshotPromptId(snapshot, sourceSessionId, newSessionId),
      )
      .filter((snapshot) => !existingSnapshotPromptIds.has(snapshot.promptId));
    if (remappedSnapshots?.length) {
      const snapshotRecord: ChatRecord = {
        uuid: randomUUID(),
        parentUuid: prevUuid,
        sessionId: newSessionId,
        type: 'system',
        subtype: 'file_history_snapshot',
        timestamp: new Date().toISOString(),
        cwd: this.projectRoot,
        version: records[0].version,
        systemPayload: {
          snapshots: remappedSnapshots.map(serializeSnapshot),
        },
      };
      forked.push(snapshotRecord);
      prevUuid = snapshotRecord.uuid;
    }

    if (options.title !== undefined) {
      const titleRecord: ChatRecord = {
        uuid: randomUUID(),
        parentUuid: prevUuid,
        sessionId: newSessionId,
        type: 'system',
        subtype: 'custom_title',
        timestamp: new Date().toISOString(),
        cwd: this.projectRoot,
        version: records[0].version,
        systemPayload: {
          customTitle: options.title,
          titleSource: 'manual',
        },
      };
      forked.push(titleRecord);
      prevUuid = titleRecord.uuid;
    }

    const validateTargetBranchPoint = () => {
      if (options.atRecordId === undefined) return;
      const targetActive = this.reconstructHistory(forked).messages;
      if (!resolveBranchPoints(targetActive).has(options.atRecordId)) {
        throw new BranchPointInvalidError(options.atRecordId);
      }
    };
    validateTargetBranchPoint();

    const body = forked.map((r) => JSON.stringify(r)).join('\n') + '\n';
    const operationId = randomUUID();
    const artifactSnapshots =
      rebuildSessionArtifactSnapshot(forked, newSessionId)?.artifacts ?? [];
    const stagedTranscriptPath = path.join(
      chatsDir,
      `.${newSessionId}.${operationId}.tmp`,
    );
    const backupRoot = path.join(Storage.getGlobalQwenDir(), FILE_HISTORY_DIR);
    const stagedBackupPath = path.join(
      backupRoot,
      `.${newSessionId}.${operationId}.tmp`,
    );
    const targetBackupPath = path.join(backupRoot, newSessionId);
    const backupNames = collectReferencedFileHistoryBackupNames(forked);

    await Promise.all([
      fs.promises.mkdir(chatsDir, { recursive: true }),
      fs.promises.mkdir(backupRoot, { recursive: true, mode: 0o700 }),
    ]);

    let backupPublished = false;
    let committed = false;
    try {
      if (
        (await pathExists(targetPath)) ||
        (await pathExists(targetBackupPath))
      ) {
        throw new Error(`Target session already exists: ${newSessionId}`);
      }

      const stagedHandle = await fs.promises.open(
        stagedTranscriptPath,
        'wx',
        0o600,
      );
      try {
        await stagedHandle.writeFile(body, { encoding: 'utf8' });
        await stagedHandle.sync();
      } finally {
        await stagedHandle.close();
      }

      if (backupNames.size > 0) {
        const copiedBackupNames = await copyFileHistoryBackupsToStaging(
          sourceSessionId,
          stagedBackupPath,
          backupNames,
          (name) => {
            this.warn(
              `branch ${newSessionId} omitted missing file-history backup ${name}; rewind data for that snapshot is unavailable`,
            );
          },
        );
        if (copiedBackupNames.size > 0) {
          if (await pathExists(targetBackupPath)) {
            throw new Error(`Target session already exists: ${newSessionId}`);
          }
          await fs.promises.rename(stagedBackupPath, targetBackupPath);
          backupPublished = true;
        }
      }

      for (const artifact of artifactSnapshots) {
        try {
          await retainArtifactSnapshot(
            artifact,
            this.storage.getRuntimeBaseDir(),
            newSessionId,
            operationId,
          );
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          this.warn(
            `branch ${newSessionId} retained saved webpage record ${artifact.id} with missing snapshot storage; its content may be unavailable`,
          );
        }
      }
      try {
        await fs.promises.link(stagedTranscriptPath, targetPath);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') {
          throw new Error(`Target session already exists: ${newSessionId}`);
        }
        if (await pathExists(targetPath)) {
          throw new Error(`Target session already exists: ${newSessionId}`);
        }
        await fs.promises.rename(stagedTranscriptPath, targetPath);
      }
      committed = true;
      if (options.title !== undefined) {
        if (
          !writeSessionTitleSidecar(
            sessionTitleSidecarPath(chatsDir, newSessionId),
            options.title,
            'manual',
          )
        ) {
          this.warn(
            `branch committed session=${newSessionId} but its title sidecar could not be written`,
          );
        }
      } else {
        // A fork copies only the source's surviving records. When the source
        // lost its head, its label lives in the sidecar alone; carrying it
        // keeps the branch named like the session it came from.
        const sourceTitle = readSessionTitleSidecar(
          sessionTitleSidecarPath(chatsDir, sourceSessionId),
        );
        if (
          sourceTitle &&
          !writeSessionTitleSidecar(
            sessionTitleSidecarPath(chatsDir, newSessionId),
            sourceTitle.displayName,
            sourceTitle.source,
          )
        ) {
          this.warn(
            `branch committed session=${newSessionId} but its title sidecar could not be copied from ${sourceSessionId}`,
          );
        }
      }
      try {
        await fsyncDirectoryBestEffort(chatsDir);
      } catch (error) {
        this.warn(
          `branch committed session=${newSessionId} but final durability confirmation failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } finally {
      const cleanupFailures: string[] = [];
      if (!committed) {
        for (const artifact of artifactSnapshots) {
          await deleteArtifactSnapshot(
            artifact,
            this.storage.getRuntimeBaseDir(),
            newSessionId,
            operationId,
          );
        }
      }
      await fs.promises.unlink(stagedTranscriptPath).catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          cleanupFailures.push(`transcript staging: ${String(error)}`);
        }
      });
      await fs.promises
        .rm(stagedBackupPath, { recursive: true, force: true })
        .catch((error) => {
          cleanupFailures.push(`backup staging: ${String(error)}`);
        });
      if (!committed && backupPublished) {
        await fs.promises
          .rm(targetBackupPath, {
            recursive: true,
            force: true,
          })
          .catch((error) => {
            cleanupFailures.push(`published backup: ${String(error)}`);
          });
      }
      if (cleanupFailures.length > 0) {
        this.warn(
          `branch cleanup incomplete session=${newSessionId}: ${cleanupFailures.join('; ')}`,
        );
      }
    }

    return { filePath: targetPath, copiedCount: forked.length };
  }

  /**
   * Gets the custom title for a session by reading from its JSONL file.
   *
   * @param sessionId The session ID to look up
   * @returns The custom title, or undefined if none set
   * @remarks Only checks active sessions. Use `getSessionLocation()` or
   * `sessionExistsInAnyState()` for archive-aware lookups.
   */
  getSessionTitle(sessionId: string): string | undefined {
    if (!SESSION_FILE_PATTERN.test(`${sessionId}.jsonl`)) {
      return undefined;
    }
    const chatsDir = this.getChatsDir();
    const filePath = path.join(chatsDir, `${sessionId}.jsonl`);
    const fromTranscript = this.readSessionTitleFromFile(filePath);
    if (fromTranscript) return fromTranscript;
    const sidecar = this.readSessionTitleSidecarForSession(sessionId, 'active');
    return sidecar && sidecar.source !== 'prompt'
      ? sidecar.displayName
      : undefined;
  }

  private async readSessionDisplayNameOutcome(
    filePath: string,
    titleInfo = this.readSessionTitleInfoFromFile(filePath),
  ): Promise<
    | { status: 'name'; name: string }
    | { status: 'no-name' }
    | { status: 'not-member' }
  > {
    const records = await jsonl.readLines<ChatRecord>(
      filePath,
      titleInfo.title ? 1 : MAX_PROMPT_SCAN_LINES,
    );
    if (records.length === 0) return { status: 'no-name' };
    if (
      !(await this.sessionBelongsToCurrentProject(
        records[0].sessionId,
        records[0].cwd,
      ))
    ) {
      return { status: 'not-member' };
    }
    const name =
      titleInfo.title ||
      this.extractFirstPromptFromRecords(records) ||
      undefined;
    return name ? { status: 'name', name } : { status: 'no-name' };
  }

  private async readSessionDisplayNameFromFile(
    filePath: string,
    titleInfo = this.readSessionTitleInfoFromFile(filePath),
  ): Promise<string | undefined> {
    const outcome = await this.readSessionDisplayNameOutcome(
      filePath,
      titleInfo,
    );
    return outcome.status === 'name' ? outcome.name : undefined;
  }

  async getSessionDisplayName(sessionId: string): Promise<string | undefined> {
    if (!SESSION_FILE_PATTERN.test(`${sessionId}.jsonl`)) return undefined;
    const filePath = path.join(this.getChatsDir(), `${sessionId}.jsonl`);
    let outcome:
      | { status: 'name'; name: string }
      | { status: 'no-name' }
      | { status: 'not-member' }
      | { status: 'error' };
    try {
      outcome = await this.readSessionDisplayNameOutcome(filePath);
    } catch {
      // A read error is exactly what the sidecar covers; a membership refusal
      // is not, and it must not be turned into another project's text.
      outcome = { status: 'error' };
    }
    if (outcome.status === 'not-member') return undefined;
    if (outcome.status === 'name') return outcome.name;
    return this.readSessionTitleSidecarForSession(sessionId, 'active')
      ?.displayName;
  }

  /**
   * Finds sessions by custom title.
   * Returns all matching sessions ordered by most recent first.
   *
   * @param title The custom title to search for (case-insensitive exact match)
   * @returns Array of matching session list items
   * @remarks Only searches active sessions. Archived title search is not
   * supported.
   */
  async findSessionsByTitle(title: string): Promise<SessionListItem[]> {
    const normalizedTitle = title.toLowerCase().trim();
    const matches: SessionListItem[] = [];
    const chatsDir = this.getChatsDir();

    // Scan all session files directly rather than paging through
    // listSessions(): title filtering happens after a page is assembled, so a
    // page cap would drop matches that live beyond it.
    let fileNames: string[];
    try {
      fileNames = fs.readdirSync(chatsDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return matches;
      }
      throw error;
    }

    const files: Array<{ name: string; mtime: number }> = [];
    for (const name of fileNames) {
      if (!SESSION_FILE_PATTERN.test(name)) continue;
      const filePath = path.join(chatsDir, name);
      try {
        const stats = fs.statSync(filePath);
        files.push({ name, mtime: stats.mtimeMs });
      } catch {
        continue;
      }
    }

    // Sort most-recent first, with filename as a stable tie-breaker so runs
    // are deterministic even when multiple files share an mtime.
    files.sort((a, b) => b.mtime - a.mtime || a.name.localeCompare(b.name));

    // Pool the tail-read buffer across files; the title scan in the loop
    // body is otherwise the dominant alloc cost when many candidates exist.
    const tailBuffer = Buffer.alloc(LITE_READ_BUF_SIZE);

    let filesProcessed = 0;
    for (const file of files) {
      if (filesProcessed >= MAX_FILES_TO_PROCESS) break;
      filesProcessed++;

      const filePath = path.join(chatsDir, file.name);

      // Cheap check first: tail-read the title and skip non-matches before
      // doing the full hydration work (first-record read, project filter,
      // prompt extraction). A name that only the sidecar carries still matches
      // here, so the picker's `--resume "<name>"` can find what the list row
      // displays.
      const titleInfo = this.readSessionTitleInfoWithSidecar(
        file.name.slice(0, -'.jsonl'.length),
        filePath,
        'active',
        tailBuffer,
      );
      if (titleInfo.title?.toLowerCase().trim() !== normalizedTitle) continue;

      const records = await jsonl.readLines<ChatRecord>(
        filePath,
        MAX_PROMPT_SCAN_LINES,
      );
      if (records.length === 0) continue;
      const firstRecord = records[0];

      if (
        !(await this.sessionBelongsToCurrentProject(
          firstRecord.sessionId,
          firstRecord.cwd,
        ))
      ) {
        continue;
      }

      const prompt = this.extractFirstPromptFromRecords(records);

      matches.push({
        sessionId: firstRecord.sessionId,
        cwd: firstRecord.cwd,
        startTime: firstRecord.timestamp,
        mtime: file.mtime,
        prompt,
        gitBranch: firstRecord.gitBranch,
        filePath,
        // messageCount intentionally omitted; see SessionListItem for
        // the rationale and `countSessionMessages` for on-demand use.
        customTitle: titleInfo.title,
        titleSource: titleInfo.source,
      });
    }

    return matches;
  }

  /**
   * Returns the picker display names in this project that start with `prefix`
   * (case-insensitive). Scans both the active and archived chats
   * directories — an archived session's display name must still be counted
   * as taken, or unarchiving it can surface a duplicate (#9990). Meant to
   * replace repeated `findSessionsByTitle()` probes when the caller needs to
   * pick the first free numeric suffix in memory.
   *
   * Matches the session picker by preferring `customTitle` and falling back
   * to the first prompt. Each untitled candidate performs one head read
   * bounded by `MAX_PROMPT_SCAN_LINES`; other metadata stays unhydrated.
   *
   * @param prefix Case-insensitive title prefix to match.
   */
  async findSessionTitlesByPrefix(prefix: string): Promise<string[]> {
    const normalizedPrefix = prefix.toLowerCase().trim();
    const [active, archived] = await Promise.all([
      this.findSessionTitlesByPrefixInState(normalizedPrefix, 'active'),
      this.findSessionTitlesByPrefixInState(normalizedPrefix, 'archived'),
    ]);
    // A session file can exist in both `chats/` and `chats/archive/` at once
    // (the 'conflict' location `unarchiveSessions`/`archiveSessions` know how
    // to resolve, reachable via an interrupted move); when it does, both
    // scans read the same file and its title would otherwise appear twice.
    return [...new Set([...active, ...archived])];
  }

  private async findSessionTitlesByPrefixInState(
    normalizedPrefix: string,
    archiveState: SessionArchiveState,
  ): Promise<string[]> {
    const titles: string[] = [];
    const chatsDir = this.getChatsDirForState(archiveState);

    let fileNames: string[];
    try {
      fileNames = fs.readdirSync(chatsDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return titles;
      }
      throw error;
    }

    let filesProcessed = 0;
    for (const name of fileNames) {
      if (!SESSION_FILE_PATTERN.test(name)) continue;
      if (filesProcessed >= MAX_FILES_TO_PROCESS) break;
      filesProcessed++;

      const filePath = path.join(chatsDir, name);
      const titleInfo = this.readSessionTitleInfoWithSidecar(
        name.slice(0, -'.jsonl'.length),
        filePath,
        archiveState,
      );
      if (
        titleInfo.title &&
        !titleInfo.title.toLowerCase().trim().startsWith(normalizedPrefix)
      ) {
        continue;
      }

      try {
        const outcome = await this.readSessionDisplayNameOutcome(
          filePath,
          titleInfo,
        );
        // A sidecar-only name still has to belong to this project; the
        // transcript's own refusal is the membership signal.
        if (outcome.status === 'not-member') continue;
        const displayName =
          titleInfo.title ??
          (outcome.status === 'name' ? outcome.name : undefined);
        if (!displayName) continue;
        if (!displayName.toLowerCase().trim().startsWith(normalizedPrefix)) {
          continue;
        }
        titles.push(displayName);
      } catch {
        continue;
      }
    }

    return titles;
  }

  /**
   * Loads the most recent session for the current project.
   * Combines listSessions and loadSession for convenience.
   *
   * @returns Session data for resumption, or undefined if no sessions exist
   */
  async loadLastSession(
    options: Pick<ListSessionsOptions, 'excludeSourceTypes'> = {},
  ): Promise<ResumedSessionData | undefined> {
    const result = await this.listSessions({ size: 1, ...options });
    if (result.items.length === 0) {
      return;
    }
    return this.loadSession(result.items[0].sessionId);
  }

  /**
   * Checks if a session exists by its session ID.
   *
   * @param sessionId The session ID to check
   * @returns true if session exists and belongs to current project
   * @remarks Only checks active sessions. Use `getSessionLocation()` or
   * `sessionExistsInAnyState()` for archive-aware lookups.
   */
  async sessionExists(
    sessionId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<boolean> {
    options.signal?.throwIfAborted();
    if (!SESSION_FILE_PATTERN.test(`${sessionId}.jsonl`)) {
      return false;
    }
    const chatsDir = this.getChatsDir();
    const filePath = path.join(chatsDir, `${sessionId}.jsonl`);

    try {
      const records = options.signal
        ? await jsonl.readLines<ChatRecord>(filePath, 1, options)
        : await jsonl.readLines<ChatRecord>(filePath, 1);
      options.signal?.throwIfAborted();
      if (records.length === 0) {
        return false;
      }
      const belongsToCurrentProject = await this.sessionBelongsToCurrentProject(
        sessionId,
        records[0].cwd,
        options.signal,
      );
      options.signal?.throwIfAborted();
      return belongsToCurrentProject;
    } catch {
      options.signal?.throwIfAborted();
      return false;
    }
  }

  async sessionExistsInAnyState(sessionId: string): Promise<boolean> {
    try {
      const location = await this.getSessionLocation(sessionId);
      return location !== undefined;
    } catch {
      return true;
    }
  }
}

function remapForkPromptId(
  promptId: string,
  sourceSessionId: string,
  newSessionId: string,
): string {
  const sourcePrefix = `${sourceSessionId}########`;
  if (!promptId.startsWith(sourcePrefix)) {
    return promptId;
  }
  return `${newSessionId}########${promptId.slice(sourcePrefix.length)}`;
}

function remapSnapshotPromptId(
  snapshot: FileHistorySnapshot,
  sourceSessionId: string,
  newSessionId: string,
): FileHistorySnapshot {
  return {
    ...snapshot,
    promptId: remapForkPromptId(
      snapshot.promptId,
      sourceSessionId,
      newSessionId,
    ),
  };
}

function remapFileHistorySnapshotPayload(
  payload: ChatRecord['systemPayload'],
  sourceSessionId: string,
  newSessionId: string,
): ChatRecord['systemPayload'] {
  const filePayload = payload as FileHistorySnapshotRecordPayload | undefined;
  if (!Array.isArray(filePayload?.snapshots)) return payload;

  try {
    const snapshots = deserializeSnapshots(filePayload.snapshots).map(
      (snapshot) =>
        serializeSnapshot(
          remapSnapshotPromptId(snapshot, sourceSessionId, newSessionId),
        ),
    );
    return { snapshots };
  } catch {
    return payload;
  }
}

function remapSystemPayloadForFork(
  record: ChatRecord,
  sourceSessionId: string,
  newSessionId: string,
  remappedArtifactIds: Map<string, string>,
): ChatRecord['systemPayload'] {
  if (record.type !== 'system') return record.systemPayload;
  if (record.subtype === 'chat_compression') {
    const payload = record.systemPayload as
      { promptIds?: Array<string | null> } | undefined;
    if (!Array.isArray(payload?.promptIds)) return record.systemPayload;
    return {
      ...(payload ?? {}),
      promptIds: payload.promptIds.map((promptId) =>
        typeof promptId === 'string'
          ? remapForkPromptId(promptId, sourceSessionId, newSessionId)
          : promptId,
      ),
    } as ChatRecord['systemPayload'];
  }
  if (record.subtype === 'file_history_snapshot') {
    return remapFileHistorySnapshotPayload(
      record.systemPayload,
      sourceSessionId,
      newSessionId,
    );
  }
  if (record.subtype === 'ui_telemetry') {
    let payload = record.systemPayload as
      | { uiEvent?: Record<string, unknown>; rootAgentPromptId?: string }
      | undefined;
    if (typeof payload?.rootAgentPromptId === 'string') {
      payload = {
        ...payload,
        rootAgentPromptId: remapForkPromptId(
          payload.rootAgentPromptId,
          sourceSessionId,
          newSessionId,
        ),
      };
    }
    if (isLifecycleUiTelemetryEvent(payload?.uiEvent)) {
      const event = payload!.uiEvent!;
      return {
        ...payload,
        uiEvent: {
          ...event,
          sessionId: newSessionId,
          ...(event['event.name'] === 'request_lifecycle' ||
          event['event.name'] === 'hook_lifecycle'
            ? {
                promptId:
                  typeof event['promptId'] === 'string' &&
                  event['promptId'].startsWith(`${sourceSessionId}#`)
                    ? `${newSessionId}${event['promptId'].slice(sourceSessionId.length)}`
                    : event['promptId'],
              }
            : {}),
        },
      } as unknown as ChatRecord['systemPayload'];
    }
    const promptId = payload?.uiEvent?.['prompt_id'];
    const sourcePrefix = `${sourceSessionId}#`;
    const remapEventPrompt =
      typeof promptId === 'string' && promptId.startsWith(sourcePrefix);
    const adjustment = payload?.uiEvent?.['tool_api_overlap_adjustment'] as
      { promptId?: unknown } | undefined;
    if (remapEventPrompt || typeof adjustment?.promptId === 'string') {
      return {
        ...(payload ?? {}),
        uiEvent: {
          ...payload?.uiEvent,
          ...(remapEventPrompt
            ? {
                prompt_id: `${newSessionId}${promptId.slice(sourceSessionId.length)}`,
              }
            : {}),
          ...(typeof adjustment?.promptId === 'string'
            ? {
                tool_api_overlap_adjustment: {
                  ...adjustment,
                  promptId: remapForkPromptId(
                    adjustment.promptId,
                    sourceSessionId,
                    newSessionId,
                  ),
                },
              }
            : {}),
        },
      } as unknown as ChatRecord['systemPayload'];
    }
    return payload as ChatRecord['systemPayload'];
  }
  if (
    record.subtype === 'session_artifact_event' ||
    record.subtype === 'session_artifact_snapshot'
  ) {
    return remapSessionArtifactPayloadForFork(
      record.systemPayload,
      sourceSessionId,
      newSessionId,
      remappedArtifactIds,
    ) as ChatRecord['systemPayload'];
  }
  return record.systemPayload;
}

/**
 * Side records hang beside the active tail without moving it: session
 * artifacts and Generated UI view state. A fork keeps their attachment.
 */
function isForkSideRecord(record: ChatRecord): boolean {
  return isSessionArtifactRecord(record) || isGeneratedUiStateRecord(record);
}

/**
 * Transcript size cap for the best-effort first-open artifact summary seed's
 * size gate: it declines to seed an oversized conversation-less transcript.
 * The library mutation read streams and strips non-artifact bodies under
 * `SESSION_TRANSCRIPT_MAX_INDEX_BYTES`, and the load funnel's own parse is not
 * bounded by this cap — the seed's size gate runs after that read.
 */
const MAX_TRANSCRIPT_READ_BYTES = 64 * 1024 * 1024;

/**
 * Artifacts can be registered before the first prompt; these valid
 * sessions have no conversation turns at all — every record is system
 * metadata (creation-time records such as session_source/session_model,
 * titles, artifact events, UI state). The gate states that property
 * instead of enumerating subtypes, so every creation-time record the
 * product writes before the first prompt keeps it true, today and later.
 * Shared by the library mutation guard and the load-time sidecar seed so
 * both accept the same transcript shape. Deliberately NOT
 * `!records.some(isTranscriptConversationRecord)`: that predicate counts
 * creation-time system metadata (e.g. session_source) as conversation
 * records and would re-break the daemon creation shape.
 */
function isSideRecordsOnlyTranscript(records: ChatRecord[]): boolean {
  return records.every((record) => record.type === 'system');
}

/**
 * The records fed to the artifact rebuild: a side-records-only journal
 * feeds the whole transcript, any other journal only its active-branch
 * side records. Shared by the load-time seed (both restore funnels) and
 * the library mutation guard so the composition cannot drift.
 */
function artifactRebuildRecords(
  records: ChatRecord[],
  messages: ChatRecord[],
): ChatRecord[] {
  return isSideRecordsOnlyTranscript(records)
    ? records
    : includeActiveSideArtifactRecords(records, messages);
}

function includeActiveSideArtifactRecords(
  records: ChatRecord[],
  activeRecords: ChatRecord[],
): ChatRecord[] {
  const activeByUuid = new Map(
    activeRecords.map((record) => [record.uuid, record]),
  );
  const activeUuids = activeRecords.map((record) => record.uuid);
  const artifactUuids = new Set([
    ...selectActiveSideArtifactRecordUuids(records, activeUuids),
    ...selectActiveGeneratedUiStateRecordUuids(records, activeUuids),
  ]);
  const selected: ChatRecord[] = [];
  for (const record of records) {
    const activeRecord = activeByUuid.get(record.uuid);
    if (activeRecord) {
      selected.push(activeRecord);
      activeByUuid.delete(record.uuid);
      continue;
    }
    if (artifactUuids.has(record.uuid)) selected.push(record);
  }
  return selected;
}

function collectFileHistorySnapshotPromptIds(
  records: ChatRecord[],
): Set<string> {
  const ids = new Set<string>();
  for (const record of records) {
    const payload = readFileHistorySnapshotPayload(record);
    if (!payload) continue;
    try {
      for (const snapshot of deserializeSnapshots(payload.snapshots)) {
        ids.add(snapshot.promptId);
      }
    } catch {
      // Malformed snapshot records are ignored the same way loadSession does.
    }
  }
  return ids;
}

function collectReferencedFileHistoryBackupNames(
  records: readonly ChatRecord[],
): Set<string> {
  const names = new Set<string>();
  for (const record of records) {
    const payload = readFileHistorySnapshotPayload(
      record as Pick<ChatRecord, 'type' | 'subtype' | 'systemPayload'>,
    );
    if (!payload) continue;
    for (const snapshot of payload.snapshots) {
      if (
        !snapshot ||
        typeof snapshot !== 'object' ||
        !snapshot.trackedFileBackups ||
        typeof snapshot.trackedFileBackups !== 'object'
      ) {
        continue;
      }
      for (const backup of [
        ...Object.values(snapshot.trackedFileBackups),
        ...Object.values(snapshot.diffAfterBackups ?? {}),
      ]) {
        if (
          backup &&
          backup.failed !== true &&
          typeof backup.backupFileName === 'string' &&
          backup.backupFileName.length > 0 &&
          backup.backupFileName !== '.' &&
          backup.backupFileName !== '..' &&
          path.basename(backup.backupFileName) === backup.backupFileName
        ) {
          names.add(backup.backupFileName);
        }
      }
    }
  }
  return names;
}

/**
 * Replays stored UI telemetry events to rebuild metrics when resuming a session.
 * Also restores the last prompt token count from the best available source.
 */
export function replayUiTelemetryFromConversation(
  conversation: ConversationRecord,
  sessionId?: string,
): ResumeTokenCounts | undefined {
  if (sessionId) {
    uiTelemetryService.resetSession(sessionId);
  } else {
    uiTelemetryService.reset();
  }

  for (const record of conversation.messages) {
    if (record.type !== 'system' || record.subtype !== 'ui_telemetry') {
      continue;
    }
    const payload = record.systemPayload as
      UiTelemetryRecordPayload | undefined;
    const uiEvent = payload?.uiEvent;
    if (uiEvent && !isLifecycleUiTelemetryEvent(uiEvent)) {
      uiTelemetryService.addReplayedEvent(uiEvent as UiEvent, sessionId);
    }
  }

  const resumeTokenCounts = getResumeTokenCounts(conversation);
  if (resumeTokenCounts !== undefined) {
    uiTelemetryService.setLastPromptTokenCount(
      resumeTokenCounts.promptTokenCount,
    );
  }
  return resumeTokenCounts;
}

export async function computeUniqueBranchTitle(
  baseName: string,
  sessionService: SessionService,
): Promise<string> {
  const maxSuffixLen = '(1234567890123)'.length;
  const trimmed = baseName
    .trim()
    .slice(0, SESSION_TITLE_MAX_LENGTH - maxSuffixLen);
  const taken = new Set(
    (await sessionService.findSessionTitlesByPrefix(`${trimmed}(`)).map((t) =>
      t.toLowerCase().trim(),
    ),
  );
  for (let n = 1; ; n++) {
    const candidate = `${trimmed}(${n})`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

export function normalizeDerivedBranchTitle(
  baseName: string,
): string | undefined {
  const normalized = baseName
    .trim()
    .replace(/\s*\(Branch(?:\s+\d+)?\)$/, '')
    .replace(/(\S)\(\d+\)$/, '$1')
    .trim();
  return normalized || undefined;
}

export const ARTIFACT_LIBRARY_MAX_RETAINED_ESTIMATE_BYTES = 128 * 1024 * 1024;

let artifactLibraryRetainedRecordsHookForTest:
  ((records: readonly ChatRecord[]) => void) | undefined;
let artifactLibraryMaxRetainedEstimateBytesForTest: number | undefined;

export function setArtifactLibraryRetainedRecordsHookForTest(
  hook: ((records: readonly ChatRecord[]) => void) | undefined,
): void {
  artifactLibraryRetainedRecordsHookForTest = hook;
}

export function setArtifactLibraryMaxRetainedEstimateBytesForTest(
  maxBytes: number | undefined,
): void {
  artifactLibraryMaxRetainedEstimateBytesForTest = maxBytes;
}

async function copyTranscriptWithCwd(
  sourcePath: string,
  destinationPath: string,
  cwd: string,
): Promise<void> {
  const source = await fs.promises.open(
    sourcePath,
    fs.constants.O_RDONLY |
      (process.platform === 'win32'
        ? 0
        : (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)),
  );
  try {
    const sourceStats = await source.stat();
    if (!sourceStats.isFile()) throw new SessionTranscriptChangedError();
    const first = await findFirstMaintainableRecord(source, sourcePath);
    if (!first) throw new SessionTranscriptIdentityUnavailableError();
    const written = await fs.promises.open(destinationPath, 'wx+', 0o600);
    try {
      const buffer = Buffer.allocUnsafe(64 * 1024);
      const copyRange = async (from: number, to: number) => {
        for (let position = from; position < to;) {
          const length = Math.min(to - position, buffer.length);
          const { bytesRead } = await source.read(buffer, 0, length, position);
          if (bytesRead === 0) throw new SessionTranscriptChangedError();
          await written.writeFile(buffer.subarray(0, bytesRead));
          position += bytesRead;
        }
      };
      await copyRange(0, first.start);
      await written.writeFile(JSON.stringify({ ...first.record, cwd }));
      await copyRange(first.end, sourceStats.size);
      const rewritten = await findFirstMaintainableRecord(
        written,
        destinationPath,
      );
      if (
        rewritten?.record.sessionId !== first.record.sessionId ||
        rewritten?.record.cwd !== cwd
      ) {
        throw new SessionTranscriptIdentityUnavailableError();
      }
      // Session lists order by modification time; a move is not activity.
      await written.utimes(sourceStats.atime, sourceStats.mtime);
      await written.sync();
    } finally {
      await written.close();
    }
  } finally {
    await source.close();
  }
}

async function findFirstMaintainableRecord(
  handle: FileHandle,
  filePath: string,
): Promise<
  { record: Partial<ChatRecord>; start: number; end: number } | undefined
> {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const decoder = new TextDecoder();
  let lineOffset = 0;
  let lineLength = 0;
  let lineCodeUnits = 0;
  let chunks: Buffer[] = [];
  const parseLine = (bytes: Buffer) => {
    const decoded = bytes.toString('utf8');
    const trimmed = decoded.trim();
    if (!trimmed) return undefined;
    const trimOffset = decoded.length - decoded.trimStart().length;
    let first: { start: number; end: number } | undefined;
    const { records } = jsonl.parseLineTolerantWithIntegrity<
      Partial<ChatRecord>
    >(trimmed, filePath, (start, end) => {
      first ??= { start: start + trimOffset, end: end + trimOffset };
    });
    const record = records[0];
    if (!first || !record) return undefined;
    // An invalid UTF-8 sequence may decode to a replacement character with
    // a different byte length. Count ASCII braces in both views instead.
    const braceOffset = (character: '{' | '}', offset: number) => {
      let position = -1;
      for (
        let index = decoded.indexOf(character);
        index !== -1 && index <= offset;
        index = decoded.indexOf(character, index + 1)
      ) {
        position = bytes.indexOf(character, position + 1);
      }
      return position;
    };
    return {
      record,
      start: lineOffset + braceOffset('{', first.start),
      end: lineOffset + braceOffset('}', first.end - 1) + 1,
    };
  };

  for (let position = 0; ;) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
    if (bytesRead === 0) return parseLine(Buffer.concat(chunks, lineLength));
    const chunk = buffer.subarray(0, bytesRead);
    let segmentStart = 0;
    while (segmentStart < chunk.length) {
      const newline = chunk.indexOf(0x0a, segmentStart);
      const segment = chunk.subarray(
        segmentStart,
        newline < 0 ? undefined : newline,
      );
      lineLength += segment.length;
      if (newline < 0) {
        chunks.push(Buffer.from(segment));
        lineCodeUnits += decoder.decode(segment, { stream: true }).length;
        if (lineCodeUnits > MAX_MAINTAINABLE_FIRST_RECORD_CODE_UNITS) {
          const prefix = Buffer.concat(chunks, lineLength)
            .toString('utf8')
            .trimStart();
          if (!prefix || prefix.startsWith('{')) {
            throw new SessionTranscriptIdentityUnavailableError();
          }
          return undefined;
        }
        break;
      }
      const first = parseLine(
        chunks.length === 0
          ? segment
          : Buffer.concat([...chunks, segment], lineLength),
      );
      if (first) return first;
      if (chunks.length > 0) decoder.decode();
      lineOffset += lineLength + 1;
      lineLength = 0;
      lineCodeUnits = 0;
      chunks = [];
      segmentStart = newline + 1;
    }
    position += bytesRead;
  }
}
