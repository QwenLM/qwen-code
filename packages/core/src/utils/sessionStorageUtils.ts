/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Portable session storage utilities for efficient session metadata reading.
 *
 * Provides string-level JSON field extraction (no full parse) and head/tail
 * file reading for fast session metadata access on large JSONL files.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import * as path from 'node:path';
import { getProjectHash } from './paths.js';
import {
  _recoverObjectsFromLine,
  parseLineTolerantWithIntegrity,
} from './jsonl-utils.js';
import { openSyncNoFollow } from './no-follow-open.js';
import { hasVerifiableInode } from './file-identity.js';
import {
  classifyTranscriptLine,
  EXECUTION_ENGINE_SUBTYPE,
  MANAGED_HEADER_SUBTYPE,
  SESSION_TRANSCRIPT_MAX_LINE_BYTES,
} from './transcript-line-classifier.js';
import {
  readLocalJournalBytes,
  readLocalJournalHeader,
  readLocalSnapshotDomainBody,
} from './local-managed-journal-snapshot.js';
import { ManagedSessionRecordError } from './managed-session-format.js';

const MANAGED_HEADER_MARKER = `"subtype":"${MANAGED_HEADER_SUBTYPE}"`;

/** Size of the head/tail buffer for lite metadata reads (64KB). */
export const LITE_READ_BUF_SIZE = 64 * 1024;
/** Maximum physical transcript line inspected for ownership evidence. */
export { SESSION_TRANSCRIPT_MAX_LINE_BYTES };

function readLatestTailIfGrown(
  fd: number,
  previousSize: number,
  buffer: Buffer,
): { text: string; size: number } | undefined {
  const currentSize = fs.fstatSync(fd).size;
  if (currentSize <= previousSize) return undefined;

  const tailLength = Math.min(currentSize, LITE_READ_BUF_SIZE);
  const tailOffset = currentSize - tailLength;
  const tailBytes = fs.readSync(fd, buffer, 0, tailLength, tailOffset);
  if (tailBytes <= 0) return undefined;

  return {
    text: buffer.toString('utf-8', 0, tailBytes),
    size: currentSize,
  };
}

// ---------------------------------------------------------------------------
// JSON string field extraction — no full parse, works on truncated lines
// ---------------------------------------------------------------------------

/**
 * Unescape a JSON string value extracted as raw text.
 * Only allocates a new string when escape sequences are present.
 */
export function unescapeJsonString(raw: string): string {
  if (!raw.includes('\\')) return raw;
  try {
    return JSON.parse(`"${raw}"`);
  } catch {
    return raw;
  }
}

interface JsonStringFieldMatch {
  keyOffset: number;
  valueStart: number;
  valueEnd: number;
  nextSearchOffset: number;
}

function isInlineJsonWhitespace(char: string | undefined): boolean {
  return char === ' ' || char === '\t';
}

function findNextJsonStringField(
  text: string,
  key: string,
  searchFrom: number,
): JsonStringFieldMatch | undefined {
  const quotedKey = `"${key}"`;
  let keyOffset = text.indexOf(quotedKey, searchFrom);

  fieldSearch: while (keyOffset >= 0) {
    let i = keyOffset + quotedKey.length;
    while (isInlineJsonWhitespace(text[i])) i++;

    if (text[i] !== ':') {
      keyOffset = text.indexOf(quotedKey, keyOffset + 1);
      continue;
    }

    i++;
    while (isInlineJsonWhitespace(text[i])) i++;

    if (text[i] !== '"') {
      keyOffset = text.indexOf(quotedKey, keyOffset + 1);
      continue;
    }

    const valueStart = i + 1;
    i = valueStart;
    while (i < text.length) {
      if (text[i] === '\n' || text[i] === '\r') {
        keyOffset = text.indexOf(quotedKey, keyOffset + 1);
        continue fieldSearch;
      }
      if (text[i] === '\\') {
        const nextChar = text[i + 1];
        if (nextChar === undefined || nextChar === '\n' || nextChar === '\r') {
          keyOffset = text.indexOf(quotedKey, keyOffset + 1);
          continue fieldSearch;
        }
        i += 2;
        continue;
      }
      if (text[i] === '"') {
        return {
          keyOffset,
          valueStart,
          valueEnd: i,
          nextSearchOffset: i + 1,
        };
      }
      i++;
    }

    return undefined;
  }

  return undefined;
}

/**
 * Extracts a simple JSON string field value from raw text without full parsing.
 * Allows same-line spaces/tabs around the colon.
 * Returns the first match, or undefined if not found.
 */
export function extractJsonStringField(
  text: string,
  key: string,
): string | undefined {
  const match = findNextJsonStringField(text, key, 0);
  return match
    ? unescapeJsonString(text.slice(match.valueStart, match.valueEnd))
    : undefined;
}

/**
 * Like extractJsonStringField but finds the LAST well-formed occurrence of
 * `primaryKey` and returns every `otherKeys` value extracted from THAT SAME
 * line. Two separate `extractLastJsonStringField` calls can land on different
 * records when an older line contains only one of the fields — this function
 * guarantees the returned fields all come from the same record.
 *
 * Validation: a primary-key match counts only when its string value has a
 * proper closing quote. A crash-truncated trailing record (`"customTitle":"x`
 * with no closing `"`) is ignored — otherwise it could "win" the latest-match
 * race and cause the function to extract secondaries from a partial line
 * where they don't appear.
 *
 * When `lineContains` is provided, only lines containing that substring are
 * considered matches (same semantics as the single-field version).
 */
export function extractLastJsonStringFields(
  text: string,
  primaryKey: string,
  otherKeys: string[],
  lineContains?: string,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = { [primaryKey]: undefined };
  for (const k of otherKeys) out[k] = undefined;

  let bestPrimaryValue: string | undefined;
  let bestLineStart = -1;
  let bestLineEnd = -1;
  let bestOffset = -1;

  let searchFrom = 0;
  while (true) {
    const match = findNextJsonStringField(text, primaryKey, searchFrom);
    if (!match) break;
    searchFrom = match.nextSearchOffset;

    // Keep metadata matches on the same JSONL record.
    const lineStart = text.lastIndexOf('\n', match.keyOffset) + 1;
    const eol = text.indexOf('\n', match.keyOffset);
    const lineEnd = eol < 0 ? text.length : eol;
    if (lineContains) {
      const line = text.slice(lineStart, lineEnd);
      if (!line.includes(lineContains)) continue;
    }

    // We accept this match; keep it if it's the latest so far.
    if (match.keyOffset > bestOffset) {
      bestOffset = match.keyOffset;
      bestLineStart = lineStart;
      bestLineEnd = lineEnd;
      bestPrimaryValue = unescapeJsonString(
        text.slice(match.valueStart, match.valueEnd),
      );
    }
  }

  if (bestOffset < 0) return out;
  out[primaryKey] = bestPrimaryValue;
  const line = text.slice(bestLineStart, bestLineEnd);
  for (const k of otherKeys) {
    out[k] = extractJsonStringField(line, k);
  }
  return out;
}

/**
 * The outcome of scanning for a field on the LAST line carrying a marker.
 * Distinguishes "the newest record omits this field" from "no such record
 * was in view" — a difference `extractLastJsonStringField` erases, because
 * it keeps looking at older lines until some line does carry the field.
 */
export interface LastMatchingLineField {
  /** A line containing the marker was found in the scanned text. */
  matched: boolean;
  /** The field's value on that line — `undefined` when the line omits it. */
  value: string | undefined;
}

export type MatchingRecordFieldReader = (
  record: unknown,
) => LastMatchingLineField;

/**
 * Outcome of {@link readLastMatchingLineFieldSync}. A miss is not one thing:
 * only `absent` proves the record does not exist, and callers that would
 * otherwise fall back to a weaker source need to tell the three apart.
 */
export type LastMatchingLineScan =
  | { matched: true; value: string | undefined }
  | {
      matched: false;
      /**
       * - `absent` — the whole file was scanned and carries no such line.
       * - `out-of-window` — the file is larger than the scan window and the
       *   line is not in the tail; a newer record may exist out of reach.
       * - `unreadable` — the file could not be stat'ed, opened, or read.
       */
      reason: 'absent' | 'out-of-window' | 'unreadable';
    };

/**
 * Reads `key` from the LAST line containing `lineContains`, instead of the
 * last occurrence of `key` across every matching line.
 *
 * For lifecycle records this is the only correct reading. A record set where
 * a later entry legitimately drops the field — a `goal_state` record for a
 * cleared Goal carries `goal: null` and no `objective` — must not be read as
 * "the field is still whatever the previous record said". `matched: true`
 * with `value: undefined` is that answer, and it is different from
 * `matched: false`, which means no such record was in view at all.
 * A crash-truncated line that starts the field but never closes its string is
 * skipped; a well-formed matching line that omits the field remains decisive.
 *
 * A leading partial line contributes only a complete suffix record. Its
 * truncated outer record cannot win, but a later record glued onto that
 * prefix remains recoverable.
 *
 * `readRecordField` lets lifecycle callers interpret complete candidates
 * with their authoritative parser. When that parser is present, a malformed
 * newest marker is decisive and cannot expose an older lifecycle value.
 */
export function extractJsonStringFieldFromLastMatchingLine(
  text: string,
  lineContains: string,
  key: string,
  wholeLines = false,
  recordMatches?: (record: unknown) => boolean,
  readRecordField?: MatchingRecordFieldReader,
): LastMatchingLineField {
  const canStartRecoveredSuffix = (line: string, recordStart: number) => {
    const previous = line.slice(0, recordStart).trimEnd().at(-1);
    if (previous === '[' || previous === ',' || previous === ':') return false;

    let depth = 0;
    let inString = false;
    let escape = false;
    for (let i = 0; i < recordStart; i++) {
      const char = line[i];
      if (escape) {
        escape = false;
      } else if (inString) {
        if (char === '\\') escape = true;
        else if (char === '"') inString = false;
      } else if (char === '"') {
        inString = true;
      } else if (char === '{' || char === '[') {
        depth++;
      } else if (char === '}' || char === ']') {
        depth = Math.max(0, depth - 1);
      }
    }
    return inString || depth === 0;
  };

  const readParsedRecord = (
    parsed: unknown,
    record: string,
  ): LastMatchingLineField | undefined => {
    if (readRecordField) {
      const field = readRecordField(parsed);
      return field.matched ? field : undefined;
    }
    if (recordMatches && !recordMatches(parsed)) return undefined;
    return {
      matched: true,
      value: extractJsonStringField(record, key),
    };
  };

  let searchFrom = text.length;
  while (searchFrom > 0) {
    const hit = text.lastIndexOf(lineContains, searchFrom - 1);
    if (hit < 0) break;
    const lineStart = text.lastIndexOf('\n', hit) + 1;
    const eol = text.indexOf('\n', hit);
    const line = text.slice(lineStart, eol < 0 ? text.length : eol);
    const leadingPartial = !wholeLines && lineStart === 0;
    if (!leadingPartial) {
      try {
        const parsed = JSON.parse(line);
        const field = readParsedRecord(parsed, line);
        if (field) return field;
        searchFrom = lineStart;
        continue;
      } catch {
        // Recover complete records from a malformed physical line below.
      }
    }

    let markerOffset = line.lastIndexOf(lineContains);
    let authoritativeMarkerOffset = markerOffset;
    while (markerOffset >= 0) {
      const recordStart = line.lastIndexOf('{', markerOffset);
      if (recordStart >= 0 && canStartRecoveredSuffix(line, recordStart)) {
        try {
          const parsed = JSON.parse(line.slice(recordStart));
          const record = JSON.stringify(parsed);
          if (record.includes(lineContains)) {
            const field = readParsedRecord(parsed, record);
            if (field) return field;
          }
        } catch {
          // The marker does not belong to a complete suffix record.
        }
      }
      markerOffset =
        markerOffset === 0
          ? -1
          : line.lastIndexOf(lineContains, markerOffset - 1);
    }

    if (!leadingPartial) {
      const recovered = _recoverObjectsFromLine<unknown>(line);
      for (let i = recovered.length - 1; i >= 0; i--) {
        const parsed = recovered[i];
        const record = JSON.stringify(parsed);
        if (record.includes(lineContains)) {
          if (readRecordField) {
            const recordOffset = line.lastIndexOf(record);
            if (
              recordOffset < 0 ||
              recordOffset + record.lastIndexOf(lineContains) !==
                authoritativeMarkerOffset
            ) {
              continue;
            }
          }
          const field = readParsedRecord(parsed, record);
          if (field) return field;
          if (readRecordField) {
            authoritativeMarkerOffset = line.lastIndexOf(
              lineContains,
              authoritativeMarkerOffset - 1,
            );
          }
        }
      }
    }

    if (readRecordField) {
      return { matched: true, value: undefined };
    }

    searchFrom = lineStart;
  }
  return { matched: false, value: undefined };
}

/**
 * File-level counterpart of
 * {@link extractJsonStringFieldFromLastMatchingLine}: reads the marker's
 * last line from the tail window only.
 *
 * There is deliberately no head-window fallback. {@link
 * readLastJsonStringFieldSync} can fall back because a title read only ever
 * gets *staler*, never wrong: the head copy of a title is a title the
 * session really had. A lifecycle field is different — a head-window hit on
 * a file larger than the window means an unknown number of later records,
 * including the one that cleared the state, are unreadable, so the value
 * cannot be trusted. `reason: 'absent'` reports that the scan saw the whole
 * file, which is what lets a caller tell "no such record exists" from "no
 * such record was reachable".
 *
 * Worst-case I/O: 1 × LITE_READ_BUF_SIZE per file (plus one re-read when a
 * concurrent writer grows the file, matching the sibling reader's bound).
 */
export function readLastMatchingLineFieldSync(
  filePath: string,
  lineContains: string,
  key: string,
  scratchBuffer?: Buffer,
  recordMatches?: (record: unknown) => boolean,
  readRecordField?: MatchingRecordFieldReader,
): LastMatchingLineScan {
  let fd: number | undefined;
  try {
    const stats = fs.statSync(filePath);
    const fileSize = stats.size;
    if (fileSize === 0) return { matched: false, reason: 'absent' };

    fd = openSyncNoFollow(filePath);
    const buffer =
      scratchBuffer && scratchBuffer.length >= LITE_READ_BUF_SIZE
        ? scratchBuffer
        : Buffer.alloc(LITE_READ_BUF_SIZE);

    const scanTail = (tail: {
      text: string;
      size: number;
    }): LastMatchingLineScan => {
      const hit = extractJsonStringFieldFromLastMatchingLine(
        tail.text,
        lineContains,
        key,
        tail.size <= LITE_READ_BUF_SIZE,
        recordMatches,
        readRecordField,
      );
      if (hit.matched) return { matched: true, value: hit.value };
      return tail.size <= LITE_READ_BUF_SIZE
        ? { matched: false, reason: 'absent' }
        : { matched: false, reason: 'out-of-window' };
    };

    const firstTail = readLatestTailIfGrown(fd, 0, buffer);
    if (!firstTail) return { matched: false, reason: 'unreadable' };
    const fromTail = scanTail(firstTail);
    if (fromTail.matched) return fromTail;

    // A concurrent writer may have appended a newer lifecycle record between
    // the stat and the read; one bounded re-read catches it.
    const grownTail = readLatestTailIfGrown(fd, firstTail.size, buffer);
    if (grownTail) {
      const fromGrownTail = scanTail(grownTail);
      if (fromGrownTail.matched) return fromGrownTail;
      if (
        fromTail.reason === 'absent' &&
        fromGrownTail.reason === 'out-of-window' &&
        grownTail.size - firstTail.size <= LITE_READ_BUF_SIZE
      ) {
        return { matched: false, reason: 'absent' };
      }
      return fromGrownTail;
    }

    return fromTail;
  } catch {
    return { matched: false, reason: 'unreadable' };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // best-effort: the result is already decided
      }
    }
  }
}

/**
 * Like extractJsonStringField but finds the LAST occurrence.
 * Useful for fields that are appended (customTitle, aiTitle, etc.)
 * where the most recent entry should win.
 *
 * When `lineContains` is provided, only matches on lines that also contain
 * the given substring are considered. This prevents false matches from user
 * content that happens to contain the same key pattern.
 */
export function extractLastJsonStringField(
  text: string,
  key: string,
  lineContains?: string,
): string | undefined {
  let lastValue: string | undefined;
  let lastOffset = -1;
  let searchFrom = 0;
  while (true) {
    const match = findNextJsonStringField(text, key, searchFrom);
    if (!match) break;
    searchFrom = match.nextSearchOffset;

    // If lineContains is specified, verify the current line contains it
    if (lineContains) {
      const lineStart = text.lastIndexOf('\n', match.keyOffset) + 1;
      const lineEnd = text.indexOf('\n', match.keyOffset);
      const line = text.slice(lineStart, lineEnd < 0 ? text.length : lineEnd);
      if (!line.includes(lineContains)) {
        continue;
      }
    }

    if (match.keyOffset > lastOffset) {
      lastValue = unescapeJsonString(
        text.slice(match.valueStart, match.valueEnd),
      );
      lastOffset = match.keyOffset;
    }
  }
  return lastValue;
}

// ---------------------------------------------------------------------------
// File I/O — tail-first scan with head-window fallback
// ---------------------------------------------------------------------------

/**
 * Reads a JSON string field value from a JSONL file, returning the latest
 * occurrence (last in file order).
 *
 * Two bounded windows, never a full-file scan:
 *   1. Scan the last LITE_READ_BUF_SIZE bytes of the file. This is the
 *      common path because `ChatRecordingService` re-anchors metadata
 *      records to EOF every 32KB (the title re-anchor threshold, below
 *      the tail-window size) and on every lifecycle event (turn end,
 *      session switch, shutdown, resume).
 *   2. If the tail has no match, scan the FIRST LITE_READ_BUF_SIZE bytes
 *      of the file. The metadata record set on a brand-new session lands
 *      near offset 0 before any user/assistant turns push it forward, so
 *      the head window catches the legacy case where a session was
 *      created on a build prior to the re-anchor invariant.
 *
 * If neither window contains the field, returns `undefined`. Callers
 * that need a stronger guarantee must arrange for the writer to
 * maintain the head-or-tail invariant — by design we never trade
 * picker latency for completeness here.
 *
 * Normal worst-case I/O: 2 × LITE_READ_BUF_SIZE = 128KB per file.
 * If a concurrent writer grows the file between the initial stat and a
 * tail miss, we do one extra latest-tail read to catch a fresh EOF anchor
 * while preserving a fixed retry bound.
 *
 * @param lineContains Optional substring that must appear on the same line
 *   as the matched field. See {@link extractLastJsonStringField}.
 * @param scratchBuffer Optional caller-owned Buffer reused across many
 *   files in the same listing pass. Must be at least
 *   {@link LITE_READ_BUF_SIZE} bytes; only the leading `length` bytes
 *   are touched and decoded each call, so old data past the read region
 *   is never observed (we never read past the bytes we just wrote).
 *   The same buffer backs both the tail and head reads — they happen
 *   sequentially, so reuse is safe. When omitted, the function
 *   allocates per-call — preserves the simple call site for one-off
 *   reads (rename, single-session lookup) while letting `listSessions`
 *   skip the per-file alloc.
 */
export function readLastJsonStringFieldSync(
  filePath: string,
  key: string,
  lineContains?: string,
  scratchBuffer?: Buffer,
): string | undefined {
  let fd: number | undefined;
  try {
    const stats = fs.statSync(filePath);
    const fileSize = stats.size;
    if (fileSize === 0) return undefined;

    // O_NOFOLLOW (or the compensating identity check where the flag does
    // not exist, e.g. Windows) refuses a symlink planted over the session
    // file — defense in depth so a planted link can't redirect a metadata
    // read to an unrelated file (#8227).
    fd = openSyncNoFollow(filePath);

    // Phase 1: tail window — fast path. This is where every well-behaved
    // session keeps its current title (ChatRecordingService re-anchors
    // it within the tail window).
    const tailLength = Math.min(fileSize, LITE_READ_BUF_SIZE);
    const tailOffset = fileSize - tailLength;
    const buffer =
      scratchBuffer && scratchBuffer.length >= LITE_READ_BUF_SIZE
        ? scratchBuffer
        : Buffer.alloc(LITE_READ_BUF_SIZE);
    const tailBytes = fs.readSync(fd, buffer, 0, tailLength, tailOffset);
    if (tailBytes > 0) {
      const tailText = buffer.toString('utf-8', 0, tailBytes);
      const tailHit = extractLastJsonStringField(tailText, key, lineContains);
      if (tailHit !== undefined) {
        return tailHit;
      }
    }

    const grownTail = readLatestTailIfGrown(fd, fileSize, buffer);
    if (grownTail !== undefined) {
      const grownHit = extractLastJsonStringField(
        grownTail.text,
        key,
        lineContains,
      );
      if (grownHit !== undefined) {
        return grownHit;
      }
    }

    // If the whole file fit in the tail window, head == tail; nothing more
    // to do.
    if (tailOffset === 0) return undefined;

    // Phase 2: head window — fallback for legacy sessions and the
    // edge case where the title got written near offset 0 and the
    // re-anchor invariant hasn't kicked in yet (e.g. a session
    // recorded by a build that predates the re-anchor logic).
    const headLength = Math.min(fileSize, LITE_READ_BUF_SIZE);
    const headBytes = fs.readSync(fd, buffer, 0, headLength, 0);
    if (headBytes > 0) {
      const rawHead = buffer.toString('utf-8', 0, headBytes);
      // Drop the trailing partial line: a record that started inside the
      // head window but whose closing quote lives past 64KB would be
      // silently skipped by the extractor (no terminating `"` before EOS).
      // For boundary-straddling pre-invariant records, that means the title
      // is lost. Truncating at the last newline keeps us on whole lines.
      const headText =
        headBytes < fileSize
          ? rawHead.slice(0, rawHead.lastIndexOf('\n') + 1)
          : rawHead;
      const headHit = extractLastJsonStringField(headText, key, lineContains);
      if (headHit !== undefined) {
        return headHit;
      }
    }

    return undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // best-effort: we already have our result (or decided there is none)
      }
    }
  }
}

/**
 * Like {@link readLastJsonStringFieldSync} but extracts multiple fields from
 * the same matching line atomically (single file scan, consistent pair).
 *
 * The primary key determines the "winning" line (latest occurrence on a line
 * that also contains `lineContains`). Every other requested field is pulled
 * from that same line — never from an earlier or later record — so callers
 * get a consistent record snapshot. Useful when a record pairs a payload
 * field with its metadata (e.g. `customTitle` + `titleSource`).
 *
 * Missing fields (primary or secondary) appear in the returned object with
 * value `undefined`. I/O errors yield `undefined` for every key.
 */
export function readLastJsonStringFieldsSync(
  filePath: string,
  primaryKey: string,
  otherKeys: string[],
  lineContains?: string,
  scratchBuffer?: Buffer,
): Record<string, string | undefined> {
  const emptyResult: Record<string, string | undefined> = {};
  emptyResult[primaryKey] = undefined;
  for (const k of otherKeys) emptyResult[k] = undefined;

  let fd: number | undefined;
  try {
    const stats = fs.statSync(filePath);
    const fileSize = stats.size;
    if (fileSize === 0) return emptyResult;

    // O_NOFOLLOW (or the compensating identity check where the flag does
    // not exist, e.g. Windows) refuses a symlink planted over the session
    // file — defense in depth so a planted link can't redirect a metadata
    // read to an unrelated file (#8227).
    fd = openSyncNoFollow(filePath);

    // Phase 1: tail window fast path. See the single-field variant for
    // the head-or-tail invariant and buffer-pool semantics.
    const tailLength = Math.min(fileSize, LITE_READ_BUF_SIZE);
    const tailOffset = fileSize - tailLength;
    const buffer =
      scratchBuffer && scratchBuffer.length >= LITE_READ_BUF_SIZE
        ? scratchBuffer
        : Buffer.alloc(LITE_READ_BUF_SIZE);
    const tailBytes = fs.readSync(fd, buffer, 0, tailLength, tailOffset);
    if (tailBytes > 0) {
      const tailText = buffer.toString('utf-8', 0, tailBytes);
      const hit = extractLastJsonStringFields(
        tailText,
        primaryKey,
        otherKeys,
        lineContains,
      );
      if (hit[primaryKey] !== undefined) return hit;
    }

    const grownTail = readLatestTailIfGrown(fd, fileSize, buffer);
    if (grownTail !== undefined) {
      const hit = extractLastJsonStringFields(
        grownTail.text,
        primaryKey,
        otherKeys,
        lineContains,
      );
      if (hit[primaryKey] !== undefined) return hit;
    }

    if (tailOffset === 0) return emptyResult;

    // Phase 2: head window — fallback for legacy sessions written
    // before the title-anchor invariant existed.
    const headLength = Math.min(fileSize, LITE_READ_BUF_SIZE);
    const headBytes = fs.readSync(fd, buffer, 0, headLength, 0);
    if (headBytes > 0) {
      const rawHead = buffer.toString('utf-8', 0, headBytes);
      // Truncate to whole lines — see the single-field variant for why.
      const headText =
        headBytes < fileSize
          ? rawHead.slice(0, rawHead.lastIndexOf('\n') + 1)
          : rawHead;
      const hit = extractLastJsonStringFields(
        headText,
        primaryKey,
        otherKeys,
        lineContains,
      );
      if (hit[primaryKey] !== undefined) return hit;
    }

    return emptyResult;
  } catch {
    return emptyResult;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // best-effort
      }
    }
  }
}

export function readSessionTitleInfoFromFileSync(
  filePath: string,
  scratchBuffer?: Buffer,
): { title?: string; source?: 'auto' | 'manual' } {
  const hit = readLastJsonStringFieldsSync(
    filePath,
    'customTitle',
    ['titleSource'],
    '"subtype":"custom_title"',
    scratchBuffer,
  );
  const title = hit['customTitle'];
  if (!title) return {};
  const rawSource = hit['titleSource'];
  const source =
    rawSource === 'auto' || rawSource === 'manual' ? rawSource : undefined;
  return { title, source };
}

/**
 * The Managed session key for a locally stored session.
 *
 * The key addresses both the log's records and the resource bodies they
 * reference, so the writer and every reader must derive it identically -- a
 * second derivation that disagreed would leave published bodies unreadable.
 * Structurally a `ManagedSessionKey`, defined here so `utils/` stays a leaf.
 */
export function localManagedSessionKey(
  projectRoot: string,
  sessionId: string,
): { tenantId: string; workspaceId: string; sessionId: string } {
  return {
    tenantId: 'local',
    workspaceId: getProjectHash(projectRoot),
    sessionId,
  };
}

/**
 * Session-owned Managed resources live beside the session under the controlled
 * runtime base directory. Defined here so `utils/` stays a leaf layer and the
 * resource store and this reader cannot drift apart.
 */
export function managedSessionResourceRoot(
  runtimeBaseDir: string,
  sessionId: string,
): string {
  if (!isSinglePathSegment(sessionId)) {
    throw new Error('sessionId must be a single path segment.');
  }
  return path.join(runtimeBaseDir, 'resources', sessionId);
}

/**
 * Checked directly rather than through `path.basename` so the guard holds even
 * where `node:path` is stubbed, and so it cannot be weakened by a platform's
 * separator handling.
 */
export function isSinglePathSegment(value: string): boolean {
  return (
    value.length > 0 && !/[/\\]/.test(value) && value !== '.' && value !== '..'
  );
}

const MANAGED_METADATA_MARKER = '"domain":"session_metadata"';
const MANAGED_SOURCE_MARKER = '"domain":"session_source"';

function lastCommittedDomainLine(
  text: string,
  marker: string,
): string | undefined {
  const lines = text.split('\n');
  lines.pop();
  let committed: { firstSequence: number; lastSequence: number } | undefined;
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index];
    const record = JSON.parse(line) as {
      subtype?: string;
      managedSession?: {
        firstSequence?: number;
        lastSequence?: number;
        eventCount?: number;
        sequence?: number;
        kind?: string;
      };
    };
    const body = record.managedSession;
    if (record.subtype === 'managed_session_commit_v1') {
      const first = body?.firstSequence;
      const last = body?.lastSequence;
      committed =
        Number.isSafeInteger(first) &&
        Number.isSafeInteger(last) &&
        first! > 0 &&
        last! >= first! &&
        body?.eventCount === last! - first! + 1
          ? { firstSequence: first!, lastSequence: last! }
          : undefined;
    } else if (
      committed !== undefined &&
      record.subtype === 'managed_session_event_v1' &&
      body?.kind === 'domain.committed' &&
      Number.isSafeInteger(body.sequence) &&
      body.sequence! >= committed.firstSequence &&
      body.sequence! <= committed.lastSequence &&
      line.includes(marker)
    ) {
      return line;
    }
  }
  return undefined;
}

/**
 * True when the transcript carries a Managed Session header.
 *
 * A positive identification, unlike the execution-engine reader, which reports
 * `unavailable` for any transcript with a completeness diagnostic and so cannot
 * gate legacy-only operations without regressing legacy sessions.
 *
 * The header must parse as a record of its own subtype: literal marker text
 * left in a legacy line by an interrupted or glued append does not make the
 * transcript Managed.
 */
export function isManagedSessionTranscriptSync(
  filePath: string,
  scratchBuffer?: Buffer,
): boolean {
  const head = readTranscriptHeadSync(filePath, scratchBuffer);
  if (head === undefined) return false;
  if (headCarriesManagedHeader(head, filePath)) return true;
  try {
    return readLocalJournalHeader(filePath) !== undefined;
  } catch {
    return false;
  }
}

/** True for a parsed record that is itself the Managed Session header. */
function isManagedHeaderRecord(record: unknown): boolean {
  if (!record || typeof record !== 'object') return false;
  const { type, subtype } = record as Record<string, unknown>;
  return type === 'system' && subtype === MANAGED_HEADER_SUBTYPE;
}

/**
 * The first Managed header record of the head, when one parses. Lines are
 * parsed the way the owner reader parses them — a `\u`-spelled marker
 * counts, raw marker text inside an unparseable or glued line does not.
 */
function findManagedHeaderRecord(
  head: string,
  filePath: string,
): Record<string, unknown> | undefined {
  for (const line of head.split('\n')) {
    if (!line.includes(MANAGED_HEADER_MARKER) && !line.includes('\\u')) {
      continue;
    }
    const record = parseLineTolerantWithIntegrity(line, filePath).records.find(
      isManagedHeaderRecord,
    );
    if (record !== undefined) return record as Record<string, unknown>;
  }
  return undefined;
}

function headCarriesManagedHeader(head: string, filePath: string): boolean {
  return findManagedHeaderRecord(head, filePath) !== undefined;
}

/**
 * True when the transcript positively identifies as owned by the Managed
 * engine: it carries the Managed Session header, or an execution-engine owner
 * record naming `managed`. A large first owner may extend beyond the display
 * window, so it is read as one bounded control record when needed.
 *
 * Lines are parsed the way the owner reader parses them, so an owner record
 * that parses whole counts even when another record shares its line. A line
 * is parsed only when it could name the owner subtype: literally, or through a
 * `\u` escape, the only JSON escape that can spell its letters and
 * underscores.
 *
 * Gates executing, recording, renaming and forking a session with Legacy.
 * Operations that depend on the Managed Session log format use
 * {@link isManagedSessionTranscriptSync}: an owner record alone is no log.
 */
export function isManagedExecutionTranscriptSync(filePath: string): boolean {
  return readManagedExecutionEvidenceSync(filePath) === true;
}

/**
 * The evidence {@link isManagedExecutionTranscriptSync} looks for, telling a
 * transcript whose head cannot be read or verified (`undefined`) apart from
 * one with no Managed evidence (`false`).
 */
export function readManagedExecutionEvidenceSync(
  filePath: string,
  { strictReadBound = false }: { strictReadBound?: boolean } = {},
): boolean | undefined {
  // Reject non-regular directory entries *before* opening, then open
  // non-blocking so a FIFO swapped in behind the lstat cannot hang the open;
  // the fstat below rejects it. The fd's identity is also compared against
  // the lstat, so a regular-file replacement is classified as unverifiable
  // rather than silently classified from the wrong inode.
  let before: fs.BigIntStats;
  try {
    before = fs.lstatSync(filePath, { bigint: true });
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? false
      : undefined;
  }
  if (
    !before.isFile() ||
    before.isSymbolicLink() ||
    !hasVerifiableInode(before.ino)
  ) {
    return undefined;
  }
  let fd: number | undefined;
  try {
    fd = openSyncNoFollow(filePath, { nonBlocking: true });
    const stats = fs.fstatSync(fd, { bigint: true });
    if (
      !stats.isFile() ||
      !hasVerifiableInode(stats.ino) ||
      stats.dev !== before.dev ||
      stats.ino !== before.ino
    ) {
      return undefined;
    }
    // A zero-length transcript has no ownership evidence: `false`, matching
    // the documented contract, so `Config.finishManagedWriter` can release
    // the lease of a failed Managed activation against an empty transcript.
    if (stats.size === 0n) return false;
    return readManagedExecutionEvidenceFromFdSync(
      fd,
      filePath,
      strictReadBound,
    );
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? false
      : undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* best-effort */
      }
    }
  }
}

/** Strict evidence for callers that must not treat an unreadable bound as Legacy. */
export function readManagedExecutionEvidenceStrictSync(
  filePath: string,
): boolean | undefined {
  return readManagedExecutionEvidenceSync(filePath, { strictReadBound: true });
}

/**
 * Reads Managed owner evidence through an already-verified transcript fd
 * instead of reopening a potentially replaced pathname. The fd is closed by
 * the caller before the boolean verdict is returned, so the verdict describes
 * the inode it read — callers that act on the transcript must hold their own
 * verified handle.
 */
function readManagedExecutionEvidenceFromFdSync(
  fd: number,
  filePath: string,
  strictReadBound: boolean,
): boolean | undefined {
  let head: string;
  let fileSize: number;
  try {
    fileSize = fs.fstatSync(fd).size;
    head = readTranscriptHeadFromFdSync(fd);
  } catch {
    return undefined;
  }
  const headLines = head.split('\n');
  let unverifiable = false;
  for (let index = 0; index < headLines.length; index++) {
    const line = headLines[index];
    let ending: 'newline' | 'eof' | 'partial';
    if (index < headLines.length - 1) ending = 'newline';
    else if (fileSize <= LITE_READ_BUF_SIZE) ending = 'eof';
    else ending = 'partial';
    // The bounded first-line reader below inspects the complete record. Do
    // not classify a 64 KiB preview of a healthy large first record as torn,
    // but preserve any complete positive owner evidence already visible.
    if (ending === 'partial' && index === 0) {
      if (
        line.includes(MANAGED_HEADER_MARKER) ||
        line.includes(EXECUTION_ENGINE_SUBTYPE) ||
        line.includes('\\u')
      ) {
        const { records } = parseLineTolerantWithIntegrity(line, filePath);
        if (
          records.some(isManagedHeaderRecord) ||
          records.some(isManagedOwnerRecord)
        ) {
          return true;
        }
      }
      continue;
    }
    if (
      !line.includes(MANAGED_HEADER_MARKER) &&
      !line.includes(EXECUTION_ENGINE_SUBTYPE) &&
      !line.includes('\\u')
    ) {
      continue;
    }
    const shape = classifyTranscriptLine(line);
    // A provably non-owner tear stays non-owner evidence after the writer
    // appends a separating newline; later head lines are still inspected for
    // positive Managed evidence.
    if (shape === 'torn-user') continue;
    const { records, complete } = parseLineTolerantWithIntegrity(
      line,
      filePath,
    );
    if (
      records.some(isManagedHeaderRecord) ||
      records.some(isManagedOwnerRecord)
    ) {
      return true;
    }
    // A newline-terminated malformed line is not a crash tear. The final
    // element of a truncated head window may simply continue beyond the
    // window and is handled by the bounded first-line read below.
    if (ending !== 'partial' && !complete) unverifiable = true;
  }
  if (unverifiable) return undefined;

  try {
    for (const bytes of readLocalJournalPrefixLinesFromFdSync(fd)) {
      // Classify the first physical line the way the old reader did — even
      // when a crash tore off its trailing newline — so consumers gating on
      // `=== false` (Managed-activation refusal, lease release) keep working.
      const text = bytes.toString('utf-8');
      const { records, complete } = parseLineTolerantWithIntegrity(
        text,
        filePath,
      );
      if (
        records.some(isManagedHeaderRecord) ||
        records.some(isManagedOwnerRecord)
      ) {
        return true;
      }
      if (records.some(isExecutionEngineOwnerRecord)) {
        // Positive Managed evidence always wins over a Legacy-shaped line.
        // `false` is the bounded reader's "no positive Managed evidence
        // found", never proof of Legacy ownership: an owner record whose
        // engine is not `managed` carries none, whatever version it claims
        // and whether or not other records share its physical line. Only a
        // line that does not fully parse — a torn owner, a trailing
        // fragment — leaves ownership unverifiable: `undefined`.
        return complete ? false : undefined;
      }
      if (!complete && text.trim().length > 0) {
        if (classifyTranscriptLine(text) === 'torn-user') return false;
        // A torn owner or other malformed line remains unverifiable.
        return undefined;
      }
      return false;
    }
    return false;
  } catch (error) {
    // The historical contract maps a bound violation to `false`, but callers
    // that must prove Legacy ownership can opt into fail-closed semantics.
    if (error instanceof ManagedSessionRecordError) {
      return strictReadBound ? undefined : false;
    }
    return undefined;
  }
}

function isExecutionEngineOwnerRecord(record: unknown): boolean {
  if (!record || typeof record !== 'object') return false;
  const candidate = record as Record<string, unknown>;
  return (
    candidate['type'] === 'system' &&
    candidate['subtype'] === EXECUTION_ENGINE_SUBTYPE
  );
}

function readTranscriptHeadFromFdSync(fd: number): string {
  const fileSize = fs.fstatSync(fd).size;
  if (fileSize === 0) return '';
  const buffer = Buffer.alloc(LITE_READ_BUF_SIZE);
  const length = Math.min(fileSize, LITE_READ_BUF_SIZE);
  const read = fs.readSync(fd, buffer, 0, length, 0);
  return buffer.toString('utf-8', 0, read);
}

function* readLocalJournalPrefixLinesFromFdSync(fd: number): Generator<Buffer> {
  const buffer = Buffer.alloc(LITE_READ_BUF_SIZE);
  let chunks: Buffer[] = [];
  let pendingLength = 0;
  let offset = 0;
  for (;;) {
    const count = fs.readSync(fd, buffer, 0, buffer.length, offset);
    if (count === 0) {
      if (pendingLength > 0) {
        yield Buffer.concat(chunks, pendingLength);
      }
      return;
    }
    offset += count;
    let start = 0;
    // Bound the newline search to the bytes actually read: `buffer` is
    // reused, so bytes past `count` may be stale from an earlier read.
    for (;;) {
      const newline = buffer.subarray(0, count).indexOf(10, start);
      if (newline < 0) break;
      const part = Buffer.from(buffer.subarray(start, newline));
      chunks.push(part);
      pendingLength += part.length;
      if (pendingLength > SESSION_TRANSCRIPT_MAX_LINE_BYTES) {
        throw new ManagedSessionRecordError(
          'Transcript ownership record exceeds the read bound.',
        );
      }
      yield Buffer.concat(chunks, pendingLength);
      chunks = [];
      pendingLength = 0;
      start = newline + 1;
    }
    if (start < count) {
      const part = Buffer.from(buffer.subarray(start, count));
      chunks.push(part);
      pendingLength += part.length;
    }
    if (pendingLength > SESSION_TRANSCRIPT_MAX_LINE_BYTES) {
      throw new ManagedSessionRecordError(
        'Transcript ownership record exceeds the read bound.',
      );
    }
  }
}

/**
 * True for a parsed transcript record that names the Managed engine as the
 * owner: a system record of the execution-engine subtype whose payload
 * engine is `managed`. It is the one definition of that positive evidence.
 * The owner reader validates owner records more strictly and reports one it
 * rejects as unavailable, never as Legacy.
 */
export function isManagedOwnerRecord(record: unknown): boolean {
  if (!record || typeof record !== 'object') return false;
  const { type, subtype, systemPayload } = record as Record<string, unknown>;
  return (
    type === 'system' &&
    subtype === EXECUTION_ENGINE_SUBTYPE &&
    !!systemPayload &&
    typeof systemPayload === 'object' &&
    (systemPayload as Record<string, unknown>)['engine'] === 'managed'
  );
}

/**
 * True when the first parsed transcript record identifies a Managed session:
 * either a legacy `managed_session_header_v1` subtype or a Managed
 * execution-engine owner record. Shared by `sessionService.ts` and
 * `session-scanner.ts` so the catalog fast-path gate and the full listing
 * readers never drift.
 */
export function isManagedFirstRecord(record: unknown): boolean {
  if (!record || typeof record !== 'object') return false;
  return (
    (record as { subtype?: unknown }).subtype === MANAGED_HEADER_SUBTYPE ||
    isManagedOwnerRecord(record)
  );
}

function readTranscriptHeadSync(
  filePath: string,
  scratchBuffer?: Buffer,
): string | undefined {
  try {
    const head = readTranscriptHeadOrThrowSync(filePath, scratchBuffer);
    return head === '' ? undefined : head;
  } catch {
    return undefined;
  }
}

/** The head window, or `''` for an empty transcript; throws when unreadable. */
function readTranscriptHeadOrThrowSync(
  filePath: string,
  scratchBuffer?: Buffer,
): string {
  let fd: number | undefined;
  try {
    const fileSize = fs.statSync(filePath).size;
    if (fileSize === 0) return '';
    fd = openSyncNoFollow(filePath);
    const buffer =
      scratchBuffer && scratchBuffer.length >= LITE_READ_BUF_SIZE
        ? scratchBuffer
        : Buffer.alloc(LITE_READ_BUF_SIZE);
    const length = Math.min(fileSize, LITE_READ_BUF_SIZE);
    const read = fs.readSync(fd, buffer, 0, length, 0);
    return buffer.toString('utf-8', 0, read);
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* best-effort */
      }
    }
  }
}

/**
 * Managed sessions keep their title in a committed `session_metadata` domain
 * record whose body lives in the resource store, so the legacy scan for a
 * `custom_title` record finds nothing and would report a blank title.
 *
 * Returns `undefined` when the transcript is not Managed, so the caller falls
 * back to the legacy reader. Returns `{}` for a Managed session that was never
 * renamed, which genuinely has no custom title. Display stays tolerant: an
 * unreadable body yields `{}` rather than throwing into the session list.
 *
 * Ordinary layouts use head/tail windows; snapshot layouts read their complete
 * committed tail and manifest anchor.
 */
export function readManagedSessionTitleInfoSync(
  filePath: string,
  runtimeBaseDir: string,
  scratchBuffer?: Buffer,
): { title?: string; source?: 'auto' | 'manual' } | undefined {
  const found = readManagedDomainBodySync(
    filePath,
    runtimeBaseDir,
    MANAGED_METADATA_MARKER,
    scratchBuffer,
  );
  if (found === undefined) return undefined;
  const body = found.body as
    | { title?: unknown; titleSource?: unknown }
    | undefined;
  if (typeof body?.title !== 'string' || body.title.length === 0) return {};
  const source =
    body.titleSource === 'auto' || body.titleSource === 'manual'
      ? body.titleSource
      : undefined;
  return { title: body.title, source };
}

/**
 * The source a Managed session was created from, read the same way as its
 * title: the record lives in a committed `session_source` domain body, so the
 * legacy scan for a `session_source` line finds nothing.
 *
 * Returns `undefined` when the transcript is not Managed, so the caller falls
 * back to the legacy reader, and `{}` for a Managed session with no source.
 */
export function readManagedSessionSourceSync(
  filePath: string,
  runtimeBaseDir: string,
  scratchBuffer?: Buffer,
): { sourceType?: string; sourceId?: string } | undefined {
  const found = readManagedDomainBodySync(
    filePath,
    runtimeBaseDir,
    MANAGED_SOURCE_MARKER,
    scratchBuffer,
  );
  if (found === undefined) return undefined;
  const payload = (
    found.body as
      | {
          record?: {
            systemPayload?: { sourceType?: unknown; sourceId?: unknown };
          };
        }
      | undefined
  )?.record?.systemPayload;
  if (
    typeof payload?.sourceType !== 'string' ||
    payload.sourceType.length === 0
  )
    return {};
  return {
    sourceType: payload.sourceType,
    ...(typeof payload.sourceId === 'string'
      ? { sourceId: payload.sourceId }
      : {}),
  };
}

/**
 * Locates the newest committed record for a domain marker and reads its body.
 *
 * `undefined` means the transcript carries no Managed header, which is how the
 * callers tell "not Managed, use the legacy reader" apart from "Managed with
 * nothing to report" (`{}`). Display stays tolerant: an unreadable body is the
 * latter rather than a throw into the session list.
 *
 * Ordinary layouts use head/tail windows. Snapshot layouts scan the complete
 * committed physical tail before falling back to the manifest anchor.
 */
function readManagedDomainBodySync(
  filePath: string,
  runtimeBaseDir: string,
  marker: string,
  scratchBuffer?: Buffer,
): { body?: unknown } | undefined {
  let fd: number | undefined;
  try {
    const fileSize = fs.statSync(filePath).size;
    if (fileSize === 0) return undefined;
    fd = openSyncNoFollow(filePath);

    const buffer =
      scratchBuffer && scratchBuffer.length >= LITE_READ_BUF_SIZE
        ? scratchBuffer
        : Buffer.alloc(LITE_READ_BUF_SIZE);

    const headLength = Math.min(fileSize, LITE_READ_BUF_SIZE);
    const headBytes = fs.readSync(fd, buffer, 0, headLength, 0);
    const headText = buffer.toString('utf-8', 0, headBytes);
    // Classify the way the header gates do: a parsed header record, not raw
    // marker text a glued legacy line may carry.
    const header = findManagedHeaderRecord(headText, filePath) as
      | { managedSession?: { sessionKey?: { sessionId?: unknown } } }
      | undefined;
    let localHeader;
    try {
      localHeader = readLocalJournalHeader(filePath);
    } catch {
      if (header === undefined) return undefined;
    }
    if (localHeader?.minimumReader === 'managed-session/2') {
      const snapshotBody = readLocalSnapshotDomainBody(
        readLocalJournalBytes(filePath),
        runtimeBaseDir,
        marker === MANAGED_METADATA_MARKER
          ? 'session_metadata'
          : 'session_source',
      );
      if (snapshotBody !== undefined) return snapshotBody;
    }
    if (header === undefined) return undefined;

    /* The recorded identity, not the file name, decides where the resources
       live. */
    const recordedId = header.managedSession?.sessionKey?.sessionId;
    if (typeof recordedId !== 'string' || recordedId.length === 0) return {};
    const resourceRoot = managedSessionResourceRoot(runtimeBaseDir, recordedId);

    let line = undefined as string | undefined;
    const tailLength = Math.min(fileSize, LITE_READ_BUF_SIZE);
    const tailOffset = fileSize - tailLength;
    if (tailOffset > 0) {
      const tailBytes = fs.readSync(fd, buffer, 0, tailLength, tailOffset);
      const tailText = buffer.toString('utf-8', 0, tailBytes);
      line = lastCommittedDomainLine(
        tailText.slice(tailText.indexOf('\n') + 1),
        marker,
      );
    }
    line ??= lastCommittedDomainLine(headText, marker);
    if (line === undefined) return {};

    const record = JSON.parse(line) as {
      managedSession?: {
        payload?: {
          recordRef?: {
            kind?: unknown;
            resourceId?: unknown;
            byteLength?: unknown;
            digest?: unknown;
          };
        };
      };
    };
    const ref = record.managedSession?.payload?.recordRef;
    if (typeof ref?.kind !== 'string' || typeof ref.resourceId !== 'string') {
      return {};
    }
    if (
      !isSinglePathSegment(ref.kind) ||
      !isSinglePathSegment(ref.resourceId)
    ) {
      return {};
    }
    const bytes = fs.readFileSync(
      path.join(resourceRoot, ref.kind, ref.resourceId),
    );
    if (
      bytes.byteLength !== ref.byteLength ||
      createHash('sha256').update(bytes).digest('hex') !== ref.digest
    ) {
      return {};
    }
    return { body: JSON.parse(bytes.toString('utf8')) as unknown };
  } catch {
    return {};
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* best-effort */
      }
    }
  }
}
