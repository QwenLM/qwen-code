/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Argv, CommandModule } from 'yargs';
import {
  readDaemonDiscoveries,
  readDaemonToken,
  type DaemonDiscoveryEntry,
  type DaemonDiscoveryRecord,
} from '../serve/daemon-discovery.js';
import {
  formatDiskBytes,
  type DaemonDiskPressureSnapshot,
} from '../serve/daemon-disk-pressure.js';
import {
  DAEMON_CLEANUP_CATEGORIES,
  isDaemonCleanupCategory,
  type DaemonCleanupCategory,
  type DaemonCleanupReport,
  type DaemonHousekeepingSnapshot,
} from '../serve/daemon-housekeeping.js';
import {
  ignoreBrokenPipe,
  writeStderrLine,
  writeStdoutLine,
} from '../utils/stdioHelpers.js';

const CLEANUP_REQUEST_TIMEOUT_MS = 120_000;

export interface DaemonCleanupArgs {
  port?: number;
  dryRun?: boolean;
  category?: string[];
  json?: boolean;
}

export interface DaemonCleanupHttpResponse {
  cleanup: DaemonCleanupReport;
  housekeeping: DaemonHousekeepingSnapshot;
  disk: DaemonDiskPressureSnapshot | null;
}

export interface DaemonCleanupCommandDeps {
  readDiscoveries?: () => { entries: DaemonDiscoveryEntry[] };
  readToken?: (port: number, pid: number) => string | undefined;
  verifyListenerIdentity?: (record: DaemonDiscoveryRecord) => boolean;
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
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

export function formatCleanupReportLines(
  payload: DaemonCleanupHttpResponse,
): string[] {
  const { cleanup, disk } = payload;
  const lines: string[] = [];
  const modeLabel = cleanup.dryRun
    ? 'Daemon cleanup dry run (no files deleted):'
    : `Daemon cleanup completed in ${cleanup.durationMs}ms:`;
  lines.push(modeLabel);
  lines.push('CATEGORY          REMOVED   RECLAIMED    ERRORS   NOTE');
  for (const row of cleanup.categories) {
    const note = row.skipped ? `skipped (${row.skipReason ?? 'skipped'})` : '';
    lines.push(
      `${row.category.padEnd(18)}${String(row.removed).padEnd(10)}` +
        `${formatDiskBytes(row.reclaimedBytes).padEnd(13)}` +
        `${String(row.errors).padEnd(9)}${note}`,
    );
  }
  const verb = cleanup.dryRun ? 'Reclaimable' : 'Reclaimed';
  lines.push(
    `Total: ${cleanup.totalRemoved} item(s), ${verb.toLowerCase()} ${formatDiskBytes(cleanup.totalReclaimedBytes)}, ${cleanup.totalErrors} error(s).`,
  );
  const worst = disk?.mounts[0];
  if (worst) {
    const inodePart =
      disk.source === 'inodes' && worst.inodeUsedRatio !== null
        ? `, ${(worst.inodeUsedRatio * 100).toFixed(1)}% inodes`
        : '';
    lines.push(
      `Disk (${worst.path}): ${(worst.usedRatio * 100).toFixed(1)}% used${inodePart}, ` +
        `${formatDiskBytes(worst.freeBytes)} free [${disk.level}].`,
    );
  }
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
  const fetchImpl = deps.fetchImpl ?? fetch;

  let categories: DaemonCleanupCategory[] | undefined;
  if (argv.category && argv.category.length > 0) {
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

  const { entries } = (deps.readDiscoveries ?? readDaemonDiscoveries)();
  const target = selectCleanupTarget(entries, argv.port);
  if (!target.entry) {
    stderr(`qwen daemon cleanup: ${target.error}`);
    return 1;
  }

  const { record } = target.entry;
  let token = env['QWEN_SERVER_TOKEN']?.trim() || undefined;
  if (!token && record.auth === 'bearer') {
    const verified = deps.verifyListenerIdentity?.(record) ?? false;
    if (verified) {
      token = (deps.readToken ?? readDaemonToken)(record.port, record.pid);
    }
  }
  if (record.auth === 'bearer' && !token) {
    stderr(
      `qwen daemon cleanup: daemon on port ${record.port} requires bearer auth. Set QWEN_SERVER_TOKEN or verify the daemon is running locally.`,
    );
    return 1;
  }

  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  let response: Response;
  try {
    response = await fetchImpl(new URL('/daemon/cleanup', record.url), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        dryRun: argv.dryRun === true,
        ...(categories ? { categories } : {}),
      }),
      signal: AbortSignal.timeout(CLEANUP_REQUEST_TIMEOUT_MS),
      redirect: 'manual',
    });
  } catch (error) {
    stderr(
      `qwen daemon cleanup: request to ${record.url} failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return 1;
  }

  const text = await response.text().catch(() => '');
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
        ? (body as { error: string }).error
        : `HTTP ${response.status}`;
    stderr(`qwen daemon cleanup: ${errMsg}`);
    return 1;
  }

  const payload = body as DaemonCleanupHttpResponse | undefined;
  if (!payload?.cleanup || !Array.isArray(payload.cleanup.categories)) {
    stderr(
      'qwen daemon cleanup: unexpected response payload from daemon (daemon may need an update).',
    );
    return 1;
  }

  if (argv.json === true) {
    stdout(JSON.stringify(payload, null, 2));
    return 0;
  }

  for (const line of formatCleanupReportLines(payload)) {
    stdout(line);
  }
  return 0;
}

export function createDaemonCleanupCommand(
  verifyListenerIdentity: (record: DaemonDiscoveryRecord) => boolean,
): CommandModule<object, DaemonCleanupArgs> {
  return {
    command: 'cleanup',
    describe:
      'Run safe daemon housekeeping (or preview with --dry-run) to reclaim disk space',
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
      });
      if (exitCode !== 0) {
        process.exitCode = exitCode;
      }
    },
  };
}
