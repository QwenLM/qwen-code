/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { constants as fsConstants, type Stats } from 'node:fs';
import {
  lstat as lstatAsync,
  open as openAsync,
  type FileHandle,
} from 'node:fs/promises';
import {
  isPromptLedgerTerminalRecord,
  readPromptLedgerRecordsAsync,
  type PromptLedgerRecord,
  type PromptLedgerTerminalRecord,
} from '@qwen-code/acp-bridge/promptLedger';
import type { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { parseLineTolerantWithIntegrity } from '@qwen-code/qwen-code-core/utils/jsonl-utils.js';

const LEDGER_TAIL_BYTES = 64 * 1024;
const RECOVERY_SOURCE_TAIL_BYTES = 64 * 1024;
const RECOVERY_SCAN_CONCURRENCY = 16;
const TERMINAL_CODE_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
const LIFECYCLE_INTERRUPTION_CODES = new Set([
  'daemon_shutdown',
  'daemon_lost',
  'channel_closed',
]);

export const DEFAULT_RESTART_RECOVERY_WINDOW_MS = 24 * 60 * 60 * 1000;
export const MAX_RESTART_RECOVERY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_RESTART_RECOVERY_ITEMS = 200;

export interface RestartRecoveryItem {
  sessionId: string;
  /** ISO timestamp of the newest ledger record in the scan tail. */
  lastActivityAt: string;
  /**
   * `in_flight` for a crash before the terminal was persisted, otherwise the
   * terminal's `code` (`daemon_shutdown`, `daemon_lost`, ...), or
   * `interrupted` when the terminal carries no code.
   */
  interruption: string;
}

export interface RestartRecoveryScanResult {
  items: RestartRecoveryItem[];
  truncated: boolean;
}

export type RestartRecoveryState =
  | {
      kind: 'interrupted';
      interruption: string;
      lastActivityAt: string;
    }
  | { kind: 'settled' }
  | { kind: 'missing' };

export interface ScanRestartRecoveriesInput {
  sessionService: Pick<SessionService, 'getPromptLedgerPath'>;
  sessionIds: readonly string[];
  /** Only entries at or after this timestamp are returned. */
  sinceMs: number;
  /** Maximum returned items; callers may enumerate before their own filtering. */
  limit?: number;
  /** Optional signal to cancel an in-progress recovery scan. */
  signal?: AbortSignal;
  /**
   * Optional memory-only live check. A session with an active or queued prompt
   * is running now, not interrupted by a restart, so it is omitted.
   */
  isSessionLiveActive?: (sessionId: string) => boolean;
}

async function readRangeAsync(
  handle: FileHandle,
  buffer: Buffer,
  length: number,
  position: number,
  signal?: AbortSignal,
): Promise<number> {
  let totalRead = 0;
  while (totalRead < length) {
    signal?.throwIfAborted();
    const { bytesRead } = await handle.read(
      buffer,
      totalRead,
      length - totalRead,
      position + totalRead,
    );
    if (bytesRead === 0) break;
    totalRead += bytesRead;
  }
  signal?.throwIfAborted();
  return totalRead;
}

/**
 * Verifies asynchronously that the trailing window of a transcript has intact
 * JSONL records so source-type classification fails closed on torn tails
 * without blocking the event loop or following symlinks / blocking on FIFOs.
 */
export async function hasIntactRecoverySourceTail(
  filePath: string,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  let handle: FileHandle | undefined;
  try {
    let preOpenStat: Stats | undefined;
    if (fsConstants.O_NOFOLLOW !== undefined) {
      handle = await openAsync(
        filePath,
        fsConstants.O_RDONLY |
          fsConstants.O_NOFOLLOW |
          (fsConstants.O_NONBLOCK ?? 0),
      );
    } else {
      preOpenStat = await lstatAsync(filePath);
      if (preOpenStat.isSymbolicLink() || !preOpenStat.isFile()) return false;
      handle = await openAsync(filePath, fsConstants.O_RDONLY);
    }
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      (preOpenStat !== undefined &&
        (stat.dev !== preOpenStat.dev || stat.ino !== preOpenStat.ino))
    ) {
      return false;
    }
    const size = stat.size;
    const readStart = Math.max(0, size - RECOVERY_SOURCE_TAIL_BYTES);
    const buffer = Buffer.alloc(Math.min(size, RECOVERY_SOURCE_TAIL_BYTES));
    const bytesRead = await readRangeAsync(
      handle,
      buffer,
      buffer.length,
      readStart,
      signal,
    );
    const lines = buffer.toString('utf8', 0, bytesRead).split('\n');
    let continuation = false;
    if (readStart > 0) {
      const peek = Buffer.alloc(1);
      await readRangeAsync(handle, peek, 1, readStart - 1, signal);
      if (peek[0] !== 0x0a) {
        lines.shift();
        continuation = true;
      }
    }
    let sawRecord = false;
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      if (!parseLineTolerantWithIntegrity(trimmed, filePath).complete) {
        return false;
      }
      sawRecord = true;
    }
    if (continuation && !sawRecord) {
      // Find the clipped record's boundary using at most one earlier window.
      const prefixLength = Math.min(readStart, RECOVERY_SOURCE_TAIL_BYTES);
      const prefixStart = readStart - prefixLength;
      const prefixBuffer = Buffer.alloc(prefixLength);
      const prefixRead = await readRangeAsync(
        handle,
        prefixBuffer,
        prefixLength,
        prefixStart,
        signal,
      );
      const prefixSlice = prefixBuffer.subarray(0, prefixRead);
      const boundary = prefixSlice.lastIndexOf(0x0a);
      if (boundary < 0 && prefixStart > 0) return false;
      return parseLineTolerantWithIntegrity(
        Buffer.concat([prefixSlice, buffer.subarray(0, bytesRead)])
          .toString('utf8', boundary + 1)
          .trim(),
        filePath,
      ).complete;
    }
    return true;
  } catch {
    signal?.throwIfAborted();
    return false;
  } finally {
    await handle?.close().catch(() => {
      // Closing a read-only descriptor must not replace the source verdict.
    });
  }
}

/**
 * Classifies one session from the latest record of each prompt in its ledger.
 *
 * A session with any prompt still `in_flight` is interrupted even when another
 * prompt's terminal was appended later. Otherwise the newest terminal decides.
 * `settled` covers a completed, cancelled, or unrelated errored turn and any
 * record older than `sinceMs`. `missing` means there is no readable evidence;
 * the caller must not guess an outcome from it.
 */
export async function readRestartRecoveryState(
  ledgerPath: string,
  sinceMs?: number,
  signal?: AbortSignal,
): Promise<RestartRecoveryState> {
  signal?.throwIfAborted();
  let records: PromptLedgerRecord[];
  try {
    records = await readPromptLedgerRecordsAsync(ledgerPath, {
      tailBytes: LEDGER_TAIL_BYTES,
      ...(signal ? { signal } : {}),
    });
  } catch {
    signal?.throwIfAborted();
    return { kind: 'missing' };
  }
  let newestInFlight: PromptLedgerRecord | undefined;
  let newestTerminal: PromptLedgerTerminalRecord | undefined;
  let newestAt = -Infinity;
  const seenPromptIds = new Set<string>();
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index]!;
    if (seenPromptIds.has(record.promptId)) continue;
    seenPromptIds.add(record.promptId);
    // `at` is only checked for finiteness by the ledger reader; a value
    // outside the Date range cannot produce an ISO timestamp.
    if (!Number.isFinite(record.at) || Math.abs(record.at) > 8.64e15) {
      continue;
    }
    newestAt = Math.max(newestAt, record.at);
    if (!isPromptLedgerTerminalRecord(record)) {
      newestInFlight ??= record;
    } else {
      newestTerminal ??= record;
    }
  }

  if (newestAt === -Infinity) return { kind: 'missing' };
  if (sinceMs !== undefined && newestAt < sinceMs) return { kind: 'settled' };

  if (newestInFlight !== undefined) {
    return {
      kind: 'interrupted',
      interruption: 'in_flight',
      lastActivityAt: new Date(newestAt).toISOString(),
    };
  }
  if (newestTerminal === undefined) return { kind: 'missing' };

  const code = newestTerminal.code;
  const interruptedByLifecycle =
    newestTerminal.terminal === 'error' &&
    typeof code === 'string' &&
    LIFECYCLE_INTERRUPTION_CODES.has(code);
  if (newestTerminal.terminal !== 'interrupted' && !interruptedByLifecycle) {
    return { kind: 'settled' };
  }
  return {
    kind: 'interrupted',
    interruption:
      typeof code === 'string' && TERMINAL_CODE_PATTERN.test(code)
        ? code
        : 'interrupted',
    lastActivityAt: new Date(newestAt).toISOString(),
  };
}

/**
 * Lists sessions with a prompt whose latest ledger record did not settle.
 *
 * Reads only the bounded tail of each prompt ledger asynchronously with
 * bounded concurrency so large workspaces do not stall the event loop. The
 * ledger is written at admission and at every terminal, so reducing it by
 * prompt id tells a crash (`in_flight`), an interrupted turn, or a settled
 * turn apart. Sessions with no readable evidence (or unsafe non-regular paths)
 * are skipped rather than guessed.
 */
export async function scanRestartRecoveries({
  sessionService,
  sessionIds,
  sinceMs,
  limit = MAX_RESTART_RECOVERY_ITEMS,
  signal,
  isSessionLiveActive,
}: ScanRestartRecoveriesInput): Promise<RestartRecoveryScanResult> {
  signal?.throwIfAborted();
  const matched: Array<{ index: number; item: RestartRecoveryItem }> = [];
  let nextIndex = 0;
  const workerCount = Math.min(RECOVERY_SCAN_CONCURRENCY, sessionIds.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < sessionIds.length) {
        signal?.throwIfAborted();
        const index = nextIndex++;
        const sessionId = sessionIds[index]!;
        const ledgerPath = sessionService.getPromptLedgerPath(sessionId);
        let mtimeMs: number;
        try {
          const stat = await lstatAsync(ledgerPath);
          if (!stat.isFile()) continue;
          mtimeMs = stat.mtimeMs;
        } catch {
          signal?.throwIfAborted();
          continue;
        }
        // The ledger is append-only, so its mtime bounds every record in it.
        if (mtimeMs < sinceMs) continue;

        const state = await readRestartRecoveryState(
          ledgerPath,
          sinceMs,
          signal,
        );
        if (state.kind !== 'interrupted') continue;
        if (isSessionLiveActive?.(sessionId)) continue;

        matched.push({
          index,
          item: {
            sessionId,
            lastActivityAt: state.lastActivityAt,
            interruption: state.interruption,
          },
        });
      }
    }),
  );
  signal?.throwIfAborted();

  matched.sort(
    (left, right) =>
      Date.parse(right.item.lastActivityAt) -
        Date.parse(left.item.lastActivityAt) || left.index - right.index,
  );
  const truncated = matched.length > limit;
  const items = (truncated ? matched.slice(0, limit) : matched).map(
    (entry) => entry.item,
  );
  return { items, truncated };
}
