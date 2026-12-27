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

/** Local WSL2 distro mounts (`\\wsl$\...`, `\\wsl.localhost\...`). */
const WSL_MOUNT_RE = /^[\\/]{2}wsl(?:\$|\.localhost)[\\/]/i;
/** Extended-length UNC: a remote share wearing a local device prefix. */
const DEVICE_UNC_RE = /^[\\/]{2}[?.][\\/]unc[\\/](.+)$/i;
/** Extended-length local drive: `\\?\C:\...`. */
const DEVICE_DRIVE_RE = /^[\\/]{2}[?.][\\/]([A-Za-z]:(?:[\\/].*)?)$/;
/** Local volume by GUID: `\\?\Volume{...}\...`. */
const DEVICE_VOLUME_RE = /^[\\/]{2}[?.][\\/]volume\{[^}]*\}(?:[\\/]|$)/i;
/** Any remaining DOS device namespace, e.g. `\\.\COM1`, `\\?\GLOBALROOT\...`. */
const DEVICE_ANY_RE = /^[\\/]{2}[?.][\\/]/;
/** NT object-manager prefix `\??\`, which also bypasses Win32 normalization. */
const NT_OBJECT_RE = /^[\\/]\?\?[\\/]/;
/** Any double-separator prefix (UNC / WebDAV). */
const DOUBLE_SEP_RE = /^[\\/]{2}/;
/** POSIX autofs `/net/<host>` mount triggers DNS + NFS lookup on fs touch. */
const AUTOMOUNT_RE = /^[\\/]net[\\/]([^\\/]+)(?:[\\/]|$)/;

/**
 * Mirrors `packages/harness/core/src/utils/pathShape.ts` `isFsTouchUnsafePath`
 * verbatim across all 7 prefix branches: returns true if touching this path via
 * `realpathSync`/`statSync`/`existsSync`/`path.resolve` could trigger an
 * SMB/NTLM handshake, DOS/NT device access, or autofs lookup.
 */
export function isFsTouchUnsafePath(candidate: string): boolean {
  if (!candidate) return true;
  if (NT_OBJECT_RE.test(candidate)) {
    return true;
  }
  if (DEVICE_UNC_RE.test(candidate)) {
    return true;
  }
  if (
    DEVICE_DRIVE_RE.test(candidate) ||
    DEVICE_VOLUME_RE.test(candidate) ||
    WSL_MOUNT_RE.test(candidate)
  ) {
    return false;
  }
  if (DEVICE_ANY_RE.test(candidate)) {
    return true;
  }
  if (DOUBLE_SEP_RE.test(candidate)) {
    return true;
  }
  if (AUTOMOUNT_RE.test(candidate)) {
    return true;
  }
  return false;
}

/**
 * Expands a leading `~`, `~/...`, or `~\...` against `homeDir`, matching
 * legacy `Storage.resolvePath()` (`packages/core/src/config/storage.ts:71-90`).
 */
export function expandTilde(
  rawPath: string,
  homeDir: string = os.homedir(),
): string {
  const trimmed = rawPath.trim();
  const base = homeDir || os.tmpdir();
  if (trimmed === '~') {
    return base;
  }
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(base, trimmed.slice(2));
  }
  return trimmed;
}

/**
 * Reads `--config-dir <dir>` or `--config-dir=<dir>` from CLI argv.
 * Matches `packages/harness/cli/src/config/configDirFlag.ts`: rejects only
 * empty values, `--`, and `--`-prefixed flags (single-dash names like
 * `-cfgdir` are valid directory names).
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
      return next && next !== '--' && !next.startsWith('--') ? next : undefined;
    }
    if (arg.startsWith('--config-dir=')) {
      const value = arg.slice('--config-dir='.length);
      return value && value !== '--' && !value.startsWith('--')
        ? value
        : undefined;
    }
  }
  return undefined;
}

const EARLY_CWD_FLAGS = new Set(['-w', '--cwd', '--workspace']);

/**
 * Mirrors `eagerParseCwdFlag` in `packages/harness/cli/src/qwen.tsx`:
 * extracts `-w` / `--cwd` / `--workspace` from argv, falling back to
 * `QWEN_WORKING_DIR`.
 */
export function extractCwdOverride(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') break;

    const eqIndex = arg.indexOf('=');
    const flagName = eqIndex >= 0 ? arg.slice(0, eqIndex) : arg;
    if (!EARLY_CWD_FLAGS.has(flagName)) {
      continue;
    }

    if (eqIndex >= 0) {
      const value = arg.slice(eqIndex + 1);
      return value || undefined;
    }

    const next = argv[i + 1];
    if (!next || next.startsWith('-')) {
      return undefined;
    }
    return next;
  }

  const fromEnv = env['QWEN_WORKING_DIR']?.trim();
  return fromEnv || undefined;
}

/**
 * Resolves the effective working directory matching Harness startup's
 * `chdirOrExit` (`process.chdir(cwd); process.cwd()`).
 */
export function resolveEffectiveCwd(
  baseCwd: string,
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): string {
  const override = extractCwdOverride(argv, env);
  if (!override || isFsTouchUnsafePath(override)) {
    return baseCwd;
  }
  const resolved = path.resolve(baseCwd, override);
  if (isFsTouchUnsafePath(resolved)) {
    return baseCwd;
  }
  try {
    return fs.realpathSync(resolved).normalize('NFC');
  } catch {
    return resolved.normalize('NFC');
  }
}

function stripUtf8Bom(content: string): string {
  return content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
}

function stripJsonComments(content: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  let i = 0;
  while (i < content.length) {
    const ch = content[i];
    const next = content[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < content.length && content[i] !== '\n' && content[i] !== '\r') {
        i++;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (
        i < content.length &&
        !(content[i] === '*' && content[i + 1] === '/')
      ) {
        i++;
      }
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function expandEnvVars(value: string, env: NodeJS.ProcessEnv): string {
  return value.replace(
    /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g,
    (match, braced: string | undefined, bare: string | undefined) => {
      const name = braced ?? bare;
      if (!name) return match;
      const replacement = env[name];
      return replacement !== undefined ? replacement : match;
    },
  );
}

/**
 * Reads `advanced.runtimeOutputDir` from the global legacy `settings.json`
 * (never from untrusted workspace `<cwd>/.qwen/settings.json`), supporting
 * UTF-8 BOM, JSONC comments, and `$VAR`/`${VAR}` expansion, and rejecting
 * fs-touch-unsafe paths.
 */
function readLegacyRuntimeOutputDirFromSettings(
  legacyGlobalDir: string,
  cwd: string | undefined,
  homeDir: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const settingsPath = path.join(legacyGlobalDir, 'settings.json');
  try {
    if (!fs.existsSync(settingsPath)) return undefined;
    const raw = fs.readFileSync(settingsPath, 'utf8');
    const parsed: unknown = JSON.parse(stripJsonComments(stripUtf8Bom(raw)));
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    const advanced = (parsed as Record<string, unknown>)['advanced'];
    if (typeof advanced !== 'object' || advanced === null) return undefined;
    const runtimeOutputDir = (advanced as Record<string, unknown>)[
      'runtimeOutputDir'
    ];
    if (typeof runtimeOutputDir === 'string' && runtimeOutputDir.trim()) {
      const envExpanded = expandEnvVars(runtimeOutputDir.trim(), env);
      if (isFsTouchUnsafePath(envExpanded)) {
        return undefined;
      }
      const tildeExpanded = expandTilde(envExpanded, homeDir);
      if (isFsTouchUnsafePath(tildeExpanded)) {
        return undefined;
      }
      const resolved = path
        .resolve(cwd ?? legacyGlobalDir, tildeExpanded)
        .normalize('NFC');
      if (isFsTouchUnsafePath(resolved)) {
        return undefined;
      }
      return resolved;
    }
  } catch {
    // Ignore unreadable or malformed settings files.
  }
  return undefined;
}

export interface ResolvedConfigHomes {
  /** Source root where legacy `projects/<key>/chats/` lives. */
  readonly legacyRuntimeDir: string;
  /** Destination root where Harness `projects/<key>/` lives. */
  readonly harnessConfigHomeDir: string;
}

/**
 * Independently resolves the Legacy source root and the Harness destination
 * root, matching both engines' real precedence rules:
 * - Legacy source: `QWEN_RUNTIME_DIR` > global `settings.advanced.runtimeOutputDir` >
 *   `QWEN_HOME` > `<homeDir>/.qwen` (with `~` expansion)
 * - Harness dest: `--config-dir` > `QWEN_CONFIG_DIR` >
 *   `(QWEN_CLI_HOME || homeDir) / (QWEN_CONFIG_DIR_NAME || '.qwen')`
 *   (no `~` expansion, matching Harness `getConfigHomeDir()`)
 *
 * When Harness has no explicit config home (`--config-dir`, `QWEN_CONFIG_DIR`,
 * `QWEN_CLI_HOME`, `QWEN_CONFIG_DIR_NAME`) and `QWEN_HOME` is set, aligns
 * `QWEN_HOME` (tilde-expanded) into `env.QWEN_CONFIG_DIR`. `QWEN_RUNTIME_DIR`
 * is kept strictly as a migration source and never overrides `QWEN_CONFIG_DIR`.
 */
export function resolveLegacyAndHarnessConfigHomes(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
  cwd?: string,
): ResolvedConfigHomes {
  const effectiveHome = homeDir || os.tmpdir();

  // 1. Legacy source root (supports `~` expansion matching legacy Storage.resolvePath)
  const legacyHomeEnv = env['QWEN_HOME']?.trim();
  const legacyGlobalDir = legacyHomeEnv
    ? path.resolve(expandTilde(legacyHomeEnv, effectiveHome)).normalize('NFC')
    : path.resolve(path.join(effectiveHome, '.qwen')).normalize('NFC');

  const legacyRuntimeEnv = env['QWEN_RUNTIME_DIR']?.trim();
  const legacyRuntimeDir = legacyRuntimeEnv
    ? path
        .resolve(expandTilde(legacyRuntimeEnv, effectiveHome))
        .normalize('NFC')
    : (readLegacyRuntimeOutputDirFromSettings(
        legacyGlobalDir,
        cwd,
        effectiveHome,
        env,
      ) ?? legacyGlobalDir);

  // 2. Harness destination root (NO tilde expansion, matching Harness paths.ts)
  const argDir = extractConfigDirArg(argv);
  if (argDir) {
    return {
      legacyRuntimeDir,
      harnessConfigHomeDir: path.resolve(argDir).normalize('NFC'),
    };
  }

  const harnessEnv = env['QWEN_CONFIG_DIR']?.trim();
  if (harnessEnv) {
    return {
      legacyRuntimeDir,
      harnessConfigHomeDir: path.resolve(harnessEnv).normalize('NFC'),
    };
  }

  const cliHomeEnv = env['QWEN_CLI_HOME']?.trim();
  const configDirNameEnv = env['QWEN_CONFIG_DIR_NAME']?.trim();
  if (cliHomeEnv || configDirNameEnv) {
    const cliBase = cliHomeEnv || effectiveHome;
    const dirName = configDirNameEnv || '.qwen';
    return {
      legacyRuntimeDir,
      harnessConfigHomeDir: path.join(cliBase, dirName).normalize('NFC'),
    };
  }

  // No Harness-specific override: align legacy config root `QWEN_HOME` only
  // (never `QWEN_RUNTIME_DIR`, which is runtime-output-only).
  if (legacyHomeEnv) {
    env['QWEN_CONFIG_DIR'] = legacyGlobalDir;
    return {
      legacyRuntimeDir,
      harnessConfigHomeDir: legacyGlobalDir,
    };
  }

  const defaultHarnessDir = path.join(effectiveHome, '.qwen').normalize('NFC');
  return {
    legacyRuntimeDir,
    harnessConfigHomeDir: defaultHarnessDir,
  };
}

/**
 * Convenience wrapper returning the resolved Harness config home directory.
 */
export function alignAndResolveConfigHome(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
  cwd?: string,
): string {
  return resolveLegacyAndHarnessConfigHomes(argv, env, homeDir, cwd)
    .harnessConfigHomeDir;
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

function tryRealpath(
  targetPath: string,
  realpathFn: (p: string) => string = (p) => fs.realpathSync(p),
): string | undefined {
  if (isFsTouchUnsafePath(targetPath)) {
    return undefined;
  }
  try {
    return realpathFn(targetPath).normalize('NFC');
  } catch {
    return path.resolve(targetPath).normalize('NFC');
  }
}

/**
 * Checks whether a Legacy transcript record's `cwd` belongs to `currentCwd`,
 * disambiguating hash collisions when different paths sanitize to the same
 * directory name (e.g. `foo-bar` vs `foo_bar`).
 *
 * Rejects network / UNC / autofs paths *before* any `fs.realpathSync` call.
 */
export function belongsToCurrentProject(
  recordCwd: string | undefined,
  currentCwd: string,
  platform: NodeJS.Platform = process.platform,
  realpathFn?: (p: string) => string,
): boolean {
  if (!recordCwd || !recordCwd.trim()) {
    // Very old transcripts without cwd: allow migration rather than dropping.
    return true;
  }
  if (isFsTouchUnsafePath(recordCwd) || isFsTouchUnsafePath(currentCwd)) {
    return false;
  }
  if (
    getProjectHash(recordCwd, platform) === getProjectHash(currentCwd, platform)
  ) {
    return true;
  }
  const realRecord = tryRealpath(recordCwd, realpathFn);
  const realCurrent = tryRealpath(currentCwd, realpathFn);
  if (!realRecord || !realCurrent) {
    return false;
  }
  return (
    getProjectHash(realRecord, platform) ===
    getProjectHash(realCurrent, platform)
  );
}

/** Rejects relative, UNC, device, and POSIX `/net/<host>` automount paths. */
export function isSafeAbsolutePath(candidate: unknown): candidate is string {
  if (typeof candidate !== 'string' || candidate.length === 0) {
    return false;
  }
  if (isFsTouchUnsafePath(candidate)) {
    return false;
  }
  return path.isAbsolute(candidate);
}

export function resolveProjectTranscriptDirs(
  legacyRuntimeDir: string,
  cwd: string,
  platform: NodeJS.Platform = process.platform,
  harnessConfigHomeDir: string = legacyRuntimeDir,
): {
  readonly legacyProjectDir: string;
  readonly legacyChatsDir: string;
  readonly legacySubagentsDir: string;
  readonly harnessProjectDir: string;
} {
  const legacyProjectDir = path.join(
    legacyRuntimeDir,
    'projects',
    sanitizeLegacyCwd(cwd, platform),
  );
  const harnessProjectDir = path.join(
    harnessConfigHomeDir,
    'projects',
    sanitizeHarnessPath(cwd),
  );
  return {
    legacyProjectDir,
    legacyChatsDir: path.join(legacyProjectDir, 'chats'),
    legacySubagentsDir: path.join(legacyProjectDir, 'subagents'),
    harnessProjectDir,
  };
}
