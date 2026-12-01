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

const EXECUTION_ENGINE_SUBTYPE = 'session_execution_engine';
const MANAGED_HEADER_SUBTYPE = 'managed_session_header_v1';
const NO_FOLLOW = nodeConstants.O_NOFOLLOW ?? 0;
const NONBLOCK = nodeConstants.O_NONBLOCK ?? 0;
const APPEND_READ_WRITE =
  nodeConstants.O_APPEND | nodeConstants.O_RDWR | NO_FOLLOW | NONBLOCK;
const APPEND_CREATE =
  APPEND_READ_WRITE | nodeConstants.O_CREAT | nodeConstants.O_EXCL;
const OWNERSHIP_HEAD_BYTES = 64 * 1024;
// Full-line JSON inspection allocates several copies; refuse lines over 32 MiB
// rather than infer ownership from a prefix or allow unbounded memory use.
export const SESSION_TRANSCRIPT_MAX_RECORD_BYTES = 32 * 1024 * 1024;
const MAX_INSPECTED_LINE_BYTES = SESSION_TRANSCRIPT_MAX_RECORD_BYTES;

/** True when a record cannot be re-verified on a later append. */
export function isSessionTranscriptRecordTooLarge(value: unknown): boolean {
  try {
    const serialized = JSON.stringify(value);
    return (
      serialized !== undefined &&
      Buffer.byteLength(serialized, 'utf8') >
        SESSION_TRANSCRIPT_MAX_RECORD_BYTES
    );
  } catch {
    // Serialization failures belong to the writer's normal error path.
    return false;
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

type LineShape = 'ordinary' | 'torn-user' | 'owner' | 'unknown';

const OWNER_SUBTYPES = new Set([
  EXECUTION_ENGINE_SUBTYPE,
  MANAGED_HEADER_SUBTYPE,
]);

/** Returns the index just past a JSON string token, even when it is invalid. */
function skipJsonStringToken(text: string, start: number): number | undefined {
  let escaped = false;
  for (let i = start + 1; i < text.length; i++) {
    const char = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === '\\') {
      escaped = true;
      continue;
    }
    if (char === '"') return i + 1;
  }
  return undefined;
}

/** Reads a JSON string starting at `start` (its opening quote). */
function readJsonStringAt(
  text: string,
  start: number,
): { value: string; next: number } | undefined {
  const next = skipJsonStringToken(text, start);
  if (next === undefined) return undefined;
  try {
    return {
      value: JSON.parse(text.slice(start, next)) as string,
      next,
    };
  } catch {
    return undefined;
  }
}

/** Returns the index just past a JSON value, or undefined when truncated. */
function skipJsonValue(text: string, start: number): number | undefined {
  const first = text[start];
  if (first === '"') return readJsonStringAt(text, start)?.next;
  if (first === '{' || first === '[') {
    const stack: string[] = [];
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
      const char = text[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (inString) {
        if (char === '\\') escaped = true;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') inString = true;
      else if (char === '{') stack.push('}');
      else if (char === '[') stack.push(']');
      else if (char === '}' || char === ']') {
        if (stack.pop() !== char) return undefined;
        if (stack.length === 0) return i + 1;
      }
    }
    return undefined;
  }
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (char === ',' || char === '}' || char === ']' || /\s/.test(char)) {
      return i;
    }
  }
  return undefined;
}

function skipJsonWhitespace(text: string, start: number): number {
  let i = start;
  while (i < text.length && /\s/.test(text[i])) i++;
  return i;
}

/* Accept only the observed user-message truncation shape, never an arbitrary
 * bounded prefix: a later key or glued record could still carry ownership.
 * A future field in the original record cannot be inferred from torn bytes. */
function classifyLine(line: string): LineShape {
  let index = skipJsonWhitespace(line, 0);
  if (line[index++] !== '{') return 'unknown';
  const firstKey = skipJsonWhitespace(line, index);
  let sawType = false;
  let nonSystem = false;
  const keys = new Set<string>();
  for (;;) {
    index = skipJsonWhitespace(line, index);
    if (index >= line.length) {
      // The write ended between members (including immediately after a
      // comma). A complete non-system type still rules out ownership.
      return sawType &&
        nonSystem &&
        !hasDuplicateOwnerFields(line) &&
        isJsonPrefix(line)
        ? 'torn-user'
        : 'unknown';
    }
    if (line[index] === '}' && index === firstKey) {
      return skipJsonWhitespace(line, index + 1) === line.length
        ? 'ordinary'
        : 'unknown';
    }
    if (line[index] !== '"') return 'unknown';
    const key = readJsonStringAt(line, index);
    if (!key) return 'unknown';
    if (keys.has(key.value)) return 'unknown';
    keys.add(key.value);
    index = skipJsonWhitespace(line, key.next);
    if (line[index++] !== ':') return 'unknown';
    index = skipJsonWhitespace(line, index);
    if (key.value === 'type') {
      if (line[index] !== '"') return 'unknown';
      const value = readJsonStringAt(line, index);
      if (!value) return 'unknown';
      sawType = true;
      nonSystem = value.value !== 'system';
      index = value.next;
    } else if (key.value === 'subtype') {
      if (line[index] !== '"') return 'unknown';
      const value = readJsonStringAt(line, index);
      if (!value) return 'unknown';
      // An owner subtype makes this line an ownership record whatever the
      // rest holds; any other subtype (`goal_runtime`, mid-turn) on a
      // non-system record cannot become one.
      if (OWNER_SUBTYPES.has(value.value)) return 'owner';
      index = value.next;
    } else {
      const next = skipJsonValue(line, index);
      if (next === undefined) {
        // The value is truncated mid-write. A record whose bytes already name
        // a non-system `type` can never become an ownership record (an owner
        // is always `type: "system"`), whatever the unwritten tail would have
        // added, so any well-formed truncation of it is safe to continue
        // past: the tear may land inside a payload string or a plain string
        // field such as `cwd`. A cut inside a key or scalar remains refused,
        // and an owner subtype read in full above already returned 'owner'.
        return sawType &&
          nonSystem &&
          !hasDuplicateOwnerFields(line) &&
          isValidTornValuePrefix(line, index)
          ? 'torn-user'
          : 'unknown';
      }
      index = next;
    }
    index = skipJsonWhitespace(line, index);
    if (index >= line.length) {
      // The outer object never closed: the line ends between keys or right
      // after a complete value. The bytes on disk name a non-system `type`
      // and no ownership field, so whatever the unwritten tail would have
      // added, it cannot turn this into an owner record — the record is safe
      // to continue past; anything else stays refused.
      return sawType &&
        nonSystem &&
        !hasDuplicateOwnerFields(line) &&
        isJsonPrefix(line)
        ? 'torn-user'
        : 'unknown';
    }
    if (line[index] === '}') {
      const rest = skipJsonWhitespace(line, index + 1);
      if (rest === line.length) return 'ordinary';
      return 'unknown';
    }
    if (line[index++] !== ',') return 'unknown';
  }
}

function isValidTornValuePrefix(line: string, valueStart: number): boolean {
  try {
    // The bytes before the value must form a valid object prefix. The value
    // itself must then be a valid JSON prefix too: an invalid escape such as
    // `\q` or a mismatched `}` closing a `[` is malformed data, not a crash
    // tear, and must not be accepted merely because `type` is non-system.
    JSON.parse(`${line.slice(0, valueStart)}null}`);
    return isJsonPrefix(line.slice(valueStart));
  } catch {
    return false;
  }
}

function isJsonPrefix(value: string): boolean {
  let index = 0;

  function skipWhitespace(): void {
    while (index < value.length && /\s/.test(value[index])) index++;
  }

  function parseString(): boolean {
    if (value[index] !== '"') return false;
    index++;
    while (index < value.length) {
      const char = value[index++];
      if (char === '"') return true;
      if (char !== '\\') continue;
      if (index >= value.length) return true;
      const escape = value[index++];
      if (escape === 'u') {
        for (let digit = 0; digit < 4; digit++) {
          if (index >= value.length) return true;
          if (!/[0-9a-fA-F]/.test(value[index])) return false;
          index++;
        }
      } else if (!'"\\/bfnrt'.includes(escape)) {
        return false;
      }
    }
    // EOF inside the string (including inside an escape) is a valid tear.
    return true;
  }

  function parseObject(): boolean {
    index++; // {
    skipWhitespace();
    if (index >= value.length) return true;
    if (value[index] === '}') {
      index++;
      return true;
    }
    for (;;) {
      if (index >= value.length) return true;
      if (!parseString()) return false;
      skipWhitespace();
      if (index >= value.length) return true;
      if (value[index++] !== ':') return false;
      skipWhitespace();
      if (index >= value.length) return true;
      if (!parseValue()) return false;
      skipWhitespace();
      if (index >= value.length) return true;
      if (value[index] === '}') {
        index++;
        return true;
      }
      if (value[index++] !== ',') return false;
      skipWhitespace();
      if (index >= value.length) return true;
      // A trailing comma cannot be repaired by completing the write.
      if (value[index] === '}') return false;
    }
  }

  function parseArray(): boolean {
    index++; // [
    skipWhitespace();
    if (index >= value.length) return true;
    if (value[index] === ']') {
      index++;
      return true;
    }
    for (;;) {
      if (index >= value.length) return true;
      if (!parseValue()) return false;
      skipWhitespace();
      if (index >= value.length) return true;
      if (value[index] === ']') {
        index++;
        return true;
      }
      if (value[index++] !== ',') return false;
      skipWhitespace();
      if (index >= value.length) return true;
      if (value[index] === ']') return false;
    }
  }

  function parseLiteral(literal: string): boolean {
    for (let offset = 0; offset < literal.length; offset++) {
      if (index >= value.length) return true;
      if (value[index++] !== literal[offset]) return false;
    }
    return true;
  }

  function parseNumber(): boolean {
    if (value[index] === '-') {
      index++;
      if (index >= value.length) return true;
    }
    if (value[index] === '0') {
      index++;
      if (/[0-9]/.test(value[index] ?? '')) return false;
    } else if (/[1-9]/.test(value[index] ?? '')) {
      while (/[0-9]/.test(value[index] ?? '')) index++;
    } else {
      return false;
    }
    if (value[index] === '.') {
      index++;
      if (index >= value.length) return true;
      if (!/[0-9]/.test(value[index])) return false;
      while (/[0-9]/.test(value[index] ?? '')) index++;
    }
    if (value[index] === 'e' || value[index] === 'E') {
      index++;
      if (value[index] === '+' || value[index] === '-') index++;
      if (index >= value.length) return true;
      if (!/[0-9]/.test(value[index])) return false;
      while (/[0-9]/.test(value[index] ?? '')) index++;
    }
    return true;
  }

  function parseValue(): boolean {
    skipWhitespace();
    if (index >= value.length) return true;
    if (value[index] === '"') return parseString();
    if (value[index] === '{') return parseObject();
    if (value[index] === '[') return parseArray();
    if (value[index] === 't') return parseLiteral('true');
    if (value[index] === 'f') return parseLiteral('false');
    if (value[index] === 'n') return parseLiteral('null');
    if (value[index] === '-' || /[0-9]/.test(value[index])) {
      return parseNumber();
    }
    return false;
  }

  if (!parseValue()) return false;
  skipWhitespace();
  return index === value.length;
}

function hasDuplicateOwnerFields(line: string): boolean {
  const scopes: Array<Set<string> | undefined> = [];
  const ownerFields = new Set([
    'type',
    'subtype',
    'systemPayload',
    'version',
    'engine',
  ]);
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '{') scopes.push(new Set());
    else if (line[i] === '[') scopes.push(undefined);
    else if (line[i] === '}' || line[i] === ']') scopes.pop();
    else if (line[i] === '"') {
      const next = skipJsonStringToken(line, i);
      if (next === undefined) break;
      let tokenValue: string | undefined;
      try {
        tokenValue = JSON.parse(line.slice(i, next)) as string;
      } catch {
        // A closed but invalid string cannot be a key, but later keys in the
        // same physical line may still carry ownership evidence.
      }
      i = next - 1;
      if (tokenValue === undefined) continue;
      const keys = scopes[scopes.length - 1];
      if (
        !keys ||
        line[skipJsonWhitespace(line, next)] !== ':' ||
        !ownerFields.has(tokenValue)
      )
        continue;
      if (keys.has(tokenValue)) return true;
      keys.add(tokenValue);
    }
  }
  return false;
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
  // it to its newline or EOF; when the line itself exceeds the read bound,
  // classify the readable prefix instead of refusing every later append —
  // the per-line loop below still refuses that prefix if it could hide
  // ownership, matching the config-side evidence reader, which maps the same
  // over-bound read to "no Managed evidence in view".
  if (headLength < Number(stats.size)) {
    const lastNewline = head.lastIndexOf(10);
    const lineStart = lastNewline + 1;
    const boundary = readBoundaryLine(fd, lineStart, Number(stats.size));
    if (boundary !== undefined) {
      linesToInspect[linesToInspect.length - 1] = boundary;
    }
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
    const shape = classifyLine(line);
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
): Promise<void> {
  const lock = lockFor(filePath);
  try {
    await lock.runExclusive(async () => {
      // JSON.stringify returns undefined for `undefined`/function/symbol
      // inputs, which cannot be a transcript record; guard it explicitly.
      const serialized: string | undefined = JSON.stringify(value);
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
      if (Buffer.byteLength(serialized, 'utf8') > MAX_INSPECTED_LINE_BYTES) {
        throw new SessionTranscriptRecordTooLargeError(
          sessionId,
          MAX_INSPECTED_LINE_BYTES,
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
