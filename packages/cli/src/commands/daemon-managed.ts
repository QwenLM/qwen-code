/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import type { ManagedLocalOpsStatusResponse } from '@qwen-code/sdk/daemon';
import {
  getGlobalQwenDirLite,
  isFullyQualifiedPath,
  resolveConfigPathLite,
} from '../config/storage-paths-lite.js';
import {
  currentPidNamespace,
  isProcessAlive,
  type DaemonDiscoveryEntry,
  type DaemonDiscoveryManagedLocalApprovalMode,
  type DaemonDiscoveryRecord,
} from '../serve/daemon-discovery.js';
import {
  pidResolvableHere,
  processStartMatchesRecord,
  processStartTime,
} from '../serve/daemon-identity.js';
import { isLoopbackBind } from '../serve/loopback-binds.js';

export const MANAGED_START_TIMEOUT_MS = 120_000;
export const MANAGED_START_READY_TIMEOUT_MS = 120_000;
// Covers front-door close + 2 sequential children (Hosted Harness + Java/H2)
// each with a 35s stopChild grace period, plus 5s margin.
export const MANAGED_STOP_TIMEOUT_MS = 75_000;
export const DAEMON_DETAIL_AUTH_REQUIRED =
  'auth required; set QWEN_SERVER_TOKEN';
export const DAEMON_DETAIL_INVALID_TOKEN =
  'invalid bearer token; cannot be sent as an HTTP header';

export function buildDaemonDetailHeaders(
  token: string | undefined,
): Record<string, string> | string | undefined {
  if (!token) return undefined;
  const headers = { Authorization: `Bearer ${token}` };
  try {
    // Validate with the implementation fetch uses; its error message echoes
    // the header value, which would leak a malformed token into CLI output.
    new Headers(headers);
  } catch {
    return DAEMON_DETAIL_INVALID_TOKEN;
  }
  return headers;
}

export type DaemonLogSource = 'daemon' | 'server' | 'harness';
export type ManagedDaemonLogSource = Exclude<DaemonLogSource, 'daemon'>;

const MANAGED_LOG_FILENAMES: Readonly<Record<ManagedDaemonLogSource, string>> =
  {
    server: 'server.log',
    harness: 'harness.log',
  };

export interface ManagedStartOptionInput {
  managed?: boolean;
  'managed-data-dir'?: string | string[];
  'managed-approval-mode'?: string | string[];
  'managed-only'?: boolean;
  web: boolean;
  workspace?: string | string[];
  'conversations-dir'?: string | string[];
  'scratch-root'?: string | string[];
  token?: string;
}

export type ManagedStartOptionValidation =
  | { managed: false }
  | {
      managed: true;
      managedOnly: boolean;
      managedDataDir?: string;
      effectiveDataDir: string;
      managedApprovalMode?: DaemonDiscoveryManagedLocalApprovalMode;
    }
  | { error: string };

export interface ManagedRestartPlanResult {
  error?: string;
  notices?: string[];
  command?: string;
  stopArgs?: string[];
  startArgs?: string[];
  workspaces?: string[];
  env?: NodeJS.ProcessEnv;
}

export type ManagedLogResolution =
  | { ok: true; file: string; logsDir: string }
  | { ok: false; error: string };

export function parseDaemonManagedApprovalMode(
  raw: string,
): DaemonDiscoveryManagedLocalApprovalMode {
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'default' || normalized === 'auto-edit') {
    return normalized;
  }
  if (normalized === 'yolo') {
    throw new Error(
      '--managed-approval-mode=yolo is not supported with --managed: Hosted Workspace Shell requires a deployment default of "default" or "auto-edit". Start with "default" or "auto-edit" and select Full Access (yolo) per session in WebShell.',
    );
  }
  throw new Error(
    `Invalid --managed-approval-mode "${raw}": expected "default" or "auto-edit".`,
  );
}

export function resolveDefaultManagedDataDir(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
): string {
  return path.join(getGlobalQwenDirLite(env), 'managed-local');
}

export function resolveDaemonManagedDataDir(
  raw: string | undefined,
  env: Readonly<NodeJS.ProcessEnv> = process.env,
  cwd: string = process.cwd(),
): { explicit?: string; effective: string } {
  if (raw === undefined) {
    return { effective: resolveDefaultManagedDataDir(env) };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('--managed-data-dir must not be empty.');
  }
  if (trimmed.includes('\0')) {
    throw new Error('--managed-data-dir must not contain NUL bytes.');
  }
  if (trimmed.includes(path.delimiter)) {
    throw new Error(`--managed-data-dir must not contain "${path.delimiter}".`);
  }
  const explicit = resolveConfigPathLite(trimmed, cwd);
  return { explicit, effective: explicit };
}

/**
 * Canonicalize an existing ancestor prefix via realpath while keeping trailing
 * non-existent segments so conflict matching handles platform symlinks (such as
 * macOS `/var` -> `/private/var`) even before the directory is created.
 */
export function canonicalizeManagedDataDirForMatch(directory: string): string {
  const resolved = path.resolve(directory);
  const missing: string[] = [];
  let cursor = resolved;
  for (;;) {
    try {
      const real = fs.realpathSync(cursor);
      return missing.length > 0 ? path.join(real, ...missing.reverse()) : real;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return resolved;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return resolved;
      }
      missing.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

export function validateManagedStartOptions(
  argv: ManagedStartOptionInput,
  env: Readonly<NodeJS.ProcessEnv> = process.env,
  cwd: string = process.cwd(),
): ManagedStartOptionValidation {
  const rawDataDir = argv['managed-data-dir'];
  if (Array.isArray(rawDataDir)) {
    return { error: 'pass --managed-data-dir once.' };
  }
  const rawApprovalMode = argv['managed-approval-mode'];
  if (Array.isArray(rawApprovalMode)) {
    return { error: 'pass --managed-approval-mode once.' };
  }
  if (!argv.managed) {
    if (rawDataDir !== undefined) {
      return { error: '--managed-data-dir requires --managed.' };
    }
    if (rawApprovalMode !== undefined) {
      return { error: '--managed-approval-mode requires --managed.' };
    }
    if (argv['managed-only'] === true) {
      return { error: '--managed-only requires --managed.' };
    }
    return { managed: false };
  }

  if (!argv.web) {
    return {
      error:
        '--no-web is not supported with --managed; --managed always serves the fused WebShell.',
    };
  }
  if (argv.token !== undefined && argv.token.trim().length === 0) {
    return { error: '--token must not be empty.' };
  }

  const managedOnly = argv['managed-only'] === true;
  if (managedOnly) {
    const hasWorkspace = Array.isArray(argv.workspace)
      ? argv.workspace.length > 0
      : argv.workspace !== undefined;
    if (hasWorkspace) {
      return { error: '--managed-only cannot be combined with --workspace.' };
    }
    if (argv['conversations-dir'] !== undefined) {
      return {
        error: '--managed-only cannot be combined with --conversations-dir.',
      };
    }
    if (argv['scratch-root'] !== undefined) {
      return {
        error: '--managed-only cannot be combined with --scratch-root.',
      };
    }
  }

  try {
    const managedApprovalMode =
      rawApprovalMode !== undefined
        ? parseDaemonManagedApprovalMode(rawApprovalMode)
        : undefined;
    const { explicit, effective } = resolveDaemonManagedDataDir(
      rawDataDir,
      env,
      cwd,
    );
    return {
      managed: true,
      managedOnly,
      ...(explicit !== undefined ? { managedDataDir: explicit } : {}),
      effectiveDataDir: effective,
      ...(managedApprovalMode !== undefined ? { managedApprovalMode } : {}),
    };
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function findConflictingManagedDaemon(
  entries: readonly DaemonDiscoveryEntry[],
  effectiveDataDir: string,
  options: {
    env?: Readonly<NodeJS.ProcessEnv>;
    isLive?: (record: DaemonDiscoveryRecord) => boolean;
  } = {},
): DaemonDiscoveryEntry | undefined {
  const defaultDataDir = resolveDefaultManagedDataDir(options.env);
  const targetCanonical = canonicalizeManagedDataDirForMatch(effectiveDataDir);
  const isLive =
    options.isLive ??
    ((record: DaemonDiscoveryRecord) =>
      pidResolvableHere(record, currentPidNamespace()) &&
      isProcessAlive(record.pid) &&
      processStartMatchesRecord(
        record.startedAt,
        processStartTime(record.pid),
      ));
  return entries.find((candidate) => {
    if (!candidate.record.managedLocal?.enabled) return false;
    const candidateDataDir =
      candidate.record.managedLocal.dataDirectory ?? defaultDataDir;
    if (
      canonicalizeManagedDataDirForMatch(candidateDataDir) !== targetCanonical
    ) {
      return false;
    }
    return isLive(candidate.record);
  });
}

export function resolveManagedLocalLogFile(
  record: DaemonDiscoveryRecord,
  source: ManagedDaemonLogSource,
): ManagedLogResolution {
  if (!record.managedLocal?.enabled) {
    return {
      ok: false,
      error: `--source ${source} is only supported for managed-local daemons (port ${record.port}).`,
    };
  }
  const dataDir = record.managedLocal.dataDirectory;
  if (!dataDir || dataDir.includes('\0') || !isFullyQualifiedPath(dataDir)) {
    return {
      ok: false,
      error: `cannot locate ${source} log for port ${record.port}: the discovery record has no valid managedLocal.dataDirectory.`,
    };
  }

  let dataStat: fs.Stats;
  try {
    dataStat = fs.lstatSync(dataDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        ok: false,
        error: `managed-local data directory not found: ${dataDir}`,
      };
    }
    return {
      ok: false,
      error: `cannot inspect managed-local data directory ${dataDir}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
  if (dataStat.isSymbolicLink() || !dataStat.isDirectory()) {
    return {
      ok: false,
      error: `refusing to read ${source} log: managed-local data directory must be a non-symlink directory (${dataDir}).`,
    };
  }

  let realDataDir: string;
  try {
    realDataDir = fs.realpathSync(dataDir);
  } catch (error) {
    return {
      ok: false,
      error: `cannot resolve managed-local data directory ${dataDir}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }

  const logsDir = path.join(realDataDir, 'logs');
  let realLogsDir = logsDir;
  try {
    const logsStat = fs.lstatSync(logsDir);
    if (logsStat.isSymbolicLink() || !logsStat.isDirectory()) {
      return {
        ok: false,
        error: `refusing to read ${source} log: logs directory must be a non-symlink directory (${logsDir}).`,
      };
    }
    realLogsDir = fs.realpathSync(logsDir);
    if (realLogsDir !== logsDir || path.dirname(realLogsDir) !== realDataDir) {
      return {
        ok: false,
        error: `refusing to read ${source} log: logs directory resolves outside ${realDataDir}.`,
      };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      return {
        ok: false,
        error: `cannot inspect managed-local logs directory ${logsDir}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }
  }

  const filename = MANAGED_LOG_FILENAMES[source];
  const file = path.join(realLogsDir, filename);
  if (path.dirname(file) !== realLogsDir || path.basename(file) !== filename) {
    return {
      ok: false,
      error: `refusing to read ${source} log outside ${realLogsDir}.`,
    };
  }

  try {
    const fileStat = fs.lstatSync(file);
    if (fileStat.isSymbolicLink()) {
      return {
        ok: false,
        error: `refusing to read symlinked ${source} log: ${file}`,
      };
    }
    if (!fileStat.isFile()) {
      return {
        ok: false,
        error: `refusing to read non-regular ${source} log: ${file}`,
      };
    }
    const realFile = fs.realpathSync(file);
    if (path.dirname(realFile) !== realLogsDir) {
      return {
        ok: false,
        error: `refusing to read ${source} log outside ${realLogsDir}.`,
      };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      return {
        ok: false,
        error: `cannot inspect ${source} log ${file}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }
  }

  return { ok: true, file, logsDir: realLogsDir };
}

/**
 * Probe the pre-auth WebShell root (`GET /`) for a managed-local front door
 * started on loopback without an explicit bearer token. While `bootstrapApp`
 * is still starting `runtimeApp`, `GET /` hits `bearerAuth` and answers 401;
 * once `runtimeApp` mounts (after Java readiness, Hosted Harness readiness,
 * and default workspace creation already succeeded), `GET /` answers 200.
 */
export async function probeManagedLocalFrontDoorReady(
  record: DaemonDiscoveryRecord,
  timeoutMs: number = 1_500,
): Promise<boolean> {
  try {
    const response = await fetch(new URL('/', record.url), {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'manual',
    });
    const ok = response.ok;
    await response.body?.cancel();
    return ok;
  } catch {
    return false;
  }
}

export function noFollowOpenFlags(): number {
  return (
    fs.constants.O_RDONLY |
    (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0)
  );
}

export type NoFollowLogOpenResult =
  | { ok: true; handle: fsp.FileHandle; stat: fs.Stats }
  | { ok: false; kind: 'missing' }
  | { ok: false; kind: 'refused'; error: string };

export async function openNoFollowRegularFile(
  file: string,
): Promise<NoFollowLogOpenResult> {
  let handle: fsp.FileHandle | undefined;
  try {
    handle = await fsp.open(file, noFollowOpenFlags());
    const stat = await handle.stat();
    if (!stat.isFile()) {
      await handle.close().catch(() => {});
      return {
        ok: false,
        kind: 'refused',
        error: `refusing to read non-regular log file: ${file}`,
      };
    }
    return { ok: true, handle, stat };
  } catch (error) {
    await handle?.close().catch(() => {});
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return { ok: false, kind: 'missing' };
    }
    if (code === 'ELOOP') {
      return {
        ok: false,
        kind: 'refused',
        error: `refusing to read symlinked log file: ${file}`,
      };
    }
    throw error;
  }
}

export function formatManagedStartSummary(
  record: DaemonDiscoveryRecord,
  logPath: string,
): string {
  const managedLocal = record.managedLocal!;
  const modeLabel = managedLocal.managedOnly
    ? 'managed-local (managed-only)'
    : 'managed-local';
  const modeDetails = [
    modeLabel,
    ...(managedLocal.approvalMode
      ? [`approval=${managedLocal.approvalMode}`]
      : []),
    ...(managedLocal.dataDirectory
      ? [`data=${managedLocal.dataDirectory}`]
      : []),
  ].join(', ');
  const lines = [
    `qwen daemon: started pid ${record.pid} on ${record.url}`,
    `qwen daemon: mode ${modeDetails}`,
    ...(!managedLocal.managedOnly
      ? [`qwen daemon: workspace ${record.primaryWorkspace}`]
      : []),
    `qwen daemon: logs ${logPath}`,
    `qwen daemon: managed logs \`qwen daemon logs --port ${record.port} --source server|harness\``,
    `qwen daemon: stop with \`qwen daemon stop --port ${record.port}\``,
  ];
  return lines.join('\n');
}

export function buildManagedLocalRestartPlan(
  record: DaemonDiscoveryRecord,
  options: {
    token?: string;
    web?: boolean;
    requireAuth?: boolean;
    force?: boolean;
  },
  command: string,
  prefix: readonly string[],
  baseEnv: NodeJS.ProcessEnv,
): ManagedRestartPlanResult {
  if (options.web === false) {
    return {
      error:
        '--no-web is not supported when restarting a managed-local daemon; --managed always serves the fused WebShell.',
    };
  }
  if (options.requireAuth === false) {
    return {
      error:
        '--no-require-auth is not supported when restarting a managed-local daemon; the fused front door always requires bearer authentication.',
    };
  }
  if (options.token !== undefined && options.token.trim().length === 0) {
    return { error: '--token must not be empty.' };
  }

  const managedLocal = record.managedLocal!;
  const managedOnly = managedLocal.managedOnly === true;
  let workspaces: string[] | undefined;
  if (!managedOnly) {
    workspaces = record.startupWorkspaces?.length
      ? record.startupWorkspaces
      : record.workspaces.length <= 1
        ? [record.primaryWorkspace]
        : undefined;
    if (!workspaces) {
      return {
        error:
          `the daemon on port ${record.port} was started by an older qwen that did not record its startup workspaces; ` +
          `stop it and start it again with \`qwen daemon start --managed --port ${record.port} --workspace <path>\`.`,
      };
    }
  }

  const explicitToken = options.token?.trim() || undefined;
  const token =
    explicitToken ?? (baseEnv['QWEN_SERVER_TOKEN']?.trim() || undefined);
  if (!isLoopbackBind(record.hostname) && !token) {
    return {
      error:
        'restarting a non-loopback managed-local daemon requires --token or QWEN_SERVER_TOKEN.',
    };
  }

  const notices: string[] = [];
  if (options.token) {
    notices.push(
      '--token is visible in this shell process list; prefer QWEN_SERVER_TOKEN.',
    );
  }
  notices.push(
    'restarting a managed-local daemon: continuing an active Managed Session may wait for its previous SQL writer lease to expire (60s default).',
  );
  notices.push(
    'restarting a managed-local daemon does not replay --allow-origin (the discovery record does not carry it); ' +
      'if this instance was started with cross-origin embeds, stop it and start it again with the original --allow-origin flags.',
  );

  const env = { ...baseEnv };
  if (token) {
    env['QWEN_SERVER_TOKEN'] = token;
  } else {
    delete env['QWEN_SERVER_TOKEN'];
  }

  const stopArgs = [...prefix, 'daemon', 'stop', '--port', String(record.port)];
  if (options.force) stopArgs.push('--force');

  const startArgs = [
    ...prefix,
    'daemon',
    'start',
    '--managed',
    '--port',
    String(record.port),
    '--hostname',
    record.hostname,
    '--wait',
  ];
  if (managedLocal.dataDirectory !== undefined) {
    startArgs.push('--managed-data-dir', managedLocal.dataDirectory);
  }
  if (managedLocal.approvalMode !== undefined) {
    startArgs.push('--managed-approval-mode', managedLocal.approvalMode);
  }
  if (managedOnly) {
    startArgs.push('--managed-only');
  } else {
    if (record.conversationsDir !== undefined) {
      startArgs.push('--conversations-dir', record.conversationsDir);
    }
    if (record.scratchRoot !== undefined) {
      startArgs.push('--scratch-root', record.scratchRoot);
    }
    for (const workspace of workspaces!) {
      startArgs.push('--workspace', workspace);
    }
  }

  return {
    notices,
    command,
    stopArgs,
    startArgs,
    ...(workspaces !== undefined ? { workspaces } : {}),
    env,
  };
}

const MANAGED_OPS_DETAIL_TIMEOUT_MS = 2_500;
const MAX_MANAGED_OPS_DETAIL_BYTES = 128 * 1024;

function formatCompactBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0B';
  if (bytes < 1024) return `${Math.round(bytes)}B`;
  const kib = bytes / 1024;
  if (kib < 1024) return `${kib.toFixed(kib >= 100 ? 0 : 1)}KiB`;
  const mib = kib / 1024;
  if (mib < 1024) return `${mib.toFixed(mib >= 100 ? 0 : 1)}MiB`;
  return `${(mib / 1024).toFixed(1)}GiB`;
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      return {
        ok: false,
        error: `managed ops response exceeded ${Math.round(maxBytes / 1024)} KiB limit`,
      };
    }
    return { ok: true, text };
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return {
          ok: false,
          error: `managed ops response exceeded ${Math.round(maxBytes / 1024)} KiB limit`,
        };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return { ok: true, text: Buffer.concat(chunks).toString('utf8') };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isOptionalFiniteNumber(value: unknown): boolean {
  return value === undefined || isFiniteNumber(value);
}

function hasFiniteNumbers(value: unknown, fields: readonly string[]): boolean {
  return (
    isRecord(value) && fields.every((field) => isFiniteNumber(value[field]))
  );
}

function isOptionalRecord(
  value: unknown,
): value is Record<string, unknown> | undefined {
  return value === undefined || isRecord(value);
}

function isManagedLocalOpsStatus(
  value: unknown,
): value is ManagedLocalOpsStatusResponse {
  if (!isRecord(value)) return false;
  if (value['schemaVersion'] !== 1) return false;
  if (
    value['overallStatus'] !== 'ok' &&
    value['overallStatus'] !== 'degraded' &&
    value['overallStatus'] !== 'error'
  ) {
    return false;
  }
  const java = value['java'];
  const harness = value['harness'];
  if (
    !isRecord(java) ||
    typeof java['status'] !== 'string' ||
    !isRecord(harness) ||
    typeof harness['status'] !== 'string'
  ) {
    return false;
  }

  const runtime = value['runtime'];
  if (!isOptionalRecord(runtime)) return false;
  if (runtime && !isOptionalFiniteNumber(runtime['totalManagedRssBytes'])) {
    return false;
  }

  const controlPlane = value['controlPlane'];
  if (!isOptionalRecord(controlPlane)) return false;
  if (controlPlane) {
    if (
      controlPlane['workloadUnavailable'] !== undefined &&
      typeof controlPlane['workloadUnavailable'] !== 'boolean'
    ) {
      return false;
    }
    if (
      controlPlane['sessions'] !== undefined &&
      !hasFiniteNumbers(controlPlane['sessions'], ['active', 'harnessPlaced'])
    ) {
      return false;
    }
    if (
      controlPlane['turns'] !== undefined &&
      !hasFiniteNumbers(controlPlane['turns'], [
        'active',
        'actionParked',
        'recoveryBlocked',
      ])
    ) {
      return false;
    }
    if (
      !isOptionalFiniteNumber(controlPlane['pendingActions']) ||
      !isOptionalFiniteNumber(controlPlane['recoveryBlockedHeads'])
    ) {
      return false;
    }
    if (
      controlPlane['claimBacklog'] !== undefined &&
      !hasFiniteNumbers(controlPlane['claimBacklog'], ['count', 'oldestAgeMs'])
    ) {
      return false;
    }
    if (controlPlane['jvm'] !== undefined) {
      const jvm = controlPlane['jvm'];
      if (
        !isRecord(jvm) ||
        !isFiniteNumber(jvm['heapUsedBytes']) ||
        !(jvm['heapMaxBytes'] === null || isFiniteNumber(jvm['heapMaxBytes']))
      ) {
        return false;
      }
    }
    if (
      controlPlane['dataSource'] !== undefined &&
      !hasFiniteNumbers(controlPlane['dataSource'], [
        'active',
        'maxActive',
        'waitThreads',
        'connectErrors',
      ])
    ) {
      return false;
    }
  }

  const workers = value['workers'];
  if (
    workers !== undefined &&
    !hasFiniteNumbers(workers, ['total', 'alive', 'stale'])
  ) {
    return false;
  }

  const takeover = value['takeover'];
  if (takeover !== undefined) {
    if (
      !isRecord(takeover) ||
      (takeover['phase'] !== 'settling' && takeover['phase'] !== 'steady') ||
      typeof takeover['leaseTakeoverActive'] !== 'boolean' ||
      !isFiniteNumber(takeover['leaseTakeoverRemainingMs'])
    ) {
      return false;
    }
  }

  return true;
}

/**
 * Fetches `/managed/local/ops/status` for a running managed-local daemon.
 * Returns `undefined` on 404 (older runtime without the route), the parsed
 * snapshot on 200, or a short error string on auth/transport/schema failure.
 */
export async function fetchManagedLocalOpsDetail(
  record: DaemonDiscoveryRecord,
  allowToken: boolean,
  tokenOverride?: string,
  timeoutMs: number = MANAGED_OPS_DETAIL_TIMEOUT_MS,
  fetchImpl: typeof fetch = fetch,
): Promise<ManagedLocalOpsStatusResponse | string | undefined> {
  const token =
    record.auth === 'bearer'
      ? tokenOverride?.trim() || process.env['QWEN_SERVER_TOKEN']?.trim()
      : undefined;
  if (token && !allowToken) {
    return 'listener identity unverified; not sending QWEN_SERVER_TOKEN';
  }
  const headers = buildDaemonDetailHeaders(token);
  if (typeof headers === 'string') return headers;
  try {
    const response = await fetchImpl(
      new URL('/managed/local/ops/status', record.url),
      {
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'manual',
        ...(headers ? { headers } : {}),
      },
    );
    if (response.status === 404) {
      await response.body?.cancel().catch(() => {});
      return undefined;
    }
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel().catch(() => {});
      return DAEMON_DETAIL_AUTH_REQUIRED;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return `managed ops endpoint returned HTTP ${response.status}`;
    }
    const body = await readBoundedText(response, MAX_MANAGED_OPS_DETAIL_BYTES);
    if (!body.ok) return body.error;
    const parsed: unknown = JSON.parse(body.text);
    return isManagedLocalOpsStatus(parsed)
      ? parsed
      : 'invalid managed ops status response';
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export function formatManagedLocalOpsDetail(
  record: DaemonDiscoveryRecord,
  ops: ManagedLocalOpsStatusResponse | string,
  sanitize: (value: string) => string,
): string {
  if (typeof ops === 'string') {
    return `qwen daemon: port ${record.port}: managed detail unavailable: ${sanitize(ops)}`;
  }
  const parts: string[] = [
    `managed=${sanitize(ops.overallStatus)}`,
    typeof ops.java.actuatorStatus === 'string' && ops.java.actuatorStatus
      ? `java=${sanitize(ops.java.status)}(${sanitize(ops.java.actuatorStatus)})`
      : `java=${sanitize(ops.java.status)}`,
    typeof ops.harness.state === 'string' && ops.harness.state
      ? `harness=${sanitize(ops.harness.status)}(${sanitize(ops.harness.state)})`
      : `harness=${sanitize(ops.harness.status)}`,
  ];

  const cp = ops.controlPlane;
  if (cp) {
    if (cp.workloadUnavailable) {
      parts.push('workload=unavailable');
    } else {
      if (cp.sessions) {
        parts.push(
          `sessions=${cp.sessions.active}(${cp.sessions.harnessPlaced}placed)`,
        );
      }
      if (cp.turns) {
        const flags: string[] = [];
        if (cp.turns.actionParked > 0) {
          flags.push(`parked=${cp.turns.actionParked}`);
        }
        if (cp.turns.recoveryBlocked > 0) {
          flags.push(`blocked=${cp.turns.recoveryBlocked}`);
        }
        parts.push(
          flags.length > 0
            ? `turns=${cp.turns.active}(${flags.join(',')})`
            : `turns=${cp.turns.active}`,
        );
      }
      if ((cp.pendingActions ?? 0) > 0) {
        parts.push(`pendingActions=${cp.pendingActions}`);
      }
      if ((cp.recoveryBlockedHeads ?? 0) > 0) {
        parts.push(`blockedHeads=${cp.recoveryBlockedHeads}`);
      }
      if (cp.claimBacklog && cp.claimBacklog.count > 0) {
        const oldestSec = Math.max(
          0,
          Math.round(cp.claimBacklog.oldestAgeMs / 1_000),
        );
        parts.push(`claimQueue=${cp.claimBacklog.count}(${oldestSec}s)`);
      }
    }
    if (cp.jvm) {
      const maxStr =
        cp.jvm.heapMaxBytes !== null
          ? formatCompactBytes(cp.jvm.heapMaxBytes)
          : 'unbounded';
      parts.push(`jvm=${formatCompactBytes(cp.jvm.heapUsedBytes)}/${maxStr}`);
    }
    if (cp.dataSource) {
      const dsFlags: string[] = [];
      if (cp.dataSource.waitThreads > 0) {
        dsFlags.push(`wait=${cp.dataSource.waitThreads}`);
      }
      if (cp.dataSource.connectErrors > 0) {
        dsFlags.push(`err=${cp.dataSource.connectErrors}`);
      }
      parts.push(
        dsFlags.length > 0
          ? `pool=${cp.dataSource.active}/${cp.dataSource.maxActive}(${dsFlags.join(',')})`
          : `pool=${cp.dataSource.active}/${cp.dataSource.maxActive}`,
      );
    }
  }

  if (ops.runtime?.totalManagedRssBytes !== undefined) {
    parts.push(`rss=${formatCompactBytes(ops.runtime.totalManagedRssBytes)}`);
  }
  if (ops.workers && ops.workers.total > 0) {
    parts.push(
      ops.workers.stale > 0
        ? `workers=${ops.workers.alive}/${ops.workers.total}(stale=${ops.workers.stale})`
        : `workers=${ops.workers.alive}/${ops.workers.total}`,
    );
  }
  if (
    ops.takeover &&
    ops.takeover.phase === 'settling' &&
    ops.takeover.leaseTakeoverActive
  ) {
    const remainingSec = Math.max(
      1,
      Math.ceil(ops.takeover.leaseTakeoverRemainingMs / 1_000),
    );
    parts.push(`takeover=${remainingSec}s`);
  }

  return `qwen daemon: port ${record.port}: ${parts.join(' ')}`;
}
