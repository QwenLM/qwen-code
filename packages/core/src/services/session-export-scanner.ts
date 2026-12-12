/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createDebugLogger } from '../utils/debugLogger.js';
import { hasVerifiableInode } from '../utils/file-identity.js';
import type { ChatRecord } from './chatRecordingService.js';
import {
  MAX_EMPTY_STDOUT_LINES,
  createSessionScanInactivityWatchdog,
  isRustSessionScanDisabled,
  resolveSessionScanner,
} from './session-scanner.js';
import {
  SessionTranscriptTooLargeError,
  getSessionTranscriptMaxLineBytes,
} from './session-transcript-reader.js';

const debugLogger = createDebugLogger('SESSION_EXPORT_SCAN');

export const RUST_EXPORT_PROJECTION_DEFAULT_MIN_BYTES = 2 * 1024 * 1024;
const MIN_STDOUT_LINE_CAP_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_BYTES = 8 * 1024;
const CLOSE_GRACE_MS = 200;

// Lone UTF-16 surrogates cannot round-trip cleanly across UTF-8 argv/stdout.
const HAS_LONE_SURROGATE =
  /(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])/;

export type SessionExportScanSpawn = typeof spawn;
let spawnImpl: SessionExportScanSpawn = spawn;

export function setSessionExportScanSpawnForTesting(
  fn: SessionExportScanSpawn | undefined,
): void {
  spawnImpl = fn ?? spawn;
}

export function resetSessionExportScannerForTesting(): void {
  spawnImpl = spawn;
}

export function isRustExportProjectionDisabled(): boolean {
  if (isRustSessionScanDisabled()) return true;
  const value = process.env['QWEN_DISABLE_RUST_EXPORT_PROJECTION']?.trim();
  return value === '1' || value?.toLowerCase() === 'true';
}

export function getRustExportProjectionMinBytes(): number {
  const raw = process.env['QWEN_EXPORT_PROJECTION_MIN_BYTES']?.trim();
  if (!raw) return RUST_EXPORT_PROJECTION_DEFAULT_MIN_BYTES;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return RUST_EXPORT_PROJECTION_DEFAULT_MIN_BYTES;
  }
  return Math.floor(parsed);
}

export interface ProjectedExportHeader {
  readonly version: 1;
  readonly sessionId: string;
  readonly firstCwd: string | undefined;
  readonly firstTimestamp: string;
  readonly excludedInternalSystemCount: number;
  readonly activeRecordCount: number;
  readonly emittedRecordCount: number;
  readonly fileSize: number;
}

export interface StreamProjectedSessionExportOptions {
  readonly filePath: string;
  readonly sessionId: string;
  readonly expectedSize?: number;
  readonly expectedDev?: number;
  readonly expectedIno?: number;
  readonly maxBytes?: number;
  readonly maxLineBytes?: number;
  readonly signal?: AbortSignal;
  readonly onHeader: (
    header: ProjectedExportHeader,
  ) => Promise<boolean> | boolean;
  readonly onRecord: (
    record: ChatRecord,
    index: number,
  ) => Promise<void> | void;
}

export type StreamProjectedSessionExportOutcome =
  | { readonly status: 'ok'; readonly header: ProjectedExportHeader }
  | { readonly status: 'empty' }
  | { readonly status: 'project_mismatch' }
  | { readonly status: 'too_large'; readonly measuredBytes: number }
  | { readonly status: 'changed' }
  | { readonly status: 'aborted' }
  | { readonly status: 'fallback'; readonly reason: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function parseProjectedHeader(raw: string): ProjectedExportHeader | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isPlainObject(parsed)) return undefined;
  if (parsed['version'] !== 1) return undefined;
  if (
    typeof parsed['sessionId'] !== 'string' ||
    parsed['sessionId'].length === 0
  ) {
    return undefined;
  }
  const firstCwd = parsed['firstCwd'];
  if (firstCwd !== null && typeof firstCwd !== 'string') {
    return undefined;
  }
  if (typeof parsed['firstTimestamp'] !== 'string') {
    return undefined;
  }
  if (
    !isNonNegativeSafeInt(parsed['excludedInternalSystemCount']) ||
    !isNonNegativeSafeInt(parsed['activeRecordCount']) ||
    !isNonNegativeSafeInt(parsed['emittedRecordCount']) ||
    !isNonNegativeSafeInt(parsed['fileSize'])
  ) {
    return undefined;
  }
  return {
    version: 1,
    sessionId: parsed['sessionId'],
    firstCwd: firstCwd === null ? undefined : firstCwd,
    firstTimestamp: parsed['firstTimestamp'],
    excludedInternalSystemCount: parsed['excludedInternalSystemCount'],
    activeRecordCount: parsed['activeRecordCount'],
    emittedRecordCount: parsed['emittedRecordCount'],
    fileSize: parsed['fileSize'],
  };
}

export async function streamProjectedSessionExport(
  options: StreamProjectedSessionExportOptions,
): Promise<StreamProjectedSessionExportOutcome> {
  if (options.signal?.aborted) {
    return { status: 'aborted' };
  }
  if (isRustExportProjectionDisabled()) {
    return { status: 'fallback', reason: 'disabled' };
  }
  if (
    HAS_LONE_SURROGATE.test(options.filePath) ||
    HAS_LONE_SURROGATE.test(options.sessionId)
  ) {
    return { status: 'fallback', reason: 'lone_surrogate' };
  }

  const binary = resolveSessionScanner();
  if (!binary) {
    return { status: 'fallback', reason: 'no_binary' };
  }

  const maxLineBytes =
    options.maxLineBytes ?? getSessionTranscriptMaxLineBytes();
  const stdoutLineCap = Math.max(
    MIN_STDOUT_LINE_CAP_BYTES,
    maxLineBytes + 64 * 1024,
  );
  const args = [
    'project-export',
    options.filePath,
    '--expected-session-id',
    options.sessionId,
    '--max-line-bytes',
    String(maxLineBytes),
  ];
  if (options.expectedSize !== undefined) {
    args.push('--expected-size', String(options.expectedSize));
  }
  if (options.expectedDev !== undefined && options.expectedIno !== undefined) {
    args.push(
      '--expected-dev',
      String(options.expectedDev),
      '--expected-ino',
      String(options.expectedIno),
    );
  }
  if (options.maxBytes !== undefined) {
    args.push('--max-bytes', String(options.maxBytes));
  }

  let child: ReturnType<SessionExportScanSpawn>;
  try {
    child = spawnImpl(binary, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (error) {
    debugLogger.warn('Failed to spawn Rust project-export helper:', error);
    return { status: 'fallback', reason: 'spawn_throw' };
  }

  if (!child.stdout) {
    child.kill('SIGKILL');
    return { status: 'fallback', reason: 'no_stdout' };
  }

  let stderrBytes = 0;
  const stderrChunks: Buffer[] = [];
  child.stderr?.on('data', (chunk: Buffer | string) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (stderrBytes >= MAX_STDERR_BYTES) return;
    const take = buf.subarray(0, MAX_STDERR_BYTES - stderrBytes);
    stderrChunks.push(take);
    stderrBytes += take.length;
  });

  let spawnError: Error | undefined;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  let closed = false;
  const closePromise = new Promise<void>((resolve) => {
    const finish = (): void => {
      if (closed) return;
      closed = true;
      resolve();
    };
    child.once('error', (err) => {
      spawnError = err;
      finish();
    });
    child.once('close', (code, sig) => {
      exitCode = code;
      exitSignal = sig;
      finish();
    });
  });

  let timedOut = false;
  let aborted = false;
  const watchdog = createSessionScanInactivityWatchdog(
    'project-export',
    child,
    () => {
      timedOut = true;
    },
    debugLogger,
  );

  const onAbort = (): void => {
    aborted = true;
    child.kill('SIGKILL');
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });

  const stopChild = (): void => {
    if (!closed) {
      child.kill('SIGKILL');
    }
    child.stdout?.destroy();
    child.stderr?.destroy();
  };

  let header: ProjectedExportHeader | undefined;
  let trailerStatus: 'ok' | 'changed' | undefined;
  let terminalOutcome: StreamProjectedSessionExportOutcome | undefined;
  let emittedCount = 0;
  let emptyLines = 0;

  const processFrame = async (lineStr: string): Promise<boolean> => {
    if (lineStr.length === 0) {
      emptyLines += 1;
      if (emptyLines > MAX_EMPTY_STDOUT_LINES) {
        terminalOutcome = { status: 'fallback', reason: 'excess_empty_lines' };
        return false;
      }
      return true;
    }

    const tab = lineStr.indexOf('\t');
    if (tab !== 1) {
      terminalOutcome = { status: 'fallback', reason: 'malformed_frame' };
      return false;
    }
    const tag = lineStr[0];
    const payload = lineStr.slice(2);

    if (tag === 's') {
      if (header !== undefined || trailerStatus !== undefined) {
        terminalOutcome = { status: 'fallback', reason: 'unexpected_status' };
        return false;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(payload);
      } catch {
        terminalOutcome = { status: 'fallback', reason: 'invalid_status_json' };
        return false;
      }
      if (!isPlainObject(parsed) || typeof parsed['status'] !== 'string') {
        terminalOutcome = { status: 'fallback', reason: 'invalid_status' };
        return false;
      }
      switch (parsed['status']) {
        case 'empty':
          terminalOutcome = { status: 'empty' };
          return false;
        case 'changed':
          terminalOutcome = { status: 'changed' };
          return false;
        case 'too_large':
          if (isNonNegativeSafeInt(parsed['measuredBytes'])) {
            terminalOutcome = {
              status: 'too_large',
              measuredBytes: parsed['measuredBytes'],
            };
          } else {
            terminalOutcome = {
              status: 'fallback',
              reason: 'invalid_too_large',
            };
          }
          return false;
        case 'line_too_large':
          terminalOutcome = { status: 'fallback', reason: 'line_too_large' };
          return false;
        case 'fallback':
          terminalOutcome = {
            status: 'fallback',
            reason:
              typeof parsed['reason'] === 'string'
                ? parsed['reason']
                : 'helper_fallback',
          };
          return false;
        default:
          terminalOutcome = { status: 'fallback', reason: 'unknown_status' };
          return false;
      }
    }

    if (tag === 'h') {
      if (header !== undefined || trailerStatus !== undefined) {
        terminalOutcome = { status: 'fallback', reason: 'duplicate_header' };
        return false;
      }
      const parsedHeader = parseProjectedHeader(payload);
      if (!parsedHeader) {
        terminalOutcome = { status: 'fallback', reason: 'invalid_header' };
        return false;
      }
      header = parsedHeader;
      const accepted = await options.onHeader(parsedHeader);
      watchdog.reset();
      if (!accepted) {
        terminalOutcome = { status: 'project_mismatch' };
        return false;
      }
      return true;
    }

    if (tag === 'r') {
      if (
        header === undefined ||
        trailerStatus !== undefined ||
        emittedCount >= header.emittedRecordCount
      ) {
        terminalOutcome = { status: 'fallback', reason: 'unexpected_record' };
        return false;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(payload);
      } catch {
        terminalOutcome = { status: 'fallback', reason: 'invalid_record_json' };
        return false;
      }
      if (!isPlainObject(parsed)) {
        terminalOutcome = { status: 'fallback', reason: 'non_object_record' };
        return false;
      }
      await options.onRecord(parsed as unknown as ChatRecord, emittedCount);
      emittedCount += 1;
      watchdog.reset();
      return true;
    }

    if (tag === 't') {
      if (header === undefined || trailerStatus !== undefined) {
        terminalOutcome = { status: 'fallback', reason: 'unexpected_trailer' };
        return false;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(payload);
      } catch {
        terminalOutcome = {
          status: 'fallback',
          reason: 'invalid_trailer_json',
        };
        return false;
      }
      if (
        !isPlainObject(parsed) ||
        (parsed['status'] !== 'ok' && parsed['status'] !== 'changed')
      ) {
        terminalOutcome = { status: 'fallback', reason: 'invalid_trailer' };
        return false;
      }
      trailerStatus = parsed['status'];
      return true;
    }

    terminalOutcome = { status: 'fallback', reason: 'unknown_tag' };
    return false;
  };

  try {
    let pendingChunks: Buffer[] = [];
    let pendingBytes = 0;

    outer: for await (const rawChunk of child.stdout) {
      if (aborted || timedOut) {
        stopChild();
        break outer;
      }
      watchdog.reset();
      const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      let cursor = 0;
      while (cursor < buf.length) {
        if (aborted || timedOut) {
          stopChild();
          break outer;
        }
        const nl = buf.indexOf(0x0a, cursor);
        if (nl === -1) {
          const seg = buf.subarray(cursor);
          if (pendingBytes + seg.length > stdoutLineCap) {
            terminalOutcome = { status: 'fallback', reason: 'stdout_line_cap' };
            stopChild();
            break outer;
          }
          pendingChunks.push(seg);
          pendingBytes += seg.length;
          break;
        }
        const seg = buf.subarray(cursor, nl);
        if (pendingBytes + seg.length > stdoutLineCap) {
          terminalOutcome = { status: 'fallback', reason: 'stdout_line_cap' };
          stopChild();
          break outer;
        }
        const lineBuf =
          pendingChunks.length === 0
            ? seg
            : Buffer.concat([...pendingChunks, seg], pendingBytes + seg.length);
        pendingChunks = [];
        pendingBytes = 0;
        const trimmedBuf =
          lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d
            ? lineBuf.subarray(0, lineBuf.length - 1)
            : lineBuf;
        const keepGoing = await processFrame(trimmedBuf.toString('utf8'));
        if (!keepGoing) {
          stopChild();
          break outer;
        }
        cursor = nl + 1;
      }
    }

    if (!terminalOutcome && pendingBytes > 0) {
      const lineBuf = Buffer.concat(pendingChunks, pendingBytes);
      const trimmedBuf =
        lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d
          ? lineBuf.subarray(0, lineBuf.length - 1)
          : lineBuf;
      await processFrame(trimmedBuf.toString('utf8'));
    }
  } catch (error) {
    stopChild();
    if (aborted) return { status: 'aborted' };
    if (timedOut) return { status: 'fallback', reason: 'timeout' };
    if (terminalOutcome) return terminalOutcome;
    throw error;
  } finally {
    watchdog.clear();
    options.signal?.removeEventListener('abort', onAbort);
    if (!closed) {
      const graceTimer = setTimeout(() => {
        if (!closed) child.kill('SIGKILL');
      }, CLOSE_GRACE_MS);
      graceTimer.unref?.();
      await closePromise;
      clearTimeout(graceTimer);
    }
  }

  if (aborted) return { status: 'aborted' };
  if (timedOut) return { status: 'fallback', reason: 'timeout' };
  if (terminalOutcome) return terminalOutcome;
  if (spawnError) {
    debugLogger.warn('Rust project-export spawn error:', spawnError);
    return { status: 'fallback', reason: 'spawn_error' };
  }
  if (exitCode !== 0 || exitSignal !== null) {
    const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim();
    debugLogger.warn(
      `Rust project-export exited abnormally (code=${exitCode}, signal=${exitSignal}): ${stderrText}`,
    );
    return { status: 'fallback', reason: 'nonzero_exit' };
  }
  if (trailerStatus === 'changed') {
    return { status: 'changed' };
  }
  if (
    trailerStatus === 'ok' &&
    header !== undefined &&
    emittedCount === header.emittedRecordCount
  ) {
    return { status: 'ok', header };
  }
  return { status: 'fallback', reason: 'incomplete_stream' };
}

const EXPORT_SESSION_FILE_PATTERN = /^[0-9a-fA-F-]{32,36}\.jsonl$/;

export interface StreamSessionForExportOptions {
  readonly archiveState: 'active' | 'archived';
  readonly maxBytes?: number;
  readonly signal?: AbortSignal;
  readonly onHeader: (header: ProjectedExportHeader) => Promise<void> | void;
  readonly onRecord: (
    record: ChatRecord,
    index: number,
  ) => Promise<void> | void;
}

export type StreamSessionForExportOutcome =
  | { readonly status: 'ok'; readonly header: ProjectedExportHeader }
  | { readonly status: 'not_found' }
  | { readonly status: 'aborted' }
  | { readonly status: 'fallback'; readonly reason: string };

export interface RunStreamSessionForExportDeps<TIdentity> {
  readonly sessionId: string;
  readonly filePath: string;
  readonly options: StreamSessionForExportOptions;
  readonly readArchiveIdentity: (filePath: string) => TIdentity | undefined;
  readonly verifyArchiveIdentity: (
    filePath: string,
    identity: TIdentity,
  ) => void;
  readonly belongsToCurrentProject: (
    sessionId: string,
    cwd: string,
    signal?: AbortSignal,
  ) => Promise<boolean>;
}

export async function runStreamSessionForExport<TIdentity>(
  deps: RunStreamSessionForExportDeps<TIdentity>,
): Promise<StreamSessionForExportOutcome> {
  const { sessionId, filePath, options } = deps;
  if (options.signal?.aborted) {
    return { status: 'aborted' };
  }
  if (isRustExportProjectionDisabled()) {
    return { status: 'fallback', reason: 'disabled' };
  }
  if (
    options.archiveState === 'archived' &&
    !EXPORT_SESSION_FILE_PATTERN.test(`${sessionId}.jsonl`)
  ) {
    return { status: 'not_found' };
  }

  let stats: fs.Stats;
  try {
    stats = fs.statSync(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return {
      status: 'fallback',
      reason: code === 'ENOENT' ? 'enoent' : 'stat_error',
    };
  }
  if (!stats.isFile()) {
    return { status: 'fallback', reason: 'not_regular' };
  }
  if (options.maxBytes !== undefined && stats.size > options.maxBytes) {
    throw new SessionTranscriptTooLargeError(
      sessionId,
      stats.size,
      options.maxBytes,
    );
  }
  if (stats.size < getRustExportProjectionMinBytes()) {
    return { status: 'fallback', reason: 'below_threshold' };
  }

  const archiveReadIdentity =
    options.archiveState === 'active'
      ? deps.readArchiveIdentity(filePath)
      : undefined;
  if (options.archiveState === 'active' && !archiveReadIdentity) {
    return { status: 'fallback', reason: 'identity_missing' };
  }

  const verifiableInode =
    hasVerifiableInode(stats.ino) &&
    Number.isSafeInteger(stats.dev) &&
    Number.isSafeInteger(stats.ino) &&
    stats.dev >= 0 &&
    stats.ino >= 0;

  let missingFirstCwd = false;
  const outcome = await streamProjectedSessionExport({
    filePath,
    sessionId,
    expectedSize: stats.size,
    ...(verifiableInode
      ? { expectedDev: stats.dev, expectedIno: stats.ino }
      : {}),
    ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    onHeader: async (header) => {
      if (header.firstCwd === undefined) {
        missingFirstCwd = true;
        return false;
      }
      const belongs = await deps.belongsToCurrentProject(
        header.sessionId,
        header.firstCwd,
        options.signal,
      );
      if (!belongs) return false;
      await options.onHeader(header);
      return true;
    },
    onRecord: options.onRecord,
  });

  if (missingFirstCwd) {
    return { status: 'fallback', reason: 'missing_first_cwd' };
  }

  switch (outcome.status) {
    case 'too_large':
      throw new SessionTranscriptTooLargeError(
        sessionId,
        outcome.measuredBytes,
        options.maxBytes ?? outcome.measuredBytes,
      );
    case 'empty':
    case 'project_mismatch':
      return { status: 'not_found' };
    case 'aborted':
      return { status: 'aborted' };
    case 'changed':
      return { status: 'fallback', reason: 'changed' };
    case 'fallback':
      return { status: 'fallback', reason: outcome.reason };
    case 'ok':
      if (archiveReadIdentity !== undefined) {
        deps.verifyArchiveIdentity(filePath, archiveReadIdentity);
      }
      return { status: 'ok', header: outcome.header };
    default:
      return { status: 'fallback', reason: 'unexpected_outcome' };
  }
}
