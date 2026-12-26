/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { FileHandle } from 'node:fs/promises';
import { LIFECYCLE_INTERRUPTION_CODES } from './prompt-interruption.js';
import {
  isPromptLedgerAutoContinueAttemptRecord,
  isPromptLedgerAwaitingUserInputRecord,
  isPromptLedgerRecord,
  isPromptLedgerRecoveryDismissedRecord,
  isPromptLedgerTerminalRecord,
  readPromptLedgerEntriesAsync,
  type PromptLedgerEntry,
  type PromptLedgerRecord,
  type PromptLedgerTerminalRecord,
} from '@qwen-code/acp-bridge/promptLedger';
import { parseLineTolerantWithIntegrity } from '@qwen-code/qwen-code-core/utils/jsonl-utils.js';
import {
  openNoFollow,
  readRangeAsync,
} from '@qwen-code/qwen-code-core/utils/no-follow-open.js';

const LEDGER_TAIL_BYTES = 64 * 1024;
const MAX_MOVE_LEDGER_BYTES = 16 * 1024 * 1024;
const RECOVERY_SOURCE_TAIL_BYTES = 64 * 1024;
const TERMINAL_CODE_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;

function isTimestampInDateRange(at: number): boolean {
  return Number.isFinite(at) && Math.abs(at) <= 8.64e15;
}

export const DEFAULT_RESTART_RECOVERY_WINDOW_MS = 24 * 60 * 60 * 1000;
export const MAX_RESTART_RECOVERY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_RESTART_RECOVERY_ITEMS = 200;
/**
 * Maximum number of consecutive unplanned crash auto-continuations permitted
 * on an unfinished turn. The 4th unplanned interruption trips the circuit
 * breaker and leaves the session for manual review.
 */
export const MAX_UNPLANNED_AUTO_CONTINUATIONS = 3;

const AUTO_CONTINUABLE_INTERRUPTIONS: ReadonlySet<string> = new Set([
  'daemon_shutdown',
  'in_flight',
  'daemon_lost',
  'channel_closed',
  'interrupted',
]);

export function isPlannedRestartInterruption(
  interruption: string | undefined,
): boolean {
  return interruption === 'daemon_shutdown';
}

export function isAutoContinuableInterruption(
  interruption: string | undefined,
): boolean {
  return (
    interruption !== undefined &&
    AUTO_CONTINUABLE_INTERRUPTIONS.has(interruption)
  );
}

function isUnplannedLossTerminal(record: PromptLedgerTerminalRecord): boolean {
  if (
    record.code === 'workspace_removed' ||
    record.code === 'trust_reconfigured'
  ) {
    return false;
  }
  if (record.terminal === 'interrupted') return true;
  return (
    record.terminal === 'error' &&
    (record.code === 'daemon_lost' || record.code === 'channel_closed')
  );
}

export interface RestartRecoveryItem {
  sessionId: string;
  /** ISO timestamp of the newest undismissed ledger record in the scan tail. */
  lastActivityAt: string;
  /**
   * `in_flight` for a crash before the terminal was persisted, otherwise the
   * terminal's `code` (`daemon_shutdown`, `daemon_lost`, ...), or
   * `interrupted` when the terminal carries no code.
   */
  interruption: string;
  /**
   * True when automatic continuation halted after hitting the crash-loop limit
   * (`MAX_UNPLANNED_AUTO_CONTINUATIONS`). Omitted for ordinary entries.
   */
  autoContinueCircuitBroken?: boolean;
  /**
   * Consecutive prior unplanned crash recoveries accumulated on this unfinished
   * turn when `autoContinueCircuitBroken` is true.
   */
  unplannedRecoveryCount?: number;
}

export type RestartRecoveryState =
  | {
      kind: 'interrupted';
      interruption: string;
      lastActivityAt: string;
    }
  | { kind: 'settled' }
  | { kind: 'missing' };

export interface RestartRecoveryDetails {
  state: RestartRecoveryState;
  interruptedPromptId?: string;
  knownPromptIds: ReadonlySet<string>;
  unplannedRecoveryCount: number;
  autoContinueCircuitBroken: boolean;
  autoContinueAlreadyAttempted: boolean;
  awaitingUserInput: boolean;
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
    handle = await openNoFollow(filePath, { nonBlocking: true });
    const stat = await handle.stat();
    if (!stat.isFile()) return false;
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
      // Find the clipped record's boundary using at most one earlier 64 KiB
      // window so recovery probing stays strictly bounded (pinned by
      // session-restart-recovery.test.ts).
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
 * A session with an active undismissed `in_flight` prompt is interrupted even
 * when an earlier prompt's terminal was appended later (a queued prompt behind
 * a completing predecessor). Conversely, an older dangling `in_flight` whose
 * admission preceded a later prompt that reached `terminal: 'completed'` is a
 * historical orphan from a past crash under single-session FIFO execution and
 * no longer holds the session interrupted.
 *
 * A `recovery_dismissed` watermark suppresses every `promptId` that appeared
 * before it (including any terminal appended for those same prompt ids by
 * later cold-load reconciliation, even when that admission has already aged
 * out of the tail); only brand-new prompt ids admitted after the watermark can
 * surface the session again.
 *
 * Otherwise the newest undismissed terminal decides. `settled` covers a
 * completed, cancelled, dismissed, or unrelated errored turn and any record
 * older than `sinceMs`. `missing` means there is no readable evidence; the
 * caller must not guess an outcome from it.
 */
export function evaluateRestartRecoveryEntries(
  entries: readonly PromptLedgerEntry[],
): RestartRecoveryDetails {
  let dismissedAtIndex = -1;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (
      isPromptLedgerRecoveryDismissedRecord(entry) &&
      isTimestampInDateRange(entry.at)
    ) {
      dismissedAtIndex = index;
      break;
    }
  }

  const dismissedPromptIds = new Set<string>();
  const postWatermarkInFlightPromptIds = new Set<string>();
  const firstInFlightIndex = new Map<string, number>();
  const knownPromptIds = new Set<string>();
  let supersededBeforeIndex = -1;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    if (!isPromptLedgerRecord(entry)) continue;
    knownPromptIds.add(entry.promptId);
    if (index < dismissedAtIndex) {
      dismissedPromptIds.add(entry.promptId);
    }
    if (!isPromptLedgerTerminalRecord(entry)) {
      if (index > dismissedAtIndex) {
        postWatermarkInFlightPromptIds.add(entry.promptId);
      }
      if (!firstInFlightIndex.has(entry.promptId)) {
        firstInFlightIndex.set(entry.promptId, index);
      }
    } else if (
      entry.terminal === 'completed' &&
      isTimestampInDateRange(entry.at)
    ) {
      const admittedIndex = firstInFlightIndex.get(entry.promptId);
      if (
        admittedIndex !== undefined &&
        admittedIndex > supersededBeforeIndex
      ) {
        supersededBeforeIndex = admittedIndex;
      }
    }
  }

  const unplannedRecoveredPromptIds = new Set<string>();
  const attemptedPromptIds = new Set<string>();
  const pendingAttemptedPromptIds = new Set<string>();
  const supersededAutoContinuedPromptIds = new Set<string>();
  const awaitingUserInputByPromptId = new Map<string, boolean>();
  const terminalAwaitingUserInputPromptIds = new Set<string>();
  let pendingUnplannedTerminalPromptId: string | undefined;

  for (let index = dismissedAtIndex + 1; index < entries.length; index += 1) {
    const entry = entries[index]!;
    if (isPromptLedgerAutoContinueAttemptRecord(entry)) {
      attemptedPromptIds.add(entry.promptId);
      pendingAttemptedPromptIds.add(entry.promptId);
      if (!isPlannedRestartInterruption(entry.cause)) {
        unplannedRecoveredPromptIds.add(entry.promptId);
      }
      continue;
    }
    if (isPromptLedgerAwaitingUserInputRecord(entry)) {
      awaitingUserInputByPromptId.set(entry.promptId, entry.pending);
      continue;
    }
    if (!isPromptLedgerRecord(entry)) continue;
    for (const attemptedPid of [...pendingAttemptedPromptIds]) {
      if (attemptedPid !== entry.promptId) {
        supersededAutoContinuedPromptIds.add(attemptedPid);
        pendingAttemptedPromptIds.delete(attemptedPid);
      }
    }
    if (!isPromptLedgerTerminalRecord(entry)) {
      if (
        pendingUnplannedTerminalPromptId !== undefined &&
        pendingUnplannedTerminalPromptId !== entry.promptId
      ) {
        unplannedRecoveredPromptIds.add(pendingUnplannedTerminalPromptId);
        pendingUnplannedTerminalPromptId = undefined;
      }
      continue;
    }
    if (entry.awaitingUserInput === true) {
      terminalAwaitingUserInputPromptIds.add(entry.promptId);
      awaitingUserInputByPromptId.set(entry.promptId, true);
    }
    if (isPlannedRestartInterruption(entry.code)) {
      unplannedRecoveredPromptIds.clear();
      pendingUnplannedTerminalPromptId = undefined;
    } else if (isUnplannedLossTerminal(entry)) {
      pendingUnplannedTerminalPromptId = entry.promptId;
    } else {
      unplannedRecoveredPromptIds.clear();
      pendingUnplannedTerminalPromptId = undefined;
    }
  }

  let newestInFlight: PromptLedgerRecord | undefined;
  let newestTerminal: PromptLedgerTerminalRecord | undefined;
  let newestAt = -Infinity;
  const seenPromptIds = new Set<string>();
  const activeInFlightPromptIds = new Set<string>();
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (!isPromptLedgerRecord(entry)) continue;
    if (seenPromptIds.has(entry.promptId)) continue;
    seenPromptIds.add(entry.promptId);
    if (dismissedPromptIds.has(entry.promptId)) continue;
    // `at` is only checked for finiteness by the ledger reader; a value
    // outside the Date range cannot produce an ISO timestamp.
    if (!isTimestampInDateRange(entry.at)) {
      continue;
    }
    const terminalRecord = isPromptLedgerTerminalRecord(entry);
    if (
      terminalRecord &&
      dismissedAtIndex >= 0 &&
      !postWatermarkInFlightPromptIds.has(entry.promptId)
    ) {
      // Cold-load reconciliation can append a terminal for a dismissed prompt
      // whose admission has already aged out of the tail; treat that terminal
      // as dismissed rather than resurrecting the session.
      continue;
    }
    newestAt = Math.max(newestAt, entry.at);
    if (!terminalRecord) {
      if (index < supersededBeforeIndex) continue;
      if (supersededAutoContinuedPromptIds.has(entry.promptId)) continue;
      activeInFlightPromptIds.add(entry.promptId);
      newestInFlight ??= entry;
    } else {
      newestTerminal ??= entry;
    }
  }

  const baseEmpty = (state: RestartRecoveryState): RestartRecoveryDetails => ({
    state,
    knownPromptIds,
    unplannedRecoveryCount: 0,
    autoContinueCircuitBroken: false,
    autoContinueAlreadyAttempted: false,
    awaitingUserInput: false,
  });

  if (newestAt === -Infinity) {
    return baseEmpty(
      dismissedAtIndex >= 0 ? { kind: 'settled' } : { kind: 'missing' },
    );
  }

  const isPromptAwaitingUserInput = (promptId: string): boolean =>
    terminalAwaitingUserInputPromptIds.has(promptId) ||
    awaitingUserInputByPromptId.get(promptId) === true;

  if (newestInFlight !== undefined) {
    const interruptedPromptId = newestInFlight.promptId;
    const unplannedRecoveryCount = unplannedRecoveredPromptIds.size;
    let awaitingUserInput = false;
    for (const activePromptId of activeInFlightPromptIds) {
      if (isPromptAwaitingUserInput(activePromptId)) {
        awaitingUserInput = true;
        break;
      }
    }
    return {
      state: {
        kind: 'interrupted',
        interruption: 'in_flight',
        lastActivityAt: new Date(newestAt).toISOString(),
      },
      interruptedPromptId,
      knownPromptIds,
      unplannedRecoveryCount,
      autoContinueCircuitBroken:
        unplannedRecoveryCount >= MAX_UNPLANNED_AUTO_CONTINUATIONS,
      autoContinueAlreadyAttempted: attemptedPromptIds.has(interruptedPromptId),
      awaitingUserInput,
    };
  }
  if (newestTerminal === undefined) {
    return baseEmpty(
      dismissedAtIndex >= 0 ? { kind: 'settled' } : { kind: 'missing' },
    );
  }

  const code = newestTerminal.code;
  const interruptedByLifecycle =
    newestTerminal.terminal === 'error' &&
    typeof code === 'string' &&
    (code === 'daemon_lost' || LIFECYCLE_INTERRUPTION_CODES.has(code));
  if (newestTerminal.terminal !== 'interrupted' && !interruptedByLifecycle) {
    return baseEmpty({ kind: 'settled' });
  }
  const interruption =
    typeof code === 'string' && TERMINAL_CODE_PATTERN.test(code)
      ? code
      : 'interrupted';
  const interruptedPromptId = newestTerminal.promptId;
  const unplannedRecoveryCount = isPlannedRestartInterruption(interruption)
    ? 0
    : unplannedRecoveredPromptIds.size;
  return {
    state: {
      kind: 'interrupted',
      interruption,
      lastActivityAt: new Date(newestAt).toISOString(),
    },
    interruptedPromptId,
    knownPromptIds,
    unplannedRecoveryCount,
    autoContinueCircuitBroken:
      !isPlannedRestartInterruption(interruption) &&
      isAutoContinuableInterruption(interruption) &&
      unplannedRecoveryCount >= MAX_UNPLANNED_AUTO_CONTINUATIONS,
    autoContinueAlreadyAttempted: attemptedPromptIds.has(interruptedPromptId),
    awaitingUserInput: isPromptAwaitingUserInput(interruptedPromptId),
  };
}

export async function readRestartRecoveryDetails(
  ledgerPath: string,
  signal?: AbortSignal,
  { requireReadable = false } = {},
): Promise<RestartRecoveryDetails> {
  signal?.throwIfAborted();
  let entries: PromptLedgerEntry[];
  try {
    entries = await readPromptLedgerEntriesAsync(ledgerPath, {
      // A move deletes the ledger. A partial or tolerant UI scan cannot authorize it.
      ...(requireReadable
        ? { strict: true, maxBytes: MAX_MOVE_LEDGER_BYTES }
        : { tailBytes: LEDGER_TAIL_BYTES }),
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    signal?.throwIfAborted();
    if (requireReadable) throw error;
    return {
      state: { kind: 'missing' },
      knownPromptIds: new Set(),
      unplannedRecoveryCount: 0,
      autoContinueCircuitBroken: false,
      autoContinueAlreadyAttempted: false,
      awaitingUserInput: false,
    };
  }
  if (
    requireReadable &&
    entries.some((entry) => !isTimestampInDateRange(entry.at))
  )
    throw new Error('Invalid prompt ledger timestamp.');
  return evaluateRestartRecoveryEntries(entries);
}

export async function readRestartRecoveryState(
  ledgerPath: string,
  signal?: AbortSignal,
): Promise<RestartRecoveryState> {
  const details = await readRestartRecoveryDetails(ledgerPath, signal);
  return details.state;
}
