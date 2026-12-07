/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import type { Part } from '@google/genai';
import { createDebugLogger } from '../utils/debugLogger.js';
import type { HistoryGap } from '../utils/conversation-chain.js';
import {
  TELEMETRY_DELETION_FIELDS,
  type TelemetryDeletionIds,
} from '../utils/message-group-deletion.js';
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
  computePrefixChunkRoot,
  parseSha256Midstate,
  serializeSha256Midstate,
  Sha256Incremental,
  type FinalizedPrefixHashState,
  type PrefixChunkState,
  type Sha256Midstate,
} from './session-transcript-prefix-hash.js';
import type { SessionTurnRecordHint } from './session-turn-state.js';

export type PersistedTranscriptNavigationTurnKind =
  | 'prompt'
  | 'realtime'
  | 'scheduled';

export interface PersistedTranscriptFileIdentity {
  dev: number;
  ino: number;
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
  resumeTokenCountsCandidate: boolean;
  attributionSnapshotCandidate: boolean;
  uiTelemetryCandidate: boolean;
  goalRecoveryCandidate: boolean;
  turnHint: SessionTurnRecordHint;
  navigationKind?: PersistedTranscriptNavigationTurnKind;
  navigationOrdinal?: number;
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

export const PERSISTED_INDEX_CACHE_VERSION = 1;
export const PERSISTED_INDEX_CACHE_MIN_SNAPSHOT_BYTES = 1 * 1024 * 1024;
export const PERSISTED_INDEX_CACHE_MAX_FILE_BYTES = 32 * 1024 * 1024;
export const PERSISTED_INDEX_CACHE_MAX_FILES = 32;
export const PERSISTED_INDEX_CACHE_MAX_TOTAL_BYTES = 128 * 1024 * 1024;
const STALE_TEMP_FILE_AGE_MS = 5 * 60 * 1000;
const DISABLE_ENV_VAR = 'QWEN_DISABLE_PERSISTED_TRANSCRIPT_INDEX_CACHE';
const CACHE_SUBDIR = path.join('cache', 'transcript-index');
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

const RECORD_TYPES: readonly TranscriptRecordType[] = [
  'user',
  'assistant',
  'tool_result',
  'system',
];
const RECORD_TYPE_TO_CODE = new Map<TranscriptRecordType, number>(
  RECORD_TYPES.map((t, i) => [t, i]),
);

const NAV_KINDS: readonly PersistedTranscriptNavigationTurnKind[] = [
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

export function resetPersistedTranscriptIndexCacheConfigForTest(): void {
  minSnapshotBytesForTest = undefined;
  disabledForTest = undefined;
  limitsForTest = undefined;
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
  return {
    maxFiles: limitsForTest?.maxFiles ?? PERSISTED_INDEX_CACHE_MAX_FILES,
    maxTotalBytes:
      limitsForTest?.maxTotalBytes ?? PERSISTED_INDEX_CACHE_MAX_TOTAL_BYTES,
    maxFileBytes:
      limitsForTest?.maxFileBytes ?? PERSISTED_INDEX_CACHE_MAX_FILE_BYTES,
  };
}

export function persistedTranscriptIndexCacheDir(
  runtimeBaseDir: string,
): string {
  return path.join(runtimeBaseDir, CACHE_SUBDIR);
}

export function persistedTranscriptIndexCachePath(
  runtimeBaseDir: string,
  filePath: string,
): string {
  const digest = crypto.createHash('sha256').update(filePath).digest('hex');
  return path.join(
    persistedTranscriptIndexCacheDir(runtimeBaseDir),
    `${digest}.v${PERSISTED_INDEX_CACHE_VERSION}.json`,
  );
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isNonNegativeFileId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isIsoTimestamp(value: unknown): value is string {
  if (!isNonEmptyString(value)) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed);
}

function isEngine(value: unknown): value is SessionExecutionEngine {
  return value === 'legacy' || value === 'managed';
}

function encodeFlags(entry: PersistedUuidIndexEntry): number {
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

function encodeChunkState(state: PrefixChunkState): unknown[] {
  return [
    state.chunkSize,
    state.totalLength,
    state.fullChunkHashes.toString('base64'),
    serializeSha256Midstate(state.tailMidstate),
    state.chunkRoot,
  ];
}

function decodeChunkState(
  raw: unknown,
  expectedLength: number,
): PrefixChunkState | undefined {
  if (!Array.isArray(raw) || raw.length !== 5) return undefined;
  const [chunkSize, totalLength, hashesB64, tailSpec, chunkRoot] = raw;
  if (
    !isNonNegativeInt(chunkSize) ||
    chunkSize === 0 ||
    !isNonNegativeInt(totalLength) ||
    totalLength !== expectedLength ||
    typeof hashesB64 !== 'string' ||
    typeof tailSpec !== 'string' ||
    typeof chunkRoot !== 'string' ||
    !SHA256_HEX_RE.test(chunkRoot)
  ) {
    return undefined;
  }
  const fullChunkHashes = Buffer.from(hashesB64, 'base64');
  if (fullChunkHashes.toString('base64') !== hashesB64) return undefined;
  const expectedFullChunks = Math.floor(totalLength / chunkSize);
  if (fullChunkHashes.length !== expectedFullChunks * 32) return undefined;
  const tailMidstate = parseSha256Midstate(tailSpec);
  if (!tailMidstate || tailMidstate.totalLength !== totalLength % chunkSize) {
    return undefined;
  }
  const recomputed = computePrefixChunkRoot(
    chunkSize,
    totalLength,
    fullChunkHashes,
    tailMidstate,
  );
  if (recomputed !== chunkRoot) return undefined;
  return {
    chunkSize,
    totalLength,
    fullChunkHashes,
    tailMidstate,
    chunkRoot,
  };
}

export function serializePersistedTranscriptIndex(
  index: PersistedTranscriptIndex,
  incrementalState?: PersistedIncrementalIndexState,
): string {
  const by: unknown[] = [];
  for (const [uuid, entry] of index.byUuid) {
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
      entry.parentUuid,
      RECORD_TYPE_TO_CODE.get(entry.type) ?? 0,
      encodeFlags(entry),
      flatSegments,
      entry.subtype ?? null,
      entry.lastUserPromptAt ?? null,
      entry.navigationKind !== undefined
        ? (NAV_KIND_TO_CODE.get(entry.navigationKind) ?? null)
        : null,
      entry.navigationOrdinal ?? null,
      entry.turnResultPromptId ?? null,
      entry.daemonPromptId ?? null,
      encodeTurnHint(entry.turnHint),
    ];
    by.push(row);
  }

  const phys = index.physicalRecords.map((rec) =>
    rec.subtype !== undefined
      ? [
          rec.uuid,
          rec.parentUuid,
          RECORD_TYPE_TO_CODE.get(rec.type) ?? 0,
          rec.subtype,
        ]
      : [rec.uuid, rec.parentUuid, RECORD_TYPE_TO_CODE.get(rec.type) ?? 0],
  );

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

  const nav = index.navigationTurns.map((t) => [
    t.turnId,
    t.replayPosition,
    NAV_KIND_TO_CODE.get(t.kind) ?? 0,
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

  let inc: Record<string, unknown> | undefined;
  if (incrementalState && SHA256_HEX_RE.test(incrementalState.prefixSha256)) {
    const bpr: unknown[] = [];
    for (const rec of incrementalState.branchPointRecords.values()) {
      bpr.push([
        rec.uuid,
        rec.parentUuid,
        RECORD_TYPE_TO_CODE.get(rec.type) ?? 0,
        rec.subtype ?? null,
        encodeBranchParts(rec.message?.parts),
        rec.systemPayload ?? null,
      ]);
    }
    inc = {
      sha: incrementalState.prefixSha256,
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
      ...(incrementalState.linearMidstate
        ? { lm: serializeSha256Midstate(incrementalState.linearMidstate) }
        : {}),
      ...(incrementalState.chunkState
        ? { cs: encodeChunkState(incrementalState.chunkState) }
        : {}),
      bpr,
    };
  }

  return JSON.stringify({
    v: PERSISTED_INDEX_CACHE_VERSION,
    fp: index.filePath,
    id: [index.fileIdentity.dev, index.fileIdentity.ino],
    sz: index.snapshotSize,
    lu: index.lastUpdated,
    st: index.startTime,
    rst: index.restoreStartTime,
    leaf: index.leafUuid,
    first: index.firstRecordUuid,
    src: index.sourceReadComplete ? 1 : 0,
    eng,
    phys,
    ...(del ? { del } : {}),
    rt: index.runtimeUuids,
    rp: index.replayUuids,
    nav,
    gsp: index.goalStatePositions,
    gaps,
    bp,
    by,
    ...(inc ? { inc } : {}),
  });
}

export function parsePersistedTranscriptIndex(
  raw: string,
  expectedFilePath: string,
): HydratedPersistedTranscriptIndex | undefined {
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
  const fileIdentity: PersistedTranscriptFileIdentity = {
    dev: rawId[0],
    ino: rawId[1],
  };

  const snapshotSize = obj['sz'];
  if (!isNonNegativeInt(snapshotSize) || snapshotSize === 0) return undefined;
  const lastUpdated = obj['lu'];
  const startTime = obj['st'];
  const restoreStartTime = obj['rst'];
  if (
    !isIsoTimestamp(lastUpdated) ||
    !isIsoTimestamp(startTime) ||
    !isIsoTimestamp(restoreStartTime)
  ) {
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
    filePath: expectedFilePath,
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

  // Decode byUuid first so downstream arrays can validate UUID membership.
  const rawBy = obj['by'];
  if (!Array.isArray(rawBy) || rawBy.length === 0) return undefined;
  const byUuid = new Map<string, PersistedUuidIndexEntry>();
  for (const row of rawBy) {
    if (!Array.isArray(row) || row.length !== 12) return undefined;
    const [
      uuid,
      parentUuid,
      typeCode,
      flags,
      flatSegs,
      subtype,
      lastUserPromptAt,
      navKindCode,
      navOrdinal,
      turnResultPromptId,
      daemonPromptId,
      rawTurnHint,
    ] = row;
    if (
      !isNonEmptyString(uuid) ||
      byUuid.has(uuid) ||
      (parentUuid !== null && typeof parentUuid !== 'string') ||
      typeof typeCode !== 'number' ||
      !Number.isInteger(typeCode) ||
      typeCode < 0 ||
      typeCode >= RECORD_TYPES.length ||
      !isNonNegativeInt(flags) ||
      flags > 1023 ||
      !Array.isArray(flatSegs) ||
      flatSegs.length === 0 ||
      flatSegs.length % 4 !== 0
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
    if (subtype !== null && typeof subtype !== 'string') return undefined;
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
    const turnHint = decodeTurnHint(rawTurnHint);
    if (!turnHint) return undefined;

    const entry: PersistedUuidIndexEntry = {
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
      ...(turnResultPromptId !== null ? { turnResultPromptId } : {}),
      ...(daemonPromptId !== null ? { daemonPromptId } : {}),
    };
    byUuid.set(uuid, entry);
  }

  if (!byUuid.has(leafUuid) || !byUuid.has(firstRecordUuid)) {
    return undefined;
  }

  const rawPhys = obj['phys'];
  if (!Array.isArray(rawPhys) || rawPhys.length === 0) return undefined;
  const physicalRecords: PersistedPhysicalRecordHint[] = [];
  for (const row of rawPhys) {
    if (!Array.isArray(row) || (row.length !== 3 && row.length !== 4)) {
      return undefined;
    }
    const [uuid, parentUuid, typeCode, subtype] = row;
    if (
      !isNonEmptyString(uuid) ||
      (parentUuid !== null && typeof parentUuid !== 'string') ||
      typeof typeCode !== 'number' ||
      !Number.isInteger(typeCode) ||
      typeCode < 0 ||
      typeCode >= RECORD_TYPES.length ||
      (row.length === 4 && typeof subtype !== 'string')
    ) {
      return undefined;
    }
    physicalRecords.push({
      uuid,
      parentUuid,
      type: RECORD_TYPES[typeCode]!,
      ...(row.length === 4 ? { subtype } : {}),
    });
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

  const rawRt = obj['rt'];
  const rawRp = obj['rp'];
  if (
    !Array.isArray(rawRt) ||
    !Array.isArray(rawRp) ||
    !rawRt.every((u): u is string => isNonEmptyString(u) && byUuid.has(u)) ||
    !rawRp.every((u): u is string => isNonEmptyString(u) && byUuid.has(u))
  ) {
    return undefined;
  }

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
      replayPosition >= rawRp.length ||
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
    navigationTurns.push({
      turnId,
      replayPosition,
      kind: NAV_KINDS[kindCode]!,
      ...(promptId !== null ? { promptId } : {}),
      ...(finalAssistantRecordId !== null ? { finalAssistantRecordId } : {}),
    });
  }

  const rawGsp = obj['gsp'];
  if (
    !Array.isArray(rawGsp) ||
    !rawGsp.every((p): p is number => isNonNegativeInt(p) && p < rawRp.length)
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
      typeof sha !== 'string' ||
      !SHA256_HEX_RE.test(sha) ||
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

    let linearMidstate: Sha256Midstate | undefined;
    if (incRec['lm'] !== undefined) {
      if (typeof incRec['lm'] !== 'string') return undefined;
      linearMidstate = parseSha256Midstate(incRec['lm']);
      if (
        !linearMidstate ||
        linearMidstate.totalLength !== snapshotSize ||
        Sha256Incremental.fromMidstate(linearMidstate).digestHex() !== sha
      ) {
        return undefined;
      }
    }

    let chunkState: PrefixChunkState | undefined;
    if (incRec['cs'] !== undefined) {
      chunkState = decodeChunkState(incRec['cs'], snapshotSize);
      if (!chunkState) return undefined;
    }

    const branchPointRecords = new Map<string, BranchPointRecord>();
    for (const row of rawBpr) {
      if (!Array.isArray(row) || row.length !== 6) return undefined;
      const [uuid, parentUuid, typeCode, subtype, rawParts, rawPayload] = row;
      if (
        !isNonEmptyString(uuid) ||
        branchPointRecords.has(uuid) ||
        (parentUuid !== null && typeof parentUuid !== 'string') ||
        typeof typeCode !== 'number' ||
        !Number.isInteger(typeCode) ||
        typeCode < 0 ||
        typeCode >= RECORD_TYPES.length ||
        (subtype !== null && typeof subtype !== 'string')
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
        ...(subtype !== null ? { subtype } : {}),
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
      prefixSha256: sha,
      ...(linearMidstate ? { linearMidstate } : {}),
      ...(chunkState ? { chunkState } : {}),
      endsWithNewline: nl === 1,
    };
  }

  return {
    index: {
      executionEngine,
      filePath: expectedFilePath,
      fileIdentity,
      snapshotSize,
      leafUuid,
      firstRecordUuid,
      physicalRecords,
      ...(deletedTelemetry ? { deletedTelemetry } : {}),
      sourceReadComplete: src === 1,
      runtimeUuids: rawRt,
      replayUuids: rawRp,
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

export type PersistedIndexLookupResult =
  | { kind: 'exact'; hydrated: HydratedPersistedTranscriptIndex }
  | {
      kind: 'prefix';
      base: {
        index: PersistedTranscriptIndex;
        state: PersistedIncrementalIndexState;
      };
    }
  | { kind: 'miss' };

export async function lookupPersistedTranscriptIndex(params: {
  runtimeBaseDir: string;
  filePath: string;
  fileIdentity: PersistedTranscriptFileIdentity;
  snapshotSize: number;
  lastUpdated: string;
  minPrefixSize?: number;
  signal?: AbortSignal;
}): Promise<PersistedIndexLookupResult> {
  const hydrated = await readPersistedTranscriptIndex({
    runtimeBaseDir: params.runtimeBaseDir,
    filePath: params.filePath,
    signal: params.signal,
  });
  if (!hydrated) return { kind: 'miss' };
  const sameId =
    hydrated.index.fileIdentity.dev === params.fileIdentity.dev &&
    hydrated.index.fileIdentity.ino === params.fileIdentity.ino;
  if (!sameId) return { kind: 'miss' };
  if (
    hydrated.index.snapshotSize === params.snapshotSize &&
    hydrated.index.lastUpdated === params.lastUpdated
  ) {
    return { kind: 'exact', hydrated };
  }
  if (
    params.fileIdentity.ino !== 0 &&
    hydrated.index.snapshotSize > 0 &&
    hydrated.index.snapshotSize < params.snapshotSize &&
    hydrated.incrementalState?.endsWithNewline === true &&
    hydrated.incrementalState.prefixSha256.length > 0 &&
    (params.minPrefixSize === undefined ||
      hydrated.index.snapshotSize > params.minPrefixSize)
  ) {
    return {
      kind: 'prefix',
      base: { index: hydrated.index, state: hydrated.incrementalState },
    };
  }
  return { kind: 'miss' };
}

export async function readPersistedTranscriptIndex(params: {
  runtimeBaseDir: string;
  filePath: string;
  signal?: AbortSignal;
}): Promise<HydratedPersistedTranscriptIndex | undefined> {
  params.signal?.throwIfAborted();
  if (isPersistedTranscriptIndexCacheDisabled()) return undefined;
  if (!(await isCacheAncestrySafeForRead(params.runtimeBaseDir))) {
    return undefined;
  }
  const cachePath = persistedTranscriptIndexCachePath(
    params.runtimeBaseDir,
    params.filePath,
  );
  if (!(await isSafeRegularFileForRead(cachePath))) return undefined;
  const { maxFileBytes } = getEffectiveLimits();
  let fh: fsp.FileHandle | undefined;
  try {
    fh = await fsp.open(cachePath, fs.constants.O_RDONLY | O_NOFOLLOW);
    params.signal?.throwIfAborted();
    const st = await fh.stat();
    if (!st.isFile() || st.size <= 0 || st.size > maxFileBytes) {
      return undefined;
    }
    const raw = await fh.readFile({ encoding: 'utf8' });
    params.signal?.throwIfAborted();
    return parsePersistedTranscriptIndex(raw, params.filePath);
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
    return undefined;
  } finally {
    await fh?.close().catch(() => {});
  }
}

async function readExistingCacheHeader(
  cachePath: string,
  expectedFilePath: string,
  maxFileBytes: number,
): Promise<
  | { fileIdentity: PersistedTranscriptFileIdentity; snapshotSize: number }
  | undefined
> {
  if (!(await isSafeRegularFileForRead(cachePath))) return undefined;
  let fh: fsp.FileHandle | undefined;
  try {
    fh = await fsp.open(cachePath, fs.constants.O_RDONLY | O_NOFOLLOW);
    const st = await fh.stat();
    if (!st.isFile() || st.size <= 0 || st.size > maxFileBytes) {
      return undefined;
    }
    const buf = Buffer.alloc(Math.min(st.size, 8192));
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const head = buf.subarray(0, bytesRead).toString('utf8');
    // Match the exact prefix layout produced by serializePersistedTranscriptIndex.
    const match =
      /^\{"v":1,"fp":("(?:[^"\\]|\\.)*"),"id":\[(\d+),(\d+)\],"sz":(\d+),/.exec(
        head,
      );
    if (!match) return undefined;
    const fp = JSON.parse(match[1]!) as unknown;
    if (fp !== expectedFilePath) return undefined;
    const dev = Number(match[2]);
    const ino = Number(match[3]);
    const snapshotSize = Number(match[4]);
    if (
      !isNonNegativeFileId(dev) ||
      !isNonNegativeFileId(ino) ||
      !isNonNegativeInt(snapshotSize)
    ) {
      return undefined;
    }
    return { fileIdentity: { dev, ino }, snapshotSize };
  } catch {
    return undefined;
  } finally {
    await fh?.close().catch(() => {});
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
    const entries: Array<{ name: string; size: number; mtimeMs: number }> = [];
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
      if (!name.endsWith(`.v${PERSISTED_INDEX_CACHE_VERSION}.json`)) continue;
      entries.push({ name, size: st.size, mtimeMs: st.mtimeMs });
    }
    let totalBytes = entries.reduce((sum, e) => sum + e.size, 0);
    if (entries.length <= maxFiles && totalBytes <= maxTotalBytes) return;
    // Evict oldest files first, sparing the just-written entry.
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    let remainingCount = entries.length;
    for (const entry of entries) {
      if (remainingCount <= maxFiles && totalBytes <= maxTotalBytes) break;
      if (entry.name === keepFilename) continue;
      try {
        await fsp.unlink(path.join(cacheDir, entry.name));
        remainingCount -= 1;
        totalBytes -= entry.size;
      } catch {
        // Best-effort eviction.
      }
    }
  } catch {
    // Best-effort pruning; never fail a read/write.
  }
}

export async function writePersistedTranscriptIndex(params: {
  runtimeBaseDir: string;
  index: PersistedTranscriptIndex;
  incrementalState?: PersistedIncrementalIndexState;
  verifiedFileSize: number;
}): Promise<boolean> {
  if (isPersistedTranscriptIndexCacheDisabled()) return false;
  if (params.index.projectedRecords !== undefined) return false;
  if (params.index.snapshotSize < getPersistedTranscriptIndexCacheMinBytes()) {
    return false;
  }
  const { maxFiles, maxTotalBytes, maxFileBytes } = getEffectiveLimits();
  let serialized: string;
  try {
    serialized = serializePersistedTranscriptIndex(
      params.index,
      params.incrementalState,
    );
  } catch {
    return false;
  }
  const byteLength = Buffer.byteLength(serialized, 'utf8');
  if (byteLength <= 0 || byteLength > maxFileBytes) {
    debugLogger.debug(
      `persisted index cache write skipped oversized bytes=${byteLength} limit=${maxFileBytes}`,
    );
    return false;
  }
  const cacheDir = await ensureSafeCacheDir(params.runtimeBaseDir);
  if (!cacheDir) return false;

  const targetPath = persistedTranscriptIndexCachePath(
    params.runtimeBaseDir,
    params.index.filePath,
  );
  const existing = await readExistingCacheHeader(
    targetPath,
    params.index.filePath,
    maxFileBytes,
  );
  if (
    existing &&
    existing.fileIdentity.dev === params.index.fileIdentity.dev &&
    existing.fileIdentity.ino === params.index.fileIdentity.ino &&
    existing.snapshotSize > params.index.snapshotSize &&
    params.verifiedFileSize >= existing.snapshotSize
  ) {
    return false;
  }

  const tmpName = `.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const tmpPath = path.join(cacheDir, tmpName);
  let fh: fsp.FileHandle | undefined;
  try {
    fh = await fsp.open(
      tmpPath,
      fs.constants.O_CREAT |
        fs.constants.O_EXCL |
        fs.constants.O_WRONLY |
        O_NOFOLLOW,
      0o600,
    );
    await fh.writeFile(serialized, 'utf8');
    await fh.close();
    fh = undefined;
    // Refuse replacing a symlinked target.
    try {
      const targetStat = await fsp.lstat(targetPath);
      if (targetStat.isSymbolicLink()) {
        await fsp.unlink(tmpPath).catch(() => {});
        return false;
      }
    } catch {
      // ENOENT is the normal case for first write.
    }
    await fsp.rename(tmpPath, targetPath);
    await prunePersistedIndexCacheDir(
      cacheDir,
      path.basename(targetPath),
      maxFiles,
      maxTotalBytes,
    );
    debugLogger.debug(
      `persisted index cache written file=${params.index.filePath} snapshotSize=${params.index.snapshotSize} cacheBytes=${byteLength}`,
    );
    return true;
  } catch (error) {
    await fh?.close().catch(() => {});
    await fsp.unlink(tmpPath).catch(() => {});
    debugLogger.debug(
      `persisted index cache write skipped path=${targetPath}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return false;
  }
}
