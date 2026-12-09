/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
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
  buildPromptUuidBloom,
  decodePromptUuidBloom,
  type SessionPromptTimeSidecar,
  type SessionPromptTimeUuidBloom,
} from './session-prompt-time-sidecar.js';
import {
  Sha256Incremental,
  parseSha256Midstate,
  shouldAvoidPureJsMidstateDelta,
  updateHashFromRange,
  verifyPrefixSha256,
} from './session-transcript-prefix-hash.js';

const debugLogger = createDebugLogger('SESSION_PROMPT_TIME_SCANNER');

export const RUST_PROMPT_TIME_SCAN_DEFAULT_MIN_BYTES = 1024 * 1024;
export const RUST_PROMPT_TIME_SCAN_DEFAULT_MIN_FILES = 8;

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

export function setSessionPromptTimeScanSpawnForTesting(
  impl: SessionPromptTimeScanSpawn | undefined,
): void {
  spawnImpl = impl ?? spawn;
}

export function resetSessionPromptTimeScannerCacheForTesting(): void {
  failedPromptTimeBinaryPaths.clear();
  spawnImpl = spawn;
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

    const payload =
      wireTargets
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

export function isMetadataReanchorRecord(envelope: {
  type: string;
  subtype?: string;
}): boolean {
  return (
    envelope.type === 'system' &&
    (envelope.subtype === 'custom_title' ||
      envelope.subtype === 'session_source')
  );
}

export function resolveSidecarLeaf(
  leafUuid: string,
  lookup: (uuid: string) =>
    | {
        parentUuid: string | null;
        conversation: boolean;
        metadataReanchor: boolean;
      }
    | undefined,
): { leafUuid: string; anchorLeafUuid?: string } {
  let baseLeafUuid = leafUuid;
  const seen = new Set<string>();
  while (!seen.has(baseLeafUuid)) {
    seen.add(baseLeafUuid);
    const node = lookup(baseLeafUuid);
    if (!node?.metadataReanchor || node.parentUuid === null) break;
    const parentNode = lookup(node.parentUuid);
    if (!parentNode || !parentNode.conversation) break;
    baseLeafUuid = node.parentUuid;
  }
  return baseLeafUuid !== leafUuid
    ? { leafUuid: baseLeafUuid, anchorLeafUuid: leafUuid }
    : { leafUuid: baseLeafUuid };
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
    Boolean(sidecar.prefixSha256 && sidecar.prefixUuidBloom)
  );
}

export { SESSION_SCAN_INACTIVITY_TIMEOUT_MS };
