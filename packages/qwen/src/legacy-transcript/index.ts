/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { materializeLegacySession } from './legacy-converter.js';
import {
  alignAndResolveConfigHome,
  belongsToCurrentProject,
  LEGACY_SESSION_FILE_PATTERN,
  resolveProjectTranscriptDirs,
} from './legacy-paths.js';
import { parseJsonLineTolerant } from './legacy-reader.js';

export const DEFAULT_SYNC_MIGRATION_LIMIT = 20;
export const DEFAULT_MAX_AUTO_MIGRATE_BYTES = 10 * 1024 * 1024; // 10 MiB
export const DEFAULT_SYNC_BUDGET_MS = 150;

const UUID_PATTERN = /^[0-9a-fA-F-]{32,36}$/;

export type MigrationIntent =
  | { readonly kind: 'resume-id'; readonly sessionId: string }
  | { readonly kind: 'continue' }
  | { readonly kind: 'skip-noninteractive' }
  | { readonly kind: 'interactive' };

export function parseMigrationIntent(argv: readonly string[]): MigrationIntent {
  let resumeValue: string | undefined;
  let hasContinue = false;
  let isNonInteractive = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      break;
    }
    if (arg === '--resume' || arg === '-r') {
      const next = argv[i + 1];
      if (next && !next.startsWith('-')) {
        resumeValue = next;
        i++;
      }
    } else if (arg.startsWith('--resume=')) {
      resumeValue = arg.slice('--resume='.length);
    } else if (arg === '--continue' || arg === '-c') {
      hasContinue = true;
    } else if (
      arg === '-p' ||
      arg === '--prompt' ||
      arg.startsWith('--prompt=') ||
      arg === '--output-format' ||
      arg.startsWith('--output-format=')
    ) {
      isNonInteractive = true;
    }
  }

  if (resumeValue && UUID_PATTERN.test(resumeValue)) {
    return { kind: 'resume-id', sessionId: resumeValue };
  }
  if (hasContinue) {
    return { kind: 'continue' };
  }
  if (isNonInteractive) {
    return { kind: 'skip-noninteractive' };
  }
  return { kind: 'interactive' };
}

interface LegacyFileCandidate {
  readonly sessionId: string;
  readonly srcPath: string;
  readonly size: number;
  readonly mtimeMs: number;
}

function listLegacyCandidates(chatsDir: string): LegacyFileCandidate[] {
  if (!fs.existsSync(chatsDir)) {
    return [];
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(chatsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const candidates: LegacyFileCandidate[] = [];
  for (const dirent of entries) {
    if (!dirent.isFile() || !LEGACY_SESSION_FILE_PATTERN.test(dirent.name)) {
      continue;
    }
    const srcPath = path.join(chatsDir, dirent.name);
    try {
      const stat = fs.statSync(srcPath);
      candidates.push({
        sessionId: dirent.name.slice(0, -'.jsonl'.length),
        srcPath,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      });
    } catch {
      // Skip unreadable file.
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates;
}

function getLatestHarnessMtimeMs(harnessProjectDir: string): number {
  if (!fs.existsSync(harnessProjectDir)) {
    return 0;
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(harnessProjectDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let latest = 0;
  for (const dirent of entries) {
    if (!dirent.isFile() || !dirent.name.endsWith('.jsonl')) {
      continue;
    }
    try {
      const stat = fs.statSync(path.join(harnessProjectDir, dirent.name));
      if (stat.mtimeMs > latest) {
        latest = stat.mtimeMs;
      }
    } catch {
      // Ignore unreadable file.
    }
  }
  return latest;
}

function probeFirstRecordCwd(filePath: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(8192);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead <= 0) return undefined;
    const head = buf.toString('utf8', 0, bytesRead);
    const lines = head.split(/\r?\n/);
    for (const line of lines) {
      for (const obj of parseJsonLineTolerant(line)) {
        if (typeof obj['cwd'] === 'string' && obj['cwd'].trim()) {
          return obj['cwd'];
        }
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
        // Ignore close error.
      }
    }
  }
}

export interface PrepareLegacyTranscriptsOptions {
  readonly argv?: readonly string[];
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly syncLimit?: number;
  readonly maxAutoMigrateBytes?: number;
  readonly syncBudgetMs?: number;
  readonly stderrWrite?: (msg: string) => void;
}

export interface PrepareLegacyTranscriptsSummary {
  readonly intent: MigrationIntent['kind'];
  readonly migratedCount: number;
  readonly skippedCount: number;
}

/**
 * Product-layer preheat hook executed in `packages/qwen/src/main.ts` before
 * `runCli()`. Stateless: uses target `<harnessProjectDir>/<sessionId>.jsonl`
 * existence to deduplicate and never modifies legacy `chats/` files.
 */
export function prepareLegacyTranscripts(
  options: PrepareLegacyTranscriptsOptions = {},
): PrepareLegacyTranscriptsSummary {
  const argv = options.argv ?? process.argv.slice(2);
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const syncLimit = options.syncLimit ?? DEFAULT_SYNC_MIGRATION_LIMIT;
  const maxAutoBytes =
    options.maxAutoMigrateBytes ?? DEFAULT_MAX_AUTO_MIGRATE_BYTES;
  const syncBudgetMs = options.syncBudgetMs ?? DEFAULT_SYNC_BUDGET_MS;
  const stderrWrite =
    options.stderrWrite ?? ((msg: string) => process.stderr.write(msg));

  const configHomeDir = alignAndResolveConfigHome(argv, env, options.homeDir);
  const intent = parseMigrationIntent(argv);

  if (intent.kind === 'skip-noninteractive') {
    return { intent: intent.kind, migratedCount: 0, skippedCount: 0 };
  }

  const dirs = resolveProjectTranscriptDirs(configHomeDir, cwd, platform);

  if (intent.kind === 'resume-id') {
    const srcPath = path.join(dirs.legacyChatsDir, `${intent.sessionId}.jsonl`);
    const dstPath = path.join(
      dirs.harnessProjectDir,
      `${intent.sessionId}.jsonl`,
    );
    if (fs.existsSync(dstPath) || !fs.existsSync(srcPath)) {
      return { intent: intent.kind, migratedCount: 0, skippedCount: 1 };
    }
    const stat = fs.statSync(srcPath);
    if (stat.size > maxAutoBytes) {
      const mb = (stat.size / (1024 * 1024)).toFixed(1);
      stderrWrite(`Migrating legacy session (${mb} MB)...\n`);
    }
    const res = materializeLegacySession({
      sessionId: intent.sessionId,
      srcPath,
      dstPath,
      legacyChatsDir: dirs.legacyChatsDir,
      legacySubagentsDir: dirs.legacySubagentsDir,
      harnessProjectDir: dirs.harnessProjectDir,
      fallbackCwd: cwd,
    });
    return {
      intent: intent.kind,
      migratedCount: res.status === 'migrated' ? 1 : 0,
      skippedCount: res.status === 'migrated' ? 0 : 1,
    };
  }

  const candidates = listLegacyCandidates(dirs.legacyChatsDir);
  if (candidates.length === 0) {
    return { intent: intent.kind, migratedCount: 0, skippedCount: 0 };
  }

  if (intent.kind === 'continue') {
    const latestHarnessMtime = getLatestHarnessMtimeMs(dirs.harnessProjectDir);
    for (const candidate of candidates) {
      if (candidate.mtimeMs <= latestHarnessMtime) {
        return { intent: intent.kind, migratedCount: 0, skippedCount: 1 };
      }
      const recordCwd = probeFirstRecordCwd(candidate.srcPath);
      if (!belongsToCurrentProject(recordCwd, cwd, platform)) {
        continue;
      }
      const dstPath = path.join(
        dirs.harnessProjectDir,
        `${candidate.sessionId}.jsonl`,
      );
      if (fs.existsSync(dstPath)) {
        return { intent: intent.kind, migratedCount: 0, skippedCount: 1 };
      }
      if (candidate.size > maxAutoBytes) {
        const mb = (candidate.size / (1024 * 1024)).toFixed(1);
        stderrWrite(`Migrating legacy session (${mb} MB)...\n`);
      }
      const res = materializeLegacySession({
        sessionId: candidate.sessionId,
        srcPath: candidate.srcPath,
        dstPath,
        legacyChatsDir: dirs.legacyChatsDir,
        legacySubagentsDir: dirs.legacySubagentsDir,
        harnessProjectDir: dirs.harnessProjectDir,
        fallbackCwd: cwd,
      });
      return {
        intent: intent.kind,
        migratedCount: res.status === 'migrated' ? 1 : 0,
        skippedCount: res.status === 'migrated' ? 0 : 1,
      };
    }
    return { intent: intent.kind, migratedCount: 0, skippedCount: 0 };
  }

  // Interactive startup: migrate up to `syncLimit` recent sessions within size & time guards.
  const t0 = performance.now();
  let migratedCount = 0;
  let skippedCount = 0;
  const slice = candidates.slice(0, syncLimit);

  for (const candidate of slice) {
    const dstPath = path.join(
      dirs.harnessProjectDir,
      `${candidate.sessionId}.jsonl`,
    );
    if (fs.existsSync(dstPath)) {
      skippedCount++;
      continue;
    }
    if (candidate.size > maxAutoBytes) {
      skippedCount++;
      continue;
    }
    if (migratedCount > 0 && performance.now() - t0 >= syncBudgetMs) {
      skippedCount++;
      continue;
    }
    const recordCwd = probeFirstRecordCwd(candidate.srcPath);
    if (!belongsToCurrentProject(recordCwd, cwd, platform)) {
      skippedCount++;
      continue;
    }
    try {
      const res = materializeLegacySession({
        sessionId: candidate.sessionId,
        srcPath: candidate.srcPath,
        dstPath,
        legacyChatsDir: dirs.legacyChatsDir,
        legacySubagentsDir: dirs.legacySubagentsDir,
        harnessProjectDir: dirs.harnessProjectDir,
        fallbackCwd: cwd,
      });
      if (res.status === 'migrated') {
        migratedCount++;
      } else {
        skippedCount++;
      }
    } catch {
      skippedCount++;
    }
  }

  return { intent: intent.kind, migratedCount, skippedCount };
}
