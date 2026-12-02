/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as nodeConstants from 'node:constants';
import fs from 'node:fs';
import type { BigIntStats } from 'node:fs';
import * as path from 'node:path';
import { Mutex } from 'async-mutex';
import { hasVerifiableInode } from '../utils/file-identity.js';
import * as jsonl from '../utils/jsonl-utils.js';
import {
  classifyTranscriptLine,
  hasDuplicateOwnerFields,
  EXECUTION_ENGINE_SUBTYPE,
  MANAGED_HEADER_SUBTYPE,
  SESSION_TRANSCRIPT_MAX_LINE_BYTES,
} from '../utils/transcript-line-classifier.js';
import { SessionExecutionEngineError } from './session-execution-engine.js';
import { SessionWriterUnavailableError } from './session-writer-lease.js';

/**
 * A record the legacy transcript writer cannot persist because its
 * serialization exceeds the verification bound: a later append could not
 * re-verify a line this large, so it is refused before it reaches the file.
 * It describes the record, not the transcript, so callers drop the record and
 * keep recording instead of latching the writer.
 */
export class SessionTranscriptRecordTooLargeError extends Error {
  readonly errorKind = 'session_transcript_record_too_large';

  constructor(
    sessionId: string,
    readonly maxRecordBytes: number,
  ) {
    super(
      `A transcript record of session ${sessionId} exceeds the ` +
        `${maxRecordBytes} byte verification bound and cannot be persisted.`,
    );
    this.name = 'SessionTranscriptRecordTooLargeError';
  }
}

const NO_FOLLOW = nodeConstants.O_NOFOLLOW ?? 0;
const NONBLOCK = nodeConstants.O_NONBLOCK ?? 0;
const APPEND_READ_WRITE =
  nodeConstants.O_APPEND | nodeConstants.O_RDWR | NO_FOLLOW | NONBLOCK;
const APPEND_CREATE =
  APPEND_READ_WRITE | nodeConstants.O_CREAT | nodeConstants.O_EXCL;
const OWNERSHIP_HEAD_BYTES = 64 * 1024;
// Full-line JSON inspection allocates several copies; refuse lines over 32 MiB
// rather than infer ownership from a prefix or allow unbounded memory use.
// The bound is shared with the ownership evidence readers in sessionStorageUtils.
export const SESSION_TRANSCRIPT_MAX_RECORD_BYTES =
  SESSION_TRANSCRIPT_MAX_LINE_BYTES;
const MAX_INSPECTED_LINE_BYTES = SESSION_TRANSCRIPT_MAX_RECORD_BYTES;

export type PreparedSessionTranscriptRecord =
  | { ok: true; serialized?: string; tooLarge: boolean }
  | { ok: false; error: unknown };

/** Serializes and size-checks once; the result is passed through the append. */
export function prepareSessionTranscriptRecord(
  value: unknown,
): PreparedSessionTranscriptRecord {
  try {
    const serialized = JSON.stringify(value);
    return {
      ok: true,
      serialized,
      tooLarge:
        serialized !== undefined &&
        Buffer.byteLength(serialized, 'utf8') >
          SESSION_TRANSCRIPT_MAX_RECORD_BYTES,
    };
  } catch (error) {
    return { ok: false, error };
  }
}
// One read for the boundary line: a chunk, not the file's remaining bytes.
const BOUNDARY_READ_CHUNK_BYTES = 64 * 1024;
const OPEN_CREATE_ATTEMPTS = 8;

const fileLocks = new Map<string, Mutex>();

function lockFor(filePath: string): Mutex {
  let lock = fileLocks.get(filePath);
  if (!lock) {
    lock = new Mutex();
    fileLocks.set(filePath, lock);
  }
  return lock;
}

function isSameFile(left: BigIntStats, right: BigIntStats): boolean {
  return (
    hasVerifiableInode(left.ino) &&
    BigInt(left.dev) === BigInt(right.dev) &&
    BigInt(left.ino) === BigInt(right.ino)
  );
}

function assertRegularFile(stats: BigIntStats): void {
  if (!stats.isFile() || stats.nlink !== 1n || !hasVerifiableInode(stats.ino)) {
    throw new SessionWriterUnavailableError({
      cause: new Error('Session transcript is not a verifiable regular file'),
    });
  }
}

function assertPathStillNamesHandle(
  filePath: string,
  handleStats: BigIntStats,
) {
  let pathStats: BigIntStats;
  try {
    pathStats = fs.lstatSync(filePath, { bigint: true });
  } catch (error) {
    throw new SessionWriterUnavailableError({
      cause: error instanceof Error ? error : undefined,
    });
  }
  if (
    !pathStats.isFile() ||
    pathStats.isSymbolicLink() ||
    pathStats.nlink !== 1n ||
    !isSameFile(pathStats, handleStats)
  ) {
    throw new SessionWriterUnavailableError({
      cause: new Error('Session transcript path changed while opening'),
    });
  }
}

function readFromFd(fd: number, length: number, position: number): Buffer {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const count = fs.readSync(
      fd,
      buffer,
      offset,
      length - offset,
      position + offset,
    );
    if (count === 0) break;
    offset += count;
  }
  return buffer.subarray(0, offset);
}

/**
 * Reads the physical line that starts at `lineStart`, up to its newline or
 * EOF. Returns undefined when that line exceeds the inspectable bound.
 *
 * Reads in chunks and stops at the first newline, so appending to a large
 * transcript costs one chunk rather than every byte to its end — the tail
 * probe stays a tail probe. At most one byte past the bound is ever read, so
 * a line longer than the bound is refused rather than read in full, and both
 * the memory and the I/O of the check stay bounded.
 */
function readBoundaryLine(
  fd: number,
  lineStart: number,
  fileSize: number,
): string | undefined {
  const chunks: Buffer[] = [];
  let total = 0;
  let position = lineStart;
  while (position < fileSize) {
    const remaining = fileSize - position;
    const want = Math.min(
      BOUNDARY_READ_CHUNK_BYTES,
      remaining,
      MAX_INSPECTED_LINE_BYTES + 1 - total,
    );
    if (want <= 0) return undefined;
    const chunk = readFromFd(fd, want, position);
    if (chunk.length === 0) break;
    const newline = chunk.indexOf(10);
    if (newline >= 0) {
      chunks.push(chunk.subarray(0, newline));
      return Buffer.concat(chunks).toString('utf8');
    }
    chunks.push(chunk);
    total += chunk.length;
    position += chunk.length;
  }
  // The file ended inside the line: an EOF-terminated line still has to fit
  // the bound, or it is refused rather than read in full.
  return total > MAX_INSPECTED_LINE_BYTES
    ? undefined
    : Buffer.concat(chunks).toString('utf8');
}

function ownerEvidenceFromFd(
  fd: number,
  stats: BigIntStats,
  filePath: string,
  sessionId: string,
): void {
  const headLength = Number(
    stats.size < BigInt(OWNERSHIP_HEAD_BYTES)
      ? stats.size
      : BigInt(OWNERSHIP_HEAD_BYTES),
  );
  const head = readFromFd(fd, headLength, 0);
  const linesToInspect = head.toString('utf8').split('\n');
  // A partial line at the end of the head must not hide owner evidence. Read
  // it to its newline or EOF when it fits the bound. A line beyond the bound
  // is refused: proving it safe requires the streaming classifier tracked in
  // #18710, not a prefix or raw-marker heuristic.
  if (headLength < Number(stats.size)) {
    const lastNewline = head.lastIndexOf(10);
    const lineStart = lastNewline + 1;
    const boundary = readBoundaryLine(fd, lineStart, Number(stats.size));
    if (boundary === undefined) {
      throw new SessionExecutionEngineError(
        sessionId,
        'ownership could not be verified: line exceeds the read bound',
      );
    }
    linesToInspect[linesToInspect.length - 1] = boundary;
  }

  for (const line of linesToInspect) {
    if (
      Buffer.byteLength(line, 'utf8') <= OWNERSHIP_HEAD_BYTES &&
      !line.includes(EXECUTION_ENGINE_SUBTYPE) &&
      !line.includes(MANAGED_HEADER_SUBTYPE) &&
      !line.includes('\\u')
    ) {
      continue;
    }
    const shape = classifyTranscriptLine(line);
    if (shape === 'torn-user') continue;
    const parsed = jsonl.parseLineTolerantWithIntegrity(line, filePath);
    const records = parsed.records;
    if (
      (shape === 'unknown' && records.length <= 1) ||
      !parsed.complete ||
      hasDuplicateOwnerFields(line)
    ) {
      throw new SessionExecutionEngineError(
        sessionId,
        'ownership could not be verified',
      );
    }
    let verifiedOwner = false;
    for (const record of records) {
      if (!record || typeof record !== 'object') continue;
      const candidate = record as Record<string, unknown>;
      if (candidate['subtype'] === MANAGED_HEADER_SUBTYPE) {
        throw new SessionExecutionEngineError(sessionId, 'belongs to managed');
      }
      if (candidate['subtype'] !== EXECUTION_ENGINE_SUBTYPE) continue;
      if (
        candidate['type'] !== 'system' ||
        !candidate['systemPayload'] ||
        typeof candidate['systemPayload'] !== 'object' ||
        Array.isArray(candidate['systemPayload'])
      ) {
        throw new SessionExecutionEngineError(
          sessionId,
          'ownership could not be verified',
        );
      }
      const payload = candidate['systemPayload'] as Record<string, unknown>;
      if (
        payload['version'] !== 1 ||
        (payload['engine'] !== 'legacy' && payload['engine'] !== 'managed')
      ) {
        throw new SessionExecutionEngineError(
          sessionId,
          'ownership could not be verified',
        );
      }
      if (payload['engine'] === 'managed') {
        throw new SessionExecutionEngineError(sessionId, 'belongs to managed');
      }
      verifiedOwner = true;
    }
    if (shape === 'owner' && !verifiedOwner) {
      // JSON.parse keeps only the last duplicate key; an earlier owner subtype
      // must not be erased by a later, conflicting subtype.
      throw new SessionExecutionEngineError(
        sessionId,
        'ownership could not be verified',
      );
    }
  }
}

function openTranscriptSync(filePath: string): {
  fd: number;
  created: boolean;
} {
  // Bounded open-or-create loop: a path that keeps flapping between absent
  // and present must end in a clear refusal, not unbounded recursion.
  for (let attempt = 0; attempt < OPEN_CREATE_ATTEMPTS; attempt++) {
    let before: BigIntStats | undefined;
    try {
      before = fs.lstatSync(filePath, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }

    if (before !== undefined) {
      if (!before.isFile() || before.isSymbolicLink()) {
        throw new SessionWriterUnavailableError({
          cause: new Error('Session transcript path is not a regular file'),
        });
      }
      let fd: number;
      try {
        fd = fs.openSync(filePath, APPEND_READ_WRITE);
      } catch (error) {
        // The path disappeared after the lstat (external rm / retention
        // cleanup); fall through to the create attempt instead of failing
        // the whole recorder — bounded by the loop's attempt counter.
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      try {
        const opened = fs.fstatSync(fd, { bigint: true });
        assertRegularFile(opened);
        if (!isSameFile(before, opened)) {
          throw new SessionWriterUnavailableError({
            cause: new Error(
              'Session transcript identity changed while opening',
            ),
          });
        }
        assertPathStillNamesHandle(filePath, opened);
        return { fd, created: false };
      } catch (error) {
        fs.closeSync(fd);
        throw error;
      }
    }

    let fd: number;
    try {
      fd = fs.openSync(filePath, APPEND_CREATE, 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw error;
    }
    try {
      const opened = fs.fstatSync(fd, { bigint: true });
      assertRegularFile(opened);
      assertPathStillNamesHandle(filePath, opened);
      return { fd, created: true };
    } catch (error) {
      fs.closeSync(fd);
      throw error;
    }
  }
  throw new SessionWriterUnavailableError({
    cause: new Error(
      `Session transcript path kept flapping between absent and present after ${OPEN_CREATE_ATTEMPTS} attempts`,
    ),
  });
}

function prepareExistingTranscript(
  fd: number,
  filePath: string,
  sessionId: string,
): void {
  const stats = fs.fstatSync(fd, { bigint: true });
  assertRegularFile(stats);
  if (stats.size > 0n) ownerEvidenceFromFd(fd, stats, filePath, sessionId);
  const mode = Number(stats.mode & 0o777n);
  if ((mode & 0o077) !== 0) {
    const ownerMode = mode & 0o700;
    if ((ownerMode & 0o200) === 0) {
      throw new SessionWriterUnavailableError({
        cause: new Error('Legacy transcript is not owner-writable'),
      });
    }
    fs.fchmodSync(fd, ownerMode);
  }
}

export async function appendLegacySessionTranscriptLine(
  filePath: string,
  sessionId: string,
  value: unknown,
  prepared?: PreparedSessionTranscriptRecord,
): Promise<void> {
  const lock = lockFor(filePath);
  try {
    await lock.runExclusive(async () => {
      const preparedRecord = prepared ?? prepareSessionTranscriptRecord(value);
      if (!preparedRecord.ok) {
        throw new SessionWriterUnavailableError({
          cause: preparedRecord.error,
        });
      }
      // JSON.stringify returns undefined for `undefined`/function/symbol
      // inputs, which cannot be a transcript record; guard it explicitly.
      const serialized = preparedRecord.serialized;
      if (serialized === undefined) {
        throw new SessionWriterUnavailableError({
          cause: new Error('Transcript record is not JSON-serializable'),
        });
      }
      // Every later append verifies ownership by reading this record's
      // physical line. A record past the inspectable bound cannot be
      // verified, so it is refused before it is written. Unlike the other
      // refusals this is a property of the record, not of the transcript or
      // the filesystem: the caller drops the record and keeps recording.
      // (Removing the bound entirely needs a streaming classifier — see the
      // review thread.)
      if (preparedRecord.tooLarge) {
        throw new SessionTranscriptRecordTooLargeError(
          sessionId,
          SESSION_TRANSCRIPT_MAX_RECORD_BYTES,
        );
      }
      let fd: number | undefined;
      try {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        const opened = openTranscriptSync(filePath);
        fd = opened.fd;
        const initialStats = fs.fstatSync(fd, { bigint: true });
        assertRegularFile(initialStats);
        if (!opened.created) prepareExistingTranscript(fd, filePath, sessionId);
        const beforeWrite = fs.fstatSync(fd, { bigint: true });
        assertRegularFile(beforeWrite);
        assertPathStillNamesHandle(filePath, beforeWrite);
        const stats = beforeWrite;
        let prefix = '';
        if (stats.size > 0n) {
          const lastByte = readFromFd(fd, 1, Number(stats.size - 1n));
          if (lastByte.length !== 1) {
            throw new SessionWriterUnavailableError({
              cause: new Error('Could not read the transcript tail'),
            });
          }
          if (lastByte[0] !== 0x0a) prefix = '\n';
        }
        const bytes = Buffer.from(`${prefix}${serialized}\n`, 'utf8');
        let written = 0;
        while (written < bytes.length) {
          const result = fs.writeSync(
            fd,
            bytes,
            written,
            bytes.length - written,
            null,
          );
          if (result <= 0) {
            throw new SessionWriterUnavailableError({
              cause: new Error('Transcript append made no progress'),
            });
          }
          written += result;
        }
        fs.fsyncSync(fd);
        const after = fs.fstatSync(fd, { bigint: true });
        assertRegularFile(after);
        assertPathStillNamesHandle(filePath, after);
      } catch (error) {
        if (
          error instanceof SessionExecutionEngineError ||
          error instanceof SessionWriterUnavailableError
        ) {
          throw error;
        }
        throw new SessionWriterUnavailableError({
          cause: error instanceof Error ? error : undefined,
        });
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
    });
  } finally {
    if (fileLocks.get(filePath) === lock && !lock.isLocked())
      fileLocks.delete(filePath);
  }
}
