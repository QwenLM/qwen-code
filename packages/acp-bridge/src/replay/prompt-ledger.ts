/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  appendFileSync,
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  statSync,
  writeSync,
  type Stats,
} from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import * as path from 'node:path';
import {
  isSameFileIdentity,
  openNoFollow,
  openSyncNoFollow,
  openSyncNoFollowWrite,
  readRangeAsync,
} from '@qwen-code/qwen-code-core/utils/no-follow-open.js';

/**
 * Per-session append-only ledger of prompt terminal outcomes.
 *
 * The daemon's turn terminal events (`turn_complete` / `turn_error`) are
 * synthesized at the SSE layer and never persisted, so after a daemon
 * restart a cold `POST /session/:id/load` replay carries no terminal
 * evidence and clients keyed on `promptId` can only answer "unknown". This
 * ledger closes that gap with a small sidecar JSONL file stored next to the
 * session transcript: one `in_flight` record when a prompt is admitted, one
 * terminal record when its formal terminal publishes (including the
 * close/kill/channel-crash/daemon-shutdown flushes).
 *
 * Records deliberately carry no prompt content — only ids, state, and
 * timestamps (privacy boundary; see
 * docs/design/2026-08-19-prompt-terminal-ledger-design.md).
 * This module is intentionally dependency-free beyond `node:fs`: the bridge
 * only writes; reads and reconciliation live in the serve layer.
 */

export interface PromptLedgerInFlightRecord {
  v: 1;
  promptId: string;
  state: 'in_flight';
  at: number;
  /**
   * Dispatch marker: uuid of the transcript's last record at admission.
   * The transcript is append-only, so any record after this marker was
   * written after admission — reconciliation requires at least one visible
   * write beyond it before attributing an outcome (an identity check immune
   * to clock skew; absent for records written before the marker existed).
   */
  tailUuid?: string;
}

export type PromptLedgerTerminalState =
  | 'completed'
  | 'cancelled'
  | 'error'
  | 'interrupted';

export interface PromptLedgerTerminalRecord {
  v: 1;
  promptId: string;
  terminal: PromptLedgerTerminalState;
  turnId?: string;
  /** Machine-readable cause: `daemon_shutdown`, `channel_closed`, `daemon_lost`, ... */
  code?: string;
  stopReason?: string;
  /**
   * True when the session had a pending permission/elicitation prompt at
   * teardown time. Omitted when false to keep ordinary records compact.
   */
  awaitingUserInput?: boolean;
  at: number;
}

export type PromptLedgerRecord =
  | PromptLedgerInFlightRecord
  | PromptLedgerTerminalRecord;

/**
 * Operator dismissal watermark for the restart-recovery inbox.
 *
 * Deliberately carries no `promptId` and no `terminal`: it is invisible to
 * {@link readPromptLedgerRecordsAsync}, so prompt-terminal replay and
 * dangling-prompt reconciliation never mistake an inbox dismissal for a prompt
 * outcome, and older daemons ignore the line.
 */
export interface PromptLedgerRecoveryDismissedRecord {
  v: 1;
  kind: 'recovery_dismissed';
  at: number;
}

/**
 * Persistent write-ahead mark for daemon-initiated automatic restart
 * continuation. Invisible to {@link readPromptLedgerRecordsAsync}; consumed by
 * restart recovery scanning to enforce write-ahead idempotency and track
 * crash-loop attempts across restarts.
 */
export interface PromptLedgerAutoContinueAttemptRecord {
  v: 1;
  kind: 'auto_continue_attempt';
  promptId: string;
  cause: string;
  /**
   * 1-based unplanned crash recovery attempt number for the current unfinished
   * turn, or `0` for planned restarts (`daemon_shutdown`).
   */
  attempt: number;
  at: number;
}

/**
 * Persistent marker emitted when a live main-turn prompt enters or leaves a
 * pending permission/elicitation wait. Invisible to
 * {@link readPromptLedgerRecordsAsync}; allows restart auto-continuation to
 * skip sessions that were awaiting user input even after a SIGKILL crash.
 */
export interface PromptLedgerAwaitingUserInputRecord {
  v: 1;
  kind: 'awaiting_user_input';
  promptId: string;
  pending: boolean;
  at: number;
}

export type PromptLedgerEntry =
  | PromptLedgerRecord
  | PromptLedgerRecoveryDismissedRecord
  | PromptLedgerAutoContinueAttemptRecord
  | PromptLedgerAwaitingUserInputRecord;

export function isPromptLedgerRecoveryDismissedRecord(
  entry: PromptLedgerEntry,
): entry is PromptLedgerRecoveryDismissedRecord {
  return 'kind' in entry && entry.kind === 'recovery_dismissed';
}

export function isPromptLedgerAutoContinueAttemptRecord(
  entry: PromptLedgerEntry,
): entry is PromptLedgerAutoContinueAttemptRecord {
  return 'kind' in entry && entry.kind === 'auto_continue_attempt';
}

export function isPromptLedgerAwaitingUserInputRecord(
  entry: PromptLedgerEntry,
): entry is PromptLedgerAwaitingUserInputRecord {
  return 'kind' in entry && entry.kind === 'awaiting_user_input';
}

export function isPromptLedgerRecord(
  entry: PromptLedgerEntry,
): entry is PromptLedgerRecord {
  return !('kind' in entry);
}

export function isPromptLedgerTerminalRecord(
  record: PromptLedgerEntry,
): record is PromptLedgerTerminalRecord {
  return 'terminal' in record;
}

/** The restricted worker confirmed that no transcript turn was started. */
export function isUndeliveredInboxPrompt(
  entry: PromptLedgerTerminalRecord,
): entry is PromptLedgerTerminalRecord & {
  terminal: 'error' | 'cancelled';
  code: 'inbox_not_delivered';
  turnId?: undefined;
} {
  return (
    (entry.terminal === 'error' || entry.terminal === 'cancelled') &&
    entry.code === 'inbox_not_delivered' &&
    entry.turnId === undefined
  );
}

/** Append one record as a JSON line. Synchronous by design: the
 * daemon-shutdown flush must land before process exit. Throws on I/O
 * failure; callers own the best-effort policy. */
export function appendPromptLedgerRecord(
  filePath: string,
  record: PromptLedgerRecord,
): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  sealTornTailSync(filePath);
  // Owner-only at creation (mode applies only to the creating call):
  // the ledger holds per-prompt activity metadata and must follow the
  // transcript's 0o600 convention rather than the umask default.
  appendFileSync(filePath, `${JSON.stringify(record)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
}

/**
 * Seal a torn tail left by a crash mid-append: when the file is non-empty
 * and its last byte is not a newline, the next append would fuse with the
 * truncated line and the reader would drop BOTH records (the fused line
 * fails JSON parsing). A leading newline keeps the torn fragment droppable
 * and the new record intact. Missing files need no seal.
 */
function sealTornTailSync(filePath: string): void {
  let stats: Stats;
  try {
    stats = statSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (stats.size === 0) return;
  const fd = openSync(filePath, 'r');
  try {
    const lastByte = Buffer.alloc(1);
    const bytesRead = readSync(fd, lastByte, 0, 1, stats.size - 1);
    if (bytesRead === 1 && lastByte[0] !== 0x0a) {
      appendFileSync(filePath, '\n', 'utf8');
    }
  } finally {
    closeSync(fd);
  }
}

function coercePromptLedgerRecord(
  value: unknown,
): PromptLedgerRecord | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const promptId = record['promptId'];
  const at = record['at'];
  if (record['v'] !== 1 || typeof promptId !== 'string') return undefined;
  if (typeof at !== 'number' || !Number.isFinite(at)) return undefined;
  if (record['state'] === 'in_flight') {
    const tailUuid = record['tailUuid'];
    return {
      v: 1,
      promptId,
      state: 'in_flight',
      ...(typeof tailUuid === 'string' && tailUuid.length > 0
        ? { tailUuid }
        : {}),
      at,
    };
  }
  const terminal = record['terminal'];
  if (
    terminal !== 'completed' &&
    terminal !== 'cancelled' &&
    terminal !== 'error' &&
    terminal !== 'interrupted'
  ) {
    return undefined;
  }
  const code = record['code'];
  const stopReason = record['stopReason'];
  const awaitingUserInput = record['awaitingUserInput'];
  return {
    v: 1,
    promptId,
    terminal,
    ...(typeof record['turnId'] === 'string' && record['turnId'].trim()
      ? { turnId: record['turnId'] }
      : {}),
    ...(typeof code === 'string' ? { code } : {}),
    ...(typeof stopReason === 'string' ? { stopReason } : {}),
    ...(awaitingUserInput === true ? { awaitingUserInput: true } : {}),
    at,
  };
}

function coercePromptLedgerEntry(
  value: unknown,
): PromptLedgerEntry | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const at = record['at'];
  if (record['v'] === 1 && typeof at === 'number' && Number.isFinite(at)) {
    if (record['kind'] === 'recovery_dismissed') {
      return { v: 1, kind: 'recovery_dismissed', at };
    }
    if (
      record['kind'] === 'auto_continue_attempt' &&
      typeof record['promptId'] === 'string' &&
      record['promptId'].length > 0 &&
      typeof record['cause'] === 'string' &&
      record['cause'].length > 0 &&
      typeof record['attempt'] === 'number' &&
      Number.isInteger(record['attempt']) &&
      record['attempt'] >= 0
    ) {
      return {
        v: 1,
        kind: 'auto_continue_attempt',
        promptId: record['promptId'],
        cause: record['cause'],
        attempt: record['attempt'],
        at,
      };
    }
    if (
      record['kind'] === 'awaiting_user_input' &&
      typeof record['promptId'] === 'string' &&
      record['promptId'].length > 0 &&
      typeof record['pending'] === 'boolean'
    ) {
      return {
        v: 1,
        kind: 'awaiting_user_input',
        promptId: record['promptId'],
        pending: record['pending'],
        at,
      };
    }
  }
  return coercePromptLedgerRecord(value);
}

function appendExistingLedgerEntrySync(
  filePath: string,
  entry:
    | PromptLedgerRecoveryDismissedRecord
    | PromptLedgerAutoContinueAttemptRecord
    | PromptLedgerAwaitingUserInputRecord,
  label: string,
): void {
  if (!Number.isFinite(entry.at) || Math.abs(entry.at) > 8.64e15) {
    throw new RangeError(`Invalid ${label} timestamp: ${String(entry.at)}`);
  }
  const fd = openSyncNoFollowWrite(filePath, {
    access: 'append',
    createExclusive: false,
    nonBlocking: true,
  });
  let writeSucceeded = false;
  try {
    const writeStat = fstatSync(fd, { bigint: true });
    if (!writeStat.isFile()) {
      throw createNonRegularLedgerError(filePath, writeStat.isDirectory());
    }

    let needsSeal = false;
    if (writeStat.size > 0n) {
      let readFd: number | undefined;
      try {
        readFd = openSyncNoFollow(filePath, { nonBlocking: true });
        const readStat = fstatSync(readFd, { bigint: true });
        if (
          readStat.isFile() &&
          isSameFileIdentity(writeStat, readStat) &&
          readStat.size > 0n &&
          readStat.size <= BigInt(Number.MAX_SAFE_INTEGER)
        ) {
          const lastByte = Buffer.alloc(1);
          const bytesRead = readSync(
            readFd,
            lastByte,
            0,
            1,
            Number(readStat.size - 1n),
          );
          needsSeal = bytesRead !== 1 || lastByte[0] !== 0x0a;
        } else {
          needsSeal = true;
        }
      } catch {
        needsSeal = true;
      } finally {
        if (readFd !== undefined) {
          try {
            closeSync(readFd);
          } catch {
            // Best-effort close on the auxiliary tail probe.
          }
        }
      }
    }

    const payload = Buffer.from(
      `${needsSeal ? '\n' : ''}${JSON.stringify(entry)}\n`,
      'utf8',
    );
    let offset = 0;
    while (offset < payload.length) {
      const bytesWritten = writeSync(
        fd,
        payload,
        offset,
        payload.length - offset,
      );
      if (bytesWritten === 0) {
        throw new Error(`Short write while appending ${label} to ${filePath}`);
      }
      offset += bytesWritten;
    }
    writeSucceeded = true;
  } finally {
    if (writeSucceeded) {
      closeSync(fd);
    } else {
      try {
        closeSync(fd);
      } catch {
        // Preserve the primary write or validation error.
      }
    }
  }
}

/**
 * Append a `recovery_dismissed` watermark to an existing regular ledger file
 * without following symlinks, blocking on FIFOs, or creating missing files.
 * Synchronous by design so a caller can run its final admission guard and the
 * append in one event-loop turn, leaving no window for a prompt admission to
 * land its `in_flight` record before the watermark.
 */
export function appendPromptLedgerRecoveryDismissed(
  filePath: string,
  at: number = Date.now(),
): void {
  appendExistingLedgerEntrySync(
    filePath,
    { v: 1, kind: 'recovery_dismissed', at },
    'dismissal',
  );
}

/**
 * Append a write-ahead `auto_continue_attempt` marker to an existing regular
 * ledger file before initiating an automatic restart continuation.
 */
export function appendPromptLedgerAutoContinueAttempt(
  filePath: string,
  input: {
    promptId: string;
    cause: string;
    attempt: number;
    at?: number;
  },
): void {
  if (input.promptId.length === 0) {
    throw new RangeError('Invalid auto_continue_attempt promptId');
  }
  if (input.cause.length === 0) {
    throw new RangeError('Invalid auto_continue_attempt cause');
  }
  if (!Number.isInteger(input.attempt) || input.attempt < 0) {
    throw new RangeError(
      `Invalid auto_continue_attempt attempt: ${String(input.attempt)}`,
    );
  }
  appendExistingLedgerEntrySync(
    filePath,
    {
      v: 1,
      kind: 'auto_continue_attempt',
      promptId: input.promptId,
      cause: input.cause,
      attempt: input.attempt,
      at: input.at ?? Date.now(),
    },
    'auto_continue_attempt',
  );
}

/**
 * Append an `awaiting_user_input` marker to an existing regular ledger file
 * when a live main-turn prompt enters or exits a pending permission wait.
 */
export function appendPromptLedgerAwaitingUserInput(
  filePath: string,
  input: {
    promptId: string;
    pending: boolean;
    at?: number;
  },
): void {
  if (input.promptId.length === 0) {
    throw new RangeError('Invalid awaiting_user_input promptId');
  }
  appendExistingLedgerEntrySync(
    filePath,
    {
      v: 1,
      kind: 'awaiting_user_input',
      promptId: input.promptId,
      pending: input.pending,
      at: input.at ?? Date.now(),
    },
    'awaiting_user_input',
  );
}

/** Options for {@link readPromptLedgerRecordsAsync}. */
export interface ReadPromptLedgerOptions {
  /**
   * Read at most this many trailing bytes instead of the whole file. The
   * first line of the window is dropped (the window start can tear a line
   * in half), so callers must size the window for the records they need.
   * Used by the per-request load path to avoid reading and parsing the
   * entire ledger of a long session.
   */
  tailBytes?: number;
  /**
   * Fail closed with `code: 'EFBIG'` when the ledger exceeds this many bytes
   * instead of allocating an unbounded whole-file buffer. Checked both before
   * reading and while reading so concurrent growth cannot bypass the ceiling.
   */
  maxBytes?: number;
  /**
   * Reject truncated or unparseable non-empty lines instead of silently
   * dropping them. Used by restricted recovery, where an unreadable tail may
   * mean an in-flight prompt's outcome is unknown; default keeps the tolerant
   * replay behavior.
   */
  strict?: boolean;
  /** Optional signal to cancel an in-progress async read. */
  signal?: AbortSignal;
}

const BOUNDED_READ_CHUNK_BYTES = 64 * 1024;

function createNonRegularLedgerError(
  filePath: string,
  isDirectory: boolean,
): NodeJS.ErrnoException {
  const error = new Error(
    isDirectory
      ? `Prompt ledger path is a directory: ${filePath}`
      : `Prompt ledger path is not a regular file: ${filePath}`,
  ) as NodeJS.ErrnoException;
  error.code = isDirectory ? 'EISDIR' : 'EINVAL';
  error.path = filePath;
  return error;
}

function createOversizedLedgerError(
  filePath: string,
  size: number,
  maxBytes: number,
): NodeJS.ErrnoException {
  const error = new Error(
    `Prompt ledger exceeds maxBytes (${size} > ${maxBytes}): ${filePath}`,
  ) as NodeJS.ErrnoException;
  error.code = 'EFBIG';
  error.path = filePath;
  return error;
}

function parsePromptLedgerEntries(
  contents: string,
  dropFirstLine: boolean,
  strict = false,
): PromptLedgerEntry[] {
  const entries: PromptLedgerEntry[] = [];
  const lines = contents.split('\n');
  for (let i = dropFirstLine ? 1 : 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined || line.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      if (strict) throw new Error('Malformed prompt ledger record');
      continue;
    }
    const entry = coercePromptLedgerEntry(parsed);
    if (entry !== undefined) entries.push(entry);
    else if (strict) throw new Error('Malformed prompt ledger record');
  }
  return entries;
}

/**
 * Read all ledger entries (prompt lifecycle records and restart-recovery
 * dismissal markers) in file order asynchronously without blocking the Node.js
 * event loop, refusing symlinks and non-regular files (such as FIFOs or
 * directories). A torn tail (crash mid-append) or any malformed line is
 * dropped rather than fatal: the ledger is advisory evidence, and
 * reconciliation treats "unreadable" the same as "absent" (fail-closed). Only
 * ENOENT maps to an empty ledger; other I/O errors propagate to the caller.
 *
 * With `options.tailBytes`, files larger than the window are read from the
 * tail only; the first line inside the window is always dropped because the
 * window start may fall mid-line.
 *
 * With `options.maxBytes`, files exceeding the ceiling fail closed with
 * `code: 'EFBIG'` without allocating more than `maxBytes + 1` bytes.
 */
export async function readPromptLedgerEntriesAsync(
  filePath: string,
  options?: ReadPromptLedgerOptions,
): Promise<PromptLedgerEntry[]> {
  const signal = options?.signal;
  signal?.throwIfAborted();
  let handle: FileHandle | undefined;
  let contents: string;
  let dropFirstLine = false;
  try {
    handle = await openNoFollow(filePath, { nonBlocking: true });
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw createNonRegularLedgerError(filePath, stat.isDirectory());
    }
    signal?.throwIfAborted();
    const maxBytes = options?.maxBytes;
    if (maxBytes !== undefined && stat.size > maxBytes) {
      throw createOversizedLedgerError(filePath, stat.size, maxBytes);
    }
    if (stat.size === 0) return [];

    const tailBytes = options?.tailBytes;
    if (tailBytes !== undefined && stat.size > tailBytes) {
      const start = stat.size - tailBytes;
      const buffer = Buffer.alloc(tailBytes);
      const totalRead = await readRangeAsync(
        handle,
        buffer,
        tailBytes,
        start,
        signal,
      );
      // A UTF-8 sequence torn at the window start is replaced with
      // U+FFFD by toString; that torn first line is dropped below anyway.
      contents = buffer.subarray(0, totalRead).toString('utf8');
      dropFirstLine = true;
    } else if (maxBytes !== undefined) {
      const limit = maxBytes + 1;
      const chunks: Buffer[] = [];
      let total = 0;
      while (total < limit) {
        const remaining = limit - total;
        const chunkSize =
          total === 0
            ? Math.min(Math.max(stat.size + 1, 1), remaining)
            : Math.min(BOUNDED_READ_CHUNK_BYTES, remaining);
        const chunk = Buffer.allocUnsafe(chunkSize);
        const bytesRead = await readRangeAsync(
          handle,
          chunk,
          chunkSize,
          total,
          signal,
        );
        if (bytesRead === 0) break;
        total += bytesRead;
        if (total > maxBytes) {
          throw createOversizedLedgerError(filePath, total, maxBytes);
        }
        chunks.push(
          bytesRead === chunkSize ? chunk : chunk.subarray(0, bytesRead),
        );
        if (bytesRead < chunkSize) break;
      }
      contents =
        chunks.length === 0
          ? ''
          : chunks.length === 1
            ? chunks[0]!.toString('utf8')
            : Buffer.concat(chunks, total).toString('utf8');
    } else {
      contents = await handle.readFile(
        signal ? { encoding: 'utf8', signal } : 'utf8',
      );
    }
  } catch (error) {
    signal?.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  } finally {
    await handle?.close().catch(() => {
      // Closing a read-only descriptor must not replace the read result/error.
    });
  }
  if (options?.strict && contents.length > 0 && !contents.endsWith('\n')) {
    throw new Error('Truncated prompt ledger record');
  }
  return parsePromptLedgerEntries(contents, dropFirstLine, options?.strict);
}

/**
 * Read all prompt lifecycle records in file order, excluding restart-recovery
 * dismissal markers so terminal replay and reconciliation stay unaffected.
 */
export async function readPromptLedgerRecordsAsync(
  filePath: string,
  options?: ReadPromptLedgerOptions,
): Promise<PromptLedgerRecord[]> {
  const entries = await readPromptLedgerEntriesAsync(filePath, options);
  return entries.filter(isPromptLedgerRecord);
}

/**
 * promptIds whose latest record is still `in_flight` (no terminal followed),
 * in first-appearance order. Later records supersede earlier ones for the
 * same promptId, so a reconciliation append or a duplicate write is
 * naturally idempotent on the read side.
 */
export function danglingInFlightPromptIds(
  records: readonly PromptLedgerRecord[],
): string[] {
  const latest = new Map<string, PromptLedgerRecord>();
  for (const record of records) {
    latest.set(record.promptId, record);
  }
  const dangling: string[] = [];
  for (const [promptId, record] of latest) {
    if (!isPromptLedgerTerminalRecord(record)) dangling.push(promptId);
  }
  return dangling;
}

/** Cap for terminal records embedded in a load response. */
const PROMPT_TERMINALS_RESPONSE_LIMIT = 64;

/** The most recent terminal records (file order), up to the response cap. */
export function recentPromptTerminalRecords(
  records: readonly PromptLedgerRecord[],
): PromptLedgerTerminalRecord[] {
  const terminals = records.filter(isPromptLedgerTerminalRecord);
  return terminals.length <= PROMPT_TERMINALS_RESPONSE_LIMIT
    ? terminals
    : terminals.slice(-PROMPT_TERMINALS_RESPONSE_LIMIT);
}
