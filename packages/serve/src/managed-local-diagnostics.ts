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
import {
  json,
  type Application,
  type ErrorRequestHandler,
  type RequestHandler,
} from 'express';
import { redactLogCredentials } from '@qwen-code/acp-bridge/logRedaction';
import type {
  ManagedLocalLogSource,
  ManagedLocalOpsBackupMeta,
  ManagedLocalOpsControlPlane,
  ManagedLocalOpsControlPlaneDataSource,
  ManagedLocalOpsControlPlaneJvm,
  ManagedLocalOpsHarnessSuspension,
  ManagedLocalOpsLogsResponse,
  ManagedLocalOpsRuntimeConfig,
  ManagedLocalOpsStatusResponse,
} from '@qwen-code/sdk/daemon';
import { isProcessAlive } from './daemon-discovery.js';
import {
  HOSTED_HARNESS_HEALTH_FILENAME,
  HOSTED_HARNESS_HEALTH_FORMAT,
} from './hosted-harness-health.js';
import { readProcessRssBytes } from './managed-local-process-rss.js';
import {
  parseManagedLocalJavaUrl,
  type ManagedLocalWebOptions,
} from './managed-local-web.js';
import type { ManagedLocalWorkerGatewayStatus } from './managed-local-worker-gateway.js';

export type ManagedLocalOpsStatusWithWorkerGateway =
  ManagedLocalOpsStatusResponse & {
    workerGateway?: ManagedLocalWorkerGatewayStatus;
  };

export type {
  ManagedLocalLogSource,
  ManagedLocalOpsLogsResponse,
  ManagedLocalOpsStatusResponse,
  ManagedLocalOpsWorkerItem,
} from '@qwen-code/sdk/daemon';

export const DEFAULT_SQL_WRITER_LEASE_DURATION_MS = 60_000;
export const DEFAULT_LOG_TAIL_LINES = 200;
export const MAX_LOG_TAIL_LINES = 1_000;
export const MAX_LOG_READ_BYTES = 256 * 1024;
export const STORAGE_WALK_MAX_DEPTH = 4;
export const STORAGE_WALK_MAX_ENTRIES = 2_000;
export const MAX_RUNTIME_WORKER_FILES = 256;
export const MAX_RUNTIME_WORKER_ITEMS = 50;
export const MAX_ACTUATOR_BODY_BYTES = 64 * 1024;

const MAX_LINE_LENGTH = 4_096;
const MAX_JSON_RECORD_BYTES = 64 * 1024;
const JAVA_PROBE_TIMEOUT_MS = 2_000;
const CONTROL_PLANE_CLAIM_BACKLOG_WARN_MS = 15_000;
const HARNESS_STALE_THRESHOLD_MS = 60_000;
const MIN_EXACT_SECRET_LENGTH = 8;
const MAX_COMPONENT_DETAIL_LENGTH = 200;
const REDACTED = '<redacted>';
const MEASURED_TOP_LEVEL_DIRS = new Set([
  'database',
  'logs',
  'backups',
  'workspaces',
  'runtime',
  'tool-publications',
]);
const SENSITIVE_ACTUATOR_DETAIL_KEY_RE =
  /token|secret|password|passwd|key|credential|auth|signature|cookie/i;

const LOG_SOURCES: Record<ManagedLocalLogSource, string> = {
  server: 'server.log',
  harness: 'harness.log',
};

export interface ManagedLocalDiagnosticsDeps {
  now?: () => number;
  fetchImpl?: typeof fetch;
  processAlive?: (pid: number) => boolean;
  readLinuxProcStat?: (pid: number) => Promise<string | null>;
  readLinuxBootId?: () => Promise<string | null>;
  readLinuxBootTimeSeconds?: () => Promise<number | null>;
  readProcessRssBytes?: (
    pids: readonly number[],
  ) => Promise<ReadonlyMap<number, number>>;
  writerLeaseDurationMs?: number;
  maxLogReadBytes?: number;
}

/* eslint-disable no-control-regex */
const ANSI_CSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]/gu;
const ANSI_OSC_RE = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/gu;
const UNSAFE_CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu;
/* eslint-enable no-control-regex */
const UNSAFE_INVISIBLE_RE = /[\p{Cf}\u2028\u2029]|\p{Variation_Selector}/gu;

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
  const add = (candidate: string | undefined, minLength: number) => {
    if (!candidate) return;
    const trimmed = candidate.trim();
    if (trimmed.length < minLength) return;
    seen.add(trimmed);
    const encoded = encodeURIComponent(trimmed);
    if (encoded !== trimmed && encoded.length >= minLength) {
      seen.add(encoded);
    }
  };
  add(options.signingKey, MIN_EXACT_SECRET_LENGTH);
  add(options.localOps?.harnessToken, MIN_EXACT_SECRET_LENGTH);
  if (options.localOps?.redactedSecrets) {
    for (const secret of options.localOps.redactedSecrets) {
      add(secret, 1);
    }
  }
  return [...seen].sort((a, b) => b.length - a.length);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function redactExactSecret(text: string, secret: string): string {
  if (secret.length >= MIN_EXACT_SECRET_LENGTH) {
    return text.replaceAll(secret, REDACTED);
  }
  // Short configured secrets (for example a six-character database password)
  // still must be redacted, but only as a standalone token so a one- or
  // two-character password cannot rewrite unrelated log text.
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}_])${escapeRegExp(secret)}(?![\\p{L}\\p{N}_])`,
    'gu',
  );
  return text.replace(pattern, REDACTED);
}

export function redactManagedLocalLogLine(
  line: string,
  exactSecrets: readonly string[] = [],
): { text: string; redacted: boolean } {
  const cleaned = line
    .replace(ANSI_OSC_RE, '')
    .replace(ANSI_CSI_RE, '')
    .replace(UNSAFE_CONTROL_RE, '')
    .replace(UNSAFE_INVISIBLE_RE, '');
  let result = cleaned;
  for (const secret of exactSecrets) {
    if (secret && result.includes(secret)) {
      result = redactExactSecret(result, secret);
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

async function defaultReadLinuxBootTimeSeconds(): Promise<number | null> {
  if (process.platform !== 'linux') return null;
  try {
    return parseLinuxBootTimeSeconds(await readFile('/proc/stat', 'utf8'));
  } catch {
    return null;
  }
}

export function parseLinuxBootTimeSeconds(statText: string): number | null {
  const match = /^btime ([0-9]+)$/mu.exec(statText);
  if (!match) return null;
  const seconds = Number(match[1]);
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : null;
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

async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - total;
      const slice =
        value.byteLength <= remaining ? value : value.subarray(0, remaining);
      chunks.push(slice);
      total += slice.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks, total).toString('utf8');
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
    const componentDetails: Record<string, string> = {};
    try {
      const raw = await readBoundedResponseText(
        response,
        MAX_ACTUATOR_BODY_BYTES,
      );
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
                const entryObj = entry as Record<string, unknown>;
                const compStatus = entryObj['status'] as string;
                components[name] = compStatus;
                const detail = extractActuatorComponentDetail(
                  compStatus,
                  entryObj['details'],
                  exactSecrets,
                );
                if (detail) {
                  componentDetails[name] = detail;
                }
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
      ...(Object.keys(componentDetails).length > 0 ? { componentDetails } : {}),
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

function asNonNegativeSafeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseIntFields<K extends string>(
  raw: unknown,
  keys: readonly K[],
): Record<K, number> | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const out = {} as Record<K, number>;
  for (const key of keys) {
    const num = asNonNegativeSafeInt(rec[key]);
    if (num === undefined) return undefined;
    out[key] = num;
  }
  return out;
}

export function parseControlPlaneOpsStatus(
  raw: unknown,
): ManagedLocalOpsControlPlane | undefined {
  const obj = asRecord(raw);
  if (!obj) return undefined;
  const result: ManagedLocalOpsControlPlane = {};

  if (
    typeof obj['capturedAt'] === 'string' &&
    ISO_TIMESTAMP_RE.test(obj['capturedAt'].trim())
  ) {
    const iso = toIsoTimestamp(obj['capturedAt'].trim());
    if (iso) result.capturedAt = iso;
  }

  const sessions = parseIntFields(obj['sessions'], ['active', 'harnessPlaced']);
  if (sessions) result.sessions = sessions;

  const turns = parseIntFields(obj['turns'], [
    'active',
    'actionParked',
    'recoveryBlocked',
  ]);
  if (turns) result.turns = turns;

  const pendingActions = asNonNegativeSafeInt(obj['pendingActions']);
  if (pendingActions !== undefined) result.pendingActions = pendingActions;

  const recoveryBlockedHeads = asNonNegativeSafeInt(
    obj['recoveryBlockedHeads'],
  );
  if (recoveryBlockedHeads !== undefined) {
    result.recoveryBlockedHeads = recoveryBlockedHeads;
  }

  const claimBacklog = parseIntFields(obj['claimBacklog'], [
    'count',
    'oldestAgeMs',
  ]);
  if (claimBacklog) result.claimBacklog = claimBacklog;

  if (obj['workloadUnavailable'] === true) result.workloadUnavailable = true;

  const jvmNums = parseIntFields(obj['jvm'], [
    'uptimeMs',
    'heapUsedBytes',
    'heapCommittedBytes',
    'nonHeapUsedBytes',
    'liveThreads',
    'gcCount',
    'gcTimeMs',
  ]);
  if (jvmNums) {
    const rawHeapMax = asRecord(obj['jvm'])?.['heapMaxBytes'];
    const heapMaxBytes =
      rawHeapMax === null || rawHeapMax === undefined
        ? null
        : asNonNegativeSafeInt(rawHeapMax);
    if (heapMaxBytes !== undefined) {
      const jvm: ManagedLocalOpsControlPlaneJvm = { ...jvmNums, heapMaxBytes };
      result.jvm = jvm;
    }
  }

  const dataSource = parseIntFields(obj['dataSource'], [
    'active',
    'idle',
    'maxActive',
    'waitThreads',
    'connectErrors',
  ]);
  if (dataSource) {
    const ds: ManagedLocalOpsControlPlaneDataSource = dataSource;
    result.dataSource = ds;
  }

  const hasSection =
    result.sessions !== undefined ||
    result.turns !== undefined ||
    result.pendingActions !== undefined ||
    result.recoveryBlockedHeads !== undefined ||
    result.claimBacklog !== undefined ||
    result.workloadUnavailable === true ||
    result.jvm !== undefined ||
    result.dataSource !== undefined;
  return hasSection ? result : undefined;
}

async function probeControlPlaneOpsStatus(
  javaBaseUrl: URL,
  harnessToken: string | undefined,
  fetchImpl: typeof fetch,
): Promise<ManagedLocalOpsControlPlane | undefined> {
  const token = harnessToken?.trim();
  if (!token) return undefined;
  const opsUrl = new URL('/internal/managed-ops/v1/status', javaBaseUrl);
  try {
    const response = await fetchImpl(opsUrl, {
      method: 'GET',
      redirect: 'manual',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(JAVA_PROBE_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return undefined;
    }
    const raw = await readBoundedResponseText(
      response,
      MAX_ACTUATOR_BODY_BYTES,
    );
    if (!raw.trim().startsWith('{')) return undefined;
    return parseControlPlaneOpsStatus(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

function hasControlPlaneDegradation(
  controlPlane: ManagedLocalOpsControlPlane | undefined,
): boolean {
  if (!controlPlane) return false;
  return (
    controlPlane.workloadUnavailable === true ||
    (controlPlane.turns?.recoveryBlocked ?? 0) > 0 ||
    (controlPlane.recoveryBlockedHeads ?? 0) > 0 ||
    ((controlPlane.claimBacklog?.count ?? 0) > 0 &&
      (controlPlane.claimBacklog?.oldestAgeMs ?? 0) >=
        CONTROL_PLANE_CLAIM_BACKLOG_WARN_MS) ||
    (controlPlane.dataSource?.waitThreads ?? 0) > 0 ||
    (controlPlane.dataSource?.connectErrors ?? 0) > 0
  );
}

function extractActuatorComponentDetail(
  status: string,
  rawDetails: unknown,
  exactSecrets: readonly string[],
): string | undefined {
  if (
    !rawDetails ||
    typeof rawDetails !== 'object' ||
    Array.isArray(rawDetails)
  ) {
    return undefined;
  }
  const details = rawDetails as Record<string, unknown>;
  for (const key of ['error', 'reason', 'message', 'detail']) {
    const val = details[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      const firstLine = val.trim().split(/\r?\n/u)[0]?.trim() ?? '';
      if (firstLine.length === 0) continue;
      const { text } = redactManagedLocalLogLine(firstLine, exactSecrets);
      return text.length > MAX_COMPONENT_DETAIL_LENGTH
        ? `${text.slice(0, MAX_COMPONENT_DETAIL_LENGTH)}…`
        : text;
    }
  }
  if (status === 'UP') return undefined;
  const parts: string[] = [];
  for (const [key, val] of Object.entries(details)) {
    if (SENSITIVE_ACTUATOR_DETAIL_KEY_RE.test(key)) continue;
    if (
      typeof val === 'string' ||
      typeof val === 'number' ||
      typeof val === 'boolean'
    ) {
      const firstLine = String(val).trim().split(/\r?\n/u)[0]?.trim() ?? '';
      if (firstLine.length === 0) continue;
      const { text } = redactManagedLocalLogLine(firstLine, exactSecrets);
      if (text.length > 0) {
        parts.push(`${key}=${text}`);
      }
    }
    if (parts.length >= 3) break;
  }
  if (parts.length === 0) return undefined;
  const joined = parts.join(', ');
  return joined.length > MAX_COMPONENT_DETAIL_LENGTH
    ? `${joined.slice(0, MAX_COMPONENT_DETAIL_LENGTH)}…`
    : joined;
}

function parseHarnessSuspension(
  raw: unknown,
): ManagedLocalOpsHarnessSuspension | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const readCount = (
    key: keyof ManagedLocalOpsHarnessSuspension,
  ): number | null => {
    const value = obj[key];
    return typeof value === 'number' && Number.isFinite(value) && value >= 0
      ? value
      : null;
  };
  const cleanSuspensions = readCount('cleanSuspensions');
  const revertedAttempts = readCount('revertedAttempts');
  const eligibilityFailures = readCount('eligibilityFailures');
  const blockedTeardowns = readCount('blockedTeardowns');
  const openBusyRefusals = readCount('openBusyRefusals');
  const coldOpens = readCount('coldOpens');
  const coldOpenTotalMs = readCount('coldOpenTotalMs');
  const approvalColdOpens = readCount('approvalColdOpens');
  // HostedSuspensionStats stores parkRefusals as a per-reason count map.
  const rawParkRefusals = obj['parkRefusals'];
  let parkRefusalTotal = 0;
  if (rawParkRefusals !== undefined) {
    if (
      !rawParkRefusals ||
      typeof rawParkRefusals !== 'object' ||
      Array.isArray(rawParkRefusals)
    ) {
      return undefined;
    }
    for (const value of Object.values(
      rawParkRefusals as Record<string, unknown>,
    )) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        return undefined;
      }
      parkRefusalTotal += value;
    }
  }
  if (
    cleanSuspensions === null ||
    revertedAttempts === null ||
    eligibilityFailures === null ||
    blockedTeardowns === null ||
    openBusyRefusals === null ||
    coldOpens === null ||
    coldOpenTotalMs === null ||
    approvalColdOpens === null
  ) {
    return undefined;
  }
  return {
    cleanSuspensions,
    revertedAttempts,
    eligibilityFailures,
    blockedTeardowns,
    openBusyRefusals,
    coldOpens,
    coldOpenTotalMs,
    approvalColdOpens,
    parkRefusalTotal,
  };
}

const ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

// `/proc/<pid>/stat` starttime counts USER_HZ ticks since boot. USER_HZ is a
// fixed 100 in the procfs ABI, independent of the kernel's CONFIG_HZ.
const LINUX_USER_HZ = 100;

export function resolveWorkerStartedAt(
  started: string,
  bootTimeSeconds: number | null,
): string | null {
  const trimmed = started.trim();
  const instant = trimmed.startsWith('instant:')
    ? trimmed.slice('instant:'.length)
    : trimmed;
  if (ISO_TIMESTAMP_RE.test(instant)) return toIsoTimestamp(instant);
  const tickMatch = /^ticks:([0-9]+)$/u.exec(trimmed);
  if (
    !tickMatch ||
    bootTimeSeconds === null ||
    !Number.isSafeInteger(bootTimeSeconds) ||
    bootTimeSeconds <= 0
  ) {
    return null;
  }
  const ticks = Number(tickMatch[1]);
  if (!Number.isSafeInteger(ticks)) return null;
  return toIsoTimestamp(
    Math.round((bootTimeSeconds + ticks / LINUX_USER_HZ) * 1000),
  );
}

function toIsoTimestamp(value: unknown): string | null {
  let ms: number;
  if (typeof value === 'number') {
    ms = value;
  } else if (typeof value === 'string' && value.trim().length > 0) {
    ms = Date.parse(value);
  } else {
    return null;
  }
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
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
  const bootId =
    typeof record['bootId'] === 'string' && record['bootId'].trim().length > 0
      ? record['bootId'].trim().slice(0, 64)
      : undefined;
  const startedAt = toIsoTimestamp(record['startedAt']);
  const lastPollAt = toIsoTimestamp(record['lastPollAt']);
  const updatedAt = toIsoTimestamp(record['updatedAt']);
  const suspension = parseHarnessSuspension(record['suspension']);
  const updatedAtMs = updatedAt ? Date.parse(updatedAt) : null;
  const stale =
    pidAlive === false ||
    (updatedAtMs !== null && nowMs - updatedAtMs > HARNESS_STALE_THRESHOLD_MS);

  const status =
    state === 'QUIESCING' || state === 'DRAINED'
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
    ...(bootId ? { bootId } : {}),
    startedAt,
    lastPollAt,
    updatedAt,
    stale,
    ...(suspension ? { suspension } : {}),
  };
}

interface DirWalkResult {
  bytes: number;
  truncated: boolean;
}

async function computeDirectoryBytesNoFollow(
  dirPath: string,
  budget: { remaining: number },
  depth: number = 0,
  skipTopLevelNames?: ReadonlySet<string>,
): Promise<DirWalkResult> {
  if (depth > STORAGE_WALK_MAX_DEPTH || budget.remaining <= 0) {
    return { bytes: 0, truncated: true };
  }
  const dirStatus = await assertNoSymlinkDir(dirPath);
  if (dirStatus !== 'ok') {
    return { bytes: 0, truncated: dirStatus === 'error' };
  }

  let total = 0;
  let truncated = false;
  let names: string[];
  try {
    names = await readdir(dirPath);
  } catch {
    return { bytes: 0, truncated: true };
  }
  for (const name of names) {
    if (budget.remaining <= 0) {
      truncated = true;
      break;
    }
    if (depth === 0 && skipTopLevelNames?.has(name)) continue;
    budget.remaining -= 1;
    const entryPath = path.join(dirPath, name);
    try {
      const info = await lstat(entryPath);
      if (info.isSymbolicLink()) continue;
      if (info.isFile()) {
        total += info.size;
      } else if (info.isDirectory()) {
        if (depth < STORAGE_WALK_MAX_DEPTH) {
          const sub = await computeDirectoryBytesNoFollow(
            entryPath,
            budget,
            depth + 1,
          );
          total += sub.bytes;
          if (sub.truncated) truncated = true;
        } else {
          truncated = true;
        }
      }
    } catch {
      // Skip entries removed or rotated during scan.
    }
  }
  return { bytes: total, truncated };
}

function unavailableStorage(
  error: string,
  databaseEngine?: 'h2' | 'mysql',
  databaseTarget?: string,
): ManagedLocalOpsStatusResponse['storage'] {
  return {
    status: 'unavailable',
    ...(databaseEngine ? { databaseEngine } : {}),
    ...(databaseEngine === 'mysql' && databaseTarget ? { databaseTarget } : {}),
    dataDirectoryBytes: null,
    dataDirectoryBytesTruncated: false,
    databaseBytes: null,
    logsBytes: null,
    diskFreeBytes: null,
    diskTotalBytes: null,
    diskUsedPercent: null,
    error,
  };
}

async function readBackupMeta(
  dataDirectory: string,
  exactSecrets: readonly string[],
): Promise<ManagedLocalOpsBackupMeta | undefined> {
  const backupsDir = path.join(dataDirectory, 'backups');
  const [metaResult, backupsDirStatus] = await Promise.all([
    readSmallRegularJson(path.join(dataDirectory, 'storage-meta.json')),
    assertNoSymlinkDir(backupsDir),
  ]);

  let backupCount = 0;
  if (backupsDirStatus === 'ok') {
    try {
      const entries = await readdir(backupsDir);
      backupCount = entries.filter((name) => !name.startsWith('.')).length;
    } catch {
      backupCount = 0;
    }
  }

  let lastSuccessfulCliVersion: string | undefined;
  let lastBackupAt: string | undefined;
  let lastBackupReason: string | undefined;
  if (
    metaResult.ok &&
    metaResult.data &&
    typeof metaResult.data === 'object' &&
    !Array.isArray(metaResult.data)
  ) {
    const obj = metaResult.data as Record<string, unknown>;
    if (
      typeof obj['lastSuccessfulCliVersion'] === 'string' &&
      obj['lastSuccessfulCliVersion'].trim().length > 0
    ) {
      lastSuccessfulCliVersion = redactManagedLocalLogLine(
        obj['lastSuccessfulCliVersion'].trim(),
        exactSecrets,
      ).text.slice(0, 64);
    }
    const rawBackupAt = obj['lastBackupAt'];
    const parsedBackupAt =
      typeof rawBackupAt === 'string'
        ? ISO_TIMESTAMP_RE.test(rawBackupAt.trim())
          ? toIsoTimestamp(rawBackupAt)
          : null
        : toIsoTimestamp(rawBackupAt);
    if (parsedBackupAt) {
      lastBackupAt = parsedBackupAt;
    }
    if (
      typeof obj['lastBackupReason'] === 'string' &&
      obj['lastBackupReason'].trim().length > 0
    ) {
      lastBackupReason = redactManagedLocalLogLine(
        obj['lastBackupReason'].trim(),
        exactSecrets,
      ).text.slice(0, 64);
    }
  }

  if (
    backupCount === 0 &&
    !lastSuccessfulCliVersion &&
    !lastBackupAt &&
    !lastBackupReason
  ) {
    return undefined;
  }
  return {
    ...(lastSuccessfulCliVersion ? { lastSuccessfulCliVersion } : {}),
    ...(lastBackupAt ? { lastBackupAt } : {}),
    ...(lastBackupReason ? { lastBackupReason } : {}),
    backupCount,
  };
}

async function readStorageSummary(
  dataDirectory: string | undefined,
  exactSecrets: readonly string[],
  databaseEngine: 'h2' | 'mysql' = 'h2',
  databaseTarget?: string,
): Promise<ManagedLocalOpsStatusResponse['storage']> {
  if (!dataDirectory) {
    return unavailableStorage(
      'data_directory_unconfigured',
      databaseEngine,
      databaseTarget,
    );
  }
  const dirCheck = await assertNoSymlinkDir(dataDirectory);
  if (dirCheck !== 'ok') {
    return unavailableStorage(
      dirCheck === 'symlink'
        ? 'data_directory_symlink_refused'
        : 'data_directory_unavailable',
      databaseEngine,
      databaseTarget,
    );
  }

  try {
    const [
      databaseWalk,
      logsWalk,
      backupsWalk,
      workspacesWalk,
      runtimeWalk,
      toolPublicationsWalk,
      otherWalk,
      fsStats,
      backupMeta,
    ] = await Promise.all([
      databaseEngine === 'mysql'
        ? Promise.resolve(null)
        : computeDirectoryBytesNoFollow(path.join(dataDirectory, 'database'), {
            remaining: STORAGE_WALK_MAX_ENTRIES,
          }),
      computeDirectoryBytesNoFollow(path.join(dataDirectory, 'logs'), {
        remaining: STORAGE_WALK_MAX_ENTRIES,
      }),
      computeDirectoryBytesNoFollow(path.join(dataDirectory, 'backups'), {
        remaining: STORAGE_WALK_MAX_ENTRIES,
      }),
      computeDirectoryBytesNoFollow(path.join(dataDirectory, 'workspaces'), {
        remaining: STORAGE_WALK_MAX_ENTRIES,
      }),
      computeDirectoryBytesNoFollow(path.join(dataDirectory, 'runtime'), {
        remaining: STORAGE_WALK_MAX_ENTRIES,
      }),
      computeDirectoryBytesNoFollow(
        path.join(dataDirectory, 'tool-publications'),
        {
          remaining: STORAGE_WALK_MAX_ENTRIES,
        },
      ),
      computeDirectoryBytesNoFollow(
        dataDirectory,
        { remaining: STORAGE_WALK_MAX_ENTRIES },
        0,
        MEASURED_TOP_LEVEL_DIRS,
      ),
      statfs(dataDirectory).catch(() => null),
      readBackupMeta(dataDirectory, exactSecrets),
    ]);
    const databaseBytes = databaseWalk ? databaseWalk.bytes : null;
    const logsBytes = logsWalk.bytes;
    const backupsBytes = backupsWalk.bytes;
    const workspacesBytes = workspacesWalk.bytes;
    const runtimeBytes = runtimeWalk.bytes;
    const dataDirectoryBytes =
      (databaseBytes ?? 0) +
      logsBytes +
      backupsBytes +
      workspacesBytes +
      runtimeBytes +
      toolPublicationsWalk.bytes +
      otherWalk.bytes;
    const dataDirectoryBytesTruncated =
      Boolean(databaseWalk?.truncated) ||
      logsWalk.truncated ||
      backupsWalk.truncated ||
      workspacesWalk.truncated ||
      runtimeWalk.truncated ||
      toolPublicationsWalk.truncated ||
      otherWalk.truncated;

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
      databaseEngine,
      ...(databaseEngine === 'mysql' && databaseTarget
        ? { databaseTarget }
        : {}),
      dataDirectoryBytes,
      dataDirectoryBytesTruncated,
      databaseBytes,
      logsBytes,
      backupsBytes,
      workspacesBytes,
      runtimeBytes,
      diskFreeBytes,
      diskTotalBytes,
      diskUsedPercent,
      ...(backupMeta ? { backupMeta } : {}),
    };
  } catch (error) {
    return unavailableStorage(
      sanitizeErrorText(error, exactSecrets),
      databaseEngine,
      databaseTarget,
    );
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
    truncated: false,
    itemsTruncated: false,
    items: [],
    ...(error ? { error } : {}),
  };
}

interface RuntimeWorkersScanResult {
  summary: ManagedLocalOpsStatusResponse['workers'];
  alivePids: number[];
}

async function readRuntimeWorkersSummary(
  dataDirectory: string | undefined,
  exactSecrets: readonly string[],
  processAlive: (pid: number) => boolean,
  readProcStat: (pid: number) => Promise<string | null>,
  readBootId: () => Promise<string | null>,
  readBootTimeSeconds: () => Promise<number | null>,
): Promise<RuntimeWorkersScanResult> {
  if (!dataDirectory) {
    return {
      summary: emptyWorkers('unavailable', 'data_directory_unconfigured'),
      alivePids: [],
    };
  }
  const rootCheck = await assertNoSymlinkDir(dataDirectory);
  if (rootCheck !== 'ok') {
    return {
      summary: emptyWorkers(
        'unavailable',
        rootCheck === 'symlink'
          ? 'data_directory_symlink_refused'
          : 'data_directory_unavailable',
      ),
      alivePids: [],
    };
  }

  const runtimeDir = path.join(dataDirectory, 'runtime');
  const runtimeCheck = await assertNoSymlinkDir(runtimeDir);
  if (runtimeCheck === 'missing') {
    return { summary: emptyWorkers('ok'), alivePids: [] };
  }
  if (runtimeCheck !== 'ok') {
    return {
      summary: emptyWorkers(
        'unavailable',
        runtimeCheck === 'symlink'
          ? 'runtime_directory_symlink_refused'
          : 'runtime_directory_unavailable',
      ),
      alivePids: [],
    };
  }

  try {
    const [names, currentBootId, bootTimeSeconds] = await Promise.all([
      readdir(runtimeDir),
      readBootId(),
      readBootTimeSeconds(),
    ]);
    const jsonNames = names.filter((name) => name.endsWith('.json'));
    const truncated = jsonNames.length > MAX_RUNTIME_WORKER_FILES;
    let jsonFiles: string[];
    if (truncated) {
      const withTimes = await Promise.all(
        jsonNames.map(async (name) => {
          try {
            const info = await lstat(path.join(runtimeDir, name));
            return {
              name,
              mtimeMs:
                info.isFile() && !info.isSymbolicLink() ? info.mtimeMs : -1,
            };
          } catch {
            return { name, mtimeMs: -1 };
          }
        }),
      );
      jsonFiles = withTimes
        .sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name))
        .slice(0, MAX_RUNTIME_WORKER_FILES)
        .map((entry) => entry.name);
    } else {
      jsonFiles = jsonNames.sort();
    }

    let total = 0;
    let aliveCount = 0;
    let readyCount = 0;
    let retiringCount = 0;
    let retiredCount = 0;
    let staleCount = 0;
    const alivePids: number[] = [];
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
      const startedAt = resolveWorkerStartedAt(started, bootTimeSeconds);
      const version =
        typeof record['version'] === 'number' &&
        Number.isInteger(record['version']) &&
        record['version'] >= 1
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
        if (pid > 0) alivePids.push(pid);
        if (state === 'READY') readyCount += 1;
      } else if (
        state !== 'RETIRED' &&
        state !== 'INTENT' &&
        state !== 'LAUNCHING'
      ) {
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
        ...(startedAt ? { startedAt } : {}),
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
      summary: {
        status: 'ok',
        total,
        alive: aliveCount,
        ready: readyCount,
        retiring: retiringCount,
        retired: retiredCount,
        stale: staleCount,
        truncated,
        itemsTruncated: items.length > MAX_RUNTIME_WORKER_ITEMS,
        items: items.slice(0, MAX_RUNTIME_WORKER_ITEMS),
      },
      alivePids,
    };
  } catch (error) {
    return {
      summary: emptyWorkers(
        'unavailable',
        sanitizeErrorText(error, exactSecrets),
      ),
      alivePids: [],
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
): Promise<ManagedLocalOpsStatusWithWorkerGateway> {
  const now = deps.now ?? Date.now;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const processAlive = deps.processAlive ?? isProcessAlive;
  const readProcStat = deps.readLinuxProcStat ?? defaultReadLinuxProcStat;
  const readBootId = deps.readLinuxBootId ?? defaultReadLinuxBootId;
  const readBootTimeSeconds =
    deps.readLinuxBootTimeSeconds ?? defaultReadLinuxBootTimeSeconds;
  const readRss = deps.readProcessRssBytes ?? readProcessRssBytes;
  const writerLeaseDurationMs =
    deps.writerLeaseDurationMs ?? DEFAULT_SQL_WRITER_LEASE_DURATION_MS;

  const exactSecrets = collectExactSecrets(options);
  const javaBaseUrl = parseManagedLocalJavaUrl(options.javaUrl);
  const internalBaseUrl = options.localOps?.internalUrl
    ? parseManagedLocalJavaUrl(options.localOps.internalUrl)
    : javaBaseUrl;
  const nowMs = now();
  const dataDirectory = options.dataDirectory;

  const [
    java,
    controlPlane,
    harness,
    storage,
    workerResult,
    logs,
    workerGateway,
  ] = await Promise.all([
    probeJavaControlPlane(
      javaBaseUrl,
      options.localOps?.javaPid,
      exactSecrets,
      now,
      fetchImpl,
      processAlive,
    ),
    probeControlPlaneOpsStatus(
      internalBaseUrl,
      options.localOps?.harnessToken,
      fetchImpl,
    ),
    readHarnessHealthSummary(
      dataDirectory,
      options.localOps?.harnessPid,
      exactSecrets,
      nowMs,
      processAlive,
    ),
    readStorageSummary(
      dataDirectory,
      exactSecrets,
      options.localOps?.databaseEngine,
      options.localOps?.databaseTarget,
    ),
    readRuntimeWorkersSummary(
      dataDirectory,
      exactSecrets,
      processAlive,
      readProcStat,
      readBootId,
      readBootTimeSeconds,
    ),
    readLogsAvailability(dataDirectory),
    options.localOps?.probeWorkerGatewayStatus
      ? options.localOps.probeWorkerGatewayStatus().catch(() => undefined)
      : Promise.resolve(undefined),
  ]);

  const workers = workerResult.summary;
  const pidsToSample: number[] = [];
  if (java.pid !== null && java.pidAlive === true) pidsToSample.push(java.pid);
  if (harness.pid !== null && harness.pidAlive === true) {
    pidsToSample.push(harness.pid);
  }
  for (const workerPid of workerResult.alivePids) {
    pidsToSample.push(workerPid);
  }

  const rssByPid =
    pidsToSample.length > 0
      ? await readRss(pidsToSample).catch(() => new Map<number, number>())
      : new Map<number, number>();

  if (java.pid !== null && java.pidAlive === true) {
    const javaRss = rssByPid.get(java.pid);
    if (javaRss !== undefined) java.rssBytes = javaRss;
  }
  if (harness.pid !== null && harness.pidAlive === true) {
    const harnessRss = rssByPid.get(harness.pid);
    if (harnessRss !== undefined) harness.rssBytes = harnessRss;
  }
  for (const item of workers.items) {
    if (item.alive && item.pid > 0) {
      const workerRss = rssByPid.get(item.pid);
      if (workerRss !== undefined) item.rssBytes = workerRss;
    }
  }
  const uniqueAliveWorkerPids = new Set(workerResult.alivePids);
  let workersTotalRssBytes = 0;
  let workersRssSampled = 0;
  for (const workerPid of uniqueAliveWorkerPids) {
    const rss = rssByPid.get(workerPid);
    if (rss !== undefined) {
      workersTotalRssBytes += rss;
      workersRssSampled += 1;
    }
  }
  if (workersRssSampled > 0) {
    workers.totalRssBytes = workersTotalRssBytes;
    workers.rssSampled = workersRssSampled;
  }

  const uniqueSampledPids = new Set(pidsToSample);
  let totalManagedRssBytes = 0;
  let anyManagedRssSampled = false;
  for (const pid of uniqueSampledPids) {
    const rss = rssByPid.get(pid);
    if (rss !== undefined) {
      totalManagedRssBytes += rss;
      anyManagedRssSampled = true;
    }
  }

  const runtimeInfo = options.localOps?.runtimeInfo;
  let resolvedHostCliVersion = runtimeInfo?.hostCliVersion;
  if (runtimeInfo?.resolveHostCliVersion) {
    try {
      resolvedHostCliVersion =
        runtimeInfo.resolveHostCliVersion() ?? resolvedHostCliVersion;
    } catch {
      // Fall back to static hostCliVersion if dynamic lookup fails.
    }
  }
  const runtime: ManagedLocalOpsRuntimeConfig = {
    ...(runtimeInfo?.cliVersion ? { cliVersion: runtimeInfo.cliVersion } : {}),
    ...(resolvedHostCliVersion
      ? { hostCliVersion: resolvedHostCliVersion }
      : {}),
    ...(runtimeInfo?.javaVersion
      ? { javaVersion: runtimeInfo.javaVersion }
      : {}),
    ...(runtimeInfo?.javaSource ? { javaSource: runtimeInfo.javaSource } : {}),
    ...(runtimeInfo?.serverSha256Prefix
      ? { serverSha256Prefix: runtimeInfo.serverSha256Prefix }
      : {}),
    ...(runtimeInfo?.approvalMode
      ? { approvalMode: runtimeInfo.approvalMode }
      : {}),
    ...(runtimeInfo?.modelCount !== undefined
      ? { modelCount: runtimeInfo.modelCount }
      : {}),
    ...(runtimeInfo?.defaultModelId
      ? { defaultModelId: runtimeInfo.defaultModelId }
      : {}),
    ...(runtimeInfo?.mcpManifestActive !== undefined
      ? { mcpManifestActive: runtimeInfo.mcpManifestActive }
      : {}),
    ...(runtimeInfo?.hookManifestActive !== undefined
      ? { hookManifestActive: runtimeInfo.hookManifestActive }
      : {}),
    ...(anyManagedRssSampled ? { totalManagedRssBytes } : {}),
  };

  const startedAt = options.localOps?.startedAt ?? null;
  const startedAtMs = startedAt ? Date.parse(startedAt) : Number.NaN;
  const uptimeMs = Number.isFinite(startedAtMs)
    ? Math.max(0, nowMs - startedAtMs)
    : null;
  const adoptableWorkers = workers.ready;
  const leaseTakeoverRemainingMs =
    adoptableWorkers > 0 && uptimeMs !== null
      ? Math.max(0, writerLeaseDurationMs - uptimeMs)
      : 0;
  const leaseTakeoverActive = leaseTakeoverRemainingMs > 0;

  const hasConfiguredDataDir = Boolean(dataDirectory);
  const overallStatus: ManagedLocalOpsStatusResponse['overallStatus'] =
    java.status === 'down' ||
    java.status === 'unreachable' ||
    harness.state === 'DRAINED' ||
    harness.pidAlive === false ||
    (hasConfiguredDataDir && harness.status === 'unavailable')
      ? 'error'
      : java.status === 'degraded' ||
          harness.status === 'degraded' ||
          harness.status === 'draining' ||
          hasControlPlaneDegradation(controlPlane) ||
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
    ...(Object.keys(runtime).length > 0 ? { runtime } : {}),
    ...(controlPlane ? { controlPlane } : {}),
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
      adoptableWorkers,
    },
    logs,
    ...(workerGateway?.enabled ? { workerGateway } : {}),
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
  if (logsDirCheck === 'not_dir') {
    return { ok: false, status: 403, error: 'log_not_regular_file' };
  }
  if (logsDirCheck === 'error') {
    return { ok: false, status: 500, error: 'log_read_failed' };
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
    let singlePartialLine = false;
    if (truncatedByBytes) {
      const firstNewline = text.indexOf('\n');
      if (firstNewline >= 0) {
        text = text.slice(firstNewline + 1);
      } else {
        singlePartialLine = true;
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
      if (safeLine.length <= MAX_LINE_LENGTH) return safeLine;
      if (singlePartialLine) {
        return `… ${safeLine.slice(-(MAX_LINE_LENGTH - 2))}`;
      }
      return `${safeLine.slice(0, MAX_LINE_LENGTH)}… [truncated]`;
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
 * Mounts process-global authenticated local Managed ops endpoints when the
 * server owns the local Managed backend (`options.localOps` and
 * `options.dataDirectory` are both present). External standalone gateways
 * (`--managed-web-config` / `managed-web-serve.ts`) provide neither and never
 * mount these routes; local `--managed` and `--managed --managed-only` both
 * provide them.
 */
export function mountManagedLocalDiagnostics(
  app: Application,
  options: ManagedLocalWebOptions,
  deps: ManagedLocalDiagnosticsDeps = {},
): void {
  if (!options.localOps || !options.dataDirectory) return;

  const resources: RequestHandler = async (req, res) => {
    const release = req.method === 'POST';
    const ids: unknown = req.body?.ids;
    if (
      release &&
      (!req.is('application/json') ||
        !Array.isArray(ids) ||
        !ids.length ||
        ids.length > 1024 ||
        ids.some((id) => typeof id !== 'string' || !id.trim()) ||
        new Set(ids).size !== ids.length)
    ) {
      res.status(400).json({ error: 'invalid_resources' });
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    const token = options.localOps?.harnessToken?.trim();
    if (!token) {
      res.status(503).json({ error: 'managed_local_resources_unavailable' });
      return;
    }
    try {
      const base = parseManagedLocalJavaUrl(
        options.localOps?.internalUrl ?? options.javaUrl,
      );
      const url = new URL('/internal/managed-ops/v1/resources', base);
      if (release) url.pathname += '/release';
      const response = await (deps.fetchImpl ?? fetch)(url, {
        method: release ? 'POST' : 'GET',
        body: release ? JSON.stringify({ ids }) : undefined,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        redirect: 'error',
        signal: AbortSignal.timeout(release ? 60_000 : 10_000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        res.status(502).json({ error: 'managed_local_resources_unavailable' });
        return;
      }
      const data = JSON.parse(
        await readBoundedResponseText(response, 8 * 1024 * 1024),
      );
      if (release) {
        res.json({ results: data.results });
        return;
      }
      const { items }: { items: Array<{ pid?: number; rssBytes?: number }> } =
        data;
      const pids = items.flatMap(({ pid }) => (pid ? [pid] : []));
      const rss = await (deps.readProcessRssBytes ?? readProcessRssBytes)(pids);
      for (const item of items) {
        if (item.pid) item.rssBytes = rss.get(item.pid);
      }
      res.json({ items });
    } catch {
      res.status(502).json({ error: 'managed_local_resources_unavailable' });
    }
  };
  app.get('/managed/local/resources', resources);
  const releaseBodyError: ErrorRequestHandler = (error, _req, res, _next) => {
    res.status(error.status ?? 400).json({ error: 'invalid_resources' });
  };
  app.post(
    '/managed/local/resources/release',
    json({ limit: '128kb' }),
    releaseBodyError,
    resources,
  );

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

    try {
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
    } catch {
      res.status(500).json({ error: 'log_read_failed' });
    }
  });
}
