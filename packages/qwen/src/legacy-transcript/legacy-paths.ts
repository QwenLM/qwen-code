/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const MAX_HARNESS_SANITIZED_LENGTH = 200;

/** Matches legacy UUID-like session JSONL filenames (`32-36` hex/hyphen chars). */
export const LEGACY_SESSION_FILE_PATTERN = /^[0-9a-fA-F-]{32,36}\.jsonl$/;

/**
 * Reads `--config-dir <dir>` or `--config-dir=<dir>` from CLI argv without
 * invoking a full argument parser.
 */
export function extractConfigDirArg(
  argv: readonly string[],
): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      break;
    }
    if (arg === '--config-dir') {
      const next = argv[i + 1];
      return next && !next.startsWith('-') ? next : undefined;
    }
    if (arg.startsWith('--config-dir=')) {
      const value = arg.slice('--config-dir='.length);
      return value || undefined;
    }
  }
  return undefined;
}

/**
 * Resolves the effective config home directory and aligns `QWEN_HOME` /
 * `QWEN_RUNTIME_DIR` into `QWEN_CONFIG_DIR` when Harness has no explicit
 * `--config-dir` or `QWEN_CONFIG_DIR` set.
 */
export function alignAndResolveConfigHome(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  const argDir = extractConfigDirArg(argv);
  if (argDir) {
    return path.resolve(argDir).normalize('NFC');
  }

  const harnessEnv = env['QWEN_CONFIG_DIR']?.trim();
  if (harnessEnv) {
    return path.resolve(harnessEnv).normalize('NFC');
  }

  const legacyEnv = env['QWEN_RUNTIME_DIR']?.trim() || env['QWEN_HOME']?.trim();
  if (legacyEnv) {
    const resolved = path.resolve(legacyEnv).normalize('NFC');
    env['QWEN_CONFIG_DIR'] = resolved;
    return resolved;
  }

  const base = homeDir || os.tmpdir();
  return path.resolve(path.join(base, '.qwen')).normalize('NFC');
}

/**
 * Legacy `packages/core/src/utils/paths.ts` `sanitizeCwd()`:
 * - Lowercases on Windows
 * - Replaces every non-alphanumeric character with `-`
 * - Does not truncate
 */
export function sanitizeLegacyCwd(
  cwd: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const normalized = platform === 'win32' ? cwd.toLowerCase() : cwd;
  return normalized.replace(/[^a-zA-Z0-9]/g, '-');
}

function djb2Hash(input: string): number {
  let hash = 5381;
  for (let i = 0; i < input.length; i++) {
    hash = ((hash * 33) ^ input.charCodeAt(i)) | 0;
  }
  return hash;
}

/**
 * Harness `packages/harness/core/src/utils/sanitizePath.ts` `sanitizePath()`:
 * - Preserves case on all platforms
 * - Replaces every non-alphanumeric character with `-`
 * - Truncates to 200 chars + `-${abs(djb2).toString(36)}` when over 200 chars
 */
export function sanitizeHarnessPath(name: string): string {
  const sanitized = name.replace(/[^a-zA-Z0-9]/g, '-');
  if (sanitized.length <= MAX_HARNESS_SANITIZED_LENGTH) {
    return sanitized;
  }
  const suffix = Math.abs(djb2Hash(name)).toString(36);
  return `${sanitized.slice(0, MAX_HARNESS_SANITIZED_LENGTH)}-${suffix}`;
}

/**
 * Legacy `getProjectHash(cwd)`: SHA-256 of normalized path (lowercased on win32).
 */
export function getProjectHash(
  cwd: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const normalized =
    platform === 'win32'
      ? path.win32.normalize(cwd).toLowerCase()
      : path.posix.normalize(cwd).normalize('NFC');
  return createHash('sha256').update(normalized).digest('hex');
}

function tryRealpath(targetPath: string): string {
  try {
    return fs.realpathSync(targetPath).normalize('NFC');
  } catch {
    return path.resolve(targetPath).normalize('NFC');
  }
}

/**
 * Checks whether a Legacy transcript record's `cwd` belongs to `currentCwd`,
 * disambiguating hash collisions when different paths sanitize to the same
 * directory name (e.g. `foo-bar` vs `foo_bar`).
 */
export function belongsToCurrentProject(
  recordCwd: string | undefined,
  currentCwd: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!recordCwd || !recordCwd.trim()) {
    // Very old transcripts without cwd: allow migration rather than dropping.
    return true;
  }
  if (
    getProjectHash(recordCwd, platform) === getProjectHash(currentCwd, platform)
  ) {
    return true;
  }
  const realRecord = tryRealpath(recordCwd);
  const realCurrent = tryRealpath(currentCwd);
  return (
    getProjectHash(realRecord, platform) ===
    getProjectHash(realCurrent, platform)
  );
}

/** Rejects Windows UNC / device paths before persisting `worktree-state`. */
export function isSafeAbsolutePath(candidate: unknown): candidate is string {
  if (typeof candidate !== 'string' || candidate.length === 0) {
    return false;
  }
  if (candidate.startsWith('\\\\') || candidate.startsWith('//')) {
    return false;
  }
  return path.isAbsolute(candidate);
}

export function resolveProjectTranscriptDirs(
  configHomeDir: string,
  cwd: string,
  platform: NodeJS.Platform = process.platform,
): {
  readonly legacyProjectDir: string;
  readonly legacyChatsDir: string;
  readonly legacySubagentsDir: string;
  readonly harnessProjectDir: string;
} {
  const projectsRoot = path.join(configHomeDir, 'projects');
  const legacyProjectDir = path.join(
    projectsRoot,
    sanitizeLegacyCwd(cwd, platform),
  );
  const harnessProjectDir = path.join(projectsRoot, sanitizeHarnessPath(cwd));
  return {
    legacyProjectDir,
    legacyChatsDir: path.join(legacyProjectDir, 'chats'),
    legacySubagentsDir: path.join(legacyProjectDir, 'subagents'),
    harnessProjectDir,
  };
}
