/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { createDebugLogger } from '../utils/debugLogger.js';
import { hasVerifiableInode } from '../utils/file-identity.js';
import * as jsonl from '../utils/jsonl-utils.js';
import {
  isUnverifiableIdentityError,
  openNoFollow,
} from '../utils/no-follow-open.js';
import { projectUserTranscriptForDisplay } from '../utils/transcript-records.js';
import type { ChatRecord } from './chatRecordingService.js';
import {
  isRustSessionScanDisabled,
  isSessionScannerBinaryRetired,
  recordSessionScannerOutcome,
  resolveSessionScanner,
  terminateSessionScannerChild,
  unrefSessionScannerChild,
} from './session-scanner.js';
import {
  admitSessionScan,
  clearSessionScanGateForBinary,
  type SessionScanOutcome,
} from './session-scan-gate.js';
import {
  isSessionSearchTextCacheDisabled,
  pruneSessionSearchTextCache,
  resolveSessionSearchTextCacheDir,
  SESSION_SEARCH_TEXT_BUILD_DEADLINE_MS,
} from './session-search-text-cache.js';
import { tryOpenWorkerBackedChild } from './session-scanner-worker-ops.js';
import { LITE_READ_BUF_SIZE } from '../utils/sessionStorageUtils.js';
import {
  readHarnessTranscriptFullAsync,
  readHarnessTranscriptMetaAsync,
} from './harness-transcript-io.js';
import {
  readSessionTitleSidecarAsync,
  readTitleTimelineIfNeeded,
  resolveSessionTitleHistoryResult,
  SESSION_TITLE_SIDECAR_SUFFIX,
  type SessionTitleHistoryEntry,
} from './session-title-sidecar.js';
import { readTitleTranscriptSessionId } from './session-title-history.js';

const MAX_HARNESS_SEARCH_BYTES = 256 * 1024 * 1024;

export interface SessionContentSearchOptions {
  /** Check the actual source file before a hit counts towards maxResults. */
  includeSession?: (sessionId: string, fileName: string) => Promise<boolean>;
  /**
   * Cap on raw session files considered. When omitted, the raw-scan budget
   * stays at 200 (the legacy default) while cached sessions are all considered,
   * so coverage grows as the projection cache warms. In pure-JS search, the
   * cap applies to the unified Harness + legacy candidate list; on the hybrid
   * Rust + pure-JS path (to avoid a JS `lstat` walk of `chats/`), Rust and
   * Harness each enforce `maxFiles` independently (with Rust compensating for
   * shadowed legacy files and Harness stopping early once remaining candidates
   * are older than the `maxResults`-th hit), and `truncated` is reported
   * whenever total non-shadowed candidates across both stores exceed `maxFiles`.
   */
  maxFiles?: number;
  /** Maximum matching sessions to return, default 20. */
  maxResults?: number;
  signal?: AbortSignal;
  /**
   * Native helper worker threads, forwarded as `--threads`. Bounded by the
   * caller so concurrent workspace searches do not multiply into disk thrash.
   */
  threads?: number;
  /** Native helper scan progress, reported as files finish. */
  onProgress?: (progress: SessionContentSearchProgress) => void;
  /** Each confirmed hit, as it is found rather than after the whole scan. */
  onHit?: (hit: SessionContentSearchHit) => void;
  /**
   * False on a read-only runtime: cached projections may be read but never
   * created or updated on disk.
   */
  allowSidecarWrite?: boolean;
}

export interface SessionContentSearchHit {
  sessionId: string;
  /** Short excerpt of the first matching message or former title, ellipsized around the match. */
  snippet: string;
  /** Distinguishes a former-title hit from a transcript body hit. Omitted for body hits. */
  matchField?: 'content' | 'title_history';
}

export interface SessionContentSearchProgress {
  scannedFiles: number;
  totalFiles: number;
}

export interface SessionContentSearchResult {
  hits: SessionContentSearchHit[];
  /**
   * The native helper hit a deadline and was killed. `hits` holds whatever was
   * confirmed before it stopped; the unscanned tail is simply missing, and no
   * JavaScript rescan of the directory was attempted.
   */
  timedOut: boolean;
  /**
   * True when the directory held more session files than `maxFiles` allowed
   * the scan to inspect, or a confirmed former-title hit exceeded maxResults.
   */
  truncated?: boolean;
}

export const RUST_SESSION_SEARCH_DEFAULT_MIN_FILES = 16;
export const RUST_SESSION_SEARCH_DEFAULT_MIN_BYTES = 1024 * 1024;
const MAX_SEARCH_LINE_BYTES = 64 * 1024 * 1024;
const SEARCH_TIMEOUT_MS = 30_000;
// Progress heartbeats keep the inactivity watchdog alive indefinitely on a slow
// but healthy scan, so a hard ceiling is still needed for a helper that keeps
// reporting progress without ever finishing.
const SEARCH_TOTAL_TIMEOUT_MS = 120_000;
// The inactivity watchdog resets on every line, so a helper that keeps
// trickling output never trips it. A detached probe has no caller to cancel it
// either, and a gate entry holding a probe slot is retained ahead of unowned
// entries until the hard cap is saturated — so the probe needs its own total
// deadline or it can pin the native path off indefinitely.
const SEARCH_PROBE_MAX_MS = 5 * 60_000;
const SESSION_SEARCH_CANCEL_YIELD_INTERVAL = 64;
const SESSION_FILE_PATTERN = /^[0-9a-fA-F-]{32,36}\.jsonl$/;

/** Characters of context kept before/after the match in a search snippet. */
const SEARCH_SNIPPET_CONTEXT = 40;

const HAS_LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const debugLogger = createDebugLogger('SESSION_SEARCH');

const failedSearchBinaryPaths = new Set<string>();
const failedSearchTextBinaryPaths = new Set<string>();

function retireSearchBinary(binary: string, reason: string): void {
  if (failedSearchBinaryPaths.has(binary)) return;
  failedSearchBinaryPaths.add(binary);
  clearSessionScanGateForBinary(binary, 'search-sessions');
  debugLogger.warn(
    `Retiring Rust session-search helper ${binary} (${reason}); falling back to JS.`,
  );
}

function retireSearchTextSubcommand(binary: string, reason: string): void {
  if (failedSearchTextBinaryPaths.has(binary)) return;
  failedSearchTextBinaryPaths.add(binary);
  debugLogger.warn(
    `Disabling Rust search-sessions-text on ${binary} (${reason}); falling back to search-sessions.`,
  );
}

export type SessionSearchSpawn = typeof spawn;
let spawnImpl: SessionSearchSpawn = spawn;
let searchProbeMaxMs = SEARCH_PROBE_MAX_MS;
let searchTotalTimeoutMs = SEARCH_TOTAL_TIMEOUT_MS;

export function setSearchProbeDeadlineForTesting(ms: number | undefined): void {
  searchProbeMaxMs = ms ?? SEARCH_PROBE_MAX_MS;
}

export function setSearchTotalTimeoutForTesting(ms: number | undefined): void {
  searchTotalTimeoutMs = ms ?? SEARCH_TOTAL_TIMEOUT_MS;
}

export function setSessionSearchSpawnForTesting(
  fn: SessionSearchSpawn | undefined,
): void {
  spawnImpl = fn ?? spawn;
}

export function resetSessionSearchScannerForTesting(): void {
  failedSearchBinaryPaths.clear();
  failedSearchTextBinaryPaths.clear();
  spawnImpl = spawn;
  searchProbeMaxMs = SEARCH_PROBE_MAX_MS;
  searchTotalTimeoutMs = SEARCH_TOTAL_TIMEOUT_MS;
}

export function isRustSessionSearchDisabled(): boolean {
  if (isRustSessionScanDisabled()) return true;
  const value = process.env['QWEN_DISABLE_RUST_SESSION_SEARCH']?.trim();
  return value === '1' || value?.toLowerCase() === 'true';
}

export function getRustSessionSearchMinFiles(): number {
  const raw = process.env['QWEN_SESSION_SEARCH_MIN_FILES']?.trim();
  if (!raw) return RUST_SESSION_SEARCH_DEFAULT_MIN_FILES;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0
    ? parsed
    : RUST_SESSION_SEARCH_DEFAULT_MIN_FILES;
}

export function getRustSessionSearchMinBytes(): number {
  const raw = process.env['QWEN_SESSION_SEARCH_MIN_BYTES']?.trim();
  if (!raw) return RUST_SESSION_SEARCH_DEFAULT_MIN_BYTES;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0
    ? parsed
    : RUST_SESSION_SEARCH_DEFAULT_MIN_BYTES;
}

/**
 * Unicode case folding maps Σ/σ/ς to σ, but only whole-string lowercasing
 * applies the context-sensitive word-final Σ → ς mapping — a per-code-point
 * fold produces σ instead, so the two forms disagree on Greek text ending
 * in sigma. Unify ς → σ on both sides before matching; it is
 * length-preserving, so the UTF-16 index mapping below stays valid.
 */
export function normalizeSigma(text: string): string {
  return text.replace(/ς/g, 'σ');
}

export function normalizeSessionSearchQuery(query: string): string {
  return normalizeSigma(query.trim().replace(/\s+/g, ' ').toLowerCase());
}

/**
 * Case-insensitive indexOf returning the match position in the ORIGINAL
 * string's UTF-16 index space. Lowercasing can change string length (e.g.
 * U+0130 folds to two code units), so an index found in the lowercased
 * string cannot be used to slice the original directly. The per-code-point
 * fold keeps supplementary-plane case pairs (Deseret, Adlam, ...) matching.
 * A native whole-string pre-filter keeps the common no-match path off the
 * JS-level fold; the lone-surrogate skip is required because a per-unit /
 * whole-string fold disagree on those inputs.
 */
export function indexOfCaseInsensitive(
  text: string,
  lowerQuery: string,
): number {
  if (
    !HAS_LONE_SURROGATE.test(lowerQuery) &&
    !normalizeSigma(text.toLowerCase()).includes(lowerQuery)
  ) {
    return -1;
  }
  let folded = '';
  const indexMap: number[] = [];
  for (let i = 0; i < text.length; ) {
    const char = String.fromCodePoint(text.codePointAt(i)!);
    const foldedChar = normalizeSigma(char.toLowerCase());
    folded += foldedChar;
    for (let j = 0; j < foldedChar.length; j++) indexMap.push(i);
    i += char.length;
  }
  const index = folded.indexOf(lowerQuery);
  return index === -1 ? -1 : (indexMap[index] ?? -1);
}

/**
 * Builds a single-line excerpt around the first occurrence of `lowerQuery`.
 * `collapsed` must already be whitespace-collapsed; `matchIndex` must come
 * from {@link indexOfCaseInsensitive}. Window boundaries are clamped off
 * surrogate-pair splits so no lone surrogate lands at a snippet edge.
 */
export function buildSearchSnippet(
  collapsed: string,
  lowerQuery: string,
  matchIndex: number,
): string {
  let start = Math.max(0, matchIndex - SEARCH_SNIPPET_CONTEXT);
  let end = Math.min(
    collapsed.length,
    matchIndex + lowerQuery.length + SEARCH_SNIPPET_CONTEXT * 2,
  );
  if (start > 0) {
    const code = collapsed.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) start -= 1;
  }
  if (end > start && end < collapsed.length) {
    const code = collapsed.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  let snippet = collapsed.slice(start, end);
  if (start > 0) snippet = `...${snippet}`;
  if (end < collapsed.length) snippet = `${snippet}...`;
  return snippet;
}

function normalizePartsForSearch(message: unknown): unknown[] {
  if (
    typeof message !== 'object' ||
    message === null ||
    Array.isArray(message)
  ) {
    return [];
  }
  const parts = (message as { parts?: unknown }).parts;
  return Array.isArray(parts) ? parts : [];
}

function joinTextParts(parts: unknown): string {
  if (!Array.isArray(parts)) return '';
  const texts: string[] = [];
  for (const part of parts) {
    if (
      typeof part === 'object' &&
      part !== null &&
      'text' in part &&
      typeof (part as { text: unknown }).text === 'string'
    ) {
      texts.push((part as { text: string }).text);
    }
  }
  return texts.join('\n');
}

/**
 * Text a session-content search matches against for one record, mirroring
 * the user-visible display projection: the authoritative prompt display
 * text when present (an empty string is meaningful), otherwise the text
 * parts with any trailing hook-submit-context part stripped. Subtype
 * records (slash commands, telemetry, ...) are skipped like they are for
 * first-prompt extraction. Malformed non-object `message` or non-array
 * `message.parts` are treated as empty rather than throwing, matching the
 * Rust scanner.
 */
export function extractRecordSearchText(record: ChatRecord): string {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return '';
  if (record.type !== 'user' && record.type !== 'assistant') return '';
  if (record.subtype !== undefined) return '';
  const parts = normalizePartsForSearch(record.message);
  if (record.type === 'user') {
    const safeRecord = Array.isArray(record.message?.parts)
      ? record
      : ({
          ...record,
          message: { role: 'user', parts },
        } as ChatRecord);
    const projection = projectUserTranscriptForDisplay(safeRecord);
    if (projection.displayText !== undefined) return projection.displayText;
    return joinTextParts(projection.parts);
  }
  return joinTextParts(parts);
}

export type ProjectMembershipCheck = (
  sessionId: string,
  cwd: string,
  signal?: AbortSignal,
) => Promise<boolean>;

type OpenTranscriptResult =
  | { status: 'opened'; handle: FileHandle }
  | { status: 'refused' };

async function openRegularTranscriptForSearch(
  filePath: string,
): Promise<OpenTranscriptResult> {
  let handle: FileHandle;
  try {
    handle = await openNoFollow(filePath, { nonBlocking: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (
      isUnverifiableIdentityError(error) ||
      code === 'ELOOP' ||
      code === 'ENOENT' ||
      code === 'ENOTDIR' ||
      code === 'EISDIR'
    ) {
      return { status: 'refused' };
    }
    throw error;
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      await handle.close();
      return { status: 'refused' };
    }
    return { status: 'opened', handle };
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

function matchFormerTitle(
  history: readonly SessionTitleHistoryEntry[],
  current: string,
  lowerQuery: string,
): string | undefined {
  for (const { displayName: title } of history) {
    if (title === current) continue;
    const collapsed = title.replace(/\s+/g, ' ').trim();
    const index = indexOfCaseInsensitive(collapsed, lowerQuery);
    if (index >= 0) return buildSearchSnippet(collapsed, lowerQuery, index);
  }
  return undefined;
}

async function searchTitleSidecar(
  filePath: string,
  sidecarPath: string,
  lowerQuery: string,
  belongsToProject: ProjectMembershipCheck,
  signal?: AbortSignal,
): Promise<SessionContentSearchHit | undefined> {
  const sidecar = await readSessionTitleSidecarAsync(sidecarPath, { signal });
  if (!sidecar) return undefined;
  let historyNewestFirst = sidecar.history
    ? [...sidecar.history].reverse()
    : undefined;
  if (!historyNewestFirst?.length) {
    const timeline = await readTitleTimelineIfNeeded(filePath, sidecar, signal);
    if (!timeline) return undefined;
    historyNewestFirst = resolveSessionTitleHistoryResult(
      sidecar,
      timeline,
    ).history;
  }
  if (historyNewestFirst.length === 0) return undefined;
  const snippet = matchFormerTitle(
    historyNewestFirst,
    sidecar.displayName,
    lowerQuery,
  );
  if (!snippet) return undefined;
  const sessionId = await readTitleTranscriptSessionId(
    filePath,
    belongsToProject,
    signal,
    MAX_SEARCH_LINE_BYTES,
  );
  return sessionId
    ? { sessionId, snippet, matchField: 'title_history' }
    : undefined;
}

export async function searchSessionFileForQuery(
  filePath: string,
  lowerQuery: string,
  belongsToProject: ProjectMembershipCheck,
  signal?: AbortSignal,
): Promise<SessionContentSearchHit | undefined> {
  let handle: FileHandle | undefined;
  let fileStream: fs.ReadStream | undefined;
  let rl: readline.Interface | undefined;
  try {
    signal?.throwIfAborted();
    const opened = await openRegularTranscriptForSearch(filePath);
    if (opened.status !== 'opened') return undefined;
    handle = opened.handle;
    signal?.throwIfAborted();

    fileStream = handle.createReadStream({ autoClose: false });
    rl = readline.createInterface({
      input: fileStream,
      crlfDelay: Infinity,
    });
    let checkedProject = false;
    let lineCount = 0;
    for await (const line of rl) {
      if ((++lineCount & 1023) === 0) signal?.throwIfAborted();
      const trimmed = line.trim();
      if (!trimmed) continue;
      for (const record of jsonl.parseLineTolerant<ChatRecord>(
        trimmed,
        filePath,
      )) {
        if (!checkedProject) {
          checkedProject = true;
          if (!(await belongsToProject(record.sessionId, record.cwd, signal))) {
            return undefined;
          }
        }
        const collapsed = extractRecordSearchText(record)
          .replace(/\s+/g, ' ')
          .trim();
        const matchIndex = collapsed
          ? indexOfCaseInsensitive(collapsed, lowerQuery)
          : -1;
        if (matchIndex === -1) continue;
        return {
          sessionId: record.sessionId,
          snippet: buildSearchSnippet(collapsed, lowerQuery, matchIndex),
        };
      }
    }
    return undefined;
  } catch (error) {
    if (signal?.aborted) throw error;
    return undefined;
  } finally {
    rl?.close();
    fileStream?.destroy();
    if (handle) {
      await handle.close().catch(() => {});
    }
  }
}

export async function searchHarnessSessionFileForQuery(
  filePath: string,
  expectedSessionId: string,
  lowerQuery: string,
  belongsToProject: ProjectMembershipCheck,
  signal?: AbortSignal,
  preloadedHeadMeta?: Awaited<
    ReturnType<typeof readHarnessTranscriptMetaAsync>
  > | null,
): Promise<SessionContentSearchHit | undefined> {
  try {
    signal?.throwIfAborted();
    // Verify project membership from head/tail metadata before reading the full
    // transcript so foreign-project files in a shared bucket are skipped early.
    const headMeta =
      preloadedHeadMeta === undefined
        ? await readHarnessTranscriptMetaAsync(filePath, { signal })
        : (preloadedHeadMeta ?? undefined);
    signal?.throwIfAborted();
    if (headMeta) {
      if (
        typeof headMeta.sessionId === 'string' &&
        headMeta.sessionId.toLowerCase() !== expectedSessionId.toLowerCase()
      ) {
        return undefined;
      }
      if (typeof headMeta.cwd === 'string') {
        if (
          !(await belongsToProject(
            headMeta.sessionId ?? expectedSessionId,
            headMeta.cwd,
            signal,
          ))
        ) {
          return undefined;
        }
      } else if (headMeta.size <= LITE_READ_BUF_SIZE * 2) {
        return undefined;
      }
    }
    const harness = await readHarnessTranscriptFullAsync(filePath, {
      fallbackSessionId: expectedSessionId,
      maxBytes: MAX_HARNESS_SEARCH_BYTES,
      includeTitles: true,
      signal,
    });
    signal?.throwIfAborted();
    if (!harness || typeof harness.metadata.cwd !== 'string') {
      return undefined;
    }
    const resolvedSessionId = harness.metadata.sessionId ?? expectedSessionId;
    if (resolvedSessionId.toLowerCase() !== expectedSessionId.toLowerCase()) {
      return undefined;
    }
    if (
      !(await belongsToProject(resolvedSessionId, harness.metadata.cwd, signal))
    ) {
      return undefined;
    }
    if (harness.titleHistory && harness.metadata.title) {
      const snippet = matchFormerTitle(
        harness.titleHistory,
        harness.metadata.title,
        lowerQuery,
      );
      if (snippet)
        return {
          sessionId: resolvedSessionId,
          snippet,
          matchField: 'title_history',
        };
    }
    for (const record of harness.records) {
      const collapsed = extractRecordSearchText(record)
        .replace(/\s+/g, ' ')
        .trim();
      const matchIndex = collapsed
        ? indexOfCaseInsensitive(collapsed, lowerQuery)
        : -1;
      if (matchIndex === -1) continue;
      return {
        sessionId: resolvedSessionId,
        snippet: buildSearchSnippet(collapsed, lowerQuery, matchIndex),
      };
    }
    return undefined;
  } catch (error) {
    if (signal?.aborted) throw error;
    return undefined;
  }
}

interface RustSearchMatchEntry {
  type: 'match';
  name: string;
  sessionId: string;
  cwd: string;
  lineOffset: number;
  lineLength: number;
  fileSize: number;
  dev?: bigint;
  ino?: bigint;
}

type RustSearchStreamEvent =
  | { type: 'header'; version: 1 }
  | { type: 'done' }
  | { type: 'progress'; scannedFiles: number; totalFiles: number }
  | { type: 'fallback'; name: string }
  | RustSearchMatchEntry;

const UNSIGNED_INT_STRING_PATTERN = /^\d+$/;

function isSafeNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function parseOptionalBigIntId(value: unknown): bigint | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value === 'string' && UNSIGNED_INT_STRING_PATTERN.test(value)) {
    return BigInt(value);
  }
  if (isSafeNonNegativeInt(value)) {
    return BigInt(value);
  }
  return null;
}

function parseRustSearchStreamLine(
  rawLine: string,
): RustSearchStreamEvent | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawLine);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object') return undefined;
  const obj = parsed as Record<string, unknown>;
  const type = obj['type'];
  if (type === 'header') {
    return obj['version'] === 1 ? { type: 'header', version: 1 } : undefined;
  }
  if (type === 'done') {
    return { type: 'done' };
  }
  if (type === 'progress') {
    const scannedFiles = obj['scannedFiles'];
    const totalFiles = obj['totalFiles'];
    if (
      !isSafeNonNegativeInt(scannedFiles) ||
      !isSafeNonNegativeInt(totalFiles) ||
      scannedFiles > totalFiles
    ) {
      return undefined;
    }
    return { type: 'progress', scannedFiles, totalFiles };
  }
  if (type === 'fallback') {
    const name = obj['name'];
    if (typeof name !== 'string' || !SESSION_FILE_PATTERN.test(name)) {
      return undefined;
    }
    return { type: 'fallback', name };
  }
  if (type === 'match') {
    const name = obj['name'];
    const sessionId = obj['sessionId'];
    const cwd = obj['cwd'];
    const lineOffset = obj['lineOffset'];
    const lineLength = obj['lineLength'];
    const fileSize = obj['fileSize'];
    const dev = parseOptionalBigIntId(obj['dev']);
    const ino = parseOptionalBigIntId(obj['ino']);
    if (
      typeof name !== 'string' ||
      !SESSION_FILE_PATTERN.test(name) ||
      typeof sessionId !== 'string' ||
      typeof cwd !== 'string' ||
      !isSafeNonNegativeInt(lineOffset) ||
      !isSafeNonNegativeInt(lineLength) ||
      lineLength === 0 ||
      lineLength > MAX_SEARCH_LINE_BYTES ||
      !isSafeNonNegativeInt(fileSize) ||
      lineOffset + lineLength > fileSize
    ) {
      return undefined;
    }
    if (dev === null || ino === null) {
      return undefined;
    }
    return {
      type: 'match',
      name,
      sessionId,
      cwd,
      lineOffset,
      lineLength,
      fileSize,
      ...(dev !== undefined ? { dev } : {}),
      ...(ino !== undefined ? { ino } : {}),
    };
  }
  return undefined;
}

function isLineBreakByte(byte: number): boolean {
  return byte === 0x0a || byte === 0x0d;
}

type ConfirmMatchedLineResult =
  | { kind: 'hit'; hit: SessionContentSearchHit }
  | { kind: 'refused' }
  | { kind: 'stale' };

async function readAndConfirmMatchedLine(
  filePath: string,
  entry: RustSearchMatchEntry,
  lowerQuery: string,
  signal?: AbortSignal,
): Promise<ConfirmMatchedLineResult> {
  let handle: FileHandle | undefined;
  try {
    signal?.throwIfAborted();
    const opened = await openRegularTranscriptForSearch(filePath);
    if (opened.status !== 'opened') return { kind: 'refused' };
    handle = opened.handle;
    signal?.throwIfAborted();

    const stats = await handle.stat({ bigint: true });
    const requiredEnd = BigInt(entry.lineOffset) + BigInt(entry.lineLength);
    if (stats.size < requiredEnd) {
      return { kind: 'stale' };
    }
    if (
      entry.dev !== undefined &&
      entry.ino !== undefined &&
      hasVerifiableInode(stats.ino) &&
      (stats.dev !== entry.dev || stats.ino !== entry.ino)
    ) {
      return { kind: 'stale' };
    }

    const hasPrevSentinel = entry.lineOffset > 0;
    const hasNextSentinel = requiredEnd < stats.size;
    const readStart = hasPrevSentinel ? entry.lineOffset - 1 : entry.lineOffset;
    const readLen =
      entry.lineLength + (hasPrevSentinel ? 1 : 0) + (hasNextSentinel ? 1 : 0);
    const buf = Buffer.allocUnsafe(readLen);

    let totalRead = 0;
    while (totalRead < readLen) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(
        buf,
        totalRead,
        readLen - totalRead,
        readStart + totalRead,
      );
      if (bytesRead === 0) return { kind: 'stale' };
      totalRead += bytesRead;
    }

    if (hasPrevSentinel && !isLineBreakByte(buf[0]!)) {
      return { kind: 'stale' };
    }
    if (hasNextSentinel && !isLineBreakByte(buf[readLen - 1]!)) {
      return { kind: 'stale' };
    }

    const sliceStart = hasPrevSentinel ? 1 : 0;
    const lineText = buf
      .subarray(sliceStart, sliceStart + entry.lineLength)
      .toString('utf8')
      .trim();
    if (!lineText) return { kind: 'stale' };

    for (const record of jsonl.parseLineTolerant<ChatRecord>(
      lineText,
      filePath,
    )) {
      const collapsed = extractRecordSearchText(record)
        .replace(/\s+/g, ' ')
        .trim();
      const matchIndex = collapsed
        ? indexOfCaseInsensitive(collapsed, lowerQuery)
        : -1;
      if (matchIndex === -1) continue;
      return {
        kind: 'hit',
        hit: {
          sessionId: record.sessionId,
          snippet: buildSearchSnippet(collapsed, lowerQuery, matchIndex),
        },
      };
    }
    return { kind: 'stale' };
  } catch (error) {
    if (signal?.aborted) throw error;
    return { kind: 'stale' };
  } finally {
    if (handle) {
      await handle.close().catch(() => {});
    }
  }
}

interface SessionSearchTextCache {
  dir: string;
  /** Cap on files that still need a raw transcript scan this round. */
  maxRawFiles: number;
}

interface SearchSessionsWithRustOptions {
  includeSession?: SessionContentSearchOptions['includeSession'];
  chatsDir: string;
  lowerQuery: string;
  maxFiles: number;
  maxResults: number;
  belongsToProject: ProjectMembershipCheck;
  signal?: AbortSignal;
  binaryPath?: string;
  threads?: number;
  onProgress?: (progress: SessionContentSearchProgress) => void;
  onHit?: (hit: SessionContentSearchHit) => void;
  textCache?: SessionSearchTextCache;
}

/**
 * Runs one native search attempt. `verdict` reports why a failed attempt failed
 * so the shared gate can decide whether it counts toward a cooldown.
 *
 * `undefined` means "the native path is unusable, scan with JavaScript". A
 * deadline is NOT that case: it returns the hits confirmed so far with
 * `timedOut`, because rescanning a multi-GB directory single-threaded in JS is
 * far worse than serving a partial result.
 */
async function runSearchSessionsAttempt(
  binary: string,
  options: SearchSessionsWithRustOptions,
  verdict: { outcome: SessionScanOutcome; detail?: string },
  background = false,
): Promise<SessionContentSearchResult | undefined> {
  const {
    chatsDir,
    lowerQuery,
    maxFiles,
    maxResults,
    belongsToProject,
    signal,
    threads,
    onProgress,
    onHit,
  } = options;
  signal?.throwIfAborted();

  const args = options.textCache
    ? [
        'search-sessions-text',
        chatsDir,
        '--query-stdin',
        '--max-files',
        String(Math.max(1, maxFiles)),
        '--max-raw-files',
        String(Math.max(1, options.textCache.maxRawFiles)),
        '--text-cache-dir',
        options.textCache.dir,
      ]
    : [
        'search-sessions',
        chatsDir,
        '--query-stdin',
        '--max-files',
        String(Math.max(1, maxFiles)),
      ];
  // Both subcommands parse --threads, so the bounded worker count applies to
  // the projection-cache path too.
  if (threads !== undefined && Number.isSafeInteger(threads) && threads > 0) {
    args.push('--threads', String(Math.min(32, threads)));
  }

  const workerChild =
    !background && spawnImpl === spawn
      ? await tryOpenWorkerBackedChild({
          binaryPath: binary,
          op: options.textCache ? 'search-sessions-text' : 'search-sessions',
          args: args.slice(1),
          stdin: lowerQuery,
          timeoutMs: searchTotalTimeoutMs,
          hasStderr: false,
          signal,
        })
      : undefined;

  let child: ReturnType<SessionSearchSpawn> | NonNullable<typeof workerChild>;
  if (workerChild) {
    child = workerChild;
  } else {
    try {
      child = spawnImpl(binary, args, {
        stdio: ['pipe', 'pipe', 'ignore'],
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (
        code === 'ENOENT' ||
        code === 'EACCES' ||
        code === 'ENOEXEC' ||
        code === 'EPERM'
      ) {
        retireSearchBinary(binary, code);
      }
      recordSessionScannerOutcome(binary, 'healthy');
      return undefined;
    }
  }

  if (background) {
    unrefSessionScannerChild(child);
  }

  let spawnError: NodeJS.ErrnoException | undefined;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  let timedOut = false;
  let helperExited = false;
  let rl: readline.Interface | undefined;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  let totalTimer: ReturnType<typeof setTimeout> | undefined;
  let finishExit: (() => void) | undefined;

  const killHelper = () => {
    if (!helperExited) {
      terminateSessionScannerChild(child);
    }
  };

  const clearInactivityTimer = () => {
    if (timeoutTimer !== undefined) {
      clearTimeout(timeoutTimer);
      timeoutTimer = undefined;
    }
  };

  const stopForDeadline = (detail: string, reason: string) => {
    if (timedOut) return;
    timedOut = true;
    clearInactivityTimer();
    clearTotalTimer();
    recordSessionScannerOutcome(binary, 'healthy');
    debugLogger.warn(
      `Rust session-search helper ${binary} ${reason}; keeping partial hits.`,
    );
    verdict.outcome = 'transient';
    verdict.detail = detail;
    killHelper();
    rl?.close();
    child.stdout?.destroy();
    finishExit?.();
  };

  // Helper-only inactivity guard: only armed while awaiting helper stdout or
  // helper process exit. Paused during TS confirmation/ownership I/O and
  // disarmed once the helper exits so slow TS disk I/O never discards valid
  // helper results or triggers a duplicate JS scan.
  const armInactivityTimer = () => {
    clearInactivityTimer();
    if (helperExited || signal?.aborted) return;
    timeoutTimer = setTimeout(
      () =>
        stopForDeadline(
          'inactivity-timeout',
          `made no stream progress for ${SEARCH_TIMEOUT_MS}ms`,
        ),
      SEARCH_TIMEOUT_MS,
    );
    timeoutTimer.unref?.();
  };

  const clearTotalTimer = () => {
    if (totalTimer !== undefined) {
      clearTimeout(totalTimer);
      totalTimer = undefined;
    }
  };

  const exitPromise = new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    finishExit = finish;
    child.once('error', (err) => {
      helperExited = true;
      clearInactivityTimer();
      clearTotalTimer();
      spawnError = err as NodeJS.ErrnoException;
      rl?.close();
      child.stdout?.destroy();
      finish();
    });
    child.once('close', (code, sig) => {
      helperExited = true;
      clearInactivityTimer();
      clearTotalTimer();
      exitCode = code;
      exitSignal = sig;
      finish();
    });
  });

  const onAbort = () => {
    clearInactivityTimer();
    clearTotalTimer();
    killHelper();
    rl?.close();
    child.stdout?.destroy();
    child.stdin?.destroy();
    finishExit?.();
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  armInactivityTimer();
  totalTimer = setTimeout(
    () =>
      stopForDeadline(
        'total-timeout',
        `exceeded the ${searchTotalTimeoutMs}ms total scan budget`,
      ),
    searchTotalTimeoutMs,
  );
  totalTimer.unref?.();

  child.stdin?.on('error', () => {
    // Ignore EPIPE when the helper exits before consuming stdin.
  });
  child.stdin?.end(lowerQuery, 'utf8');

  const hits: SessionContentSearchHit[] = [];
  let sawHeader = false;
  let sawDone = false;
  let stoppedEarly = false;
  let protocolInvalid = false;

  try {
    if (!child.stdout) {
      return undefined;
    }
    child.stdout.on('error', () => {
      // Handled via stream termination and exit status checks below.
    });
    rl = readline.createInterface({
      input: child.stdout,
      crlfDelay: Infinity,
    });

    let sawStdout = false;
    for await (const rawLine of rl) {
      sawStdout = true;
      signal?.throwIfAborted();
      if (!rawLine) continue;
      const event = parseRustSearchStreamLine(rawLine);
      if (!event) {
        clearInactivityTimer();
        protocolInvalid = true;
        break;
      }
      clearInactivityTimer();
      if (!sawHeader) {
        if (event.type !== 'header') {
          protocolInvalid = true;
          break;
        }
        sawHeader = true;
        armInactivityTimer();
        continue;
      }
      if (event.type === 'done') {
        sawDone = true;
        // The helper has completed the scan: an exit arriving after this point
        // must not be reported as a partial result because the total budget
        // happened to expire in between.
        clearTotalTimer();
        break;
      }
      if (event.type === 'header') {
        protocolInvalid = true;
        break;
      }
      if (event.type === 'progress') {
        onProgress?.({
          scannedFiles: event.scannedFiles,
          totalFiles: event.totalFiles,
        });
        armInactivityTimer();
        continue;
      }
      if (event.type === 'fallback') {
        const hit = await searchSessionFileForQuery(
          path.join(chatsDir, event.name),
          lowerQuery,
          belongsToProject,
          signal,
        );
        if (
          hit &&
          (!options.includeSession ||
            (await options.includeSession(hit.sessionId, event.name)))
        ) {
          hits.push(hit);
          onHit?.(hit);
          if (hits.length >= maxResults) {
            stoppedEarly = true;
            break;
          }
        }
        armInactivityTimer();
        continue;
      }
      if (!(await belongsToProject(event.sessionId, event.cwd, signal))) {
        armInactivityTimer();
        continue;
      }
      const filePath = path.join(chatsDir, event.name);
      const result = await readAndConfirmMatchedLine(
        filePath,
        event,
        lowerQuery,
        signal,
      );
      if (result.kind === 'refused') {
        armInactivityTimer();
        continue;
      }
      const confirmed =
        result.kind === 'hit'
          ? result.hit
          : await searchSessionFileForQuery(
              filePath,
              lowerQuery,
              belongsToProject,
              signal,
            );
      if (
        confirmed &&
        (!options.includeSession ||
          (await options.includeSession(confirmed.sessionId, event.name)))
      ) {
        hits.push(confirmed);
        onHit?.(confirmed);
        if (hits.length >= maxResults) {
          stoppedEarly = true;
          break;
        }
      }
      armInactivityTimer();
    }

    clearInactivityTimer();
    if (stoppedEarly) {
      recordSessionScannerOutcome(binary, 'healthy');
    }
    signal?.throwIfAborted();
    if (stoppedEarly) {
      killHelper();
      return { hits, timedOut: false };
    }
    if (timedOut) {
      killHelper();
      return { hits, timedOut: true };
    }
    if (protocolInvalid) {
      // Two independent verdicts: 'healthy' here resets only the empty-stdout
      // SIGKILL retirement streak, while verdict.outcome feeds the cooldown gate.
      recordSessionScannerOutcome(binary, 'healthy');
      killHelper();
      return undefined;
    }

    if (!helperExited) {
      armInactivityTimer();
    }
    await exitPromise;
    clearInactivityTimer();
    if (signal?.aborted) {
      if (
        helperExited &&
        !spawnError &&
        exitCode === 0 &&
        exitSignal === null
      ) {
        recordSessionScannerOutcome(binary, 'healthy');
      }
      signal.throwIfAborted();
    }
    if (timedOut) {
      // A helper that hung on exit is still dead, but a completed scan must not
      // become partial once `done` was consumed. Keep the verdict transient so
      // repeated post-done exit hangs still arm the cooldown gate.
      killHelper();
      if (sawDone) {
        verdict.outcome = 'transient';
        verdict.detail = 'exit-hang';
      }
      return { hits, timedOut: !sawDone };
    }

    if (spawnError) {
      const code = spawnError.code;
      if (
        code === 'ENOENT' ||
        code === 'EACCES' ||
        code === 'ENOEXEC' ||
        code === 'EPERM'
      ) {
        retireSearchBinary(binary, code);
      }
      recordSessionScannerOutcome(binary, 'healthy');
      return undefined;
    }
    if (exitCode === 2 || exitCode === 126 || exitCode === 127) {
      if (options.textCache && exitCode === 2) {
        // An older binary that does not recognize search-sessions-text exits 2;
        // disable only the text subcommand so legacy search-sessions still runs.
        retireSearchTextSubcommand(binary, `exit code ${exitCode}`);
      } else {
        retireSearchBinary(binary, `exit code ${exitCode}`);
      }
      recordSessionScannerOutcome(binary, 'healthy');
      return undefined;
    }
    if (!sawHeader || !sawDone || exitCode !== 0 || exitSignal !== null) {
      if (exitSignal === 'SIGKILL' && !sawStdout) {
        verdict.outcome = 'sigkill-empty';
        verdict.detail = 'SIGKILL';
        recordSessionScannerOutcome(binary, 'sigkill-empty', 'search-sessions');
      } else {
        if (exitSignal !== null) {
          verdict.outcome = 'transient';
          verdict.detail = exitSignal;
        }
        recordSessionScannerOutcome(binary, 'healthy');
      }
      return undefined;
    }
    recordSessionScannerOutcome(binary, 'healthy');
    return { hits, timedOut: false };
  } catch (error) {
    if (signal?.aborted) {
      if (
        helperExited &&
        !spawnError &&
        exitCode === 0 &&
        exitSignal === null
      ) {
        recordSessionScannerOutcome(binary, 'healthy');
      }
      throw signal.reason ?? error;
    }
    recordSessionScannerOutcome(binary, 'healthy');
    return undefined;
  } finally {
    if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
    if (totalTimer !== undefined) clearTimeout(totalTimer);
    signal?.removeEventListener('abort', onAbort);
    rl?.close();
    child.stdout?.destroy();
    child.stdin?.destroy();
    killHelper();
  }
}

/**
 * Searches with the native helper when the shared transient gate allows it.
 *
 * During a cooldown the caller falls back to JavaScript immediately. When the
 * cooldown expires, the recovery attempt runs detached: this caller still gets
 * the JavaScript result, and the attempt only decides whether the native path
 * may be used again.
 */
export async function searchSessionsWithRust(
  options: SearchSessionsWithRustOptions,
): Promise<SessionContentSearchResult | undefined> {
  options.signal?.throwIfAborted();
  const binary = resolveSessionScanner(options.binaryPath);
  if (!binary || failedSearchBinaryPaths.has(binary)) return undefined;
  if (options.textCache && failedSearchTextBinaryPaths.has(binary)) {
    return undefined;
  }

  const attempt = admitSessionScan(binary, 'search-sessions', options.chatsDir);
  if (!attempt) return undefined;

  const verdict: { outcome: SessionScanOutcome; detail?: string } = {
    outcome: 'unclassified',
  };
  const isRetired = (): boolean =>
    failedSearchBinaryPaths.has(binary) ||
    isSessionScannerBinaryRetired(binary);
  const settle = (result: SessionContentSearchResult | undefined): void => {
    // Retiring during the attempt (search-local or global SIGKILL) already
    // cleared the gate entries. Settling now would re-arm a cooldown for a
    // binary that can never run again, leaving an orphan entry behind. If only
    // the text subcommand was disabled (exit 2 on an older helper), release
    // without penalizing the legacy search-sessions gate.
    if (
      isRetired() ||
      (options.textCache !== undefined &&
        failedSearchTextBinaryPaths.has(binary))
    ) {
      attempt.release();
      return;
    }
    if (result !== undefined && result.timedOut) {
      // A foreground deadline reflects a large/slow directory rather than a
      // broken helper: releasing the slot keeps later searches on the native
      // path instead of arming the 60s cooldown and falling back to a
      // single-threaded JS directory walk. A detached recovery probe still
      // settles transient so it backs off up the cooldown ladder.
      if (attempt.background) {
        attempt.settle('transient', verdict.detail);
      } else {
        attempt.release();
      }
      return;
    }
    if (result !== undefined && verdict.outcome === 'transient') {
      // A helper that emitted `done` and then hung on exit returned complete
      // hits (`timedOut: false`), but it still burned the 30s exit watchdog:
      // settle transient so repeated exit hangs arm the cooldown gate instead
      // of stalling every subsequent search for 30s.
      attempt.settle('transient', verdict.detail);
      return;
    }
    attempt.settle(
      result !== undefined ? 'healthy' : verdict.outcome,
      verdict.detail,
    );
  };

  if (attempt.background) {
    // No caller signal: a cancelled request must not cancel the probe. Its own
    // deadline is the only escape hatch, so the slot cannot be pinned forever.
    const deadline = new AbortController();
    const deadlineTimer = setTimeout(() => deadline.abort(), searchProbeMaxMs);
    deadlineTimer.unref?.();
    void runSearchSessionsAttempt(
      binary,
      {
        ...options,
        signal: deadline.signal,
        onHit: undefined,
        onProgress: undefined,
      },
      verdict,
      true,
    )
      .then(settle)
      .catch(() => {
        if (deadline.signal.aborted && !isRetired()) {
          // Internal probe deadline is not an empty-stdout external SIGKILL;
          // reset the shared SIGKILL retirement streak just like inactivity timeout.
          recordSessionScannerOutcome(binary, 'healthy');
          attempt.settle('transient', 'probe-deadline');
        } else {
          attempt.release();
        }
      })
      .finally(() => clearTimeout(deadlineTimer));
    return undefined;
  }

  try {
    const result = await runSearchSessionsAttempt(binary, options, verdict);
    settle(result);
    return result;
  } catch (error) {
    attempt.release();
    throw error;
  }
}

const SESSION_SEARCH_TEXT_BUILD_THROTTLE_MS = 60_000;
const SESSION_SEARCH_TEXT_BUILD_MAX_ENTRIES = 256;
const sessionSearchTextBuildAt = new Map<string, number>();
const sessionSearchTextBuildInFlight = new Set<string>();
let sessionSearchTextBuildEnabled = true;

export function setSessionSearchTextBuildForTesting(
  enabled: boolean | undefined,
): void {
  sessionSearchTextBuildEnabled = enabled ?? true;
}

export function resetSessionSearchTextBuildForTesting(): void {
  sessionSearchTextBuildAt.clear();
  sessionSearchTextBuildInFlight.clear();
  sessionSearchTextBuildEnabled = true;
}

/**
 * Builds projections off the request path. A search never pays for extraction:
 * it answers from a current sidecar or from the legacy matcher. This background,
 * throttled, byte-bounded build is what warms the cache, so the first search on
 * a cold store costs exactly what it costs today.
 */
function maybeBuildSessionSearchTextCache(
  chatsDir: string,
  cacheDir: string,
  maxFiles: number,
  binaryPath?: string,
): void {
  const binary = resolveSessionScanner(binaryPath);
  if (
    !binary ||
    failedSearchBinaryPaths.has(binary) ||
    failedSearchTextBinaryPaths.has(binary)
  ) {
    return;
  }
  if (!sessionSearchTextBuildEnabled) return;
  const now = Date.now();
  const last = sessionSearchTextBuildAt.get(cacheDir);
  if (
    last !== undefined &&
    now - last < SESSION_SEARCH_TEXT_BUILD_THROTTLE_MS
  ) {
    return;
  }
  if (sessionSearchTextBuildInFlight.has(cacheDir)) return;
  if (
    !sessionSearchTextBuildAt.has(cacheDir) &&
    sessionSearchTextBuildAt.size >= SESSION_SEARCH_TEXT_BUILD_MAX_ENTRIES
  ) {
    const oldest = sessionSearchTextBuildAt.keys().next().value;
    if (oldest !== undefined) sessionSearchTextBuildAt.delete(oldest);
  }
  sessionSearchTextBuildAt.set(cacheDir, now);
  sessionSearchTextBuildInFlight.add(cacheDir);

  const deadline = new AbortController();
  const timer = setTimeout(
    () => deadline.abort(),
    SESSION_SEARCH_TEXT_BUILD_DEADLINE_MS,
  );
  timer.unref?.();
  let settled = false;
  const release = () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    sessionSearchTextBuildInFlight.delete(cacheDir);
  };

  let child: ReturnType<SessionSearchSpawn>;
  try {
    child = spawnImpl(
      binary,
      [
        'build-search-text',
        chatsDir,
        '--text-cache-dir',
        cacheDir,
        '--max-files',
        String(Math.max(1, maxFiles)),
      ],
      { stdio: ['ignore', 'ignore', 'ignore'] },
    );
  } catch {
    release();
    return;
  }
  child.once('error', release);
  child.once('close', release);
  // Fire-and-forget: unref'ing the child (and the deadline timer above) is what
  // keeps a background build from holding the process open. The child is not
  // spawn-detached — it stays in this process group.
  // Exit code is deliberately ignored; never gate or retire the binary on it.
  unrefSessionScannerChild(child);
  deadline.signal.addEventListener(
    'abort',
    () => {
      release();
      terminateSessionScannerChild(child);
    },
    { once: true },
  );
}

export async function searchSessionContentInDir(options: {
  chatsDir: string;
  harnessDir?: string;
  query: string;
  searchOptions?: SessionContentSearchOptions;
  belongsToProject: ProjectMembershipCheck;
  binaryPath?: string;
  runtimeBaseDir?: string;
}): Promise<SessionContentSearchResult> {
  const {
    chatsDir,
    harnessDir,
    query,
    searchOptions = {},
    belongsToProject,
    binaryPath,
    runtimeBaseDir,
  } = options;
  const {
    maxFiles = 200,
    maxResults = 20,
    signal,
    threads,
    onProgress,
    onHit: notifyHit,
    allowSidecarWrite,
  } = searchOptions;
  // A failed native stream may already have delivered hits before JS retries.
  const delivered = new Set<string>();
  const onHit = notifyHit
    ? (hit: SessionContentSearchHit) => {
        if (delivered.has(hit.sessionId) || delivered.size >= maxResults)
          return;
        delivered.add(hit.sessionId);
        notifyHit(hit);
      }
    : undefined;

  // Normalize whitespace the same way snippets collapse it, so matching
  // and excerpting see the same text (`a  b` matches "a b" and the query
  // `a  b` matches both). normalizeSigma keeps the query's fold aligned
  // with the per-code-point text fold (Greek final sigma).
  const lowerQuery = normalizeSessionSearchQuery(query);
  if (!lowerQuery) return { hits: [], timedOut: false };
  signal?.throwIfAborted();
  if (!(maxResults > 0) || Number.isNaN(maxFiles))
    return { hits: [], timedOut: false };

  let fileNames: string[] = [];
  try {
    fileNames = fs.readdirSync(chatsDir);
  } catch (error) {
    signal?.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
  signal?.throwIfAborted();

  let harnessFileNames: string[] = [];
  if (harnessDir !== undefined) {
    try {
      harnessFileNames = fs.readdirSync(harnessDir);
    } catch (error) {
      signal?.throwIfAborted();
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ENAMETOOLONG') {
        throw error;
      }
    }
  }
  signal?.throwIfAborted();

  // Name-only count: both the native eligibility threshold and `truncated`
  // read it without statting files on the native body-only path. Both scanners
  // skip symlinks and non-files, so this count is an upper bound on what they
  // inspect — `truncated` can over-report the cap in a chats dir holding more
  // than `maxFiles` matching symlinks, but it never misses a real cap.
  let sessionFileCount = 0;
  const legacyLowerNames = new Set<string>();
  const legacyNameByLower = new Map<string, string>();
  const titleFiles = new Map<string, string>();
  for (const name of fileNames) {
    if (SESSION_FILE_PATTERN.test(name)) {
      sessionFileCount++;
      const lowerName = name.toLowerCase();
      legacyLowerNames.add(lowerName);
      if (!legacyNameByLower.has(lowerName)) {
        legacyNameByLower.set(lowerName, name);
      }
    } else if (name.endsWith(SESSION_TITLE_SIDECAR_SUFFIX)) {
      const stem = name.slice(0, -SESSION_TITLE_SIDECAR_SUFFIX.length);
      titleFiles.set(stem.toLowerCase() + '.jsonl', name);
    }
  }

  const harnessCandidates: Array<{
    name: string;
    mtime: number;
    filePath: string;
  }> = [];
  const shadowedLegacyLowerNames = new Set<string>();
  const harnessHeadMetaByPath = new Map<
    string,
    Awaited<ReturnType<typeof readHarnessTranscriptMetaAsync>> | null
  >();
  let harnessOversizedSkipped = false;
  if (harnessDir !== undefined && harnessFileNames.length > 0) {
    for (const [index, name] of harnessFileNames.entries()) {
      if (SESSION_FILE_PATTERN.test(name)) {
        const filePath = path.join(harnessDir, name);
        try {
          const st = fs.lstatSync(filePath);
          if (st.isSymbolicLink() || !st.isFile()) continue;
          if (st.size === 0) continue;
          const lowerName = name.toLowerCase();
          if (st.size > MAX_HARNESS_SEARCH_BYTES) {
            if (!legacyLowerNames.has(lowerName)) {
              harnessOversizedSkipped = true;
            }
            continue;
          }
          if (legacyLowerNames.has(lowerName)) {
            const meta = await readHarnessTranscriptMetaAsync(filePath, {
              signal,
            });
            signal?.throwIfAborted();
            harnessHeadMetaByPath.set(filePath, meta ?? null);
            const expectedId = name.slice(0, -'.jsonl'.length).toLowerCase();
            if (
              !meta ||
              typeof meta.sessionId !== 'string' ||
              typeof meta.cwd !== 'string' ||
              meta.sessionId.toLowerCase() !== expectedId ||
              !(await belongsToProject(meta.sessionId, meta.cwd, signal))
            ) {
              continue;
            }
            shadowedLegacyLowerNames.add(lowerName);
          }
          harnessCandidates.push({ name, mtime: st.mtimeMs, filePath });
        } catch (error) {
          if (signal?.aborted) throw error;
          // Skip files we can't stat
        }
      }
      if ((index + 1) % SESSION_SEARCH_CANCEL_YIELD_INTERVAL === 0) {
        signal?.throwIfAborted();
        await new Promise<void>((resolve) => setImmediate(resolve));
        signal?.throwIfAborted();
      }
    }
  }
  signal?.throwIfAborted();

  const nonShadowedLegacyCount = Math.max(
    0,
    sessionFileCount - shadowedLegacyLowerNames.size,
  );
  const totalCandidateCount = nonShadowedLegacyCount + harnessCandidates.length;
  if (totalCandidateCount === 0) {
    return {
      hits: [],
      timedOut: false,
      ...(harnessOversizedSkipped ? { truncated: true } : {}),
    };
  }

  const effectiveMaxFiles =
    maxFiles === Number.POSITIVE_INFINITY
      ? Math.max(1, totalCandidateCount)
      : Math.min(Number.MAX_SAFE_INTEGER, Math.max(1, Math.trunc(maxFiles)));
  // With a projection cache an unchanged transcript costs a stat plus a tiny
  // sidecar read, so an uncapped search considers every session. The raw-scan
  // slot budget stays at effectiveMaxFiles (200 by default), bounding raw work
  // per search; the background builder separately caps each run at
  // 1 GiB (up to cachedMaxFiles candidates).
  const cachedMaxFiles =
    searchOptions.maxFiles === undefined
      ? Math.max(1, Math.max(sessionFileCount, totalCandidateCount))
      : effectiveMaxFiles;
  const canTryRust =
    nonShadowedLegacyCount > 0 &&
    !isRustSessionSearchDisabled() &&
    !HAS_LONE_SURROGATE.test(lowerQuery) &&
    resolveSessionScanner(binaryPath) !== undefined;

  type Candidate = { name: string; mtime: number };
  const byRecency = (a: Candidate, b: Candidate) =>
    b.mtime - a.mtime || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  let preStattedFiles: Candidate[] | undefined;
  let totalBytes = 0;
  const collectLegacyFiles = async () => {
    if (preStattedFiles) return preStattedFiles;
    const collected: Candidate[] = [];
    for (const [index, name] of fileNames.entries()) {
      if ((index + 1) % SESSION_SEARCH_CANCEL_YIELD_INTERVAL === 0) {
        signal?.throwIfAborted();
        await new Promise<void>((resolve) => setImmediate(resolve));
        signal?.throwIfAborted();
      }
      if (
        !SESSION_FILE_PATTERN.test(name) ||
        shadowedLegacyLowerNames.has(name.toLowerCase())
      )
        continue;
      try {
        const st = fs.lstatSync(path.join(chatsDir, name));
        if (st.isSymbolicLink() || !st.isFile()) continue;
        collected.push({ name, mtime: st.mtimeMs });
        totalBytes += st.size;
      } catch {
        // Skip files we can't stat.
      }
    }
    preStattedFiles = collected;
    return collected;
  };

  let shouldTryRust = canTryRust;
  if (canTryRust && nonShadowedLegacyCount < getRustSessionSearchMinFiles()) {
    await collectLegacyFiles();
    shouldTryRust = totalBytes >= getRustSessionSearchMinBytes();
  }

  const searchTitle = async (name: string) => {
    const sidecar = titleFiles.get(name.toLowerCase());
    if (!sidecar) return undefined;
    return searchTitleSidecar(
      path.join(chatsDir, name),
      path.join(chatsDir, sidecar),
      lowerQuery,
      belongsToProject,
      signal,
    );
  };

  if (shouldTryRust) {
    type RankedHit = Candidate & { hit: SessionContentSearchHit };
    const titleHits: RankedHit[] = [];
    const titleHistoryMatchedIds = new Set<string>();
    if (titleFiles.size) {
      const sidecarOwners: Candidate[] = [];
      if (effectiveMaxFiles >= sessionFileCount) {
        for (const lowerName of titleFiles.keys()) {
          if (shadowedLegacyLowerNames.has(lowerName)) continue;
          const actualName = legacyNameByLower.get(lowerName);
          if (!actualName) continue;
          try {
            const st = fs.lstatSync(path.join(chatsDir, actualName));
            if (st.isSymbolicLink() || !st.isFile()) continue;
            sidecarOwners.push({ name: actualName, mtime: st.mtimeMs });
          } catch {
            // Skip files we can't stat.
          }
        }
      } else {
        const candidates = (await collectLegacyFiles())
          .sort(byRecency)
          .slice(0, effectiveMaxFiles);
        for (const file of candidates) {
          if (!titleFiles.has(file.name.toLowerCase())) continue;
          sidecarOwners.push(file);
        }
      }
      const eligible = sidecarOwners
        .sort(byRecency)
        .slice(0, effectiveMaxFiles);
      for (const file of eligible) {
        signal?.throwIfAborted();
        const hit = await searchTitle(file.name);
        if (!hit || titleHistoryMatchedIds.has(hit.sessionId.toLowerCase()))
          continue;
        if (
          searchOptions.includeSession &&
          !(await searchOptions.includeSession(hit.sessionId, file.name))
        )
          continue;
        titleHistoryMatchedIds.add(hit.sessionId.toLowerCase());
        titleHits.push({ ...file, hit });
        if (titleHits.length > maxResults) break;
      }
    }
    const needsMerge = harnessCandidates.length > 0 || titleHits.length > 0;
    const rustHitFileNames = needsMerge ? new Map<string, string>() : undefined;

    const rustIncludeSession =
      shadowedLegacyLowerNames.size > 0 ||
      titleHistoryMatchedIds.size > 0 ||
      rustHitFileNames !== undefined ||
      searchOptions.includeSession
        ? async (sessionId: string, fileName: string) => {
            if (shadowedLegacyLowerNames.has(fileName.toLowerCase())) {
              return false;
            }
            if (titleHistoryMatchedIds.has(sessionId.toLowerCase())) {
              return false;
            }
            if (
              searchOptions.includeSession &&
              !(await searchOptions.includeSession(sessionId, fileName))
            ) {
              return false;
            }
            rustHitFileNames?.set(sessionId.toLowerCase(), fileName);
            return true;
          }
        : undefined;

    // Every native arm forwards the bounded worker count and live callbacks.
    // Defer streaming when a Harness or former-title match could displace
    // a native hit in the global recency order.
    const nativeOptions = {
      includeSession: rustIncludeSession,
      chatsDir,
      lowerQuery,
      maxResults,
      belongsToProject,
      signal,
      binaryPath,
      ...(threads !== undefined ? { threads } : {}),
      ...(onProgress ? { onProgress } : {}),
      ...(!needsMerge && onHit ? { onHit } : {}),
    };
    const withMergedHarnessAndTruncation = async (
      result: SessionContentSearchResult,
    ): Promise<SessionContentSearchResult> => {
      if (!needsMerge) {
        return {
          ...result,
          ...(totalCandidateCount > effectiveMaxFiles
            ? { truncated: true }
            : {}),
        };
      }
      const combined: RankedHit[] = [...titleHits];
      for (const hit of result.hits) {
        const name =
          rustHitFileNames?.get(hit.sessionId.toLowerCase()) ??
          `${hit.sessionId}.jsonl`;
        let mtime = 0;
        try {
          mtime = fs.lstatSync(path.join(chatsDir, name)).mtimeMs;
        } catch {
          // Vanished after confirmation; keep with lowest mtime tiebreak.
        }
        combined.push({ hit, mtime, name });
      }
      combined.sort(byRecency);

      const kthDistinctMtime = (
        list: RankedHit[],
        k: number,
      ): number | undefined => {
        const seen = new Set<string>();
        for (const entry of list) {
          const lower = entry.hit.sessionId.toLowerCase();
          if (seen.has(lower)) continue;
          seen.add(lower);
          if (seen.size === k) return entry.mtime;
        }
        return undefined;
      };

      if (!result.timedOut) {
        harnessCandidates.sort(byRecency);
        const boundedHarness = harnessCandidates.slice(0, effectiveMaxFiles);
        for (const [index, file] of boundedHarness.entries()) {
          signal?.throwIfAborted();
          const cutoffMtime = kthDistinctMtime(combined, maxResults);
          if (cutoffMtime !== undefined && cutoffMtime > file.mtime) {
            break;
          }
          if ((index + 1) % SESSION_SEARCH_CANCEL_YIELD_INTERVAL === 0) {
            await new Promise<void>((resolve) => setImmediate(resolve));
            signal?.throwIfAborted();
          }
          const expectedSessionId = file.name.slice(0, -'.jsonl'.length);
          const hit = await searchHarnessSessionFileForQuery(
            file.filePath,
            expectedSessionId,
            lowerQuery,
            belongsToProject,
            signal,
            harnessHeadMetaByPath.get(file.filePath),
          );
          if (
            hit &&
            (!searchOptions.includeSession ||
              (await searchOptions.includeSession(hit.sessionId, file.name)))
          ) {
            combined.push({
              hit,
              mtime: file.mtime,
              name: file.name,
            });
            combined.sort(byRecency);
          }
        }
      }

      const finalHits: SessionContentSearchHit[] = [];
      const seenLower = new Set<string>();
      for (const entry of combined) {
        signal?.throwIfAborted();
        if (finalHits.length >= maxResults) break;
        const lowerId = entry.hit.sessionId.toLowerCase();
        if (seenLower.has(lowerId)) continue;
        seenLower.add(lowerId);
        finalHits.push(entry.hit);
        onHit?.(entry.hit);
      }
      signal?.throwIfAborted();
      return {
        hits: finalHits,
        timedOut: result.timedOut,
        ...(totalCandidateCount > effectiveMaxFiles ||
        harnessOversizedSkipped ||
        titleHits.some(({ hit }) => !seenLower.has(hit.sessionId.toLowerCase()))
          ? { truncated: true }
          : {}),
      };
    };
    const rustRawMaxFiles = Math.min(
      Number.MAX_SAFE_INTEGER,
      effectiveMaxFiles + shadowedLegacyLowerNames.size,
    );
    const rustCachedMaxFiles =
      searchOptions.maxFiles === undefined
        ? cachedMaxFiles
        : Math.min(
            Number.MAX_SAFE_INTEGER,
            cachedMaxFiles + shadowedLegacyLowerNames.size,
          );
    const textCacheDir =
      runtimeBaseDir !== undefined && !isSessionSearchTextCacheDisabled()
        ? await resolveSessionSearchTextCacheDir(runtimeBaseDir, chatsDir, {
            allowWrite: allowSidecarWrite !== false,
            ...(signal ? { signal } : {}),
          })
        : undefined;
    if (textCacheDir !== undefined) {
      const cachedHits = await searchSessionsWithRust({
        ...nativeOptions,
        maxFiles: rustCachedMaxFiles,
        textCache: {
          dir: textCacheDir,
          maxRawFiles: rustRawMaxFiles,
        },
      });
      if (cachedHits !== undefined) {
        if (allowSidecarWrite !== false) {
          maybeBuildSessionSearchTextCache(
            chatsDir,
            textCacheDir,
            rustCachedMaxFiles,
            binaryPath,
          );
          void pruneSessionSearchTextCache(chatsDir, textCacheDir).catch(
            () => {},
          );
        }
        return await withMergedHarnessAndTruncation(cachedHits);
      }
      signal?.throwIfAborted();
      // Only fall back to legacy search-sessions on the same request when
      // search-sessions-text itself is disabled for this binary (exit 2 on an
      // older helper). Any other failure (inactivity timeout, SIGKILL, gate
      // cooldown, protocol error) falls straight through to JS so one request
      // never double-stalls or double-counts a SIGKILL against the same binary.
      const resolvedBinary = resolveSessionScanner(binaryPath);
      if (resolvedBinary && failedSearchTextBinaryPaths.has(resolvedBinary)) {
        const rustHits = await searchSessionsWithRust({
          ...nativeOptions,
          maxFiles: rustRawMaxFiles,
        });
        if (rustHits !== undefined) {
          return await withMergedHarnessAndTruncation(rustHits);
        }
        signal?.throwIfAborted();
      }
    } else {
      const rustHits = await searchSessionsWithRust({
        ...nativeOptions,
        maxFiles: rustRawMaxFiles,
      });
      if (rustHits !== undefined) {
        return await withMergedHarnessAndTruncation(rustHits);
      }
      signal?.throwIfAborted();
    }
  }

  const legacyFiles = await collectLegacyFiles();
  const files: Array<{
    name: string;
    mtime: number;
    filePath: string;
    isHarness: boolean;
  }> = [
    ...harnessCandidates.map((file) => ({ ...file, isHarness: true })),
    ...legacyFiles.map((file) => ({
      name: file.name,
      mtime: file.mtime,
      filePath: path.join(chatsDir, file.name),
      isHarness: false,
    })),
  ];

  files.sort(byRecency);
  const truncated = files.length > effectiveMaxFiles || harnessOversizedSkipped;
  const boundedFiles = files.slice(0, effectiveMaxFiles);
  signal?.throwIfAborted();

  const hits: SessionContentSearchHit[] = [];
  const seenSessionIds = new Set<string>();
  for (const [index, file] of boundedFiles.entries()) {
    signal?.throwIfAborted();
    if (hits.length >= maxResults && !titleFiles.size) break;
    if ((index + 1) % SESSION_SEARCH_CANCEL_YIELD_INTERVAL === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      signal?.throwIfAborted();
    }
    const titleHit =
      file.isHarness || !titleFiles.size
        ? undefined
        : await searchTitle(file.name);
    if (!titleHit && hits.length >= maxResults) continue;
    const hit =
      titleHit ??
      (file.isHarness
        ? await searchHarnessSessionFileForQuery(
            file.filePath,
            file.name.slice(0, -'.jsonl'.length),
            lowerQuery,
            belongsToProject,
            signal,
            harnessHeadMetaByPath.get(file.filePath),
          )
        : await searchSessionFileForQuery(
            file.filePath,
            lowerQuery,
            belongsToProject,
            signal,
          ));
    if (
      hit &&
      !seenSessionIds.has(hit.sessionId.toLowerCase()) &&
      (!searchOptions.includeSession ||
        (await searchOptions.includeSession(hit.sessionId, file.name)))
    ) {
      signal?.throwIfAborted();
      if (hits.length >= maxResults)
        return { hits, timedOut: false, truncated: true };
      seenSessionIds.add(hit.sessionId.toLowerCase());
      hits.push(hit);
      onHit?.(hit);
    }
  }
  signal?.throwIfAborted();
  return { hits, timedOut: false, ...(truncated ? { truncated: true } : {}) };
}
