/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { createDebugLogger } from '../utils/debugLogger.js';
import { hasVerifiableInode } from '../utils/file-identity.js';
import * as jsonl from '../utils/jsonl-utils.js';
import type { ChatRecord } from './chatRecordingService.js';
import { isSessionArtifactRecord } from './session-artifact-persistence.js';
import {
  MAX_EMPTY_STDOUT_LINES,
  isRustSessionScanDisabled,
  recordSessionScannerOutcome,
  resolveSessionScanner,
} from './session-scanner.js';
import {
  isSessionScannerWorkerEnabled,
  runSessionScannerWorker,
} from './session-scanner-worker.js';
import {
  READ_CHUNK_SIZE as ARTIFACT_JS_STREAM_HIGH_WATER_MARK,
  SESSION_TRANSCRIPT_MAX_INDEX_BYTES,
  SessionTranscriptTooLargeError,
  getSessionTranscriptMaxLineBytes,
} from './session-transcript-reader.js';

const debugLogger = createDebugLogger('SESSION_ARTIFACT_SCAN');

export const ARTIFACT_LIBRARY_MAX_RETAINED_ESTIMATE_BYTES = 128 * 1024 * 1024;
export const RUST_ARTIFACT_SCAN_DEFAULT_MIN_BYTES = 1024 * 1024;
export const RUST_ARTIFACT_SCAN_DEFAULT_MIN_FILES = 8;
export const ARTIFACT_SCAN_CANDIDATE_CONCURRENCY = 8;

const ARTIFACT_SCAN_IDLE_TIMEOUT_MS = 30_000;
const MIN_STDOUT_LINE_CAP_BYTES = 16 * 1024 * 1024;
const SESSION_FILE_PATTERN = /^[0-9a-fA-F-]{32,36}\.jsonl$/;

// Lone UTF-16 surrogates cannot survive UTF-8 stdin/stdout round-tripping.
const HAS_LONE_SURROGATE =
  /(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])/;

let artifactLibraryRetainedRecordsHookForTest:
  | ((records: readonly ChatRecord[]) => void)
  | undefined;
let artifactLibraryMaxRetainedEstimateBytesForTest: number | undefined;

export function getArtifactLibraryRetainedRecordsHookForTest():
  | ((records: readonly ChatRecord[]) => void)
  | undefined {
  return artifactLibraryRetainedRecordsHookForTest;
}

export function setArtifactLibraryRetainedRecordsHookForTest(
  hook: ((records: readonly ChatRecord[]) => void) | undefined,
): void {
  artifactLibraryRetainedRecordsHookForTest = hook;
}

export function getArtifactLibraryMaxRetainedEstimateBytes(): number {
  return (
    artifactLibraryMaxRetainedEstimateBytesForTest ??
    ARTIFACT_LIBRARY_MAX_RETAINED_ESTIMATE_BYTES
  );
}

export function setArtifactLibraryMaxRetainedEstimateBytesForTest(
  maxBytes: number | undefined,
): void {
  artifactLibraryMaxRetainedEstimateBytesForTest = maxBytes;
}

const failedArtifactBinaryPaths = new Set<string>();

export type SessionArtifactScanSpawn = typeof spawn;
let spawnImpl: SessionArtifactScanSpawn = spawn;

export function setSessionArtifactScanSpawnForTesting(
  fn: SessionArtifactScanSpawn | undefined,
): void {
  spawnImpl = fn ?? spawn;
}

export function resetSessionArtifactScannerForTesting(): void {
  failedArtifactBinaryPaths.clear();
  spawnImpl = spawn;
}

export function isRustArtifactScanDisabled(): boolean {
  if (isRustSessionScanDisabled()) return true;
  const value = process.env['QWEN_DISABLE_RUST_ARTIFACT_SCAN']?.trim();
  return value === '1' || value?.toLowerCase() === 'true';
}

export function getRustArtifactScanMinBytes(): number {
  const raw = process.env['QWEN_ARTIFACT_SCAN_MIN_BYTES']?.trim();
  if (!raw) return RUST_ARTIFACT_SCAN_DEFAULT_MIN_BYTES;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0
    ? parsed
    : RUST_ARTIFACT_SCAN_DEFAULT_MIN_BYTES;
}

export function getRustArtifactScanMinFiles(): number {
  const raw = process.env['QWEN_ARTIFACT_SCAN_MIN_FILES']?.trim();
  if (!raw) return RUST_ARTIFACT_SCAN_DEFAULT_MIN_FILES;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0
    ? parsed
    : RUST_ARTIFACT_SCAN_DEFAULT_MIN_FILES;
}

export function hasArtifactScanHelper(binaryPath?: string): boolean {
  const binary = resolveSessionScanner(binaryPath);
  return Boolean(binary && !failedArtifactBinaryPaths.has(binary));
}

function retireArtifactScanBinary(binary: string, reason: string): void {
  if (failedArtifactBinaryPaths.has(binary)) return;
  failedArtifactBinaryPaths.add(binary);
  debugLogger.warn(
    `Retiring Rust session-artifact helper ${binary} (${reason}); falling back to JS.`,
  );
}

export interface RustArtifactScanTarget {
  key: string;
  filePath: string;
  expectedSessionId: string;
  expectedSize: number;
  expectedDev?: number;
  expectedIno?: number;
}

export type RustArtifactScanFileResult =
  | {
      key: string;
      status: 'ok';
      firstCwd?: string;
      firstVersion?: string;
      artifactParentUuid: string | null;
      artifactRecords: ChatRecord[];
    }
  | {
      key: string;
      status: 'empty';
    }
  | {
      key: string;
      status: 'line_too_large';
      measuredBytes: number;
    }
  | {
      key: string;
      status: 'retained_too_large';
      measuredBytes: number;
    }
  | {
      key: string;
      status: 'changed' | 'fallback';
    };

export interface RustArtifactScanOptions {
  maxLineBytes?: number;
  maxRetainedBytes?: number;
  threads?: number;
  signal?: AbortSignal;
  binaryPath?: string;
  onResult?: (result: RustArtifactScanFileResult, rawLineChars: number) => void;
}

type RustArtifactStreamEvent =
  | { type: 'header'; version: 1 }
  | { type: 'done' }
  | ({ type: 'result' } & RustArtifactScanFileResult);

function isSafeNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPlainRecordObject(value: unknown): value is ChatRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseRustArtifactStreamLine(
  rawLine: string,
  expectedKeys: ReadonlySet<string>,
): RustArtifactStreamEvent | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawLine);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return undefined;
  }
  const obj = parsed as Record<string, unknown>;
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
  if (status === 'empty' || status === 'changed' || status === 'fallback') {
    return { type: 'result', key, status };
  }
  if (status === 'line_too_large' || status === 'retained_too_large') {
    const measuredBytes = obj['measuredBytes'];
    if (!isSafeNonNegativeInt(measuredBytes)) return undefined;
    return { type: 'result', key, status, measuredBytes };
  }
  if (status === 'ok') {
    const firstCwd = obj['firstCwd'];
    if (firstCwd !== undefined && typeof firstCwd !== 'string') {
      return undefined;
    }
    const firstVersion = obj['firstVersion'];
    if (firstVersion !== undefined && typeof firstVersion !== 'string') {
      return undefined;
    }
    const artifactParentUuid = obj['artifactParentUuid'];
    if (artifactParentUuid !== null && typeof artifactParentUuid !== 'string') {
      return undefined;
    }
    const artifactRecords = obj['artifactRecords'];
    if (
      !Array.isArray(artifactRecords) ||
      !artifactRecords.every(isPlainRecordObject)
    ) {
      return undefined;
    }
    return {
      type: 'result',
      key,
      status: 'ok',
      ...(firstCwd !== undefined ? { firstCwd } : {}),
      ...(firstVersion !== undefined ? { firstVersion } : {}),
      artifactParentUuid,
      artifactRecords,
    };
  }
  return undefined;
}

function killHelperChild(child: ReturnType<SessionArtifactScanSpawn>): void {
  if (child.killed || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  try {
    child.kill();
  } catch {
    // Process already exited.
  }
}

export async function scanSessionArtifactsBatchWithRust(
  targets: readonly RustArtifactScanTarget[],
  options: RustArtifactScanOptions = {},
): Promise<Map<string, RustArtifactScanFileResult> | undefined> {
  const { signal, binaryPath, onResult } = options;
  if (signal?.aborted) return undefined;
  if (isRustArtifactScanDisabled()) return undefined;
  if (targets.length === 0) return new Map();

  const binary = resolveSessionScanner(binaryPath);
  if (!binary || failedArtifactBinaryPaths.has(binary)) {
    return undefined;
  }

  const maxLineBytes =
    options.maxLineBytes ?? getSessionTranscriptMaxLineBytes();
  const maxRetainedBytes =
    options.maxRetainedBytes ?? getArtifactLibraryMaxRetainedEstimateBytes();
  const maxStdoutLineChars = Math.max(
    MIN_STDOUT_LINE_CAP_BYTES,
    maxRetainedBytes * 2,
  );

  const results = new Map<string, RustArtifactScanFileResult>();
  const seenResultKeys = new Set<string>();
  const wireTargets: RustArtifactScanTarget[] = [];
  const expectedKeys = new Set<string>();

  for (const target of targets) {
    if (
      HAS_LONE_SURROGATE.test(target.key) ||
      HAS_LONE_SURROGATE.test(target.filePath) ||
      HAS_LONE_SURROGATE.test(target.expectedSessionId)
    ) {
      const fallback: RustArtifactScanFileResult = {
        key: target.key,
        status: 'fallback',
      };
      seenResultKeys.add(target.key);
      if (!onResult) {
        results.set(target.key, fallback);
      } else {
        onResult(fallback, 0);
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
    'scan-artifacts',
    '-',
    '--max-line-bytes',
    String(maxLineBytes),
    '--max-retained-bytes',
    String(maxRetainedBytes),
  ];
  if (options.threads !== undefined) {
    args.push('--threads', String(options.threads));
  }

  const encodeArtifactPayload = (
    items: readonly RustArtifactScanTarget[],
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
      const event = parseRustArtifactStreamLine(rawLine, expectedKeys);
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
      op: 'scan-artifacts',
      args: args.slice(1),
      stdin: encodeArtifactPayload(wireTargets),
      stream: true,
      timeoutMs: ARTIFACT_SCAN_IDLE_TIMEOUT_MS,
      signal: workerAbort.signal,
      onChunk: (text) => {
        if (protocolInvalid || signal?.aborted) return;
        let offset = 0;
        while (offset < text.length) {
          const nl = text.indexOf('\n', offset);
          if (nl === -1) {
            const tail = text.slice(offset);
            if (pending.length + tail.length > maxStdoutLineChars) {
              protocolInvalid = true;
              workerAbort.abort();
              return;
            }
            pending += tail;
            return;
          }
          const segment = text.slice(offset, nl);
          if (pending.length + segment.length > maxStdoutLineChars) {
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
      recordSessionScannerOutcome(binary, 'healthy');
      return results;
    }
    if (workerResult.kind === 'error') {
      if (workerResult.exitCode === 2) {
        retireArtifactScanBinary(binary, `exit code 2`);
      }
      recordSessionScannerOutcome(binary, 'healthy');
      return undefined;
    }
    if (workerResult.kind === 'fallback' && workerResult.reason === 'timeout') {
      recordSessionScannerOutcome(binary, 'healthy');
      return undefined;
    }
    // Worker unavailable / busy / crashed / oversized: fall back to one-shot.
    if (onResult) {
      oneShotTargets = wireTargets.filter((t) => !seenResultKeys.has(t.key));
      if (oneShotTargets.length === 0) {
        recordSessionScannerOutcome(binary, 'healthy');
        return results;
      }
    } else {
      for (const t of wireTargets) {
        seenResultKeys.delete(t.key);
        results.delete(t.key);
      }
    }
  }

  let child: ReturnType<SessionArtifactScanSpawn>;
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
      retireArtifactScanBinary(binary, code);
    }
    recordSessionScannerOutcome(binary, 'healthy');
    return undefined;
  }

  return await new Promise<Map<string, RustArtifactScanFileResult> | undefined>(
    (resolve) => {
      let settled = false;
      let spawnError: NodeJS.ErrnoException | undefined;
      let exitCode: number | null = null;
      let exitSignal: NodeJS.Signals | null = null;
      let sawHeader = false;
      let sawDone = false;
      let sawStdout = false;
      let protocolInvalid = false;
      let timedOut = false;
      let helperExited = false;
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

      const clearInactivityTimer = () => {
        if (timeoutTimer !== undefined) {
          clearTimeout(timeoutTimer);
          timeoutTimer = undefined;
        }
      };

      const finish = (
        value: Map<string, RustArtifactScanFileResult> | undefined,
      ) => {
        if (settled) return;
        settled = true;
        clearInactivityTimer();
        signal?.removeEventListener('abort', onAbort);
        resolve(value);
      };

      const failAndKill = () => {
        protocolInvalid = true;
        recordSessionScannerOutcome(binary, 'healthy');
        clearInactivityTimer();
        killHelperChild(child);
        child.stdout?.destroy();
        child.stdin?.destroy();
      };

      const armInactivityTimer = () => {
        clearInactivityTimer();
        if (helperExited || signal?.aborted || settled) return;
        timeoutTimer = setTimeout(() => {
          timedOut = true;
          recordSessionScannerOutcome(binary, 'healthy');
          debugLogger.warn(
            `Rust session-artifact helper ${binary} made no stream progress for ${ARTIFACT_SCAN_IDLE_TIMEOUT_MS}ms; killing and falling back to JS.`,
          );
          killHelperChild(child);
          child.stdout?.destroy();
          child.stdin?.destroy();
          finish(undefined);
        }, ARTIFACT_SCAN_IDLE_TIMEOUT_MS);
        timeoutTimer.unref?.();
      };

      const onAbort = () => {
        clearInactivityTimer();
        killHelperChild(child);
        child.stdout?.destroy();
        child.stdin?.destroy();
        finish(undefined);
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      if (!child.stdout || !child.stdin) {
        killHelperChild(child);
        finish(undefined);
        return;
      }

      const decoder = new StringDecoder('utf8');
      let pending = '';

      const handleLine = (rawLine: string): boolean => {
        if (!rawLine) return true;
        const event = parseRustArtifactStreamLine(rawLine, expectedKeys);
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
            if (pending.length + tail.length > maxStdoutLineChars) {
              failAndKill();
              return;
            }
            pending += tail;
            return;
          }
          const segment = text.slice(offset, nl);
          if (pending.length + segment.length > maxStdoutLineChars) {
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
        if (chunk.length > 0) sawStdout = true;
        armInactivityTimer();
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
        helperExited = true;
        spawnError = err as NodeJS.ErrnoException;
        const code = spawnError.code;
        if (
          code === 'ENOENT' ||
          code === 'EACCES' ||
          code === 'ENOEXEC' ||
          code === 'EPERM'
        ) {
          retireArtifactScanBinary(binary, code);
        }
        recordSessionScannerOutcome(binary, 'healthy');
        finish(undefined);
      });

      child.once('close', (code, sig) => {
        helperExited = true;
        exitCode = code;
        exitSignal = sig;
        if (signal?.aborted) {
          if (
            helperExited &&
            !spawnError &&
            exitCode === 0 &&
            exitSignal === null
          ) {
            recordSessionScannerOutcome(binary, 'healthy');
          }
          finish(undefined);
          return;
        }
        if (
          !timedOut &&
          (exitCode === 2 || exitCode === 126 || exitCode === 127)
        ) {
          retireArtifactScanBinary(binary, `exit code ${exitCode}`);
          recordSessionScannerOutcome(binary, 'healthy');
          finish(undefined);
          return;
        }
        if (spawnError || timedOut || protocolInvalid) {
          finish(undefined);
          return;
        }
        if (!sawHeader || !sawDone || exitCode !== 0 || exitSignal !== null) {
          if (exitSignal === 'SIGKILL' && !sawStdout) {
            recordSessionScannerOutcome(
              binary,
              'sigkill-empty',
              'scan-artifacts',
            );
          } else {
            recordSessionScannerOutcome(binary, 'healthy');
          }
          finish(undefined);
          return;
        }
        recordSessionScannerOutcome(binary, 'healthy');
        finish(results);
      });

      armInactivityTimer();

      const payload = encodeArtifactPayload(oneShotTargets);
      child.stdin.end(payload, 'utf8');
    },
  );
}

// ---------- Request-scoped batch prefetch (AsyncLocalStorage) ----------

export interface PrefetchedArtifactScanIdentity {
  filePath: string;
  expectedSessionId: string;
  size: number;
  dev: number;
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
}

export interface ArtifactScanBatchLookup {
  get(
    expected: PrefetchedArtifactScanIdentity,
    limits: { maxLineBytes: number; maxRetainedBytes: number },
  ): Promise<RustArtifactScanFileResult | undefined>;
}

const artifactScanBatchStorage =
  new AsyncLocalStorage<ArtifactScanBatchLookup>();

export function getActiveArtifactScanBatchLookup():
  | ArtifactScanBatchLookup
  | undefined {
  return artifactScanBatchStorage.getStore();
}

export function runWithArtifactScanBatch<T>(
  lookup: ArtifactScanBatchLookup,
  fn: () => Promise<T>,
): Promise<T> {
  return artifactScanBatchStorage.run(lookup, fn);
}

interface PendingBatchEntry {
  identity: PrefetchedArtifactScanIdentity;
  promise: Promise<RustArtifactScanFileResult | undefined>;
  resolve: (value: RustArtifactScanFileResult | undefined) => void;
  settled: boolean;
  retainedBytes: number;
}

function toWireTarget(
  identity: PrefetchedArtifactScanIdentity,
): RustArtifactScanTarget {
  return {
    key: identity.filePath,
    filePath: identity.filePath,
    expectedSessionId: identity.expectedSessionId,
    expectedSize: identity.size,
    ...(Number.isSafeInteger(identity.dev) && identity.dev >= 0
      ? { expectedDev: identity.dev }
      : {}),
    ...(Number.isSafeInteger(identity.ino) && identity.ino >= 0
      ? { expectedIno: identity.ino }
      : {}),
  };
}

function samePrefetchedIdentity(
  a: PrefetchedArtifactScanIdentity,
  b: PrefetchedArtifactScanIdentity,
): boolean {
  return (
    a.filePath === b.filePath &&
    a.expectedSessionId === b.expectedSessionId &&
    a.size === b.size &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  );
}

export interface ActiveArtifactScanBatch {
  lookup: ArtifactScanBatchLookup;
  dispose: () => void;
}

export function startArtifactScanBatch(
  entries: readonly PrefetchedArtifactScanIdentity[],
  options: {
    signal?: AbortSignal;
  } = {},
): ActiveArtifactScanBatch | undefined {
  if (options.signal?.aborted) return undefined;
  if (isRustArtifactScanDisabled()) return undefined;
  if (!hasArtifactScanHelper()) return undefined;
  if (artifactLibraryRetainedRecordsHookForTest !== undefined) {
    return undefined;
  }

  const valid: PrefetchedArtifactScanIdentity[] = [];
  const seenPaths = new Set<string>();
  let totalBytes = 0;

  for (const entry of entries) {
    if (seenPaths.has(entry.filePath)) continue;
    if (
      entry.size <= 0 ||
      entry.size > SESSION_TRANSCRIPT_MAX_INDEX_BYTES ||
      !hasVerifiableInode(entry.ino)
    ) {
      continue;
    }
    seenPaths.add(entry.filePath);
    valid.push(entry);
    totalBytes += entry.size;
  }

  if (valid.length === 0) return undefined;
  if (
    valid.length < getRustArtifactScanMinFiles() &&
    totalBytes < getRustArtifactScanMinBytes()
  ) {
    return undefined;
  }

  const maxLineBytes = getSessionTranscriptMaxLineBytes();
  const maxRetainedBytes = getArtifactLibraryMaxRetainedEstimateBytes();
  const maxBatchRetainedBytes = maxRetainedBytes * 2;
  let liveRetainedBytes = 0;

  const pendingByPath = new Map<string, PendingBatchEntry>();
  const wireTargets: RustArtifactScanTarget[] = [];

  for (const identity of valid) {
    let resolveFn!: (value: RustArtifactScanFileResult | undefined) => void;
    const promise = new Promise<RustArtifactScanFileResult | undefined>(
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
    wireTargets.push(toWireTarget(identity));
  }

  const releaseSlotBytes = (slot: PendingBatchEntry) => {
    if (slot.retainedBytes > 0) {
      liveRetainedBytes = Math.max(0, liveRetainedBytes - slot.retainedBytes);
      slot.retainedBytes = 0;
    }
  };

  const resolveEntry = (
    key: string,
    value: RustArtifactScanFileResult | undefined,
    rawLineChars: number,
  ) => {
    const slot = pendingByPath.get(key);
    if (!slot || slot.settled) return;
    slot.settled = true;
    if (value !== undefined) {
      // Account for full returned JSON line length on every `ok` result,
      // including metadata-only (`firstCwd`, `firstVersion`,
      // `artifactParentUuid`) entries with empty `artifactRecords`.
      const estimatedBytes =
        value.status === 'ok' ? 256 + rawLineChars * 2 : 256;
      if (liveRetainedBytes + estimatedBytes > maxBatchRetainedBytes) {
        // Aggregate batch heap ceiling reached: drop this payload so the worker
        // falls back lazily under ARTIFACT_LIBRARY_CONCURRENCY instead of
        // holding unbounded payloads in V8 memory.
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

  void scanSessionArtifactsBatchWithRust(wireTargets, {
    maxLineBytes,
    maxRetainedBytes,
    signal: controller.signal,
    onResult: (result, rawLineChars) => {
      resolveEntry(result.key, result, rawLineChars);
    },
  }).finally(() => {
    options.signal?.removeEventListener('abort', forwardAbort);
    resolveAllPendingUndefined();
  });

  const lookup: ArtifactScanBatchLookup = {
    get: (expected, limits) => {
      if (
        limits.maxLineBytes !== maxLineBytes ||
        limits.maxRetainedBytes !== maxRetainedBytes
      ) {
        return Promise.resolve(undefined);
      }
      const slot = pendingByPath.get(expected.filePath);
      if (!slot || !samePrefetchedIdentity(slot.identity, expected)) {
        return Promise.resolve(undefined);
      }
      // Consume once and release slot references immediately so V8 can GC
      // completed payloads while later sessions in the batch are still streaming.
      return slot.promise.then((value) => {
        releaseSlotBytes(slot);
        pendingByPath.delete(expected.filePath);
        return value;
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

export async function collectArtifactScanBatchCandidates(
  sessionIds: readonly string[],
  resolveCandidate: (
    sessionId: string,
  ) => Promise<PrefetchedArtifactScanIdentity | undefined>,
  options: {
    signal?: AbortSignal;
  } = {},
): Promise<PrefetchedArtifactScanIdentity[]> {
  if (sessionIds.length === 0 || options.signal?.aborted) return [];
  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (const sessionId of sessionIds) {
    if (seen.has(sessionId)) continue;
    if (!SESSION_FILE_PATTERN.test(`${sessionId}.jsonl`)) continue;
    seen.add(sessionId);
    uniqueIds.push(sessionId);
  }
  if (uniqueIds.length === 0) return [];

  const workerCount = Math.min(
    ARTIFACT_SCAN_CANDIDATE_CONCURRENCY,
    uniqueIds.length,
  );
  const candidates: PrefetchedArtifactScanIdentity[] = [];
  let nextIndex = 0;

  const worker = async () => {
    while (!options.signal?.aborted && nextIndex < uniqueIds.length) {
      const sessionId = uniqueIds[nextIndex++]!;
      const candidate = await resolveCandidate(sessionId);
      if (options.signal?.aborted) return;
      if (candidate) {
        candidates.push(candidate);
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, worker));
  return options.signal?.aborted ? [] : candidates;
}

// ---------- Dual-track single-session reader (Rust fast track + JS fallback) ----------

export type ArtifactLibraryDualTrackScanResult =
  | {
      kind: 'rust_ok';
      firstRecordMeta: { cwd: string; version: string };
      artifactParentUuid: string | null;
      artifactRecords: ChatRecord[];
    }
  | {
      kind: 'js';
      records: ChatRecord[];
      complete: boolean;
      firstRecordMeta: { cwd: string; version: string } | undefined;
    }
  | {
      kind: 'empty';
    }
  | {
      kind: 'changed';
    };

export async function readArtifactLibraryRecordsWithJs(params: {
  sessionId: string;
  filePath: string;
  dev: number;
  ino: number;
  size: number;
  forMove: boolean;
  maxLineBytes: number;
  maxRetainedEstimateBytes: number;
}): Promise<
  | {
      kind: 'js';
      records: ChatRecord[];
      complete: boolean;
      firstRecordMeta: { cwd: string; version: string } | undefined;
    }
  | { kind: 'changed' }
> {
  const {
    sessionId,
    filePath,
    dev,
    ino,
    size,
    forMove,
    maxLineBytes,
    maxRetainedEstimateBytes,
  } = params;
  const handle = await fs.promises.open(
    filePath,
    fs.constants.O_RDONLY |
      (process.platform === 'win32'
        ? 0
        : (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)),
  );
  const records: ChatRecord[] = [];
  let firstRecordMeta: { cwd: string; version: string } | undefined;
  let complete = true;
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
      filePath,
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
            size,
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
            size,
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
          ...(record.subtype !== undefined ? { subtype: record.subtype } : {}),
          cwd: firstRecordMeta.cwd,
          version: firstRecordMeta.version,
        });
      }
    }
  };

  try {
    const stats = await handle.stat();
    if (
      !stats.isFile() ||
      stats.dev !== dev ||
      stats.ino !== ino ||
      stats.size !== size
    ) {
      return { kind: 'changed' };
    }
    const input = handle.createReadStream({
      start: 0,
      end: size - 1,
      highWaterMark: ARTIFACT_JS_STREAM_HIGH_WATER_MARK,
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
              size,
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
              size,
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

  return { kind: 'js', records, complete, firstRecordMeta };
}

export async function scanArtifactLibraryRecordsDualTrack(params: {
  sessionId: string;
  identity: PrefetchedArtifactScanIdentity;
  forMove: boolean;
  verifyUnchanged: () => void;
}): Promise<ArtifactLibraryDualTrackScanResult> {
  const { sessionId, identity, forMove, verifyUnchanged } = params;
  const maxRetainedEstimateBytes = getArtifactLibraryMaxRetainedEstimateBytes();
  const maxLineBytes = getSessionTranscriptMaxLineBytes();

  if (
    !forMove &&
    artifactLibraryRetainedRecordsHookForTest === undefined &&
    !isRustArtifactScanDisabled()
  ) {
    let rustResult: RustArtifactScanFileResult | undefined;
    const activeBatch = getActiveArtifactScanBatchLookup();
    if (activeBatch) {
      rustResult = await activeBatch.get(identity, {
        maxLineBytes,
        maxRetainedBytes: maxRetainedEstimateBytes,
      });
    }
    if (
      !activeBatch &&
      rustResult === undefined &&
      identity.size >= getRustArtifactScanMinBytes()
    ) {
      const single = await scanSessionArtifactsBatchWithRust(
        [toWireTarget(identity)],
        {
          maxLineBytes,
          maxRetainedBytes: maxRetainedEstimateBytes,
        },
      );
      rustResult = single?.get(identity.filePath);
    }

    if (rustResult) {
      if (rustResult.status === 'ok') {
        return {
          kind: 'rust_ok',
          firstRecordMeta: {
            cwd: rustResult.firstCwd as string,
            version: rustResult.firstVersion as string,
          },
          artifactParentUuid: rustResult.artifactParentUuid,
          artifactRecords: rustResult.artifactRecords,
        };
      }
      if (rustResult.status === 'empty') {
        return { kind: 'empty' };
      }
      if (rustResult.status === 'line_too_large') {
        throw new SessionTranscriptTooLargeError(
          sessionId,
          identity.size,
          maxLineBytes,
          { dimension: 'line', measuredBytes: rustResult.measuredBytes },
        );
      }
      if (rustResult.status === 'retained_too_large') {
        throw new SessionTranscriptTooLargeError(
          sessionId,
          identity.size,
          maxRetainedEstimateBytes,
          {
            dimension: 'artifact_library',
            measuredBytes: rustResult.measuredBytes,
          },
        );
      }
      if (rustResult.status === 'changed') {
        // Throws SessionTranscriptChangedError if the file truly changed; if a
        // batch pre-scan saw a transient mismatch, fall through to JS cleanly.
        verifyUnchanged();
      }
    }
  }

  return await readArtifactLibraryRecordsWithJs({
    sessionId,
    filePath: identity.filePath,
    dev: identity.dev,
    ino: identity.ino,
    size: identity.size,
    forMove,
    maxLineBytes,
    maxRetainedEstimateBytes,
  });
}
