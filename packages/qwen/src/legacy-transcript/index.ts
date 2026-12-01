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
  belongsToCurrentProject,
  LEGACY_SESSION_FILE_PATTERN,
  resolveLegacyAndHarnessConfigHomes,
  resolveProjectTranscriptDirs,
} from './legacy-paths.js';
import { parseJsonLineTolerant } from './legacy-reader.js';
import type { LegacyTitleSidecar } from './types.js';

export const DEFAULT_SYNC_MIGRATION_LIMIT = 20;
export const DEFAULT_MAX_AUTO_MIGRATE_BYTES = 10 * 1024 * 1024; // 10 MiB
export const DEFAULT_SYNC_BUDGET_MS = 150;

const UUID_PATTERN = /^[0-9a-fA-F-]{32,36}$/;

/** Known flags that consume the following argv token as their value. */
const VALUE_TAKING_FLAGS = new Set([
  '-m',
  '--model',
  '-p',
  '--prompt',
  '-i',
  '--prompt-interactive',
  '-r',
  '--resume',
  '--config-dir',
  '--output-format',
  '--input-format',
  '--approval-mode',
  '--permission-mode',
  '--auth-type',
  '--openai-api-key',
  '--openai-base-url',
  '--include-directories',
  '--allowed-tools',
  '--allowed-mcp-server-names',
  '--extensions',
  '--session-id',
  '--worktree',
  '-w',
]);

/** Non-chat subcommands that should never trigger interactive session migration. */
const NON_CHAT_SUBCOMMANDS = new Set([
  'mcp',
  'serve',
  'channel',
  'auth',
  'config',
  'plugins',
  'plugin',
  'agents',
  'hooks',
  'skills',
  'extensions',
  'extension',
  'migrate',
  'update',
  'doctor',
  'insights',
  'daemon',
  'worker',
]);

export type MigrationIntent =
  | { readonly kind: 'resume-id'; readonly sessionId: string }
  | { readonly kind: 'resume-title'; readonly query: string }
  | { readonly kind: 'continue' }
  | { readonly kind: 'skip-noninteractive' }
  | { readonly kind: 'interactive' };

export function parseMigrationIntent(
  argv: readonly string[],
  options: { readonly stdinIsTTY?: boolean } = {},
): MigrationIntent {
  let resumeValue: string | undefined;
  let hasContinue = false;
  let hasPromptInteractive = false;
  let isExplicitNonInteractive = false;
  let hasPositionalQuery = false;
  let afterDoubleDash = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true;
      continue;
    }

    if (afterDoubleDash) {
      hasPositionalQuery = true;
      continue;
    }

    if (
      arg === '--version' ||
      arg === '-v' ||
      arg === '--help' ||
      arg === '-h'
    ) {
      return { kind: 'skip-noninteractive' };
    }

    if (arg === '--resume' || arg === '-r') {
      const next = argv[i + 1];
      if (next && next !== '--' && !next.startsWith('--')) {
        resumeValue = next;
        i++;
      }
      continue;
    }
    if (arg.startsWith('--resume=')) {
      resumeValue = arg.slice('--resume='.length);
      continue;
    }
    if (arg === '--continue' || arg === '-c') {
      hasContinue = true;
      continue;
    }
    if (
      arg === '-i' ||
      arg === '--prompt-interactive' ||
      arg.startsWith('--prompt-interactive=')
    ) {
      hasPromptInteractive = true;
      if (arg === '-i' || arg === '--prompt-interactive') {
        const next = argv[i + 1];
        if (next && !next.startsWith('-')) i++;
      }
      continue;
    }
    if (
      arg === '-p' ||
      arg === '--prompt' ||
      arg.startsWith('--prompt=') ||
      arg === '--output-format' ||
      arg.startsWith('--output-format=')
    ) {
      isExplicitNonInteractive = true;
      if (arg === '-p' || arg === '--prompt' || arg === '--output-format') {
        const next = argv[i + 1];
        if (next && !next.startsWith('-')) i++;
      }
      continue;
    }

    if (VALUE_TAKING_FLAGS.has(arg)) {
      const next = argv[i + 1];
      if (next && next !== '--' && !next.startsWith('--')) {
        i++;
      }
      continue;
    }

    if (arg.startsWith('-')) {
      continue;
    }

    // First non-flag token: non-chat subcommand or positional one-shot prompt.
    if (!hasPositionalQuery && NON_CHAT_SUBCOMMANDS.has(arg)) {
      return { kind: 'skip-noninteractive' };
    }
    hasPositionalQuery = true;
  }

  if (resumeValue) {
    if (UUID_PATTERN.test(resumeValue)) {
      return { kind: 'resume-id', sessionId: resumeValue };
    }
    return { kind: 'resume-title', query: resumeValue };
  }
  if (hasContinue) {
    return { kind: 'continue' };
  }
  if (isExplicitNonInteractive) {
    return { kind: 'skip-noninteractive' };
  }
  if (hasPromptInteractive) {
    return { kind: 'interactive' };
  }
  const stdinIsTTY = options.stdinIsTTY ?? true;
  if (hasPositionalQuery || !stdinIsTTY) {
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

type CwdProbeResult =
  | { readonly kind: 'cwd'; readonly cwd: string }
  | { readonly kind: 'missing' }
  | { readonly kind: 'unreadable' };

/**
 * Reads forward until at least one complete JSONL line is available (up to
 * `maxProbeBytes`). Returns:
 * - `{ kind: 'cwd', cwd }` when a record with `cwd` is found
 * - `{ kind: 'missing' }` when complete record(s) were parsed and none had `cwd`
 * - `{ kind: 'unreadable' }` when the first line exceeds `maxProbeBytes` or
 *   cannot be parsed (callers treat this as fail-closed so colliding buckets
 *   never leak foreign sessions).
 */
export function probeFirstRecordCwd(
  filePath: string,
  maxProbeBytes: number = DEFAULT_MAX_AUTO_MIGRATE_BYTES,
): CwdProbeResult {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const chunkSize = 8192;
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let sawNewline = false;

    while (totalBytes < maxProbeBytes) {
      const toRead = Math.min(chunkSize, maxProbeBytes - totalBytes);
      const buf = Buffer.allocUnsafe(toRead);
      const bytesRead = fs.readSync(fd, buf, 0, toRead, totalBytes);
      if (bytesRead <= 0) {
        // Reached EOF: entire file is in `chunks`.
        sawNewline = true;
        break;
      }
      const slice = buf.subarray(0, bytesRead);
      chunks.push(slice);
      totalBytes += bytesRead;
      if (slice.includes(0x0a)) {
        sawNewline = true;
        break;
      }
    }

    if (!sawNewline || totalBytes === 0) {
      return { kind: 'unreadable' };
    }

    const head = Buffer.concat(chunks).toString('utf8');
    const lines = head.split(/\r?\n/);
    let parsedAnyRecord = false;
    for (const line of lines) {
      if (!line.trim()) continue;
      const objs = parseJsonLineTolerant(line);
      for (const obj of objs) {
        parsedAnyRecord = true;
        if (typeof obj['cwd'] === 'string' && obj['cwd'].trim()) {
          return { kind: 'cwd', cwd: obj['cwd'] };
        }
      }
      if (parsedAnyRecord) {
        break;
      }
    }
    return parsedAnyRecord ? { kind: 'missing' } : { kind: 'unreadable' };
  } catch {
    return { kind: 'unreadable' };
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

function candidateBelongsToProject(
  candidate: LegacyFileCandidate,
  cwd: string,
  platform: NodeJS.Platform,
  maxProbeBytes: number,
): boolean {
  const probe = probeFirstRecordCwd(candidate.srcPath, maxProbeBytes);
  if (probe.kind === 'unreadable') {
    return false;
  }
  if (probe.kind === 'missing') {
    return true;
  }
  return belongsToCurrentProject(probe.cwd, cwd, platform);
}

function readLegacyCandidateTitle(
  candidate: LegacyFileCandidate,
  chatsDir: string,
): string | undefined {
  // Fast path: check `.title.json` sidecar first.
  const sidecarPath = path.join(chatsDir, `${candidate.sessionId}.title.json`);
  try {
    if (fs.existsSync(sidecarPath)) {
      const parsed = JSON.parse(
        fs.readFileSync(sidecarPath, 'utf8'),
      ) as LegacyTitleSidecar;
      if (typeof parsed.displayName === 'string' && parsed.displayName.trim()) {
        return parsed.displayName.trim();
      }
    }
  } catch {
    // Fall back to tail scan.
  }

  // Fallback: read last 64 KiB of transcript for `custom_title` record.
  let fd: number | undefined;
  try {
    fd = fs.openSync(candidate.srcPath, 'r');
    const tailSize = Math.min(65536, candidate.size);
    if (tailSize <= 0) return undefined;
    const buf = Buffer.allocUnsafe(tailSize);
    const bytesRead = fs.readSync(
      fd,
      buf,
      0,
      tailSize,
      candidate.size - tailSize,
    );
    const text = buf.toString('utf8', 0, bytesRead);
    const lines = text.split(/\r?\n/);
    let found: string | undefined;
    for (const line of lines) {
      if (!line.includes('"custom_title"')) continue;
      for (const obj of parseJsonLineTolerant(line)) {
        if (obj['type'] === 'system' && obj['subtype'] === 'custom_title') {
          const payload = obj['systemPayload'];
          if (
            typeof payload === 'object' &&
            payload !== null &&
            typeof (payload as Record<string, unknown>)['customTitle'] ===
              'string'
          ) {
            const title = (
              (payload as Record<string, unknown>)['customTitle'] as string
            ).trim();
            if (title) found = title;
          }
        }
      }
    }
    return found;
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
  readonly stdinIsTTY?: boolean;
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
  const stdinIsTTY = options.stdinIsTTY ?? Boolean(process.stdin.isTTY);
  const syncLimit = options.syncLimit ?? DEFAULT_SYNC_MIGRATION_LIMIT;
  const maxAutoBytes =
    options.maxAutoMigrateBytes ?? DEFAULT_MAX_AUTO_MIGRATE_BYTES;
  const syncBudgetMs = options.syncBudgetMs ?? DEFAULT_SYNC_BUDGET_MS;
  const stderrWrite =
    options.stderrWrite ?? ((msg: string) => process.stderr.write(msg));

  const { legacyRuntimeDir, harnessConfigHomeDir } =
    resolveLegacyAndHarnessConfigHomes(argv, env, options.homeDir, cwd);
  const intent = parseMigrationIntent(argv, { stdinIsTTY });

  if (intent.kind === 'skip-noninteractive') {
    return { intent: intent.kind, migratedCount: 0, skippedCount: 0 };
  }

  const dirs = resolveProjectTranscriptDirs(
    legacyRuntimeDir,
    cwd,
    platform,
    harnessConfigHomeDir,
  );

  if (intent.kind === 'resume-id') {
    const srcPath = path.join(dirs.legacyChatsDir, `${intent.sessionId}.jsonl`);
    const dstPath = path.join(
      dirs.harnessProjectDir,
      `${intent.sessionId}.jsonl`,
    );
    if (!fs.existsSync(srcPath)) {
      return { intent: intent.kind, migratedCount: 0, skippedCount: 1 };
    }
    const stat = fs.statSync(srcPath);
    if (!fs.existsSync(dstPath) && stat.size > maxAutoBytes) {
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

  if (intent.kind === 'resume-title') {
    const queryLower = intent.query.trim().toLowerCase();
    for (const candidate of candidates) {
      if (
        !candidateBelongsToProject(
          candidate,
          cwd,
          platform,
          Math.max(maxAutoBytes, DEFAULT_MAX_AUTO_MIGRATE_BYTES),
        )
      ) {
        continue;
      }
      const title = readLegacyCandidateTitle(candidate, dirs.legacyChatsDir);
      if (!title || title.toLowerCase() !== queryLower) {
        continue;
      }
      const dstPath = path.join(
        dirs.harnessProjectDir,
        `${candidate.sessionId}.jsonl`,
      );
      if (!fs.existsSync(dstPath) && candidate.size > maxAutoBytes) {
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

  if (intent.kind === 'continue') {
    const latestHarnessMtime = getLatestHarnessMtimeMs(dirs.harnessProjectDir);
    for (const candidate of candidates) {
      if (candidate.mtimeMs <= latestHarnessMtime) {
        return { intent: intent.kind, migratedCount: 0, skippedCount: 1 };
      }
      if (
        !candidateBelongsToProject(
          candidate,
          cwd,
          platform,
          Math.max(maxAutoBytes, DEFAULT_MAX_AUTO_MIGRATE_BYTES),
        )
      ) {
        continue;
      }
      const dstPath = path.join(
        dirs.harnessProjectDir,
        `${candidate.sessionId}.jsonl`,
      );
      if (!fs.existsSync(dstPath) && candidate.size > maxAutoBytes) {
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

  // Interactive startup: filter to current project BEFORE applying `syncLimit`
  // so foreign sessions in a colliding bucket cannot starve own sessions.
  const t0 = performance.now();
  let migratedCount = 0;
  let skippedCount = 0;
  let consideredOwnCount = 0;

  for (const candidate of candidates) {
    if (consideredOwnCount >= syncLimit) {
      break;
    }
    if (candidate.size > maxAutoBytes) {
      skippedCount++;
      continue;
    }
    if (!candidateBelongsToProject(candidate, cwd, platform, maxAutoBytes)) {
      skippedCount++;
      continue;
    }
    consideredOwnCount++;

    const dstPath = path.join(
      dirs.harnessProjectDir,
      `${candidate.sessionId}.jsonl`,
    );
    if (migratedCount > 0 && performance.now() - t0 >= syncBudgetMs) {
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
