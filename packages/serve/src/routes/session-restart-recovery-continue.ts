/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import {
  SESSION_TRANSCRIPT_DEFAULT_LIMIT,
  SessionTranscriptPageTooLargeError,
  SessionTranscriptTooLargeError,
} from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import type { DaemonLogger } from '../daemon-logger.js';
import { runWithConcurrency } from '../concurrency.js';
import { isOversizedReplayRejection } from './session-restart-recovery-continue-error.js';

export const RESTART_RECOVERY_CONTINUE_CONCURRENCY = 3;

const DEFAULT_MAX_FAILURE_CACHE_ENTRIES = 256;

export interface RecoveryTranscriptFingerprint {
  readonly filePath: string;
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
}

export interface PermanentRecoveryTranscriptFailure {
  readonly code?: number;
  readonly errorKind: 'transcript_too_large' | 'transcript_page_too_large';
}

interface CachedPermanentFailureEntry {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly failure: PermanentRecoveryTranscriptFailure;
}

/**
 * Classifies transcript load errors that are structural for the current file
 * snapshot and cannot clear until the file itself changes (for example after
 * compaction). Transient heap-pressure rejections (`retryable === true`),
 * unexhausted replay-cap rejections, and unrelated errors return `undefined`.
 */
export function isPermanentRecoveryTranscriptFailure(
  error: unknown,
  options?: { boundedPageExhausted?: boolean },
): PermanentRecoveryTranscriptFailure | undefined {
  if (error instanceof SessionTranscriptTooLargeError) {
    if (error.retryable === true || error.dimension === 'replay') {
      return undefined;
    }
    return { errorKind: 'transcript_too_large' };
  }
  if (error instanceof SessionTranscriptPageTooLargeError) {
    return { errorKind: 'transcript_page_too_large' };
  }
  if (typeof error !== 'object' || error === null) return undefined;
  const rpc = error as { code?: unknown; data?: unknown };
  if (typeof rpc.data !== 'object' || rpc.data === null) return undefined;
  const data = rpc.data as {
    errorKind?: unknown;
    dimension?: unknown;
    reason?: unknown;
    retryable?: unknown;
  };
  if (data.retryable === true) return undefined;
  if (
    rpc.code === -32011 &&
    data.errorKind === 'transcript_too_large' &&
    data.dimension !== 'replay'
  ) {
    return { code: -32011, errorKind: 'transcript_too_large' };
  }
  if (
    rpc.code === -32012 &&
    data.errorKind === 'transcript_page_too_large' &&
    (data.reason === undefined || options?.boundedPageExhausted === true)
  ) {
    return { code: -32012, errorKind: 'transcript_page_too_large' };
  }
  return undefined;
}

export async function readRecoveryTranscriptFingerprint(
  filePath: string,
): Promise<RecoveryTranscriptFingerprint | undefined> {
  try {
    const st = await fsp.lstat(filePath);
    if (!st.isFile()) return undefined;
    return {
      filePath,
      dev: st.dev,
      ino: st.ino,
      size: st.size,
      mtimeMs: st.mtimeMs,
    };
  } catch {
    return undefined;
  }
}

function makeFailureCacheKey(filePath: string, sessionId: string): string {
  return `${filePath}\0${sessionId}`;
}

export class RecoveryContinuePermanentFailureCache {
  private readonly entries = new Map<string, CachedPermanentFailureEntry>();
  private readonly maxEntries: number;

  constructor(maxEntries = DEFAULT_MAX_FAILURE_CACHE_ENTRIES) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  get size(): number {
    return this.entries.size;
  }

  lookup(
    sessionId: string,
    fingerprint: RecoveryTranscriptFingerprint,
  ): PermanentRecoveryTranscriptFailure | undefined {
    const key = makeFailureCacheKey(fingerprint.filePath, sessionId);
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (
      entry.dev !== fingerprint.dev ||
      entry.ino !== fingerprint.ino ||
      entry.size !== fingerprint.size ||
      entry.mtimeMs !== fingerprint.mtimeMs
    ) {
      this.entries.delete(key);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.failure;
  }

  record(
    sessionId: string,
    fingerprint: RecoveryTranscriptFingerprint,
    failure: PermanentRecoveryTranscriptFailure,
  ): void {
    const key = makeFailureCacheKey(fingerprint.filePath, sessionId);
    this.entries.delete(key);
    this.entries.set(key, {
      dev: fingerprint.dev,
      ino: fingerprint.ino,
      size: fingerprint.size,
      mtimeMs: fingerprint.mtimeMs,
      failure,
    });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  delete(filePath: string, sessionId: string): void {
    this.entries.delete(makeFailureCacheKey(filePath, sessionId));
  }

  clear(): void {
    this.entries.clear();
  }
}

/**
 * Executes a recovery-continue batch with bounded concurrency while preserving
 * exact input order in the returned array and serializing duplicate entries for
 * the same canonical session id so they do not race into `restore_in_progress`.
 */
export async function runRestartRecoveryContinueBatch<
  TItem extends { sessionId: string },
  TResult,
>(
  items: readonly TItem[],
  worker: (item: TItem, index: number) => Promise<TResult>,
  options?: {
    concurrency?: number;
    signal?: AbortSignal;
  },
): Promise<TResult[] | undefined> {
  const signal = options?.signal;
  if (signal?.aborted) return undefined;
  const concurrency = Math.max(
    1,
    options?.concurrency ?? RESTART_RECOVERY_CONTINUE_CONCURRENCY,
  );
  const results = new Array<TResult>(items.length);
  const sessionTails = new Map<string, Promise<void>>();

  try {
    await runWithConcurrency(
      items,
      concurrency,
      async (item, index) => {
        if (signal?.aborted) return;
        const sessionKey = item.sessionId.toLowerCase();
        const prev = sessionTails.get(sessionKey);
        let release!: () => void;
        const done = new Promise<void>((resolve) => {
          release = resolve;
        });
        sessionTails.set(sessionKey, done);
        try {
          if (prev) {
            await prev;
          }
          if (signal?.aborted) return;
          results[index] = await worker(item, index);
        } finally {
          if (sessionTails.get(sessionKey) === done) {
            sessionTails.delete(sessionKey);
          }
          release();
        }
      },
      { signal },
    );
  } catch (error) {
    if (signal?.aborted) return undefined;
    throw error;
  }

  if (signal?.aborted) return undefined;
  return results;
}

export type ColdRecoveryRestoreOutcome<TSession> =
  | { kind: 'restored'; session: TSession }
  | { kind: 'cancelled' }
  | {
      kind: 'short_circuited';
      failure: PermanentRecoveryTranscriptFailure;
      snapshotSize: number;
    };

/**
 * Wraps the cold-restore unpaged -> bounded-page flow with the file-fingerprint
 * permanent-failure circuit breaker. The fingerprint is captured BEFORE calling
 * `restoreFor` so a concurrent file compaction during a failing load can never
 * poison the freshly compacted snapshot.
 */
export async function restoreColdSessionForRecoveryContinue<TSession>(params: {
  sessionId: string;
  activeChatsDir: string;
  route: string;
  workspaceId: string;
  daemonLog?: DaemonLogger;
  failureCache: RecoveryContinuePermanentFailureCache;
  isCancelled: () => boolean;
  restoreFor: (
    historyPageSize: number | undefined,
  ) => Promise<{ kind: 'restored'; session: TSession } | { kind: 'cancelled' }>;
}): Promise<ColdRecoveryRestoreOutcome<TSession>> {
  const {
    sessionId,
    activeChatsDir,
    route,
    workspaceId,
    daemonLog,
    failureCache,
    isCancelled,
    restoreFor,
  } = params;
  const transcriptPath = path.join(activeChatsDir, `${sessionId}.jsonl`);

  const preAttemptFingerprint =
    await readRecoveryTranscriptFingerprint(transcriptPath);
  if (!preAttemptFingerprint) {
    failureCache.delete(transcriptPath, sessionId);
  } else {
    const cached = failureCache.lookup(sessionId, preAttemptFingerprint);
    if (cached) {
      daemonLog?.info(
        'restart recovery continue short-circuited cached permanent transcript failure',
        {
          route,
          workspaceId,
          sessionId,
          ...(cached.code !== undefined ? { code: cached.code } : {}),
          errorKind: cached.errorKind,
          snapshotSize: preAttemptFingerprint.size,
        },
      );
      return {
        kind: 'short_circuited',
        failure: cached,
        snapshotSize: preAttemptFingerprint.size,
      };
    }
  }

  let boundedPageExhausted = false;
  try {
    const outcome = await restoreFor(undefined).catch((error: unknown) => {
      if (!isOversizedReplayRejection(error)) throw error;
      if (isCancelled()) return { kind: 'cancelled' as const };
      daemonLog?.info('restart recovery retrying with a bounded page', {
        route,
        workspaceId,
        sessionId,
        historyPageSize: SESSION_TRANSCRIPT_DEFAULT_LIMIT,
      });
      boundedPageExhausted = true;
      return restoreFor(SESSION_TRANSCRIPT_DEFAULT_LIMIT);
    });
    if (outcome.kind === 'restored') {
      failureCache.delete(transcriptPath, sessionId);
    }
    return outcome;
  } catch (error) {
    const permanent = isPermanentRecoveryTranscriptFailure(error, {
      boundedPageExhausted,
    });
    if (permanent && preAttemptFingerprint) {
      failureCache.record(sessionId, preAttemptFingerprint, permanent);
    }
    throw error;
  }
}
