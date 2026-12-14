/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { constants as fsConstants } from 'node:fs';
import {
  lstat,
  open,
  readdir,
  readFile,
  statfs,
  type FileHandle,
} from 'node:fs/promises';
import path from 'node:path';
import type { Application } from 'express';
import { redactLogCredentials } from '@qwen-code/acp-bridge/logRedaction';
import { isProcessAlive } from './daemon-discovery.js';
import {
  HOSTED_HARNESS_HEALTH_FILENAME,
  HOSTED_HARNESS_HEALTH_FORMAT,
} from './hosted-harness-health.js';
import {
  parseManagedLocalJavaUrl,
  type ManagedLocalWebOptions,
} from './managed-local-web.js';

export const DEFAULT_SQL_WRITER_LEASE_DURATION_MS = 60_000;
export const DEFAULT_LOG_TAIL_LINES = 200;
export const MAX_LOG_TAIL_LINES = 1_000;
export const MAX_LOG_READ_BYTES = 256 * 1024;

const MAX_LINE_LENGTH = 4_096;
const MAX_JSON_RECORD_BYTES = 64 * 1024;
const MAX_ACTUATOR_BODY_BYTES = 64 * 1024;
const JAVA_PROBE_TIMEOUT_MS = 2_000;
const HARNESS_STALE_THRESHOLD_MS = 60_000;
const STORAGE_WALK_MAX_DEPTH = 4;
const STORAGE_WALK_MAX_ENTRIES = 2_000;
const MAX_RUNTIME_WORKER_FILES = 256;
const MAX_RUNTIME_WORKER_ITEMS = 50;
const MIN_EXACT_SECRET_LENGTH = 8;
const REDACTED = '<redacted>';

const LOG_SOURCES = {
  server: 'server.log',
  harness: 'harness.log',
} as const;

export type ManagedLocalLogSource = keyof typeof LOG_SOURCES;

export interface ManagedLocalOpsStatusResponse {
  schemaVersion: 1;
  generatedAt: string;
  overallStatus: 'ok' | 'degraded' | 'error';
  dataDirectory: string | null;
  java: {
    status: 'up' | 'down' | 'degraded' | 'unreachable';
    ready: boolean;
    httpStatus: number | null;
    pid: number | null;
    pidAlive: boolean | null;
    actuatorStatus: string | null;
    components: Record<string, string>;
    checkedAt: string;
    latencyMs: number;
    error?: string;
  };
  harness: {
    status: 'ok' | 'draining' | 'degraded' | 'unavailable';
    state: string | null;
    pollStatus: string | null;
    pid: number | null;
    pidAlive: boolean | null;
    instanceId: string | null;
    startedAt: string | null;
    lastPollAt: string | null;
    updatedAt: string | null;
    stale: boolean;
    error?: string;
  };
  storage: {
    status: 'ok' | 'unavailable';
    dataDirectoryBytes: number | null;
    databaseBytes: number | null;
    logsBytes: number | null;
    diskFreeBytes: number | null;
    diskTotalBytes: number | null;
    diskUsedPercent: number | null;
    error?: string;
  };
  workers: {
    status: 'ok' | 'unavailable';
    total: number;
    alive: number;
    ready: number;
    retiring: number;
    retired: number;
    stale: number;
    items: Array<{
      id: string;
      state: string;
      pid: number;
      alive: boolean;
      sameBoot: boolean | null;
      version: number;
    }>;
    error?: string;
  };
  takeover: {
    startedAt: string | null;
    uptimeMs: number | null;
    writerLeaseDurationMs: number;
    leaseTakeoverRemainingMs: number;
    leaseTakeoverActive: boolean;
    phase: 'settling' | 'steady';
    adoptableWorkers: number;
  };
  logs: {
    sources: Array<{
      source: ManagedLocalLogSource;
      available: boolean;
      sizeBytes: number | null;
      updatedAt: string | null;
    }>;
  };
}

export interface ManagedLocalOpsLogsResponse {
  schemaVersion: 1;
  source: ManagedLocalLogSource;
  tailLines: number;
  maxTailLines: number;
  maxBytes: number;
  sizeBytes: number;
  truncatedByBytes: boolean;
  truncatedByLines: boolean;
  redactedLines: number;
  updatedAt: string;
  lines: string[];
}

export interface ManagedLocalDiagnosticsDeps {
  now?: () => number;
  fetchImpl?: typeof fetch;
  processAlive?: (pid: number) => boolean;
  readLinuxProcStat?: (pid: number) => Promise<string | null>;
  readLinuxBootId?: () => Promise<string | null>;
  writerLeaseDurationMs?: number;
  maxLogReadBytes?: number;
}

/* eslint-disable no-control-regex */
const ANSI_CSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]/gu;
const ANSI_OSC_RE = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/gu;
const UNSAFE_CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f]/gu;
/* eslint-enable no-control-regex */

const MANAGED_SECRET_PATTERNS: ReadonlyArray<{
  pattern: RegExp;
  replacement: string;
}> = [
  {
    pattern: /(X-Qwen-Signature["']?\s*[=:]\s*["']?)[^\s"',}\]]+/gi,
    replacement: `$1${REDACTED}`,
  },
  {
    pattern: /\b(v1=)[0-9a-f]{32,}\b/gi,
    replacement: `$1${REDACTED}`,
  },
  {
    pattern: /(qwen-bearer\.)[A-Za-z0-9._~+/=-]+/gi,
    replacement: `$1${REDACTED}`,
  },
  {
    pattern:
      /((?:signing[_-]?key|harness[_-]?token|broker[_-]?token|public[_-]?token|runtime[_-]?credential[_-]?key|writer[_-]?binding[_-]?key|credential[_-]?key|binding[_-]?key)\s*[=:]\s*["']?)[^\s"',}\]]+/gi,
    replacement: `$1${REDACTED}`,
  },
  {
    pattern:
      /("(?:signingKey|harnessToken|brokerToken|publicToken|runtimeCredentialKey|writerBindingKey|signing-key|credential-key|binding-key|qwen\.managed-agent\.[a-z0-9.-]*(?:key|token|secret|password))"\s*:\s*")[^"]+(")/gi,
    replacement: `$1${REDACTED}$2`,
  },
];

function collectExactSecrets(options: ManagedLocalWebOptions): string[] {
  const seen = new Set<string>();
  const add = (candidate: string | undefined) => {
    if (!candidate) return;
    const trimmed = candidate.trim();
    if (trimmed.length < MIN_EXACT_SECRET_LENGTH) return;
    seen.add(trimmed);
    const encoded = encodeURIComponent(trimmed);
    if (encoded !== trimmed && encoded.length >= MIN_EXACT_SECRET_LENGTH) {
      seen.add(encoded);
    }
  };
  add(options.signingKey);
  if (options.localOps?.redactedSecrets) {
    for (const secret of options.localOps.redactedSecrets) {
      add(secret);
    }
  }
  return [...seen].sort((a, b) => b.length - a.length);
}

export function redactManagedLocalLogLine(
  line: string,
  exactSecrets: readonly string[] = [],
): { text: string; redacted: boolean } {
  const cleaned = line
    .replace(ANSI_OSC_RE, '')
    .replace(ANSI_CSI_RE, '')
    .replace(UNSAFE_CONTROL_RE, '');
  let result = cleaned;
  for (const secret of exactSecrets) {
    if (secret.length >= MIN_EXACT_SECRET_LENGTH && result.includes(secret)) {
      result = result.replaceAll(secret, REDACTED);
    }
  }
  result = redactLogCredentials(result);
  for (const { pattern, replacement } of MANAGED_SECRET_PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  return { text: result, redacted: result !== cleaned };
}

function sanitizeErrorText(
  error: unknown,
  exactSecrets: readonly string[],
): string {
  const raw = error instanceof Error ? error.message : String(error);
  const { text } = redactManagedLocalLogLine(raw, exactSecrets);
  return text.length > 240 ? `${text.slice(0, 240)}…` : text;
}

function errnoCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

type SafeOpenResult =
  | { ok: true; handle: FileHandle; size: number; mtimeMs: number }
  | {
      ok: false;
      code: 'not_found' | 'symlink_refused' | 'not_regular_file' | 'read_error';
      message: string;
    };

async function assertNoSymlinkDir(
  dirPath: string,
): Promise<'ok' | 'missing' | 'symlink' | 'not_dir' | 'error'> {
  try {
    const info = await lstat(dirPath);
    if (info.isSymbolicLink()) return 'symlink';
    if (!info.isDirectory()) return 'not_dir';
    return 'ok';
  } catch (error) {
    return errnoCode(error) === 'ENOENT' ? 'missing' : 'error';
  }
}

async function openRegularFileNoFollow(
  filePath: string,
): Promise<SafeOpenResult> {
  const hasNoFollow =
    typeof fsConstants.O_NOFOLLOW === 'number' && fsConstants.O_NOFOLLOW !== 0;
  const openFlags =
    fsConstants.O_RDONLY |
    (hasNoFollow ? fsConstants.O_NOFOLLOW : 0) |
    (typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0);

  let preStat: { dev: number | bigint; ino: number | bigint } | undefined;
  if (!hasNoFollow) {
    try {
      const info = await lstat(filePath);
      if (info.isSymbolicLink()) {
        return {
          ok: false,
          code: 'symlink_refused',
          message: 'Refusing to follow symbolic link.',
        };
      }
      if (!info.isFile()) {
        return {
          ok: false,
          code: 'not_regular_file',
          message: 'Target is not a regular file.',
        };
      }
      preStat = { dev: info.dev, ino: info.ino };
    } catch (error) {
      if (errnoCode(error) === 'ENOENT') {
        return { ok: false, code: 'not_found', message: 'File not found.' };
      }
      return {
        ok: false,
        code: 'read_error',
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  let handle: FileHandle;
  try {
    handle = await open(filePath, openFlags);
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'ELOOP') {
      return {
        ok: false,
        code: 'symlink_refused',
        message: 'Refusing to follow symbolic link.',
      };
    }
    if (code === 'ENOENT') {
      return { ok: false, code: 'not_found', message: 'File not found.' };
    }
    if (code === 'EISDIR' || code === 'ENXIO') {
      return {
        ok: false,
        code: 'not_regular_file',
        message: 'Target is not a regular file.',
      };
    }
    return {
      ok: false,
      code: 'read_error',
      message: error instanceof Error ? error.message : String(error),
    };
  }

  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      await handle.close().catch(() => {});
      return {
        ok: false,
        code: 'not_regular_file',
        message: 'Target is not a regular file.',
      };
    }
    if (preStat && (stat.dev !== preStat.dev || stat.ino !== preStat.ino)) {
      await handle.close().catch(() => {});
      return {
        ok: false,
        code: 'symlink_refused',
        message: 'File identity changed during open.',
      };
    }
    return { ok: true, handle, size: stat.size, mtimeMs: stat.mtimeMs };
  } catch (error) {
    await handle.close().catch(() => {});
    return {
      ok: false,
      code: 'read_error',
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

async function readBoundedHandle(
  handle: FileHandle,
  startOffset: number,
  bytesToRead: number,
): Promise<Buffer> {
  if (bytesToRead <= 0) return Buffer.alloc(0);
  const buffer = Buffer.alloc(bytesToRead);
  let totalRead = 0;
  while (totalRead < bytesToRead) {
    const { bytesRead } = await handle.read(
      buffer,
      totalRead,
      bytesToRead - totalRead,
      startOffset + totalRead,
    );
    if (bytesRead === 0) break;
    totalRead += bytesRead;
  }
  return totalRead === bytesToRead ? buffer : buffer.subarray(0, totalRead);
}

async function readSmallRegularJson(
  filePath: string,
  maxBytes: number = MAX_JSON_RECORD_BYTES,
): Promise<
  { ok: true; data: unknown } | { ok: false; code: string; message: string }
> {
  const opened = await openRegularFileNoFollow(filePath);
  if (!opened.ok) {
    return { ok: false, code: opened.code, message: opened.message };
  }
  try {
    if (opened.size > maxBytes) {
      return {
        ok: false,
        code: 'file_too_large',
        message: 'File exceeds bounded diagnostic read limit.',
      };
    }
    const content = await readBoundedHandle(opened.handle, 0, opened.size);
    return { ok: true, data: JSON.parse(content.toString('utf8')) };
  } catch (error) {
    return {
      ok: false,
      code: 'invalid_json',
      message: error instanceof Error ? error.message : String(error),
    };
  } finally {
    await opened.handle.close().catch(() => {});
  }
}

async function defaultReadLinuxProcStat(pid: number): Promise<string | null> {
  if (process.platform !== 'linux') return null;
  try {
    return await readFile(`/proc/${pid}/stat`, 'utf8');
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return '';
    return null;
  }
}

async function defaultReadLinuxBootId(): Promise<string | null> {
  if (process.platform !== 'linux') return null;
  try {
    return (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
  } catch {
    return null;
  }
}

function parseLinuxStartTicksAndState(
  statText: string,
): { state: string; ticks: string } | null {
  const closeParen = statText.lastIndexOf(')');
  if (closeParen < 0) return null;
  const fields = statText
    .slice(closeParen + 1)
    .trim()
    .split(/\s+/u);
  if (fields.length < 20) return null;
  const state = fields[0];
  const ticks = fields[19];
  if (!state || !ticks || !/^[0-9]+$/u.test(ticks)) return null;
  return { state, ticks };
}

async function isDurableWorkerAlive(
  pid: number,
  started: string,
  processAlive: (candidate: number) => boolean,
  readProcStat: (candidate: number) => Promise<string | null>,
): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const tickMatch = /^ticks:([0-9]+)$/u.exec(started);
  if (tickMatch && process.platform === 'linux') {
    const statText = await readProcStat(pid);
    if (statText === '') return false;
    if (statText !== null) {
      const parsed = parseLinuxStartTicksAndState(statText);
      if (!parsed) return false;
      if (parsed.ticks !== tickMatch[1]) return false;
      return (
        parsed.state !== 'Z' && parsed.state !== 'X' && parsed.state !== 'x'
      );
    }
  }
  return processAlive(pid);
}

async function probeJavaControlPlane(
  javaBaseUrl: URL,
  javaPid: number | undefined,
  exactSecrets: readonly string[],
  now: () => number,
  fetchImpl: typeof fetch,
  processAlive: (pid: number) => boolean,
): Promise<ManagedLocalOpsStatusResponse['java']> {
  const started = now();
  const checkedAt = new Date(started).toISOString();
  const pid = typeof javaPid === 'number' && javaPid > 0 ? javaPid : null;
  const pidAlive = pid !== null ? processAlive(pid) : null;
  const readinessUrl = new URL('/actuator/health/readiness', javaBaseUrl);

  try {
    const response = await fetchImpl(readinessUrl, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(JAVA_PROBE_TIMEOUT_MS),
    });
    const latencyMs = Math.max(0, now() - started);
    let actuatorStatus: string | null = null;
    const components: Record<string, string> = {};
    try {
      const raw = (await response.text()).slice(0, MAX_ACTUATOR_BODY_BYTES);
      if (raw.trim().startsWith('{')) {
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const obj = parsed as Record<string, unknown>;
          if (typeof obj['status'] === 'string') {
            actuatorStatus = obj['status'];
          }
          const rawComponents = obj['components'];
          if (
            rawComponents &&
            typeof rawComponents === 'object' &&
            !Array.isArray(rawComponents)
          ) {
            for (const [name, entry] of Object.entries(
              rawComponents as Record<string, unknown>,
            )) {
              if (
                entry &&
                typeof entry === 'object' &&
                !Array.isArray(entry) &&
                typeof (entry as Record<string, unknown>)['status'] === 'string'
              ) {
                components[name] = (entry as Record<string, unknown>)[
                  'status'
                ] as string;
              }
            }
          }
        }
      }
    } catch {
      // Plain-text or non-JSON readiness probe still conveys HTTP status.
    }

    const ready =
      response.ok && (actuatorStatus === null || actuatorStatus === 'UP');
    const status = ready
      ? 'up'
      : actuatorStatus === 'OUT_OF_SERVICE' || actuatorStatus === 'UNKNOWN'
        ? 'degraded'
        : 'down';
    return {
      status,
      ready,
      httpStatus: response.status,
      pid,
      pidAlive,
      actuatorStatus,
      components,
      checkedAt,
      latencyMs,
    };
  } catch (error) {
    return {
      status: 'unreachable',
      ready: false,
      httpStatus: null,
      pid,
      pidAlive,
      actuatorStatus: null,
      components: {},
      checkedAt,
      latencyMs: Math.max(0, now() - started),
      error: sanitizeErrorText(error, exactSecrets),
    };
  }
}

function toIsoTimestamp(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return new Date(value).toISOString();
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
  }
  return null;
}

function unavailableHarness(
  pid: number | null,
  pidAlive: boolean | null,
  error: string,
): ManagedLocalOpsStatusResponse['harness'] {
  return {
    status: 'unavailable',
    state: null,
    pollStatus: null,
    pid,
    pidAlive,
    instanceId: null,
    startedAt: null,
    lastPollAt: null,
    updatedAt: null,
    stale: false,
    error,
  };
}

async function readHarnessHealthSummary(
  dataDirectory: string | undefined,
  fallbackPid: number | undefined,
  exactSecrets: readonly string[],
  nowMs: number,
  processAlive: (pid: number) => boolean,
): Promise<ManagedLocalOpsStatusResponse['harness']> {
  const defaultPid =
    typeof fallbackPid === 'number' && fallbackPid > 0 ? fallbackPid : null;
  const defaultPidAlive = defaultPid !== null ? processAlive(defaultPid) : null;
  if (!dataDirectory) {
    return unavailableHarness(
      defaultPid,
      defaultPidAlive,
      'data_directory_unconfigured',
    );
  }
  const rootCheck = await assertNoSymlinkDir(dataDirectory);
  if (rootCheck !== 'ok') {
    return unavailableHarness(
      defaultPid,
      defaultPidAlive,
      rootCheck === 'symlink'
        ? 'data_directory_symlink_refused'
        : 'data_directory_unavailable',
    );
  }
  const harnessDir = path.join(dataDirectory, 'harness');
  const harnessDirCheck = await assertNoSymlinkDir(harnessDir);
  if (harnessDirCheck !== 'ok') {
    return unavailableHarness(
      defaultPid,
      defaultPidAlive,
      harnessDirCheck === 'symlink'
        ? 'harness_directory_symlink_refused'
        : 'harness_health_missing',
    );
  }

  const healthFile = path.join(harnessDir, HOSTED_HARNESS_HEALTH_FILENAME);
  const parsed = await readSmallRegularJson(healthFile);
  if (!parsed.ok) {
    return unavailableHarness(
      defaultPid,
      defaultPidAlive,
      sanitizeErrorText(parsed.code, exactSecrets),
    );
  }

  const body = parsed.data;
  if (
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    (body as Record<string, unknown>)['format'] !== HOSTED_HARNESS_HEALTH_FORMAT
  ) {
    return unavailableHarness(
      defaultPid,
      defaultPidAlive,
      'invalid_harness_health_format',
    );
  }

  const record = body as Record<string, unknown>;
  const state = typeof record['state'] === 'string' ? record['state'] : null;
  const pollStatus =
    typeof record['pollStatus'] === 'string' ? record['pollStatus'] : null;
  const pid =
    typeof record['pid'] === 'number' &&
    Number.isInteger(record['pid']) &&
    record['pid'] > 0
      ? record['pid']
      : defaultPid;
  const pidAlive = pid !== null ? processAlive(pid) : null;
  const instanceId =
    typeof record['instanceId'] === 'string' ? record['instanceId'] : null;
  const startedAt = toIsoTimestamp(record['startedAt']);
  const lastPollAt = toIsoTimestamp(record['lastPollAt']);
  const updatedAt = toIsoTimestamp(record['updatedAt']);
  const updatedAtMs = updatedAt ? Date.parse(updatedAt) : null;
  const stale =
    pidAlive === false ||
    (updatedAtMs !== null && nowMs - updatedAtMs > HARNESS_STALE_THRESHOLD_MS);

  const status =
    state === 'DRAINING'
      ? 'draining'
      : state === 'ACCEPTING' && pollStatus === 'ok' && !stale
        ? 'ok'
        : 'degraded';

  return {
    status,
    state,
    pollStatus,
    pid,
    pidAlive,
    instanceId,
    startedAt,
    lastPollAt,
    updatedAt,
    stale,
  };
}

async function computeDirectoryBytesNoFollow(
  dirPath: string,
  budget: { remaining: number },
  depth: number = 0,
): Promise<number> {
  if (depth > STORAGE_WALK_MAX_DEPTH || budget.remaining <= 0) return 0;
  const dirStatus = await assertNoSymlinkDir(dirPath);
  if (dirStatus !== 'ok') return 0;

  let total = 0;
  let names: string[];
  try {
    names = await readdir(dirPath);
  } catch {
    return 0;
  }
  for (const name of names) {
    if (budget.remaining <= 0) break;
    budget.remaining -= 1;
    const entryPath = path.join(dirPath, name);
    try {
      const info = await lstat(entryPath);
      if (info.isSymbolicLink()) continue;
      if (info.isFile()) {
        total += info.size;
      } else if (info.isDirectory() && depth < STORAGE_WALK_MAX_DEPTH) {
        total += await computeDirectoryBytesNoFollow(
          entryPath,
          budget,
          depth + 1,
        );
      }
    } catch {
      // Skip entries removed or rotated during scan.
    }
  }
  return total;
}

function unavailableStorage(
  error: string,
): ManagedLocalOpsStatusResponse['storage'] {
  return {
    status: 'unavailable',
    dataDirectoryBytes: null,
    databaseBytes: null,
    logsBytes: null,
    diskFreeBytes: null,
    diskTotalBytes: null,
    diskUsedPercent: null,
    error,
  };
}

async function readStorageSummary(
  dataDirectory: string | undefined,
  exactSecrets: readonly string[],
): Promise<ManagedLocalOpsStatusResponse['storage']> {
  if (!dataDirectory) return unavailableStorage('data_directory_unconfigured');
  const dirCheck = await assertNoSymlinkDir(dataDirectory);
  if (dirCheck !== 'ok') {
    return unavailableStorage(
      dirCheck === 'symlink'
        ? 'data_directory_symlink_refused'
        : 'data_directory_unavailable',
    );
  }

  try {
    const [dataDirectoryBytes, databaseBytes, logsBytes, fsStats] =
      await Promise.all([
        computeDirectoryBytesNoFollow(dataDirectory, {
          remaining: STORAGE_WALK_MAX_ENTRIES,
        }),
        computeDirectoryBytesNoFollow(path.join(dataDirectory, 'database'), {
          remaining: STORAGE_WALK_MAX_ENTRIES,
        }),
        computeDirectoryBytesNoFollow(path.join(dataDirectory, 'logs'), {
          remaining: STORAGE_WALK_MAX_ENTRIES,
        }),
        statfs(dataDirectory).catch(() => null),
      ]);

    let diskFreeBytes: number | null = null;
    let diskTotalBytes: number | null = null;
    let diskUsedPercent: number | null = null;
    if (fsStats) {
      const bsize = Number(fsStats.bsize);
      const blocks = Number(fsStats.blocks);
      const bavail = Number(fsStats.bavail);
      if (
        Number.isFinite(bsize) &&
        bsize > 0 &&
        Number.isFinite(blocks) &&
        blocks > 0 &&
        Number.isFinite(bavail) &&
        bavail >= 0
      ) {
        diskTotalBytes = blocks * bsize;
        diskFreeBytes = bavail * bsize;
        diskUsedPercent = Math.min(
          100,
          Math.max(
            0,
            Math.round(
              ((diskTotalBytes - diskFreeBytes) / diskTotalBytes) * 1000,
            ) / 10,
          ),
        );
      }
    }

    return {
      status: 'ok',
      dataDirectoryBytes,
      databaseBytes,
      logsBytes,
      diskFreeBytes,
      diskTotalBytes,
      diskUsedPercent,
    };
  } catch (error) {
    return unavailableStorage(sanitizeErrorText(error, exactSecrets));
  }
}

const WORKER_STATE_ORDER: Record<string, number> = {
  READY: 0,
  REGISTERED: 1,
  RETIRING: 2,
  LAUNCHING: 3,
  INTENT: 4,
  RETIRED: 5,
};

function emptyWorkers(
  status: 'ok' | 'unavailable',
  error?: string,
): ManagedLocalOpsStatusResponse['workers'] {
  return {
    status,
    total: 0,
    alive: 0,
    ready: 0,
    retiring: 0,
    retired: 0,
    stale: 0,
    items: [],
    ...(error ? { error } : {}),
  };
}

async function readRuntimeWorkersSummary(
  dataDirectory: string | undefined,
  exactSecrets: readonly string[],
  processAlive: (pid: number) => boolean,
  readProcStat: (pid: number) => Promise<string | null>,
  readBootId: () => Promise<string | null>,
): Promise<ManagedLocalOpsStatusResponse['workers']> {
  if (!dataDirectory) {
    return emptyWorkers('unavailable', 'data_directory_unconfigured');
  }
  const rootCheck = await assertNoSymlinkDir(dataDirectory);
  if (rootCheck !== 'ok') {
    return emptyWorkers(
      'unavailable',
      rootCheck === 'symlink'
        ? 'data_directory_symlink_refused'
        : 'data_directory_unavailable',
    );
  }

  const runtimeDir = path.join(dataDirectory, 'runtime');
  const runtimeCheck = await assertNoSymlinkDir(runtimeDir);
  if (runtimeCheck === 'missing') return emptyWorkers('ok');
  if (runtimeCheck !== 'ok') {
    return emptyWorkers(
      'unavailable',
      runtimeCheck === 'symlink'
        ? 'runtime_directory_symlink_refused'
        : 'runtime_directory_unavailable',
    );
  }

  try {
    const [names, currentBootId] = await Promise.all([
      readdir(runtimeDir),
      readBootId(),
    ]);
    const jsonFiles = names
      .filter((name) => name.endsWith('.json'))
      .sort()
      .slice(0, MAX_RUNTIME_WORKER_FILES);

    let total = 0;
    let aliveCount = 0;
    let readyCount = 0;
    let retiringCount = 0;
    let retiredCount = 0;
    let staleCount = 0;
    const items: ManagedLocalOpsStatusResponse['workers']['items'] = [];

    for (const fileName of jsonFiles) {
      const parsed = await readSmallRegularJson(
        path.join(runtimeDir, fileName),
      );
      if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object') {
        continue;
      }
      const record = parsed.data as Record<string, unknown>;
      const state =
        typeof record['state'] === 'string' ? record['state'] : null;
      const pid =
        typeof record['pid'] === 'number' && Number.isInteger(record['pid'])
          ? record['pid']
          : null;
      const started =
        typeof record['started'] === 'string' ? record['started'] : '';
      const version =
        typeof record['version'] === 'number' &&
        Number.isInteger(record['version'])
          ? record['version']
          : 1;
      if (!state || pid === null) continue;

      let shortId = fileName.slice(0, -5).slice(0, 12);
      let sameBoot: boolean | null = null;
      if (typeof record['handle'] === 'string') {
        try {
          const handleObj = JSON.parse(record['handle']) as Record<
            string,
            unknown
          >;
          if (typeof handleObj['resourceId'] === 'string') {
            shortId = handleObj['resourceId'].slice(0, 12);
          }
          if (currentBootId && typeof handleObj['bootId'] === 'string') {
            sameBoot = handleObj['bootId'] === currentBootId;
          }
        } catch {
          // Handle metadata is optional for summary projection.
        }
      }

      const alive = await isDurableWorkerAlive(
        pid,
        started,
        processAlive,
        readProcStat,
      );
      total += 1;
      if (alive) {
        aliveCount += 1;
        if (state === 'READY') readyCount += 1;
      } else if (state !== 'RETIRED') {
        staleCount += 1;
      }
      if (state === 'RETIRING') retiringCount += 1;
      if (state === 'RETIRED') retiredCount += 1;

      items.push({
        id: shortId,
        state,
        pid,
        alive,
        sameBoot,
        version,
      });
    }

    items.sort((a, b) => {
      if (a.alive !== b.alive) return a.alive ? -1 : 1;
      const orderDiff =
        (WORKER_STATE_ORDER[a.state] ?? 99) -
        (WORKER_STATE_ORDER[b.state] ?? 99);
      return orderDiff !== 0 ? orderDiff : a.id.localeCompare(b.id);
    });

    return {
      status: 'ok',
      total,
      alive: aliveCount,
      ready: readyCount,
      retiring: retiringCount,
      retired: retiredCount,
      stale: staleCount,
      items: items.slice(0, MAX_RUNTIME_WORKER_ITEMS),
    };
  } catch (error) {
    return {
      status: 'unavailable',
      total: 0,
      alive: 0,
      ready: 0,
      retiring: 0,
      retired: 0,
      stale: 0,
      items: [],
      error: sanitizeErrorText(error, exactSecrets),
    };
  }
}

async function readLogsAvailability(
  dataDirectory: string | undefined,
): Promise<ManagedLocalOpsStatusResponse['logs']> {
  const sources: ManagedLocalOpsStatusResponse['logs']['sources'] = [];
  const logsDir =
    dataDirectory && (await assertNoSymlinkDir(dataDirectory)) === 'ok'
      ? path.join(dataDirectory, 'logs')
      : undefined;
  const logsDirOk =
    logsDir !== undefined && (await assertNoSymlinkDir(logsDir)) === 'ok';

  for (const source of Object.keys(LOG_SOURCES) as ManagedLocalLogSource[]) {
    if (!logsDirOk || !logsDir) {
      sources.push({
        source,
        available: false,
        sizeBytes: null,
        updatedAt: null,
      });
      continue;
    }
    try {
      const info = await lstat(path.join(logsDir, LOG_SOURCES[source]));
      if (!info.isFile() || info.isSymbolicLink()) {
        sources.push({
          source,
          available: false,
          sizeBytes: null,
          updatedAt: null,
        });
      } else {
        sources.push({
          source,
          available: true,
          sizeBytes: info.size,
          updatedAt: new Date(info.mtimeMs).toISOString(),
        });
      }
    } catch {
      sources.push({
        source,
        available: false,
        sizeBytes: null,
        updatedAt: null,
      });
    }
  }
  return { sources };
}

export async function collectManagedLocalOpsStatus(
  options: ManagedLocalWebOptions,
  deps: ManagedLocalDiagnosticsDeps = {},
): Promise<ManagedLocalOpsStatusResponse> {
  const now = deps.now ?? Date.now;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const processAlive = deps.processAlive ?? isProcessAlive;
  const readProcStat = deps.readLinuxProcStat ?? defaultReadLinuxProcStat;
  const readBootId = deps.readLinuxBootId ?? defaultReadLinuxBootId;
  const writerLeaseDurationMs =
    deps.writerLeaseDurationMs ?? DEFAULT_SQL_WRITER_LEASE_DURATION_MS;

  const exactSecrets = collectExactSecrets(options);
  const javaBaseUrl = parseManagedLocalJavaUrl(options.javaUrl);
  const nowMs = now();
  const dataDirectory = options.dataDirectory;

  const [java, harness, storage, workers, logs] = await Promise.all([
    probeJavaControlPlane(
      javaBaseUrl,
      options.localOps?.javaPid,
      exactSecrets,
      now,
      fetchImpl,
      processAlive,
    ),
    readHarnessHealthSummary(
      dataDirectory,
      options.localOps?.harnessPid,
      exactSecrets,
      nowMs,
      processAlive,
    ),
    readStorageSummary(dataDirectory, exactSecrets),
    readRuntimeWorkersSummary(
      dataDirectory,
      exactSecrets,
      processAlive,
      readProcStat,
      readBootId,
    ),
    readLogsAvailability(dataDirectory),
  ]);

  const startedAt = options.localOps?.startedAt ?? null;
  const startedAtMs = startedAt ? Date.parse(startedAt) : Number.NaN;
  const uptimeMs = Number.isFinite(startedAtMs)
    ? Math.max(0, nowMs - startedAtMs)
    : null;
  const leaseTakeoverRemainingMs =
    uptimeMs !== null ? Math.max(0, writerLeaseDurationMs - uptimeMs) : 0;
  const leaseTakeoverActive = leaseTakeoverRemainingMs > 0;

  const hasConfiguredDataDir = Boolean(dataDirectory);
  const overallStatus: ManagedLocalOpsStatusResponse['overallStatus'] =
    java.status === 'down' ||
    java.status === 'unreachable' ||
    harness.state === 'STOPPED' ||
    (hasConfiguredDataDir && harness.status === 'unavailable')
      ? 'error'
      : java.status === 'degraded' ||
          harness.status === 'degraded' ||
          harness.status === 'draining' ||
          (hasConfiguredDataDir &&
            (storage.status === 'unavailable' ||
              workers.status === 'unavailable'))
        ? 'degraded'
        : 'ok';

  return {
    schemaVersion: 1,
    generatedAt: new Date(nowMs).toISOString(),
    overallStatus,
    dataDirectory: dataDirectory ?? null,
    java,
    harness,
    storage,
    workers,
    takeover: {
      startedAt,
      uptimeMs,
      writerLeaseDurationMs,
      leaseTakeoverRemainingMs,
      leaseTakeoverActive,
      phase: leaseTakeoverActive ? 'settling' : 'steady',
      adoptableWorkers: workers.alive,
    },
    logs,
  };
}

export type ReadManagedLocalLogResult =
  | { ok: true; payload: ManagedLocalOpsLogsResponse }
  | { ok: false; status: number; error: string };

export async function readManagedLocalLogTail(
  options: ManagedLocalWebOptions,
  source: ManagedLocalLogSource,
  tailLines: number,
  deps: ManagedLocalDiagnosticsDeps = {},
): Promise<ReadManagedLocalLogResult> {
  const dataDirectory = options.dataDirectory;
  if (!dataDirectory) {
    return {
      ok: false,
      status: 503,
      error: 'managed_local_logs_unavailable',
    };
  }
  const rootCheck = await assertNoSymlinkDir(dataDirectory);
  if (rootCheck === 'symlink') {
    return { ok: false, status: 403, error: 'log_symlink_refused' };
  }
  if (rootCheck !== 'ok') {
    return {
      ok: false,
      status: 503,
      error: 'managed_local_logs_unavailable',
    };
  }

  const logsDir = path.join(dataDirectory, 'logs');
  const logsDirCheck = await assertNoSymlinkDir(logsDir);
  if (logsDirCheck === 'symlink') {
    return { ok: false, status: 403, error: 'log_symlink_refused' };
  }
  if (logsDirCheck === 'missing') {
    return { ok: false, status: 404, error: 'log_not_found' };
  }
  if (logsDirCheck !== 'ok') {
    return { ok: false, status: 403, error: 'log_not_regular_file' };
  }

  const fileName = LOG_SOURCES[source];
  const logPath = path.join(logsDir, fileName);
  const opened = await openRegularFileNoFollow(logPath);
  if (!opened.ok) {
    if (opened.code === 'not_found') {
      return { ok: false, status: 404, error: 'log_not_found' };
    }
    if (opened.code === 'symlink_refused') {
      return { ok: false, status: 403, error: 'log_symlink_refused' };
    }
    if (opened.code === 'not_regular_file') {
      return { ok: false, status: 403, error: 'log_not_regular_file' };
    }
    return { ok: false, status: 500, error: 'log_read_failed' };
  }

  const maxBytes = deps.maxLogReadBytes ?? MAX_LOG_READ_BYTES;
  const clampedTailLines = Math.min(
    MAX_LOG_TAIL_LINES,
    Math.max(1, Math.trunc(tailLines)),
  );
  const exactSecrets = collectExactSecrets(options);

  try {
    const startOffset = Math.max(0, opened.size - maxBytes);
    const bytesToRead = opened.size - startOffset;
    const rawBuffer = await readBoundedHandle(
      opened.handle,
      startOffset,
      bytesToRead,
    );
    let text = rawBuffer.toString('utf8');
    const truncatedByBytes = startOffset > 0;
    if (truncatedByBytes) {
      const firstNewline = text.indexOf('\n');
      if (firstNewline >= 0) {
        text = text.slice(firstNewline + 1);
      }
    }

    const splitLines = text.length === 0 ? [] : text.split(/\r?\n/u);
    if (
      splitLines.length > 0 &&
      splitLines[splitLines.length - 1] === '' &&
      text.endsWith('\n')
    ) {
      splitLines.pop();
    }

    const truncatedByLines = splitLines.length > clampedTailLines;
    const sliced = truncatedByLines
      ? splitLines.slice(-clampedTailLines)
      : splitLines;

    let redactedLines = 0;
    const lines = sliced.map((entry) => {
      // Redact before truncating so a secret straddling MAX_LINE_LENGTH is
      // never partially exposed by slicing off its tail.
      const { text: safeLine, redacted } = redactManagedLocalLogLine(
        entry,
        exactSecrets,
      );
      if (redacted) redactedLines += 1;
      return safeLine.length > MAX_LINE_LENGTH
        ? `${safeLine.slice(0, MAX_LINE_LENGTH)}… [truncated]`
        : safeLine;
    });

    return {
      ok: true,
      payload: {
        schemaVersion: 1,
        source,
        tailLines: clampedTailLines,
        maxTailLines: MAX_LOG_TAIL_LINES,
        maxBytes,
        sizeBytes: opened.size,
        truncatedByBytes,
        truncatedByLines,
        redactedLines,
        updatedAt: new Date(opened.mtimeMs).toISOString(),
        lines,
      },
    };
  } catch {
    return { ok: false, status: 500, error: 'log_read_failed' };
  } finally {
    await opened.handle.close().catch(() => {});
  }
}

function parseLogSourceParam(raw: unknown): ManagedLocalLogSource | null {
  if (typeof raw !== 'string') return null;
  return raw === 'server' || raw === 'harness' ? raw : null;
}

function parseTailLinesParam(raw: unknown): number | null {
  if (raw === undefined || raw === '') return DEFAULT_LOG_TAIL_LINES;
  if (typeof raw !== 'string') return null;
  if (!/^[1-9][0-9]*$/u.test(raw.trim())) return null;
  const parsed = Number(raw.trim());
  if (!Number.isSafeInteger(parsed) || parsed < 1) return null;
  return Math.min(MAX_LOG_TAIL_LINES, parsed);
}

/**
 * Mounts process-global authenticated local Managed ops endpoints on the fused
 * front door (`qwen serve --managed`). Never mounted for standalone gateway
 * (`managedOnly: true`) or plain non-managed `qwen serve`.
 */
export function mountManagedLocalDiagnostics(
  app: Application,
  options: ManagedLocalWebOptions,
  deps: ManagedLocalDiagnosticsDeps = {},
): void {
  if (options.managedOnly) return;

  app.get('/managed/local/ops/status', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const status = await collectManagedLocalOpsStatus(options, deps);
      res.json(status);
    } catch {
      res.status(500).json({ error: 'managed_local_status_failed' });
    }
  });

  app.get('/managed/local/ops/logs', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const source = parseLogSourceParam(req.query['source']);
    if (!source) {
      res.status(400).json({
        error: 'invalid_log_source',
        allowedSources: Object.keys(LOG_SOURCES),
      });
      return;
    }
    const tailLines = parseTailLinesParam(req.query['tailLines']);
    if (tailLines === null) {
      res.status(400).json({
        error: 'invalid_tail_lines',
        maxTailLines: MAX_LOG_TAIL_LINES,
      });
      return;
    }

    const result = await readManagedLocalLogTail(
      options,
      source,
      tailLines,
      deps,
    );
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json(result.payload);
  });
}
