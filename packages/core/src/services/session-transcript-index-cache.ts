/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Part } from '@google/genai';
import { createDebugLogger } from '../utils/debugLogger.js';
import type { HistoryGap } from '../utils/conversation-chain.js';
import {
  TELEMETRY_DELETION_FIELDS,
  type TelemetryDeletionIds,
} from '../utils/message-group-deletion.js';
import {
  isSameProcess,
  readPidNamespaceId,
  readProcStartToken,
} from '../utils/process-liveness.js';
import type {
  TranscriptRecordInput,
  TranscriptRecordType,
} from '../utils/transcript-records.js';
import {
  parseBranchCheckpointPayload,
  type BranchPointRecord,
} from './branch-points.js';
import type { ChatRecord } from './chatRecordingService.js';
import type {
  SessionExecutionEngine,
  SessionExecutionEngineAccumulatorSnapshot,
  SessionExecutionEngineState,
} from './session-execution-engine.js';
import {
  isValidPrefixChunkDigest,
  PREFIX_CHUNK_SIZE,
  toPrefixChunkDigest,
  type FinalizedPrefixHashState,
  type PrefixChunkDigest,
} from './session-transcript-prefix-hash.js';
import {
  executePersistedCacheEvictions,
  extractPersistedCacheSessionKey,
  parseVersionedPersistedCacheFilename,
  prunePersistedCacheSnapshotSizeMemo,
  resetPersistedCacheSnapshotSizeMemoForTest,
  resolvePersistedCacheSnapshotSize,
  resolvePersistedDiskCacheLimits,
  touchPersistedCacheOnHit,
  type PersistedDiskCacheEntry,
} from './session-transcript-disk-cache-eviction.js';
import { runOrSchedulePersistedTranscriptWrite } from './session-transcript-persist-scheduler.js';
import type { SessionTurnRecordHint } from './session-turn-state.js';

export type PersistedTranscriptNavigationTurnKind =
  | 'prompt'
  | 'realtime'
  | 'scheduled';

export interface PersistedTranscriptFileIdentity {
  dev: number;
  ino: number;
}

export function makeTranscriptSnapshotCacheKey(
  filePath: string,
  fileIdentity: PersistedTranscriptFileIdentity,
  snapshotSize: number,
  lastUpdated: string,
): string {
  // `lastUpdated` (file mtime) is part of the key so an in-place rewrite that
  // preserves the inode AND byte length (e.g. `rsync --inplace`, a redaction
  // pass) still invalidates cached snapshot entries instead of serving stale
  // byte offsets that now point at different records.
  return `${filePath}:${fileIdentity.dev}:${fileIdentity.ino}:${snapshotSize}:${lastUpdated}`;
}

export interface PersistedRecordSegment {
  offset: number;
  length: number;
  sequence: number;
  fragmentIndex: number;
}

export interface PersistedPhysicalRecordHint {
  uuid: string;
  parentUuid: string | null;
  type: TranscriptRecordInput['type'];
  subtype?: TranscriptRecordInput['subtype'];
}

export interface PersistedUuidIndexEntry {
  parentUuid: string | null;
  lastUserPromptAt?: string;
  sessionIdMatchesFile: boolean;
  type: ChatRecord['type'];
  subtype?: TranscriptRecordInput['subtype'];
  inherited: boolean;
  sideTaskSource: boolean;
  apiHistoryCompressionCandidate: boolean;
  backgroundNotificationReplayTaskId?: string;
  resumeTokenCountsCandidate: boolean;
  attributionSnapshotCandidate: boolean;
  uiTelemetryCandidate: boolean;
  goalRecoveryCandidate: boolean;
  turnHint: SessionTurnRecordHint;
  navigationKind?: PersistedTranscriptNavigationTurnKind;
  navigationOrdinal?: number;
  navigationTimestamp?: string;
  navigationTextSuppressed: boolean;
  assistantPreviewCandidate: boolean;
  turnResultPromptId?: string;
  daemonPromptId?: string;
  segments: PersistedRecordSegment[];
}

export interface PersistedTranscriptNavigationTurnHint {
  turnId: string;
  replayPosition: number;
  kind: PersistedTranscriptNavigationTurnKind;
  timestamp?: string;
  promptId?: string;
  finalAssistantRecordId?: string;
}

export interface PersistedTranscriptIndex {
  executionEngine: SessionExecutionEngineState;
  filePath: string;
  fileIdentity: PersistedTranscriptFileIdentity;
  snapshotSize: number;
  leafUuid: string;
  firstRecordUuid: string;
  physicalRecords: PersistedPhysicalRecordHint[];
  deletedTelemetry?: Partial<
    Record<keyof TelemetryDeletionIds, ReadonlySet<string>>
  >;
  sourceReadComplete: boolean;
  runtimeUuids: string[];
  replayUuids: string[];
  navigationTurns: PersistedTranscriptNavigationTurnHint[];
  goalStatePositions: number[];
  gaps: HistoryGap[];
  restoreStartTime: string;
  startTime: string;
  lastUpdated: string;
  byUuid: Map<string, PersistedUuidIndexEntry>;
  branchPointsByAssistantUuid: ReadonlyMap<string, string>;
  projectedRecords?: ReadonlyMap<string, ChatRecord>;
}

export interface PersistedIncrementalIndexState
  extends FinalizedPrefixHashState {
  chunkDigest?: PrefixChunkDigest;
  branchPointRecords: Map<string, BranchPointRecord>;
  executionEngine: SessionExecutionEngineAccumulatorSnapshot;
  firstRecordTimestamp?: string;
  rawStartTime?: string;
  loopEstimatedBytes: number;
  endsWithNewline: boolean;
}

export interface HydratedPersistedTranscriptIndex {
  index: PersistedTranscriptIndex;
  incrementalState?: PersistedIncrementalIndexState;
}

export interface PersistedIndexCacheLimits {
  maxFiles?: number;
  maxTotalBytes?: number;
  maxFileBytes?: number;
}

export interface PersistedIndexHeapBudget {
  maxIndexBuildBytes: number;
  maxHeapGrowthBytes: number;
  transientHeapPressure: boolean;
}

export interface PersistedIndexHeaderV2 {
  filePath: string;
  fileIdentity: PersistedTranscriptFileIdentity;
  snapshotSize: number;
  lastUpdated: string;
  estimatedIndexBytes: number;
  bodySha256: string;
}

export const PERSISTED_INDEX_CACHE_VERSION = 4;
export const PERSISTED_INDEX_CACHE_MIN_SNAPSHOT_BYTES = 1 * 1024 * 1024;
export const PERSISTED_INDEX_CACHE_MAX_FILE_BYTES = 32 * 1024 * 1024;
export const PERSISTED_INDEX_CACHE_MAX_FILES = 256;
export const PERSISTED_INDEX_CACHE_MAX_TOTAL_BYTES = 512 * 1024 * 1024;
const HEADER_PEEK_BYTES = 16384;
const STALE_TEMP_FILE_AGE_MS = 5 * 60 * 1000;
const STALE_LOCK_FILE_AGE_MS = 30 * 1000;
const LOCK_OWNER_GRACE_AGE_MS = 2 * 1000;
const LOCK_ACQUIRE_TIMEOUT_MS = 250;
const LOCK_RELEASE_MAX_ATTEMPTS = 4;
const LOCK_RELEASE_RETRY_BASE_MS = 10;
const PENDING_RELEASE_RETRY_INITIAL_MS = 50;
const PENDING_RELEASE_RETRY_MAX_MS = 1000;
const MAX_PENDING_RELEASE_BG_RETRIES = 60;
const PENDING_RELEASE_RECOVERY_COOLDOWN_MS = 1000;
const MAX_PENDING_RELEASE_LOCKS = 32;
const MAX_RECLAIM_GUARD_HOPS = 32;
const DISABLE_ENV_VAR = 'QWEN_DISABLE_PERSISTED_TRANSCRIPT_INDEX_CACHE';
const CACHE_SUBDIR = path.join('cache', 'transcript-index');
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const HEX_EVEN_RE = /^(?:[0-9a-f]{2})*$/;

// Read fs.constants lazily at file-open time so test files that mock `node:fs`
// without exporting `constants` do not throw when importing this module.
function getOpenFlags(mode: 'read' | 'createExclusive'): number {
  const c = fs.constants as Partial<typeof fs.constants> | undefined;
  const nofollow = c?.O_NOFOLLOW ?? 0;
  if (mode === 'read') return (c?.O_RDONLY ?? 0) | nofollow;
  return (c?.O_CREAT ?? 0) | (c?.O_EXCL ?? 0) | (c?.O_WRONLY ?? 0) | nofollow;
}

const RECORD_TYPES: readonly TranscriptRecordType[] = [
  'user',
  'assistant',
  'tool_result',
  'system',
];
const RECORD_TYPE_TO_CODE = new Map<TranscriptRecordType, number>(
  RECORD_TYPES.map((t, i) => [t, i]),
);

export const NAV_KINDS: readonly PersistedTranscriptNavigationTurnKind[] = [
  'prompt',
  'realtime',
  'scheduled',
];
const NAV_KIND_TO_CODE = new Map<PersistedTranscriptNavigationTurnKind, number>(
  NAV_KINDS.map((k, i) => [k, i]),
);

const debugLogger = createDebugLogger('SESSION_TRANSCRIPT');

let minSnapshotBytesForTest: number | undefined;
let disabledForTest: boolean | undefined;
let limitsForTest: PersistedIndexCacheLimits | undefined;
let bodyDecodeHookForTest:
  | ((filePath: string) => void | Promise<void>)
  | undefined;
let beforePublishLockHookForTest:
  | ((filePath: string, snapshotSize: number) => void | Promise<void>)
  | undefined;
let insidePublishLockHookForTest:
  | ((filePath: string, snapshotSize: number) => void | Promise<void>)
  | undefined;
let lockWriteHookForTest:
  | ((lockPath: string) => void | Promise<void>)
  | undefined;
let releaseLockReadHookForTest:
  | ((lockPath: string) => void | Promise<void>)
  | undefined;
let headerReadHookForTest:
  | ((cachePath: string) => void | Promise<void>)
  | undefined;
let inspectLockReadHookForTest:
  | ((lockPath: string) => void | Promise<void>)
  | undefined;
let lookupEntryHookForTest: ((filePath: string) => void) | undefined;
let evictUnlinkHookForTest:
  | ((entryPath: string) => void | Promise<void>)
  | undefined;

interface PendingRetryConfigForTest {
  maxBgRetries?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  recoveryCooldownMs?: number;
}

let pendingRetryConfigForTest: PendingRetryConfigForTest | undefined;

interface PendingReleaseEntry {
  handle: PublishLockHandle;
  inFlight: Promise<ReleaseLockOutcome> | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
  backoffMs: number;
  bgRetries: number;
}

interface CacheDirMaintenanceRequest {
  keepFilename: string;
  maxFiles: number;
  maxTotalBytes: number;
}

const pendingReleaseLocks = new Map<string, PendingReleaseEntry>();
let activePublishLockSlots = 0;
let lastPendingRecoveryKickMs = 0;
const inFlightMaintenanceByDir = new Map<string, Promise<void>>();
const queuedMaintenanceByDir = new Map<string, CacheDirMaintenanceRequest>();

export function resetPersistedTranscriptIndexCacheConfigForTest(): void {
  minSnapshotBytesForTest = undefined;
  disabledForTest = undefined;
  limitsForTest = undefined;
  bodyDecodeHookForTest = undefined;
  beforePublishLockHookForTest = undefined;
  insidePublishLockHookForTest = undefined;
  lockWriteHookForTest = undefined;
  releaseLockReadHookForTest = undefined;
  headerReadHookForTest = undefined;
  inspectLockReadHookForTest = undefined;
  lookupEntryHookForTest = undefined;
  evictUnlinkHookForTest = undefined;
  pendingRetryConfigForTest = undefined;
  for (const entry of pendingReleaseLocks.values()) {
    if (entry.retryTimer !== null) {
      clearTimeout(entry.retryTimer);
      entry.retryTimer = null;
    }
  }
  pendingReleaseLocks.clear();
  activePublishLockSlots = 0;
  lastPendingRecoveryKickMs = 0;
  queuedMaintenanceByDir.clear();
  resetPersistedCacheSnapshotSizeMemoForTest();
}

export function setPersistedTranscriptIndexPendingRetryConfigForTest(
  config: PendingRetryConfigForTest | undefined,
): void {
  pendingRetryConfigForTest = config;
}

export async function flushPersistedTranscriptIndexMaintenanceForTest(): Promise<void> {
  while (inFlightMaintenanceByDir.size > 0) {
    await Promise.allSettled(Array.from(inFlightMaintenanceByDir.values()));
  }
}

export function setPersistedTranscriptIndexCacheMinBytesForTest(
  bytes: number | undefined,
): void {
  minSnapshotBytesForTest = bytes;
}

export function setPersistedTranscriptIndexCacheDisabledForTest(
  disabled: boolean | undefined,
): void {
  disabledForTest = disabled;
}

export function setPersistedTranscriptIndexCacheLimitsForTest(
  limits: PersistedIndexCacheLimits | undefined,
): void {
  limitsForTest = limits;
}

export function setPersistedTranscriptIndexBodyDecodeHookForTest(
  hook: ((filePath: string) => void | Promise<void>) | undefined,
): void {
  bodyDecodeHookForTest = hook;
}

export function setPersistedTranscriptIndexBeforePublishLockHookForTest(
  hook:
    | ((filePath: string, snapshotSize: number) => void | Promise<void>)
    | undefined,
): void {
  beforePublishLockHookForTest = hook;
}

export function setPersistedTranscriptIndexInsidePublishLockHookForTest(
  hook:
    | ((filePath: string, snapshotSize: number) => void | Promise<void>)
    | undefined,
): void {
  insidePublishLockHookForTest = hook;
}

export function setPersistedTranscriptIndexLockWriteHookForTest(
  hook: ((lockPath: string) => void | Promise<void>) | undefined,
): void {
  lockWriteHookForTest = hook;
}

export function setPersistedTranscriptIndexReleaseReadHookForTest(
  hook: ((lockPath: string) => void | Promise<void>) | undefined,
): void {
  releaseLockReadHookForTest = hook;
}

export function setPersistedTranscriptIndexHeaderReadHookForTest(
  hook: ((cachePath: string) => void | Promise<void>) | undefined,
): void {
  headerReadHookForTest = hook;
}

export function setPersistedTranscriptIndexInspectLockReadHookForTest(
  hook: ((lockPath: string) => void | Promise<void>) | undefined,
): void {
  inspectLockReadHookForTest = hook;
}

export function setPersistedTranscriptIndexLookupEntryHookForTest(
  hook: ((filePath: string) => void) | undefined,
): void {
  lookupEntryHookForTest = hook;
}

export function setPersistedTranscriptIndexEvictUnlinkHookForTest(
  hook: ((entryPath: string) => void | Promise<void>) | undefined,
): void {
  evictUnlinkHookForTest = hook;
}

export function isPersistedTranscriptIndexCacheDisabled(): boolean {
  if (disabledForTest !== undefined) return disabledForTest;
  const raw = process.env[DISABLE_ENV_VAR]?.trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

export function getPersistedTranscriptIndexCacheMinBytes(): number {
  return minSnapshotBytesForTest ?? PERSISTED_INDEX_CACHE_MIN_SNAPSHOT_BYTES;
}

function getEffectiveLimits(): {
  maxFiles: number;
  maxTotalBytes: number;
  maxFileBytes: number;
} {
  return resolvePersistedDiskCacheLimits({
    defaults: {
      maxFiles: PERSISTED_INDEX_CACHE_MAX_FILES,
      maxTotalBytes: PERSISTED_INDEX_CACHE_MAX_TOTAL_BYTES,
      maxFileBytes: PERSISTED_INDEX_CACHE_MAX_FILE_BYTES,
    },
    env: process.env,
    overrides: limitsForTest,
  });
}

export function getPersistedTranscriptIndexCacheLimitsForTest(): {
  maxFiles: number;
  maxTotalBytes: number;
  maxFileBytes: number;
} {
  return getEffectiveLimits();
}

export function persistedTranscriptIndexCacheDir(
  runtimeBaseDir: string,
): string {
  return path.join(runtimeBaseDir, CACHE_SUBDIR);
}

export function persistedTranscriptIndexCachePath(
  runtimeBaseDir: string,
  filePath: string,
  // A short-lived page is independently evictable from the full index pair.
  variant: '' | '.page' = '',
): string {
  const digest = crypto.createHash('sha256').update(filePath).digest('hex');
  return path.join(
    persistedTranscriptIndexCacheDir(runtimeBaseDir),
    `${digest}${variant}.v${PERSISTED_INDEX_CACHE_VERSION}.json`,
  );
}

export function persistedTranscriptTurnProjectionCachePath(
  runtimeBaseDir: string,
  filePath: string,
): string {
  const digest = crypto.createHash('sha256').update(filePath).digest('hex');
  return path.join(
    persistedTranscriptIndexCacheDir(runtimeBaseDir),
    `${digest}.v${PERSISTED_INDEX_CACHE_VERSION}.proj.json`,
  );
}

export function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isNonNegativeFileId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

export function isIsoTimestamp(value: unknown): value is string {
  if (!isNonEmptyString(value)) return false;
  return Number.isFinite(Date.parse(value));
}

function isEngine(value: unknown): value is SessionExecutionEngine {
  return value === 'legacy' || value === 'managed';
}

type PersistedUuidFlagFields = Pick<
  PersistedUuidIndexEntry,
  | 'sessionIdMatchesFile'
  | 'inherited'
  | 'sideTaskSource'
  | 'apiHistoryCompressionCandidate'
  | 'resumeTokenCountsCandidate'
  | 'attributionSnapshotCandidate'
  | 'uiTelemetryCandidate'
  | 'goalRecoveryCandidate'
  | 'navigationTextSuppressed'
  | 'assistantPreviewCandidate'
>;

function encodeFlags(entry: PersistedUuidFlagFields): number {
  return (
    (entry.sessionIdMatchesFile ? 1 : 0) |
    (entry.inherited ? 2 : 0) |
    (entry.sideTaskSource ? 4 : 0) |
    (entry.apiHistoryCompressionCandidate ? 8 : 0) |
    (entry.resumeTokenCountsCandidate ? 16 : 0) |
    (entry.attributionSnapshotCandidate ? 32 : 0) |
    (entry.uiTelemetryCandidate ? 64 : 0) |
    (entry.goalRecoveryCandidate ? 128 : 0) |
    (entry.navigationTextSuppressed ? 256 : 0) |
    (entry.assistantPreviewCandidate ? 512 : 0)
  );
}

export const VALID_PERSISTED_UUID_FLAGS_MASK = encodeFlags({
  sessionIdMatchesFile: true,
  inherited: true,
  sideTaskSource: true,
  apiHistoryCompressionCandidate: true,
  resumeTokenCountsCandidate: true,
  attributionSnapshotCandidate: true,
  uiTelemetryCandidate: true,
  goalRecoveryCandidate: true,
  navigationTextSuppressed: true,
  assistantPreviewCandidate: true,
});

function encodeTurnHint(hint: SessionTurnRecordHint): unknown[] | null {
  if (
    !hint.countsAsUserPrompt &&
    hint.promptTurn === undefined &&
    hint.turnParentUuid === undefined &&
    hint.turnPromptId === undefined &&
    hint.turnDaemonPromptId === undefined &&
    hint.backgroundNotificationTaskId === undefined &&
    hint.hookTurn === undefined
  ) {
    return null;
  }
  return [
    hint.countsAsUserPrompt ? 1 : 0,
    hint.promptTurn ?? null,
    hint.turnParentUuid === undefined ? null : [hint.turnParentUuid],
    hint.turnPromptId ?? null,
    hint.turnDaemonPromptId ?? null,
    hint.backgroundNotificationTaskId ?? null,
    hint.hookTurn ? [hint.hookTurn.promptId, hint.hookTurn.parentUuid] : null,
  ];
}

function decodeTurnHint(raw: unknown): SessionTurnRecordHint | undefined {
  if (raw === null || raw === undefined) {
    return { countsAsUserPrompt: false };
  }
  if (!Array.isArray(raw) || raw.length !== 7) return undefined;
  const [c, pt, tpu, tpid, tdpi, bg, ht] = raw;
  if (c !== 0 && c !== 1) return undefined;
  const hint: SessionTurnRecordHint = { countsAsUserPrompt: c === 1 };
  if (pt !== null) {
    if (!isNonNegativeInt(pt)) return undefined;
    hint.promptTurn = pt;
  }
  if (tpu !== null) {
    if (!Array.isArray(tpu) || tpu.length !== 1) return undefined;
    const val = tpu[0];
    if (val !== null && typeof val !== 'string') return undefined;
    hint.turnParentUuid = val;
  }
  if (tpid !== null) {
    if (typeof tpid !== 'string') return undefined;
    hint.turnPromptId = tpid;
  }
  if (tdpi !== null) {
    if (typeof tdpi !== 'string') return undefined;
    hint.turnDaemonPromptId = tdpi;
  }
  if (bg !== null) {
    if (typeof bg !== 'string') return undefined;
    hint.backgroundNotificationTaskId = bg;
  }
  if (ht !== null) {
    if (!Array.isArray(ht) || ht.length !== 2) return undefined;
    if (
      !isNonEmptyString(ht[0]) ||
      (ht[1] !== null && typeof ht[1] !== 'string')
    ) {
      return undefined;
    }
    hint.hookTurn = { promptId: ht[0], parentUuid: ht[1] };
  }
  return hint;
}

function encodeBranchParts(
  parts: readonly Part[] | undefined,
): unknown[] | null {
  if (!parts || parts.length === 0) return null;
  const out: unknown[] = [];
  for (const part of parts) {
    if (part.functionCall) {
      out.push([
        1,
        part.functionCall.id ?? null,
        part.functionCall.name ?? null,
      ]);
    } else if (part.functionResponse) {
      out.push([
        2,
        part.functionResponse.id ?? null,
        part.functionResponse.name ?? null,
      ]);
    } else if (part.text === 'visible') {
      out.push([0]);
    }
  }
  return out.length > 0 ? out : null;
}

function decodeBranchParts(raw: unknown): Part[] | undefined | null {
  if (raw === null) return undefined;
  if (!Array.isArray(raw)) return null;
  const parts: Part[] = [];
  for (const item of raw) {
    if (!Array.isArray(item) || item.length === 0) return null;
    if (item[0] === 0 && item.length === 1) {
      parts.push({ text: 'visible' });
    } else if ((item[0] === 1 || item[0] === 2) && item.length === 3) {
      const id = item[1];
      const name = item[2];
      if (
        (id !== null && typeof id !== 'string') ||
        (name !== null && typeof name !== 'string')
      ) {
        return null;
      }
      const obj = {
        ...(id !== null ? { id } : {}),
        ...(name !== null ? { name } : {}),
      };
      parts.push(
        item[0] === 1 ? { functionCall: obj } : { functionResponse: obj },
      );
    } else {
      return null;
    }
  }
  return parts;
}

export function parseHeaderLine(
  line: string,
  expectedFilePath: string,
): PersistedIndexHeaderV2 | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const obj = parsed as Record<string, unknown>;
  if (obj['v'] !== PERSISTED_INDEX_CACHE_VERSION) return undefined;
  if (obj['fp'] !== expectedFilePath) return undefined;
  const rawId = obj['id'];
  if (
    !Array.isArray(rawId) ||
    rawId.length !== 2 ||
    !isNonNegativeFileId(rawId[0]) ||
    !isNonNegativeFileId(rawId[1])
  ) {
    return undefined;
  }
  const snapshotSize = obj['sz'];
  const lastUpdated = obj['lu'];
  const estimatedIndexBytes = obj['est'];
  const bodySha256 = obj['sha256'];
  if (
    !isNonNegativeInt(snapshotSize) ||
    snapshotSize === 0 ||
    !isIsoTimestamp(lastUpdated) ||
    !isNonNegativeInt(estimatedIndexBytes) ||
    typeof bodySha256 !== 'string' ||
    !SHA256_HEX_RE.test(bodySha256)
  ) {
    return undefined;
  }
  return {
    filePath: expectedFilePath,
    fileIdentity: { dev: rawId[0], ino: rawId[1] },
    snapshotSize,
    lastUpdated,
    estimatedIndexBytes,
    bodySha256,
  };
}

function canonicalHeaderPayload(fields: {
  filePath: string;
  fileIdentity: PersistedTranscriptFileIdentity;
  snapshotSize: number;
  lastUpdated: string;
  estimatedIndexBytes: number;
}): string {
  return JSON.stringify({
    v: PERSISTED_INDEX_CACHE_VERSION,
    fp: fields.filePath,
    id: [fields.fileIdentity.dev, fields.fileIdentity.ino],
    sz: fields.snapshotSize,
    lu: fields.lastUpdated,
    est: fields.estimatedIndexBytes,
  });
}

export function computeEnvelopeIntegritySha256(
  fields: {
    filePath: string;
    fileIdentity: PersistedTranscriptFileIdentity;
    snapshotSize: number;
    lastUpdated: string;
    estimatedIndexBytes: number;
  },
  body: string | Buffer,
): string {
  const hash = crypto
    .createHash('sha256')
    .update(canonicalHeaderPayload(fields), 'utf8')
    .update('\n', 'utf8');
  if (typeof body === 'string') {
    hash.update(body, 'utf8');
  } else {
    hash.update(body);
  }
  return hash.digest('hex');
}

export function encodeChunkDigestFields(
  digest: PrefixChunkDigest | undefined,
  snapshotSize: number,
): { cs: number; cr: string; fch: string } | undefined {
  if (
    !isValidPrefixChunkDigest(digest, snapshotSize) ||
    digest.chunkSize !== PREFIX_CHUNK_SIZE
  ) {
    return undefined;
  }
  return {
    cs: digest.chunkSize,
    cr: digest.chunkRoot,
    fch: digest.fullChunkHashes.toString('hex'),
  };
}

export function decodeChunkDigestFields(
  rec: Record<string, unknown>,
  snapshotSize: number,
): PrefixChunkDigest | undefined | null {
  const cs = rec['cs'];
  const cr = rec['cr'];
  const fch = rec['fch'];
  if (cs === undefined && cr === undefined && fch === undefined) {
    return undefined;
  }
  if (
    cs !== PREFIX_CHUNK_SIZE ||
    typeof cr !== 'string' ||
    !SHA256_HEX_RE.test(cr) ||
    typeof fch !== 'string' ||
    !HEX_EVEN_RE.test(fch)
  ) {
    return null;
  }
  const expectedFullHexLen = Math.floor(snapshotSize / cs) * 64;
  if (fch.length !== expectedFullHexLen) {
    return null;
  }
  const fullChunkHashes = Buffer.from(fch, 'hex');
  const digest: PrefixChunkDigest = {
    chunkSize: cs,
    totalLength: snapshotSize,
    fullChunkHashes,
    chunkRoot: cr,
  };
  return isValidPrefixChunkDigest(digest, snapshotSize) ? digest : null;
}

function encodeRecordTypeCode(type: ChatRecord['type']): number {
  const code = RECORD_TYPE_TO_CODE.get(type);
  if (code === undefined) {
    throw new Error(`Unknown persisted record type: ${String(type)}`);
  }
  return code;
}

export function encodeNavKindCode(
  kind: PersistedTranscriptNavigationTurnKind,
): number {
  const code = NAV_KIND_TO_CODE.get(kind);
  if (code === undefined) {
    throw new Error(`Unknown persisted navigation kind: ${String(kind)}`);
  }
  return code;
}

function encodeUuidIndexRuns(
  uuids: readonly string[],
  uuidToIdx: ReadonlyMap<string, number>,
): Array<number | [number, number]> {
  const runs: Array<number | [number, number]> = [];
  let i = 0;
  while (i < uuids.length) {
    const startIdx = uuidToIdx.get(uuids[i]!);
    if (startIdx === undefined) {
      throw new Error(`UUID missing from byUuid table: ${uuids[i]}`);
    }
    let count = 1;
    while (
      i + count < uuids.length &&
      uuidToIdx.get(uuids[i + count]!) === startIdx + count
    ) {
      count += 1;
    }
    if (count >= 2) {
      runs.push([startIdx, count]);
    } else {
      runs.push(startIdx);
    }
    i += count;
  }
  return runs;
}

function decodeUuidIndexRuns(
  raw: unknown,
  uuidList: readonly string[],
): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const maxLen = uuidList.length;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === 'number') {
      if (!isNonNegativeInt(item) || item >= maxLen || out.length >= maxLen) {
        return undefined;
      }
      out.push(uuidList[item]!);
    } else if (Array.isArray(item) && item.length === 2) {
      const [startIdx, count] = item;
      if (
        !isNonNegativeInt(startIdx) ||
        !isNonNegativeInt(count) ||
        count < 2 ||
        startIdx + count > maxLen ||
        out.length + count > maxLen
      ) {
        return undefined;
      }
      for (let j = 0; j < count; j++) {
        out.push(uuidList[startIdx + j]!);
      }
    } else {
      return undefined;
    }
  }
  return out;
}

function decodeUuidRef(
  raw: unknown,
  uuidList: readonly string[],
): string | null | undefined {
  if (raw === null) return null;
  if (typeof raw === 'number') {
    if (!isNonNegativeInt(raw) || raw >= uuidList.length) return undefined;
    return uuidList[raw]!;
  }
  if (typeof raw === 'string') return raw;
  return undefined;
}

function decodeSubtypeRef(
  raw: unknown,
  subs: readonly string[],
): string | null | undefined {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') {
    if (!isNonNegativeInt(raw) || raw >= subs.length) return undefined;
    return subs[raw]!;
  }
  return undefined;
}

export function serializePersistedTranscriptIndex(
  index: PersistedTranscriptIndex,
  incrementalState?: PersistedIncrementalIndexState,
  estimatedIndexBytes = 0,
): string {
  const subs: string[] = [];
  const subToIdx = new Map<string, number>();
  const internSubtype = (subtype: string): number => {
    let idx = subToIdx.get(subtype);
    if (idx === undefined) {
      idx = subs.length;
      subs.push(subtype);
      subToIdx.set(subtype, idx);
    }
    return idx;
  };

  const uuidToIdx = new Map<string, number>();
  const byEntries: Array<[string, PersistedUuidIndexEntry]> = [];
  for (const pair of index.byUuid) {
    uuidToIdx.set(pair[0], byEntries.length);
    byEntries.push(pair);
  }
  const encodeUuidRef = (uuid: string): number | string =>
    uuidToIdx.get(uuid) ?? uuid;

  const by: unknown[] = [];
  for (const [uuid, entry] of byEntries) {
    const flatSegments: number[] = [];
    for (const seg of entry.segments) {
      flatSegments.push(
        seg.offset,
        seg.length,
        seg.sequence,
        seg.fragmentIndex,
      );
    }
    const row: unknown[] = [
      uuid,
      entry.parentUuid === null ? null : encodeUuidRef(entry.parentUuid),
      encodeRecordTypeCode(entry.type),
      encodeFlags(entry),
      flatSegments,
      entry.subtype !== undefined ? internSubtype(entry.subtype) : null,
      entry.lastUserPromptAt ?? null,
      entry.navigationKind !== undefined
        ? encodeNavKindCode(entry.navigationKind)
        : null,
      entry.navigationOrdinal ?? null,
      entry.turnResultPromptId ?? null,
      entry.daemonPromptId ?? null,
      encodeTurnHint(entry.turnHint),
      entry.backgroundNotificationReplayTaskId ?? null,
      entry.navigationTimestamp ?? null,
    ];
    while (row.length > 5 && row[row.length - 1] === null) {
      row.pop();
    }
    by.push(row);
  }

  // Reconstruct physicalRecords from byUuid segments when sequence numbers form
  // a bijection over [0 .. physicalRecords.length - 1]; record sparse `po`
  // overrides only when a physical fragment differs from its byUuid entry.
  const physLen = index.physicalRecords.length;
  let physBijection = physLen > 0;
  const slotToUuidIdx = new Int32Array(physLen).fill(-1);
  let totalSegments = 0;
  if (physBijection) {
    for (let uIdx = 0; uIdx < byEntries.length; uIdx++) {
      const segs = byEntries[uIdx]![1].segments;
      totalSegments += segs.length;
      for (const seg of segs) {
        if (
          seg.sequence < 0 ||
          seg.sequence >= physLen ||
          slotToUuidIdx[seg.sequence] !== -1
        ) {
          physBijection = false;
          break;
        }
        slotToUuidIdx[seg.sequence] = uIdx;
      }
      if (!physBijection) break;
    }
    if (totalSegments !== physLen) {
      physBijection = false;
    }
  }

  let physOverrides: unknown[] | undefined;
  let explicitPhys: unknown[] | undefined;
  if (physBijection) {
    for (let seq = 0; seq < physLen; seq++) {
      const rec = index.physicalRecords[seq]!;
      const [byUuidKey, byEntry] = byEntries[slotToUuidIdx[seq]!]!;
      if (
        rec.uuid !== byUuidKey ||
        rec.parentUuid !== byEntry.parentUuid ||
        rec.type !== byEntry.type ||
        rec.subtype !== byEntry.subtype
      ) {
        physOverrides ??= [];
        physOverrides.push(
          rec.subtype !== undefined
            ? [
                seq,
                encodeUuidRef(rec.uuid),
                rec.parentUuid === null ? null : encodeUuidRef(rec.parentUuid),
                encodeRecordTypeCode(rec.type),
                internSubtype(rec.subtype),
              ]
            : [
                seq,
                encodeUuidRef(rec.uuid),
                rec.parentUuid === null ? null : encodeUuidRef(rec.parentUuid),
                encodeRecordTypeCode(rec.type),
              ],
        );
      }
    }
  } else {
    explicitPhys = index.physicalRecords.map((rec) =>
      rec.subtype !== undefined
        ? [
            encodeUuidRef(rec.uuid),
            rec.parentUuid === null ? null : encodeUuidRef(rec.parentUuid),
            encodeRecordTypeCode(rec.type),
            internSubtype(rec.subtype),
          ]
        : [
            encodeUuidRef(rec.uuid),
            rec.parentUuid === null ? null : encodeUuidRef(rec.parentUuid),
            encodeRecordTypeCode(rec.type),
          ],
    );
  }

  let del: Record<string, string[]> | undefined;
  if (index.deletedTelemetry) {
    for (const field of TELEMETRY_DELETION_FIELDS) {
      const ids = index.deletedTelemetry[field];
      if (ids && ids.size > 0) {
        del ??= {};
        del[field] = [...ids];
      }
    }
  }

  const rt = encodeUuidIndexRuns(index.runtimeUuids, uuidToIdx);
  const rpSameAsRt =
    index.replayUuids.length === index.runtimeUuids.length &&
    index.replayUuids.every((u, i) => u === index.runtimeUuids[i]);
  const rp = rpSameAsRt
    ? null
    : encodeUuidIndexRuns(index.replayUuids, uuidToIdx);

  const nav = index.navigationTurns.map((t) => [
    t.turnId,
    t.replayPosition,
    encodeNavKindCode(t.kind),
    t.promptId ?? null,
    t.finalAssistantRecordId ?? null,
  ]);

  const gaps = index.gaps.map((g) => [g.childUuid, g.missingParentUuid]);
  const bp = [...index.branchPointsByAssistantUuid.entries()];

  const eng =
    index.executionEngine.status === 'verified'
      ? [
          'v',
          index.executionEngine.sessionId,
          index.executionEngine.engine,
          index.executionEngine.recorded ? 1 : 0,
        ]
      : ['u', index.executionEngine.sessionId, index.executionEngine.reason];

  // Persist only one-way SHA-256 digests (prefixSha256 and/or chunk hashes);
  // never persist SHA-256 midstate tail buffers, which can retain up to 63 raw
  // bytes from the transcript tail.
  let inc: Record<string, unknown> | undefined;
  if (incrementalState) {
    const validSha = SHA256_HEX_RE.test(incrementalState.prefixSha256)
      ? incrementalState.prefixSha256
      : undefined;
    const chunkSource =
      incrementalState.chunkState ?? incrementalState.chunkDigest;
    const chunkFields = encodeChunkDigestFields(
      chunkSource ? toPrefixChunkDigest(chunkSource) : undefined,
      index.snapshotSize,
    );
    if (validSha !== undefined || chunkFields !== undefined) {
      const bpr: unknown[] = [];
      for (const rec of incrementalState.branchPointRecords.values()) {
        bpr.push([
          encodeUuidRef(rec.uuid),
          rec.parentUuid === null ? null : encodeUuidRef(rec.parentUuid),
          encodeRecordTypeCode(rec.type),
          rec.subtype !== undefined ? internSubtype(rec.subtype) : null,
          encodeBranchParts(rec.message?.parts),
          rec.systemPayload ?? null,
        ]);
      }
      inc = {
        ...(validSha !== undefined ? { sha: validSha } : {}),
        ...(chunkFields ?? {}),
        nl: incrementalState.endsWithNewline ? 1 : 0,
        leb: incrementalState.loopEstimatedBytes,
        ...(incrementalState.firstRecordTimestamp !== undefined
          ? { frt: incrementalState.firstRecordTimestamp }
          : {}),
        ...(incrementalState.rawStartTime !== undefined
          ? { rst: incrementalState.rawStartTime }
          : {}),
        ee: [
          incrementalState.executionEngine.engine ?? null,
          incrementalState.executionEngine.reason ?? null,
          incrementalState.executionEngine.hasRecords ? 1 : 0,
          incrementalState.executionEngine.complete ? 1 : 0,
        ],
        bpr,
      };
    }
  }

  const est = isNonNegativeInt(estimatedIndexBytes) ? estimatedIndexBytes : 0;
  const bodyJson = JSON.stringify({
    v: PERSISTED_INDEX_CACHE_VERSION,
    fp: index.filePath,
    id: [index.fileIdentity.dev, index.fileIdentity.ino],
    sz: index.snapshotSize,
    lu: index.lastUpdated,
    est,
    st: index.startTime,
    rst: index.restoreStartTime,
    leaf: index.leafUuid,
    first: index.firstRecordUuid,
    src: index.sourceReadComplete ? 1 : 0,
    eng,
    ...(subs.length > 0 ? { subs } : {}),
    ...(explicitPhys !== undefined
      ? { phys: explicitPhys }
      : { pl: physLen, ...(physOverrides ? { po: physOverrides } : {}) }),
    ...(del ? { del } : {}),
    rt,
    rp,
    nav,
    gsp: index.goalStatePositions,
    gaps,
    bp,
    by,
    ...(inc ? { inc } : {}),
  });
  return serializePersistedCacheEnvelope(index, bodyJson, est);
}

export function serializePersistedCacheEnvelope(
  index: Pick<
    PersistedIndexHeaderV2,
    'filePath' | 'fileIdentity' | 'snapshotSize' | 'lastUpdated'
  >,
  bodyJson: string,
  est: number,
): string {
  const bodySha256 = computeEnvelopeIntegritySha256(
    {
      filePath: index.filePath,
      fileIdentity: index.fileIdentity,
      snapshotSize: index.snapshotSize,
      lastUpdated: index.lastUpdated,
      estimatedIndexBytes: est,
    },
    bodyJson,
  );
  const headerJson = JSON.stringify({
    v: PERSISTED_INDEX_CACHE_VERSION,
    fp: index.filePath,
    id: [index.fileIdentity.dev, index.fileIdentity.ino],
    sz: index.snapshotSize,
    lu: index.lastUpdated,
    est,
    sha256: bodySha256,
  });
  return `${headerJson}\n${bodyJson}\n`;
}

function parsePersistedTranscriptIndexBody(
  bodyJson: string,
  header: PersistedIndexHeaderV2,
): HydratedPersistedTranscriptIndex | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyJson);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const obj = parsed as Record<string, unknown>;
  if (obj['v'] !== PERSISTED_INDEX_CACHE_VERSION) return undefined;
  if (obj['fp'] !== header.filePath) return undefined;

  const rawId = obj['id'];
  if (
    !Array.isArray(rawId) ||
    rawId.length !== 2 ||
    rawId[0] !== header.fileIdentity.dev ||
    rawId[1] !== header.fileIdentity.ino
  ) {
    return undefined;
  }
  const { fileIdentity, snapshotSize, lastUpdated } = header;
  if (
    obj['sz'] !== snapshotSize ||
    obj['lu'] !== lastUpdated ||
    obj['est'] !== header.estimatedIndexBytes
  ) {
    return undefined;
  }

  const startTime = obj['st'];
  const restoreStartTime = obj['rst'];
  if (!isIsoTimestamp(startTime) || !isIsoTimestamp(restoreStartTime)) {
    return undefined;
  }

  const leafUuid = obj['leaf'];
  const firstRecordUuid = obj['first'];
  if (!isNonEmptyString(leafUuid) || !isNonEmptyString(firstRecordUuid)) {
    return undefined;
  }
  const src = obj['src'];
  if (src !== 0 && src !== 1) return undefined;

  const rawEng = obj['eng'];
  if (!Array.isArray(rawEng)) return undefined;
  const snapshot = {
    filePath: header.filePath,
    dev: fileIdentity.dev,
    ino: fileIdentity.ino,
    size: snapshotSize,
    lastUpdated,
  };
  let executionEngine: SessionExecutionEngineState;
  if (
    rawEng[0] === 'v' &&
    rawEng.length === 4 &&
    isNonEmptyString(rawEng[1]) &&
    isEngine(rawEng[2]) &&
    (rawEng[3] === 0 || rawEng[3] === 1)
  ) {
    executionEngine = {
      sessionId: rawEng[1],
      snapshot,
      status: 'verified',
      engine: rawEng[2],
      recorded: rawEng[3] === 1,
    };
  } else if (
    rawEng[0] === 'u' &&
    rawEng.length === 3 &&
    isNonEmptyString(rawEng[1]) &&
    typeof rawEng[2] === 'string'
  ) {
    executionEngine = {
      sessionId: rawEng[1],
      snapshot,
      status: 'unavailable',
      reason: rawEng[2],
    };
  } else {
    return undefined;
  }

  const rawSubs = obj['subs'];
  let subs: string[] = [];
  if (rawSubs !== undefined) {
    if (
      !Array.isArray(rawSubs) ||
      !rawSubs.every((s): s is string => typeof s === 'string')
    ) {
      return undefined;
    }
    subs = rawSubs;
  }

  const rawBy = obj['by'];
  if (!Array.isArray(rawBy) || rawBy.length === 0) return undefined;
  const uuidList: string[] = [];
  const seenUuids = new Set<string>();
  for (const row of rawBy) {
    if (!Array.isArray(row) || row.length < 5 || row.length > 14) {
      return undefined;
    }
    const uuid = row[0];
    if (!isNonEmptyString(uuid) || seenUuids.has(uuid)) {
      return undefined;
    }
    seenUuids.add(uuid);
    uuidList.push(uuid);
  }

  const byUuid = new Map<string, PersistedUuidIndexEntry>();
  for (const row of rawBy as unknown[][]) {
    const uuid = row[0] as string;
    const parentUuid = decodeUuidRef(row[1], uuidList);
    const typeCode = row[2];
    const flags = row[3];
    const flatSegs = row[4];
    const subtype = row.length > 5 ? decodeSubtypeRef(row[5], subs) : null;
    const lastUserPromptAt = row.length > 6 ? row[6] : null;
    const navKindCode = row.length > 7 ? row[7] : null;
    const navOrdinal = row.length > 8 ? row[8] : null;
    const turnResultPromptId = row.length > 9 ? row[9] : null;
    const daemonPromptId = row.length > 10 ? row[10] : null;
    const rawTurnHint = row.length > 11 ? row[11] : null;
    const backgroundNotificationReplayTaskId = row[12];
    const navigationTimestamp = row[13];
    if (
      parentUuid === undefined ||
      typeof typeCode !== 'number' ||
      !Number.isInteger(typeCode) ||
      typeCode < 0 ||
      typeCode >= RECORD_TYPES.length ||
      !isNonNegativeInt(flags) ||
      flags > VALID_PERSISTED_UUID_FLAGS_MASK ||
      (flags & ~VALID_PERSISTED_UUID_FLAGS_MASK) !== 0 ||
      !Array.isArray(flatSegs) ||
      flatSegs.length === 0 ||
      flatSegs.length % 4 !== 0 ||
      subtype === undefined
    ) {
      return undefined;
    }
    const segments: PersistedRecordSegment[] = [];
    for (let i = 0; i < flatSegs.length; i += 4) {
      const offset = flatSegs[i];
      const length = flatSegs[i + 1];
      const sequence = flatSegs[i + 2];
      const fragmentIndex = flatSegs[i + 3];
      if (
        !isNonNegativeInt(offset) ||
        !isNonNegativeInt(length) ||
        length === 0 ||
        offset + length > snapshotSize ||
        !isNonNegativeInt(sequence) ||
        !isNonNegativeInt(fragmentIndex)
      ) {
        return undefined;
      }
      segments.push({ offset, length, sequence, fragmentIndex });
    }
    if (lastUserPromptAt !== null && typeof lastUserPromptAt !== 'string') {
      return undefined;
    }
    let navigationKind: PersistedTranscriptNavigationTurnKind | undefined;
    if (navKindCode !== null) {
      if (
        typeof navKindCode !== 'number' ||
        !Number.isInteger(navKindCode) ||
        navKindCode < 0 ||
        navKindCode >= NAV_KINDS.length
      ) {
        return undefined;
      }
      navigationKind = NAV_KINDS[navKindCode];
    }
    if (navOrdinal !== null && !isNonNegativeInt(navOrdinal)) return undefined;
    if (turnResultPromptId !== null && typeof turnResultPromptId !== 'string') {
      return undefined;
    }
    if (daemonPromptId !== null && typeof daemonPromptId !== 'string') {
      return undefined;
    }
    let bgTaskId: string | undefined;
    if (row.length === 13 || backgroundNotificationReplayTaskId != null) {
      if (!isNonEmptyString(backgroundNotificationReplayTaskId)) {
        return undefined;
      }
      bgTaskId = backgroundNotificationReplayTaskId;
    }
    if (
      navigationTimestamp !== undefined &&
      typeof navigationTimestamp !== 'string'
    )
      return undefined;
    const turnHint = decodeTurnHint(rawTurnHint);
    if (!turnHint) return undefined;

    byUuid.set(uuid, {
      parentUuid,
      sessionIdMatchesFile: (flags & 1) !== 0,
      type: RECORD_TYPES[typeCode]!,
      inherited: (flags & 2) !== 0,
      sideTaskSource: (flags & 4) !== 0,
      apiHistoryCompressionCandidate: (flags & 8) !== 0,
      resumeTokenCountsCandidate: (flags & 16) !== 0,
      attributionSnapshotCandidate: (flags & 32) !== 0,
      uiTelemetryCandidate: (flags & 64) !== 0,
      goalRecoveryCandidate: (flags & 128) !== 0,
      turnHint,
      navigationTextSuppressed: (flags & 256) !== 0,
      assistantPreviewCandidate: (flags & 512) !== 0,
      segments,
      ...(subtype !== null ? { subtype } : {}),
      ...(lastUserPromptAt !== null ? { lastUserPromptAt } : {}),
      ...(navigationKind !== undefined ? { navigationKind } : {}),
      ...(navOrdinal !== null ? { navigationOrdinal: navOrdinal } : {}),
      ...(navigationTimestamp !== undefined ? { navigationTimestamp } : {}),
      ...(turnResultPromptId !== null ? { turnResultPromptId } : {}),
      ...(daemonPromptId !== null ? { daemonPromptId } : {}),
      ...(bgTaskId !== undefined
        ? { backgroundNotificationReplayTaskId: bgTaskId }
        : {}),
    });
  }

  if (!byUuid.has(leafUuid) || !byUuid.has(firstRecordUuid)) {
    return undefined;
  }

  const physicalRecords: PersistedPhysicalRecordHint[] = [];
  const rawPl = obj['pl'];
  const rawPhys = obj['phys'];
  if (rawPl !== undefined && rawPhys === undefined) {
    let expectedSlots = 0;
    for (const entry of byUuid.values()) {
      expectedSlots += entry.segments.length;
    }
    if (!isNonNegativeInt(rawPl) || rawPl === 0 || rawPl !== expectedSlots) {
      return undefined;
    }
    const slots: Array<PersistedPhysicalRecordHint | undefined> = new Array(
      rawPl,
    );
    let filled = 0;
    for (const [uuid, entry] of byUuid) {
      for (const seg of entry.segments) {
        if (seg.sequence >= rawPl || slots[seg.sequence] !== undefined) {
          return undefined;
        }
        slots[seg.sequence] = {
          uuid,
          parentUuid: entry.parentUuid,
          type: entry.type,
          ...(entry.subtype !== undefined ? { subtype: entry.subtype } : {}),
        };
        filled += 1;
      }
    }
    if (filled !== rawPl) return undefined;
    const rawPo = obj['po'];
    if (rawPo !== undefined) {
      if (!Array.isArray(rawPo)) return undefined;
      for (const row of rawPo) {
        if (!Array.isArray(row) || (row.length !== 4 && row.length !== 5)) {
          return undefined;
        }
        const [seq, uuidRef, parentRef, typeCode, subtypeRef] = row;
        const uuid = decodeUuidRef(uuidRef, uuidList);
        const parentUuid = decodeUuidRef(parentRef, uuidList);
        const subtype =
          row.length === 5 ? decodeSubtypeRef(subtypeRef, subs) : null;
        if (
          !isNonNegativeInt(seq) ||
          seq >= rawPl ||
          !isNonEmptyString(uuid) ||
          parentUuid === undefined ||
          typeof typeCode !== 'number' ||
          !Number.isInteger(typeCode) ||
          typeCode < 0 ||
          typeCode >= RECORD_TYPES.length ||
          (row.length === 5 && (subtype === undefined || subtype === null))
        ) {
          return undefined;
        }
        slots[seq] = {
          uuid,
          parentUuid,
          type: RECORD_TYPES[typeCode]!,
          ...(row.length === 5 && subtype !== null ? { subtype } : {}),
        };
      }
    }
    for (let i = 0; i < rawPl; i++) {
      const slot = slots[i];
      if (!slot) return undefined;
      physicalRecords.push(slot);
    }
  } else if (
    rawPhys !== undefined &&
    rawPl === undefined &&
    obj['po'] === undefined
  ) {
    if (!Array.isArray(rawPhys) || rawPhys.length === 0) return undefined;
    for (const row of rawPhys) {
      if (!Array.isArray(row) || (row.length !== 3 && row.length !== 4)) {
        return undefined;
      }
      const [uuidRef, parentRef, typeCode, subtypeRef] = row;
      const uuid = decodeUuidRef(uuidRef, uuidList);
      const parentUuid = decodeUuidRef(parentRef, uuidList);
      const subtype =
        row.length === 4 ? decodeSubtypeRef(subtypeRef, subs) : null;
      if (
        !isNonEmptyString(uuid) ||
        parentUuid === undefined ||
        typeof typeCode !== 'number' ||
        !Number.isInteger(typeCode) ||
        typeCode < 0 ||
        typeCode >= RECORD_TYPES.length ||
        (row.length === 4 && (subtype === undefined || subtype === null))
      ) {
        return undefined;
      }
      physicalRecords.push({
        uuid,
        parentUuid,
        type: RECORD_TYPES[typeCode]!,
        ...(row.length === 4 && subtype !== null ? { subtype } : {}),
      });
    }
  } else {
    return undefined;
  }

  let deletedTelemetry:
    | Partial<Record<keyof TelemetryDeletionIds, ReadonlySet<string>>>
    | undefined;
  if (obj['del'] !== undefined) {
    const rawDel = obj['del'];
    if (
      typeof rawDel !== 'object' ||
      rawDel === null ||
      Array.isArray(rawDel)
    ) {
      return undefined;
    }
    const delRec = rawDel as Record<string, unknown>;
    const allowedFields = new Set<string>(TELEMETRY_DELETION_FIELDS);
    for (const k of Object.keys(delRec)) {
      if (!allowedFields.has(k)) return undefined;
    }
    for (const field of TELEMETRY_DELETION_FIELDS) {
      const ids = delRec[field];
      if (ids === undefined) continue;
      if (!Array.isArray(ids) || !ids.every(isNonEmptyString)) return undefined;
      if (ids.length > 0) {
        deletedTelemetry ??= {};
        deletedTelemetry[field] = new Set(ids);
      }
    }
  }

  const runtimeUuids = decodeUuidIndexRuns(obj['rt'], uuidList);
  if (!runtimeUuids) return undefined;
  const replayUuids =
    obj['rp'] === null
      ? [...runtimeUuids]
      : decodeUuidIndexRuns(obj['rp'], uuidList);
  if (!replayUuids) return undefined;

  const rawNav = obj['nav'];
  if (!Array.isArray(rawNav)) return undefined;
  const navigationTurns: PersistedTranscriptNavigationTurnHint[] = [];
  for (const row of rawNav) {
    if (!Array.isArray(row) || row.length !== 5) return undefined;
    const [turnId, replayPosition, kindCode, promptId, finalAssistantRecordId] =
      row;
    if (
      !isNonEmptyString(turnId) ||
      !byUuid.has(turnId) ||
      !isNonNegativeInt(replayPosition) ||
      replayPosition >= replayUuids.length ||
      typeof kindCode !== 'number' ||
      !Number.isInteger(kindCode) ||
      kindCode < 0 ||
      kindCode >= NAV_KINDS.length ||
      (promptId !== null && typeof promptId !== 'string') ||
      (finalAssistantRecordId !== null &&
        (!isNonEmptyString(finalAssistantRecordId) ||
          !byUuid.has(finalAssistantRecordId)))
    ) {
      return undefined;
    }
    const timestamp = byUuid.get(turnId)?.navigationTimestamp;
    navigationTurns.push({
      turnId,
      replayPosition,
      kind: NAV_KINDS[kindCode]!,
      ...(timestamp !== undefined ? { timestamp } : {}),
      ...(promptId !== null ? { promptId } : {}),
      ...(finalAssistantRecordId !== null ? { finalAssistantRecordId } : {}),
    });
  }

  const rawGsp = obj['gsp'];
  if (
    !Array.isArray(rawGsp) ||
    !rawGsp.every(
      (p): p is number => isNonNegativeInt(p) && p < replayUuids.length,
    )
  ) {
    return undefined;
  }

  const rawGaps = obj['gaps'];
  if (!Array.isArray(rawGaps)) return undefined;
  const gaps: HistoryGap[] = [];
  for (const row of rawGaps) {
    if (
      !Array.isArray(row) ||
      row.length !== 2 ||
      !isNonEmptyString(row[0]) ||
      !isNonEmptyString(row[1])
    ) {
      return undefined;
    }
    gaps.push({ childUuid: row[0], missingParentUuid: row[1] });
  }

  const rawBp = obj['bp'];
  if (!Array.isArray(rawBp)) return undefined;
  const branchPointsByAssistantUuid = new Map<string, string>();
  for (const row of rawBp) {
    if (
      !Array.isArray(row) ||
      row.length !== 2 ||
      !isNonEmptyString(row[0]) ||
      !byUuid.has(row[0]) ||
      !isNonEmptyString(row[1]) ||
      !byUuid.has(row[1])
    ) {
      return undefined;
    }
    branchPointsByAssistantUuid.set(row[0], row[1]);
  }

  let incrementalState: PersistedIncrementalIndexState | undefined;
  if (obj['inc'] !== undefined) {
    const rawInc = obj['inc'];
    if (
      typeof rawInc !== 'object' ||
      rawInc === null ||
      Array.isArray(rawInc)
    ) {
      return undefined;
    }
    const incRec = rawInc as Record<string, unknown>;
    const sha = incRec['sha'];
    const nl = incRec['nl'];
    const leb = incRec['leb'];
    const frt = incRec['frt'];
    const incRst = incRec['rst'];
    const rawEe = incRec['ee'];
    const rawBpr = incRec['bpr'];
    if (
      sha !== undefined &&
      (typeof sha !== 'string' || !SHA256_HEX_RE.test(sha))
    ) {
      return undefined;
    }
    const chunkDigest = decodeChunkDigestFields(incRec, snapshotSize);
    if (chunkDigest === null) return undefined;
    if (sha === undefined && chunkDigest === undefined) return undefined;
    if (
      (nl !== 0 && nl !== 1) ||
      !isNonNegativeInt(leb) ||
      (frt !== undefined && typeof frt !== 'string') ||
      (incRst !== undefined && typeof incRst !== 'string') ||
      !Array.isArray(rawEe) ||
      rawEe.length !== 4 ||
      (rawEe[0] !== null && !isEngine(rawEe[0])) ||
      (rawEe[1] !== null && typeof rawEe[1] !== 'string') ||
      (rawEe[2] !== 0 && rawEe[2] !== 1) ||
      (rawEe[3] !== 0 && rawEe[3] !== 1) ||
      !Array.isArray(rawBpr)
    ) {
      return undefined;
    }

    const branchPointRecords = new Map<string, BranchPointRecord>();
    for (const row of rawBpr) {
      if (!Array.isArray(row) || row.length !== 6) return undefined;
      const [uuidRef, parentRef, typeCode, subtypeRef, rawParts, rawPayload] =
        row;
      const uuid = decodeUuidRef(uuidRef, uuidList);
      const parentUuid = decodeUuidRef(parentRef, uuidList);
      const subtype = decodeSubtypeRef(subtypeRef, subs);
      if (
        !isNonEmptyString(uuid) ||
        branchPointRecords.has(uuid) ||
        parentUuid === undefined ||
        typeof typeCode !== 'number' ||
        !Number.isInteger(typeCode) ||
        typeCode < 0 ||
        typeCode >= RECORD_TYPES.length ||
        subtype === undefined
      ) {
        return undefined;
      }
      const parts = decodeBranchParts(rawParts);
      if (parts === null) return undefined;
      let checkpointPayload:
        | ReturnType<typeof parseBranchCheckpointPayload>
        | undefined;
      if (rawPayload !== null) {
        checkpointPayload = parseBranchCheckpointPayload(rawPayload);
        if (!checkpointPayload) return undefined;
      }
      branchPointRecords.set(uuid, {
        uuid,
        parentUuid,
        type: RECORD_TYPES[typeCode]!,
        ...(subtype !== null
          ? { subtype: subtype as BranchPointRecord['subtype'] }
          : {}),
        ...(parts !== undefined && parts.length > 0
          ? { message: { parts } }
          : {}),
        ...(checkpointPayload !== undefined
          ? { systemPayload: checkpointPayload }
          : {}),
      });
    }

    incrementalState = {
      branchPointRecords,
      executionEngine: {
        engine: rawEe[0] ?? undefined,
        reason: rawEe[1] ?? undefined,
        hasRecords: rawEe[2] === 1,
        complete: rawEe[3] === 1,
      },
      ...(frt !== undefined ? { firstRecordTimestamp: frt } : {}),
      ...(incRst !== undefined ? { rawStartTime: incRst } : {}),
      loopEstimatedBytes: leb,
      prefixSha256: sha ?? '',
      ...(chunkDigest ? { chunkDigest } : {}),
      endsWithNewline: nl === 1,
    };
  }

  return {
    index: {
      executionEngine,
      filePath: header.filePath,
      fileIdentity,
      snapshotSize,
      leafUuid,
      firstRecordUuid,
      physicalRecords,
      ...(deletedTelemetry ? { deletedTelemetry } : {}),
      sourceReadComplete: src === 1,
      runtimeUuids,
      replayUuids,
      navigationTurns,
      goalStatePositions: rawGsp,
      gaps,
      restoreStartTime,
      startTime,
      lastUpdated,
      byUuid,
      branchPointsByAssistantUuid,
    },
    ...(incrementalState ? { incrementalState } : {}),
  };
}

export function parsePersistedTranscriptIndex(
  raw: string,
  expectedFilePath: string,
): HydratedPersistedTranscriptIndex | undefined {
  const nl = raw.indexOf('\n');
  if (nl <= 0) return undefined;
  const headerLine = raw.slice(0, nl);
  const header = parseHeaderLine(headerLine, expectedFilePath);
  if (!header) return undefined;
  let bodyLine = raw.slice(nl + 1);
  if (bodyLine.endsWith('\n')) bodyLine = bodyLine.slice(0, -1);
  if (bodyLine.length === 0) return undefined;
  const actualSha256 = computeEnvelopeIntegritySha256(header, bodyLine);
  if (actualSha256 !== header.bodySha256) return undefined;
  return parsePersistedTranscriptIndexBody(bodyLine, header);
}

async function ensureSafeSubdir(dir: string): Promise<boolean> {
  try {
    const existing = await fsp.lstat(dir);
    return existing.isDirectory() && !existing.isSymbolicLink();
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
      return false;
    }
  }
  try {
    await fsp.mkdir(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== 'EEXIST') {
      return false;
    }
  }
  try {
    const st = await fsp.lstat(dir);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

async function ensureSafeCacheDir(
  runtimeBaseDir: string,
): Promise<string | undefined> {
  try {
    await fsp.mkdir(runtimeBaseDir, { recursive: true, mode: 0o700 });
  } catch {
    return undefined;
  }
  const parentCacheDir = path.join(runtimeBaseDir, 'cache');
  const cacheDir = persistedTranscriptIndexCacheDir(runtimeBaseDir);
  if (!(await ensureSafeSubdir(parentCacheDir))) return undefined;
  if (!(await ensureSafeSubdir(cacheDir))) return undefined;
  try {
    const [realBase, realCache] = await Promise.all([
      fsp.realpath(runtimeBaseDir),
      fsp.realpath(cacheDir),
    ]);
    const prefix = realBase.endsWith(path.sep)
      ? realBase
      : `${realBase}${path.sep}`;
    if (!realCache.startsWith(prefix)) return undefined;
  } catch {
    return undefined;
  }
  return cacheDir;
}

async function isCacheAncestrySafeForRead(
  runtimeBaseDir: string,
): Promise<boolean> {
  for (const dir of [
    path.join(runtimeBaseDir, 'cache'),
    persistedTranscriptIndexCacheDir(runtimeBaseDir),
  ]) {
    try {
      const st = await fsp.lstat(dir);
      if (!st.isDirectory() || st.isSymbolicLink()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

async function isSafeRegularFileForRead(filePath: string): Promise<boolean> {
  try {
    const st = await fsp.lstat(filePath);
    return st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

async function readHeaderFromHandle(
  fh: fsp.FileHandle,
  fileSize: number,
  expectedFilePath: string,
): Promise<
  | {
      header: PersistedIndexHeaderV2;
      headBuf: Buffer;
      bytesRead: number;
      bodyOffset: number;
    }
  | undefined
> {
  const peekLen = Math.min(fileSize, HEADER_PEEK_BYTES);
  const headBuf = Buffer.allocUnsafe(peekLen);
  let bytesRead = 0;
  let nl = -1;
  while (bytesRead < peekLen) {
    const { bytesRead: n } = await fh.read(
      headBuf,
      bytesRead,
      peekLen - bytesRead,
      bytesRead,
    );
    if (n <= 0) break;
    const found = headBuf.subarray(bytesRead, bytesRead + n).indexOf(0x0a);
    if (found >= 0) {
      nl = bytesRead + found;
      bytesRead += n;
      break;
    }
    bytesRead += n;
  }
  if (nl <= 0) return undefined;
  const header = parseHeaderLine(
    headBuf.subarray(0, nl).toString('utf8'),
    expectedFilePath,
  );
  if (!header) return undefined;
  return { header, headBuf, bytesRead, bodyOffset: nl + 1 };
}

async function readRemainingBodyBuffer(
  fh: fsp.FileHandle,
  fileSize: number,
  headBuf: Buffer,
  bytesRead: number,
  bodyOffset: number,
): Promise<Buffer | undefined> {
  const totalBodyLen = fileSize - bodyOffset;
  if (totalBodyLen <= 0) return undefined;
  const out = Buffer.allocUnsafe(totalBodyLen);
  const inHeadLen = Math.max(0, bytesRead - bodyOffset);
  if (inHeadLen > 0) {
    headBuf.copy(out, 0, bodyOffset, bytesRead);
  }
  let filled = inHeadLen;
  while (filled < totalBodyLen) {
    const { bytesRead: n } = await fh.read(
      out,
      filled,
      totalBodyLen - filled,
      bodyOffset + filled,
    );
    if (n <= 0) return undefined;
    filled += n;
  }
  return out[out.length - 1] === 0x0a ? out.subarray(0, out.length - 1) : out;
}

export type PersistedIndexLookupResult =
  | { kind: 'exact'; hydrated: HydratedPersistedTranscriptIndex }
  | {
      kind: 'prefix';
      base: {
        index: PersistedTranscriptIndex;
        state: PersistedIncrementalIndexState;
      };
    }
  | {
      kind: 'budget_exceeded';
      measuredBytes: number;
      limitBytes: number;
      retryable: boolean;
    }
  | { kind: 'miss' };

export type AuthenticatedPersistedCacheBodyResult =
  | {
      kind: 'body';
      isExact: boolean;
      header: PersistedIndexHeaderV2;
      bodyText: string;
    }
  | {
      kind: 'budget_exceeded';
      measuredBytes: number;
      limitBytes: number;
      retryable: boolean;
    }
  | { kind: 'miss' };

export async function readAuthenticatedPersistedCacheBody(params: {
  runtimeBaseDir: string;
  cachePath: string;
  filePath: string;
  fileIdentity: PersistedTranscriptFileIdentity;
  snapshotSize: number;
  lastUpdated: string;
  minPrefixSize?: number;
  maxBodyBytes?: number;
  heapBudget?: PersistedIndexHeapBudget;
  signal?: AbortSignal;
}): Promise<AuthenticatedPersistedCacheBodyResult> {
  lookupEntryHookForTest?.(params.filePath);
  params.signal?.throwIfAborted();
  if (isPersistedTranscriptIndexCacheDisabled()) return { kind: 'miss' };
  if (!(await isCacheAncestrySafeForRead(params.runtimeBaseDir))) {
    return { kind: 'miss' };
  }
  const { cachePath } = params;
  if (!(await isSafeRegularFileForRead(cachePath))) return { kind: 'miss' };
  const maxFileBytes = Math.min(
    getEffectiveLimits().maxFileBytes,
    (params.maxBodyBytes ?? Infinity) + HEADER_PEEK_BYTES,
  );
  let fh: fsp.FileHandle | undefined;
  try {
    fh = await fsp.open(cachePath, getOpenFlags('read'));
    params.signal?.throwIfAborted();
    const st = await fh.stat();
    if (!st.isFile() || st.size <= 0 || st.size > maxFileBytes) {
      return { kind: 'miss' };
    }
    const peek = await readHeaderFromHandle(fh, st.size, params.filePath);
    if (!peek) return { kind: 'miss' };
    if (
      params.maxBodyBytes !== undefined &&
      st.size - peek.bodyOffset > params.maxBodyBytes + 1
    ) {
      return { kind: 'miss' };
    }
    const { header } = peek;
    const sameId =
      header.fileIdentity.dev === params.fileIdentity.dev &&
      header.fileIdentity.ino === params.fileIdentity.ino;
    if (!sameId) return { kind: 'miss' };

    const isExact =
      header.snapshotSize === params.snapshotSize &&
      header.lastUpdated === params.lastUpdated;
    const isBetterPrefix =
      !isExact &&
      params.fileIdentity.ino !== 0 &&
      header.snapshotSize > 0 &&
      header.snapshotSize < params.snapshotSize &&
      (params.minPrefixSize === undefined ||
        header.snapshotSize > params.minPrefixSize);

    // Header-first short-circuit: skip body read & JSON.parse when the on-disk
    // snapshot cannot yield an exact hit or a strictly longer prefix than the
    // already-cached in-memory base.
    if (!isExact && !isBetterPrefix) {
      return { kind: 'miss' };
    }

    // Pre-read heap headroom gate based on OS-verified file size.
    if (params.heapBudget && st.size > params.heapBudget.maxHeapGrowthBytes) {
      return {
        kind: 'budget_exceeded',
        measuredBytes: st.size,
        limitBytes: params.heapBudget.maxHeapGrowthBytes,
        retryable: true,
      };
    }

    const bodyBuf = await readRemainingBodyBuffer(
      fh,
      st.size,
      peek.headBuf,
      peek.bytesRead,
      peek.bodyOffset,
    );
    params.signal?.throwIfAborted();
    if (!bodyBuf || bodyBuf.length === 0) return { kind: 'miss' };

    // Verify full envelope SHA-256 (canonical header fields + newline + body)
    // before trusting header.estimatedIndexBytes or calling JSON.parse so a
    // corrupted header.est fails closed to rebuild instead of returning 413.
    const actualSha256 = computeEnvelopeIntegritySha256(header, bodyBuf);
    if (actualSha256 !== header.bodySha256) {
      debugLogger.debug(
        `persisted index cache integrity mismatch path=${cachePath}`,
      );
      return { kind: 'miss' };
    }

    // Pre-parse heap budget gate against the authenticated index byte estimate.
    if (params.heapBudget) {
      const effectiveEst = Math.max(header.estimatedIndexBytes, st.size);
      if (effectiveEst > params.heapBudget.maxIndexBuildBytes) {
        return {
          kind: 'budget_exceeded',
          measuredBytes: effectiveEst,
          limitBytes: params.heapBudget.maxIndexBuildBytes,
          retryable: params.heapBudget.transientHeapPressure,
        };
      }
      if (effectiveEst > params.heapBudget.maxHeapGrowthBytes) {
        return {
          kind: 'budget_exceeded',
          measuredBytes: effectiveEst,
          limitBytes: params.heapBudget.maxHeapGrowthBytes,
          retryable: true,
        };
      }
    }

    await bodyDecodeHookForTest?.(params.filePath);
    params.signal?.throwIfAborted();
    await touchPersistedCacheOnHit({ fh, cachePath, mtimeMs: st.mtimeMs });
    return {
      kind: 'body',
      isExact,
      header,
      bodyText: bodyBuf.toString('utf8'),
    };
  } catch (error) {
    if (params.signal?.aborted) throw params.signal.reason;
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT') {
      debugLogger.debug(
        `persisted index cache read skipped path=${cachePath}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    return { kind: 'miss' };
  } finally {
    await fh?.close().catch(() => {});
  }
}

export async function lookupPersistedTranscriptIndex(params: {
  runtimeBaseDir: string;
  filePath: string;
  fileIdentity: PersistedTranscriptFileIdentity;
  snapshotSize: number;
  lastUpdated: string;
  minPrefixSize?: number;
  heapBudget?: PersistedIndexHeapBudget;
  signal?: AbortSignal;
}): Promise<PersistedIndexLookupResult> {
  const cachePath = persistedTranscriptIndexCachePath(
    params.runtimeBaseDir,
    params.filePath,
  );
  const res = await readAuthenticatedPersistedCacheBody({
    ...params,
    cachePath,
  });
  if (res.kind !== 'body') return res;

  let hydrated: HydratedPersistedTranscriptIndex | undefined;
  try {
    hydrated = parsePersistedTranscriptIndexBody(res.bodyText, res.header);
  } catch {
    return { kind: 'miss' };
  }
  if (!hydrated) return { kind: 'miss' };

  if (res.isExact) {
    return { kind: 'exact', hydrated };
  }
  if (
    hydrated.incrementalState?.endsWithNewline === true &&
    (hydrated.incrementalState.prefixSha256.length > 0 ||
      hydrated.incrementalState.chunkDigest !== undefined)
  ) {
    return {
      kind: 'prefix',
      base: { index: hydrated.index, state: hydrated.incrementalState },
    };
  }
  return { kind: 'miss' };
}

type ExistingCacheHeaderResult =
  | { kind: 'missing' }
  | { kind: 'valid'; header: PersistedIndexHeaderV2 }
  | { kind: 'corrupt' }
  | { kind: 'unreadable' };

async function readExistingCacheHeader(
  cachePath: string,
  expectedFilePath: string,
  maxFileBytes: number,
): Promise<ExistingCacheHeaderResult> {
  let lstatSt: fs.Stats;
  try {
    lstatSt = await fsp.lstat(cachePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === 'ENOENT' ? { kind: 'missing' } : { kind: 'unreadable' };
  }
  if (lstatSt.isSymbolicLink() || !lstatSt.isFile()) {
    return { kind: 'unreadable' };
  }
  let fh: fsp.FileHandle | undefined;
  try {
    await headerReadHookForTest?.(cachePath);
    fh = await fsp.open(cachePath, getOpenFlags('read'));
    const st = await fh.stat();
    if (!st.isFile()) return { kind: 'unreadable' };
    if (st.size <= 0 || st.size > maxFileBytes) {
      return { kind: 'corrupt' };
    }
    const peek = await readHeaderFromHandle(fh, st.size, expectedFilePath);
    return peek ? { kind: 'valid', header: peek.header } : { kind: 'corrupt' };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') return { kind: 'missing' };
    return { kind: 'unreadable' };
  } finally {
    await fh?.close().catch(() => {});
  }
}

interface PublishLockOwnerRecord {
  ownerId?: string;
  pid: number;
  procStart: string | null;
  pidNs: number | null;
  host: string;
}

function buildPublishLockOwnerPayload(ownerId: string): string {
  const record: PublishLockOwnerRecord = {
    ownerId,
    pid: process.pid,
    procStart: readProcStartToken(process.pid),
    pidNs: readPidNamespaceId(),
    host: os.hostname(),
  };
  return `${JSON.stringify(record)}\n`;
}

interface PublishLockHandle {
  ino: number;
  ownerId: string;
}

type InstallLockOutcome =
  | { kind: 'installed'; handle: PublishLockHandle }
  | { kind: 'exists' }
  | { kind: 'error' };

/**
 * Publishes a complete lock record atomically by writing the full owner JSON
 * into a unique temp file and linking it into `targetPath`. Because `link`
 * fails with `EEXIST` without overwriting and never exposes an empty file at
 * `targetPath`, a paused creator can never leave a zero-byte lock behind.
 */
async function installPublishLockFile(
  targetPath: string,
  invokeTestHook = false,
): Promise<InstallLockOutcome> {
  const dir = path.dirname(targetPath);
  const ownerId = crypto.randomBytes(8).toString('hex');
  const tempPath = path.join(dir, `.tmp-lock-${process.pid}-${ownerId}`);
  let fh: fsp.FileHandle | undefined;
  try {
    fh = await fsp.open(tempPath, getOpenFlags('createExclusive'), 0o600);
    if (invokeTestHook) {
      await lockWriteHookForTest?.(targetPath);
    }
    await fh.writeFile(buildPublishLockOwnerPayload(ownerId), 'utf8');
    const st = await fh.stat();
    await fh.close();
    fh = undefined;
    try {
      await fsp.link(tempPath, targetPath);
      return { kind: 'installed', handle: { ino: st.ino, ownerId } };
    } catch (linkError) {
      const code = (linkError as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'EEXIST') return { kind: 'exists' };
      return { kind: 'error' };
    }
  } catch {
    return { kind: 'error' };
  } finally {
    await fh?.close().catch(() => {});
    await fsp.unlink(tempPath).catch(() => {});
  }
}

function parsePublishLockOwner(
  raw: string,
): PublishLockOwnerRecord | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const obj = parsed as Record<string, unknown>;
  const ownerId = obj['ownerId'];
  const pid = obj['pid'];
  const procStart = obj['procStart'];
  const pidNs = obj['pidNs'];
  const host = obj['host'];
  if (
    (ownerId !== undefined && !isNonEmptyString(ownerId)) ||
    typeof pid !== 'number' ||
    !Number.isInteger(pid) ||
    pid <= 0 ||
    (procStart !== null && typeof procStart !== 'string') ||
    (pidNs !== null &&
      (typeof pidNs !== 'number' || !Number.isInteger(pidNs) || pidNs < 0)) ||
    typeof host !== 'string'
  ) {
    return undefined;
  }
  return {
    ...(ownerId !== undefined ? { ownerId } : {}),
    pid,
    procStart,
    pidNs,
    host,
  };
}

function isLocalLockOwner(owner: PublishLockOwnerRecord): boolean {
  const localPidNs = readPidNamespaceId();
  return (
    owner.host === os.hostname() &&
    (owner.pidNs === null || localPidNs === null || owner.pidNs === localPidNs)
  );
}

interface PublishLockInspection {
  reclaimable: boolean;
  inspected: boolean;
  owner?: PublishLockOwnerRecord;
  raw?: string;
}

/**
 * Inspects an existing `.lock` or `.reclaim.*` file and decides whether it may
 * be reclaimed. Shared by lock acquisition, in-guard re-verification, and
 * directory pruning so neither path ever reclaims a lock owned by a still-live
 * process on the same host and PID namespace.
 */
async function inspectPublishLock(
  lockPath: string,
  st: fs.Stats,
  now: number,
  graceAgeMs = LOCK_OWNER_GRACE_AGE_MS,
): Promise<PublishLockInspection> {
  const ageMs = now - st.mtimeMs;
  if (graceAgeMs > 0 && ageMs < graceAgeMs) {
    return { reclaimable: false, inspected: false };
  }
  let fh: fsp.FileHandle | undefined;
  let raw: string;
  try {
    await inspectLockReadHookForTest?.(lockPath);
    fh = await fsp.open(lockPath, getOpenFlags('read'));
    const fstat = await fh.stat();
    if (!fstat.isFile()) {
      return { reclaimable: false, inspected: false };
    }
    if (fstat.size > 4096) {
      return {
        reclaimable: ageMs > STALE_LOCK_FILE_AGE_MS,
        inspected: true,
        raw: `oversized:${fstat.size}`,
      };
    }
    raw = await fh.readFile({ encoding: 'utf8' });
  } catch {
    return { reclaimable: false, inspected: false };
  } finally {
    await fh?.close().catch(() => {});
  }
  const trimmed = raw.trim();
  const owner = parsePublishLockOwner(trimmed);
  if (!owner) {
    return {
      reclaimable: ageMs > STALE_LOCK_FILE_AGE_MS,
      inspected: true,
      raw: trimmed,
    };
  }
  if (isLocalLockOwner(owner)) {
    return {
      reclaimable: !isSameProcess(owner.pid, owner.procStart),
      inspected: true,
      owner,
      raw: trimmed,
    };
  }
  return {
    reclaimable: ageMs > STALE_LOCK_FILE_AGE_MS,
    inspected: true,
    owner,
    raw: trimmed,
  };
}

type ReclaimLockOutcome = 'reclaimed' | 'contended' | 'changed' | 'error';

function encodeLockKeySegment(
  ownerId: string | undefined,
  fallbackIno: number,
): string {
  if (!ownerId) return String(fallbackIno);
  try {
    return encodeURIComponent(ownerId);
  } catch {
    return String(fallbackIno);
  }
}

/**
 * Reclaims a dead or expired `.lock` file under an atomically installed guard
 * keyed by the dead owner's unique `ownerId` (falling back to inode when no
 * `ownerId` is present). Inside the guard, both inode and owner identity /
 * liveness are re-verified before `unlink` so filesystem inode reuse can never
 * delete a live owner's newly acquired lock.
 */
async function tryReclaimPublishLock(
  lockPath: string,
  staleStat: fs.Stats,
  staleInfo: PublishLockInspection,
  deadline: number,
): Promise<ReclaimLockOutcome> {
  if (
    pendingReleaseLocks.size + activePublishLockSlots >=
    MAX_PENDING_RELEASE_LOCKS
  ) {
    kickExhaustedPendingReleases();
    return 'error';
  }
  activePublishLockSlots += 1;
  let heldGuard: PublishLockHandle | null = null;
  let guardPath = '';
  try {
    const targetKey = encodeLockKeySegment(
      staleInfo.owner?.ownerId,
      staleStat.ino,
    );
    const baseGuardPath = `${lockPath}.reclaim.${targetKey}`;
    guardPath = baseGuardPath;
    const seenGuardPaths = new Set<string>();
    const deadPredecessors: Array<{
      path: string;
      ino: number;
      ownerId?: string;
    }> = [];

    for (let hop = 0; hop < MAX_RECLAIM_GUARD_HOPS; hop++) {
      if (Date.now() >= deadline || seenGuardPaths.has(guardPath)) {
        return 'contended';
      }
      seenGuardPaths.add(guardPath);
      const installed = await installPublishLockFile(guardPath);
      if (installed.kind === 'installed') {
        heldGuard = installed.handle;
        break;
      }
      if (installed.kind === 'error') return 'error';
      // Another reclaimer created `guardPath`. Chain past it only when its owner
      // is confirmed dead; never unlink another reclaimer's guard unguarded.
      let guardSt: fs.Stats;
      try {
        guardSt = await fsp.lstat(guardPath);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        return code === 'ENOENT' ? 'changed' : 'error';
      }
      if (guardSt.isSymbolicLink() || !guardSt.isFile()) return 'error';
      const guardInfo = await inspectPublishLock(
        guardPath,
        guardSt,
        Date.now(),
      );
      if (!guardInfo.reclaimable) {
        return 'contended';
      }
      deadPredecessors.push({
        path: guardPath,
        ino: guardSt.ino,
        ownerId: guardInfo.owner?.ownerId,
      });
      const nextKey = encodeLockKeySegment(
        guardInfo.owner?.ownerId,
        guardSt.ino,
      );
      guardPath = `${baseGuardPath}.${nextKey}`;
    }

    if (heldGuard === null) return 'contended';

    let current: fs.Stats;
    try {
      current = await fsp.lstat(lockPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      return code === 'ENOENT' ? 'changed' : 'error';
    }
    if (
      current.isSymbolicLink() ||
      !current.isFile() ||
      current.ino !== staleStat.ino
    ) {
      return 'changed';
    }
    // Re-read and verify owner identity & liveness inside the guard so
    // filesystem inode reuse cannot trick a slow reclaimer into unlinking a
    // newer live holder's lock.
    const fresh = await inspectPublishLock(lockPath, current, Date.now());
    if (!fresh.reclaimable) return 'changed';
    if (staleInfo.owner?.ownerId !== undefined) {
      if (fresh.owner?.ownerId !== staleInfo.owner.ownerId) return 'changed';
    } else if (fresh.raw !== staleInfo.raw) {
      return 'changed';
    }
    try {
      await fsp.unlink(lockPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      return code === 'ENOENT' ? 'changed' : 'error';
    }
    for (const dead of deadPredecessors) {
      await releasePublishLock(
        dead.path,
        {
          ino: dead.ino,
          ownerId: dead.ownerId,
        },
        1,
      );
    }
    return 'reclaimed';
  } finally {
    if (heldGuard !== null) {
      const guardRelease = await releasePublishLock(guardPath, heldGuard);
      if (guardRelease === 'transient_error') {
        recordPendingReleaseLock(guardPath, heldGuard);
      }
    }
    activePublishLockSlots = Math.max(0, activePublishLockSlots - 1);
  }
}

export { tryReclaimPublishLock as tryReclaimPublishLockForTest };

type ReleaseLockOutcome = 'released' | 'not_owned' | 'transient_error';

function clearPendingReleaseTimer(entry: PendingReleaseEntry): void {
  if (entry.retryTimer !== null) {
    clearTimeout(entry.retryTimer);
    entry.retryTimer = null;
  }
}

function schedulePendingReleaseRetry(
  lockPath: string,
  entry: PendingReleaseEntry,
): void {
  const maxBgRetries =
    pendingRetryConfigForTest?.maxBgRetries ?? MAX_PENDING_RELEASE_BG_RETRIES;
  const maxBackoffMs =
    pendingRetryConfigForTest?.maxBackoffMs ?? PENDING_RELEASE_RETRY_MAX_MS;
  if (
    entry.retryTimer !== null ||
    entry.inFlight !== null ||
    entry.bgRetries >= maxBgRetries ||
    pendingReleaseLocks.get(lockPath) !== entry
  ) {
    return;
  }
  const delayMs = entry.backoffMs;
  entry.retryTimer = setTimeout(() => {
    entry.retryTimer = null;
    if (pendingReleaseLocks.get(lockPath) !== entry) return;
    entry.bgRetries += 1;
    entry.backoffMs = Math.min(maxBackoffMs, entry.backoffMs * 2);
    void runPendingRelease(lockPath, 1);
  }, delayMs);
  entry.retryTimer.unref?.();
}

/**
 * Triggers one rate-limited background release sweep over queued entries whose
 * automatic retry loop has exhausted its budget, without blocking the caller.
 */
function kickExhaustedPendingReleases(): void {
  if (pendingReleaseLocks.size === 0) return;
  const now = Date.now();
  const cooldownMs =
    pendingRetryConfigForTest?.recoveryCooldownMs ??
    PENDING_RELEASE_RECOVERY_COOLDOWN_MS;
  if (now - lastPendingRecoveryKickMs < cooldownMs) {
    return;
  }
  let kicked = false;
  for (const [pendingPath, entry] of Array.from(
    pendingReleaseLocks.entries(),
  )) {
    if (entry.inFlight === null && entry.retryTimer === null) {
      kicked = true;
      void runPendingRelease(pendingPath, 1);
    }
  }
  if (kicked) {
    lastPendingRecoveryKickMs = now;
  }
}

function recordPendingReleaseLock(
  lockPath: string,
  handle: PublishLockHandle,
): void {
  const existing = pendingReleaseLocks.get(lockPath);
  if (existing) {
    clearPendingReleaseTimer(existing);
    pendingReleaseLocks.delete(lockPath);
  }
  // Never evict an unreleased lock still owned by this live process; capacity
  // is enforced before acquiring new publish locks in `acquirePublishLock`.
  const initialBackoffMs =
    pendingRetryConfigForTest?.initialBackoffMs ??
    PENDING_RELEASE_RETRY_INITIAL_MS;
  const entry: PendingReleaseEntry = {
    handle,
    inFlight: null,
    retryTimer: null,
    backoffMs: initialBackoffMs,
    bgRetries: 0,
  };
  pendingReleaseLocks.set(lockPath, entry);
  schedulePendingReleaseRetry(lockPath, entry);
}

/**
 * Single-flight pending release runner shared across target-lock drains and
 * the owner's background retry timer so at most one `releasePublishLock`
 * execution ever unlinks a queued handle.
 */
async function runPendingRelease(
  lockPath: string,
  maxAttempts: number,
): Promise<void> {
  const entry = pendingReleaseLocks.get(lockPath);
  if (!entry) return;
  if (entry.inFlight !== null) {
    await entry.inFlight;
    return;
  }
  clearPendingReleaseTimer(entry);
  const run = (async (): Promise<ReleaseLockOutcome> => {
    try {
      const outcome = await releasePublishLock(
        lockPath,
        entry.handle,
        maxAttempts,
      );
      if (outcome !== 'transient_error') {
        clearPendingReleaseTimer(entry);
        if (pendingReleaseLocks.get(lockPath) === entry) {
          pendingReleaseLocks.delete(lockPath);
        }
      }
      return outcome;
    } finally {
      entry.inFlight = null;
      if (pendingReleaseLocks.get(lockPath) === entry) {
        schedulePendingReleaseRetry(lockPath, entry);
      }
    }
  })();
  entry.inFlight = run;
  await run;
}

async function awaitPendingReleaseWithDeadline(
  lockPath: string,
  maxAttempts: number,
  deadline: number,
): Promise<boolean> {
  if (!pendingReleaseLocks.has(lockPath)) return true;
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const settled = await Promise.race([
      runPendingRelease(lockPath, maxAttempts).then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), remainingMs);
        timer.unref?.();
      }),
    ]);
    return settled && !pendingReleaseLocks.has(lockPath);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function acquirePublishLock(
  lockPath: string,
): Promise<PublishLockHandle | null> {
  const deadline = Date.now() + LOCK_ACQUIRE_TIMEOUT_MS;
  const ownCleared = await awaitPendingReleaseWithDeadline(
    lockPath,
    2,
    deadline,
  );
  // Wake exhausted pending releases unconditionally (rate-limited, non-blocking)
  // so entries parked in a partially filled queue also recover once transient
  // I/O pressure clears.
  kickExhaustedPendingReleases();
  if (!ownCleared) return null;
  if (
    pendingReleaseLocks.size + activePublishLockSlots >=
    MAX_PENDING_RELEASE_LOCKS
  ) {
    return null;
  }
  activePublishLockSlots += 1;
  let handedOff = false;
  try {
    while (true) {
      if (Date.now() >= deadline) return null;
      if (pendingReleaseLocks.has(lockPath)) {
        if (!(await awaitPendingReleaseWithDeadline(lockPath, 1, deadline))) {
          return null;
        }
        if (Date.now() >= deadline) return null;
      }
      const installed = await installPublishLockFile(lockPath, true);
      if (installed.kind === 'installed') {
        handedOff = true;
        return installed.handle;
      }
      if (installed.kind === 'error') return null;

      if (Date.now() >= deadline) return null;
      let st: fs.Stats;
      try {
        st = await fsp.lstat(lockPath);
      } catch (lstatError) {
        const lstatCode = (lstatError as NodeJS.ErrnoException | undefined)
          ?.code;
        if (lstatCode !== 'ENOENT') return null;
        if (Date.now() >= deadline) return null;
        continue;
      }
      if (st.isSymbolicLink() || !st.isFile()) return null;
      const now = Date.now();
      const lockInfo = await inspectPublishLock(lockPath, st, now);
      if (lockInfo.reclaimable) {
        const reclaimed = await tryReclaimPublishLock(
          lockPath,
          st,
          lockInfo,
          deadline,
        );
        if (reclaimed === 'error') return null;
        if (reclaimed === 'reclaimed' || reclaimed === 'changed') {
          if (Date.now() >= deadline) return null;
          continue;
        }
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) return null;
      const delayMs = Math.min(remainingMs, 5 + Math.floor(Math.random() * 15));
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
      if (Date.now() >= deadline) return null;
    }
  } finally {
    if (!handedOff) {
      activePublishLockSlots = Math.max(0, activePublishLockSlots - 1);
    }
  }
}

async function releasePublishLockOnce(
  lockPath: string,
  owned: { ino: number; ownerId?: string },
): Promise<ReleaseLockOutcome> {
  let st: fs.Stats;
  try {
    st = await fsp.lstat(lockPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === 'ENOENT' ? 'released' : 'transient_error';
  }
  if (st.isSymbolicLink() || !st.isFile() || st.ino !== owned.ino) {
    return 'not_owned';
  }
  if (owned.ownerId !== undefined) {
    let fh: fsp.FileHandle | undefined;
    try {
      await releaseLockReadHookForTest?.(lockPath);
      fh = await fsp.open(lockPath, getOpenFlags('read'));
      const fstat = await fh.stat();
      if (!fstat.isFile() || fstat.size > 4096 || fstat.ino !== owned.ino) {
        return 'not_owned';
      }
      const raw = await fh.readFile({ encoding: 'utf8' });
      const owner = parsePublishLockOwner(raw.trim());
      if (owner?.ownerId !== owned.ownerId) return 'not_owned';
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') return 'released';
      if (code === 'ELOOP') return 'not_owned';
      return 'transient_error';
    } finally {
      await fh?.close().catch(() => {});
    }
  }
  try {
    await fsp.unlink(lockPath);
    return 'released';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === 'ENOENT' ? 'released' : 'transient_error';
  }
}

async function releasePublishLock(
  lockPath: string,
  owned: { ino: number; ownerId?: string },
  maxAttempts = LOCK_RELEASE_MAX_ATTEMPTS,
): Promise<ReleaseLockOutcome> {
  let outcome: ReleaseLockOutcome = 'transient_error';
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    outcome = await releasePublishLockOnce(lockPath, owned);
    if (outcome !== 'transient_error') return outcome;
    if (attempt + 1 < maxAttempts) {
      await new Promise<void>((resolve) =>
        setTimeout(resolve, LOCK_RELEASE_RETRY_BASE_MS * (1 << attempt)),
      );
    }
  }
  return outcome;
}

interface ProjectionWarmTarget {
  runtimeBaseDir: string;
  filePath: string;
  fileIdentity: PersistedTranscriptFileIdentity;
  snapshotSize: number;
  lastUpdated: string;
}

function projectionWarmPath(target: ProjectionWarmTarget): string {
  const key = makeTranscriptSnapshotCacheKey(
    target.filePath,
    target.fileIdentity,
    target.snapshotSize,
    target.lastUpdated,
  );
  const digest = crypto.createHash('sha256').update(key).digest('hex');
  return path.join(
    persistedTranscriptIndexCacheDir(target.runtimeBaseDir),
    `${digest}.v${PERSISTED_INDEX_CACHE_VERSION}.warm.lock`,
  );
}

// A non-blocking hint distinct from the locks taken when publishing the index
// and projection. Losing the race to advertise must never delay the producer.
export async function beginTurnProjectionWarm(
  target: ProjectionWarmTarget,
): Promise<(() => Promise<void>) | undefined> {
  if (!(await ensureSafeCacheDir(target.runtimeBaseDir))) return undefined;
  const marker = projectionWarmPath(target);
  const result = await installPublishLockFile(marker);
  if (result.kind !== 'installed') return undefined;
  return async () => {
    await releasePublishLock(marker, result.handle);
  };
}

const PROJECTION_WARM_WAIT_MS = 6_500;
const PROJECTION_WARM_POLL_MS = 30;
const PROJECTION_WARM_LIVENESS_MS = 500;

export async function waitForTurnProjectionWarm(
  target: ProjectionWarmTarget,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  if (!(await isCacheAncestrySafeForRead(target.runtimeBaseDir))) return;
  const marker = projectionWarmPath(target);
  const projection = persistedTranscriptTurnProjectionCachePath(
    target.runtimeBaseDir,
    target.filePath,
  );
  try {
    const initial = await fsp.lstat(marker);
    const now = Date.now();
    if (!initial.isFile() || now - initial.mtimeMs > STALE_LOCK_FILE_AGE_MS) {
      return;
    }
    // Installation is atomic. Unlike reclamation, a reader can ignore an
    // unrecognised or dead owner immediately, even for a brand new marker.
    const info = await inspectPublishLock(marker, initial, now, 0);
    if (!info.owner || info.reclaimable || !isLocalLockOwner(info.owner)) {
      return;
    }
    const deadline = performance.now() + PROJECTION_WARM_WAIT_MS;
    let nextLivenessCheck = performance.now() + PROJECTION_WARM_LIVENESS_MS;
    while (!(await isSafeRegularFileForRead(projection))) {
      signal.throwIfAborted();
      const remaining = deadline - performance.now();
      if (remaining <= 0) return;
      await delay(Math.min(PROJECTION_WARM_POLL_MS, remaining), undefined, {
        signal,
      });
      const current = await fsp.lstat(marker);
      if (
        !current.isFile() ||
        current.ino !== initial.ino ||
        current.dev !== initial.dev
      ) {
        return;
      }
      if (performance.now() >= nextLivenessCheck) {
        if (!isSameProcess(info.owner.pid, info.owner.procStart)) return;
        nextLivenessCheck = performance.now() + PROJECTION_WARM_LIVENESS_MS;
      }
    }
  } catch {
    // Missing marker, failed publication or a cancelled shared request.
    signal.throwIfAborted();
  }
}

async function prunePersistedIndexCacheDir(
  cacheDir: string,
  keepFilename: string,
  maxFiles: number,
  maxTotalBytes: number,
): Promise<void> {
  try {
    const names = await fsp.readdir(cacheDir);
    const now = Date.now();
    const entries: Array<
      PersistedDiskCacheEntry & { readonly dev: number; readonly ino: number }
    > = [];
    const liveCachePaths = new Set<string>();
    for (const name of names) {
      const fullPath = path.join(cacheDir, name);
      let st: fs.Stats;
      try {
        st = await fsp.lstat(fullPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink() || !st.isFile()) continue;
      if (name.startsWith('.tmp-')) {
        if (now - st.mtimeMs > STALE_TEMP_FILE_AGE_MS) {
          await fsp.unlink(fullPath).catch(() => {});
        }
        continue;
      }
      if (name.endsWith('.lock')) {
        const lockInfo = await inspectPublishLock(fullPath, st, now);
        if (
          lockInfo.reclaimable &&
          pendingReleaseLocks.size + activePublishLockSlots <
            MAX_PENDING_RELEASE_LOCKS
        ) {
          await tryReclaimPublishLock(
            fullPath,
            st,
            lockInfo,
            now + LOCK_ACQUIRE_TIMEOUT_MS,
          );
        }
        continue;
      }
      const reclaimMarkerIdx = name.indexOf('.lock.reclaim.');
      if (reclaimMarkerIdx > 0) {
        const guardInfo = await inspectPublishLock(fullPath, st, now);
        if (guardInfo.reclaimable) {
          const parentLockPath = path.join(
            cacheDir,
            name.slice(0, reclaimMarkerIdx + '.lock'.length),
          );
          const targetKey = name
            .slice(reclaimMarkerIdx + '.lock.reclaim.'.length)
            .split('.')[0];
          // Fail closed: keep the guard unless we confirm the parent lock is
          // gone (ENOENT) or successfully read its contents and confirm its
          // identity changed.
          let canRemoveOrphanGuard = false;
          try {
            const parentSt = await fsp.lstat(parentLockPath);
            if (!parentSt.isSymbolicLink() && parentSt.isFile()) {
              const parentInfo = await inspectPublishLock(
                parentLockPath,
                parentSt,
                now,
              );
              if (parentInfo.inspected) {
                const parentKey = encodeLockKeySegment(
                  parentInfo.owner?.ownerId,
                  parentSt.ino,
                );
                if (
                  parentKey !== targetKey &&
                  String(parentSt.ino) !== targetKey
                ) {
                  canRemoveOrphanGuard = true;
                }
              }
            }
          } catch (error) {
            const code = (error as NodeJS.ErrnoException | undefined)?.code;
            if (code === 'ENOENT') {
              canRemoveOrphanGuard = true;
            }
          }
          if (canRemoveOrphanGuard) {
            await releasePublishLock(
              fullPath,
              {
                ino: st.ino,
                ownerId: guardInfo.owner?.ownerId,
              },
              1,
            );
          }
        }
        continue;
      }
      const parsed = parseVersionedPersistedCacheFilename(name);
      if (!parsed) continue;
      // Noncanonical spellings (`v04`) are unreachable by every lookup path, so
      // reclaim them instead of leaving uncounted files behind.
      if (!parsed.canonical || parsed.version < PERSISTED_INDEX_CACHE_VERSION) {
        await fsp.unlink(fullPath).catch(() => {});
        continue;
      }
      if (parsed.version !== PERSISTED_INDEX_CACHE_VERSION) continue;
      liveCachePaths.add(fullPath);
      entries.push({
        name,
        sessionKey: parsed.sessionKey,
        size: st.size,
        mtimeMs: st.mtimeMs,
        isProj: parsed.isProj,
        dev: st.dev,
        ino: st.ino,
      });
    }
    prunePersistedCacheSnapshotSizeMemo(cacheDir, liveCachePaths);
    let indexCount = 0;
    let projCount = 0;
    let totalBytes = 0;
    for (const e of entries) {
      if (e.isProj) projCount += 1;
      else indexCount += 1;
      totalBytes += e.size;
    }
    if (
      indexCount <= maxFiles &&
      projCount <= maxFiles &&
      totalBytes <= maxTotalBytes
    ) {
      return;
    }
    const keepSessionKey = extractPersistedCacheSessionKey(
      keepFilename,
      PERSISTED_INDEX_CACHE_VERSION,
    )?.sessionKey;
    const enriched: PersistedDiskCacheEntry[] = [];
    for (const entry of entries) {
      const isProtectedEntry =
        entry.name === keepFilename ||
        (keepSessionKey !== undefined && entry.sessionKey === keepSessionKey);
      const snapshotSize = isProtectedEntry
        ? undefined
        : await resolvePersistedCacheSnapshotSize({
            fullPath: path.join(cacheDir, entry.name),
            fileSize: entry.size,
            dev: entry.dev,
            ino: entry.ino,
            mtimeMs: entry.mtimeMs,
            expectedVersion: PERSISTED_INDEX_CACHE_VERSION,
            openFlags: getOpenFlags('read'),
            maxHeaderBytes: HEADER_PEEK_BYTES,
          });
      enriched.push(
        snapshotSize !== undefined ? { ...entry, snapshotSize } : entry,
      );
    }
    await executePersistedCacheEvictions(enriched, {
      keepFilename,
      expectedVersion: PERSISTED_INDEX_CACHE_VERSION,
      maxFiles,
      maxTotalBytes,
      unlinkEntry: async (entry) => {
        const entryPath = path.join(cacheDir, entry.name);
        try {
          await evictUnlinkHookForTest?.(entryPath);
          await fsp.unlink(entryPath);
          liveCachePaths.delete(entryPath);
          return 'deleted';
        } catch (error) {
          if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
            liveCachePaths.delete(entryPath);
            return 'enoent';
          }
          debugLogger.debug(
            `persisted index cache eviction skipped path=${entryPath}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
          return 'failed';
        }
      },
    });
    prunePersistedCacheSnapshotSizeMemo(cacheDir, liveCachePaths);
  } catch (error) {
    debugLogger.debug(
      `persisted index cache prune skipped dir=${cacheDir}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

function schedulePersistedIndexCacheMaintenance(
  cacheDir: string,
  keepFilename: string,
  maxFiles: number,
  maxTotalBytes: number,
): void {
  const req: CacheDirMaintenanceRequest = {
    keepFilename,
    maxFiles,
    maxTotalBytes,
  };
  if (inFlightMaintenanceByDir.has(cacheDir)) {
    queuedMaintenanceByDir.set(cacheDir, req);
    return;
  }
  const run = (async () => {
    let current: CacheDirMaintenanceRequest | undefined = req;
    try {
      while (current !== undefined) {
        await prunePersistedIndexCacheDir(
          cacheDir,
          current.keepFilename,
          current.maxFiles,
          current.maxTotalBytes,
        );
        current = queuedMaintenanceByDir.get(cacheDir);
        if (current !== undefined) {
          queuedMaintenanceByDir.delete(cacheDir);
        }
      }
    } finally {
      inFlightMaintenanceByDir.delete(cacheDir);
      const trailing = queuedMaintenanceByDir.get(cacheDir);
      if (trailing !== undefined) {
        queuedMaintenanceByDir.delete(cacheDir);
        schedulePersistedIndexCacheMaintenance(
          cacheDir,
          trailing.keepFilename,
          trailing.maxFiles,
          trailing.maxTotalBytes,
        );
      }
    }
  })();
  inFlightMaintenanceByDir.set(cacheDir, run);
  void run.catch(() => {});
}

export async function publishPersistedCacheFile(params: {
  runtimeBaseDir: string;
  targetPath: string;
  filePath: string;
  fileIdentity: PersistedTranscriptFileIdentity;
  snapshotSize: number;
  lastUpdated: string;
  serialized: string;
  logTag?: string;
}): Promise<boolean> {
  if (isPersistedTranscriptIndexCacheDisabled()) return false;
  if (params.snapshotSize < getPersistedTranscriptIndexCacheMinBytes()) {
    return false;
  }
  const { maxFiles, maxTotalBytes, maxFileBytes } = getEffectiveLimits();
  const byteLength = Buffer.byteLength(params.serialized, 'utf8');
  if (byteLength <= 0 || byteLength > maxFileBytes) {
    debugLogger.debug(
      `${params.logTag ?? 'persisted index cache'} write skipped oversized bytes=${byteLength} limit=${maxFileBytes}`,
    );
    return false;
  }
  const cacheDir = await ensureSafeCacheDir(params.runtimeBaseDir);
  if (!cacheDir) return false;

  const { targetPath } = params;
  const tmpName = `.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const tmpPath = path.join(cacheDir, tmpName);
  // A full index supersedes the temporary page. Serialize both publications
  // with the same lock so cleanup cannot race a newer page writer.
  const indexPath = persistedTranscriptIndexCachePath(
    params.runtimeBaseDir,
    params.filePath,
  );
  const pagePath = persistedTranscriptIndexCachePath(
    params.runtimeBaseDir,
    params.filePath,
    '.page',
  );
  const lockPath = `${targetPath === pagePath ? indexPath : targetPath}.lock`;
  let fh: fsp.FileHandle | undefined;
  let lockHandle: PublishLockHandle | null = null;
  let acquiredSlot = false;
  let releaseAttempted = false;
  try {
    fh = await fsp.open(tmpPath, getOpenFlags('createExclusive'), 0o600);
    await fh.writeFile(params.serialized, 'utf8');
    await fh.close();
    fh = undefined;

    await beforePublishLockHookForTest?.(params.filePath, params.snapshotSize);

    // Serialize header inspection, live transcript stat, and atomic rename
    // across concurrent processes targeting the same cache entry.
    lockHandle = await acquirePublishLock(lockPath);
    if (lockHandle === null) {
      await fsp.unlink(tmpPath).catch(() => {});
      return false;
    }
    acquiredSlot = true;

    await insidePublishLockHookForTest?.(params.filePath, params.snapshotSize);

    let liveStats: fs.Stats;
    try {
      liveStats = await fsp.stat(params.filePath);
    } catch {
      await fsp.unlink(tmpPath).catch(() => {});
      return false;
    }
    const liveLastUpdated = new Date(liveStats.mtimeMs).toISOString();
    if (
      liveStats.dev !== params.fileIdentity.dev ||
      liveStats.ino !== params.fileIdentity.ino ||
      liveStats.size < params.snapshotSize ||
      (liveStats.size === params.snapshotSize &&
        liveLastUpdated !== params.lastUpdated)
    ) {
      await fsp.unlink(tmpPath).catch(() => {});
      return false;
    }

    if (
      targetPath === pagePath &&
      (await isSafeRegularFileForRead(indexPath))
    ) {
      await fsp.unlink(tmpPath).catch(() => {});
      return false;
    }
    const existingResult = await readExistingCacheHeader(
      targetPath,
      params.filePath,
      maxFileBytes,
    );
    if (existingResult.kind === 'unreadable') {
      await fsp.unlink(tmpPath).catch(() => {});
      return false;
    }
    if (
      existingResult.kind === 'valid' &&
      existingResult.header.fileIdentity.dev === params.fileIdentity.dev &&
      existingResult.header.fileIdentity.ino === params.fileIdentity.ino &&
      existingResult.header.snapshotSize > params.snapshotSize &&
      liveStats.size >= existingResult.header.snapshotSize
    ) {
      await fsp.unlink(tmpPath).catch(() => {});
      return false;
    }

    try {
      const targetStat = await fsp.lstat(targetPath);
      if (targetStat.isSymbolicLink()) {
        await fsp.unlink(tmpPath).catch(() => {});
        return false;
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'ENOENT') {
        await fsp.unlink(tmpPath).catch(() => {});
        return false;
      }
    }

    await fsp.rename(tmpPath, targetPath);
    if (targetPath === indexPath && liveStats.size === params.snapshotSize) {
      await fsp.unlink(pagePath).catch(() => {});
    }
    // Release the per-target lock before scheduling coalesced background
    // directory maintenance so the caller returns immediately without waiting
    // on unrelated sessions' lock inspection or cache pruning.
    releaseAttempted = true;
    const releaseOutcome = await releasePublishLock(lockPath, lockHandle);
    if (releaseOutcome !== 'transient_error') {
      lockHandle = null;
      if (acquiredSlot) {
        acquiredSlot = false;
        activePublishLockSlots = Math.max(0, activePublishLockSlots - 1);
      }
    }
    schedulePersistedIndexCacheMaintenance(
      cacheDir,
      path.basename(targetPath),
      maxFiles,
      maxTotalBytes,
    );
    debugLogger.debug(
      `${params.logTag ?? 'persisted index cache'} written file=${params.filePath} snapshotSize=${params.snapshotSize} cacheBytes=${byteLength}`,
    );
    return true;
  } catch (error) {
    await fh?.close().catch(() => {});
    await fsp.unlink(tmpPath).catch(() => {});
    debugLogger.debug(
      `${params.logTag ?? 'persisted index cache'} write skipped path=${targetPath}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return false;
  } finally {
    if (lockHandle !== null) {
      const finalOutcome = await releasePublishLock(
        lockPath,
        lockHandle,
        releaseAttempted ? 1 : LOCK_RELEASE_MAX_ATTEMPTS,
      );
      if (finalOutcome === 'transient_error') {
        recordPendingReleaseLock(lockPath, lockHandle);
      }
    }
    if (acquiredSlot) {
      acquiredSlot = false;
      activePublishLockSlots = Math.max(0, activePublishLockSlots - 1);
    }
  }
}

export function persistTranscriptIndex(params: {
  runtimeBaseDir: string;
  index: PersistedTranscriptIndex;
  incrementalState?: PersistedIncrementalIndexState;
  estimatedIndexBytes?: number;
}): Promise<void> {
  return runOrSchedulePersistedTranscriptWrite({
    runtimeBaseDir: params.runtimeBaseDir,
    filePath: params.index.filePath,
    kind: 'index',
    snapshotSize: params.index.snapshotSize,
    lastUpdated: params.index.lastUpdated,
    fileIdentity: params.index.fileIdentity,
    run: () => writePersistedTranscriptIndex(params),
  });
}

export async function writePersistedTranscriptIndex(params: {
  runtimeBaseDir: string;
  index: PersistedTranscriptIndex;
  incrementalState?: PersistedIncrementalIndexState;
  estimatedIndexBytes?: number;
}): Promise<boolean> {
  if (isPersistedTranscriptIndexCacheDisabled()) return false;
  if (params.index.projectedRecords !== undefined) return false;
  if (params.index.snapshotSize < getPersistedTranscriptIndexCacheMinBytes()) {
    return false;
  }
  let serialized: string;
  try {
    serialized = serializePersistedTranscriptIndex(
      params.index,
      params.incrementalState,
      params.estimatedIndexBytes,
    );
  } catch {
    return false;
  }
  return publishPersistedCacheFile({
    runtimeBaseDir: params.runtimeBaseDir,
    targetPath: persistedTranscriptIndexCachePath(
      params.runtimeBaseDir,
      params.index.filePath,
    ),
    filePath: params.index.filePath,
    fileIdentity: params.index.fileIdentity,
    snapshotSize: params.index.snapshotSize,
    lastUpdated: params.index.lastUpdated,
    serialized,
  });
}
