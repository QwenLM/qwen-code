/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import { Worker } from 'node:worker_threads';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  forEachPrunedTranscriptLine,
  getRustTranscriptIndexMinBytes,
  hasPruneTranscriptHelper,
  isRustTranscriptIndexDisabled,
} from './session-scanner.js';

const debugLogger = createDebugLogger('SESSION_TRANSCRIPT');

export const PREFIX_HASH_CHUNK_BYTES = 256 * 1024;
export const PREFIX_SHA256_HEX_LENGTH = 64;
export const PREFIX_SHA256_PLACEHOLDER = '0'.repeat(PREFIX_SHA256_HEX_LENGTH);
const BACKGROUND_WORKER_MIN_BYTES = 512 * 1024;

export type SessionTranscriptIndexCacheAdmissionReason =
  | 'admitted'
  | 'budget_dropped_incremental'
  | 'budget_rejected_index'
  | 'io_error'
  | 'snapshot_changed'
  | 'stale';

export interface SessionTranscriptIndexCacheAdmission {
  reason: SessionTranscriptIndexCacheAdmissionReason;
  distinctUuids: number;
}

let lastIndexCacheAdmissionForTest:
  | SessionTranscriptIndexCacheAdmission
  | undefined;

export function recordIndexCacheAdmissionForTest(
  reason?: SessionTranscriptIndexCacheAdmissionReason,
  distinctUuids = 0,
): void {
  lastIndexCacheAdmissionForTest = reason
    ? { reason, distinctUuids }
    : undefined;
}

export function getLastSessionTranscriptIndexCacheAdmissionForTest():
  | SessionTranscriptIndexCacheAdmission
  | undefined {
  return lastIndexCacheAdmissionForTest;
}

const backgroundWorkerByPromise = new WeakMap<
  Promise<string>,
  { worker: Worker; waiters: number }
>();
const activeBackgroundSha256Promises = new Set<Promise<string>>();
let deltaHashBeforeReadHookForTest: (() => Promise<void> | void) | undefined;

export function setDeltaHashBeforeReadHookForTest(
  hook: (() => Promise<void> | void) | undefined,
): void {
  deltaHashBeforeReadHookForTest = hook;
}

// Test-only: force the full-build background digest outcome so a test can
// exercise fail-closed ('') without racing a real Worker's completion.
let backgroundPrefixSha256OutcomeForTest: string | undefined;

export function setBackgroundPrefixSha256OutcomeForTest(
  outcome: string | undefined,
): void {
  backgroundPrefixSha256OutcomeForTest = outcome;
}

export async function waitForBackgroundPrefixSha256ForTest(): Promise<void> {
  while (activeBackgroundSha256Promises.size > 0) {
    const batch = [...activeBackgroundSha256Promises];
    const trackedList = batch
      .map((p) => backgroundWorkerByPromise.get(p))
      .filter((t): t is { worker: Worker; waiters: number } => t !== undefined);
    for (const t of trackedList) {
      if (t.waiters === 0) t.worker.ref();
      t.waiters += 1;
    }
    try {
      await Promise.all(batch);
    } finally {
      for (const t of trackedList) {
        t.waiters -= 1;
        if (t.waiters === 0) t.worker.unref();
      }
    }
  }
}

export function matchesSnapshotStats(
  st: {
    isFile(): boolean;
    dev: number;
    ino: number;
    size: number;
    mtimeMs: number;
  },
  dev: number,
  ino: number,
  snapshotSize: number,
  lastUpdated: string,
): boolean {
  return (
    st.isFile() &&
    st.dev === dev &&
    st.ino === ino &&
    st.size === snapshotSize &&
    new Date(st.mtimeMs).toISOString() === lastUpdated
  );
}

function hashSnapshotRangeSync(
  filePath: string,
  fileIdentity: TranscriptFileIdentity,
  snapshotSize: number,
  lastUpdated: string,
): string {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    if (
      !matchesSnapshotStats(
        fs.fstatSync(fd),
        fileIdentity.dev,
        fileIdentity.ino,
        snapshotSize,
        lastUpdated,
      )
    ) {
      return '';
    }
    const hash = crypto.createHash('sha256');
    const buf = Buffer.allocUnsafe(
      Math.min(PREFIX_HASH_CHUNK_BYTES, snapshotSize),
    );
    let remaining = snapshotSize;
    let offset = 0;
    while (remaining > 0) {
      const n = fs.readSync(
        fd,
        buf,
        0,
        Math.min(buf.length, remaining),
        offset,
      );
      if (n <= 0) return '';
      hash.update(buf.subarray(0, n));
      offset += n;
      remaining -= n;
    }
    return matchesSnapshotStats(
      fs.fstatSync(fd),
      fileIdentity.dev,
      fileIdentity.ino,
      snapshotSize,
      lastUpdated,
    )
      ? hash.digest('hex')
      : '';
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

export interface TranscriptFileIdentity {
  dev: number;
  ino: number;
}

export interface PrefixSha256Holder {
  prefixSha256: string;
  prefixSha256Promise?: Promise<string>;
}

function isFileMissingError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

const BACKGROUND_SHA256_WORKER_SOURCE = `'use strict';
(() => {
  const fs = require('node:fs');
  const crypto = require('node:crypto');
  const { parentPort, workerData } = require('node:worker_threads');

  const { filePath, dev, ino, snapshotSize, lastUpdated, chunkBytes } = workerData;
  const matchesSnapshot = ${matchesSnapshotStats.toString()};

  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    if (!matchesSnapshot(fs.fstatSync(fd), dev, ino, snapshotSize, lastUpdated)) {
      parentPort.postMessage('');
      return;
    }
    const hash = crypto.createHash('sha256');
    const buf = Buffer.allocUnsafe(chunkBytes);
    let remaining = snapshotSize;
    let offset = 0;
    while (remaining > 0) {
      const toRead = Math.min(buf.length, remaining);
      const n = fs.readSync(fd, buf, 0, toRead, offset);
      if (n <= 0) {
        parentPort.postMessage('');
        return;
      }
      hash.update(buf.subarray(0, n));
      offset += n;
      remaining -= n;
    }
    if (!matchesSnapshot(fs.fstatSync(fd), dev, ino, snapshotSize, lastUpdated)) {
      parentPort.postMessage('');
      return;
    }
    parentPort.postMessage(hash.digest('hex'));
  } catch {
    parentPort.postMessage('');
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
})();
`;

export function startBackgroundPrefixSha256(
  filePath: string,
  fileIdentity: TranscriptFileIdentity,
  snapshotSize: number,
  lastUpdated: string,
  verifySnapshot: () => Promise<boolean>,
  afterChunk?: (bytes: number) => Promise<void>,
  cancelSignal?: AbortSignal,
): Promise<string> {
  if (snapshotSize <= 0 || cancelSignal?.aborted) return Promise.resolve('');
  const forcedOutcome = backgroundPrefixSha256OutcomeForTest;
  if (forcedOutcome !== undefined) {
    return Promise.resolve(
      forcedOutcome.length === PREFIX_SHA256_HEX_LENGTH ? forcedOutcome : '',
    );
  }
  if (snapshotSize < BACKGROUND_WORKER_MIN_BYTES) {
    return Promise.resolve(
      hashSnapshotRangeSync(filePath, fileIdentity, snapshotSize, lastUpdated),
    );
  }
  try {
    const worker = new Worker(BACKGROUND_SHA256_WORKER_SOURCE, {
      eval: true,
      execArgv: [],
      workerData: {
        filePath,
        dev: fileIdentity.dev,
        ino: fileIdentity.ino,
        snapshotSize,
        lastUpdated,
        chunkBytes: PREFIX_HASH_CHUNK_BYTES,
      },
    });
    const promise = new Promise<string>((resolve) => {
      let settled = false;
      const done = (hex: string) => {
        if (settled) return;
        settled = true;
        cancelSignal?.removeEventListener('abort', onCancel);
        backgroundWorkerByPromise.delete(promise);
        activeBackgroundSha256Promises.delete(promise);
        const valid = hex.length === PREFIX_SHA256_HEX_LENGTH ? hex : '';
        if (valid.length === 0) {
          void worker.terminate();
        }
        resolve(valid);
      };
      const onCancel = () => {
        done('');
      };
      cancelSignal?.addEventListener('abort', onCancel, { once: true });
      worker.once('message', (msg: unknown) => {
        done(typeof msg === 'string' ? msg : '');
      });
      worker.once('error', () => done(''));
      worker.once('exit', () => done(''));
      // Unref AFTER registering the first `message` listener; Node 22+ re-refs
      // the underlying MessagePort when a `message` listener is attached.
      worker.unref();
    });
    backgroundWorkerByPromise.set(promise, { worker, waiters: 0 });
    activeBackgroundSha256Promises.add(promise);
    return promise;
  } catch {
    return hashDeltaPrefixSha256(
      filePath,
      0,
      snapshotSize,
      crypto.createHash('sha256'),
      verifySnapshot,
      afterChunk,
      cancelSignal,
    );
  }
}

export function hashDeltaPrefixSha256(
  filePath: string,
  startOffset: number,
  snapshotSize: number,
  hash: crypto.Hash,
  verifySnapshot: () => Promise<boolean>,
  afterChunk?: (bytes: number) => Promise<void>,
  cancelSignal?: AbortSignal,
): Promise<string> {
  const promise = (async () => {
    if (cancelSignal?.aborted) return '';
    if (snapshotSize <= startOffset) {
      return hash.digest('hex');
    }
    let stream: fs.ReadStream | undefined;
    const onCancel = () => stream?.destroy();
    cancelSignal?.addEventListener('abort', onCancel, { once: true });
    try {
      if (deltaHashBeforeReadHookForTest) {
        await deltaHashBeforeReadHookForTest();
      }
      // Because the Rust pruner and delta hasher are two separate reads, any
      // concurrent growth or mtime change cannot rule out an equal-length rewrite
      // + append on [startOffset, snapshotSize); fail closed unless the exact
      // snapshot signature still holds both before and after reading.
      if (!(await verifySnapshot()) || cancelSignal?.aborted) return '';
      let bytesHashed = 0;
      stream = fs.createReadStream(filePath, {
        start: startOffset,
        end: snapshotSize - 1,
        highWaterMark: PREFIX_HASH_CHUNK_BYTES,
      });
      for await (const chunk of stream) {
        if (cancelSignal?.aborted) return '';
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (buffer.length > 0) {
          hash.update(buffer);
          bytesHashed += buffer.length;
        }
        if (afterChunk) await afterChunk(buffer.length);
      }
      if (cancelSignal?.aborted || bytesHashed !== snapshotSize - startOffset) {
        return '';
      }
      return (await verifySnapshot()) ? hash.digest('hex') : '';
    } catch {
      return '';
    } finally {
      cancelSignal?.removeEventListener('abort', onCancel);
      stream?.destroy();
    }
  })();
  activeBackgroundSha256Promises.add(promise);
  void promise.finally(() => {
    activeBackgroundSha256Promises.delete(promise);
  });
  return promise;
}

export function attachBackgroundPrefixSha256(
  state: PrefixSha256Holder,
  promise: Promise<string> | undefined,
): void {
  if (!promise) return;
  state.prefixSha256Promise = promise;
  void promise.then((hex) => {
    state.prefixSha256 = hex;
    state.prefixSha256Promise = undefined;
  });
}

export async function resolveIncrementalPrefixSha256(
  state: PrefixSha256Holder | undefined,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  if (!state) return '';
  if (state.prefixSha256.length === PREFIX_SHA256_HEX_LENGTH) {
    return state.prefixSha256;
  }
  const pending = state.prefixSha256Promise;
  if (!pending) return '';
  const tracked = backgroundWorkerByPromise.get(pending);
  if (tracked) {
    if (tracked.waiters === 0) tracked.worker.ref();
    tracked.waiters += 1;
  }
  let resolved: string;
  try {
    resolved = await new Promise<string>((resolve, reject) => {
      if (!signal) {
        pending.then(resolve, () => resolve(''));
        return;
      }
      const onAbort = () => reject(signal.reason);
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      pending.then(
        (hex) => {
          signal.removeEventListener('abort', onAbort);
          resolve(hex);
        },
        () => {
          signal.removeEventListener('abort', onAbort);
          resolve('');
        },
      );
    });
  } finally {
    if (tracked) {
      tracked.waiters -= 1;
      if (tracked.waiters === 0) tracked.worker.unref();
    }
  }
  state.prefixSha256 = resolved;
  state.prefixSha256Promise = undefined;
  return resolved;
}

export async function verifyByteIsNewline(
  filePath: string,
  offset: number,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  if (offset < 0) return false;
  let handle: fsp.FileHandle;
  try {
    handle = await fsp.open(filePath, 'r');
  } catch (error) {
    if (isFileMissingError(error)) return false;
    throw error;
  }
  try {
    signal?.throwIfAborted();
    const buffer = Buffer.allocUnsafe(1);
    const { bytesRead } = await handle.read(buffer, 0, 1, offset);
    return bytesRead === 1 && buffer[0] === 0x0a;
  } finally {
    await handle.close();
  }
}

export async function verifyPrefixSha256(
  filePath: string,
  prefixSize: number,
  expectedSha256: string,
  signal?: AbortSignal,
  afterChunk?: (bytes: number, signal?: AbortSignal) => Promise<void>,
): Promise<crypto.Hash | undefined> {
  signal?.throwIfAborted();
  if (prefixSize <= 0 || expectedSha256.length !== PREFIX_SHA256_HEX_LENGTH) {
    return undefined;
  }
  const hash = crypto.createHash('sha256');
  let bytesHashed = 0;
  let lastByte = -1;
  const stream = fs.createReadStream(filePath, {
    start: 0,
    end: prefixSize - 1,
    highWaterMark: PREFIX_HASH_CHUNK_BYTES,
  });
  const onAbort = () => {
    stream.destroy(
      signal?.reason instanceof Error
        ? signal.reason
        : new DOMException('Aborted', 'AbortError'),
    );
  };
  if (signal) {
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  }
  try {
    for await (const chunk of stream) {
      signal?.throwIfAborted();
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (buffer.length > 0) {
        hash.update(buffer);
        bytesHashed += buffer.length;
        lastByte = buffer[buffer.length - 1]!;
      }
      if (afterChunk) await afterChunk(buffer.length, signal);
    }
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    if (isFileMissingError(error)) return undefined;
    throw error;
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    stream.destroy();
  }
  if (bytesHashed !== prefixSize || lastByte !== 0x0a) {
    return undefined;
  }
  if (hash.copy().digest('hex') !== expectedSha256) {
    return undefined;
  }
  return hash;
}

export async function updateHashFromRange(
  filePath: string,
  startOffset: number,
  endExclusive: number,
  hash: crypto.Hash,
  signal?: AbortSignal,
  afterChunk?: (bytes: number, signal?: AbortSignal) => Promise<void>,
): Promise<boolean> {
  signal?.throwIfAborted();
  if (endExclusive <= startOffset) return true;
  const expectedLength = endExclusive - startOffset;
  let bytesHashed = 0;
  const stream = fs.createReadStream(filePath, {
    start: startOffset,
    end: endExclusive - 1,
    highWaterMark: PREFIX_HASH_CHUNK_BYTES,
  });
  const onAbort = () => {
    stream.destroy(
      signal?.reason instanceof Error
        ? signal.reason
        : new DOMException('Aborted', 'AbortError'),
    );
  };
  if (signal) {
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  }
  try {
    for await (const chunk of stream) {
      signal?.throwIfAborted();
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (buffer.length > 0) {
        hash.update(buffer);
        bytesHashed += buffer.length;
      }
      if (afterChunk) await afterChunk(buffer.length, signal);
    }
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    if (isFileMissingError(error)) return false;
    throw error;
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    stream.destroy();
  }
  return bytesHashed === expectedLength;
}

export interface RustTranscriptIndexPassResult {
  bytesRead: number;
  endsWithNewline: boolean;
  backgroundSha256Promise: Promise<string>;
}

export async function tryRunRustTranscriptIndexPass(params: {
  filePath: string;
  fileIdentity: TranscriptFileIdentity;
  scanStartOffset: number;
  snapshotSize: number;
  lastUpdated: string;
  maxLineBytes: number;
  prefixHash?: crypto.Hash;
  signal?: AbortSignal;
  verifySnapshot: () => Promise<boolean>;
  afterUnit: (bytes: number, signal?: AbortSignal) => Promise<void>;
  afterHashChunk: (bytes: number) => Promise<void>;
  onLine: (text: string, offset: number, length: number) => void;
}): Promise<RustTranscriptIndexPassResult | undefined> {
  const expectedDeltaBytes = params.snapshotSize - params.scanStartOffset;
  if (
    expectedDeltaBytes <= 0 ||
    expectedDeltaBytes < getRustTranscriptIndexMinBytes() ||
    isRustTranscriptIndexDisabled() ||
    !hasPruneTranscriptHelper()
  ) {
    return undefined;
  }
  const shaCancel = new AbortController();
  const candidateShaPromise = params.prefixHash
    ? hashDeltaPrefixSha256(
        params.filePath,
        params.scanStartOffset,
        params.snapshotSize,
        params.prefixHash.copy(),
        params.verifySnapshot,
        params.afterHashChunk,
        shaCancel.signal,
      )
    : startBackgroundPrefixSha256(
        params.filePath,
        params.fileIdentity,
        params.snapshotSize,
        params.lastUpdated,
        params.verifySnapshot,
        params.afterHashChunk,
        shaCancel.signal,
      );
  try {
    const rustMeta = await forEachPrunedTranscriptLine(
      params.filePath,
      {
        startOffset: params.scanStartOffset,
        endOffset: params.snapshotSize,
        maxLineBytes: params.maxLineBytes,
        signal: params.signal,
      },
      async (text, offset, length) => {
        params.onLine(text.trim(), offset, length);
        await params.afterUnit(length, params.signal);
      },
    );
    if (!rustMeta || rustMeta.bytesRead !== expectedDeltaBytes) {
      shaCancel.abort();
      debugLogger.debug(
        `rust transcript index fallback file=${params.filePath} expectedDelta=${expectedDeltaBytes} actualBytes=${rustMeta?.bytesRead ?? -1}`,
      );
      return undefined;
    }
    debugLogger.debug(
      `rust transcript index engaged file=${params.filePath} startOffset=${params.scanStartOffset} bytesRead=${rustMeta.bytesRead}`,
    );
    return {
      bytesRead: rustMeta.bytesRead,
      endsWithNewline: rustMeta.endsWithNewline,
      backgroundSha256Promise: candidateShaPromise,
    };
  } catch (error) {
    shaCancel.abort();
    throw error;
  }
}
