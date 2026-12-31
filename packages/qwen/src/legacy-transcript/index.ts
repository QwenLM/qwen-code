/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  listMergedSessions,
  probeFirstRecordCwd,
  type MergedSessionCatalogItem,
} from './legacy-catalog.js';
import {
  materializeLegacySession,
  type ResolveLegacyModelId,
} from './legacy-converter.js';
import {
  belongsToCurrentProject,
  LEGACY_SESSION_FILE_PATTERN,
  resolveEffectiveCwd,
  resolveLegacyAndHarnessConfigHomes,
  resolveProjectTranscriptDirs,
  sanitizeLegacyCwd,
} from './legacy-paths.js';
import { isManagedSessionFile } from './legacy-reader.js';
import type { LegacyApprovalMode } from './types.js';

export const DEFAULT_LARGE_SESSION_NOTICE_BYTES = 10 * 1024 * 1024; // 10 MiB

const UUID_PATTERN = /^[0-9a-fA-F-]{32,36}$/;

/**
 * Harness root flags that consume the next argv token as their value.
 * Legacy 0.28 flags (e.g. `--approval-mode`, `--auth-type`, `--include-directories`)
 * are already translated or dropped by `translateLegacyArgv` before this runs.
 */
const VALUE_TAKING_FLAGS = new Set([
  '-m',
  '--model',
  '-p',
  '--prompt',
  '-i',
  '--prompt-interactive',
  '-w',
  '--cwd',
  '--workspace',
  '--worktree',
  '-n',
  '--name',
  '--agent',
  '--settings',
  '--system-prompt',
  '--append-system-prompt',
  '--add-dir',
  '--mcp-config',
  '-f',
  '--max-turns',
  '-o',
  '--config-dir',
  '--output-format',
  '--input-format',
  '--permission-mode',
  '--allowed-tools',
  '--allowed-mcp-server-names',
  '-e',
  '--extensions',
  '--session-id',
]);

export type MigrationIntent =
  | { readonly kind: 'resume-id'; readonly sessionId: string }
  | { readonly kind: 'resume-title'; readonly query: string }
  | { readonly kind: 'continue' }
  | { readonly kind: 'none' };

/**
 * Only explicit CLI resume/continue flags trigger startup migration.
 * Normal interactive startups do ZERO conversion — legacy sessions are
 * discovered read-only in the custom `/resume` browser and converted on demand
 * only when the user selects one.
 */
export function parseMigrationIntent(argv: readonly string[]): MigrationIntent {
  let resumeValue: string | undefined;
  let hasContinue = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      break;
    }
    if (
      arg === '--version' ||
      arg === '-v' ||
      arg === '--help' ||
      arg === '-h'
    ) {
      return { kind: 'none' };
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
    if (VALUE_TAKING_FLAGS.has(arg)) {
      const next = argv[i + 1];
      if (next && next !== '--' && !next.startsWith('--')) {
        i++;
      }
    }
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
  return { kind: 'none' };
}

function getLatestHarnessMtimeMs(
  harnessProjectDir: string,
  cwd: string,
  platform: NodeJS.Platform,
): number {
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
    const filePath = path.join(harnessProjectDir, dirent.name);
    try {
      const stat = fs.statSync(filePath);
      if (stat.mtimeMs <= latest) {
        continue;
      }
      const probe = probeFirstRecordCwd(filePath);
      if (probe.kind === 'unreadable') {
        continue;
      }
      if (
        probe.kind === 'cwd' &&
        !belongsToCurrentProject(probe.cwd, cwd, platform)
      ) {
        continue;
      }
      latest = stat.mtimeMs;
    } catch {
      // Ignore unreadable file.
    }
  }
  return latest;
}

function materializeWithNotice(params: {
  sessionId: string;
  srcPath: string;
  dstPath: string;
  size: number;
  legacyChatsDir: string;
  legacySubagentsDir: string;
  harnessProjectDir: string;
  fallbackCwd: string;
  noticeBytes: number;
  stderrWrite: (msg: string) => void;
}) {
  if (!fs.existsSync(params.dstPath) && params.size > params.noticeBytes) {
    const mb = (params.size / (1024 * 1024)).toFixed(1);
    params.stderrWrite(`Migrating legacy session (${mb} MB)...\n`);
  }
  return materializeLegacySession({
    sessionId: params.sessionId,
    srcPath: params.srcPath,
    dstPath: params.dstPath,
    legacyChatsDir: params.legacyChatsDir,
    legacySubagentsDir: params.legacySubagentsDir,
    harnessProjectDir: params.harnessProjectDir,
    fallbackCwd: params.fallbackCwd,
  });
}

export interface PrepareLegacyTranscriptsOptions {
  readonly argv?: readonly string[];
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly largeSessionNoticeBytes?: number;
  readonly stderrWrite?: (msg: string) => void;
}

export interface PrepareLegacyTranscriptsSummary {
  readonly intent: MigrationIntent['kind'];
  readonly migratedCount: number;
  readonly skippedCount: number;
  readonly resolvedSessionId?: string;
}

/**
 * On-demand single-session materialization by UUID or title, shared between
 * CLI `--resume <target>` and in-TUI `/resume <target>`.
 */
export function materializeLegacySessionByTarget(
  target: string,
  options: PrepareLegacyTranscriptsOptions = {},
): {
  readonly sessionId?: string;
  readonly migrated: boolean;
} {
  const trimmed = target.trim();
  if (!trimmed) {
    return { migrated: false };
  }

  const argv = options.argv ?? process.argv.slice(2);
  const env = options.env ?? process.env;
  // Callers like in-TUI `/resume <target>` run after Harness has already
  // executed `chdirOrExit`, so do not re-apply relative `--cwd` flags when an
  // explicit post-chdir `cwd` is supplied.
  const cwd = options.cwd ?? resolveEffectiveCwd(process.cwd(), argv, env);
  const platform = options.platform ?? process.platform;
  const noticeBytes =
    options.largeSessionNoticeBytes ?? DEFAULT_LARGE_SESSION_NOTICE_BYTES;
  const stderrWrite =
    options.stderrWrite ?? ((msg: string) => process.stderr.write(msg));

  const { legacyRuntimeDir, harnessConfigHomeDir } =
    resolveLegacyAndHarnessConfigHomes(argv, env, options.homeDir, cwd);
  const dirs = resolveProjectTranscriptDirs(
    legacyRuntimeDir,
    cwd,
    platform,
    harnessConfigHomeDir,
  );

  // Fast path: exact UUID match
  if (UUID_PATTERN.test(trimmed)) {
    const srcPath = path.join(dirs.legacyChatsDir, `${trimmed}.jsonl`);
    const dstPath = path.join(dirs.harnessProjectDir, `${trimmed}.jsonl`);
    if (!fs.existsSync(srcPath)) {
      return {
        sessionId: fs.existsSync(dstPath) ? trimmed : undefined,
        migrated: false,
      };
    }
    const stat = fs.statSync(srcPath);
    const res = materializeWithNotice({
      sessionId: trimmed,
      srcPath,
      dstPath,
      size: stat.size,
      legacyChatsDir: dirs.legacyChatsDir,
      legacySubagentsDir: dirs.legacySubagentsDir,
      harnessProjectDir: dirs.harnessProjectDir,
      fallbackCwd: cwd,
      noticeBytes,
      stderrWrite,
    });
    return {
      sessionId: trimmed,
      migrated: res.status === 'migrated',
    };
  }

  // Title or prefix match via read-only merged catalog
  const catalog = listMergedSessions({
    argv,
    cwd,
    env,
    homeDir: options.homeDir,
    platform,
  });
  const queryLower = trimmed.toLowerCase();
  const match =
    catalog.find((item) => item.displayName.toLowerCase() === queryLower) ??
    catalog.find((item) => item.sessionId.toLowerCase().startsWith(queryLower));

  if (!match) {
    return { migrated: false };
  }
  if (match.source === 'harness') {
    return { sessionId: match.sessionId, migrated: false };
  }

  const res = materializeWithNotice({
    sessionId: match.sessionId,
    srcPath: match.srcPath,
    dstPath: match.dstPath,
    size: match.size,
    legacyChatsDir: match.legacyChatsDir,
    legacySubagentsDir: match.legacySubagentsDir,
    harnessProjectDir: match.harnessProjectDir,
    fallbackCwd: cwd,
    noticeBytes,
    stderrWrite,
  });
  return {
    sessionId: match.sessionId,
    migrated: res.status === 'migrated',
  };
}

interface LegacySessionLookupOptions {
  readonly cwd: string;
  readonly argv?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
}

function findLegacySessionForProject(
  sessionId: string,
  options: LegacySessionLookupOptions,
) {
  if (!UUID_PATTERN.test(sessionId)) return undefined;
  const { cwd, env = process.env } = options;
  const { legacyRuntimeDir, harnessConfigHomeDir } =
    resolveLegacyAndHarnessConfigHomes(
      options.argv ?? process.argv.slice(2),
      env,
      options.homeDir,
      cwd,
    );
  const dirs = resolveProjectTranscriptDirs(
    legacyRuntimeDir,
    cwd,
    process.platform,
    harnessConfigHomeDir,
  );
  const srcPath = path.join(dirs.legacyChatsDir, `${sessionId}.jsonl`);
  const dstPath = path.join(dirs.harnessProjectDir, `${sessionId}.jsonl`);
  const importRecordPath = `${dstPath}.legacy-imported`;
  if (fs.existsSync(srcPath)) {
    // `foo-bar` and `foo_bar` share a directory. Another name means a worktree
    // or a moved project, which 0.x keeps here on purpose.
    const probe = probeFirstRecordCwd(srcPath);
    if (
      probe.kind === 'cwd' &&
      sanitizeLegacyCwd(probe.cwd) === sanitizeLegacyCwd(cwd) &&
      !belongsToCurrentProject(probe.cwd, cwd)
    ) {
      return undefined;
    }
  } else if (!fs.existsSync(importRecordPath) || !fs.existsSync(dstPath)) {
    return undefined;
  }
  return {
    dirs,
    srcPath,
    dstPath,
    legacyRuntimeDir,
    harnessConfigHomeDir,
    importRecordPath,
  };
}

function writeLegacyImportRecord(importRecordPath: string): void {
  if (fs.existsSync(importRecordPath)) return;
  try {
    fs.writeFileSync(importRecordPath, '', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (
      !(error instanceof Error && 'code' in error && error.code === 'EEXIST')
    ) {
      throw error;
    }
  }
}

export function rememberLegacyImportBeforeDelete(
  sessionId: string,
  cwd: string,
): void {
  const session = findLegacySessionForProject(sessionId, { cwd });
  if (session && fs.existsSync(session.dstPath)) {
    writeLegacyImportRecord(session.importRecordPath);
  }
}

/**
 * Converts one 0.x session of `cwd` for an ACP client that restores it by id.
 * Does nothing when the session is already converted, or is not a 0.x one.
 */
export function materializeLegacySessionById(
  sessionId: string,
  options: LegacySessionLookupOptions & {
    readonly requireSharedTranscriptRoot?: boolean;
    readonly resolveModelId?: ResolveLegacyModelId;
    readonly assertTrustedWorkspace?: (cwd: string) => void;
  },
): {
  readonly status:
    | 'migrated'
    | 'already-imported'
    | 'none'
    | 'managed'
    | 'separate-storage';
  readonly approvalMode?: LegacyApprovalMode;
} {
  const session = findLegacySessionForProject(sessionId, options);
  if (!session) return { status: 'none' };
  const {
    dirs,
    srcPath,
    dstPath,
    legacyRuntimeDir,
    harnessConfigHomeDir,
    importRecordPath,
  } = session;
  const alreadyConverted = fs.existsSync(dstPath);
  if (!alreadyConverted && isManagedSessionFile(srcPath)) {
    return { status: 'managed' };
  }
  // The daemon reads and deletes both formats under its runtime root.
  if (
    options.requireSharedTranscriptRoot &&
    !belongsToCurrentProject(legacyRuntimeDir, harnessConfigHomeDir)
  ) {
    return { status: alreadyConverted ? 'none' : 'separate-storage' };
  }
  const result = materializeLegacySession({
    sessionId,
    srcPath,
    dstPath,
    legacyChatsDir: dirs.legacyChatsDir,
    legacySubagentsDir: dirs.legacySubagentsDir,
    harnessProjectDir: dirs.harnessProjectDir,
    fallbackCwd: options.cwd,
    resolveModelId: options.resolveModelId,
    importRecordPath,
    assertTrustedWorkspace: options.assertTrustedWorkspace,
  });
  if (result.status === 'migrated' || result.status === 'skipped-exists') {
    writeLegacyImportRecord(importRecordPath);
  }
  if (result.status === 'skipped-exists') return { status: 'already-imported' };
  return result.status === 'migrated'
    ? { status: 'migrated', approvalMode: result.approvalMode }
    : { status: 'none' };
}

/**
 * Materializes one catalog item on demand when selected in the custom `/resume`
 * browser dialog.
 */
export function materializeCatalogItem(
  item: MergedSessionCatalogItem,
  fallbackCwd: string,
): boolean {
  if (item.source === 'harness') {
    return false;
  }
  const res = materializeLegacySession({
    sessionId: item.sessionId,
    srcPath: item.srcPath,
    dstPath: item.dstPath,
    legacyChatsDir: item.legacyChatsDir,
    legacySubagentsDir: item.legacySubagentsDir,
    harnessProjectDir: item.harnessProjectDir,
    fallbackCwd,
  });
  return res.status === 'migrated' || res.status === 'skipped-exists';
}

/**
 * Lightweight startup hook executed in `packages/qwen/src/main.ts` before
 * `runCli()`:
 * 1. Aligns `QWEN_HOME` / `QWEN_RUNTIME_DIR` to `QWEN_CONFIG_DIR` when unset.
 * 2. Converts ONLY the single target session when `--resume <id|title>` or
 *    `--continue` is explicitly passed.
 * 3. Does ZERO conversion on normal interactive or headless startups.
 */
export function prepareLegacyTranscripts(
  options: PrepareLegacyTranscriptsOptions = {},
): PrepareLegacyTranscriptsSummary {
  const argv = options.argv ?? process.argv.slice(2);
  const env = options.env ?? process.env;
  const cwd = resolveEffectiveCwd(options.cwd ?? process.cwd(), argv, env);
  const platform = options.platform ?? process.platform;
  const noticeBytes =
    options.largeSessionNoticeBytes ?? DEFAULT_LARGE_SESSION_NOTICE_BYTES;
  const stderrWrite =
    options.stderrWrite ?? ((msg: string) => process.stderr.write(msg));

  const { legacyRuntimeDir, harnessConfigHomeDir } =
    resolveLegacyAndHarnessConfigHomes(argv, env, options.homeDir, cwd);
  const intent = parseMigrationIntent(argv);

  if (intent.kind === 'none') {
    return { intent: 'none', migratedCount: 0, skippedCount: 0 };
  }

  if (intent.kind === 'resume-id') {
    const res = materializeLegacySessionByTarget(intent.sessionId, {
      ...options,
      cwd,
    });
    return {
      intent: 'resume-id',
      migratedCount: res.migrated ? 1 : 0,
      skippedCount: res.migrated ? 0 : 1,
      resolvedSessionId: res.sessionId,
    };
  }

  if (intent.kind === 'resume-title') {
    const res = materializeLegacySessionByTarget(intent.query, {
      ...options,
      cwd,
    });
    return {
      intent: 'resume-title',
      migratedCount: res.migrated ? 1 : 0,
      skippedCount: res.migrated ? 0 : 1,
      resolvedSessionId: res.sessionId,
    };
  }

  // `--continue`: migrate ONLY the single newest own-project legacy session
  // if newer than the newest own-project Harness session.
  const dirs = resolveProjectTranscriptDirs(
    legacyRuntimeDir,
    cwd,
    platform,
    harnessConfigHomeDir,
  );
  if (!fs.existsSync(dirs.legacyChatsDir)) {
    return { intent: 'continue', migratedCount: 0, skippedCount: 0 };
  }

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirs.legacyChatsDir, { withFileTypes: true });
  } catch {
    return { intent: 'continue', migratedCount: 0, skippedCount: 0 };
  }

  const candidates: Array<{
    sessionId: string;
    srcPath: string;
    size: number;
    mtimeMs: number;
  }> = [];
  for (const dirent of entries) {
    if (!dirent.isFile() || !LEGACY_SESSION_FILE_PATTERN.test(dirent.name)) {
      continue;
    }
    const srcPath = path.join(dirs.legacyChatsDir, dirent.name);
    try {
      const stat = fs.statSync(srcPath);
      candidates.push({
        sessionId: dirent.name.slice(0, -'.jsonl'.length),
        srcPath,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      });
    } catch {
      // Ignore unreadable file.
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const latestHarnessMtime = getLatestHarnessMtimeMs(
    dirs.harnessProjectDir,
    cwd,
    platform,
  );
  for (const candidate of candidates) {
    if (isManagedSessionFile(candidate.srcPath)) {
      continue;
    }
    const probe = probeFirstRecordCwd(candidate.srcPath);
    if (probe.kind === 'unreadable') continue;
    if (
      probe.kind === 'cwd' &&
      !belongsToCurrentProject(probe.cwd, cwd, platform)
    ) {
      continue;
    }
    if (candidate.mtimeMs <= latestHarnessMtime) {
      return { intent: 'continue', migratedCount: 0, skippedCount: 1 };
    }
    const dstPath = path.join(
      dirs.harnessProjectDir,
      `${candidate.sessionId}.jsonl`,
    );
    const res = materializeWithNotice({
      sessionId: candidate.sessionId,
      srcPath: candidate.srcPath,
      dstPath,
      size: candidate.size,
      legacyChatsDir: dirs.legacyChatsDir,
      legacySubagentsDir: dirs.legacySubagentsDir,
      harnessProjectDir: dirs.harnessProjectDir,
      fallbackCwd: cwd,
      noticeBytes,
      stderrWrite,
    });
    return {
      intent: 'continue',
      migratedCount: res.status === 'migrated' ? 1 : 0,
      skippedCount: res.status === 'migrated' ? 0 : 1,
      resolvedSessionId: candidate.sessionId,
    };
  }

  return { intent: 'continue', migratedCount: 0, skippedCount: 0 };
}

export {
  listMergedSessions,
  filterMergedSessions,
  probeFirstRecordCwd,
  type MergedSessionCatalogItem,
} from './legacy-catalog.js';
