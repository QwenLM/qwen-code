/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as nodeFs from 'node:fs';
import type {
  DaemonLogEntry,
  DaemonLogLevelFilter,
  DaemonLogsResponse,
} from '@qwen-code/sdk/daemon';
import type { Application, Request, RequestHandler } from 'express';
import { writeStderrLine } from '@qwen-code/serve/support/utils/stdioHelpers.js';
import { createPrimaryRuntimeCredentialGate } from '../auth.js';
import type { DaemonLogger } from '../daemon-logger.js';

export const DEFAULT_DAEMON_LOG_TAIL_LINES = 200;
export const MAX_DAEMON_LOG_TAIL_LINES = 500;
export const MAX_DAEMON_LOG_SEARCH_LENGTH = 200;
export const MAX_DAEMON_LOG_READ_BYTES = 512 * 1024;

export interface DaemonLogsRouteDeps {
  daemonLog?: DaemonLogger;
  runtimeToken?: string;
}

type ParsedLogsQuery =
  | {
      ok: true;
      tailLines: number;
      level?: DaemonLogLevelFilter;
      search?: string;
    }
  | {
      ok: false;
      code: 'invalid_tail_lines' | 'invalid_log_level' | 'invalid_log_search';
      error: string;
    };

const VALID_LEVELS = new Set<DaemonLogLevelFilter>(['INFO', 'WARN', 'ERROR']);
const DAEMON_LOG_HEADER_RE =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z) \[(INFO|WARN|ERROR)\] \[DAEMON\] (.*)$/;
// Rejects ASCII C0 controls and DEL so user input cannot inject line breaks or
// terminal escapes into query handling.
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

// Linear-time redaction patterns (no nested quantifiers or catastrophic
// backtracking). Applied BEFORE search filtering so callers cannot probe
// secret values via `?search=`.
const BEARER_OR_BASIC_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const URL_USERINFO_RE = /\b(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/gi;
const AUTH_HEADER_QUOTED_RE =
  /(["']?(?:proxy-)?authorization["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*')/gi;
const AUTH_HEADER_UNQUOTED_RE =
  /\b((?:proxy-)?authorization\s*[:=]\s*)(?!\[REDACTED\]|(?:Bearer|Basic)\s+\[REDACTED\])(?:(?:Bearer|Basic|Token|Digest)\s+)?([^\s,;"'&}\]]+)/gi;
// Matches multi-pair HTTP Cookie / Set-Cookie headers (`Cookie: a=1; b=2`)
// without crossing into subsequent space-separated log fields.
const COOKIE_HEADER_UNQUOTED_RE =
  /((?<![A-Za-z0-9])(?:set-)?cookie\s*:\s*)(?!\[REDACTED\])([^\s,;"'&}\]]+(?:;[ \t]*[^\s,;"'&}\]]+)*)/gi;
const SENSITIVE_KEY_ALT =
  '(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|runtime[_-]?token|session[_-]?token|bearer[_-]?token|csrf[_-]?token|token|password|passwd|pwd|secret|client[_-]?secret|private[_-]?key|cookie|set-cookie|x-api-key|x-auth-token)';
const SENSITIVE_KV_QUOTED_RE = new RegExp(
  `((?:["']|(?<![A-Za-z0-9]))${SENSITIVE_KEY_ALT}["']?\\s*[:=]\\s*)(?:"[^"\\r\\n]*"|'[^'\\r\\n]*')`,
  'gi',
);
const SENSITIVE_KV_UNQUOTED_RE = new RegExp(
  `((?<![A-Za-z0-9])${SENSITIVE_KEY_ALT}\\s*[:=]\\s*)(?!\\[REDACTED\\])([^\\s,;"'&}\\]]+)`,
  'gi',
);
const SK_TOKEN_RE = /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g;
const GITHUB_TOKEN_RE = /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{20,}\b/g;
const GITHUB_PAT_RE = /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g;
const AWS_KEY_RE = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;
const JWT_TOKEN_RE =
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;

export function redactDaemonLogText(text: string): string {
  return text
    .replace(BEARER_OR_BASIC_RE, '$1 [REDACTED]')
    .replace(URL_USERINFO_RE, '$1[REDACTED]:[REDACTED]@')
    .replace(AUTH_HEADER_QUOTED_RE, '$1"[REDACTED]"')
    .replace(AUTH_HEADER_UNQUOTED_RE, '$1[REDACTED]')
    .replace(COOKIE_HEADER_UNQUOTED_RE, '$1[REDACTED]')
    .replace(SENSITIVE_KV_QUOTED_RE, '$1"[REDACTED]"')
    .replace(SENSITIVE_KV_UNQUOTED_RE, '$1[REDACTED]')
    .replace(SK_TOKEN_RE, '[REDACTED]')
    .replace(GITHUB_TOKEN_RE, '[REDACTED]')
    .replace(GITHUB_PAT_RE, '[REDACTED]')
    .replace(AWS_KEY_RE, '[REDACTED]')
    .replace(JWT_TOKEN_RE, '[REDACTED]');
}

function parseLogsQuery(req: Request): ParsedLogsQuery {
  let tailLines = DEFAULT_DAEMON_LOG_TAIL_LINES;
  const rawTail = req.query['tailLines'];
  if (rawTail !== undefined) {
    if (typeof rawTail !== 'string' || !/^[1-9]\d*$/.test(rawTail)) {
      return {
        ok: false,
        code: 'invalid_tail_lines',
        error: `tailLines must be a positive integer between 1 and ${MAX_DAEMON_LOG_TAIL_LINES}`,
      };
    }
    const parsed = Number(rawTail);
    if (
      !Number.isSafeInteger(parsed) ||
      parsed < 1 ||
      parsed > MAX_DAEMON_LOG_TAIL_LINES
    ) {
      return {
        ok: false,
        code: 'invalid_tail_lines',
        error: `tailLines must be a positive integer between 1 and ${MAX_DAEMON_LOG_TAIL_LINES}`,
      };
    }
    tailLines = parsed;
  }

  let level: DaemonLogLevelFilter | undefined;
  const rawLevel = req.query['level'];
  if (rawLevel !== undefined) {
    if (typeof rawLevel !== 'string') {
      return {
        ok: false,
        code: 'invalid_log_level',
        error: 'level must be one of INFO, WARN, ERROR',
      };
    }
    const upper = rawLevel.toUpperCase() as DaemonLogLevelFilter;
    if (!VALID_LEVELS.has(upper)) {
      return {
        ok: false,
        code: 'invalid_log_level',
        error: 'level must be one of INFO, WARN, ERROR',
      };
    }
    level = upper;
  }

  let search: string | undefined;
  const rawSearch = req.query['search'];
  if (rawSearch !== undefined) {
    if (
      typeof rawSearch !== 'string' ||
      rawSearch.length > MAX_DAEMON_LOG_SEARCH_LENGTH ||
      CONTROL_CHAR_RE.test(rawSearch)
    ) {
      return {
        ok: false,
        code: 'invalid_log_search',
        error: `search must be a string up to ${MAX_DAEMON_LOG_SEARCH_LENGTH} characters without control characters`,
      };
    }
    if (rawSearch.length > 0) {
      search = rawSearch;
    }
  }

  return {
    ok: true,
    tailLines,
    ...(level ? { level } : {}),
    ...(search ? { search } : {}),
  };
}

class UnsafeLogPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeLogPathError';
  }
}

function isErrno(error: unknown, code: string): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    (error as NodeJS.ErrnoException).code === code
  );
}

interface TailReadResult {
  text: string;
  fileSizeBytes: number;
  byteWindowTruncated: boolean;
}

async function readBoundedLogTail(
  logPath: string,
  maxBytes: number,
): Promise<TailReadResult | null> {
  let preStat: nodeFs.Stats;
  try {
    preStat = await nodeFs.promises.lstat(logPath);
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return null;
    throw error;
  }
  if (preStat.isSymbolicLink() || !preStat.isFile()) {
    throw new UnsafeLogPathError('Daemon log path is not a regular file');
  }

  const openFlags =
    nodeFs.constants.O_RDONLY | (nodeFs.constants.O_NOFOLLOW ?? 0);
  let handle: nodeFs.promises.FileHandle;
  try {
    handle = await nodeFs.promises.open(logPath, openFlags);
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return null;
    if (isErrno(error, 'ELOOP')) {
      throw new UnsafeLogPathError('Daemon log path is a symbolic link');
    }
    throw error;
  }

  try {
    const fdStat = await handle.stat();
    if (!fdStat.isFile()) {
      throw new UnsafeLogPathError('Daemon log path is not a regular file');
    }

    const fileSizeBytes = fdStat.size;
    if (fileSizeBytes === 0) {
      return { text: '', fileSizeBytes: 0, byteWindowTruncated: false };
    }

    const byteWindowTruncated = fileSizeBytes > maxBytes;
    const readLength = Math.min(fileSizeBytes, maxBytes);
    const offset = fileSizeBytes - readLength;
    const buffer = Buffer.allocUnsafe(readLength);

    let totalRead = 0;
    while (totalRead < readLength) {
      const { bytesRead } = await handle.read(
        buffer,
        totalRead,
        readLength - totalRead,
        offset + totalRead,
      );
      if (bytesRead === 0) break;
      totalRead += bytesRead;
    }

    let slice = buffer.subarray(0, totalRead);
    if (offset > 0 && slice.length > 0) {
      const firstNewline = slice.indexOf(0x0a);
      if (firstNewline >= 0) {
        slice = slice.subarray(firstNewline + 1);
      } else {
        // Single overlong line with no newline in the tail window: drop any
        // leading UTF-8 continuation bytes so decoding starts on a valid rune.
        let start = 0;
        while (start < slice.length && (slice[start]! & 0xc0) === 0x80) {
          start += 1;
        }
        slice = slice.subarray(start);
      }
    }

    return {
      text: slice.toString('utf8'),
      fileSizeBytes,
      byteWindowTruncated,
    };
  } finally {
    await handle.close();
  }
}

export function parseDaemonLogEntries(text: string): DaemonLogEntry[] {
  if (!text) return [];
  const rawLines = text.split(/\r?\n/);
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }

  const entries: DaemonLogEntry[] = [];
  for (const line of rawLines) {
    const match = DAEMON_LOG_HEADER_RE.exec(line);
    if (match) {
      const timestamp = match[1]!;
      const level = match[2] as DaemonLogLevelFilter;
      const message = redactDaemonLogText(match[3]!);
      entries.push({
        timestamp,
        level,
        message,
        raw: `${timestamp} [${level}] [DAEMON] ${message}`,
      });
      continue;
    }

    const redactedLine = redactDaemonLogText(line);
    const previous = entries[entries.length - 1];
    if (previous && previous.level !== 'UNKNOWN') {
      previous.message = `${previous.message}\n${redactedLine}`;
      previous.raw = `${previous.raw}\n${redactedLine}`;
    } else {
      entries.push({
        timestamp: null,
        level: 'UNKNOWN',
        message: redactedLine,
        raw: redactedLine,
      });
    }
  }
  return entries;
}

/**
 * Registers the process-global read-only daemon log tail endpoint:
 * - `GET /daemon/logs`: bounded, credential-redacted tail of the active daemon
 *   log file with optional `tailLines`, `level`, and literal `search` filters.
 *
 * Ownership: process-global (exposes the shared daemon process log). Restricted
 * to the primary listener and runtime credential, matching `/daemon/cleanup`
 * and `/daemon/update`.
 */
export function registerDaemonLogsRoutes(
  app: Application,
  deps: DaemonLogsRouteDeps,
): void {
  const canControl = createPrimaryRuntimeCredentialGate(deps.runtimeToken);

  const primaryOnly: RequestHandler = (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (canControl(req)) {
      next();
      return;
    }
    res.status(403).json({
      error:
        'Daemon logs require the primary daemon connection and runtime credential',
      code: 'logs_connection_unsupported',
    });
  };

  app.get('/daemon/logs', primaryOnly, async (req, res) => {
    const parsed = parseLogsQuery(req);
    if (!parsed.ok) {
      res.status(400).json({
        error: parsed.error,
        code: parsed.code,
      });
      return;
    }

    const generatedAt = new Date().toISOString();
    const logger = deps.daemonLog;
    if (!logger) {
      const body: DaemonLogsResponse = {
        available: false,
        reason: 'log_unavailable',
        mode: 'stderr-only',
        health: 'degraded',
        truncated: false,
        totalMatched: 0,
        returnedCount: 0,
        fileSizeBytes: 0,
        generatedAt,
        entries: [],
      };
      res.status(200).json(body);
      return;
    }

    const status = logger.getStatus();
    const logPath = logger.getLogPath();
    if (status.mode === 'stderr-only') {
      const body: DaemonLogsResponse = {
        available: false,
        reason: 'stderr_only',
        mode: status.mode,
        health: status.health,
        truncated: false,
        totalMatched: 0,
        returnedCount: 0,
        fileSizeBytes: 0,
        generatedAt,
        entries: [],
      };
      res.status(200).json(body);
      return;
    }

    if (!logPath) {
      const body: DaemonLogsResponse = {
        available: false,
        reason: 'log_unavailable',
        mode: status.mode,
        health: status.health,
        truncated: false,
        totalMatched: 0,
        returnedCount: 0,
        fileSizeBytes: 0,
        generatedAt,
        entries: [],
      };
      res.status(200).json(body);
      return;
    }

    try {
      const tail = await readBoundedLogTail(logPath, MAX_DAEMON_LOG_READ_BYTES);
      if (tail === null) {
        const body: DaemonLogsResponse = {
          available: false,
          reason: 'log_unavailable',
          mode: status.mode,
          health: status.health,
          logPath,
          truncated: false,
          totalMatched: 0,
          returnedCount: 0,
          fileSizeBytes: 0,
          generatedAt,
          entries: [],
        };
        res.status(200).json(body);
        return;
      }

      const allEntries = parseDaemonLogEntries(tail.text);
      const needle = parsed.search?.toLowerCase();
      const filtered = allEntries.filter((entry) => {
        if (parsed.level && entry.level !== parsed.level) {
          return false;
        }
        if (needle !== undefined) {
          return entry.raw.toLowerCase().includes(needle);
        }
        return true;
      });

      const entries = filtered.slice(-parsed.tailLines);
      const body: DaemonLogsResponse = {
        available: true,
        mode: status.mode,
        health: status.health,
        logPath,
        truncated:
          tail.byteWindowTruncated || filtered.length > parsed.tailLines,
        totalMatched: filtered.length,
        returnedCount: entries.length,
        fileSizeBytes: tail.fileSizeBytes,
        generatedAt,
        entries,
      };
      res.status(200).json(body);
    } catch (error) {
      if (error instanceof UnsafeLogPathError) {
        res.status(403).json({
          error: error.message,
          code: 'log_path_rejected',
        });
        return;
      }
      writeStderrLine(
        `qwen serve: /daemon/logs failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      res.status(500).json({
        error: 'Failed to read daemon logs',
        code: 'daemon_logs_read_failed',
      });
    }
  });
}
