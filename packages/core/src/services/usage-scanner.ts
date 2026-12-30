/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  MAX_EMPTY_STDOUT_LINES,
  SESSION_SCAN_INACTIVITY_TIMEOUT_MS,
  createSessionScanInactivityWatchdog,
  isRustSessionScanDisabled,
  recordSessionScannerOutcome,
  resolveSessionScanner,
} from './session-scanner.js';
import {
  isSessionScannerWorkerEnabled,
  runSessionScannerWorker,
} from './session-scanner-worker.js';
import { tryOpenWorkerBackedChild } from './session-scanner-worker-ops.js';
import {
  createSessionScanNdjsonMachine,
  type SessionScanFrame,
} from './session-scan-ndjson.js';
import type { TokenUsageRecord } from './tokenUsageService.js';
import type { UsageSummaryRecord } from './usageHistoryService.js';

const RUST_USAGE_REPLAY_DEFAULT_MIN_FILES = 16;
const RUST_USAGE_REPLAY_DEFAULT_MIN_BYTES = 1024 * 1024;
const RUST_USAGE_DISCOVERY_DEFAULT_MIN_DIRS = 32;
const RUST_TOKEN_LEDGER_DEFAULT_MIN_BYTES = 256 * 1024;

const MAX_LEDGER_STDOUT_BYTES = 64 * 1024 * 1024;
const PERMANENT_SPAWN_ERROR_CODES = new Set([
  'ENOENT',
  'EACCES',
  'ENOEXEC',
  'EPERM',
]);

const debugLogger = createDebugLogger('USAGE_SCANNER');

const failedUsageBinaryPaths = new Set<string>();

function retireUsageBinary(binary: string, reason: string): void {
  if (failedUsageBinaryPaths.has(binary)) return;
  failedUsageBinaryPaths.add(binary);
  debugLogger.warn(
    `Retiring Rust usage-scanner helper ${binary} (${reason}); falling back to JS.`,
  );
}

export type UsageScannerSpawn = typeof spawn;
let spawnImpl: UsageScannerSpawn = spawn;
let resolveBinaryImpl: () => string | undefined = resolveSessionScanner;

export function setUsageScannerSpawnForTesting(
  fn: UsageScannerSpawn | undefined,
): void {
  spawnImpl = fn ?? spawn;
}

export function setUsageScannerBinaryResolverForTesting(
  fn: (() => string | undefined) | undefined,
): void {
  resolveBinaryImpl = fn ?? resolveSessionScanner;
}

let readlineUnicodeSeparatorsOverride: boolean | undefined;

/**
 * Forces the host readline compatibility flag so both line-boundary modes are
 * observable on one Node major; `undefined` restores the host-derived rule.
 */
export function setUsageReadlineUnicodeSeparatorsForTesting(
  value: boolean | undefined,
): void {
  readlineUnicodeSeparatorsOverride = value;
}

let hostReadlineUnicodeSeparators: boolean | undefined;

export function usesReadlineUnicodeSeparators(): boolean {
  if (readlineUnicodeSeparatorsOverride !== undefined) {
    return readlineUnicodeSeparatorsOverride;
  }
  if (hostReadlineUnicodeSeparators === undefined) {
    // Readline changes can be backported to an LTS release.
    const input = new PassThrough();
    const reader = readline.createInterface({ input, crlfDelay: Infinity });
    let lines = 0;
    reader.on('line', () => lines++);
    input.end('a\u2028b\u2029c\n');
    reader.close();
    hostReadlineUnicodeSeparators = lines === 3;
  }
  return hostReadlineUnicodeSeparators;
}

export function resetUsageScannerForTesting(): void {
  failedUsageBinaryPaths.clear();
  spawnImpl = spawn;
  resolveBinaryImpl = resolveSessionScanner;
  readlineUnicodeSeparatorsOverride = undefined;
}

export function isRustUsageScanDisabled(): boolean {
  if (isRustSessionScanDisabled()) return true;
  const value = process.env['QWEN_DISABLE_RUST_USAGE_SCAN']?.trim();
  return value === '1' || value?.toLowerCase() === 'true';
}

function getRustUsageReplayMinFiles(): number {
  const raw = process.env['QWEN_USAGE_REPLAY_MIN_FILES']?.trim();
  if (!raw) return RUST_USAGE_REPLAY_DEFAULT_MIN_FILES;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0
    ? parsed
    : RUST_USAGE_REPLAY_DEFAULT_MIN_FILES;
}

function getRustUsageReplayMinBytes(): number {
  const raw = process.env['QWEN_USAGE_REPLAY_MIN_BYTES']?.trim();
  if (!raw) return RUST_USAGE_REPLAY_DEFAULT_MIN_BYTES;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0
    ? parsed
    : RUST_USAGE_REPLAY_DEFAULT_MIN_BYTES;
}

export function getRustUsageDiscoveryMinDirs(): number {
  const raw = process.env['QWEN_USAGE_DISCOVERY_MIN_DIRS']?.trim();
  if (!raw) return RUST_USAGE_DISCOVERY_DEFAULT_MIN_DIRS;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0
    ? parsed
    : RUST_USAGE_DISCOVERY_DEFAULT_MIN_DIRS;
}

function hasControlSeparator(s: string): boolean {
  return s.includes('\n') || s.includes('\r') || s.includes('\t');
}

export function isNativeUsageDiscoveryEligible(
  projDirCount: number,
  cachedCountForRoot: number,
  projectsDir: string,
): boolean {
  if (hasControlSeparator(projectsDir)) return false;
  if (!resolveUsageScannerBinary()) return false;
  const minDirs = getRustUsageDiscoveryMinDirs();
  return (
    projDirCount >= minDirs || (minDirs > 0 && cachedCountForRoot >= minDirs)
  );
}

export function getRustTokenLedgerMinBytes(): number {
  const raw = process.env['QWEN_TOKEN_LEDGER_MIN_BYTES']?.trim();
  if (!raw) return RUST_TOKEN_LEDGER_DEFAULT_MIN_BYTES;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0
    ? parsed
    : RUST_TOKEN_LEDGER_DEFAULT_MIN_BYTES;
}

function resolveUsageScannerBinary(): string | null {
  if (isRustUsageScanDisabled()) return null;
  const binary = resolveBinaryImpl();
  if (!binary || failedUsageBinaryPaths.has(binary)) return null;
  return binary;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function isOptionalString(v: unknown): v is string | null {
  return v === null || typeof v === 'string';
}

function isOptionalFiniteNumber(v: unknown): v is number | null {
  return v === null || isFiniteNumber(v);
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((item) => typeof item === 'string');
}

function isDecimalU64String(v: unknown): v is string {
  return typeof v === 'string' && /^\d{1,20}$/.test(v);
}

function isHexSha256(v: unknown): v is string {
  return typeof v === 'string' && /^[0-9a-f]{64}$/i.test(v);
}

const MAX_TRACKED_EXECUTION_IDS = 10_000;

function compareUtf8(a: string, b: string): number {
  if (a === b) return 0;
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

export interface RustUsageModelTuple {
  readonly name: string;
  readonly requests: number;
  readonly errors: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens: number;
  readonly thoughtsTokens: number;
  readonly totalTokens: number;
  readonly totalLatencyMs: number;
  readonly errorLatencyMs: number;
}

export interface RustUsageToolTuple {
  readonly name: string;
  readonly count: number;
  readonly success: number;
  readonly fail: number;
  readonly totalDurationMs: number;
}

export interface RustPostRunApiEvent {
  readonly isError: boolean;
  readonly executionId: string;
  readonly effectiveTime: number;
  readonly model: string;
  readonly durationMs: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens: number;
  readonly thoughtsTokens: number;
  readonly totalTokens: number;
}

export interface RustUsageTranscriptData {
  readonly sessionId: string;
  readonly cwd: string;
  readonly headerTimestamp: string | null;
  readonly endTimestamp: string | null;
  readonly lastTsFallback: string | null;
  readonly hasEvents: boolean;
  readonly hasUnreadableTime: boolean;
  readonly maxObservedTime: number | null;
  readonly firstEventTime: number | null;
  readonly latestEventTime: number | null;
  readonly models: readonly RustUsageModelTuple[];
  readonly toolTotalCalls: number;
  readonly toolTotalSuccess: number;
  readonly toolTotalFail: number;
  readonly toolsByName: readonly RustUsageToolTuple[];
  readonly linesAdded: number;
  readonly linesRemoved: number;
  readonly executionIdsOmitted?: boolean;
  readonly hasRequestExecutionIds?: boolean;
  readonly seenExecIdEvents?: number;
  readonly execIdsOverflowed?: boolean;
  readonly requestExecutionIds?: readonly string[];
  readonly successfulRequestExecutionIds?: readonly string[];
  readonly postRunApiEvents?: readonly RustPostRunApiEvent[];
  readonly prefixFingerprint?: string;
  readonly fpSize?: number;
  readonly fpDev?: string;
  readonly fpIno?: string;
  readonly fpMtimeSecs?: number;
  readonly fpMtimeNanos?: number;
  readonly floatInputAbs?: number;
}

export interface RustUsageDeltaData {
  readonly hasRows: boolean;
  readonly endTimestamp: string | null;
  readonly lastTsFallback: string | null;
  readonly hasEvents: boolean;
  readonly hasUnreadableTime: boolean;
  readonly maxObservedTime: number | null;
  readonly firstEventTime: number | null;
  readonly latestEventTime: number | null;
  readonly models: readonly RustUsageModelTuple[];
  readonly toolTotalCalls: number;
  readonly toolTotalSuccess: number;
  readonly toolTotalFail: number;
  readonly toolsByName: readonly RustUsageToolTuple[];
  readonly linesAdded: number;
  readonly linesRemoved: number;
  readonly executionIdsOmitted?: boolean;
  readonly hasRequestExecutionIds?: boolean;
  readonly seenExecIdEvents?: number;
  readonly execIdsOverflowed?: boolean;
  readonly requestExecutionIds?: readonly string[];
  readonly successfulRequestExecutionIds?: readonly string[];
  readonly deltaFloatInputAbs: number;
  readonly prefixFingerprint?: string;
  readonly fpSize?: number;
  readonly fpDev?: string;
  readonly fpIno?: string;
  readonly fpMtimeSecs?: number;
  readonly fpMtimeNanos?: number;
}

export interface RustUsageIncrementalBase {
  readonly cachedSize: number;
  readonly dev: string;
  readonly ino: string;
  readonly prefixFingerprint: string;
  readonly omitExecutionIds: boolean;
  readonly floatInputAbs: number;
  readonly seenExecIdEvents: number;
}

export type RustUsageFileOutcome =
  | { readonly status: 'ok'; readonly data: RustUsageTranscriptData }
  | { readonly status: 'delta'; readonly data: RustUsageDeltaData }
  | { readonly status: 'empty' }
  | { readonly status: 'skip' }
  | { readonly status: 'fallback' };

interface ParsedRustUsageCommonPayload {
  readonly endTimestamp: string | null;
  readonly lastTsFallback: string | null;
  readonly hasEvents: boolean;
  readonly hasUnreadableTime: boolean;
  readonly maxObservedTime: number | null;
  readonly firstEventTime: number | null;
  readonly latestEventTime: number | null;
  readonly models: readonly RustUsageModelTuple[];
  readonly toolTotalCalls: number;
  readonly toolTotalSuccess: number;
  readonly toolTotalFail: number;
  readonly toolsByName: readonly RustUsageToolTuple[];
  readonly linesAdded: number;
  readonly linesRemoved: number;
  readonly executionIdsOmitted?: boolean;
  readonly hasRequestExecutionIds?: boolean;
  readonly seenExecIdEvents?: number;
  readonly execIdsOverflowed?: boolean;
  readonly requestExecutionIds?: readonly string[];
  readonly successfulRequestExecutionIds?: readonly string[];
  readonly postRunApiEvents?: readonly RustPostRunApiEvent[];
  readonly prefixFingerprint?: string;
  readonly fpSize?: number;
  readonly fpDev?: string;
  readonly fpIno?: string;
  readonly fpMtimeSecs?: number;
  readonly fpMtimeNanos?: number;
}

function parseRustUsageCommonPayload(
  obj: Record<string, unknown>,
): ParsedRustUsageCommonPayload | null {
  if (
    !isOptionalString(obj['endTimestamp']) ||
    !isOptionalString(obj['lastTsFallback']) ||
    typeof obj['hasEvents'] !== 'boolean' ||
    typeof obj['hasUnreadableTime'] !== 'boolean' ||
    !isOptionalFiniteNumber(obj['maxObservedTime']) ||
    !isOptionalFiniteNumber(obj['firstEventTime']) ||
    !isOptionalFiniteNumber(obj['latestEventTime']) ||
    !Array.isArray(obj['models']) ||
    !Array.isArray(obj['tools']) ||
    obj['tools'].length !== 4 ||
    !Array.isArray(obj['files']) ||
    obj['files'].length !== 2
  ) {
    return null;
  }

  const models: RustUsageModelTuple[] = [];
  for (const entry of obj['models']) {
    if (
      !Array.isArray(entry) ||
      entry.length !== 2 ||
      typeof entry[0] !== 'string' ||
      !Array.isArray(entry[1]) ||
      entry[1].length !== 9 ||
      !entry[1].every(isFiniteNumber)
    ) {
      return null;
    }
    const c = entry[1] as number[];
    models.push({
      name: entry[0],
      requests: c[0]!,
      errors: c[1]!,
      inputTokens: c[2]!,
      outputTokens: c[3]!,
      cachedTokens: c[4]!,
      thoughtsTokens: c[5]!,
      totalTokens: c[6]!,
      totalLatencyMs: c[7]!,
      errorLatencyMs: c[8]!,
    });
  }

  const toolsRaw = obj['tools'];
  if (
    !isFiniteNumber(toolsRaw[0]) ||
    !isFiniteNumber(toolsRaw[1]) ||
    !isFiniteNumber(toolsRaw[2]) ||
    !Array.isArray(toolsRaw[3])
  ) {
    return null;
  }
  const toolsByName: RustUsageToolTuple[] = [];
  for (const entry of toolsRaw[3]) {
    if (
      !Array.isArray(entry) ||
      entry.length !== 2 ||
      typeof entry[0] !== 'string' ||
      !Array.isArray(entry[1]) ||
      entry[1].length !== 4 ||
      !entry[1].every(isFiniteNumber)
    ) {
      return null;
    }
    const c = entry[1] as number[];
    toolsByName.push({
      name: entry[0],
      count: c[0]!,
      success: c[1]!,
      fail: c[2]!,
      totalDurationMs: c[3]!,
    });
  }

  const filesRaw = obj['files'];
  if (!isFiniteNumber(filesRaw[0]) || !isFiniteNumber(filesRaw[1])) {
    return null;
  }

  let executionIdsOmitted = false;
  if (obj['executionIdsOmitted'] !== undefined) {
    if (typeof obj['executionIdsOmitted'] !== 'boolean') return null;
    executionIdsOmitted = obj['executionIdsOmitted'];
  }
  let hasRequestExecutionIds = false;
  if (obj['hasRequestExecutionIds'] !== undefined) {
    if (
      !executionIdsOmitted ||
      typeof obj['hasRequestExecutionIds'] !== 'boolean'
    ) {
      return null;
    }
    hasRequestExecutionIds = obj['hasRequestExecutionIds'];
  }
  let seenExecIdEvents: number | undefined;
  if (obj['seenExecIdEvents'] !== undefined) {
    if (
      !executionIdsOmitted ||
      typeof obj['seenExecIdEvents'] !== 'number' ||
      !Number.isInteger(obj['seenExecIdEvents']) ||
      obj['seenExecIdEvents'] < 0 ||
      obj['seenExecIdEvents'] > MAX_TRACKED_EXECUTION_IDS
    ) {
      return null;
    }
    seenExecIdEvents = obj['seenExecIdEvents'];
  }
  let execIdsOverflowed = false;
  if (obj['execIdsOverflowed'] !== undefined) {
    if (executionIdsOmitted || typeof obj['execIdsOverflowed'] !== 'boolean') {
      return null;
    }
    execIdsOverflowed = obj['execIdsOverflowed'];
  }
  let requestExecutionIds: string[] | undefined;
  if (obj['requestExecutionIds'] !== undefined) {
    if (
      executionIdsOmitted ||
      execIdsOverflowed ||
      !isStringArray(obj['requestExecutionIds'])
    ) {
      return null;
    }
    requestExecutionIds = obj['requestExecutionIds'];
  }
  let successfulRequestExecutionIds: string[] | undefined;
  if (obj['successfulRequestExecutionIds'] !== undefined) {
    if (
      executionIdsOmitted ||
      execIdsOverflowed ||
      !isStringArray(obj['successfulRequestExecutionIds'])
    ) {
      return null;
    }
    successfulRequestExecutionIds = obj['successfulRequestExecutionIds'];
  }
  if (obj['allExecutionIdsSuccessful'] !== undefined) {
    if (
      executionIdsOmitted ||
      execIdsOverflowed ||
      typeof obj['allExecutionIdsSuccessful'] !== 'boolean'
    ) {
      return null;
    }
    if (obj['allExecutionIdsSuccessful']) {
      if (
        !requestExecutionIds ||
        successfulRequestExecutionIds !== undefined ||
        obj['failedRequestExecutionIds'] !== undefined
      ) {
        return null;
      }
      successfulRequestExecutionIds = requestExecutionIds;
    }
  }
  if (obj['failedRequestExecutionIds'] !== undefined) {
    if (
      executionIdsOmitted ||
      execIdsOverflowed ||
      !requestExecutionIds ||
      successfulRequestExecutionIds !== undefined ||
      !isStringArray(obj['failedRequestExecutionIds'])
    ) {
      return null;
    }
    const failedSet = new Set(obj['failedRequestExecutionIds']);
    if (failedSet.size !== obj['failedRequestExecutionIds'].length) {
      return null;
    }
    const reqSet = new Set(requestExecutionIds);
    for (const id of failedSet) {
      if (!reqSet.has(id)) return null;
    }
    const rebuiltSuccessful = requestExecutionIds.filter(
      (id) => !failedSet.has(id),
    );
    if (rebuiltSuccessful.length > 0) {
      successfulRequestExecutionIds = rebuiltSuccessful;
    }
  }
  let postRunApiEvents: RustPostRunApiEvent[] | undefined;
  if (obj['postRunApiEvents'] !== undefined) {
    if (!Array.isArray(obj['postRunApiEvents'])) return null;
    postRunApiEvents = [];
    for (const rawEv of obj['postRunApiEvents']) {
      if (
        !Array.isArray(rawEv) ||
        rawEv.length !== 10 ||
        (rawEv[0] !== 0 && rawEv[0] !== 1) ||
        typeof rawEv[1] !== 'string' ||
        !isFiniteNumber(rawEv[2]) ||
        typeof rawEv[3] !== 'string' ||
        !isFiniteNumber(rawEv[4]) ||
        !isFiniteNumber(rawEv[5]) ||
        !isFiniteNumber(rawEv[6]) ||
        !isFiniteNumber(rawEv[7]) ||
        !isFiniteNumber(rawEv[8]) ||
        !isFiniteNumber(rawEv[9])
      ) {
        return null;
      }
      postRunApiEvents.push({
        isError: rawEv[0] === 1,
        executionId: rawEv[1],
        effectiveTime: rawEv[2],
        model: rawEv[3],
        durationMs: rawEv[4],
        inputTokens: rawEv[5],
        outputTokens: rawEv[6],
        cachedTokens: rawEv[7],
        thoughtsTokens: rawEv[8],
        totalTokens: rawEv[9],
      });
    }
  }

  let prefixFingerprint: string | undefined;
  let fpSize: number | undefined;
  let fpDev: string | undefined;
  let fpIno: string | undefined;
  let fpMtimeSecs: number | undefined;
  let fpMtimeNanos: number | undefined;
  if (obj['prefixFp'] !== undefined) {
    if (
      !isHexSha256(obj['prefixFp']) ||
      typeof obj['fpSize'] !== 'number' ||
      !Number.isSafeInteger(obj['fpSize']) ||
      obj['fpSize'] <= 0 ||
      !isDecimalU64String(obj['fpDev']) ||
      !isDecimalU64String(obj['fpIno']) ||
      typeof obj['fpMs'] !== 'number' ||
      !Number.isSafeInteger(obj['fpMs']) ||
      typeof obj['fpMn'] !== 'number' ||
      !Number.isSafeInteger(obj['fpMn'])
    ) {
      return null;
    }
    prefixFingerprint = obj['prefixFp'].toLowerCase();
    fpSize = obj['fpSize'];
    fpDev = obj['fpDev'];
    fpIno = obj['fpIno'];
    fpMtimeSecs = obj['fpMs'];
    fpMtimeNanos = obj['fpMn'];
  }

  return {
    endTimestamp: obj['endTimestamp'],
    lastTsFallback: obj['lastTsFallback'],
    hasEvents: obj['hasEvents'],
    hasUnreadableTime: obj['hasUnreadableTime'],
    maxObservedTime: obj['maxObservedTime'],
    firstEventTime: obj['firstEventTime'],
    latestEventTime: obj['latestEventTime'],
    models,
    toolTotalCalls: toolsRaw[0],
    toolTotalSuccess: toolsRaw[1],
    toolTotalFail: toolsRaw[2],
    toolsByName,
    linesAdded: filesRaw[0],
    linesRemoved: filesRaw[1],
    ...(executionIdsOmitted ? { executionIdsOmitted: true } : {}),
    ...(hasRequestExecutionIds ? { hasRequestExecutionIds: true } : {}),
    ...(seenExecIdEvents !== undefined ? { seenExecIdEvents } : {}),
    ...(execIdsOverflowed ? { execIdsOverflowed: true } : {}),
    ...(requestExecutionIds ? { requestExecutionIds } : {}),
    ...(successfulRequestExecutionIds ? { successfulRequestExecutionIds } : {}),
    ...(postRunApiEvents ? { postRunApiEvents } : {}),
    ...(prefixFingerprint !== undefined
      ? {
          prefixFingerprint,
          fpSize,
          fpDev,
          fpIno,
          fpMtimeSecs,
          fpMtimeNanos,
        }
      : {}),
  };
}

function parseRustUsageOkPayload(
  obj: Record<string, unknown>,
): RustUsageTranscriptData | null {
  if (
    typeof obj['sessionId'] !== 'string' ||
    typeof obj['cwd'] !== 'string' ||
    !isOptionalString(obj['headerTimestamp'])
  ) {
    return null;
  }
  const common = parseRustUsageCommonPayload(obj);
  if (!common) return null;
  let floatInputAbs: number | undefined;
  if (obj['floatAbs'] !== undefined) {
    if (
      typeof obj['floatAbs'] !== 'number' ||
      !Number.isSafeInteger(obj['floatAbs']) ||
      obj['floatAbs'] < 0
    ) {
      return null;
    }
    floatInputAbs = obj['floatAbs'];
  }
  return {
    sessionId: obj['sessionId'],
    cwd: obj['cwd'],
    headerTimestamp: obj['headerTimestamp'],
    ...common,
    ...(floatInputAbs !== undefined ? { floatInputAbs } : {}),
  };
}

function parseRustUsageDeltaPayload(
  obj: Record<string, unknown>,
): RustUsageDeltaData | null {
  if (
    typeof obj['hasRows'] !== 'boolean' ||
    typeof obj['deltaFloatAbs'] !== 'number' ||
    !Number.isSafeInteger(obj['deltaFloatAbs']) ||
    obj['deltaFloatAbs'] < 0
  ) {
    return null;
  }
  const common = parseRustUsageCommonPayload(obj);
  if (!common || common.postRunApiEvents !== undefined) return null;
  return {
    hasRows: obj['hasRows'],
    endTimestamp: common.endTimestamp,
    lastTsFallback: common.lastTsFallback,
    hasEvents: common.hasEvents,
    hasUnreadableTime: common.hasUnreadableTime,
    maxObservedTime: common.maxObservedTime,
    firstEventTime: common.firstEventTime,
    latestEventTime: common.latestEventTime,
    models: common.models,
    toolTotalCalls: common.toolTotalCalls,
    toolTotalSuccess: common.toolTotalSuccess,
    toolTotalFail: common.toolTotalFail,
    toolsByName: common.toolsByName,
    linesAdded: common.linesAdded,
    linesRemoved: common.linesRemoved,
    ...(common.executionIdsOmitted ? { executionIdsOmitted: true } : {}),
    ...(common.hasRequestExecutionIds ? { hasRequestExecutionIds: true } : {}),
    ...(common.seenExecIdEvents !== undefined
      ? { seenExecIdEvents: common.seenExecIdEvents }
      : {}),
    ...(common.execIdsOverflowed ? { execIdsOverflowed: true } : {}),
    ...(common.requestExecutionIds
      ? { requestExecutionIds: common.requestExecutionIds }
      : {}),
    ...(common.successfulRequestExecutionIds
      ? { successfulRequestExecutionIds: common.successfulRequestExecutionIds }
      : {}),
    deltaFloatInputAbs: obj['deltaFloatAbs'],
    ...(common.prefixFingerprint !== undefined
      ? {
          prefixFingerprint: common.prefixFingerprint,
          fpSize: common.fpSize,
          fpDev: common.fpDev,
          fpIno: common.fpIno,
          fpMtimeSecs: common.fpMtimeSecs,
          fpMtimeNanos: common.fpMtimeNanos,
        }
      : {}),
  };
}

/**
 * Merges an incremental Rust tail delta into a cached exact-mergeable prefix
 * summary, preserving first-seen model/tool order, timestamp precedence, and
 * execution-ID overflow semantics. Returns `null` if any cross-boundary
 * safety invariant fails so the caller falls back to a full scan.
 */
export function mergeRustUsageDelta(
  prefix: RustUsageTranscriptData,
  delta: RustUsageDeltaData,
): RustUsageTranscriptData | null {
  const prefixOmit = prefix.executionIdsOmitted === true;
  const deltaOmit = delta.executionIdsOmitted === true;
  if (prefixOmit !== deltaOmit) return null;
  if (prefix.postRunApiEvents !== undefined) return null;
  if (
    prefix.floatInputAbs === undefined ||
    !Number.isSafeInteger(prefix.floatInputAbs) ||
    prefix.floatInputAbs < 0
  ) {
    return null;
  }
  const combinedFloatAbs = prefix.floatInputAbs + delta.deltaFloatInputAbs;
  if (!Number.isSafeInteger(combinedFloatAbs)) {
    return null;
  }

  let seenExecIdEvents: number | undefined;
  let hasRequestExecutionIds = false;
  let execIdsOverflowed = false;
  let requestExecutionIds: string[] | undefined;
  let successfulRequestExecutionIds: string[] | undefined;

  if (prefixOmit) {
    const combinedSeen =
      (prefix.seenExecIdEvents ?? 0) + (delta.seenExecIdEvents ?? 0);
    if (combinedSeen > MAX_TRACKED_EXECUTION_IDS) {
      return null;
    }
    seenExecIdEvents = combinedSeen > 0 ? combinedSeen : undefined;
    hasRequestExecutionIds =
      prefix.hasRequestExecutionIds === true ||
      delta.hasRequestExecutionIds === true ||
      combinedSeen > 0;
  } else if (prefix.execIdsOverflowed || delta.execIdsOverflowed) {
    execIdsOverflowed = true;
  } else {
    const reqSet = new Set<string>(prefix.requestExecutionIds ?? []);
    for (const id of delta.requestExecutionIds ?? []) {
      reqSet.add(id);
    }
    if (reqSet.size > MAX_TRACKED_EXECUTION_IDS) {
      execIdsOverflowed = true;
    } else if (reqSet.size > 0) {
      requestExecutionIds = [...reqSet].sort(compareUtf8);
      const succSet = new Set<string>(
        prefix.successfulRequestExecutionIds ?? [],
      );
      for (const id of delta.successfulRequestExecutionIds ?? []) {
        succSet.add(id);
      }
      if (succSet.size > 0) {
        successfulRequestExecutionIds = [...succSet].sort(compareUtf8);
      }
    }
  }

  const modelMap = new Map<
    string,
    {
      requests: number;
      errors: number;
      inputTokens: number;
      outputTokens: number;
      cachedTokens: number;
      thoughtsTokens: number;
      totalTokens: number;
      totalLatencyMs: number;
      errorLatencyMs: number;
    }
  >();
  for (const m of prefix.models) {
    modelMap.set(m.name, {
      requests: m.requests,
      errors: m.errors,
      inputTokens: m.inputTokens,
      outputTokens: m.outputTokens,
      cachedTokens: m.cachedTokens,
      thoughtsTokens: m.thoughtsTokens,
      totalTokens: m.totalTokens,
      totalLatencyMs: m.totalLatencyMs,
      errorLatencyMs: m.errorLatencyMs,
    });
  }
  for (const dm of delta.models) {
    const existing = modelMap.get(dm.name);
    if (existing) {
      existing.requests += dm.requests;
      existing.errors += dm.errors;
      existing.inputTokens += dm.inputTokens;
      existing.outputTokens += dm.outputTokens;
      existing.cachedTokens += dm.cachedTokens;
      existing.thoughtsTokens += dm.thoughtsTokens;
      existing.totalTokens += dm.totalTokens;
      existing.totalLatencyMs += dm.totalLatencyMs;
      existing.errorLatencyMs += dm.errorLatencyMs;
    } else {
      modelMap.set(dm.name, {
        requests: dm.requests,
        errors: dm.errors,
        inputTokens: dm.inputTokens,
        outputTokens: dm.outputTokens,
        cachedTokens: dm.cachedTokens,
        thoughtsTokens: dm.thoughtsTokens,
        totalTokens: dm.totalTokens,
        totalLatencyMs: dm.totalLatencyMs,
        errorLatencyMs: dm.errorLatencyMs,
      });
    }
  }
  const models: RustUsageModelTuple[] = [];
  for (const [name, m] of modelMap) {
    models.push({ name, ...m });
  }

  const toolMap = new Map<
    string,
    {
      count: number;
      success: number;
      fail: number;
      totalDurationMs: number;
    }
  >();
  for (const t of prefix.toolsByName) {
    toolMap.set(t.name, {
      count: t.count,
      success: t.success,
      fail: t.fail,
      totalDurationMs: t.totalDurationMs,
    });
  }
  for (const dt of delta.toolsByName) {
    const existing = toolMap.get(dt.name);
    if (existing) {
      existing.count += dt.count;
      existing.success += dt.success;
      existing.fail += dt.fail;
      existing.totalDurationMs += dt.totalDurationMs;
    } else {
      toolMap.set(dt.name, {
        count: dt.count,
        success: dt.success,
        fail: dt.fail,
        totalDurationMs: dt.totalDurationMs,
      });
    }
  }
  const toolsByName: RustUsageToolTuple[] = [];
  for (const [name, t] of toolMap) {
    toolsByName.push({ name, ...t });
  }

  const maxOpt = (a: number | null, b: number | null): number | null => {
    if (a === null) return b;
    if (b === null) return a;
    return Math.max(a, b);
  };
  const minOpt = (a: number | null, b: number | null): number | null => {
    if (a === null) return b;
    if (b === null) return a;
    return Math.min(a, b);
  };

  return {
    sessionId: prefix.sessionId,
    cwd: prefix.cwd,
    headerTimestamp: prefix.headerTimestamp,
    endTimestamp: delta.hasRows ? delta.endTimestamp : prefix.endTimestamp,
    lastTsFallback:
      delta.lastTsFallback !== null
        ? delta.lastTsFallback
        : prefix.lastTsFallback,
    hasEvents: prefix.hasEvents || delta.hasEvents,
    hasUnreadableTime: prefix.hasUnreadableTime || delta.hasUnreadableTime,
    maxObservedTime: maxOpt(prefix.maxObservedTime, delta.maxObservedTime),
    firstEventTime: minOpt(prefix.firstEventTime, delta.firstEventTime),
    latestEventTime: maxOpt(prefix.latestEventTime, delta.latestEventTime),
    models,
    toolTotalCalls: prefix.toolTotalCalls + delta.toolTotalCalls,
    toolTotalSuccess: prefix.toolTotalSuccess + delta.toolTotalSuccess,
    toolTotalFail: prefix.toolTotalFail + delta.toolTotalFail,
    toolsByName,
    linesAdded: prefix.linesAdded + delta.linesAdded,
    linesRemoved: prefix.linesRemoved + delta.linesRemoved,
    ...(prefixOmit ? { executionIdsOmitted: true } : {}),
    ...(hasRequestExecutionIds ? { hasRequestExecutionIds: true } : {}),
    ...(seenExecIdEvents !== undefined ? { seenExecIdEvents } : {}),
    ...(execIdsOverflowed ? { execIdsOverflowed: true } : {}),
    ...(requestExecutionIds ? { requestExecutionIds } : {}),
    ...(successfulRequestExecutionIds ? { successfulRequestExecutionIds } : {}),
    floatInputAbs: combinedFloatAbs,
    ...(delta.prefixFingerprint !== undefined
      ? {
          prefixFingerprint: delta.prefixFingerprint,
          fpSize: delta.fpSize,
          fpDev: delta.fpDev,
          fpIno: delta.fpIno,
          fpMtimeSecs: delta.fpMtimeSecs,
          fpMtimeNanos: delta.fpMtimeNanos,
        }
      : {}),
  };
}

interface ModelAccumulatorFields {
  readonly requests: number;
  readonly errors: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens: number;
  readonly thoughtsTokens: number;
  readonly totalTokens: number;
  readonly totalLatencyMs: number;
  readonly errorLatencyMs: number;
}

function toUsageSummaryModelRecord(
  m: ModelAccumulatorFields,
): UsageSummaryRecord['models'][string] {
  return {
    requests: m.requests,
    inputTokens: m.inputTokens,
    outputTokens: m.outputTokens,
    cachedTokens: m.cachedTokens,
    thoughtsTokens: m.thoughtsTokens,
    totalTokens:
      m.totalTokens || m.inputTokens + m.outputTokens + m.thoughtsTokens,
    totalLatencyMs: m.totalLatencyMs,
    ...(m.errors > 0
      ? { errors: m.errors, errorLatencyMs: m.errorLatencyMs }
      : {}),
  };
}

function buildSupplementsFromPostRunEvents(
  sessionId: string,
  cwd: string,
  events: readonly RustPostRunApiEvent[] | undefined,
  excludedRequestIds: ReadonlySet<string> | undefined,
): UsageSummaryRecord[] {
  if (!events || events.length === 0) return [];
  const grouped = new Map<
    string,
    {
      events: RustPostRunApiEvent[];
      startTime: number;
      endTime: number;
    }
  >();
  for (const ev of events) {
    if (excludedRequestIds?.has(ev.executionId)) continue;
    const entry = grouped.get(ev.executionId);
    if (entry) {
      entry.events.push(ev);
      entry.startTime = Math.min(entry.startTime, ev.effectiveTime);
      entry.endTime = Math.max(entry.endTime, ev.effectiveTime);
    } else {
      grouped.set(ev.executionId, {
        events: [ev],
        startTime: ev.effectiveTime,
        endTime: ev.effectiveTime,
      });
    }
  }

  const supplements: UsageSummaryRecord[] = [];
  for (const [
    executionId,
    { events: groupEvents, startTime, endTime },
  ] of grouped) {
    const rawModels = new Map<
      string,
      {
        requests: number;
        errors: number;
        inputTokens: number;
        outputTokens: number;
        cachedTokens: number;
        thoughtsTokens: number;
        totalTokens: number;
        totalLatencyMs: number;
        errorLatencyMs: number;
      }
    >();
    let hasSuccess = false;
    let totalLatencyMs = 0;
    for (const ev of groupEvents) {
      totalLatencyMs += ev.durationMs;
      let m = rawModels.get(ev.model);
      if (!m) {
        m = {
          requests: 0,
          errors: 0,
          inputTokens: 0,
          outputTokens: 0,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: 0,
          totalLatencyMs: 0,
          errorLatencyMs: 0,
        };
        rawModels.set(ev.model, m);
      }
      m.requests += 1;
      m.totalLatencyMs += ev.durationMs;
      if (ev.isError) {
        m.errors += 1;
        m.errorLatencyMs += ev.durationMs;
      } else {
        hasSuccess = true;
        m.inputTokens += ev.inputTokens;
        m.outputTokens += ev.outputTokens;
        m.cachedTokens += ev.cachedTokens;
        m.thoughtsTokens += ev.thoughtsTokens;
        m.totalTokens += ev.totalTokens;
      }
    }
    const models = Object.create(null) as UsageSummaryRecord['models'];
    for (const [name, m] of rawModels) {
      models[name] = toUsageSummaryModelRecord(m);
    }
    supplements.push({
      version: 1,
      sessionId,
      timestamp: endTime,
      startTime,
      project: cwd,
      durationMs: endTime - startTime,
      totalLatencyMs,
      models,
      tools: {
        totalCalls: 0,
        totalSuccess: 0,
        totalFail: 0,
        byName: {},
      },
      files: {
        linesAdded: 0,
        linesRemoved: 0,
      },
      requestExecutionIds: [executionId],
      ...(hasSuccess ? { successfulRequestExecutionIds: [executionId] } : {}),
      skills: {
        totalCalls: 0,
        totalSuccess: 0,
        totalFail: 0,
        byName: {},
      },
      transcriptRebuild: true,
      transcriptSupplement: true,
    });
  }
  return supplements;
}

/**
 * Stable fixed-size digest for an excluded-request-ID set, used purely as a
 * cache-key equality token. Replaces raw serialized ID arrays (hundreds of KB
 * per long session) so `usage-summary.v2.json` stays compact.
 */
export function computeExcludedRequestIdsKey(
  ids: ReadonlySet<string> | undefined,
): string | undefined {
  if (!ids) return undefined;
  const hash = createHash('sha256');
  const sorted = [...ids].sort();
  for (const id of sorted) {
    hash.update(`${id.length}:${id}\n`);
  }
  return `sha256:${hash.digest('hex')}`;
}

/**
 * Reconstructs the exact `UsageSummaryRecord` + replay timing metadata that
 * `summarizeTranscriptFile` produces for an unbounded or `afterMs`-scoped
 * transcript.
 */
export function buildTranscriptSummaryFromRustData(
  data: RustUsageTranscriptData,
  projectKey: string | undefined,
  afterMs?: number,
  excludedRequestIds?: ReadonlySet<string>,
  canonicalProject?: string,
): {
  sessionId: string;
  projectKey?: string;
  afterMs?: number;
  excludedRequestIdsKey?: string;
  maxObservedTime?: number;
  hasUnreadableTime?: boolean;
  record: UsageSummaryRecord | null;
  supplements?: UsageSummaryRecord[];
} {
  const project = canonicalProject ?? data.cwd;
  const excludedRequestIdsKey =
    computeExcludedRequestIdsKey(excludedRequestIds);
  const supplements = buildSupplementsFromPostRunEvents(
    data.sessionId,
    project,
    data.postRunApiEvents,
    excludedRequestIds,
  );
  if (!data.hasEvents) {
    return {
      sessionId: data.sessionId,
      projectKey,
      afterMs,
      excludedRequestIdsKey,
      record: null,
      ...(supplements.length > 0 ? { supplements } : {}),
    };
  }

  const endTs = data.endTimestamp ?? data.lastTsFallback ?? undefined;
  const headerStart =
    data.headerTimestamp !== null
      ? new Date(data.headerTimestamp).getTime()
      : NaN;
  const parsedEnd = endTs ? Date.parse(endTs) : NaN;
  const parsedFallback = data.lastTsFallback
    ? Date.parse(data.lastTsFallback)
    : NaN;
  const fallbackEnd = Number.isFinite(parsedFallback)
    ? parsedFallback
    : Number.isFinite(headerStart)
      ? headerStart
      : (data.latestEventTime ?? NaN);
  const endTime = Number.isFinite(parsedEnd)
    ? parsedEnd
    : Number.isFinite(fallbackEnd)
      ? fallbackEnd
      : (data.latestEventTime ?? NaN);
  const startTime = Number.isFinite(headerStart)
    ? Math.min(headerStart, endTime)
    : data.firstEventTime !== null && Number.isFinite(endTime)
      ? Math.min(data.firstEventTime, endTime)
      : NaN;

  if (Number.isNaN(startTime) || Number.isNaN(endTime)) {
    return {
      sessionId: data.sessionId,
      projectKey,
      afterMs,
      excludedRequestIdsKey,
      record: null,
      ...(supplements.length > 0 ? { supplements } : {}),
    };
  }

  const models = Object.create(null) as UsageSummaryRecord['models'];
  let totalLatencyMs = 0;
  for (const m of data.models) {
    totalLatencyMs += m.totalLatencyMs;
    models[m.name] = toUsageSummaryModelRecord(m);
  }

  const toolsByName: UsageSummaryRecord['tools']['byName'] = {};
  for (const t of data.toolsByName) {
    toolsByName[t.name] = {
      count: t.count,
      success: t.success,
      fail: t.fail,
      totalDurationMs: t.totalDurationMs,
    };
  }

  const record: UsageSummaryRecord = {
    version: 1,
    sessionId: data.sessionId,
    timestamp: endTime,
    startTime,
    project,
    durationMs: endTime - startTime,
    totalLatencyMs,
    models,
    tools: {
      totalCalls: data.toolTotalCalls,
      totalSuccess: data.toolTotalSuccess,
      totalFail: data.toolTotalFail,
      byName: toolsByName,
    },
    files: {
      linesAdded: data.linesAdded,
      linesRemoved: data.linesRemoved,
    },
    ...(data.requestExecutionIds
      ? { requestExecutionIds: [...data.requestExecutionIds] }
      : {}),
    ...(data.successfulRequestExecutionIds
      ? {
          successfulRequestExecutionIds: [
            ...data.successfulRequestExecutionIds,
          ],
        }
      : {}),
    skills: {
      totalCalls: 0,
      totalSuccess: 0,
      totalFail: 0,
      byName: {},
    },
    transcriptRebuild: true,
  };

  return {
    sessionId: data.sessionId,
    projectKey,
    afterMs,
    excludedRequestIdsKey,
    maxObservedTime: data.maxObservedTime ?? undefined,
    hasUnreadableTime: data.hasUnreadableTime,
    record,
    ...(supplements.length > 0 ? { supplements } : {}),
  };
}

function isValidIncrementalBase(base: RustUsageIncrementalBase): boolean {
  return (
    Number.isSafeInteger(base.cachedSize) &&
    base.cachedSize > 0 &&
    isDecimalU64String(base.dev) &&
    isDecimalU64String(base.ino) &&
    isHexSha256(base.prefixFingerprint) &&
    Number.isSafeInteger(base.floatInputAbs) &&
    base.floatInputAbs >= 0 &&
    Number.isInteger(base.seenExecIdEvents) &&
    base.seenExecIdEvents >= 0 &&
    base.seenExecIdEvents <= MAX_TRACKED_EXECUTION_IDS
  );
}

export interface RustUsageCandidate {
  readonly filePath: string;
  readonly size: number;
  readonly afterMs?: number;
  readonly keepExecutionIds?: boolean;
  readonly incrementalBase?: RustUsageIncrementalBase;
}

export interface RustUsageScanProgress {
  readonly scannedFiles: number;
  readonly totalFiles: number;
}

export interface SummarizeUsageTranscriptsOptions {
  readonly omitExecutionIds?: boolean;
  readonly completingDiscovery?: boolean;
  readonly onProgress?: (progress: RustUsageScanProgress) => void;
}

export async function summarizeUsageTranscriptsWithRust(
  candidates: readonly RustUsageCandidate[],
  options?: SummarizeUsageTranscriptsOptions,
): Promise<Map<string, RustUsageFileOutcome> | null> {
  if (candidates.length === 0) return null;
  const binary = resolveUsageScannerBinary();
  if (!binary) return null;

  let totalBytes = 0;
  let hasIncrementalBase = false;
  for (const c of candidates) {
    totalBytes += c.size;
    if (c.incrementalBase !== undefined) hasIncrementalBase = true;
  }
  if (
    !options?.completingDiscovery &&
    !hasIncrementalBase &&
    candidates.length < getRustUsageReplayMinFiles() &&
    totalBytes < getRustUsageReplayMinBytes()
  ) {
    return null;
  }

  const eligible: RustUsageCandidate[] = [];
  for (const c of candidates) {
    if (hasControlSeparator(c.filePath)) {
      continue;
    }
    if (c.afterMs !== undefined && !Number.isSafeInteger(c.afterMs)) {
      continue;
    }
    eligible.push(c);
  }
  if (eligible.length === 0) return null;

  const omitExecutionIds = options?.omitExecutionIds === true;
  const args = omitExecutionIds
    ? ['summarize-usage', '--files-stdin', '--omit-execution-ids']
    : ['summarize-usage', '--files-stdin'];
  if (usesReadlineUnicodeSeparators()) {
    args.push('--readline-unicode-separators');
  }

  const stdinPayload = `${eligible
    .map((c) => {
      const keepFlag = omitExecutionIds && c.keepExecutionIds ? 'k' : '';
      const inc =
        c.afterMs === undefined &&
        c.incrementalBase &&
        isValidIncrementalBase(c.incrementalBase) &&
        c.incrementalBase.omitExecutionIds ===
          (omitExecutionIds && !c.keepExecutionIds)
          ? c.incrementalBase
          : undefined;
      if (inc) {
        return `${c.filePath}\t\t${keepFlag}\t${inc.cachedSize}\t${inc.dev}\t${inc.ino}\t${inc.prefixFingerprint}\t${inc.floatInputAbs}\t${inc.seenExecIdEvents}`;
      }
      if (keepFlag) {
        return `${c.filePath}\t${c.afterMs ?? ''}\tk`;
      }
      return c.afterMs !== undefined
        ? `${c.filePath}\t${c.afterMs}`
        : c.filePath;
    })
    .join('\n')}\n`;

  const workerChild =
    spawnImpl === spawn
      ? await tryOpenWorkerBackedChild({
          binaryPath: binary,
          op: 'summarize-usage',
          args: args.slice(1),
          stdin: stdinPayload,
          timeoutMs: SESSION_SCAN_INACTIVITY_TIMEOUT_MS,
        })
      : undefined;

  const parseUsageFileFrame = (
    line: string,
  ): SessionScanFrame<RustUsageFileOutcome> | undefined => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return undefined;
    }
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return undefined;
    }
    const obj = parsed as Record<string, unknown>;
    const type = obj['type'];
    if (type === 'header') {
      return obj['version'] === 1 ? { kind: 'header' } : undefined;
    }
    if (type === 'done') return { kind: 'done' };
    if (type !== 'file') return undefined;
    const idx = obj['idx'];
    if (
      typeof idx !== 'number' ||
      !Number.isInteger(idx) ||
      idx < 0 ||
      idx >= eligible.length
    ) {
      return undefined;
    }
    const filePath = eligible[idx]!.filePath;
    const status = obj['status'];
    if (status === 'empty' || status === 'skip' || status === 'fallback') {
      return { kind: 'record', key: filePath, record: { status } };
    }
    if (status === 'ok') {
      const data = parseRustUsageOkPayload(obj);
      if (!data) return undefined;
      return { kind: 'record', key: filePath, record: { status: 'ok', data } };
    }
    if (status === 'delta') {
      const data = parseRustUsageDeltaPayload(obj);
      if (!data) return undefined;
      return {
        kind: 'record',
        key: filePath,
        record: { status: 'delta', data },
      };
    }
    return undefined;
  };

  return new Promise<Map<string, RustUsageFileOutcome> | null>((resolve) => {
    let settled = false;
    const results = new Map<string, RustUsageFileOutcome>();
    const onScanProgress = options?.onProgress;
    let resolvedCount = 0;
    let timedOut = false;

    const child =
      workerChild ??
      spawnImpl(binary, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });

    const rl = readline.createInterface({
      input: child.stdout!,
      crlfDelay: Infinity,
    });

    const watchdog = createSessionScanInactivityWatchdog(
      'summarize-usage',
      child,
      () => {
        timedOut = true;
        recordSessionScannerOutcome(binary, 'healthy');
        finish(null);
      },
      debugLogger,
    );

    const finish = (value: Map<string, RustUsageFileOutcome> | null): void => {
      if (settled) return;
      settled = true;
      watchdog.clear();
      rl.close();
      resolve(value);
    };

    const failProtocol = (): void => {
      recordSessionScannerOutcome(binary, 'healthy');
      child.kill('SIGKILL');
      finish(null);
    };

    const stderrChunks: string[] = [];
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      if (stderrChunks.length < 8) stderrChunks.push(chunk);
    });

    child.stdin?.on('error', () => {
      // Child may exit early before consuming stdin; close handler decides outcome.
    });
    child.stdin?.end(stdinPayload);

    const stream = createSessionScanNdjsonMachine<RustUsageFileOutcome>({
      parseFrame: parseUsageFileFrame,
      onRecord: (key, record) => {
        results.set(key, record);
        if (onScanProgress && record.status !== 'fallback') {
          resolvedCount += 1;
          onScanProgress({
            scannedFiles: resolvedCount,
            totalFiles: eligible.length,
          });
        }
      },
      onViolation: failProtocol,
      seenKeys: new Set<string>(),
      isStopped: () => settled,
      onProgress: () => watchdog.reset(),
      emptyLinePolicy: 'cumulative',
      maxEmptyLines: MAX_EMPTY_STDOUT_LINES,
    });

    let sawStdout = false;
    rl.on('line', (line) => {
      sawStdout = true;
      stream.pushLine(line);
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      rl.close();
      if (err.code && PERMANENT_SPAWN_ERROR_CODES.has(err.code)) {
        retireUsageBinary(binary, `spawn error ${err.code}`);
      } else {
        debugLogger.debug(`Rust summarize-usage spawn error: ${err.message}`);
      }
      recordSessionScannerOutcome(binary, 'healthy');
      finish(null);
    });

    child.on('close', (code, signal) => {
      rl.close();
      if (settled || timedOut || stream.invalid) {
        finish(null);
        return;
      }
      if (code === 2 || code === 126 || code === 127) {
        retireUsageBinary(
          binary,
          `exit code ${code}${stderrChunks.length ? `: ${stderrChunks.join('').trim()}` : ''}`,
        );
        recordSessionScannerOutcome(binary, 'healthy');
        finish(null);
        return;
      }
      if (
        code !== 0 ||
        signal !== null ||
        stream.invalid ||
        !stream.sawHeader ||
        !stream.sawDone
      ) {
        if (signal === 'SIGKILL' && !sawStdout) {
          recordSessionScannerOutcome(
            binary,
            'sigkill-empty',
            'summarize-usage',
          );
        } else {
          recordSessionScannerOutcome(binary, 'healthy');
        }
        debugLogger.debug(
          `Rust summarize-usage fallback (code=${code}, signal=${signal}, protocolError=${stream.invalid}, done=${stream.sawDone})`,
        );
        finish(null);
        return;
      }
      recordSessionScannerOutcome(binary, 'healthy');
      finish(results);
    });
  });
}

export interface RustUsageCachedFingerprint {
  readonly size: number;
  readonly mtimeMs: number;
  readonly mtimeSecs?: number;
  readonly mtimeNanos?: number;
  readonly dev?: string;
  readonly ino?: string;
  readonly ctimeNs?: string;
}

export interface RustUsageDiscoveryProgress {
  readonly phase: 'discovering' | 'scanning';
  readonly scannedFiles: number;
  readonly totalFiles?: number;
  readonly cachedFiles: number;
  readonly skippedFiles: number;
}

export interface RustUsageDiscoveryOptions {
  readonly projectsDir: string;
  readonly sinceMs?: number;
  readonly omitExecutionIds?: boolean;
  readonly selectedSessions?: ReadonlySet<string>;
  readonly keepExecutionIdSessions?: ReadonlySet<string>;
  readonly deferredSessions?: ReadonlySet<string>;
  readonly exemptPaths?: ReadonlySet<string>;
  readonly afterMsByPath?: ReadonlyMap<string, number>;
  readonly cachedFingerprints?: ReadonlyMap<string, RustUsageCachedFingerprint>;
  readonly incrementalBases?: ReadonlyMap<string, RustUsageIncrementalBase>;
  readonly onProgress?: (progress: RustUsageDiscoveryProgress) => void;
}

export interface RustUsageDiscoveredMeta {
  readonly path: string;
  readonly isRegularEntry: boolean;
  readonly size: number;
  readonly mtimeMs: number;
  readonly mtimeSecs: number;
  readonly mtimeNanos: number;
  readonly dev?: string;
  readonly ino?: string;
  readonly ctimeNs?: string;
}

export type RustUsageDiscoveredEntry =
  | {
      readonly kind: 'stat_err';
      readonly path: string;
      readonly isRegularEntry: boolean;
      readonly error: string;
    }
  | {
      readonly kind: 'non_regular';
      readonly path: string;
      readonly isRegularEntry: boolean;
    }
  | {
      readonly kind: 'old' | 'unchanged' | 'deferred';
      readonly meta: RustUsageDiscoveredMeta;
    }
  | {
      readonly kind: 'scanned';
      readonly meta: RustUsageDiscoveredMeta;
      readonly outcome: RustUsageFileOutcome;
    };

export interface RustUsageDiscoveryResult {
  readonly entries: readonly RustUsageDiscoveredEntry[];
  readonly dirErrors: ReadonlyArray<{
    readonly dir: string;
    readonly error: string;
  }>;
}

function parseRustUsageMeta(
  obj: Record<string, unknown>,
): RustUsageDiscoveredMeta | null {
  if (
    typeof obj['path'] !== 'string' ||
    typeof obj['reg'] !== 'boolean' ||
    !isFiniteNumber(obj['size']) ||
    obj['size'] < 0 ||
    !isFiniteNumber(obj['mtimeMs']) ||
    typeof obj['ms'] !== 'number' ||
    !Number.isSafeInteger(obj['ms']) ||
    typeof obj['mn'] !== 'number' ||
    !Number.isSafeInteger(obj['mn'])
  ) {
    return null;
  }
  let dev: string | undefined;
  let ino: string | undefined;
  if (obj['dev'] !== undefined || obj['ino'] !== undefined) {
    if (!isDecimalU64String(obj['dev']) || !isDecimalU64String(obj['ino'])) {
      return null;
    }
    dev = obj['dev'];
    ino = obj['ino'];
  }
  return {
    path: obj['path'],
    isRegularEntry: obj['reg'],
    size: obj['size'],
    mtimeMs: obj['mtimeMs'],
    mtimeSecs: obj['ms'],
    mtimeNanos: obj['mn'],
    ...(dev !== undefined && ino !== undefined ? { dev, ino } : {}),
    ...(isDecimalU64String(obj['ctimeNs']) ? { ctimeNs: obj['ctimeNs'] } : {}),
  };
}

/**
 * Runs a single background `qwen-session-scan summarize-usage --projects-dir`
 * pass that enumerates `<projectsDir>/*\/chats/*.jsonl`, skips unchanged files
 * matching caller-supplied `(size, mtime)` fingerprints, and concurrently
 * summarizes eligible changed/new transcripts. Returns `null` on any binary,
 * protocol, or timeout failure so the caller falls back cleanly to Node
 * discovery + JS replay.
 */
export async function discoverAndSummarizeUsageWithRust(
  options: RustUsageDiscoveryOptions,
): Promise<RustUsageDiscoveryResult | null> {
  if (hasControlSeparator(options.projectsDir)) return null;
  if (options.sinceMs !== undefined && !Number.isFinite(options.sinceMs)) {
    return null;
  }
  const binary = resolveUsageScannerBinary();
  if (!binary) return null;

  const manifestLines: string[] = [];
  if (options.selectedSessions) {
    for (const sid of options.selectedSessions) {
      if (!sid || hasControlSeparator(sid)) return null;
      manifestLines.push(`S\t${sid}`);
    }
  }
  if (options.keepExecutionIdSessions) {
    for (const sid of options.keepExecutionIdSessions) {
      if (!sid || hasControlSeparator(sid)) return null;
      manifestLines.push(`K\t${sid}`);
    }
  }
  if (options.deferredSessions) {
    for (const sid of options.deferredSessions) {
      if (!sid || hasControlSeparator(sid)) return null;
      manifestLines.push(`D\t${sid}`);
    }
  }
  if (options.exemptPaths) {
    for (const p of options.exemptPaths) {
      if (!p || hasControlSeparator(p)) return null;
      manifestLines.push(`E\t${p}`);
    }
  }
  if (options.afterMsByPath) {
    for (const [p, afterMs] of options.afterMsByPath) {
      if (!p || hasControlSeparator(p) || !Number.isSafeInteger(afterMs)) {
        return null;
      }
      manifestLines.push(`A\t${p}\t${afterMs}`);
    }
  }
  if (options.cachedFingerprints) {
    for (const [p, fp] of options.cachedFingerprints) {
      if (!p || hasControlSeparator(p)) continue;
      if (!Number.isSafeInteger(fp.size) || fp.size < 0) continue;
      const hasDevIno =
        isDecimalU64String(fp.dev) && isDecimalU64String(fp.ino);
      const changeTime = isDecimalU64String(fp.ctimeNs)
        ? `\t${fp.ctimeNs}`
        : '';
      if (
        fp.mtimeSecs !== undefined &&
        fp.mtimeNanos !== undefined &&
        Number.isSafeInteger(fp.mtimeSecs) &&
        Number.isSafeInteger(fp.mtimeNanos)
      ) {
        manifestLines.push(
          hasDevIno
            ? `C\t${p}\t${fp.size}\t${fp.mtimeSecs}\t${fp.mtimeNanos}\t${fp.dev}\t${fp.ino}${changeTime}`
            : `C\t${p}\t${fp.size}\t${fp.mtimeSecs}\t${fp.mtimeNanos}`,
        );
      } else if (Number.isFinite(fp.mtimeMs)) {
        manifestLines.push(
          hasDevIno
            ? `C\t${p}\t${fp.size}\t${fp.mtimeMs}\t\t${fp.dev}\t${fp.ino}${changeTime}`
            : `C\t${p}\t${fp.size}\t${fp.mtimeMs}`,
        );
      }
    }
  }
  if (options.incrementalBases) {
    for (const [p, base] of options.incrementalBases) {
      if (!p || hasControlSeparator(p) || !isValidIncrementalBase(base)) {
        continue;
      }
      manifestLines.push(
        `I\t${p}\t${base.cachedSize}\t${base.dev}\t${base.ino}\t${base.prefixFingerprint}\t${base.omitExecutionIds ? '1' : '0'}\t${base.floatInputAbs}\t${base.seenExecIdEvents}`,
      );
    }
  }

  const args = [
    'summarize-usage',
    '--projects-dir',
    options.projectsDir,
    '--manifest-stdin',
  ];
  if (options.sinceMs !== undefined) {
    args.push('--since-ms', String(options.sinceMs));
  }
  if (options.omitExecutionIds) {
    args.push('--omit-execution-ids');
  }
  if (usesReadlineUnicodeSeparators()) {
    args.push('--readline-unicode-separators');
  }

  const manifestPayload =
    manifestLines.length > 0 ? `${manifestLines.join('\n')}\n` : '';
  const workerChild =
    spawnImpl === spawn
      ? await tryOpenWorkerBackedChild({
          binaryPath: binary,
          op: 'summarize-usage',
          args: args.slice(1),
          stdin: manifestPayload,
          timeoutMs: SESSION_SCAN_INACTIVITY_TIMEOUT_MS,
        })
      : undefined;

  return new Promise<RustUsageDiscoveryResult | null>((resolve) => {
    let settled = false;
    const entriesByIdx = new Map<number, RustUsageDiscoveredEntry>();
    const dirErrors: Array<{ readonly dir: string; readonly error: string }> =
      [];
    let expectedDiscovered = -1;
    let invalidPlanCount = 0;
    let timedOut = false;

    const child =
      workerChild ??
      spawnImpl(binary, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });

    const rl = readline.createInterface({
      input: child.stdout!,
      crlfDelay: Infinity,
    });

    const watchdog = createSessionScanInactivityWatchdog(
      'summarize-usage-discover',
      child,
      () => {
        timedOut = true;
        recordSessionScannerOutcome(binary, 'healthy');
        finish(null);
      },
      debugLogger,
    );

    const finish = (value: RustUsageDiscoveryResult | null): void => {
      if (settled) return;
      settled = true;
      watchdog.clear();
      rl.close();
      resolve(value);
    };

    const failProtocol = (): void => {
      recordSessionScannerOutcome(binary, 'healthy');
      child.kill('SIGKILL');
      finish(null);
    };

    const stderrChunks: string[] = [];
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      if (stderrChunks.length < 8) stderrChunks.push(chunk);
    });

    child.stdin?.on('error', () => {
      // Child may exit early before consuming stdin; close handler decides outcome.
    });
    child.stdin?.end(manifestPayload);

    type UsageDiscoverRecord =
      | { kind: 'dir_err'; dir: string; error: string }
      | { kind: 'plan'; discovered: number; toScan: number }
      | { kind: 'invalid_plan' }
      | { kind: 'entry'; idx: number; entry: RustUsageDiscoveredEntry };

    const parseDiscoverFrame = (
      line: string,
    ): SessionScanFrame<UsageDiscoverRecord> | undefined => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return undefined;
      }
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        return undefined;
      }
      const obj = parsed as Record<string, unknown>;
      const type = obj['type'];
      if (type === 'header') {
        return obj['version'] === 1 ? { kind: 'header' } : undefined;
      }
      if (type === 'done') {
        const discovered = obj['discovered'];
        if (
          typeof discovered !== 'number' ||
          !Number.isInteger(discovered) ||
          discovered < 0
        ) {
          return undefined;
        }
        expectedDiscovered = discovered;
        return { kind: 'done' };
      }
      if (type === 'plan') {
        const discovered = obj['discovered'];
        const toScan = obj['toScan'];
        const valid =
          typeof discovered === 'number' &&
          Number.isSafeInteger(discovered) &&
          discovered >= 0 &&
          typeof toScan === 'number' &&
          Number.isSafeInteger(toScan) &&
          toScan >= 0 &&
          toScan <= discovered;
        // A malformed plan frame only disables the exact denominator; it must
        // never fail protocol and discard an otherwise healthy native pass.
        return valid
          ? {
              kind: 'record',
              key: 'plan',
              record: { kind: 'plan', discovered, toScan },
            }
          : {
              kind: 'record',
              key: `invalid_plan:${invalidPlanCount++}`,
              record: { kind: 'invalid_plan' },
            };
      }
      if (type === 'dir_err') {
        if (typeof obj['dir'] !== 'string' || typeof obj['err'] !== 'string') {
          return undefined;
        }
        return {
          kind: 'record',
          // Directory errors carry no identity and may repeat for one dir, so
          // key them by occurrence to keep the duplicate check out of the way.
          key: `dir_err:${dirErrors.length}`,
          record: { kind: 'dir_err', dir: obj['dir'], error: obj['err'] },
        };
      }
      if (type !== 'disc' && type !== 'file') return undefined;
      const idx = obj['idx'];
      if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0) {
        return undefined;
      }
      if (type === 'disc') {
        const st = obj['st'];
        if (st === 'stat_err') {
          if (
            typeof obj['path'] !== 'string' ||
            typeof obj['reg'] !== 'boolean' ||
            typeof obj['err'] !== 'string'
          ) {
            return undefined;
          }
          return {
            kind: 'record',
            key: `idx:${idx}`,
            record: {
              kind: 'entry',
              idx,
              entry: {
                kind: 'stat_err',
                path: obj['path'],
                isRegularEntry: obj['reg'],
                error: obj['err'],
              },
            },
          };
        }
        if (st === 'non_regular') {
          if (
            typeof obj['path'] !== 'string' ||
            typeof obj['reg'] !== 'boolean'
          ) {
            return undefined;
          }
          return {
            kind: 'record',
            key: `idx:${idx}`,
            record: {
              kind: 'entry',
              idx,
              entry: {
                kind: 'non_regular',
                path: obj['path'],
                isRegularEntry: obj['reg'],
              },
            },
          };
        }
        if (st === 'old' || st === 'unchanged' || st === 'deferred') {
          const meta = parseRustUsageMeta(obj);
          if (!meta) return undefined;
          return {
            kind: 'record',
            key: `idx:${idx}`,
            record: { kind: 'entry', idx, entry: { kind: st, meta } },
          };
        }
        return undefined;
      }
      const meta = parseRustUsageMeta(obj);
      if (!meta) return undefined;
      const status = obj['status'];
      if (status === 'empty' || status === 'skip' || status === 'fallback') {
        return {
          kind: 'record',
          key: `idx:${idx}`,
          record: {
            kind: 'entry',
            idx,
            entry: { kind: 'scanned', meta, outcome: { status } },
          },
        };
      }
      if (status === 'ok') {
        const data = parseRustUsageOkPayload(obj);
        if (!data) return undefined;
        return {
          kind: 'record',
          key: `idx:${idx}`,
          record: {
            kind: 'entry',
            idx,
            entry: { kind: 'scanned', meta, outcome: { status: 'ok', data } },
          },
        };
      }
      if (status === 'delta') {
        const data = parseRustUsageDeltaPayload(obj);
        if (!data) return undefined;
        return {
          kind: 'record',
          key: `idx:${idx}`,
          record: {
            kind: 'entry',
            idx,
            entry: {
              kind: 'scanned',
              meta,
              outcome: { status: 'delta', data },
            },
          },
        };
      }
      return undefined;
    };

    const onDiscoveryProgress = options.onProgress;
    let discoveredScanned = 0;
    let discoveredCached = 0;
    let discoveredSkipped = 0;
    let plannedTotal: number | undefined;
    let discoveryPhase: 'discovering' | 'scanning' = 'discovering';
    const emitDiscoveryProgress = () =>
      onDiscoveryProgress?.({
        phase: discoveryPhase,
        scannedFiles: discoveredScanned,
        ...(plannedTotal !== undefined && { totalFiles: plannedTotal }),
        cachedFiles: discoveredCached,
        skippedFiles: discoveredSkipped,
      });
    const stream = createSessionScanNdjsonMachine<UsageDiscoverRecord>({
      parseFrame: parseDiscoverFrame,
      onRecord: (_key, record) => {
        if (record.kind === 'dir_err') {
          dirErrors.push({ dir: record.dir, error: record.error });
          return;
        }
        if (record.kind === 'plan') {
          plannedTotal = record.toScan;
          discoveryPhase = 'scanning';
          emitDiscoveryProgress();
          return;
        }
        if (record.kind === 'invalid_plan') {
          return;
        }
        entriesByIdx.set(record.idx, record.entry);
        if (!onDiscoveryProgress) return;
        const { entry } = record;
        if (entry.kind === 'scanned' && entry.outcome.status !== 'fallback') {
          discoveryPhase = 'scanning';
          discoveredScanned += 1;
        } else if (entry.kind === 'unchanged') {
          discoveredCached += 1;
        } else if (entry.kind === 'old' || entry.kind === 'deferred') {
          discoveredSkipped += 1;
        } else {
          return;
        }
        emitDiscoveryProgress();
      },
      onViolation: failProtocol,
      seenKeys: new Set<string>(),
      isStopped: () => settled,
      onProgress: () => watchdog.reset(),
      emptyLinePolicy: 'cumulative',
      maxEmptyLines: MAX_EMPTY_STDOUT_LINES,
    });

    let sawStdout = false;
    rl.on('line', (line) => {
      sawStdout = true;
      stream.pushLine(line);
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      rl.close();
      if (err.code && PERMANENT_SPAWN_ERROR_CODES.has(err.code)) {
        retireUsageBinary(binary, `spawn error ${err.code}`);
      } else {
        debugLogger.debug(
          `Rust summarize-usage --projects-dir spawn error: ${err.message}`,
        );
      }
      recordSessionScannerOutcome(binary, 'healthy');
      finish(null);
    });

    child.on('close', (code, signal) => {
      rl.close();
      if (settled || timedOut || stream.invalid) {
        finish(null);
        return;
      }
      if (code === 2 || code === 126 || code === 127) {
        retireUsageBinary(
          binary,
          `exit code ${code}${stderrChunks.length ? `: ${stderrChunks.join('').trim()}` : ''}`,
        );
        recordSessionScannerOutcome(binary, 'healthy');
        finish(null);
        return;
      }
      if (
        code !== 0 ||
        signal !== null ||
        !stream.sawHeader ||
        !stream.sawDone ||
        entriesByIdx.size !== expectedDiscovered
      ) {
        if (signal === 'SIGKILL' && !sawStdout) {
          recordSessionScannerOutcome(
            binary,
            'sigkill-empty',
            'summarize-usage-discover',
          );
        } else {
          recordSessionScannerOutcome(binary, 'healthy');
        }
        debugLogger.debug(
          `Rust summarize-usage --projects-dir fallback (code=${code}, signal=${signal}, done=${stream.sawDone}, entries=${entriesByIdx.size}/${expectedDiscovered})`,
        );
        finish(null);
        return;
      }
      const ordered: RustUsageDiscoveredEntry[] = new Array(expectedDiscovered);
      for (let i = 0; i < expectedDiscovered; i++) {
        const entry = entriesByIdx.get(i);
        if (!entry) {
          recordSessionScannerOutcome(binary, 'healthy');
          finish(null);
          return;
        }
        ordered[i] = entry;
      }
      recordSessionScannerOutcome(binary, 'healthy');
      finish({ entries: ordered, dirErrors });
    });
  });
}

// ---------- Token usage monthly ledger aggregation ----------

export interface RustTokenLedgerModelBucket {
  readonly model: string;
  readonly requests: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens: number;
  readonly thoughtsTokens: number;
  readonly totalTokens: number;
  readonly apiDurationMs: number;
  readonly sessionIds: readonly string[];
  readonly unidentifiedSessionIds: readonly string[] | null;
}

export interface RustTokenLedgerDay {
  readonly day: string;
  readonly models: readonly RustTokenLedgerModelBucket[];
}

export interface RustTokenLedgerResult {
  readonly dropped: number;
  readonly validCount: number;
  readonly incompleteEvidence: boolean;
  readonly days: readonly RustTokenLedgerDay[];
  readonly executionRecords: readonly TokenUsageRecord[];
  readonly latestDay: string | null;
  readonly latestDayRecords: readonly TokenUsageRecord[] | null;
}

function parseLedgerRecord(v: unknown): TokenUsageRecord | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (
    !isFiniteNumber(o['schemaVersion']) ||
    !Number.isInteger(o['schemaVersion']) ||
    o['schemaVersion'] < 1 ||
    typeof o['id'] !== 'string' ||
    (o['executionId'] !== undefined && typeof o['executionId'] !== 'string') ||
    typeof o['timestamp'] !== 'string' ||
    typeof o['localDate'] !== 'string' ||
    typeof o['localMonth'] !== 'string' ||
    typeof o['sessionId'] !== 'string' ||
    typeof o['model'] !== 'string' ||
    typeof o['authType'] !== 'string' ||
    typeof o['source'] !== 'string' ||
    !isFiniteNumber(o['inputTokens']) ||
    !isFiniteNumber(o['outputTokens']) ||
    !isFiniteNumber(o['cachedTokens']) ||
    !isFiniteNumber(o['thoughtsTokens']) ||
    !isFiniteNumber(o['totalTokens']) ||
    !isFiniteNumber(o['apiDurationMs'])
  ) {
    return null;
  }
  // Return the parsed record object intact to preserve any unknown fields and
  // original key order identically to JS `jsonl.parseLineTolerant`.
  return v as TokenUsageRecord;
}

function parseRustTokenLedgerResponse(
  raw: string,
): RustTokenLedgerResult | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  if (obj['version'] !== 1 || obj['status'] !== 'ok') {
    return null;
  }
  if (
    !isFiniteNumber(obj['dropped']) ||
    !isFiniteNumber(obj['validCount']) ||
    typeof obj['incompleteEvidence'] !== 'boolean' ||
    !Array.isArray(obj['days']) ||
    !Array.isArray(obj['executionRecords']) ||
    !isOptionalString(obj['latestDay']) ||
    (obj['latestDayRecords'] !== null &&
      !Array.isArray(obj['latestDayRecords']))
  ) {
    return null;
  }

  const days: RustTokenLedgerDay[] = [];
  for (const dayEntry of obj['days']) {
    if (
      !Array.isArray(dayEntry) ||
      dayEntry.length !== 2 ||
      typeof dayEntry[0] !== 'string' ||
      !Array.isArray(dayEntry[1])
    ) {
      return null;
    }
    const models: RustTokenLedgerModelBucket[] = [];
    for (const modelEntry of dayEntry[1]) {
      if (
        !Array.isArray(modelEntry) ||
        modelEntry.length !== 4 ||
        typeof modelEntry[0] !== 'string' ||
        !Array.isArray(modelEntry[1]) ||
        modelEntry[1].length !== 7 ||
        !modelEntry[1].every(isFiniteNumber) ||
        !isStringArray(modelEntry[2]) ||
        (modelEntry[3] !== null && !isStringArray(modelEntry[3]))
      ) {
        return null;
      }
      const c = modelEntry[1] as number[];
      models.push({
        model: modelEntry[0],
        requests: c[0]!,
        inputTokens: c[1]!,
        outputTokens: c[2]!,
        cachedTokens: c[3]!,
        thoughtsTokens: c[4]!,
        totalTokens: c[5]!,
        apiDurationMs: c[6]!,
        sessionIds: modelEntry[2],
        unidentifiedSessionIds: modelEntry[3] as string[] | null,
      });
    }
    days.push({ day: dayEntry[0], models });
  }

  const executionRecords: TokenUsageRecord[] = [];
  for (const rawRec of obj['executionRecords']) {
    const rec = parseLedgerRecord(rawRec);
    if (!rec) return null;
    executionRecords.push(rec);
  }

  let latestDayRecords: TokenUsageRecord[] | null = null;
  if (obj['latestDayRecords'] !== null) {
    latestDayRecords = [];
    for (const rawRec of obj['latestDayRecords'] as unknown[]) {
      const rec = parseLedgerRecord(rawRec);
      if (!rec) return null;
      latestDayRecords.push(rec);
    }
  }

  return {
    dropped: obj['dropped'],
    validCount: obj['validCount'],
    incompleteEvidence: obj['incompleteEvidence'],
    days,
    executionRecords,
    latestDay: obj['latestDay'],
    latestDayRecords,
  };
}

export async function aggregateTokenUsageMonthWithRust(
  filePath: string,
  sinceLocalDate: string,
  fileSize: number,
): Promise<RustTokenLedgerResult | null> {
  const binary = resolveUsageScannerBinary();
  if (!binary) return null;
  if (fileSize < getRustTokenLedgerMinBytes()) return null;
  // Non-ASCII sinceLocalDate falls back to JS string comparison.
  for (let i = 0; i < sinceLocalDate.length; i++) {
    if (sinceLocalDate.charCodeAt(i) > 0x7f) return null;
  }

  const args = ['aggregate-token-ledger', filePath];
  if (sinceLocalDate.length > 0) {
    args.push('--since', sinceLocalDate);
  }

  if (spawnImpl === spawn && isSessionScannerWorkerEnabled()) {
    const workerResult = await runSessionScannerWorker({
      binaryPath: binary,
      op: 'aggregate-token-ledger',
      args: args.slice(1),
      timeoutMs: SESSION_SCAN_INACTIVITY_TIMEOUT_MS,
      maxOutputBytes: MAX_LEDGER_STDOUT_BYTES,
    });
    if (workerResult.kind === 'ok') {
      recordSessionScannerOutcome(binary, 'healthy');
      return parseRustTokenLedgerResponse(workerResult.stdout);
    }
    if (workerResult.kind === 'error') {
      if (workerResult.exitCode === 2) {
        retireUsageBinary(binary, `exit code 2: ${workerResult.message}`);
      }
      recordSessionScannerOutcome(binary, 'healthy');
      return null;
    }
    if (workerResult.kind === 'fallback' && workerResult.reason === 'timeout') {
      recordSessionScannerOutcome(binary, 'healthy');
      return null;
    }
    // Worker unavailable / busy / crashed / oversized: fall back to one-shot.
  }

  return new Promise<RustTokenLedgerResult | null>((resolve) => {
    let settled = false;
    let timedOut = false;
    let overflowedStdout = false;
    let stdoutBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: string[] = [];

    const child = spawnImpl(binary, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const watchdog = createSessionScanInactivityWatchdog(
      'aggregate-token-ledger',
      child,
      () => {
        timedOut = true;
        recordSessionScannerOutcome(binary, 'healthy');
        finish(null);
      },
      debugLogger,
    );

    const finish = (value: RustTokenLedgerResult | null): void => {
      if (settled) return;
      settled = true;
      watchdog.clear();
      resolve(value);
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled || overflowedStdout || chunk.length === 0) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_LEDGER_STDOUT_BYTES) {
        overflowedStdout = true;
        recordSessionScannerOutcome(binary, 'healthy');
        child.kill('SIGKILL');
        finish(null);
        return;
      }
      watchdog.reset();
      stdoutChunks.push(chunk);
    });

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      if (stderrChunks.length < 8) stderrChunks.push(chunk);
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code && PERMANENT_SPAWN_ERROR_CODES.has(err.code)) {
        retireUsageBinary(binary, `spawn error ${err.code}`);
      } else {
        debugLogger.debug(
          `Rust aggregate-token-ledger spawn error: ${err.message}`,
        );
      }
      recordSessionScannerOutcome(binary, 'healthy');
      finish(null);
    });

    child.on('close', (code, signal) => {
      if (settled || timedOut || overflowedStdout) {
        finish(null);
        return;
      }
      if (code === 2 || code === 126 || code === 127) {
        retireUsageBinary(
          binary,
          `exit code ${code}${stderrChunks.length ? `: ${stderrChunks.join('').trim()}` : ''}`,
        );
        recordSessionScannerOutcome(binary, 'healthy');
        finish(null);
        return;
      }
      if (code !== 0 || signal !== null) {
        if (signal === 'SIGKILL' && stdoutBytes === 0) {
          recordSessionScannerOutcome(
            binary,
            'sigkill-empty',
            'aggregate-token-ledger',
          );
        } else {
          recordSessionScannerOutcome(binary, 'healthy');
        }
        debugLogger.debug(
          `Rust aggregate-token-ledger fallback (code=${code}, signal=${signal})`,
        );
        finish(null);
        return;
      }
      recordSessionScannerOutcome(binary, 'healthy');
      const raw = Buffer.concat(stdoutChunks).toString('utf8');
      finish(parseRustTokenLedgerResponse(raw));
    });
  });
}
