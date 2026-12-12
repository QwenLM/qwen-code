/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import * as crypto from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { createDebugLogger } from '../utils/debugLogger.js';
import type { ChatRecord } from './chatRecordingService.js';
import { userPromptTimestamp } from './last-user-prompt-time.js';
import {
  MAX_EMPTY_STDOUT_LINES,
  SESSION_SCAN_INACTIVITY_TIMEOUT_MS,
  createSessionScanInactivityWatchdog,
  isRustSessionScanDisabled,
  resolveSessionScanner,
  verifyTranscriptPrefixWithRust,
} from './session-scanner.js';
import {
  isSessionScannerWorkerEnabled,
  runSessionScannerWorker,
} from './session-scanner-worker.js';
import {
  buildPromptUuidBloom,
  decodePromptUuidBloom,
  isMetadataReanchorRecord,
  resolveSidecarLeaf,
  type SessionPromptTimeChunkDigest,
  type SessionPromptTimeSidecar,
  type SessionPromptTimeUuidBloom,
} from './session-prompt-time-sidecar.js';
import {
  OpenSslPrefixChunkHasher,
  PREFIX_CHUNK_SIZE,
  Sha256Incremental,
  TranscriptDeltaHasher,
  buildVerifiedPrefixFromRustUpgrade,
  decodeSerializedPrefixChunkDigest,
  encodeSerializedPrefixChunkDigest,
  isValidPrefixChunkDigest,
  parseSha256Midstate,
  readRegularFileRange,
  reconstructOpenSslChunkHasherFromDigest,
  shouldAvoidPureJsMidstateDelta,
  updateHashFromRange,
  verifyAndSeedOpenSslChunkHasherAsync,
  verifyIncrementalBasePrefix,
  verifyPrefixSha256,
  type PrefixChunkDigest,
  type PrefixChunkState,
  type Sha256Midstate,
} from './session-transcript-prefix-hash.js';

const debugLogger = createDebugLogger('SESSION_PROMPT_TIME_SCANNER');

export const RUST_PROMPT_TIME_SCAN_DEFAULT_MIN_BYTES = 1024 * 1024;
export const RUST_PROMPT_TIME_SCAN_DEFAULT_MIN_FILES = 8;
const PROMPT_TIME_CHUNK_DIGEST_DEFAULT_MIN_BYTES = PREFIX_CHUNK_SIZE;

const WARM_PROMPT_PREFIX_MAX_ENTRIES = 256;
const WARM_PROMPT_PREFIX_MAX_BYTES = 8 * 1024 * 1024;

const MAX_STDOUT_LINE_CHARS = 2 * 1024 * 1024;
const MAX_BATCH_RETAINED_BYTES = 32 * 1024 * 1024;
const MAX_MIN_BYTES_ENV = 1024 * 1024 * 1024;
const MAX_MIN_FILES_ENV = 10_000;
const HEX_64_RE = /^[0-9a-f]{64}$/;
// Lone UTF-16 surrogates cannot round-trip through UTF-8 stdin/stdout.
const HAS_LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export type SessionPromptTimeScanSpawn = typeof spawn;

let spawnImpl: SessionPromptTimeScanSpawn = spawn;
const failedPromptTimeBinaryPaths = new Set<string>();
let promptTimeChunkDigestMinBytesForTesting: number | undefined;

export interface WarmPromptPrefixState {
  readonly dev: number;
  readonly ino: number;
  readonly snapshotSize: number;
  readonly prefixSha256?: string;
  readonly linearMidstate?: Sha256Midstate;
  readonly chunkState: PrefixChunkState;
}

const warmPromptPrefixCache = new Map<
  string,
  { state: WarmPromptPrefixState; bytes: number }
>();
let warmPromptPrefixCacheBytes = 0;

function estimateWarmPromptPrefixStateBytes(
  state: WarmPromptPrefixState,
): number {
  return 256 + state.chunkState.fullChunkHashes.length;
}

export interface PromptPrefixDigests {
  prefixSha256?: string;
  prefixChunkDigest?: SessionPromptTimeChunkDigest;
}

export function snapshotPromptPrefixDigests(params: {
  linearHash?: crypto.Hash;
  chunkHasher?: OpenSslPrefixChunkHasher;
  targetSize: number;
}): PromptPrefixDigests {
  const { linearHash, chunkHasher, targetSize } = params;
  const prefixSha256 = linearHash?.copy().digest('hex');
  const prefixChunkDigest =
    chunkHasher &&
    (prefixSha256 === undefined || shouldEmitPromptChunkDigest(targetSize))
      ? chunkHasher.toSerializedDigest()
      : undefined;
  return {
    ...(prefixSha256 !== undefined ? { prefixSha256 } : {}),
    ...(prefixChunkDigest !== undefined ? { prefixChunkDigest } : {}),
  };
}

export function resolvePromptChunkDigestFromIndexState(params: {
  filePath: string;
  fileIdentity: { dev: number; ino: number };
  snapshotSize: number;
  managed: boolean;
  prefixSha256: string | undefined;
  linearMidstate?: Sha256Midstate;
  chunkState?: PrefixChunkState;
  chunkDigest?: PrefixChunkDigest;
}): SessionPromptTimeChunkDigest | undefined {
  const {
    filePath,
    fileIdentity,
    snapshotSize,
    managed,
    prefixSha256,
    linearMidstate,
    chunkState,
    chunkDigest,
  } = params;
  if (managed) return undefined;
  if (chunkState) {
    rememberWarmPromptPrefixState(filePath, {
      dev: fileIdentity.dev,
      ino: fileIdentity.ino,
      snapshotSize,
      ...(prefixSha256 !== undefined ? { prefixSha256 } : {}),
      ...(linearMidstate ? { linearMidstate } : {}),
      chunkState,
    });
  }
  // Only a chunk-only index may publish a digest here. A full JS index build
  // finalizes through TranscriptDeltaHasher's legacy branch and carries no
  // chunkState, while the Rust single-pass build does; emitting a digest
  // whenever one exists would make the sidecar depend on which track built the
  // index and break Rust/JS sidecar parity. Linear-digest sidecars acquire their
  // chunk digest from the cold scan, the writer, or the first append instead.
  if (prefixSha256 !== undefined) return undefined;
  return encodeSerializedPrefixChunkDigest(
    chunkState ?? chunkDigest,
    snapshotSize,
  );
}

function getPromptTimeChunkDigestMinBytes(): number {
  return (
    promptTimeChunkDigestMinBytesForTesting ??
    PROMPT_TIME_CHUNK_DIGEST_DEFAULT_MIN_BYTES
  );
}

export function setPromptTimeChunkDigestMinBytesForTesting(
  minBytes: number | undefined,
): void {
  promptTimeChunkDigestMinBytesForTesting = minBytes;
}

export function shouldEmitPromptChunkDigest(snapshotSize: number): boolean {
  return (
    Number.isSafeInteger(snapshotSize) &&
    snapshotSize > 0 &&
    snapshotSize >= getPromptTimeChunkDigestMinBytes()
  );
}

export function rememberWarmPromptPrefixState(
  filePath: string,
  state: WarmPromptPrefixState,
): void {
  if (
    state.ino === 0 ||
    !isValidPrefixChunkDigest(state.chunkState, state.snapshotSize)
  ) {
    return;
  }
  const bytes = estimateWarmPromptPrefixStateBytes(state);
  if (bytes > WARM_PROMPT_PREFIX_MAX_BYTES) {
    return;
  }
  const prev = warmPromptPrefixCache.get(filePath);
  if (prev) {
    warmPromptPrefixCacheBytes -= prev.bytes;
    warmPromptPrefixCache.delete(filePath);
  }
  warmPromptPrefixCache.set(filePath, { state, bytes });
  warmPromptPrefixCacheBytes += bytes;
  while (
    warmPromptPrefixCache.size > WARM_PROMPT_PREFIX_MAX_ENTRIES ||
    warmPromptPrefixCacheBytes > WARM_PROMPT_PREFIX_MAX_BYTES
  ) {
    const oldestKey = warmPromptPrefixCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = warmPromptPrefixCache.get(oldestKey);
    if (oldest) {
      warmPromptPrefixCacheBytes -= oldest.bytes;
    }
    warmPromptPrefixCache.delete(oldestKey);
  }
}

function deleteWarmPromptPrefixState(filePath: string): void {
  const prev = warmPromptPrefixCache.get(filePath);
  if (!prev) return;
  warmPromptPrefixCacheBytes -= prev.bytes;
  warmPromptPrefixCache.delete(filePath);
}

export function clearWarmPromptPrefixCache(): void {
  warmPromptPrefixCache.clear();
  warmPromptPrefixCacheBytes = 0;
}

export function getWarmPromptPrefixCacheStatsForTesting(): {
  entries: number;
  bytes: number;
} {
  return {
    entries: warmPromptPrefixCache.size,
    bytes: warmPromptPrefixCacheBytes,
  };
}

export function hasWarmPromptPrefixStateForTesting(filePath: string): boolean {
  return warmPromptPrefixCache.has(filePath);
}

function lookupWarmPromptPrefixState(
  filePath: string,
  fileIdentity: { dev: number; ino: number },
  prefixSize: number,
  expectedChunkDigest: PrefixChunkDigest | undefined,
  expectedSha256: string | undefined,
): WarmPromptPrefixState | undefined {
  if (fileIdentity.ino === 0) return undefined;
  const entry = warmPromptPrefixCache.get(filePath);
  if (!entry) return undefined;
  const { state } = entry;
  if (
    state.dev !== fileIdentity.dev ||
    state.ino !== fileIdentity.ino ||
    state.snapshotSize !== prefixSize
  ) {
    return undefined;
  }
  if (expectedChunkDigest) {
    if (
      state.chunkState.chunkSize !== expectedChunkDigest.chunkSize ||
      state.chunkState.chunkRoot !== expectedChunkDigest.chunkRoot ||
      !state.chunkState.fullChunkHashes.equals(
        expectedChunkDigest.fullChunkHashes,
      )
    ) {
      deleteWarmPromptPrefixState(filePath);
      return undefined;
    }
    // Promote to MRU.
    warmPromptPrefixCache.delete(filePath);
    warmPromptPrefixCache.set(filePath, entry);
    if (
      expectedSha256 !== undefined &&
      state.prefixSha256 !== undefined &&
      state.prefixSha256 !== expectedSha256
    ) {
      return {
        dev: state.dev,
        ino: state.ino,
        snapshotSize: state.snapshotSize,
        chunkState: state.chunkState,
      };
    }
    return state;
  }
  if (
    expectedSha256 !== undefined &&
    state.prefixSha256 === expectedSha256 &&
    state.linearMidstate !== undefined
  ) {
    warmPromptPrefixCache.delete(filePath);
    warmPromptPrefixCache.set(filePath, entry);
    return state;
  }
  return undefined;
}

export function setSessionPromptTimeScanSpawnForTesting(
  impl: SessionPromptTimeScanSpawn | undefined,
): void {
  spawnImpl = impl ?? spawn;
}

export function resetSessionPromptTimeScannerCacheForTesting(): void {
  failedPromptTimeBinaryPaths.clear();
  spawnImpl = spawn;
  promptTimeChunkDigestMinBytesForTesting = undefined;
  clearWarmPromptPrefixCache();
}

function parseNonNegativeIntEnv(
  name: string,
  defaultValue: number,
  maxValue: number,
): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return defaultValue;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > maxValue) {
    return defaultValue;
  }
  return parsed;
}

export function isRustPromptTimeScanDisabled(): boolean {
  if (isRustSessionScanDisabled()) return true;
  const raw = process.env['QWEN_DISABLE_RUST_PROMPT_TIME_SCAN'];
  return raw === '1' || raw === 'true';
}

export function getRustPromptTimeScanMinBytes(): number {
  return parseNonNegativeIntEnv(
    'QWEN_PROMPT_TIME_SCAN_MIN_BYTES',
    RUST_PROMPT_TIME_SCAN_DEFAULT_MIN_BYTES,
    MAX_MIN_BYTES_ENV,
  );
}

export function getRustPromptTimeScanMinFiles(): number {
  return parseNonNegativeIntEnv(
    'QWEN_PROMPT_TIME_SCAN_MIN_FILES',
    RUST_PROMPT_TIME_SCAN_DEFAULT_MIN_FILES,
    MAX_MIN_FILES_ENV,
  );
}

export function hasRustPromptTimeScanHelper(binaryPath?: string): boolean {
  if (isRustPromptTimeScanDisabled()) return false;
  const binary = resolveSessionScanner(binaryPath);
  return Boolean(binary && !failedPromptTimeBinaryPaths.has(binary));
}

function retirePromptTimeScanBinary(binary: string, reason: string): void {
  if (failedPromptTimeBinaryPaths.has(binary)) return;
  failedPromptTimeBinaryPaths.add(binary);
  debugLogger.warn(
    `Retiring Rust session-prompt-time helper ${binary} (${reason}); falling back to JS.`,
  );
}

function killHelperChild(child: ReturnType<SessionPromptTimeScanSpawn>): void {
  try {
    child.kill('SIGKILL');
  } catch {
    // Child may have already exited.
  }
}

export interface RustPromptTimeScanTarget {
  key: string;
  filePath: string;
  expectedSessionId: string;
  expectedSize: number;
  expectedDev?: number;
  expectedIno?: number;
}

export interface RustPromptTimeFirstRecordOwner {
  sessionId: string;
  cwd: string;
}

export type RustPromptTimeScanFileResult =
  | {
      key: string;
      status: 'ok';
      lastUserPromptAt: string | undefined;
      leafUuid: string;
      anchorLeafUuid?: string;
      firstRecordOwner: RustPromptTimeFirstRecordOwner;
      prefixSha256: string;
      prefixUuidBloom?: SessionPromptTimeUuidBloom;
      estimatedBytes: number;
    }
  | {
      key: string;
      status: 'managed';
      leafUuid: string;
      firstRecordOwner: RustPromptTimeFirstRecordOwner;
      estimatedBytes: number;
    }
  | {
      key: string;
      status: 'empty';
      estimatedBytes: number;
    }
  | {
      key: string;
      status: 'session_mismatch';
      estimatedBytes: number;
    }
  | {
      key: string;
      status: 'line_too_large';
      measuredBytes: number;
      estimatedBytes: number;
    }
  | {
      key: string;
      status: 'index_too_large';
      measuredBytes: number;
    }
  | {
      key: string;
      status: 'changed';
    }
  | {
      key: string;
      status: 'fallback';
    };

export interface RustPromptTimeScanOptions {
  maxLineBytes: number;
  maxIndexBytes: number;
  threads?: number;
  signal?: AbortSignal;
  binaryPath?: string;
  onResult?: (
    result: RustPromptTimeScanFileResult,
    rawLineChars: number,
  ) => void;
}

type RustPromptTimeStreamEvent =
  | { type: 'header'; version: 1 }
  | { type: 'done' }
  | ({ type: 'result' } & RustPromptTimeScanFileResult);

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function parseFirstRecordOwner(
  raw: unknown,
): RustPromptTimeFirstRecordOwner | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj['sessionId'] !== 'string' || obj['sessionId'].length === 0) {
    return undefined;
  }
  const cwd = obj['cwd'];
  if (cwd !== undefined && typeof cwd !== 'string') {
    return undefined;
  }
  return {
    sessionId: obj['sessionId'],
    cwd: cwd as string,
  };
}

function parseRustPromptTimeStreamLine(
  line: string,
  expectedKeys: ReadonlySet<string>,
): RustPromptTimeStreamEvent | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const type = obj['type'];
  if (type === 'header') {
    return obj['version'] === 1 ? { type: 'header', version: 1 } : undefined;
  }
  if (type === 'done') {
    return { type: 'done' };
  }
  if (type !== 'result') {
    return undefined;
  }
  const key = obj['key'];
  if (typeof key !== 'string' || !expectedKeys.has(key)) {
    return undefined;
  }
  const status = obj['status'];
  if (status === 'changed' || status === 'fallback') {
    return { type: 'result', key, status };
  }
  if (status === 'empty' || status === 'session_mismatch') {
    if (!isNonNegativeSafeInt(obj['estimatedBytes'])) return undefined;
    return {
      type: 'result',
      key,
      status,
      estimatedBytes: obj['estimatedBytes'],
    };
  }
  if (status === 'line_too_large') {
    if (
      !isPositiveSafeInt(obj['measuredBytes']) ||
      !isNonNegativeSafeInt(obj['estimatedBytes'])
    ) {
      return undefined;
    }
    return {
      type: 'result',
      key,
      status,
      measuredBytes: obj['measuredBytes'],
      estimatedBytes: obj['estimatedBytes'],
    };
  }
  if (status === 'index_too_large') {
    if (!isPositiveSafeInt(obj['measuredBytes'])) return undefined;
    return {
      type: 'result',
      key,
      status,
      measuredBytes: obj['measuredBytes'],
    };
  }
  if (status === 'managed') {
    const leafUuid = obj['leafUuid'];
    const firstRecordOwner = parseFirstRecordOwner(obj['firstRecordOwner']);
    if (
      typeof leafUuid !== 'string' ||
      leafUuid.length === 0 ||
      !firstRecordOwner ||
      !isNonNegativeSafeInt(obj['estimatedBytes'])
    ) {
      return undefined;
    }
    return {
      type: 'result',
      key,
      status,
      leafUuid,
      firstRecordOwner,
      estimatedBytes: obj['estimatedBytes'],
    };
  }
  if (status === 'ok') {
    const rawLastPrompt = obj['lastUserPromptAt'];
    if (
      rawLastPrompt !== null &&
      (typeof rawLastPrompt !== 'string' || rawLastPrompt.length === 0)
    ) {
      return undefined;
    }
    const leafUuid = obj['leafUuid'];
    const anchorLeafUuid = obj['anchorLeafUuid'];
    const firstRecordOwner = parseFirstRecordOwner(obj['firstRecordOwner']);
    const prefixSha256 = obj['prefixSha256'];
    if (
      typeof leafUuid !== 'string' ||
      leafUuid.length === 0 ||
      (anchorLeafUuid !== undefined &&
        (typeof anchorLeafUuid !== 'string' || anchorLeafUuid.length === 0)) ||
      !firstRecordOwner ||
      typeof prefixSha256 !== 'string' ||
      !HEX_64_RE.test(prefixSha256) ||
      !isNonNegativeSafeInt(obj['estimatedBytes'])
    ) {
      return undefined;
    }
    let prefixUuidBloom: SessionPromptTimeUuidBloom | undefined;
    if (obj['prefixUuidBloom'] !== undefined) {
      const candidateBloom = obj[
        'prefixUuidBloom'
      ] as SessionPromptTimeUuidBloom;
      if (!decodePromptUuidBloom(candidateBloom)) {
        return undefined;
      }
      prefixUuidBloom = {
        bits: candidateBloom.bits,
        hashes: candidateBloom.hashes,
        count: candidateBloom.count,
      };
    }
    return {
      type: 'result',
      key,
      status,
      lastUserPromptAt: rawLastPrompt ?? undefined,
      leafUuid,
      ...(anchorLeafUuid !== undefined ? { anchorLeafUuid } : {}),
      firstRecordOwner,
      prefixSha256,
      ...(prefixUuidBloom !== undefined ? { prefixUuidBloom } : {}),
      estimatedBytes: obj['estimatedBytes'],
    };
  }
  return undefined;
}

export async function scanSessionPromptTimesBatchWithRust(
  targets: readonly RustPromptTimeScanTarget[],
  options: RustPromptTimeScanOptions,
): Promise<Map<string, RustPromptTimeScanFileResult> | undefined> {
  const { signal, binaryPath, onResult, maxLineBytes, maxIndexBytes } = options;
  if (signal?.aborted) return undefined;
  if (isRustPromptTimeScanDisabled()) return undefined;
  if (targets.length === 0) return new Map();

  const binary = resolveSessionScanner(binaryPath);
  if (!binary || failedPromptTimeBinaryPaths.has(binary)) {
    return undefined;
  }

  const results = new Map<string, RustPromptTimeScanFileResult>();
  const seenResultKeys = new Set<string>();
  const wireTargets: RustPromptTimeScanTarget[] = [];
  const expectedKeys = new Set<string>();

  for (const target of targets) {
    if (
      HAS_LONE_SURROGATE.test(target.key) ||
      HAS_LONE_SURROGATE.test(target.filePath) ||
      HAS_LONE_SURROGATE.test(target.expectedSessionId)
    ) {
      const fallback: RustPromptTimeScanFileResult = {
        key: target.key,
        status: 'fallback',
      };
      seenResultKeys.add(target.key);
      if (onResult) {
        onResult(fallback, 0);
      } else {
        results.set(target.key, fallback);
      }
      continue;
    }
    if (expectedKeys.has(target.key)) {
      continue;
    }
    expectedKeys.add(target.key);
    wireTargets.push(target);
  }

  if (wireTargets.length === 0) {
    return results;
  }

  const args = [
    'scan-prompt-time',
    '-',
    '--max-line-bytes',
    String(maxLineBytes),
    '--max-index-bytes',
    String(maxIndexBytes),
  ];
  if (options.threads !== undefined) {
    args.push('--threads', String(options.threads));
  }

  const encodePromptTimePayload = (
    items: readonly RustPromptTimeScanTarget[],
  ): string =>
    items
      .map((t) =>
        JSON.stringify({
          key: t.key,
          path: t.filePath,
          expectedSessionId: t.expectedSessionId,
          expectedSize: t.expectedSize,
          ...(t.expectedDev !== undefined
            ? { expectedDev: t.expectedDev }
            : {}),
          ...(t.expectedIno !== undefined
            ? { expectedIno: t.expectedIno }
            : {}),
        }),
      )
      .join('\n') + '\n';

  let oneShotTargets = wireTargets;
  if (spawnImpl === spawn && isSessionScannerWorkerEnabled()) {
    let sawHeader = false;
    let sawDone = false;
    let protocolInvalid = false;
    let consecutiveEmptyLines = 0;
    let pending = '';
    const workerAbort = new AbortController();
    const forwardAbort = () => workerAbort.abort();
    signal?.addEventListener('abort', forwardAbort, { once: true });

    const handleWorkerLine = (rawLine: string): boolean => {
      if (!rawLine) {
        consecutiveEmptyLines += 1;
        if (consecutiveEmptyLines > MAX_EMPTY_STDOUT_LINES) {
          protocolInvalid = true;
          workerAbort.abort();
          return false;
        }
        return true;
      }
      consecutiveEmptyLines = 0;
      const event = parseRustPromptTimeStreamLine(rawLine, expectedKeys);
      if (!event) {
        protocolInvalid = true;
        workerAbort.abort();
        return false;
      }
      if (!sawHeader) {
        if (event.type !== 'header') {
          protocolInvalid = true;
          workerAbort.abort();
          return false;
        }
        sawHeader = true;
        return true;
      }
      if (event.type === 'header') {
        protocolInvalid = true;
        workerAbort.abort();
        return false;
      }
      if (event.type === 'done') {
        if (sawDone) {
          protocolInvalid = true;
          workerAbort.abort();
          return false;
        }
        sawDone = true;
        return true;
      }
      if (sawDone || seenResultKeys.has(event.key)) {
        protocolInvalid = true;
        workerAbort.abort();
        return false;
      }
      seenResultKeys.add(event.key);
      const { type: _type, ...fileResult } = event;
      if (onResult) {
        onResult(fileResult, rawLine.length);
      } else {
        results.set(fileResult.key, fileResult);
      }
      return true;
    };

    const workerResult = await runSessionScannerWorker({
      binaryPath: binary,
      op: 'scan-prompt-time',
      args: args.slice(1),
      stdin: encodePromptTimePayload(wireTargets),
      stream: true,
      timeoutMs: SESSION_SCAN_INACTIVITY_TIMEOUT_MS,
      signal: workerAbort.signal,
      onChunk: (text) => {
        if (protocolInvalid || signal?.aborted) return;
        let offset = 0;
        while (offset < text.length) {
          const nl = text.indexOf('\n', offset);
          if (nl === -1) {
            const tail = text.slice(offset);
            if (pending.length + tail.length > MAX_STDOUT_LINE_CHARS) {
              protocolInvalid = true;
              workerAbort.abort();
              return;
            }
            pending += tail;
            return;
          }
          const segment = text.slice(offset, nl);
          if (pending.length + segment.length > MAX_STDOUT_LINE_CHARS) {
            protocolInvalid = true;
            workerAbort.abort();
            return;
          }
          const line = pending ? pending + segment : segment;
          pending = '';
          const clean = line.endsWith('\r') ? line.slice(0, -1) : line;
          if (!handleWorkerLine(clean)) return;
          offset = nl + 1;
        }
      },
    });
    signal?.removeEventListener('abort', forwardAbort);

    if (pending && !protocolInvalid && !signal?.aborted) {
      const clean = pending.endsWith('\r') ? pending.slice(0, -1) : pending;
      pending = '';
      handleWorkerLine(clean);
    }
    if (signal?.aborted) {
      return undefined;
    }
    if (
      workerResult.kind === 'ok' &&
      !protocolInvalid &&
      sawHeader &&
      sawDone
    ) {
      return results;
    }
    if (workerResult.kind === 'error') {
      if (workerResult.exitCode === 2) {
        retirePromptTimeScanBinary(binary, `exit code 2`);
      }
      return undefined;
    }
    if (workerResult.kind === 'fallback' && workerResult.reason === 'timeout') {
      return undefined;
    }
    // Worker unavailable / busy / crashed / oversized: fall back to one-shot.
    if (onResult) {
      oneShotTargets = wireTargets.filter((t) => !seenResultKeys.has(t.key));
      if (oneShotTargets.length === 0) {
        return results;
      }
    } else {
      for (const t of wireTargets) {
        seenResultKeys.delete(t.key);
        results.delete(t.key);
      }
    }
  }

  let child: ReturnType<SessionPromptTimeScanSpawn>;
  try {
    child = spawnImpl(binary, args, {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (
      code === 'ENOENT' ||
      code === 'EACCES' ||
      code === 'ENOEXEC' ||
      code === 'EPERM'
    ) {
      retirePromptTimeScanBinary(binary, code);
    }
    return undefined;
  }

  return await new Promise<
    Map<string, RustPromptTimeScanFileResult> | undefined
  >((resolve) => {
    if (!child.stdout || !child.stdin) {
      killHelperChild(child);
      resolve(undefined);
      return;
    }

    let settled = false;
    let spawnError: NodeJS.ErrnoException | undefined;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let sawHeader = false;
    let sawDone = false;
    let protocolInvalid = false;
    let timedOut = false;
    let consecutiveEmptyLines = 0;

    const watchdog = createSessionScanInactivityWatchdog(
      'scan-prompt-time',
      child,
      () => {
        timedOut = true;
        child.stdout?.destroy();
        child.stdin?.destroy();
        finish(undefined);
      },
      debugLogger,
    );

    const finish = (
      value: Map<string, RustPromptTimeScanFileResult> | undefined,
    ) => {
      if (settled) return;
      settled = true;
      watchdog.clear();
      signal?.removeEventListener('abort', onAbort);
      resolve(value);
    };

    const failAndKill = () => {
      protocolInvalid = true;
      watchdog.clear();
      killHelperChild(child);
      child.stdout?.destroy();
      child.stdin?.destroy();
    };

    const onAbort = () => {
      watchdog.clear();
      killHelperChild(child);
      child.stdout?.destroy();
      child.stdin?.destroy();
      finish(undefined);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const decoder = new StringDecoder('utf8');
    let pending = '';

    const handleLine = (rawLine: string): boolean => {
      if (!rawLine) {
        consecutiveEmptyLines += 1;
        if (consecutiveEmptyLines > MAX_EMPTY_STDOUT_LINES) {
          failAndKill();
          return false;
        }
        return true;
      }
      consecutiveEmptyLines = 0;
      const event = parseRustPromptTimeStreamLine(rawLine, expectedKeys);
      if (!event) {
        failAndKill();
        return false;
      }
      if (!sawHeader) {
        if (event.type !== 'header') {
          failAndKill();
          return false;
        }
        sawHeader = true;
        return true;
      }
      if (event.type === 'header') {
        failAndKill();
        return false;
      }
      if (event.type === 'done') {
        if (sawDone) {
          failAndKill();
          return false;
        }
        sawDone = true;
        return true;
      }
      if (sawDone || seenResultKeys.has(event.key)) {
        failAndKill();
        return false;
      }
      seenResultKeys.add(event.key);
      const { type: _type, ...fileResult } = event;
      if (onResult) {
        onResult(fileResult, rawLine.length);
      } else {
        results.set(fileResult.key, fileResult);
      }
      return true;
    };

    const processTextChunk = (text: string) => {
      if (protocolInvalid || settled || signal?.aborted) return;
      let offset = 0;
      while (offset < text.length) {
        const nl = text.indexOf('\n', offset);
        if (nl === -1) {
          const tail = text.slice(offset);
          if (pending.length + tail.length > MAX_STDOUT_LINE_CHARS) {
            failAndKill();
            return;
          }
          pending += tail;
          return;
        }
        const segment = text.slice(offset, nl);
        if (pending.length + segment.length > MAX_STDOUT_LINE_CHARS) {
          failAndKill();
          return;
        }
        const line = pending ? pending + segment : segment;
        pending = '';
        const clean = line.endsWith('\r') ? line.slice(0, -1) : line;
        if (!handleLine(clean)) return;
        offset = nl + 1;
      }
    };

    child.stdout.on('data', (chunk: Buffer | string) => {
      watchdog.reset();
      const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
      processTextChunk(text);
    });

    child.stdout.on('end', () => {
      const tail = decoder.end();
      if (tail) processTextChunk(tail);
      if (pending && !protocolInvalid && !settled && !signal?.aborted) {
        const clean = pending.endsWith('\r') ? pending.slice(0, -1) : pending;
        pending = '';
        handleLine(clean);
      }
    });

    child.stdout.on('error', () => {
      // Handled on child error/close.
    });

    child.stdin.on('error', () => {
      // Ignore EPIPE when the helper exits before consuming stdin.
    });

    child.once('error', (err) => {
      spawnError = err as NodeJS.ErrnoException;
      const code = spawnError.code;
      if (
        code === 'ENOENT' ||
        code === 'EACCES' ||
        code === 'ENOEXEC' ||
        code === 'EPERM'
      ) {
        retirePromptTimeScanBinary(binary, code);
      }
      finish(undefined);
    });

    child.once('close', (code, sig) => {
      exitCode = code;
      exitSignal = sig;
      if (
        !signal?.aborted &&
        !timedOut &&
        (exitCode === 2 || exitCode === 126 || exitCode === 127)
      ) {
        retirePromptTimeScanBinary(binary, `exit code ${exitCode}`);
      }
      if (
        spawnError ||
        signal?.aborted ||
        timedOut ||
        protocolInvalid ||
        !sawHeader ||
        !sawDone ||
        exitCode !== 0 ||
        exitSignal !== null
      ) {
        finish(undefined);
        return;
      }
      finish(results);
    });

    const payload = encodePromptTimePayload(oneShotTargets);
    child.stdin.end(payload, 'utf8');
  });
}

// ---------- Request-scoped batch prefetch (AsyncLocalStorage) ----------

export interface PrefetchedPromptTimeIdentity {
  filePath: string;
  expectedSessionId: string;
  size: number;
  dev: number;
  ino: number;
  lastUpdated: string;
}

export interface PromptTimeScanLimits {
  maxLineBytes: number;
  maxIndexBuildBytes: number;
}

export interface PromptTimeScanBatchLookup {
  get(
    expected: PrefetchedPromptTimeIdentity,
    limits: PromptTimeScanLimits,
  ): Promise<RustPromptTimeScanFileResult | undefined>;
  wasIncluded(filePath: string): boolean;
}

const promptTimeScanBatchStorage =
  new AsyncLocalStorage<PromptTimeScanBatchLookup>();

export function getActivePromptTimeScanBatchLookup():
  | PromptTimeScanBatchLookup
  | undefined {
  return promptTimeScanBatchStorage.getStore();
}

export function runWithPromptTimeScanBatch<T>(
  lookup: PromptTimeScanBatchLookup,
  fn: () => Promise<T>,
): Promise<T> {
  return promptTimeScanBatchStorage.run(lookup, fn);
}

interface PendingPromptTimeBatchEntry {
  identity: PrefetchedPromptTimeIdentity;
  promise: Promise<RustPromptTimeScanFileResult | undefined>;
  resolve: (value: RustPromptTimeScanFileResult | undefined) => void;
  settled: boolean;
  retainedBytes: number;
}

function hasVerifiableInode(ino: number): boolean {
  return Number.isSafeInteger(ino) && ino > 0;
}

function samePrefetchedIdentity(
  a: PrefetchedPromptTimeIdentity,
  b: PrefetchedPromptTimeIdentity,
): boolean {
  return (
    a.filePath === b.filePath &&
    a.expectedSessionId === b.expectedSessionId &&
    a.size === b.size &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.lastUpdated === b.lastUpdated
  );
}

function toWireTarget(
  identity: PrefetchedPromptTimeIdentity,
): RustPromptTimeScanTarget {
  return {
    key: identity.filePath,
    filePath: identity.filePath,
    expectedSessionId: identity.expectedSessionId,
    expectedSize: identity.size,
    ...(Number.isSafeInteger(identity.dev) && identity.dev >= 0
      ? { expectedDev: identity.dev }
      : {}),
    ...(hasVerifiableInode(identity.ino) ? { expectedIno: identity.ino } : {}),
  };
}

function isBatchResultValidForLimits(
  value: RustPromptTimeScanFileResult,
  batchMaxIndexBytes: number,
  currentMaxIndexBytes: number,
): boolean {
  if (value.status === 'changed' || value.status === 'fallback') {
    return false;
  }
  if (value.status === 'index_too_large') {
    return batchMaxIndexBytes === currentMaxIndexBytes;
  }
  // `estimatedBytes` is monotonically non-decreasing during scanning, so if
  // the final count fits within the caller's live budget, the budget was never
  // exceeded at any point during the scan.
  return value.estimatedBytes <= currentMaxIndexBytes;
}

export function startPromptTimeScanBatch(
  entries: readonly PrefetchedPromptTimeIdentity[],
  options: {
    maxLineBytes: number;
    maxIndexBuildBytes: number;
    signal?: AbortSignal;
    binaryPath?: string;
  },
): { lookup: PromptTimeScanBatchLookup; dispose: () => void } | undefined {
  if (options.signal?.aborted) return undefined;
  if (!hasRustPromptTimeScanHelper(options.binaryPath)) return undefined;

  const valid: PrefetchedPromptTimeIdentity[] = [];
  const seenPaths = new Set<string>();
  let totalBytes = 0;
  for (const entry of entries) {
    if (
      !Number.isSafeInteger(entry.size) ||
      entry.size <= 0 ||
      seenPaths.has(entry.filePath) ||
      (process.platform !== 'win32' && !hasVerifiableInode(entry.ino))
    ) {
      continue;
    }
    seenPaths.add(entry.filePath);
    valid.push(entry);
    totalBytes += entry.size;
  }

  const minFiles = getRustPromptTimeScanMinFiles();
  const minBytes = getRustPromptTimeScanMinBytes();
  if (valid.length === 0) return undefined;
  if (valid.length < minFiles && totalBytes < minBytes) {
    return undefined;
  }

  const { maxLineBytes, maxIndexBuildBytes } = options;
  let liveRetainedBytes = 0;

  const pendingByPath = new Map<string, PendingPromptTimeBatchEntry>();
  const includedPaths = new Set<string>();
  const wireTargets: RustPromptTimeScanTarget[] = [];

  for (const identity of valid) {
    let resolveFn!: (value: RustPromptTimeScanFileResult | undefined) => void;
    const promise = new Promise<RustPromptTimeScanFileResult | undefined>(
      (resolve) => {
        resolveFn = resolve;
      },
    );
    pendingByPath.set(identity.filePath, {
      identity,
      promise,
      resolve: resolveFn,
      settled: false,
      retainedBytes: 0,
    });
    includedPaths.add(identity.filePath);
    wireTargets.push(toWireTarget(identity));
  }

  const releaseSlotBytes = (slot: PendingPromptTimeBatchEntry) => {
    if (slot.retainedBytes > 0) {
      liveRetainedBytes = Math.max(0, liveRetainedBytes - slot.retainedBytes);
      slot.retainedBytes = 0;
    }
  };

  const resolveEntry = (
    key: string,
    value: RustPromptTimeScanFileResult | undefined,
    rawLineChars: number,
  ) => {
    const slot = pendingByPath.get(key);
    if (!slot || slot.settled) return;
    slot.settled = true;
    if (value !== undefined) {
      const estimatedBytes =
        value.status === 'ok' ? 256 + rawLineChars * 2 : 256;
      if (liveRetainedBytes + estimatedBytes > MAX_BATCH_RETAINED_BYTES) {
        pendingByPath.delete(key);
        slot.resolve(undefined);
        return;
      }
      slot.retainedBytes = estimatedBytes;
      liveRetainedBytes += estimatedBytes;
    }
    slot.resolve(value);
  };

  const resolveAllPendingUndefined = () => {
    for (const slot of pendingByPath.values()) {
      releaseSlotBytes(slot);
      if (!slot.settled) {
        slot.settled = true;
        slot.resolve(undefined);
      }
    }
  };

  const controller = new AbortController();
  const forwardAbort = () => {
    controller.abort();
    resolveAllPendingUndefined();
    pendingByPath.clear();
  };
  if (options.signal) {
    if (options.signal.aborted) {
      resolveAllPendingUndefined();
      return undefined;
    }
    options.signal.addEventListener('abort', forwardAbort, { once: true });
  }

  void scanSessionPromptTimesBatchWithRust(wireTargets, {
    maxLineBytes,
    maxIndexBytes: maxIndexBuildBytes,
    signal: controller.signal,
    binaryPath: options.binaryPath,
    onResult: (result, rawLineChars) => {
      resolveEntry(result.key, result, rawLineChars);
    },
  }).finally(() => {
    options.signal?.removeEventListener('abort', forwardAbort);
    resolveAllPendingUndefined();
  });

  const lookup: PromptTimeScanBatchLookup = {
    wasIncluded: (filePath) => includedPaths.has(filePath),
    get: (expected, limits) => {
      if (limits.maxLineBytes !== maxLineBytes) {
        return Promise.resolve(undefined);
      }
      const slot = pendingByPath.get(expected.filePath);
      if (!slot || !samePrefetchedIdentity(slot.identity, expected)) {
        return Promise.resolve(undefined);
      }
      return slot.promise.then((value) => {
        releaseSlotBytes(slot);
        pendingByPath.delete(expected.filePath);
        if (!value) return undefined;
        return isBatchResultValidForLimits(
          value,
          maxIndexBuildBytes,
          limits.maxIndexBuildBytes,
        )
          ? value
          : undefined;
      });
    },
  };

  const dispose = () => {
    options.signal?.removeEventListener('abort', forwardAbort);
    controller.abort();
    resolveAllPendingUndefined();
    pendingByPath.clear();
  };

  return { lookup, dispose };
}

export async function collectPromptTimeScanBatchCandidates(
  sessionIds: readonly string[],
  resolveCandidate: (
    sessionId: string,
  ) => Promise<PrefetchedPromptTimeIdentity | undefined>,
  options: {
    concurrency?: number;
    signal?: AbortSignal;
  } = {},
): Promise<PrefetchedPromptTimeIdentity[]> {
  if (options.signal?.aborted) return [];
  if (!hasRustPromptTimeScanHelper()) return [];
  if (sessionIds.length === 0) return [];

  const concurrency = Math.max(
    1,
    Math.min(options.concurrency ?? 8, sessionIds.length),
  );
  const candidates: PrefetchedPromptTimeIdentity[] = [];
  let nextIndex = 0;

  const workers = Array.from({ length: concurrency }, async () => {
    while (nextIndex < sessionIds.length) {
      if (options.signal?.aborted) return;
      const index = nextIndex;
      nextIndex += 1;
      const sessionId = sessionIds[index]!;
      try {
        const candidate = await resolveCandidate(sessionId);
        if (candidate && !options.signal?.aborted) {
          candidates.push(candidate);
        }
      } catch {
        // Ignore stat/sidecar read errors; per-session resolution handles them.
      }
    }
  });
  await Promise.all(workers);
  return candidates;
}

export async function tryScanPromptTimeWithRust(params: {
  filePath: string;
  expectedSessionId: string;
  snapshotSize: number;
  dev: number;
  ino: number;
  lastUpdated: string;
  maxLineBytes: number;
  maxIndexBuildBytes: number;
  signal: AbortSignal;
}): Promise<RustPromptTimeScanFileResult | undefined> {
  const {
    filePath,
    expectedSessionId,
    snapshotSize,
    dev,
    ino,
    lastUpdated,
    maxLineBytes,
    maxIndexBuildBytes,
    signal,
  } = params;
  signal.throwIfAborted();
  if (snapshotSize <= 0) return undefined;

  const batchLookup = getActivePromptTimeScanBatchLookup();
  if (batchLookup) {
    const batchPromise = batchLookup.get(
      {
        filePath,
        expectedSessionId,
        size: snapshotSize,
        dev,
        ino,
        lastUpdated,
      },
      { maxLineBytes, maxIndexBuildBytes },
    );
    const batchResult = await new Promise<
      RustPromptTimeScanFileResult | undefined
    >((resolve, reject) => {
      if (signal.aborted) {
        resolve(undefined);
        return;
      }
      const onAbort = () => resolve(undefined);
      signal.addEventListener('abort', onAbort, { once: true });
      batchPromise.then(
        (value) => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (error) => {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
    });
    signal.throwIfAborted();
    if (batchResult) {
      return batchResult;
    }
    // If this session was already included in the active batch and failed,
    // timed out, or fell back, drop straight to JS instead of spawning a
    // replacement single-file helper.
    if (batchLookup.wasIncluded(filePath)) {
      return undefined;
    }
  }

  if (snapshotSize < getRustPromptTimeScanMinBytes()) {
    return undefined;
  }
  if (!hasRustPromptTimeScanHelper()) {
    return undefined;
  }
  if (process.platform !== 'win32' && !hasVerifiableInode(ino)) {
    return undefined;
  }

  const batchMap = await scanSessionPromptTimesBatchWithRust(
    [
      toWireTarget({
        filePath,
        expectedSessionId,
        size: snapshotSize,
        dev,
        ino,
        lastUpdated,
      }),
    ],
    {
      maxLineBytes,
      maxIndexBytes: maxIndexBuildBytes,
      signal,
    },
  );
  signal.throwIfAborted();
  const result = batchMap?.get(filePath);
  if (!result || result.status === 'changed' || result.status === 'fallback') {
    return undefined;
  }
  return result;
}

export interface VerifyAndExtendPromptPrefixResult {
  matched: boolean;
  nextPrefixSha256?: string;
  nextPrefixChunkDigest?: SessionPromptTimeChunkDigest;
  nextWarmState?: WarmPromptPrefixState;
}

async function extendVerifiedPromptDelta(params: {
  filePath: string;
  fileIdentity: { dev: number; ino: number };
  prefixSize: number;
  snapshotSize: number;
  verified:
    | {
        kind: 'midstate';
        linearMidstate: Sha256Midstate;
        chunkState: PrefixChunkState;
      }
    | { kind: 'chunk_only'; chunkState: PrefixChunkState };
  emitChunkDigest: boolean;
  tailChunks: readonly Buffer[] | undefined;
  tailBufferedBytes: number;
  signal?: AbortSignal;
  afterHashUnit?: (bytes: number, signal?: AbortSignal) => Promise<void>;
}): Promise<VerifyAndExtendPromptPrefixResult> {
  const {
    filePath,
    fileIdentity,
    prefixSize,
    snapshotSize,
    verified,
    emitChunkDigest,
    tailChunks,
    tailBufferedBytes,
    signal,
    afterHashUnit,
  } = params;
  const tailBytes = snapshotSize - prefixSize;
  const deltaHasher = new TranscriptDeltaHasher(verified);
  if (tailChunks !== undefined) {
    if (tailBufferedBytes !== tailBytes) {
      return { matched: false };
    }
    for (const chunk of tailChunks) {
      deltaHasher.update(chunk);
    }
  } else {
    const complete = await readRegularFileRange({
      filePath,
      startOffset: prefixSize,
      endExclusive: snapshotSize,
      onChunk: (chunk) => deltaHasher.update(chunk),
      signal,
      afterChunk: afterHashUnit,
    });
    if (!complete) {
      return { matched: false };
    }
  }
  const finalized = deltaHasher.finalize();
  const nextPrefixSha256 = finalized.prefixSha256 || undefined;
  const nextChunkState =
    finalized.chunkState &&
    isValidPrefixChunkDigest(finalized.chunkState, snapshotSize)
      ? finalized.chunkState
      : undefined;
  const nextPrefixChunkDigest =
    emitChunkDigest && nextChunkState
      ? encodeSerializedPrefixChunkDigest(nextChunkState, snapshotSize)
      : undefined;
  const nextWarmState: WarmPromptPrefixState | undefined = nextChunkState
    ? {
        dev: fileIdentity.dev,
        ino: fileIdentity.ino,
        snapshotSize,
        ...(nextPrefixSha256 !== undefined
          ? { prefixSha256: nextPrefixSha256 }
          : {}),
        ...(finalized.linearMidstate
          ? { linearMidstate: finalized.linearMidstate }
          : {}),
        chunkState: nextChunkState,
      }
    : undefined;
  return {
    matched: true,
    ...(nextPrefixSha256 !== undefined ? { nextPrefixSha256 } : {}),
    ...(nextPrefixChunkDigest !== undefined ? { nextPrefixChunkDigest } : {}),
    ...(nextWarmState !== undefined ? { nextWarmState } : {}),
  };
}

async function verifyAndExtendPromptPrefixSha256Js(params: {
  filePath: string;
  prefixSize: number;
  snapshotSize: number;
  expectedSha256: string;
  emitChunkDigest: boolean;
  tailChunks: readonly Buffer[] | undefined;
  tailBufferedBytes: number;
  signal?: AbortSignal;
  afterHashUnit?: (bytes: number, signal?: AbortSignal) => Promise<void>;
}): Promise<VerifyAndExtendPromptPrefixResult> {
  const {
    filePath,
    prefixSize,
    snapshotSize,
    expectedSha256,
    emitChunkDigest,
    tailChunks,
    tailBufferedBytes,
    signal,
    afterHashUnit,
  } = params;
  const linearHash = crypto.createHash('sha256');
  const chunkHasher = emitChunkDigest
    ? OpenSslPrefixChunkHasher.create(PREFIX_CHUNK_SIZE)
    : undefined;
  let lastByte = -1;
  let bytesSeen = 0;
  const prefixOk = await readRegularFileRange({
    filePath,
    startOffset: 0,
    endExclusive: prefixSize,
    onChunk: (buffer) => {
      if (buffer.length > 0) {
        lastByte = buffer[buffer.length - 1]!;
        bytesSeen += buffer.length;
        linearHash.update(buffer);
        chunkHasher?.update(buffer);
      }
    },
    signal,
    afterChunk: afterHashUnit,
  });
  if (
    !prefixOk ||
    bytesSeen !== prefixSize ||
    lastByte !== 0x0a ||
    linearHash.copy().digest('hex') !== expectedSha256
  ) {
    return { matched: false };
  }
  const tailBytes = snapshotSize - prefixSize;
  if (tailChunks !== undefined) {
    if (tailBufferedBytes !== tailBytes) {
      return { matched: false };
    }
    for (const chunk of tailChunks) {
      linearHash.update(chunk);
      chunkHasher?.update(chunk);
    }
  } else {
    const tailOk = await readRegularFileRange({
      filePath,
      startOffset: prefixSize,
      endExclusive: snapshotSize,
      onChunk: (buffer) => {
        linearHash.update(buffer);
        chunkHasher?.update(buffer);
      },
      signal,
      afterChunk: afterHashUnit,
    });
    if (!tailOk) {
      return { matched: false };
    }
  }
  const nextPrefixSha256 = linearHash.digest('hex');
  const nextPrefixChunkDigest = chunkHasher?.toSerializedDigest();
  return {
    matched: true,
    nextPrefixSha256,
    ...(nextPrefixChunkDigest !== undefined ? { nextPrefixChunkDigest } : {}),
  };
}

export async function verifyAndExtendPromptPrefix(params: {
  filePath: string;
  fileIdentity: { dev: number; ino: number };
  prefixSize: number;
  snapshotSize: number;
  expectedSha256?: string;
  expectedChunkDigest?: SessionPromptTimeChunkDigest;
  tailChunks: readonly Buffer[] | undefined;
  tailBufferedBytes: number;
  signal?: AbortSignal;
  afterHashUnit?: (bytes: number, signal?: AbortSignal) => Promise<void>;
}): Promise<VerifyAndExtendPromptPrefixResult> {
  const {
    filePath,
    fileIdentity,
    prefixSize,
    snapshotSize,
    expectedSha256,
    expectedChunkDigest,
    tailChunks,
    tailBufferedBytes,
    signal,
    afterHashUnit,
  } = params;
  signal?.throwIfAborted();
  if (
    prefixSize <= 0 ||
    snapshotSize <= prefixSize ||
    (!expectedChunkDigest && !expectedSha256)
  ) {
    return { matched: false };
  }

  const decodedChunkDigest = expectedChunkDigest
    ? decodeSerializedPrefixChunkDigest(expectedChunkDigest, prefixSize)
    : undefined;
  if (expectedChunkDigest && !decodedChunkDigest) {
    return { matched: false };
  }

  const warm = lookupWarmPromptPrefixState(
    filePath,
    fileIdentity,
    prefixSize,
    decodedChunkDigest,
    expectedSha256,
  );
  const allowRust = !isRustPromptTimeScanDisabled();
  const rustMinBytes = getRustPromptTimeScanMinBytes();
  const tailBytes = snapshotSize - prefixSize;
  const avoidJsDelta = shouldAvoidPureJsMidstateDelta(tailBytes, prefixSize);
  const emitChunkDigest =
    decodedChunkDigest !== undefined ||
    shouldEmitPromptChunkDigest(snapshotSize);

  // Prefer parallel chunk-root verification (Mode A) whenever prefixChunkDigest
  // is persisted on the sidecar, falling back to legacy prefixSha256 only when
  // no chunk digest exists yet.
  if (decodedChunkDigest) {
    if (avoidJsDelta) {
      const hasher = await verifyAndSeedOpenSslChunkHasherAsync({
        filePath,
        prefixSize,
        serialized: expectedChunkDigest!,
        allowRust,
        rustMinBytes,
        requireTrailingNewline: true,
        signal,
        afterChunk: afterHashUnit,
      });
      if (!hasher) {
        deleteWarmPromptPrefixState(filePath);
        return { matched: false };
      }
      if (tailChunks !== undefined) {
        if (tailBufferedBytes !== tailBytes) {
          return { matched: false };
        }
        for (const chunk of tailChunks) {
          hasher.update(chunk);
        }
      } else {
        const tailOk = await readRegularFileRange({
          filePath,
          startOffset: prefixSize,
          endExclusive: snapshotSize,
          onChunk: (chunk) => hasher.update(chunk),
          signal,
          afterChunk: afterHashUnit,
        });
        if (!tailOk) {
          return { matched: false };
        }
      }
      const nextPrefixChunkDigest = hasher.toSerializedDigest();
      if (!nextPrefixChunkDigest) {
        return { matched: false };
      }
      deleteWarmPromptPrefixState(filePath);
      return { matched: true, nextPrefixChunkDigest };
    }

    const useWarmLinearFastPath = Boolean(
      allowRust &&
        prefixSize >= rustMinBytes &&
        expectedSha256 &&
        warm?.linearMidstate &&
        warm.prefixSha256 === expectedSha256,
    );
    const verified = await verifyIncrementalBasePrefix({
      filePath,
      baseSize: prefixSize,
      expectedSha256: useWarmLinearFastPath ? expectedSha256! : '',
      linearMidstate: useWarmLinearFastPath ? warm!.linearMidstate : undefined,
      chunkState: warm?.chunkState,
      chunkDigest: decodedChunkDigest,
      allowRust,
      rustMinBytes,
      signal,
      afterChunk: afterHashUnit,
    });
    if (!verified) {
      deleteWarmPromptPrefixState(filePath);
      return { matched: false };
    }
    if (verified.kind === 'legacy') {
      // Only reachable if Rust transiently failed mid-call on Fast Path 1.
      if (tailChunks !== undefined) {
        if (tailBufferedBytes !== tailBytes) {
          return { matched: false };
        }
        for (const chunk of tailChunks) {
          verified.hash.update(chunk);
        }
      } else if (
        !(await updateHashFromRange(
          filePath,
          prefixSize,
          snapshotSize,
          verified.hash,
          signal,
          afterHashUnit,
        ))
      ) {
        return { matched: false };
      }
      return { matched: true, nextPrefixSha256: verified.hash.digest('hex') };
    }
    return extendVerifiedPromptDelta({
      filePath,
      fileIdentity,
      prefixSize,
      snapshotSize,
      verified,
      emitChunkDigest: true,
      tailChunks,
      tailBufferedBytes,
      signal,
      afterHashUnit,
    });
  }

  // Legacy prefixSha256-only sidecar: use Rust Mode B (or warm Mode A if
  // already in memory) to verify AND upgrade to prefixChunkDigest in one pass.
  if (allowRust && prefixSize >= rustMinBytes && !avoidJsDelta) {
    const verified = await verifyIncrementalBasePrefix({
      filePath,
      baseSize: prefixSize,
      expectedSha256: expectedSha256!,
      linearMidstate: warm?.linearMidstate,
      chunkState: warm?.chunkState,
      allowRust: true,
      rustMinBytes,
      signal,
      afterChunk: afterHashUnit,
    });
    if (!verified) {
      deleteWarmPromptPrefixState(filePath);
      return { matched: false };
    }
    if (verified.kind === 'midstate' || verified.kind === 'chunk_only') {
      return extendVerifiedPromptDelta({
        filePath,
        fileIdentity,
        prefixSize,
        snapshotSize,
        verified,
        emitChunkDigest,
        tailChunks,
        tailBufferedBytes,
        signal,
        afterHashUnit,
      });
    }
    // Transient Rust fallback returned OpenSSL linear hash; if we also need to
    // emit a chunk digest at >=1 MiB, recompute in one OpenSSL pass below.
    if (!emitChunkDigest) {
      if (tailChunks !== undefined) {
        if (tailBufferedBytes !== tailBytes) {
          return { matched: false };
        }
        for (const chunk of tailChunks) {
          verified.hash.update(chunk);
        }
      } else if (
        !(await updateHashFromRange(
          filePath,
          prefixSize,
          snapshotSize,
          verified.hash,
          signal,
          afterHashUnit,
        ))
      ) {
        return { matched: false };
      }
      return { matched: true, nextPrefixSha256: verified.hash.digest('hex') };
    }
  }

  return verifyAndExtendPromptPrefixSha256Js({
    filePath,
    prefixSize,
    snapshotSize,
    expectedSha256: expectedSha256!,
    emitChunkDigest,
    tailChunks,
    tailBufferedBytes,
    signal,
    afterHashUnit,
  });
}

export async function seedVerifiedPromptPrefixStateAsync(params: {
  filePath: string;
  prefixSize: number;
  expectedSha256?: string;
  expectedChunkDigest?: SessionPromptTimeChunkDigest;
  requireTrailingNewline?: boolean;
  signal?: AbortSignal;
}): Promise<
  | {
      linearHash?: crypto.Hash;
      chunkHasher: OpenSslPrefixChunkHasher;
    }
  | undefined
> {
  const {
    filePath,
    prefixSize,
    expectedSha256,
    expectedChunkDigest,
    requireTrailingNewline = false,
    signal,
  } = params;
  signal?.throwIfAborted();
  if (prefixSize <= 0 || (!expectedChunkDigest && !expectedSha256)) {
    return undefined;
  }
  const allowRust = !isRustPromptTimeScanDisabled();
  const rustMinBytes = getRustPromptTimeScanMinBytes();

  if (expectedChunkDigest) {
    const chunkHasher = await verifyAndSeedOpenSslChunkHasherAsync({
      filePath,
      prefixSize,
      serialized: expectedChunkDigest,
      allowRust,
      rustMinBytes,
      requireTrailingNewline,
      signal,
    });
    return chunkHasher ? { chunkHasher } : undefined;
  }

  if (
    expectedSha256 &&
    allowRust &&
    prefixSize >= rustMinBytes &&
    shouldEmitPromptChunkDigest(prefixSize)
  ) {
    const rustUpgrade = await verifyTranscriptPrefixWithRust(filePath, {
      prefixSize,
      expectedSha256,
      chunkSize: PREFIX_CHUNK_SIZE,
      requireTrailingNewline,
      signal,
    });
    if (rustUpgrade) {
      if (!rustUpgrade.matched) {
        return undefined;
      }
      const upgraded = buildVerifiedPrefixFromRustUpgrade(
        rustUpgrade,
        prefixSize,
        expectedSha256,
      );
      if (upgraded) {
        const chunkHasher = await reconstructOpenSslChunkHasherFromDigest(
          filePath,
          upgraded.chunkState,
          signal,
          requireTrailingNewline,
        );
        if (chunkHasher) {
          return { chunkHasher };
        }
      }
    }
  }

  if (!expectedSha256 || expectedSha256.length !== 64) {
    return undefined;
  }
  const linearHash = crypto.createHash('sha256');
  const chunkHasher = OpenSslPrefixChunkHasher.create(PREFIX_CHUNK_SIZE);
  let bytesHashed = 0;
  let lastByte = -1;
  const complete = await readRegularFileRange({
    filePath,
    startOffset: 0,
    endExclusive: prefixSize,
    onChunk: (buffer) => {
      if (buffer.length > 0) {
        linearHash.update(buffer);
        chunkHasher.update(buffer);
        bytesHashed += buffer.length;
        lastByte = buffer[buffer.length - 1]!;
      }
    },
    signal,
  });
  if (
    !complete ||
    bytesHashed !== prefixSize ||
    (requireTrailingNewline && lastByte !== 0x0a) ||
    linearHash.copy().digest('hex') !== expectedSha256
  ) {
    return undefined;
  }
  return { linearHash, chunkHasher };
}

export async function verifyAndExtendPromptPrefixSha256(params: {
  filePath: string;
  prefixSize: number;
  snapshotSize: number;
  expectedSha256: string;
  tailChunks: readonly Buffer[] | undefined;
  tailBufferedBytes: number;
  signal?: AbortSignal;
  afterHashUnit?: (bytes: number, signal?: AbortSignal) => Promise<void>;
}): Promise<{ matched: boolean; nextPrefixSha256?: string }> {
  const {
    filePath,
    prefixSize,
    snapshotSize,
    expectedSha256,
    tailChunks,
    tailBufferedBytes,
    signal,
    afterHashUnit,
  } = params;
  signal?.throwIfAborted();
  if (prefixSize <= 0) {
    return { matched: false };
  }

  if (
    !isRustPromptTimeScanDisabled() &&
    prefixSize >= getRustPromptTimeScanMinBytes() &&
    tailChunks !== undefined &&
    !shouldAvoidPureJsMidstateDelta(tailBufferedBytes, prefixSize)
  ) {
    const rustVerify = await verifyTranscriptPrefixWithRust(filePath, {
      prefixSize,
      expectedSha256,
      requireTrailingNewline: true,
      signal,
    });
    signal?.throwIfAborted();
    if (rustVerify !== undefined) {
      if (!rustVerify.matched) {
        return { matched: false };
      }
      if (rustVerify.linearMidstate) {
        const midstate = parseSha256Midstate(rustVerify.linearMidstate);
        if (
          midstate &&
          midstate.totalLength === prefixSize &&
          Sha256Incremental.fromMidstate(midstate).digestHex() ===
            expectedSha256
        ) {
          const incremental = Sha256Incremental.fromMidstate(midstate);
          for (const chunk of tailChunks) {
            incremental.update(chunk);
          }
          return { matched: true, nextPrefixSha256: incremental.digestHex() };
        }
      }
    }
  }

  const prefixHash = await verifyPrefixSha256(
    filePath,
    prefixSize,
    expectedSha256,
    signal,
    afterHashUnit,
  );
  if (!prefixHash) {
    return { matched: false };
  }
  if (tailChunks !== undefined) {
    for (const chunk of tailChunks) {
      prefixHash.update(chunk);
    }
    return { matched: true, nextPrefixSha256: prefixHash.digest('hex') };
  }
  if (
    await updateHashFromRange(
      filePath,
      prefixSize,
      snapshotSize,
      prefixHash,
      signal,
      afterHashUnit,
    )
  ) {
    return { matched: true, nextPrefixSha256: prefixHash.digest('hex') };
  }
  return { matched: true };
}

export type PromptScanRecordType =
  | 'user'
  | 'assistant'
  | 'tool_result'
  | 'system';

const PROMPT_SCAN_RECORD_TYPES = new Set<PromptScanRecordType>([
  'user',
  'assistant',
  'tool_result',
  'system',
]);

export interface PromptScanEnvelope {
  uuid: string;
  parentUuid: string | null;
  sessionId: string;
  type: PromptScanRecordType;
  subtype?: string;
  cwd?: string;
  lastUserPromptAt?: string;
}

export function parsePromptScanEnvelope(
  value: unknown,
): PromptScanEnvelope | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const obj = value as Record<string, unknown>;
  const uuid = obj['uuid'];
  const parentUuid = obj['parentUuid'];
  const sessionId = obj['sessionId'];
  const type = obj['type'];
  if (
    typeof uuid !== 'string' ||
    uuid.length === 0 ||
    (parentUuid !== null && typeof parentUuid !== 'string') ||
    typeof sessionId !== 'string' ||
    sessionId.length === 0 ||
    typeof type !== 'string' ||
    !PROMPT_SCAN_RECORD_TYPES.has(type as PromptScanRecordType)
  ) {
    return undefined;
  }
  const subtype =
    typeof obj['subtype'] === 'string' ? obj['subtype'] : undefined;
  const cwd = typeof obj['cwd'] === 'string' ? obj['cwd'] : undefined;
  let lastUserPromptAt: string | undefined;
  if (type === 'user') {
    const rawTimestamp = obj['timestamp'];
    const validTimestamp =
      typeof rawTimestamp === 'string' &&
      Number.isFinite(new Date(rawTimestamp).getTime())
        ? rawTimestamp
        : undefined;
    lastUserPromptAt = userPromptTimestamp({
      type: 'user',
      subtype,
      timestamp: validTimestamp,
      forkedFrom: obj['forkedFrom'],
      agentId: obj['agentId'],
      isSidechain: obj['isSidechain'],
      provenance: obj['provenance'],
    } as ChatRecord);
  }
  return {
    uuid,
    parentUuid,
    sessionId,
    type: type as PromptScanRecordType,
    ...(subtype !== undefined ? { subtype } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(lastUserPromptAt !== undefined ? { lastUserPromptAt } : {}),
  };
}

export { isMetadataReanchorRecord, resolveSidecarLeaf };

export interface PromptScanNode {
  parentUuid: string | null;
  conversation: boolean;
  metadataReanchor?: boolean;
  lastUserPromptAt?: string;
}

export const INDEX_ENTRY_BASE_BYTES = 256;
export const INDEX_STRING_BYTES = 2;
export const INDEX_HINT_BASE_BYTES = 64;
export const INDEX_CONTAINER_BASE_BYTES = 64;
export const INDEX_MAP_ENTRY_BYTES = 48;

export function estimateStringBytes(value: unknown): number {
  return typeof value === 'string' && value.length > 0
    ? value.length * INDEX_STRING_BYTES
    : 0;
}

export function estimatePromptScanNodeBytes(
  uuid: string,
  node: PromptScanNode,
): number {
  return (
    INDEX_ENTRY_BASE_BYTES +
    INDEX_HINT_BASE_BYTES * 2 +
    INDEX_MAP_ENTRY_BYTES +
    estimateStringBytes(uuid) * 2 +
    estimateStringBytes(node.parentUuid) +
    estimateStringBytes(node.lastUserPromptAt)
  );
}

export function finalizePromptScanActiveChain(
  nodes: ReadonlyMap<string, PromptScanNode>,
  leafUuid: string,
): {
  timestamp?: string;
  leafUuid: string;
  anchorLeafUuid?: string;
  prefixUuidBloom?: SessionPromptTimeUuidBloom;
} {
  let timestamp: string | undefined;
  const visited = new Set<string>();
  let currentUuid: string | null = leafUuid;
  while (currentUuid !== null && !visited.has(currentUuid)) {
    visited.add(currentUuid);
    const node = nodes.get(currentUuid);
    if (!node || !node.conversation) break;
    if (node.lastUserPromptAt !== undefined) {
      timestamp = node.lastUserPromptAt;
      break;
    }
    currentUuid = node.parentUuid;
  }
  const resolvedLeaf = resolveSidecarLeaf(leafUuid, (uuid) => {
    const node = nodes.get(uuid);
    return node
      ? {
          parentUuid: node.parentUuid,
          conversation: node.conversation,
          metadataReanchor: node.metadataReanchor === true,
        }
      : undefined;
  });
  const prefixUuidBloom = buildPromptUuidBloom(nodes.keys(), nodes.size);
  return {
    ...(timestamp !== undefined ? { timestamp } : {}),
    leafUuid: resolvedLeaf.leafUuid,
    ...(resolvedLeaf.anchorLeafUuid !== undefined
      ? { anchorLeafUuid: resolvedLeaf.anchorLeafUuid }
      : {}),
    ...(prefixUuidBloom !== undefined ? { prefixUuidBloom } : {}),
  };
}

export function isPromptTimeSidecarEligibleForFastPath(
  sidecar: SessionPromptTimeSidecar | undefined,
  fileIdentity: { dev: number; ino: number },
  snapshotSize: number,
  lastUpdated: string,
): boolean {
  if (!sidecar) return false;
  if (
    sidecar.fileIdentity.dev !== fileIdentity.dev ||
    sidecar.fileIdentity.ino !== fileIdentity.ino
  ) {
    return false;
  }
  if (
    snapshotSize === sidecar.snapshotSize &&
    lastUpdated === sidecar.lastUpdated
  ) {
    return true;
  }
  return (
    fileIdentity.ino !== 0 &&
    snapshotSize > sidecar.snapshotSize &&
    !sidecar.managed &&
    Boolean(
      (sidecar.prefixChunkDigest || sidecar.prefixSha256) &&
        sidecar.prefixUuidBloom,
    )
  );
}

export { SESSION_SCAN_INACTIVITY_TIMEOUT_MS };
