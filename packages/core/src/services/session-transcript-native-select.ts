/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import type * as fsp from 'node:fs/promises';
import * as readline from 'node:readline';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createRootAgentToolOwnerResolver } from '../agents/agent-transcript.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import * as jsonl from '../utils/jsonl-utils.js';
import {
  aggregateTranscriptRecordFragments,
  isLifecycleUiTelemetryEvent,
  projectUserTranscriptForDisplay,
  validateTranscriptRecord,
} from '../utils/transcript-records.js';
import { readSessionTitleInfoFromFileSync } from '../utils/sessionStorageUtils.js';
import {
  readSessionAttributionSidecarAsync,
  sessionAttributionSidecarPath,
} from './session-attribution-sidecar.js';
import {
  collectReplayUiTelemetryEvents,
  filterActiveTelemetrySidecarRecords,
  mergeTelemetryRecordsIntoMessages,
  readSessionTelemetrySidecarRecords,
  selectPageTelemetrySidecarRecords,
  sessionTelemetrySidecarPath,
} from './session-telemetry-sidecar.js';
import { addDaemonRequestAttribute } from '../telemetry/daemon-tracing.js';
import {
  RestoredPageBudgetTracker,
  restoredPageByteBudget,
} from './transcript-page-restored-budget.js';
import type { UiEvent } from '../telemetry/uiTelemetry.js';
import type { HistoryGap } from '../utils/conversation-chain.js';
import {
  TELEMETRY_DELETION_FIELDS,
  type TelemetryDeletionIds,
} from '../utils/message-group-deletion.js';
import { parseGoalStateRecordPayloadV2 } from '../goals/goal-reducer.js';
import type { GoalStateRecordPayloadV2 } from '../goals/goal-protocol.js';
import {
  normalizeGoalRecoveryRecord,
  selectGoalRecoveryFromRecords,
  type GoalRecoveryRecord,
} from '../goals/goal-persistence.js';
import {
  isValidSessionApprovalModePayload,
  isValidSessionModelPayload,
  isValidSessionWorkflowModePayload,
  normalizeSessionApprovalModePayload,
  type SessionApprovalModeRecordPayload,
  type SessionModelRecordPayload,
  type SessionWorkflowModeRecordPayload,
} from './chat-record-validators.js';
import type {
  AttributionSnapshotPayload,
  ChatRecord,
  ParentSessionRecordPayload,
  SessionSourceRecordPayload,
  UiTelemetryRecordPayload,
} from './chatRecordingService.js';
import type { AttributionSnapshot } from './commitAttribution.js';
import { SessionApiHistoryAccumulator } from './session-api-history.js';
import { SessionArtifactSnapshotAccumulator } from './session-artifact-persistence.js';
import type {
  SessionExecutionEngine,
  SessionExecutionEngineState,
} from './session-execution-engine.js';
import { SessionFileHistoryAccumulator } from './session-file-history-state.js';
import { ResumeTokenCountsAccumulator } from './session-resume-token-counts.js';
import { restoreSessionSources } from './session-sources.js';
import {
  getLatestSessionPromptTurn,
  getSessionTurnRecordHint,
  SessionTurnStateAccumulator,
} from './session-turn-state.js';
import {
  SESSION_SCAN_INACTIVITY_TIMEOUT_MS,
  createSessionScanInactivityWatchdog,
  isRustTranscriptIndexDisabled,
  resolveSessionScanner,
} from './session-scanner.js';
import { tryRunNativeSelectViaWorker } from './session-scanner-worker-ops.js';
import {
  openRegularTranscriptFile,
  openRegularTranscriptFileWithStat,
} from './session-transcript-prefix-hash.js';
import {
  readSegmentRecords,
  type CachedPhysicalLine,
} from './session-transcript-side-records.js';
import { navigationKindForRecord } from './session-transcript-turn-projection.js';
import {
  getPersistedTranscriptIndexCacheMinBytes,
  isPersistedTranscriptIndexCacheDisabled,
  persistedTranscriptIndexCachePath,
  publishPersistedCacheFile,
  readAuthenticatedPersistedCacheBody,
  serializePersistedCacheEnvelope,
  type PersistedTranscriptFileIdentity as SessionTranscriptFileIdentity,
  type PersistedTranscriptIndex as TranscriptIndex,
} from './session-transcript-index-cache.js';
import type {
  SelectiveSessionRestoreOptions,
  SessionRestoreProjection,
  SessionRestoreReplayPage,
  SessionRuntimeResumeState,
  SessionTranscriptCursorState,
  SessionTranscriptRecordPage,
} from './session-transcript-reader.js';

const REPLAY_MID_TURN_USER_SUBTYPES: ReadonlySet<string> = new Set([
  'goal_runtime',
  'notification',
  'cron',
  'mid_turn_user_message',
  'agent_mention',
  'agent_message',
] satisfies ReadonlyArray<NonNullable<ChatRecord['subtype']>>);

export function isReplayTurnStartType(
  type: ChatRecord['type'] | undefined,
  subtype: string | undefined,
): boolean {
  return (
    type === 'user' &&
    (subtype === undefined || !REPLAY_MID_TURN_USER_SUBTYPES.has(subtype))
  );
}

export function findBoundaryAtOrBefore<T>(
  items: ArrayLike<T>,
  from: number,
  floor: number,
  isBoundary: (item: T) => boolean,
): number {
  let candidate = from;
  while (candidate > floor && !isBoundary(items[candidate]!)) {
    candidate--;
  }
  return candidate;
}

export function isReplayPageStart(
  index: TranscriptIndex,
  uuid: string,
): boolean {
  const entry = index.byUuid.get(uuid);
  return (
    entry?.subtype !== 'realtime_message' &&
    (entry?.type === 'assistant' ||
      isReplayTurnStartType(entry?.type, entry?.subtype))
  );
}

export function recordSegmentBytes(
  index: TranscriptIndex,
  uuid: string,
): number {
  const entry = index.byUuid.get(uuid);
  return (
    entry?.segments.reduce((total, segment) => total + segment.length, 0) ?? 0
  );
}

export function backwardPageBytesFit(
  index: TranscriptIndex,
  start: number,
  end: number,
  budget: number,
): boolean {
  let total = 0;
  for (let i = start; i < end; i++) {
    total += recordSegmentBytes(index, index.replayUuids[i]!);
    if (total > budget) return false;
  }
  return true;
}

export function selectionOrphansToolResult(
  index: TranscriptIndex,
  start: number,
  end: number,
): boolean {
  for (let i = start; i < end; i++) {
    if (index.byUuid.get(index.replayUuids[i]!)?.type !== 'tool_result') {
      continue;
    }
    for (let owner = i - 1; owner >= start; owner--) {
      if (isReplayPageStart(index, index.replayUuids[owner]!)) return false;
    }
    return true;
  }
  return false;
}

export function selectPageUuids(
  index: TranscriptIndex,
  position: number,
  limit: number,
  maxBytes: number | undefined,
): string[] {
  const candidates = index.replayUuids.slice(position, position + limit);
  if (maxBytes === undefined) return candidates;
  const selected: string[] = [];
  let selectedBytes = 0;
  for (const uuid of candidates) {
    const bytes = recordSegmentBytes(index, uuid);
    if (selected.length > 0 && selectedBytes + bytes > maxBytes) break;
    selected.push(uuid);
    selectedBytes += bytes;
  }
  return selected;
}

export function selectAnchoredPageUuids(
  index: TranscriptIndex,
  sessionId: string,
  targetPosition: number,
  limit: number,
  maxBytes: number | undefined,
  expandedPageBytes: number,
): { uuids: string[]; startPosition: number } {
  const base = selectPageUuids(index, targetPosition, limit, maxBytes);
  const floor = Math.max(0, targetPosition - limit);
  const candidate = findBoundaryAtOrBefore(
    index.replayUuids,
    targetPosition,
    floor,
    (uuid) => isReplayPageStart(index, uuid),
  );
  if (
    candidate === targetPosition ||
    !isReplayPageStart(index, index.replayUuids[candidate]!)
  ) {
    return { uuids: base, startPosition: targetPosition };
  }
  const expanded = [
    ...index.replayUuids.slice(candidate, targetPosition),
    ...base,
  ];
  const expansionByteBudget =
    maxBytes === undefined
      ? expandedPageBytes
      : Math.min(2 * maxBytes, expandedPageBytes);
  if (
    backwardPageBytesFit(
      index,
      candidate,
      candidate + expanded.length,
      expansionByteBudget,
    )
  ) {
    return { uuids: expanded, startPosition: candidate };
  }
  debugLogger.debug(
    `anchored boundary expansion skipped session=${sessionId} ` +
      `target=${index.replayUuids[targetPosition]!} reason=byte-budget`,
  );
  return { uuids: base, startPosition: targetPosition };
}

export interface NativeRestoreReadOptions {
  validateFirstRecord?: (record: ChatRecord) => boolean | Promise<boolean>;
  signal?: AbortSignal;
}

const debugLogger = createDebugLogger('SESSION_TRANSCRIPT_NATIVE_SELECT');

export const RUST_TRANSCRIPT_SELECT_DEFAULT_MIN_BYTES = 2 * 1024 * 1024;
const MAX_MIN_BYTES_ENV = 1024 * 1024 * 1024;
const MAX_NATIVE_SELECT_STDOUT_BYTES = 32 * 1024 * 1024;
const MAX_NATIVE_SELECT_STDERR_BYTES = 64 * 1024;
const PARALLEL_PREAD_BATCH_SIZE = 16;
// Each in-flight record allocates its own buffer, so a count-only bound would
// let 16 maximum-size lines hold 512 MiB at once.
const PARALLEL_PREAD_BYTE_BUDGET = 32 * 1024 * 1024;
const YIELD_BYTE_BUDGET = 1024 * 1024;
const YIELD_TIME_BUDGET_MS = 8;

const ROLE_MODEL = 1 << 0;
const ROLE_SESSION_MODEL = 1 << 1;
const ROLE_SESSION_APPROVAL_MODE = 1 << 2;
const ROLE_SESSION_WORKFLOW_MODE = 1 << 3;
const ROLE_UI_TELEMETRY = 1 << 4;
const ROLE_FILE_HISTORY = 1 << 5;
const ROLE_REPLAY = 1 << 6;

export type NativeTranscriptSelectSpawn = typeof spawn;

export interface NativeTranscriptSelectModeEvent {
  readonly op: 'restore' | 'page';
  readonly filePath: string;
  readonly mode: 'rust' | 'fallback' | 'cache';
  readonly reason?: string;
  readonly stdoutBytes?: number;
}

let spawnImpl: NativeTranscriptSelectSpawn = spawn;
let modeHookForTest:
  | ((event: NativeTranscriptSelectModeEvent) => void)
  | undefined;
const failedBinaryPaths = new Set<string>();
// `no_binary` is the expected permanent state on targets outside the native
// platform matrix and for a retired helper; `unsupported_subcommand` is the
// one-time retirement event, logged where the helper is retired. Neither is a
// per-request fault, so they are excluded from the fallback warn to keep it a
// usable signal.
const PERMANENT_FALLBACK_REASONS = new Set([
  'no_binary',
  'unsupported_subcommand',
]);

export function setNativeTranscriptSelectSpawnForTest(
  fn: NativeTranscriptSelectSpawn | undefined,
): void {
  spawnImpl = fn ?? spawn;
  failedBinaryPaths.clear();
}

export function setNativeTranscriptSelectModeHookForTest(
  hook: ((event: NativeTranscriptSelectModeEvent) => void) | undefined,
): void {
  modeHookForTest = hook;
}

export function resetNativeTranscriptSelectForTest(): void {
  spawnImpl = spawn;
  modeHookForTest = undefined;
  failedBinaryPaths.clear();
}

export function isRustTranscriptSelectDisabled(): boolean {
  // isRustTranscriptIndexDisabled already covers the session-scan kill switch.
  if (isRustTranscriptIndexDisabled()) return true;
  const raw = process.env['QWEN_DISABLE_RUST_TRANSCRIPT_SELECT'];
  if (!raw) return false;
  const norm = raw.trim().toLowerCase();
  return norm === '1' || norm === 'true' || norm === 'yes';
}

export function getRustTranscriptSelectMinBytes(): number {
  const raw = process.env['QWEN_TRANSCRIPT_SELECT_MIN_BYTES'];
  if (raw === undefined || raw.trim() === '') {
    return RUST_TRANSCRIPT_SELECT_DEFAULT_MIN_BYTES;
  }
  if (!/^\d+$/.test(raw.trim())) {
    return RUST_TRANSCRIPT_SELECT_DEFAULT_MIN_BYTES;
  }
  const parsed = Number(raw.trim());
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < 0 ||
    parsed > MAX_MIN_BYTES_ENV
  ) {
    return RUST_TRANSCRIPT_SELECT_DEFAULT_MIN_BYTES;
  }
  return parsed;
}

export function isNativeTranscriptSelectEligible(
  snapshotSize: number,
): boolean {
  return (
    snapshotSize >= getRustTranscriptSelectMinBytes() &&
    !isRustTranscriptSelectDisabled()
  );
}

type SegmentTuple = readonly [offset: number, length: number];
type RuntimeSelectedTuple = readonly [
  uuid: string,
  roleMask: number,
  segments: readonly SegmentTuple[],
];
type SegmentEntryTuple = readonly [
  uuid: string,
  segments: readonly SegmentTuple[],
];
type BranchPointTuple = readonly [
  assistantUuid: string,
  checkpointUuid: string,
];

interface RawSelectRestoreOk {
  readonly version: 1;
  readonly status: 'ok';
  readonly firstRecordUuid: string;
  readonly leafUuid: string;
  readonly startTime: string | null;
  readonly firstRecordTimestamp: string | null;
  readonly gaps: readonly HistoryGap[];
  readonly compressionSelected: boolean;
  readonly executionEngine:
    | {
        readonly status: 'verified';
        readonly engine: SessionExecutionEngine;
        readonly recorded: boolean;
      }
    | {
        readonly status: 'unavailable';
        readonly reason: string;
      };
  readonly deletedTelemetry: TelemetryDeletionIds;
  readonly turnState: {
    readonly initialTurn: number;
    readonly turnParentUuids: ReadonlyArray<string | null>;
    readonly turnPromptIds: ReadonlyArray<string | null>;
    readonly turnDaemonPromptIds: ReadonlyArray<string | null>;
    readonly backgroundNotificationTaskIds: readonly string[];
  };
  readonly roles: {
    readonly tokenUuid: string | null;
    readonly attributionUuid: string | null;
    readonly parentSessionUuid: string | null;
    readonly sessionSourceUuid: string | null;
    readonly lastAssistantUuid: string | null;
    readonly sourcesUuid: string | null;
    readonly goalUuids: readonly string[];
    readonly replayGoalUuids: readonly string[];
    readonly artifactUuids: readonly string[];
    readonly replay?: {
      readonly uuids: readonly string[];
      readonly hasMore: boolean;
      readonly nextPosition: number;
      readonly goalStateBeforeUuid: string | null;
      readonly branchPoints: readonly BranchPointTuple[];
    };
  };
  readonly runtimeSelected: readonly RuntimeSelectedTuple[];
  readonly extraSegments: readonly SegmentEntryTuple[];
  readonly stats: {
    readonly recordCount: number;
    readonly runtimeCount: number;
    readonly replayCount: number;
  };
}

interface RawSelectPageOk {
  readonly version: 1;
  readonly status: 'ok';
  readonly leafUuid: string;
  readonly startTime: string | null;
  readonly gaps: readonly HistoryGap[];
  readonly replayCount: number;
  readonly pageStartPosition: number;
  readonly nextPosition: number;
  readonly hasMore: boolean;
  readonly pageUuids: readonly string[];
  readonly goalStateBeforeUuid: string | null;
  readonly branchPoints: readonly BranchPointTuple[];
  readonly segments: readonly SegmentEntryTuple[];
}

type RawSelectResponse<TOk> =
  | TOk
  | { readonly version: 1; readonly status: 'empty' }
  | {
      readonly version: 1;
      readonly status: 'line_too_large';
      readonly measuredBytes: number;
    }
  | {
      readonly version: 1;
      readonly status: 'replay_too_large';
      readonly measuredBytes: number;
    }
  | { readonly version: 1; readonly status: 'leaf_changed' }
  | { readonly version: 1; readonly status: 'invalid_cursor' }
  | { readonly version: 1; readonly status: 'invalid_turn_anchor' }
  | {
      readonly version: 1;
      readonly status: 'fallback';
      readonly reason?: string;
    };

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFileMissingError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as NodeJS.ErrnoException).code === 'ENOENT'
  );
}

function isValidSegmentTuple(value: unknown): value is SegmentTuple {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    typeof value[0] === 'number' &&
    Number.isSafeInteger(value[0]) &&
    value[0] >= 0 &&
    typeof value[1] === 'number' &&
    Number.isSafeInteger(value[1]) &&
    value[1] >= 0
  );
}

function isValidSegmentEntryTuple(value: unknown): value is SegmentEntryTuple {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    typeof value[0] === 'string' &&
    Array.isArray(value[1]) &&
    value[1].every(isValidSegmentTuple)
  );
}

// The helper's stdout is a trust boundary: bounds are checked here, before any
// Buffer.allocUnsafe, and an empty segment list is rejected rather than letting
// a selected UUID silently vanish from the projection. Every UUID the builders
// dereference must have an entry in the map that builder actually reads. The
// restore builder's map is runtimeSelected ∪ extraSegments (it preads
// firstRecordUuid/goalUuids and reads runtimeSelected/artifactUuids/sourcesUuid
// through it); role pointers and replay records are dispatched only from
// runtimeSelected; goal-state records are collected only from the goalUuids
// pre-read. The page builder reads solely from `segments`. The guard is
// deliberately stricter than the builder read set — hardening, not an exact
// mirror — so a malformed or incomplete payload falls back to the legacy reader
// instead of throwing, allocating, or silently dropping records.
// validateSelectPageOk validates only `segments`, so the walker re-checks every
// tuple's shape itself: a page payload may carry extraSegments/runtimeSelected
// that validation never inspected.
function segmentsWithinBounds(
  raw: object,
  snapshotSize: number,
  maxLineBytes: number,
  atRecordId?: string,
): boolean {
  const fields = raw as Record<string, unknown>;
  const entryUuids = new Set<string>();
  const runtimeUuids = new Set<string>();
  const pageSegmentUuids = new Set<string>();
  for (const key of ['runtimeSelected', 'extraSegments', 'segments']) {
    const list = fields[key];
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (!Array.isArray(entry) || entry.length < 2) return false;
      const uuid = entry[0];
      if (typeof uuid === 'string') {
        // The restore builder never reads `segments`; keep it out of the
        // restore union so a goal UUID carried only there is rejected.
        if (key === 'segments') {
          pageSegmentUuids.add(uuid);
        } else {
          entryUuids.add(uuid);
          if (key === 'runtimeSelected') runtimeUuids.add(uuid);
        }
      }
      const segments = entry[entry.length - 1];
      if (!Array.isArray(segments) || segments.length === 0) return false;
      const seenTuples = new Set<string>();
      for (const segment of segments) {
        if (!isValidSegmentTuple(segment)) return false;
        const [offset, length] = segment;
        // Duplicate tuples would drive one pread per copy of the same bytes.
        const tupleKey = `${offset}:${length}`;
        if (seenTuples.has(tupleKey)) return false;
        seenTuples.add(tupleKey);
        if (length === 0) return false;
        if (length > maxLineBytes) return false;
        if (offset > snapshotSize || length > snapshotSize - offset) {
          return false;
        }
      }
    }
  }
  const inSet =
    (set: Set<string>) =>
    (uuid: unknown): boolean =>
      uuid === null || (typeof uuid === 'string' && set.has(uuid));
  const hasEntry = inSet(entryUuids);
  const hasRuntimeEntry = inSet(runtimeUuids);
  const listEvery = (
    list: unknown,
    pred: (uuid: unknown) => boolean,
  ): boolean => Array.isArray(list) && list.every(pred);
  if (Array.isArray(fields['pageUuids'])) {
    const pageUuids = fields['pageUuids'];
    // A repeated UUID would be read and emitted twice; legacy never does that.
    if (new Set(pageUuids).size !== pageUuids.length) return false;
    const hasPageEntry = inSet(pageSegmentUuids);
    if (!listEvery(pageUuids, hasPageEntry)) return false;
    if (!hasPageEntry(fields['goalStateBeforeUuid'])) return false;
    // The page builder dereferences the request anchor through the same map.
    if (atRecordId !== undefined && !pageSegmentUuids.has(atRecordId)) {
      return false;
    }
  }
  if (Array.isArray(fields['runtimeSelected'])) {
    const roles = isObjectRecord(fields['roles']) ? fields['roles'] : {};
    // Dispatched only when read through runtimeSelected.
    if (
      ![
        roles['tokenUuid'],
        roles['attributionUuid'],
        roles['parentSessionUuid'],
        roles['sessionSourceUuid'],
        roles['lastAssistantUuid'],
      ].every(hasRuntimeEntry)
    ) {
      return false;
    }
    // Pread, or read through the restore union map via remainingUuids.
    if (![fields['firstRecordUuid'], roles['sourcesUuid']].every(hasEntry)) {
      return false;
    }
    for (const key of ['goalUuids', 'artifactUuids']) {
      if (!listEvery(roles[key], hasEntry)) return false;
    }
    // Goal-state records come only from the goalUuids pre-read, so replay-goal
    // references must be a subset of goalUuids, not merely present in the union.
    const goalSet = inSet(
      new Set<string>(
        Array.isArray(roles['goalUuids'])
          ? (roles['goalUuids'] as string[])
          : [],
      ),
    );
    if (!listEvery(roles['replayGoalUuids'], goalSet)) return false;
    const replay = roles['replay'];
    if (isObjectRecord(replay)) {
      if (!listEvery(replay['uuids'], hasRuntimeEntry)) return false;
      if (!goalSet(replay['goalStateBeforeUuid'])) return false;
    }
  }
  return true;
}

function isValidRuntimeSelectedTuple(
  value: unknown,
): value is RuntimeSelectedTuple {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    typeof value[0] === 'string' &&
    typeof value[1] === 'number' &&
    Number.isSafeInteger(value[1]) &&
    Array.isArray(value[2]) &&
    value[2].every(isValidSegmentTuple)
  );
}

function isValidBranchPointTuple(value: unknown): value is BranchPointTuple {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    typeof value[0] === 'string' &&
    typeof value[1] === 'string'
  );
}

function isValidGaps(value: unknown): value is readonly HistoryGap[] {
  return (
    Array.isArray(value) &&
    value.every(
      (g) =>
        isObjectRecord(g) &&
        typeof g['childUuid'] === 'string' &&
        typeof g['missingParentUuid'] === 'string',
    )
  );
}

function isValidStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((x) => typeof x === 'string');
}

function isValidNullableStringArray(
  value: unknown,
): value is ReadonlyArray<string | null> {
  return (
    Array.isArray(value) &&
    value.every((x) => x === null || typeof x === 'string')
  );
}

function validateSelectRestoreOk(value: unknown): value is RawSelectRestoreOk {
  if (!isObjectRecord(value)) return false;
  if (value['version'] !== 1 || value['status'] !== 'ok') return false;
  if (
    typeof value['firstRecordUuid'] !== 'string' ||
    typeof value['leafUuid'] !== 'string' ||
    (value['startTime'] !== null && typeof value['startTime'] !== 'string') ||
    (value['firstRecordTimestamp'] !== null &&
      typeof value['firstRecordTimestamp'] !== 'string') ||
    !isValidGaps(value['gaps']) ||
    typeof value['compressionSelected'] !== 'boolean'
  ) {
    return false;
  }
  const ee = value['executionEngine'];
  if (!isObjectRecord(ee)) return false;
  if (ee['status'] === 'verified') {
    if (
      (ee['engine'] !== 'legacy' && ee['engine'] !== 'managed') ||
      typeof ee['recorded'] !== 'boolean'
    ) {
      return false;
    }
  } else if (ee['status'] === 'unavailable') {
    if (typeof ee['reason'] !== 'string') return false;
  } else {
    return false;
  }
  const dt = value['deletedTelemetry'];
  if (!isObjectRecord(dt)) return false;
  for (const field of TELEMETRY_DELETION_FIELDS) {
    if (dt[field] !== undefined && !isValidStringArray(dt[field])) return false;
  }
  const ts = value['turnState'];
  if (
    !isObjectRecord(ts) ||
    typeof ts['initialTurn'] !== 'number' ||
    !Number.isSafeInteger(ts['initialTurn']) ||
    !isValidNullableStringArray(ts['turnParentUuids']) ||
    !isValidNullableStringArray(ts['turnPromptIds']) ||
    !isValidNullableStringArray(ts['turnDaemonPromptIds']) ||
    !isValidStringArray(ts['backgroundNotificationTaskIds'])
  ) {
    return false;
  }
  const roles = value['roles'];
  if (!isObjectRecord(roles)) return false;
  for (const k of [
    'tokenUuid',
    'attributionUuid',
    'parentSessionUuid',
    'sessionSourceUuid',
    'lastAssistantUuid',
    'sourcesUuid',
  ]) {
    if (roles[k] !== null && typeof roles[k] !== 'string') return false;
  }
  if (
    !isValidStringArray(roles['goalUuids']) ||
    !isValidStringArray(roles['replayGoalUuids']) ||
    !isValidStringArray(roles['artifactUuids'])
  ) {
    return false;
  }
  if (roles['replay'] !== undefined) {
    const rep = roles['replay'];
    if (
      !isObjectRecord(rep) ||
      !isValidStringArray(rep['uuids']) ||
      typeof rep['hasMore'] !== 'boolean' ||
      typeof rep['nextPosition'] !== 'number' ||
      !Number.isSafeInteger(rep['nextPosition']) ||
      (rep['goalStateBeforeUuid'] !== null &&
        typeof rep['goalStateBeforeUuid'] !== 'string') ||
      !Array.isArray(rep['branchPoints']) ||
      !rep['branchPoints'].every(isValidBranchPointTuple)
    ) {
      return false;
    }
  }
  if (
    !Array.isArray(value['runtimeSelected']) ||
    !value['runtimeSelected'].every(isValidRuntimeSelectedTuple) ||
    !Array.isArray(value['extraSegments']) ||
    !value['extraSegments'].every(isValidSegmentEntryTuple)
  ) {
    return false;
  }
  const stats = value['stats'];
  if (
    !isObjectRecord(stats) ||
    typeof stats['recordCount'] !== 'number' ||
    typeof stats['runtimeCount'] !== 'number' ||
    typeof stats['replayCount'] !== 'number'
  ) {
    return false;
  }
  return true;
}

function validateSelectPageOk(value: unknown): value is RawSelectPageOk {
  if (!isObjectRecord(value)) return false;
  if (value['version'] !== 1 || value['status'] !== 'ok') return false;
  return (
    typeof value['leafUuid'] === 'string' &&
    (value['startTime'] === null || typeof value['startTime'] === 'string') &&
    isValidGaps(value['gaps']) &&
    typeof value['replayCount'] === 'number' &&
    Number.isSafeInteger(value['replayCount']) &&
    typeof value['pageStartPosition'] === 'number' &&
    Number.isSafeInteger(value['pageStartPosition']) &&
    typeof value['nextPosition'] === 'number' &&
    Number.isSafeInteger(value['nextPosition']) &&
    typeof value['hasMore'] === 'boolean' &&
    isValidStringArray(value['pageUuids']) &&
    (value['goalStateBeforeUuid'] === null ||
      typeof value['goalStateBeforeUuid'] === 'string') &&
    Array.isArray(value['branchPoints']) &&
    value['branchPoints'].every(isValidBranchPointTuple) &&
    Array.isArray(value['segments']) &&
    value['segments'].every(isValidSegmentEntryTuple)
  );
}

async function runNativeSelectCommand<TOk extends { status: 'ok' }>(
  deps: NativeRestoreSelectDeps | NativePageSelectDeps,
  args: readonly string[],
  signal?: AbortSignal,
) {
  const release = await deps.acquireBuildPermit(signal);
  try {
    const response = await spawnSelector<TOk>(args, signal);
    signal?.throwIfAborted();
    if (
      response.kind === 'fallback' &&
      !PERMANENT_FALLBACK_REASONS.has(response.reason)
    ) {
      debugLogger.warn(
        `native transcript select fell back to the legacy reader (${args[0]}): ${response.reason}`,
      );
    }
    return response;
  } catch (error) {
    signal?.throwIfAborted();
    debugLogger.warn(
      `native transcript select fell back to the legacy reader (${args[0]}): ${error}`,
    );
    return { kind: 'fallback', reason: 'spawn_error' } as const;
  } finally {
    release();
  }
}

async function spawnSelector<TOk>(
  args: readonly string[],
  signal?: AbortSignal,
): Promise<
  | {
      readonly kind: 'ok';
      readonly parsed: RawSelectResponse<TOk>;
      readonly stdoutBytes: number;
    }
  | { readonly kind: 'fallback'; readonly reason: string }
> {
  signal?.throwIfAborted();
  const binaryPath = resolveSessionScanner();
  if (!binaryPath || failedBinaryPaths.has(binaryPath)) {
    return { kind: 'fallback', reason: 'no_binary' };
  }
  if (spawnImpl === spawn) {
    const w = await tryRunNativeSelectViaWorker<RawSelectResponse<TOk>>({
      binaryPath,
      args,
      maxOutputBytes: MAX_NATIVE_SELECT_STDOUT_BYTES,
      timeoutMs: SESSION_SCAN_INACTIVITY_TIMEOUT_MS,
      onUnsupportedBinary: (b) => failedBinaryPaths.add(b),
      signal,
    });
    if (w) return w;
  }

  return new Promise((resolve, reject) => {
    const child = spawnImpl(binaryPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let abortedByCap = false;

    const finish = (
      outcome:
        | {
            readonly kind: 'ok';
            readonly parsed: RawSelectResponse<TOk>;
            readonly stdoutBytes: number;
          }
        | { readonly kind: 'fallback'; readonly reason: string },
    ): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(outcome);
    };

    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const killChild = (): void => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore kill races on already-exited processes.
      }
    };

    const watchdog = createSessionScanInactivityWatchdog(
      args[0] ?? 'transcript-select',
      child,
      () => {
        finish({ kind: 'fallback', reason: 'timeout' });
      },
    );

    const onAbort = (): void => {
      killChild();
      fail(signal?.reason ?? new Error('Aborted'));
    };
    // Declared before the abort branch below: a spawn implementation can abort
    // the signal synchronously, and that path settles through `cleanup`.
    const cleanup = (): void => {
      watchdog.clear();
      signal?.removeEventListener('abort', onAbort);
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      watchdog.reset();
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_NATIVE_SELECT_STDOUT_BYTES) {
        abortedByCap = true;
        killChild();
        finish({ kind: 'fallback', reason: 'stdout_cap' });
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      watchdog.reset();
      stderrBytes += chunk.length;
      if (stderrBytes > MAX_NATIVE_SELECT_STDERR_BYTES) {
        killChild();
      }
    });

    child.on('error', () => {
      finish({ kind: 'fallback', reason: 'spawn_error' });
    });

    child.on('close', (code) => {
      if (settled) return;
      if (abortedByCap) {
        finish({ kind: 'fallback', reason: 'stdout_cap' });
        return;
      }
      if (code === 2) {
        // Usage error indicates a binary that does not recognize this subcommand.
        // Log the retirement here; the failedBinaryPaths short-circuit above
        // means this branch is reached once per binary, and later calls resolve
        // to the permanent `no_binary` state the per-request warn skips.
        debugLogger.warn(
          `native transcript select retired the session-scan helper (${args[0]}): unsupported subcommand`,
        );
        failedBinaryPaths.add(binaryPath);
        finish({ kind: 'fallback', reason: 'unsupported_subcommand' });
        return;
      }
      if (code !== 0) {
        finish({ kind: 'fallback', reason: `exit_${String(code)}` });
        return;
      }
      try {
        const text = Buffer.concat(stdoutChunks, stdoutBytes).toString('utf8');
        const parsed = JSON.parse(text) as RawSelectResponse<TOk>;
        if (!isObjectRecord(parsed) || parsed['version'] !== 1) {
          finish({ kind: 'fallback', reason: 'invalid_json_shape' });
          return;
        }
        finish({ kind: 'ok', parsed, stdoutBytes });
      } catch {
        finish({ kind: 'fallback', reason: 'json_parse_error' });
      }
    });
  });
}

async function readSingleSegmentRecordFast(
  handle: fsp.FileHandle,
  filePath: string,
  expectedSessionId: string,
  offset: number,
  length: number,
  uuid: string,
  createSnapshotUnavailableError: (sessionId: string) => Error,
): Promise<ChatRecord> {
  if (length === 0) {
    throw createSnapshotUnavailableError(expectedSessionId);
  }
  const buffer = Buffer.allocUnsafe(length);
  let totalRead = 0;
  while (totalRead < length) {
    const { bytesRead } = await handle.read(
      buffer,
      totalRead,
      length - totalRead,
      offset + totalRead,
    );
    if (bytesRead === 0) {
      throw createSnapshotUnavailableError(expectedSessionId);
    }
    totalRead += bytesRead;
  }
  const line = buffer.toString('utf8').trim();
  if (line.length === 0) {
    throw createSnapshotUnavailableError(expectedSessionId);
  }
  const parsed = jsonl
    .parseLineTolerant<unknown>(line, filePath)
    .flatMap((value): ChatRecord[] => {
      const record = validateTranscriptRecord(value).record;
      return record ? [record as unknown as ChatRecord] : [];
    });
  const record = parsed[0];
  if (
    !record ||
    record.uuid !== uuid ||
    record.sessionId !== expectedSessionId
  ) {
    throw createSnapshotUnavailableError(expectedSessionId);
  }
  return record;
}

async function readAggregatedRecordFromTupleSegments(
  handle: fsp.FileHandle,
  filePath: string,
  expectedSessionId: string,
  uuid: string,
  segments: readonly SegmentTuple[],
  lineCache: { value?: CachedPhysicalLine },
  createSnapshotUnavailableError: (sessionId: string) => Error,
  onSelectedLineRead?: (offset: number, length: number) => void | Promise<void>,
): Promise<ChatRecord | undefined> {
  if (segments.length === 0) return undefined;
  if (onSelectedLineRead) {
    const physical: ChatRecord[] = [];
    for (let i = 0; i < segments.length; i++) {
      const [offset, length] = segments[i]!;
      physical.push(
        ...(await readSegmentRecords(
          handle,
          filePath,
          { offset, length, sequence: i, fragmentIndex: 0 },
          uuid,
          lineCache,
          createSnapshotUnavailableError,
          onSelectedLineRead,
        )),
      );
    }
    return physical.length > 0
      ? aggregateTranscriptRecordFragments(physical)
      : undefined;
  }
  if (segments.length === 1) {
    const [offset, length] = segments[0]!;
    return readSingleSegmentRecordFast(
      handle,
      filePath,
      expectedSessionId,
      offset,
      length,
      uuid,
      createSnapshotUnavailableError,
    );
  }
  const physical: ChatRecord[] = [];
  for (const [offset, length] of segments) {
    physical.push(
      await readSingleSegmentRecordFast(
        handle,
        filePath,
        expectedSessionId,
        offset,
        length,
        uuid,
        createSnapshotUnavailableError,
      ),
    );
  }
  return aggregateTranscriptRecordFragments(physical);
}

async function forEachSelectedRecordBatched(params: {
  readonly handle: fsp.FileHandle;
  readonly filePath: string;
  readonly expectedSessionId: string;
  readonly uuids: readonly string[];
  readonly segmentsByUuid: ReadonlyMap<string, readonly SegmentTuple[]>;
  readonly preloadedRecords?: Map<string, ChatRecord>;
  readonly createSnapshotUnavailableError: (sessionId: string) => Error;
  readonly onSelectedLineRead?: (
    offset: number,
    length: number,
  ) => void | Promise<void>;
  readonly signal?: AbortSignal;
  readonly onRecord: (
    record: ChatRecord,
  ) => boolean | void | Promise<boolean | void>;
}): Promise<void> {
  const {
    handle,
    filePath,
    expectedSessionId,
    uuids,
    segmentsByUuid,
    preloadedRecords,
    createSnapshotUnavailableError,
    onSelectedLineRead,
    signal,
    onRecord,
  } = params;
  const lineCache: { value?: CachedPhysicalLine } = {};
  let bytesSinceYield = 0;
  let lastYieldAt = performance.now();

  const maybeYield = async (bytes: number): Promise<void> => {
    signal?.throwIfAborted();
    bytesSinceYield += bytes;
    if (
      bytesSinceYield < YIELD_BYTE_BUDGET &&
      performance.now() - lastYieldAt < YIELD_TIME_BUDGET_MS
    ) {
      return;
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    signal?.throwIfAborted();
    bytesSinceYield = 0;
    lastYieldAt = performance.now();
  };

  if (onSelectedLineRead) {
    for (const uuid of uuids) {
      signal?.throwIfAborted();
      const preloaded = preloadedRecords?.get(uuid);
      if (preloaded) {
        preloadedRecords?.delete(uuid);
        if ((await onRecord(preloaded)) === false) return;
        continue;
      }
      const segments = segmentsByUuid.get(uuid);
      if (!segments || segments.length === 0) continue;
      const record = await readAggregatedRecordFromTupleSegments(
        handle,
        filePath,
        expectedSessionId,
        uuid,
        segments,
        lineCache,
        createSnapshotUnavailableError,
        onSelectedLineRead,
      );
      if (record && (await onRecord(record)) === false) return;
      const totalBytes = segments.reduce((sum, [, len]) => sum + len, 0);
      await maybeYield(totalBytes);
    }
    return;
  }

  let next = 0;
  while (next < uuids.length) {
    signal?.throwIfAborted();
    const batchPromises: Array<Promise<ChatRecord | undefined>> = [];
    let batchBytes = 0;
    while (
      next < uuids.length &&
      batchPromises.length < PARALLEL_PREAD_BATCH_SIZE
    ) {
      const uuid = uuids[next]!;
      const preloaded = preloadedRecords?.get(uuid);
      const segments = preloaded ? undefined : segmentsByUuid.get(uuid);
      let recordBytes = 0;
      if (segments) {
        for (const [, len] of segments) recordBytes += len;
      }
      if (
        batchPromises.length > 0 &&
        batchBytes + recordBytes > PARALLEL_PREAD_BYTE_BUDGET
      ) {
        break;
      }
      next++;
      batchBytes += recordBytes;
      if (preloaded) {
        preloadedRecords?.delete(uuid);
        batchPromises.push(Promise.resolve(preloaded));
        continue;
      }
      if (!segments || segments.length === 0) {
        batchPromises.push(Promise.resolve(undefined));
        continue;
      }
      batchPromises.push(
        readAggregatedRecordFromTupleSegments(
          handle,
          filePath,
          expectedSessionId,
          uuid,
          segments,
          lineCache,
          createSnapshotUnavailableError,
          undefined,
        ),
      );
    }
    const batchRecords = await Promise.all(batchPromises);
    for (const record of batchRecords) {
      if (record && (await onRecord(record)) === false) return;
    }
    await maybeYield(batchBytes);
  }
}

function buildBranchPointsObject(
  tuples: readonly BranchPointTuple[],
  presentUuids?: ReadonlySet<string>,
): Record<string, string> | undefined {
  let result: Record<string, string> | undefined;
  for (const [assistantUuid, checkpointUuid] of tuples) {
    if (presentUuids && !presentUuids.has(assistantUuid)) continue;
    (result ??= Object.create(null) as Record<string, string>)[assistantUuid] =
      checkpointUuid;
  }
  return result;
}

export interface NativeRestoreSelectDeps {
  readonly runtimeBaseDir?: string;
  readonly sessionId: string;
  readonly filePath: string;
  readonly fileIdentity: SessionTranscriptFileIdentity;
  readonly snapshotSize: number;
  readonly lastUpdated: string;
  readonly options: SelectiveSessionRestoreOptions;
  readonly readOptions: NativeRestoreReadOptions;
  readonly replayLimit: number;
  readonly replayMaxBytes: number;
  readonly maxAllReplayBytes: number;
  readonly expandedPageBytes: number;
  readonly maxLineBytes: number;
  readonly acquireBuildPermit: (signal?: AbortSignal) => Promise<() => void>;
  readonly hasSnapshotSignature: (
    filePath: string,
    fileIdentity: SessionTranscriptFileIdentity,
    snapshotSize: number,
    lastUpdated: string,
  ) => Promise<boolean>;
  readonly onSelectedLineRead?: (
    offset: number,
    length: number,
  ) => void | Promise<void>;
  readonly createSnapshotUnavailableError: (sessionId: string) => Error;
  readonly createReplayTooLargeError: (
    sessionId: string,
    snapshotSize: number,
    maxBytes: number,
    measuredBytes: number,
  ) => Error;
}

export type NativeRestoreSelectResult =
  | {
      readonly kind: 'ok';
      readonly projection: SessionRestoreProjection | undefined;
    }
  | { readonly kind: 'fallback' };

export async function tryReadRestoreProjectionWithRustSelect(
  deps: NativeRestoreSelectDeps,
): Promise<NativeRestoreSelectResult> {
  const {
    sessionId,
    filePath,
    fileIdentity,
    snapshotSize,
    lastUpdated,
    options,
    readOptions,
    replayLimit,
    replayMaxBytes,
    maxAllReplayBytes,
    expandedPageBytes,
    maxLineBytes,
    hasSnapshotSignature,
    onSelectedLineRead,
    createSnapshotUnavailableError,
    createReplayTooLargeError,
  } = deps;

  if (options.promptReconciliation !== undefined) {
    modeHookForTest?.({
      op: 'restore',
      filePath,
      mode: 'fallback',
      reason: 'prompt_reconciliation',
    });
    return { kind: 'fallback' };
  }

  const args: string[] = [
    'select-restore',
    filePath,
    '--session-id',
    sessionId,
    '--snapshot-size',
    String(snapshotSize),
    '--replay-kind',
    options.replay.kind,
    '--replay-max-bytes',
    String(replayMaxBytes),
    '--max-all-replay-bytes',
    String(maxAllReplayBytes),
    '--expanded-page-bytes',
    String(expandedPageBytes),
    '--max-line-bytes',
    String(maxLineBytes),
  ];
  if (fileIdentity.dev !== 0 || fileIdentity.ino !== 0) {
    args.push(
      '--expected-dev',
      String(fileIdentity.dev),
      '--expected-ino',
      String(fileIdentity.ino),
    );
  }
  if (options.replay.kind === 'recent') {
    args.push('--replay-limit', String(replayLimit));
  }
  if (options.replay.kind !== 'none' && options.replay.hideInheritedHistory) {
    args.push('--hide-inherited');
  }

  const selectStartedAt = performance.now();
  const cmdResult = await runNativeSelectCommand<RawSelectRestoreOk>(
    deps,
    args,
    readOptions.signal,
  );
  addDaemonRequestAttribute(
    'qwen-code.daemon.session_restore.stage.transcript_index_ms',
    Math.round(performance.now() - selectStartedAt),
  );
  if (cmdResult.kind === 'fallback') {
    modeHookForTest?.({
      op: 'restore',
      filePath,
      mode: 'fallback',
      reason: cmdResult.reason,
    });
    return { kind: 'fallback' };
  }

  const raw = cmdResult.parsed;
  if (raw.status === 'fallback') {
    modeHookForTest?.({
      op: 'restore',
      filePath,
      mode: 'fallback',
      reason: raw.reason ?? 'rust_fallback',
      stdoutBytes: cmdResult.stdoutBytes,
    });
    return { kind: 'fallback' };
  }
  if (raw.status === 'empty') {
    modeHookForTest?.({
      op: 'restore',
      filePath,
      mode: 'rust',
      stdoutBytes: cmdResult.stdoutBytes,
    });
    if (
      await hasSnapshotSignature(
        filePath,
        fileIdentity,
        snapshotSize,
        lastUpdated,
      )
    ) {
      return { kind: 'ok', projection: undefined };
    }
    throw createSnapshotUnavailableError(sessionId);
  }
  if (raw.status === 'line_too_large') {
    modeHookForTest?.({
      op: 'restore',
      filePath,
      mode: 'fallback',
      reason: raw.status,
    });
    return { kind: 'fallback' };
  }
  if (raw.status === 'replay_too_large') {
    modeHookForTest?.({
      op: 'restore',
      filePath,
      mode: 'rust',
      stdoutBytes: cmdResult.stdoutBytes,
    });
    throw createReplayTooLargeError(
      sessionId,
      snapshotSize,
      maxAllReplayBytes,
      raw.measuredBytes,
    );
  }
  if (
    !validateSelectRestoreOk(raw) ||
    !segmentsWithinBounds(raw, snapshotSize, maxLineBytes)
  ) {
    modeHookForTest?.({
      op: 'restore',
      filePath,
      mode: 'fallback',
      reason: 'invalid_restore_payload',
      stdoutBytes: cmdResult.stdoutBytes,
    });
    return { kind: 'fallback' };
  }

  modeHookForTest?.({
    op: 'restore',
    filePath,
    mode: 'rust',
    stdoutBytes: cmdResult.stdoutBytes,
  });

  addDaemonRequestAttribute(
    'qwen-code.daemon.session_restore.index_cache_state',
    'native_select',
  );
  addDaemonRequestAttribute(
    'qwen-code.daemon.session_restore.compression_selected',
    raw.compressionSelected,
  );
  addDaemonRequestAttribute(
    'qwen-code.daemon.session_restore.legacy_full_model_history',
    !raw.compressionSelected,
  );

  // Build role lookup structures and segment table from compact payload.
  const segmentsByUuid = new Map<string, readonly SegmentTuple[]>();
  const roleMaskByUuid = new Map<string, number>();
  const runtimeSelectedUuids: string[] = [];
  for (const [uuid, mask, segs] of raw.runtimeSelected) {
    segmentsByUuid.set(uuid, segs);
    roleMaskByUuid.set(uuid, mask);
    runtimeSelectedUuids.push(uuid);
  }
  for (const [uuid, segs] of raw.extraSegments) {
    if (!segmentsByUuid.has(uuid)) {
      segmentsByUuid.set(uuid, segs);
    }
  }

  const tokenUuid = raw.roles.tokenUuid ?? undefined;
  const attributionUuid = raw.roles.attributionUuid ?? undefined;
  const parentSessionUuid = raw.roles.parentSessionUuid ?? undefined;
  const sessionSourceUuid = raw.roles.sessionSourceUuid ?? undefined;
  const lastAssistantUuid = raw.roles.lastAssistantUuid ?? undefined;
  const sourcesUuid = raw.roles.sourcesUuid ?? undefined;
  const goalSet = new Set(raw.roles.goalUuids);
  const replayGoalSet = new Set(raw.roles.replayGoalUuids);
  const artifactUuids = raw.roles.artifactUuids;
  const artifactSet = new Set(artifactUuids);
  const replaySelection = raw.roles.replay;
  const replaySet = new Set(replaySelection?.uuids ?? []);

  const hasMetadataRole = (uuid: string): boolean => {
    const mask = roleMaskByUuid.get(uuid) ?? 0;
    return (
      uuid === parentSessionUuid ||
      uuid === sessionSourceUuid ||
      uuid === lastAssistantUuid ||
      (mask &
        (ROLE_SESSION_MODEL |
          ROLE_SESSION_APPROVAL_MODE |
          ROLE_SESSION_WORKFLOW_MODE)) !==
        0
    );
  };

  const apiHistory = new SessionApiHistoryAccumulator({
    recoverPendingNotifications: true,
  });
  const resumeTokenCounts = new ResumeTokenCountsAccumulator();
  const uiTelemetryEvents: UiEvent[] = [];
  const fileHistory = new SessionFileHistoryAccumulator();
  const artifacts = new SessionArtifactSnapshotAccumulator(sessionId);
  const sourceRecords: ChatRecord[] = [];
  const goalRecords: GoalRecoveryRecord[] = [];
  const goalStatePayloads = new Map<
    string,
    GoalStateRecordPayloadV2 | undefined
  >();
  const replayRecordsByUuid = new Map<string, ChatRecord>();
  let attributionSnapshot: AttributionSnapshot | undefined;
  let parentSessionId: string | undefined;
  let sourceType: string | undefined;
  let sourceId: string | undefined;
  let sessionModel: SessionModelRecordPayload | undefined;
  let sessionApprovalMode: SessionApprovalModeRecordPayload | undefined;
  let sessionWorkflowMode: SessionWorkflowModeRecordPayload | undefined;
  let lastAssistantModel: string | undefined;
  let firstRecordSeen = false;
  const deferredPreReadRecords = new Map<string, ChatRecord>();

  const dispatchRecord = (record: ChatRecord): void => {
    const mask = roleMaskByUuid.get(record.uuid) ?? 0;
    if ((mask & ROLE_MODEL) !== 0 || record.uuid === sessionSourceUuid) {
      apiHistory.add(record);
    }
    if (record.uuid === tokenUuid) resumeTokenCounts.add(record);
    if ((mask & ROLE_UI_TELEMETRY) !== 0) {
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
    } else if ((mask & ROLE_SESSION_MODEL) !== 0) {
      if (isValidSessionModelPayload(record.systemPayload)) {
        sessionModel = record.systemPayload;
      }
    } else if ((mask & ROLE_SESSION_WORKFLOW_MODE) !== 0) {
      if (isValidSessionWorkflowModePayload(record.systemPayload)) {
        sessionWorkflowMode = { enabled: record.systemPayload.enabled };
      }
    } else if ((mask & ROLE_SESSION_APPROVAL_MODE) !== 0) {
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
    if ((mask & ROLE_FILE_HISTORY) !== 0) {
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
    if ((mask & ROLE_REPLAY) !== 0 || replaySet.has(record.uuid)) {
      replayRecordsByUuid.set(record.uuid, record);
    }
  };

  const preReadUuids = Array.from(
    new Set([raw.firstRecordUuid, ...raw.roles.goalUuids]),
  );
  const selectedReadsStartedAt = performance.now();
  const handle = await openRegularTranscriptFile(filePath, readOptions.signal);
  if (!handle) {
    throw createSnapshotUnavailableError(sessionId);
  }
  const expectedSessionId = path.basename(filePath, '.jsonl');
  let selectedGoalRecovery: ReturnType<typeof selectGoalRecoveryFromRecords>;
  try {
    await forEachSelectedRecordBatched({
      handle,
      filePath,
      expectedSessionId,
      uuids: preReadUuids,
      segmentsByUuid,
      createSnapshotUnavailableError,
      onSelectedLineRead,
      signal: readOptions.signal,
      onRecord: async (record) => {
        if (record.uuid === raw.firstRecordUuid) {
          if (
            readOptions.validateFirstRecord &&
            !(await readOptions.validateFirstRecord(record))
          ) {
            throw createSnapshotUnavailableError(sessionId);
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
        const mask = roleMaskByUuid.get(record.uuid) ?? 0;
        const needsDeferredDispatch =
          (mask & (ROLE_MODEL | ROLE_UI_TELEMETRY | ROLE_FILE_HISTORY)) !== 0 ||
          record.uuid === tokenUuid ||
          record.uuid === attributionUuid ||
          hasMetadataRole(record.uuid) ||
          artifactSet.has(record.uuid) ||
          record.uuid === sourcesUuid;
        if (needsDeferredDispatch) {
          if (
            record.uuid === raw.firstRecordUuid &&
            artifactSet.has(record.uuid)
          ) {
            artifacts.add(record);
          } else {
            deferredPreReadRecords.set(record.uuid, record);
          }
        }
      },
    });
    if (!firstRecordSeen) {
      throw createSnapshotUnavailableError(sessionId);
    }

    selectedGoalRecovery = selectGoalRecoveryFromRecords(goalRecords);
    const preReadSet = new Set(preReadUuids);
    const remainingUuids = Array.from(
      new Set([
        ...runtimeSelectedUuids,
        ...artifactUuids,
        ...(sourcesUuid ? [sourcesUuid] : []),
      ]),
    ).filter(
      (uuid) => !preReadSet.has(uuid) || deferredPreReadRecords.has(uuid),
    );

    await forEachSelectedRecordBatched({
      handle,
      filePath,
      expectedSessionId,
      uuids: remainingUuids,
      segmentsByUuid,
      preloadedRecords: deferredPreReadRecords,
      createSnapshotUnavailableError,
      onSelectedLineRead,
      signal: readOptions.signal,
      onRecord: dispatchRecord,
    });
  } finally {
    addDaemonRequestAttribute(
      'qwen-code.daemon.session_restore.stage.selected_record_read_ms',
      Math.round(performance.now() - selectedReadsStartedAt),
    );
    await handle.close().catch(() => {});
  }

  let persistedTitle: ReturnType<typeof readSessionTitleInfoFromFileSync>;
  try {
    persistedTitle = readSessionTitleInfoFromFileSync(filePath);
  } catch (error) {
    if (isFileMissingError(error)) {
      throw createSnapshotUnavailableError(sessionId);
    }
    throw error;
  }
  const customTitle = persistedTitle.title;
  const titleSource = persistedTitle.source;

  const deletedTelemetry: TelemetryDeletionIds = {};
  for (const field of TELEMETRY_DELETION_FIELDS) {
    const ids = raw.deletedTelemetry[field];
    if (ids && ids.length > 0) deletedTelemetry[field] = [...ids];
  }
  const sidecarTelemetryRecords = filterActiveTelemetrySidecarRecords(
    await readSessionTelemetrySidecarRecords(
      sessionTelemetrySidecarPath(path.dirname(filePath), sessionId),
    ),
    {
      sessionId,
      activeUuids: new Set([
        ...runtimeSelectedUuids,
        ...segmentsByUuid.keys(),
        ...(replaySelection?.uuids ?? []),
        raw.leafUuid,
        raw.firstRecordUuid,
      ]),
      deletedTelemetry,
      resolveRootAgentToolOwner: createRootAgentToolOwnerResolver(
        path.resolve(path.dirname(filePath), '..'),
        sessionId,
      ),
    },
  );
  uiTelemetryEvents.push(
    ...collectReplayUiTelemetryEvents(sidecarTelemetryRecords),
  );
  const replayRecords = replaySelection
    ? replaySelection.uuids
        .map((uuid) => replayRecordsByUuid.get(uuid))
        .filter((record): record is ChatRecord => record !== undefined)
    : [];
  const replayAnchorRecordId = replayRecords[0]?.uuid;
  if (replayRecords.length > 0 && sidecarTelemetryRecords.length > 0) {
    const replayUuids = new Set(replayRecords.map((record) => record.uuid));
    const replaySidecar = sidecarTelemetryRecords.filter((record) =>
      record.parentUuid === null
        ? replayUuids.has(raw.firstRecordUuid)
        : replayUuids.has(record.parentUuid),
    );
    if (replaySidecar.length > 0) {
      replayRecords.splice(
        0,
        replayRecords.length,
        ...mergeTelemetryRecordsIntoMessages(replayRecords, replaySidecar),
      );
    }
  }
  const replayGoalRecords = replaySelection
    ? goalRecords.filter((record) => replayGoalSet.has(record.uuid))
    : [];
  const replayGoalRecoverySourceUuid = replaySelection
    ? selectGoalRecoveryFromRecords(replayGoalRecords).sourceUuid
    : selectedGoalRecovery.sourceUuid;

  let replay: SessionRestoreReplayPage | undefined;
  if (replaySelection) {
    const goalStateUuid = replaySelection.goalStateBeforeUuid ?? undefined;
    const goalState = goalStateUuid
      ? goalStatePayloads.get(goalStateUuid)
      : undefined;
    const replayPresentUuids = new Set(replayRecords.map((r) => r.uuid));
    const replayBranchPoints = buildBranchPointsObject(
      replaySelection.branchPoints,
      replayPresentUuids,
    );
    replay = {
      records: replayRecords,
      gaps: [...raw.gaps],
      hasMore: replaySelection.hasMore,
      ...(replaySelection.hasMore && replayAnchorRecordId
        ? { anchorRecordId: replayAnchorRecordId }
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

  const executionSnapshot = {
    filePath,
    ...fileIdentity,
    size: snapshotSize,
    lastUpdated,
  };
  const executionEngine: SessionExecutionEngineState =
    raw.executionEngine.status === 'verified'
      ? {
          status: 'verified',
          sessionId,
          snapshot: executionSnapshot,
          engine: raw.executionEngine.engine,
          recorded: raw.executionEngine.recorded,
        }
      : {
          status: 'unavailable',
          sessionId,
          snapshot: executionSnapshot,
          reason: raw.executionEngine.reason,
        };

  const resolvedStartTime = raw.startTime ?? lastUpdated;
  const restoreStartTime = raw.firstRecordTimestamp ?? resolvedStartTime;
  const goalTurnCounts = await goalTurnCountsFromNativeTranscript(
    filePath,
    sessionId,
    raw.leafUuid,
    readOptions.signal,
  );
  const goalStateTurnCount = selectedGoalRecovery.sourceUuid
    ? goalTurnCounts?.get(selectedGoalRecovery.sourceUuid)
    : undefined;
  const goalCursorId =
    selectedGoalRecovery.recovery.kind === 'v2'
      ? selectedGoalRecovery.recovery.payload.snapshot.goal?.evidenceCursor
          .recordId
      : undefined;
  const goalCursorTurnCount =
    typeof goalCursorId === 'string'
      ? goalTurnCounts?.get(goalCursorId)
      : undefined;

  const runtime: SessionRuntimeResumeState = {
    apiHistory: apiHistory.finish(),
    ...(completedToolCallIds.length > 0 ? { completedToolCallIds } : {}),
    ...(restoredTokenCounts ? { resumeTokenCounts: restoredTokenCounts } : {}),
    uiTelemetryEvents,
    ...(attributionSnapshot ? { attributionSnapshot } : {}),
    ...(raw.gaps.length > 0 ? { historyGaps: [...raw.gaps] } : {}),
    recording: {
      lastCompletedUuid: raw.leafUuid,
      ...apiHistory.getSummaryTurnState(),
      turnParentUuids: [...raw.turnState.turnParentUuids],
      turnPromptIds: raw.turnState.turnPromptIds.map((v) => v ?? undefined),
      turnDaemonPromptIds: raw.turnState.turnDaemonPromptIds.map(
        (v) => v ?? undefined,
      ),
      ...deletedTelemetry,
      ...(customTitle !== undefined ? { customTitle } : {}),
      ...(titleSource !== undefined ? { titleSource } : {}),
      ...(parentSessionId !== undefined ? { parentSessionId } : {}),
      ...(sourceType !== undefined ? { sourceType } : {}),
      ...(sourceId !== undefined ? { sourceId } : {}),
      ...(sessionModel !== undefined ? { sessionModel } : {}),
      ...(sessionApprovalMode !== undefined ? { sessionApprovalMode } : {}),
      ...(sessionWorkflowMode !== undefined ? { sessionWorkflowMode } : {}),
      ...(selectedGoalRecovery.recovery.kind === 'v2'
        ? {
            goalState: selectedGoalRecovery.recovery.payload,
            ...(goalStateTurnCount !== undefined &&
            selectedGoalRecovery.sourceUuid
              ? {
                  goalStateAnchor: {
                    recordUuid: selectedGoalRecovery.sourceUuid,
                    turnCount: goalStateTurnCount,
                    ...(goalCursorTurnCount !== undefined
                      ? { cursorTurnCount: goalCursorTurnCount }
                      : {}),
                  },
                }
              : {}),
          }
        : {}),
      ...(lastAssistantModel !== undefined ? { lastAssistantModel } : {}),
      ...(executionEngine.status === 'verified' && executionEngine.recorded
        ? { executionEngine: executionEngine.engine }
        : {}),
    },
    ...(restoredFileHistory
      ? { fileHistorySnapshots: restoredFileHistory }
      : {}),
    ...restoreSessionSources(sourceRecords, sessionId),
    ...(artifactSnapshot ? { artifactSnapshot } : {}),
    ...(artifacts.warningList().length > 0
      ? { artifactJournalWarnings: artifacts.warningList() }
      : {}),
    sourceReadComplete: true,
    goalRecords,
    ...(selectedGoalRecovery.sourceUuid
      ? { goalRecoverySourceUuid: selectedGoalRecovery.sourceUuid }
      : {}),
    initialTurn: Math.max(
      raw.turnState.initialTurn,
      getLatestSessionPromptTurn(
        deletedTelemetry.deletedTelemetryPromptIds ?? [],
        sessionId,
      ) ?? 0,
    ),
    backgroundNotificationTaskIds: [
      ...raw.turnState.backgroundNotificationTaskIds,
    ],
    pendingBackgroundNotificationTaskIds:
      apiHistory.getPendingBackgroundNotificationTaskIds(),
  };

  if (
    !(await hasSnapshotSignature(
      filePath,
      fileIdentity,
      snapshotSize,
      lastUpdated,
    ))
  ) {
    throw createSnapshotUnavailableError(sessionId);
  }

  // Mirror the legacy precedence: a sidecar snapshot outranks any JSONL one,
  // and the selector only ever sees the JSONL.
  const sidecarAttribution = await readSessionAttributionSidecarAsync(
    sessionAttributionSidecarPath(path.dirname(filePath), sessionId),
  );
  if (sidecarAttribution) {
    runtime.attributionSnapshot = sidecarAttribution.snapshot;
  }

  await writeRecentPageSelection(deps, raw, segmentsByUuid).catch(
    (error: unknown) => {
      debugLogger.debug(`Recent page cache write skipped: ${String(error)}`);
    },
  );
  readOptions.signal?.throwIfAborted();

  return {
    kind: 'ok',
    projection: {
      sessionId,
      filePath,
      startTime: restoreStartTime,
      lastUpdated,
      runtime,
      executionEngine,
      ...(replay ? { replay } : {}),
    },
  };
}

export interface NativePageSelectDeps {
  readonly runtimeBaseDir?: string;
  readonly sessionId: string;
  readonly filePath: string;
  readonly fileIdentity: SessionTranscriptFileIdentity;
  readonly snapshotSize: number;
  readonly lastUpdated: string;
  readonly cursor: SessionTranscriptCursorState | undefined;
  readonly frozenLeafUuid: string | undefined;
  readonly direction: 'forward' | 'backward';
  readonly limit: number;
  readonly maxBytes: number | undefined;
  readonly expandedPageBytes: number;
  readonly maxLineBytes: number;
  readonly acquireBuildPermit: (signal?: AbortSignal) => Promise<() => void>;
  readonly beforeRecordId: string | undefined;
  readonly atRecordId: string | undefined;
  readonly cursorVersion: SessionTranscriptCursorState['v'];
  readonly signal?: AbortSignal;
  readonly onSelectedLineRead?: (
    offset: number,
    length: number,
  ) => void | Promise<void>;
  readonly createEmptyTranscriptError: (sessionId: string) => Error;
  readonly createSnapshotUnavailableError: (sessionId: string) => Error;
  readonly createInvalidCursorError: () => Error;
  readonly createInvalidTurnAnchorError: () => Error;
}

export type NativePageSelectResult =
  | { readonly kind: 'ok'; readonly page: SessionTranscriptRecordPage }
  | { readonly kind: 'fallback' };

function verifyAtRecordIsNavigationTurn(
  fragments: readonly ChatRecord[],
): boolean {
  const first = fragments[0];
  if (!first) return false;
  if (navigationKindForRecord(first) !== undefined) return true;
  const navigationTextSuppressed =
    first.subtype === 'cron' ||
    projectUserTranscriptForDisplay(first).displayText !== undefined;
  for (let i = 1; i < fragments.length; i++) {
    const frag = fragments[i]!;
    const projected = {
      ...frag,
      type: first.type,
      subtype: first.subtype,
      systemPayload: navigationTextSuppressed
        ? { displayText: '', hookContext: '' }
        : undefined,
    } as ChatRecord;
    if (navigationKindForRecord(projected) !== undefined) return true;
  }
  return false;
}

const MAX_RECENT_PAGE_CACHE_BYTES = 256 * 1024;

async function writeRecentPageSelection(
  deps: NativeRestoreSelectDeps,
  raw: RawSelectRestoreOk,
  segmentsByUuid: ReadonlyMap<string, readonly SegmentTuple[]>,
): Promise<void> {
  const {
    runtimeBaseDir,
    sessionId,
    filePath,
    fileIdentity,
    snapshotSize,
    lastUpdated,
    options,
    replayLimit,
    replayMaxBytes,
    expandedPageBytes,
    maxLineBytes,
  } = deps;
  const replaySelection = raw.roles.replay;
  if (
    !runtimeBaseDir ||
    options.replay.kind !== 'recent' ||
    options.replay.hideInheritedHistory ||
    !replaySelection ||
    isPersistedTranscriptIndexCacheDisabled() ||
    snapshotSize < getPersistedTranscriptIndexCacheMinBytes()
  ) {
    return;
  }

  // Restore runs in the ACP child, while Serve reads the same tail page
  // in the daemon. Share only the selection, never the decoded records.
  const selected = new Set(replaySelection.uuids);
  if (replaySelection.goalStateBeforeUuid !== null) {
    selected.add(replaySelection.goalStateBeforeUuid);
  }
  const segments: SegmentEntryTuple[] = [];
  for (const uuid of selected) {
    const offsets = segmentsByUuid.get(uuid);
    if (!offsets) return;
    segments.push([uuid, offsets]);
  }
  const page: RawSelectPageOk = {
    version: 1,
    status: 'ok',
    leafUuid: raw.leafUuid,
    startTime: raw.startTime,
    gaps: raw.gaps,
    replayCount: raw.stats.replayCount,
    pageStartPosition: raw.stats.replayCount,
    nextPosition: replaySelection.nextPosition,
    hasMore: replaySelection.hasMore,
    pageUuids: replaySelection.uuids,
    goalStateBeforeUuid: replaySelection.goalStateBeforeUuid,
    branchPoints: replaySelection.branchPoints,
    segments,
  };
  const body = JSON.stringify({
    sessionId,
    limit: replayLimit,
    maxBytes: replayMaxBytes,
    expandedPageBytes,
    maxLineBytes,
    page,
  });
  const bytes = Buffer.byteLength(body);
  if (bytes <= MAX_RECENT_PAGE_CACHE_BYTES) {
    await publishPersistedCacheFile({
      runtimeBaseDir,
      targetPath: persistedTranscriptIndexCachePath(
        runtimeBaseDir,
        filePath,
        '.page',
      ),
      filePath,
      fileIdentity,
      snapshotSize,
      lastUpdated,
      serialized: serializePersistedCacheEnvelope(deps, body, bytes),
    });
  }
}

async function readRecentPageSelection(deps: NativePageSelectDeps) {
  const { runtimeBaseDir, filePath, snapshotSize, signal } = deps;
  if (
    !runtimeBaseDir ||
    deps.direction !== 'backward' ||
    deps.cursor !== undefined ||
    deps.frozenLeafUuid !== undefined ||
    deps.beforeRecordId !== undefined ||
    deps.atRecordId !== undefined ||
    snapshotSize < getPersistedTranscriptIndexCacheMinBytes() ||
    isPersistedTranscriptIndexCacheDisabled()
  ) {
    return undefined;
  }
  const cached = await readAuthenticatedPersistedCacheBody({
    runtimeBaseDir,
    cachePath: persistedTranscriptIndexCachePath(
      runtimeBaseDir,
      filePath,
      '.page',
    ),
    filePath,
    fileIdentity: deps.fileIdentity,
    snapshotSize,
    lastUpdated: deps.lastUpdated,
    minPrefixSize: snapshotSize,
    maxBodyBytes: MAX_RECENT_PAGE_CACHE_BYTES,
    signal,
  });
  if (cached.kind !== 'body' || !cached.isExact) {
    return undefined;
  }
  let body: unknown;
  try {
    body = JSON.parse(cached.bodyText);
  } catch {
    return undefined;
  }
  if (
    !isObjectRecord(body) ||
    body['sessionId'] !== deps.sessionId ||
    body['limit'] !== deps.limit ||
    body['maxBytes'] !== deps.maxBytes ||
    body['expandedPageBytes'] !== deps.expandedPageBytes ||
    body['maxLineBytes'] !== deps.maxLineBytes ||
    !validateSelectPageOk(body['page']) ||
    !segmentsWithinBounds(body['page'], snapshotSize, deps.maxLineBytes)
  ) {
    return undefined;
  }
  return { kind: 'ok' as const, parsed: body['page'], stdoutBytes: 0 };
}

export async function tryReadPageWithRustSelect(
  deps: NativePageSelectDeps,
): Promise<NativePageSelectResult> {
  const {
    sessionId,
    filePath,
    fileIdentity,
    snapshotSize,
    lastUpdated,
    cursor,
    frozenLeafUuid,
    direction,
    limit,
    maxBytes,
    expandedPageBytes,
    maxLineBytes,
    beforeRecordId,
    atRecordId,
    cursorVersion,
    signal,
    onSelectedLineRead,
    createEmptyTranscriptError,
    createSnapshotUnavailableError,
    createInvalidCursorError,
    createInvalidTurnAnchorError,
  } = deps;

  const args: string[] = [
    'select-transcript-page',
    filePath,
    '--session-id',
    sessionId,
    '--snapshot-size',
    String(snapshotSize),
    '--direction',
    direction,
    '--limit',
    String(limit),
    '--expanded-page-bytes',
    String(expandedPageBytes),
    '--max-line-bytes',
    String(maxLineBytes),
  ];
  if (fileIdentity.dev !== 0 || fileIdentity.ino !== 0) {
    args.push(
      '--expected-dev',
      String(fileIdentity.dev),
      '--expected-ino',
      String(fileIdentity.ino),
    );
  }
  if (maxBytes !== undefined) {
    args.push('--max-bytes', String(maxBytes));
  }
  if (cursor?.position !== undefined) {
    args.push('--position', String(cursor.position));
  }
  if (!cursor && beforeRecordId !== undefined) {
    args.push('--before-record-id', beforeRecordId);
  }
  if (!cursor && atRecordId !== undefined) {
    args.push('--at-record-id', atRecordId);
  }
  if (frozenLeafUuid !== undefined) {
    args.push('--expected-leaf-uuid', frozenLeafUuid);
  }

  const cached = await readRecentPageSelection(deps);
  signal?.throwIfAborted();
  const cmdResult =
    cached ??
    (await runNativeSelectCommand<RawSelectPageOk>(deps, args, signal));
  if (cmdResult.kind === 'fallback') {
    modeHookForTest?.({
      op: 'page',
      filePath,
      mode: 'fallback',
      reason: cmdResult.reason,
    });
    return { kind: 'fallback' };
  }

  const raw = cmdResult.parsed;
  if (raw.status === 'fallback') {
    modeHookForTest?.({
      op: 'page',
      filePath,
      mode: 'fallback',
      reason: raw.reason ?? 'rust_fallback',
      stdoutBytes: cmdResult.stdoutBytes,
    });
    return { kind: 'fallback' };
  }
  if (raw.status === 'empty') {
    modeHookForTest?.({
      op: 'page',
      filePath,
      mode: 'rust',
      stdoutBytes: cmdResult.stdoutBytes,
    });
    throw createEmptyTranscriptError(sessionId);
  }
  if (raw.status === 'line_too_large') {
    modeHookForTest?.({
      op: 'page',
      filePath,
      mode: 'fallback',
      reason: raw.status,
    });
    return { kind: 'fallback' };
  }
  if (raw.status === 'leaf_changed') {
    modeHookForTest?.({
      op: 'page',
      filePath,
      mode: 'rust',
      stdoutBytes: cmdResult.stdoutBytes,
    });
    throw createSnapshotUnavailableError(sessionId);
  }
  if (raw.status === 'invalid_cursor') {
    if (!cursor && beforeRecordId !== undefined && beforeRecordId.length > 0) {
      const sidecarTelemetry = await readSessionTelemetrySidecarRecords(
        sessionTelemetrySidecarPath(path.dirname(filePath), sessionId),
        (record) =>
          record.sessionId === sessionId && record.uuid === beforeRecordId,
      );
      signal?.throwIfAborted();
      if (sidecarTelemetry.length > 0) {
        modeHookForTest?.({
          op: 'page',
          filePath,
          mode: 'fallback',
          reason: 'telemetry_sidecar_before_record_id',
          stdoutBytes: cmdResult.stdoutBytes,
        });
        return { kind: 'fallback' };
      }
    }
    modeHookForTest?.({
      op: 'page',
      filePath,
      mode: 'rust',
      stdoutBytes: cmdResult.stdoutBytes,
    });
    throw createInvalidCursorError();
  }
  if (raw.status === 'invalid_turn_anchor') {
    modeHookForTest?.({
      op: 'page',
      filePath,
      mode: 'rust',
      stdoutBytes: cmdResult.stdoutBytes,
    });
    throw createInvalidTurnAnchorError();
  }
  if (
    !validateSelectPageOk(raw) ||
    (!cached &&
      !segmentsWithinBounds(
        raw,
        snapshotSize,
        maxLineBytes,
        cursor ? undefined : atRecordId,
      ))
  ) {
    modeHookForTest?.({
      op: 'page',
      filePath,
      mode: 'fallback',
      reason: 'invalid_page_payload',
      stdoutBytes: cmdResult.stdoutBytes,
    });
    return { kind: 'fallback' };
  }

  modeHookForTest?.({
    op: 'page',
    filePath,
    mode: cached ? 'cache' : 'rust',
    stdoutBytes: cmdResult.stdoutBytes,
  });

  const segmentsByUuid = new Map<string, readonly SegmentTuple[]>();
  for (const [uuid, segs] of raw.segments) {
    segmentsByUuid.set(uuid, segs);
  }

  const opened = await openRegularTranscriptFileWithStat(filePath, { signal });
  if (!opened) {
    throw createSnapshotUnavailableError(sessionId);
  }
  const { handle, stats } = opened;
  const expectedSessionId = path.basename(filePath, '.jsonl');
  const records: ChatRecord[] = [];
  let backwardGoalState: GoalStateRecordPayloadV2 | undefined;
  let preloadedAtRecord: Map<string, ChatRecord> | undefined;
  try {
    if (
      cached &&
      (stats.dev !== fileIdentity.dev ||
        stats.ino !== fileIdentity.ino ||
        stats.size < snapshotSize ||
        (stats.size === snapshotSize &&
          new Date(stats.mtimeMs).toISOString() !== lastUpdated))
    ) {
      throw createSnapshotUnavailableError(sessionId);
    }
    if (!cursor && atRecordId !== undefined) {
      const atSegs = segmentsByUuid.get(atRecordId);
      if (!atSegs || atSegs.length === 0) {
        throw createInvalidTurnAnchorError();
      }
      const atFragments: ChatRecord[] = [];
      const lineCache: { value?: CachedPhysicalLine } = {};
      for (let i = 0; i < atSegs.length; i++) {
        const [offset, length] = atSegs[i]!;
        if (onSelectedLineRead) {
          atFragments.push(
            ...(await readSegmentRecords(
              handle,
              filePath,
              { offset, length, sequence: i, fragmentIndex: 0 },
              atRecordId,
              lineCache,
              createSnapshotUnavailableError,
              onSelectedLineRead,
            )),
          );
        } else {
          atFragments.push(
            await readSingleSegmentRecordFast(
              handle,
              filePath,
              expectedSessionId,
              offset,
              length,
              atRecordId,
              createSnapshotUnavailableError,
            ),
          );
        }
      }
      if (!verifyAtRecordIsNavigationTurn(atFragments)) {
        throw createInvalidTurnAnchorError();
      }
      preloadedAtRecord = new Map([
        [atRecordId, aggregateTranscriptRecordFragments(atFragments)],
      ]);
    }

    const budgetTracker = new RestoredPageBudgetTracker(
      restoredPageByteBudget(maxBytes, expandedPageBytes),
      atRecordId,
    );
    const readUuids =
      direction === 'backward' ? [...raw.pageUuids].reverse() : raw.pageUuids;
    await forEachSelectedRecordBatched({
      handle,
      filePath,
      expectedSessionId,
      uuids: readUuids,
      segmentsByUuid,
      preloadedRecords: preloadedAtRecord,
      createSnapshotUnavailableError,
      onSelectedLineRead,
      signal,
      onRecord: (record) => {
        if (!budgetTracker.accept(record)) return false;
        records.push(record);
        return undefined;
      },
    });
    budgetTracker.finish();
    if (budgetTracker.wasTrimmed) {
      modeHookForTest?.({
        op: 'page',
        filePath,
        mode: 'fallback',
        reason: 'restored_page_budget',
        stdoutBytes: cmdResult.stdoutBytes,
      });
      return { kind: 'fallback' };
    }
    if (direction === 'backward') records.reverse();

    if (raw.goalStateBeforeUuid !== null) {
      const goalSegs = segmentsByUuid.get(raw.goalStateBeforeUuid);
      if (goalSegs && goalSegs.length > 0) {
        const lineCache: { value?: CachedPhysicalLine } = {};
        const goalRecord = await readAggregatedRecordFromTupleSegments(
          handle,
          filePath,
          expectedSessionId,
          raw.goalStateBeforeUuid,
          goalSegs,
          lineCache,
          createSnapshotUnavailableError,
          onSelectedLineRead,
        );
        if (goalRecord) {
          backwardGoalState = parseGoalStateRecordPayloadV2(
            goalRecord.systemPayload,
          );
        }
      }
    }
  } finally {
    await handle.close().catch(() => {});
  }

  if (records.length > 0) {
    const sidecarTelemetry = await readSessionTelemetrySidecarRecords(
      sessionTelemetrySidecarPath(path.dirname(filePath), sessionId),
    );
    const pageTelemetry = selectPageTelemetrySidecarRecords(
      sidecarTelemetry,
      records,
      sessionId,
    );
    if (pageTelemetry.length > 0) {
      // Rust select-page does not carry deletion tombstones or root-agent
      // ownership metadata; fall back to the indexed JS path so deleted or
      // abandoned-branch sidecar telemetry cannot be resurrected.
      modeHookForTest?.({
        op: 'page',
        filePath,
        mode: 'fallback',
        reason: 'telemetry_sidecar_page_filter',
        stdoutBytes: cmdResult.stdoutBytes,
      });
      return { kind: 'fallback' };
    }
  }

  const resolvedStartTime = raw.startTime ?? lastUpdated;
  const presentUuids = new Set(records.map((r) => r.uuid));
  const pageBranchPoints = buildBranchPointsObject(
    raw.branchPoints,
    presentUuids,
  );
  const nextCursorState: SessionTranscriptCursorState | undefined = raw.hasMore
    ? {
        v: cursorVersion,
        sessionId,
        fileIdentity,
        snapshotSize,
        position: raw.nextPosition,
        ...(direction === 'backward' ? { direction: 'backward' as const } : {}),
        leafUuid: raw.leafUuid,
        startTime: resolvedStartTime,
        lastUpdated,
      }
    : undefined;

  debugLogger.debug(
    `native read page session=${sessionId} start=${raw.pageStartPosition} ` +
      `nextPosition=${raw.nextPosition} records=${records.length} ` +
      `hasMore=${raw.hasMore}`,
  );

  return {
    kind: 'ok',
    page: {
      sessionId,
      filePath,
      records,
      gaps: [...raw.gaps],
      hasMore: raw.hasMore,
      ...(direction === 'backward' ? { direction: 'backward' as const } : {}),
      ...(nextCursorState ? { nextCursorState } : {}),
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
      startTime: resolvedStartTime,
      lastUpdated,
      ...(pageBranchPoints
        ? { branchPointsByAssistantUuid: pageBranchPoints }
        : {}),
      ...(atRecordId !== undefined
        ? {
            targetRecordId: atRecordId,
            hasOlder: raw.pageStartPosition > 0,
          }
        : {}),
    },
  };
}

async function goalTurnCountsFromNativeTranscript(
  filePath: string,
  sessionId: string,
  leafUuid: string,
  signal?: AbortSignal,
): Promise<Map<string, number> | undefined> {
  try {
    signal?.throwIfAborted();
    const handle = await openRegularTranscriptFile(filePath, signal);
    if (!handle) return undefined;
    const byUuid = new Map<
      string,
      {
        parentUuid: string | null;
        hint: ReturnType<typeof getSessionTurnRecordHint>;
      }
    >();
    const stream = handle.createReadStream({ encoding: 'utf8' });
    const lines = readline.createInterface({
      input: stream,
      crlfDelay: Infinity,
    });
    try {
      for await (const line of lines) {
        signal?.throwIfAborted();
        if (!line.trim()) continue;
        for (const value of jsonl.parseLineTolerant<unknown>(line, filePath)) {
          const record = validateTranscriptRecord(value).record;
          if (!record || record.sessionId !== sessionId) continue;
          byUuid.set(record.uuid, {
            parentUuid: record.parentUuid,
            hint: getSessionTurnRecordHint(
              record as unknown as Parameters<
                typeof getSessionTurnRecordHint
              >[0],
              sessionId,
            ),
          });
        }
      }
    } finally {
      lines.close();
      stream.destroy();
      await handle.close();
    }
    const chain: Array<{
      uuid: string;
      hint: ReturnType<typeof getSessionTurnRecordHint>;
    }> = [];
    const seen = new Set<string>();
    let uuid: string | null = leafUuid;
    while (uuid && !seen.has(uuid)) {
      seen.add(uuid);
      const entry = byUuid.get(uuid);
      if (!entry) break;
      chain.push({ uuid, hint: entry.hint });
      uuid = entry.parentUuid;
    }
    const counts = new Map<string, number>();
    const turns = new SessionTurnStateAccumulator(sessionId);
    for (const item of chain.reverse()) {
      turns.addHint(item.hint);
      counts.set(item.uuid, turns.finish().turnParentUuids.length);
    }
    return counts;
  } catch {
    return undefined;
  }
}
