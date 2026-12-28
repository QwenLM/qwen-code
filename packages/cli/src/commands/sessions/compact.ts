/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { CommandModule, Argv } from 'yargs';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  compactSessionTranscript,
  type SessionTranscriptCompactResult,
} from '@qwen-code/qwen-code-core/services/session-transcript-compactor.js';
import type { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { initSessionService } from './common.js';
import { writeStdoutLine, writeStderrLine } from '../../utils/stdioHelpers.js';

export const DEFAULT_COMPACT_MIN_MB = 512;
const SESSION_TRANSCRIPT_NAME =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/i;

export interface CompactArgs {
  sessionId?: string;
  allLarge?: boolean;
  minMb?: number;
  dryRun?: boolean;
  backupDir?: string;
  json?: boolean;
}

interface CompactTarget {
  sessionId: string;
  filePath: string;
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function megabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

/** Transcripts at or above the threshold in one chats directory. */
async function largeTranscriptsIn(
  chatsDir: string,
  minBytes: number,
): Promise<CompactTarget[]> {
  let entries: string[];
  try {
    entries = await readdir(chatsDir);
  } catch {
    return [];
  }
  const targets: CompactTarget[] = [];
  for (const entry of entries) {
    if (!SESSION_TRANSCRIPT_NAME.test(entry)) continue;
    const filePath = join(chatsDir, entry);
    try {
      const stats = await stat(filePath);
      if (!stats.isFile() || stats.size < minBytes) continue;
    } catch {
      continue;
    }
    targets.push({ sessionId: entry.slice(0, -'.jsonl'.length), filePath });
  }
  return targets;
}

async function resolveTargets(
  svc: SessionService,
  argv: CompactArgs,
): Promise<CompactTarget[]> {
  const minBytes = (argv.minMb ?? DEFAULT_COMPACT_MIN_MB) * 1024 * 1024;
  if (argv.sessionId) {
    const location = await svc.getSessionLocation(argv.sessionId);
    if (location !== 'active' && location !== 'archived') return [];
    return [
      {
        sessionId: argv.sessionId,
        filePath: join(
          svc.getChatsDirForArchiveState(location),
          `${argv.sessionId}.jsonl`,
        ),
      },
    ];
  }
  const active = await largeTranscriptsIn(
    svc.getChatsDirForArchiveState('active'),
    minBytes,
  );
  const archived = await largeTranscriptsIn(
    svc.getChatsDirForArchiveState('archived'),
    minBytes,
  );
  return [...active, ...archived];
}

function toJsonLine(
  target: CompactTarget,
  result: SessionTranscriptCompactResult,
): string {
  return JSON.stringify({
    v: 1,
    sessionId: target.sessionId,
    status: result.status,
    beforeBytes: result.beforeBytes,
    afterBytes: result.afterBytes,
    savedBytes: result.savedBytes,
    removedRecords: result.removedRecords,
    rewiredParentUuids: result.rewiredParentUuids,
    migratedAttributionSidecar: result.migratedAttributionSidecar,
  });
}

function toHumanLine(
  target: CompactTarget,
  result: SessionTranscriptCompactResult,
): string {
  const prefix = `${target.sessionId} ${result.status}`;
  if (result.status === 'compacted' || result.status === 'dry_run') {
    return `${prefix}: ${megabytes(result.beforeBytes)} -> ${megabytes(result.afterBytes)} (saved ${megabytes(result.savedBytes)}, removed ${result.removedRecords.attributionSnapshots} snapshots + ${result.removedRecords.redundantReanchors} re-anchors, rewired ${result.rewiredParentUuids})`;
  }
  return `${prefix}: ${megabytes(result.beforeBytes)}`;
}

export async function handleCompact(argv: CompactArgs): Promise<void> {
  if (!argv.sessionId && !argv.allLarge) {
    writeStderrLine(
      'Error: provide a sessionId or --all-large to select transcripts.',
    );
    process.exitCode = 1;
    return;
  }
  const minMb = argv.minMb ?? DEFAULT_COMPACT_MIN_MB;
  if (!Number.isFinite(minMb) || minMb < 0) {
    writeStderrLine('Error: --min-mb must be a non-negative number.');
    process.exitCode = 1;
    return;
  }
  let svc: SessionService;
  try {
    svc = initSessionService();
  } catch (err) {
    writeStderrLine(
      `Error: failed to initialize session service: ${formatError(err)}`,
    );
    process.exitCode = 1;
    return;
  }

  let targets: CompactTarget[];
  try {
    targets = await resolveTargets(svc, argv);
  } catch (err) {
    writeStderrLine(`Error: failed to select transcripts: ${formatError(err)}`);
    process.exitCode = 1;
    return;
  }
  if (targets.length === 0) {
    if (argv.json) {
      writeStdoutLine(
        JSON.stringify({
          v: 1,
          sessions: [],
          minMb: argv.minMb ?? DEFAULT_COMPACT_MIN_MB,
        }),
      );
    } else {
      writeStdoutLine(
        argv.sessionId
          ? `No transcript found for session ${argv.sessionId}.`
          : `No transcripts at or above ${argv.minMb ?? DEFAULT_COMPACT_MIN_MB} MiB.`,
      );
    }
    if (argv.sessionId) process.exitCode = 1;
    return;
  }

  const runtimeBaseDir = Storage.getRuntimeBaseDir();
  let failures = 0;
  for (const target of targets) {
    const result = await compactSessionTranscript({
      filePath: target.filePath,
      sessionId: target.sessionId,
      runtimeBaseDir,
      processKind: 'interactive',
      ...(argv.dryRun ? { dryRun: true } : {}),
      ...(argv.backupDir ? { backupDir: argv.backupDir } : {}),
      onWarning: (message) => writeStderrLine(`Warning: ${message}`),
    });
    if (result.status === 'busy' || result.status === 'unsafe') failures += 1;
    if (argv.json) writeStdoutLine(toJsonLine(target, result));
    else writeStdoutLine(toHumanLine(target, result));
  }
  if (failures > 0) process.exitCode = 1;
}

export const compactCommand: CommandModule<unknown, CompactArgs> = {
  command: 'compact [sessionId]',
  describe: 'Losslessly compact oversized session transcripts',
  builder: (yargs: Argv) =>
    yargs
      .positional('sessionId', {
        type: 'string',
        describe: 'Session id to compact',
      })
      .option('all-large', {
        type: 'boolean',
        describe: 'Compact every transcript at or above --min-mb',
        default: false,
      })
      .option('min-mb', {
        type: 'number',
        describe: 'Size threshold for --all-large, in MiB',
        default: DEFAULT_COMPACT_MIN_MB,
      })
      .option('dry-run', {
        type: 'boolean',
        describe: 'Report the projection without rewriting anything',
        default: false,
      })
      .option('backup-dir', {
        type: 'string',
        describe: 'Copy each source transcript here before replacing it',
      })
      .option('json', {
        type: 'boolean',
        describe: 'Output as JSON Lines',
        default: false,
      }),
  handler: async (argv) => {
    await handleCompact(argv);
  },
};
