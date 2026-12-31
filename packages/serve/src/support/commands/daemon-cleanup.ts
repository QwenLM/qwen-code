/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Argv, CommandModule } from 'yargs';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Agent } from 'undici';
import { loadUndici } from '../utils/load-undici.js';
import {
  readDaemonDiscoveries,
  readDaemonToken,
  removeDaemonDiscovery,
  removeDaemonToken,
  type DaemonDiscoveryEntry,
  type DaemonDiscoveryRecord,
} from '../../daemon-discovery.js';
import { removeDaemonOccupancyFiles } from '../../daemon-occupancy.js';
import {
  DAEMON_CLEANUP_CATEGORIES,
  isDaemonCleanupCategory,
  type DaemonCleanupCategory,
  type DaemonCleanupReport,
  type DaemonCleanupSnapshot,
} from '../../daemon-cleanup.js';
import {
  ignoreBrokenPipe,
  sanitizeDaemonLogLine,
  writeStderrLine,
  writeStdoutLine,
} from '../utils/stdioHelpers.js';

// A full sweep (notably agent-worktrees across many workspaces) can exceed two
// minutes; aborting the request early would report a completed pass as failed.
// Undici's default headersTimeout is 300s, so configure an explicit dispatcher
// beyond the 10-minute AbortSignal deadline.
export const CLEANUP_REQUEST_TIMEOUT_MS = 600_000;
export const CLEANUP_DISPATCHER_TIMEOUT_MS = CLEANUP_REQUEST_TIMEOUT_MS + 5_000;
const BYTES_PER_GIB = 1024 * 1024 * 1024;

export type DaemonCleanupTargetHealth = 'running' | 'unreachable' | 'stale';

export interface DaemonCleanupArgs {
  port?: number;
  dryRun?: boolean;
  category?: string[];
  json?: boolean;
}

export interface DaemonCleanupHttpResponse {
  cleanup: DaemonCleanupReport;
  cleanupStatus: DaemonCleanupSnapshot;
}

export interface DaemonCleanupCommandDeps {
  readDiscoveries?: () => {
    entries: DaemonDiscoveryEntry[];
    invalid?: Array<{ path: string; reason: string }>;
  };
  readToken?: (port: number, pid: number) => string | undefined;
  verifyListenerIdentity?: (record: DaemonDiscoveryRecord) => boolean;
  probeHealth?: (
    record: DaemonDiscoveryRecord,
  ) => Promise<DaemonCleanupTargetHealth>;
  removeStaleDiscovery?: (record: DaemonDiscoveryRecord) => boolean;
  removeToken?: (port: number, pid: number) => void;
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function hasFiniteNonNegativeFields(
  record: Record<string, unknown>,
  fields: readonly string[],
): boolean {
  return fields.every((field) => {
    const value = record[field];
    return typeof value === 'number' && Number.isFinite(value) && value >= 0;
  });
}

function isCleanupReason(value: unknown): boolean {
  return value === 'scheduled' || value === 'pressure' || value === 'manual';
}

function parseCleanupHttpResponse(
  value: unknown,
): DaemonCleanupHttpResponse | undefined {
  const payload = asObject(value);
  const cleanup = asObject(payload?.['cleanup']);
  const cleanupStatus = asObject(payload?.['cleanupStatus']);
  if (
    !payload ||
    !cleanup ||
    !cleanupStatus ||
    typeof cleanup['dryRun'] !== 'boolean' ||
    !isCleanupReason(cleanup['reason']) ||
    typeof cleanup['startedAt'] !== 'string' ||
    typeof cleanup['finishedAt'] !== 'string' ||
    !hasFiniteNonNegativeFields(cleanup, [
      'durationMs',
      'totalRemoved',
      'totalReclaimedBytes',
      'totalErrors',
    ]) ||
    !Array.isArray(cleanup['categories']) ||
    typeof cleanupStatus['enabled'] !== 'boolean' ||
    typeof cleanupStatus['running'] !== 'boolean' ||
    !hasFiniteNonNegativeFields(cleanupStatus, ['intervalMs'])
  ) {
    return undefined;
  }
  const validRows = cleanup['categories'].every((entry) => {
    const row = asObject(entry);
    return (
      row !== undefined &&
      isDaemonCleanupCategory(row['category']) &&
      hasFiniteNonNegativeFields(row, [
        'removed',
        'reclaimedBytes',
        'errors',
      ]) &&
      (row['skipped'] === undefined || typeof row['skipped'] === 'boolean') &&
      (row['skipReason'] === undefined || typeof row['skipReason'] === 'string')
    );
  });
  const lastRun =
    cleanupStatus['lastRun'] === null
      ? null
      : asObject(cleanupStatus['lastRun']);
  const validLastRun =
    lastRun !== undefined &&
    (lastRun === null ||
      (isCleanupReason(lastRun['reason']) &&
        typeof lastRun['startedAt'] === 'string' &&
        typeof lastRun['finishedAt'] === 'string' &&
        hasFiniteNonNegativeFields(lastRun, [
          'durationMs',
          'totalRemoved',
          'totalReclaimedBytes',
          'totalErrors',
        ])));
  return validRows && validLastRun
    ? (value as DaemonCleanupHttpResponse)
    : undefined;
}

function formatDiskBytes(bytes: number): string {
  const safe = Math.max(0, bytes);
  if (safe >= BYTES_PER_GIB) {
    return `${(safe / BYTES_PER_GIB).toFixed(1)} GiB`;
  }
  const mib = safe / (1024 * 1024);
  if (mib >= 1) {
    return `${mib.toFixed(1)} MiB`;
  }
  const kib = safe / 1024;
  if (kib >= 1) {
    return `${kib.toFixed(0)} KiB`;
  }
  return `${Math.round(safe)} B`;
}

export function selectCleanupTarget(
  entries: readonly DaemonDiscoveryEntry[],
  port: number | undefined,
): { entry?: DaemonDiscoveryEntry; error?: string } {
  if (port !== undefined) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { error: '--port must be an integer from 1 to 65535.' };
    }
    const match = entries.find((candidate) => candidate.record.port === port);
    return match
      ? { entry: match }
      : { error: `No daemon is registered on port ${port}.` };
  }
  if (entries.length === 0) {
    return {
      error:
        'No local qwen serve daemon is registered. Start one with `qwen serve`.',
    };
  }
  if (entries.length > 1) {
    const ports = entries.map((e) => e.record.port).join(', ');
    return {
      error: `Multiple daemons are registered (ports: ${ports}). Pass --port to pick one.`,
    };
  }
  return { entry: entries[0] };
}

/**
 * A pass where every requested category was skipped did no work at all, even
 * when it reports zero errors (a lock-contended updates sweep skips without
 * raising an error). Reporting it as "completed … 0 error(s)" with exit 0 would
 * tell an operator chasing disk usage that the reclaim ran.
 */
function everyCategorySkipped(
  cleanup: DaemonCleanupHttpResponse['cleanup'],
): boolean {
  return (
    cleanup.categories.length > 0 &&
    cleanup.categories.every((row) => row.skipped === true)
  );
}

export function formatCleanupReportLines(
  payload: DaemonCleanupHttpResponse,
): string[] {
  const { cleanup } = payload;
  const lines: string[] = [];
  const modeLabel = cleanup.dryRun
    ? 'Daemon cleanup dry run (no files deleted):'
    : everyCategorySkipped(cleanup)
      ? 'Daemon cleanup incomplete (every category was skipped):'
      : `Daemon cleanup completed in ${cleanup.durationMs}ms:`;
  lines.push(modeLabel);
  lines.push('CATEGORY          REMOVED   RECLAIMED    ERRORS   NOTE');
  for (const row of cleanup.categories) {
    const note = row.skipped
      ? `skipped (${sanitizeDaemonLogLine(row.skipReason ?? 'skipped')})`
      : '';
    lines.push(
      `${sanitizeDaemonLogLine(row.category).padEnd(18)}${String(row.removed).padEnd(10)}` +
        `${formatDiskBytes(row.reclaimedBytes).padEnd(13)}` +
        `${String(row.errors).padEnd(9)}${note}`,
    );
  }
  const verb = cleanup.dryRun ? 'Reclaimable' : 'Reclaimed';
  lines.push(
    `Total: ${cleanup.totalRemoved} item(s), ${verb.toLowerCase()} ${formatDiskBytes(cleanup.totalReclaimedBytes)}, ${cleanup.totalErrors} error(s).`,
  );
  return lines;
}

export async function runDaemonCleanupCommand(
  argv: DaemonCleanupArgs,
  deps: DaemonCleanupCommandDeps = {},
): Promise<number> {
  ignoreBrokenPipe();
  const stdout = deps.stdout ?? writeStdoutLine;
  const stderr = deps.stderr ?? writeStderrLine;
  const env = deps.env ?? process.env;

  let categories: DaemonCleanupCategory[] | undefined;
  if (argv.category !== undefined) {
    const parsed: DaemonCleanupCategory[] = [];
    for (const raw of argv.category) {
      for (const piece of raw.split(',')) {
        const trimmed = piece.trim();
        if (!trimmed) continue;
        if (!isDaemonCleanupCategory(trimmed)) {
          stderr(
            `qwen daemon cleanup: unknown category "${trimmed}". Valid categories: ${DAEMON_CLEANUP_CATEGORIES.join(', ')}`,
          );
          return 1;
        }
        parsed.push(trimmed);
      }
    }
    if (parsed.length === 0) {
      stderr('qwen daemon cleanup: --category cannot be empty.');
      return 1;
    }
    categories = [...new Set(parsed)];
  }

  let discovered: ReturnType<
    NonNullable<DaemonCleanupCommandDeps['readDiscoveries']>
  >;
  try {
    discovered = (deps.readDiscoveries ?? readDaemonDiscoveries)();
  } catch (error) {
    stderr(
      `qwen daemon cleanup: could not read the daemon discovery records: ${sanitizeDaemonLogLine(
        error instanceof Error ? error.message : String(error),
      )}`,
    );
    return 1;
  }
  const { entries, invalid } = discovered;
  for (const bad of invalid ?? []) {
    stderr(
      `qwen daemon cleanup: ignoring ${sanitizeDaemonLogLine(bad.path)}: ${sanitizeDaemonLogLine(bad.reason)}`,
    );
  }
  const target = selectCleanupTarget(entries, argv.port);
  if (!target.entry) {
    stderr(`qwen daemon cleanup: ${target.error}`);
    return 1;
  }

  const { record, path: discoveryPath } = target.entry;

  // Probe liveness before contacting the endpoint so a crashed daemon's stale
  // record (or a rebound port) is reported instead of silently targeted.
  if (deps.probeHealth) {
    const health = await deps.probeHealth(record);
    if (health === 'stale') {
      // A preview must not mutate: report the intent and leave the record and
      // its token sidecar in place.
      if (argv.dryRun === true) {
        stderr(
          `qwen daemon cleanup: would remove stale discovery record for port ${record.port} (pid ${record.pid} is gone); no live daemon to clean.`,
        );
        return 1;
      }
      let removed: boolean;
      try {
        removed = (
          deps.removeStaleDiscovery ??
          ((r) =>
            removeDaemonDiscovery(r.port, {
              dir: path.dirname(discoveryPath),
              expectedRecord: r,
            }))
        )(record);
      } catch (error) {
        // An unwritable discovery directory must surface this command's own
        // diagnostic, not a raw yargs stack dump.
        stderr(
          `qwen daemon cleanup: could not remove the stale discovery record for port ${record.port}: ${sanitizeDaemonLogLine(
            error instanceof Error ? error.message : String(error),
          )}`,
        );
        return 1;
      }
      if (removed) {
        removeDaemonOccupancyFiles(target.entry);
        let tokenRemovalError: unknown;
        try {
          // Only reclaim the credential sidecar once the record is actually
          // gone, matching `qwen daemon status --prune`.
          (deps.removeToken ?? removeDaemonToken)(record.port, record.pid);
        } catch (error) {
          tokenRemovalError = error;
        }
        stderr(
          `qwen daemon cleanup: removed stale discovery record for port ${record.port} (pid ${record.pid} is gone); no live daemon to clean.`,
        );
        if (tokenRemovalError !== undefined) {
          stderr(
            `qwen daemon cleanup: could not remove the stale daemon token for port ${record.port}: ${sanitizeDaemonLogLine(
              tokenRemovalError instanceof Error
                ? tokenRemovalError.message
                : String(tokenRemovalError),
            )}`,
          );
        }
      } else if (!fs.existsSync(target.entry.path)) {
        // ENOENT is not "republished": the record is already gone, so there is
        // nothing left to remove and re-running selects nothing.
        stderr(
          `qwen daemon cleanup: stale discovery record for port ${record.port} is already gone; nothing to remove.`,
        );
      } else {
        stderr(
          `qwen daemon cleanup: stale discovery record for port ${record.port} was republished or is unreadable; re-run to target the live daemon, or inspect file permissions.`,
        );
      }
      return 1;
    }
    if (health === 'unreachable') {
      stderr(
        `qwen daemon cleanup: daemon on port ${record.port} is unreachable.`,
      );
      return 1;
    }
  }

  // The ambient QWEN_SERVER_TOKEN is a daemon secret: only send it to a
  // listener whose identity is verified, and never to an auth:'none' record.
  let token: string | undefined;
  if (record.auth === 'bearer') {
    const verified = deps.verifyListenerIdentity?.(record) ?? false;
    if (!verified) {
      stderr(
        `qwen daemon cleanup: listener identity unverified for port ${record.port}; not sending QWEN_SERVER_TOKEN.`,
      );
      return 1;
    }
    try {
      token =
        env['QWEN_SERVER_TOKEN']?.trim() ||
        (deps.readToken ?? readDaemonToken)(record.port, record.pid);
    } catch (error) {
      // readDaemonToken rethrows everything except ENOENT (e.g. EACCES/EISDIR);
      // report the command's own diagnostic instead of a raw yargs failure.
      stderr(
        `qwen daemon cleanup: could not read the daemon token: ${sanitizeDaemonLogLine(
          error instanceof Error ? error.message : String(error),
        )}`,
      );
      return 1;
    }
    if (!token) {
      stderr(
        `qwen daemon cleanup: daemon on port ${record.port} requires bearer auth. Set QWEN_SERVER_TOKEN or verify the daemon is running locally.`,
      );
      return 1;
    }
  }

  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const requestUrl = new URL('/daemon/cleanup', record.url);
  const requestInit: RequestInit = {
    method: 'POST',
    headers,
    body: JSON.stringify({
      dryRun: argv.dryRun === true,
      ...(categories ? { categories } : {}),
    }),
    signal: AbortSignal.timeout(CLEANUP_REQUEST_TIMEOUT_MS),
    redirect: 'manual',
  };

  let response: Response;
  let text = '';
  let dispatcher: Agent | undefined;
  try {
    if (deps.fetchImpl) {
      response = await deps.fetchImpl(requestUrl, requestInit);
    } else {
      const undici = await loadUndici();
      dispatcher = new undici.Agent({
        headersTimeout: CLEANUP_DISPATCHER_TIMEOUT_MS,
        bodyTimeout: CLEANUP_DISPATCHER_TIMEOUT_MS,
      });
      const undiciFetch = undici.fetch as unknown as typeof fetch;
      response = await undiciFetch(requestUrl, {
        ...requestInit,
        dispatcher,
      } as RequestInit);
    }
    // A body-read failure (including the client's own timeout abort) must
    // surface as a failed request, not collapse to an empty string that reads
    // as a daemon protocol mismatch and sends the operator to update a daemon
    // that answered correctly.
    text = await response.text();
  } catch (error) {
    stderr(
      `qwen daemon cleanup: request to ${sanitizeDaemonLogLine(record.url)} failed: ${sanitizeDaemonLogLine(
        error instanceof Error ? error.message : String(error),
      )}`,
    );
    return 1;
  } finally {
    if (dispatcher) {
      await dispatcher.close().catch(() => {});
    }
  }

  let body: unknown;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = undefined;
  }

  if (!response.ok) {
    const errMsg =
      body &&
      typeof body === 'object' &&
      typeof (body as { error?: unknown }).error === 'string'
        ? sanitizeDaemonLogLine((body as { error: string }).error)
        : `HTTP ${response.status}`;
    stderr(`qwen daemon cleanup: ${errMsg}`);
    return 1;
  }

  const payload = parseCleanupHttpResponse(body);
  if (!payload) {
    stderr(
      'qwen daemon cleanup: unexpected response payload from daemon (daemon may need an update).',
    );
    return 1;
  }

  const exitCode =
    payload.cleanup.totalErrors > 0 || everyCategorySkipped(payload.cleanup)
      ? 1
      : 0;
  if (argv.json === true) {
    stdout(JSON.stringify(payload, null, 2));
    return exitCode;
  }

  for (const line of formatCleanupReportLines(payload)) {
    stdout(line);
  }
  return exitCode;
}

export function createDaemonCleanupCommand(
  verifyListenerIdentity: (record: DaemonDiscoveryRecord) => boolean,
  probeHealth?: (
    record: DaemonDiscoveryRecord,
  ) => Promise<DaemonCleanupTargetHealth>,
): CommandModule<object, DaemonCleanupArgs> {
  return {
    command: 'cleanup',
    describe:
      'Run safe daemon cleanup (or preview with --dry-run) to reclaim disk space',
    builder: (yargs: Argv) =>
      yargs
        .option('port', {
          type: 'number',
          describe: 'Target daemon port (defaults to the sole running daemon)',
        })
        .option('dry-run', {
          type: 'boolean',
          default: false,
          describe:
            'Preview removable items and reclaimable bytes without deleting',
        })
        .option('category', {
          type: 'string',
          array: true,
          describe: `Limit cleanup to one or more categories (${DAEMON_CLEANUP_CATEGORIES.join(', ')})`,
        })
        .option('json', {
          type: 'boolean',
          default: false,
          describe: 'Output the cleanup report as JSON',
        }),
    handler: async (argv) => {
      const exitCode = await runDaemonCleanupCommand(argv, {
        verifyListenerIdentity,
        probeHealth,
      });
      if (exitCode !== 0) {
        process.exitCode = exitCode;
      }
    },
  };
}
