/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, normalize, resolve } from 'node:path';
import {
  loadServeFastPathSettings,
  preResolveServeFastPathHomeEnvOverrides,
  type ServeFastPathSettings,
} from '@qwen-code/serve/fast-path-settings.js';
import {
  DEFAULT_EXCLUDED_ENV_VARS,
  isHardcodedProjectEnvExclusion,
  isLoaderEnvKey,
  isPrivateProvenanceEnvKey,
} from '@qwen-code/settings/config/shared-env-keys.js';
import { getGlobalQwenDirLite } from '@qwen-code/settings/config/storage-paths-lite.js';
import { parse as parseEnvFile } from 'dotenv';
import {
  isLegacyFolderTrusted,
  resolveLegacyFolderTrust,
} from '../legacy-folder-trust.js';
import { isRecord } from '../legacy-settings-keys.js';
import { stripJsonc } from '../legacy-settings-migration.js';
import {
  findBareNarrowedDenyRules,
  findLegacyToolNamesInAgentMarkdown,
  findLegacyToolNamesInSettingsWithBuiltins,
} from '../legacy-tool-names.js';
import { resolveLegacyAndHarnessConfigHomes } from '../legacy-transcript/legacy-paths.js';

const FATAL_CONFIG_EXIT_CODE = 52;

// Strict subset of ALL_BUILTIN_TOOL_NAMES (pinned by unit tests): avoids
// importing `@qwen-code/core` on the serve fast path while clearing catch-all
// matchers like `.*` and preserving the superset guarantee for removed tools.
export const FAST_GATE_BUILTIN_TOOL_NAMES = ['Bash'] as const;

interface CandidateLayer {
  readonly label: string;
  readonly settings: Record<string | symbol, unknown>;
}

function readSettingsObject(
  filePath: string,
): Record<string | symbol, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(
      stripJsonc(readFileSync(filePath, 'utf8')),
    );
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function canonicalPathKey(filePath: string): string {
  const resolved = resolve(filePath);
  let real = resolved;
  try {
    real = realpathSync(resolved);
  } catch {
    try {
      real = join(realpathSync(dirname(resolved)), basename(resolved));
    } catch {
      real = resolved;
    }
  }
  return process.platform === 'win32' || process.platform === 'darwin'
    ? real.toLowerCase()
    : real;
}

// Mirrors `pathKey()` in `packages/harness/resource/src/settings/settingsService.ts`
// (string comparison without resolving symlinks, lowercased on Windows).
function settingsPathKey(filePath: string): string {
  const resolved = resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function sanitizeConfigDirName(raw: string | undefined): string | undefined {
  if (
    !raw ||
    raw !== raw.trim() ||
    raw.includes('/') ||
    raw.includes('\\') ||
    raw === '.' ||
    raw === '..'
  ) {
    return undefined;
  }
  return raw;
}

/**
 * Core-free superset check over one settings object. Returns true whenever
 * `findLegacyToolNamesInSettings(settings)` would report any problem.
 */
export function mayContainLegacyToolName(settings: unknown): boolean {
  return (
    findLegacyToolNamesInSettingsWithBuiltins(
      settings,
      FAST_GATE_BUILTIN_TOOL_NAMES,
    ).length > 0
  );
}

function resolveWorkspaces(
  workspace: string | readonly string[] | undefined,
): string[] {
  if (Array.isArray(workspace) && workspace.length > 0) {
    return workspace.map((dir) => resolve(dir));
  }
  if (typeof workspace === 'string' && workspace.length > 0) {
    return [resolve(workspace)];
  }
  return [process.cwd()];
}

function readFastPathSettingsBestEffort(
  primaryWorkspace: string,
): ServeFastPathSettings {
  try {
    return loadServeFastPathSettings(primaryWorkspace, {
      onWorkspaceSettingsError: () => {},
    });
  } catch {
    return {};
  }
}

// Builds the effective environment the daemon's `bootstrapServeFastPathEnvironment`
// produces for its ACP child (ancestor + home `.env` files, then `settings.env`),
// without mutating `process.env` or triggering loader-rejection side effects.
function readDaemonEffectiveEnv(primaryWorkspace: string): NodeJS.ProcessEnv {
  const effectiveEnv: NodeJS.ProcessEnv = { ...process.env };
  const fastPathSettings = readFastPathSettingsBestEffort(primaryWorkspace);
  const osHome = homedir();
  const globalQwenDir = getGlobalQwenDirLite(effectiveEnv);
  const legacyQwenDir = normalize(join(osHome, '.qwen'));
  const hasCustomConfigDir = normalize(globalQwenDir) !== legacyQwenDir;
  const userLevelPaths = new Set([
    normalize(join(osHome, '.env')),
    normalize(join(globalQwenDir, '.env')),
    normalize(join(osHome, '.qwen', '.env')),
  ]);

  let realStartDir = resolve(primaryWorkspace);
  try {
    realStartDir = realpathSync(realStartDir);
  } catch {
    // Match findEnvFilesFastPath: fall back to resolved path when unavailable.
  }
  const workspaceIsTrusted = isLegacyFolderTrusted(realStartDir, effectiveEnv);

  const envFilePaths: string[] = [];
  const seen = new Set<string>();
  const canUseEnvFile = (filePath: string): boolean => {
    const normalized = normalize(filePath);
    if (userLevelPaths.has(normalized)) return true;
    if (!workspaceIsTrusted) return false;
    const dirPath = dirname(normalized);
    const dirWorkspace =
      basename(dirPath) === '.qwen' ? dirname(dirPath) : dirPath;
    if (dirWorkspace === realStartDir) return true;
    return resolveLegacyFolderTrust(dirWorkspace, effectiveEnv) !== false;
  };
  const push = (filePath: string): boolean => {
    const normalized = normalize(filePath);
    if (
      !seen.has(normalized) &&
      existsSync(filePath) &&
      canUseEnvFile(filePath)
    ) {
      seen.add(normalized);
      envFilePaths.push(filePath);
      return true;
    }
    return false;
  };
  const pushHomeCandidates = (): void => {
    push(join(globalQwenDir, '.env'));
    if (hasCustomConfigDir) {
      push(join(legacyQwenDir, '.env'));
    }
    push(join(osHome, '.env'));
  };

  let currentDir = realStartDir;
  let visitedHomeDir = false;
  for (;;) {
    if (currentDir === osHome) {
      visitedHomeDir = true;
      pushHomeCandidates();
      break;
    }
    if (
      push(join(currentDir, '.qwen', '.env')) ||
      push(join(currentDir, '.env'))
    ) {
      pushHomeCandidates();
      break;
    }
    const parentDir = dirname(currentDir);
    if (parentDir === currentDir || !parentDir) {
      if (!visitedHomeDir) pushHomeCandidates();
      break;
    }
    currentDir = parentDir;
  }

  const excludedVars =
    fastPathSettings.advanced?.excludedEnvVars ?? DEFAULT_EXCLUDED_ENV_VARS;
  for (const envFilePath of envFilePaths) {
    try {
      const parsed = parseEnvFile(readFileSync(envFilePath, 'utf8'));
      const normalized = normalize(envFilePath);
      const isHomeScoped = userLevelPaths.has(normalized);
      const isQwenScoped =
        isHomeScoped || basename(dirname(normalized)) === '.qwen';
      for (const [key, value] of Object.entries(parsed)) {
        if (isLoaderEnvKey(key) || isPrivateProvenanceEnvKey(key)) continue;
        if (!isHomeScoped && isHardcodedProjectEnvExclusion(key)) continue;
        if (!isQwenScoped && excludedVars.includes(key)) continue;
        if (effectiveEnv[key] === undefined) {
          effectiveEnv[key] = value;
        }
      }
    } catch {
      // Match daemon dotenv quiet-mode behavior on unreadable .env files.
    }
  }

  if (fastPathSettings.env) {
    for (const [key, value] of Object.entries(fastPathSettings.env)) {
      if (isHardcodedProjectEnvExclusion(key) || isLoaderEnvKey(key)) continue;
      if (effectiveEnv[key] === undefined && typeof value === 'string') {
        effectiveEnv[key] = value;
      }
    }
  }

  return effectiveEnv;
}

export interface ServePreflightOptions {
  readonly writeWarning?: (line: string) => void;
}

function collectAgentDirectoryWarnings(
  scopeLabel: string,
  agentsDir: string,
  seenDirs: Set<string>,
  warnings: string[],
): void {
  const dirKey = canonicalPathKey(agentsDir);
  if (seenDirs.has(dirKey)) return;
  seenDirs.add(dirKey);
  let entries;
  try {
    entries = readdirSync(agentsDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    // Mirrors `loadAgentsFromDirectory`: `_`-prefixed entries and symlinks are
    // never loaded, while subdirectories are scanned recursively.
    if (entry.name.startsWith('_')) continue;
    const entryPath = join(agentsDir, entry.name);
    if (entry.isDirectory()) {
      collectAgentDirectoryWarnings(scopeLabel, entryPath, seenDirs, warnings);
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    let content: string;
    try {
      content = readFileSync(entryPath, 'utf8');
    } catch {
      continue;
    }
    for (const problem of findLegacyToolNamesInAgentMarkdown(content)) {
      warnings.push(`  ${scopeLabel} agent (${entryPath}): ${problem}`);
    }
  }
}

function collectLegacyTomlCommandWarnings(
  scopeLabel: string,
  commandsDir: string,
  seenDirs: Set<string>,
  warnings: string[],
): void {
  const dirKey = canonicalPathKey(commandsDir);
  if (seenDirs.has(dirKey)) return;
  seenDirs.add(dirKey);
  let entries;
  try {
    entries = readdirSync(commandsDir, { withFileTypes: true });
  } catch {
    return;
  }
  const mdStems = new Set(
    entries
      .filter(
        (entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.md'),
      )
      .map((entry) => entry.name.slice(0, -3).toLowerCase()),
  );
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const entryPath = join(commandsDir, entry.name);
    if (entry.isDirectory()) {
      collectLegacyTomlCommandWarnings(
        scopeLabel,
        entryPath,
        seenDirs,
        warnings,
      );
      continue;
    }
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.toml')) {
      continue;
    }
    const stem = entry.name.slice(0, -5).toLowerCase();
    if (mdStems.has(stem)) continue;
    warnings.push(
      `  ${scopeLabel} command (${entryPath}): \`.toml\` custom commands are not loaded in 1.x; convert it to a Markdown \`.md\` command file instead.`,
    );
  }
}

/**
 * Fails fast before `qwen serve` binds or preheats an ACP child when user or
 * trusted startup workspace settings name a 0.28 tool. The spawned `qwen --acp`
 * child enforces the same check via `QwenSettingsService` and exits 52 during
 * `initialize`, which would otherwise leave `qwen serve` stuck in a broken
 * preheat loop.
 *
 * Also emits non-fatal startup notices for 0.28 tool names in agent files,
 * bare `Edit`/`Read` deny rules whose category scope narrowed in 1.x (#18442),
 * and `.toml` custom commands that are not loaded in 1.x (#23243).
 */
export async function assertNoLegacyToolNamesForServe(
  workspace: string | readonly string[] | undefined,
  options?: ServePreflightOptions,
): Promise<void> {
  preResolveServeFastPathHomeEnvOverrides();
  const workspaces = resolveWorkspaces(workspace);
  const effectiveEnv = readDaemonEffectiveEnv(workspaces[0]!);
  const sanitizedDirName = sanitizeConfigDirName(
    effectiveEnv['QWEN_CONFIG_DIR_NAME'],
  );
  if (sanitizedDirName === undefined) {
    delete effectiveEnv['QWEN_CONFIG_DIR_NAME'];
  }
  const { harnessConfigHomeDir } = resolveLegacyAndHarnessConfigHomes(
    [],
    effectiveEnv,
  );
  const projectConfigDirName = sanitizedDirName ?? '.qwen';
  // Match SettingsService.resolve() (`skipProject`): HOME is not a project
  // (following QWEN_CLI_HOME as core's homedir() does), and a workspace whose
  // project settings path string-matches the user settings path skips both
  // project and local layers.
  const effectiveHomeDir = effectiveEnv['QWEN_CLI_HOME']?.trim() || homedir();
  const homeKey = canonicalPathKey(effectiveHomeDir);
  const userSettingsPath = join(harnessConfigHomeDir, 'settings.json');
  const userSettingsPathKey = settingsPathKey(userSettingsPath);

  const seen = new Set<string>();
  const seenAgentDirs = new Set<string>();
  const seenCommandDirs = new Set<string>();
  const layers: CandidateLayer[] = [];
  const startupNotices: string[] = [];
  const collect = (kind: 'user' | 'project' | 'local', filePath: string) => {
    const resolvedPath = resolve(filePath);
    const key = canonicalPathKey(resolvedPath);
    if (seen.has(key)) return;
    seen.add(key);
    const settings = readSettingsObject(resolvedPath);
    if (!settings) return;
    const label = `${kind} settings (${resolvedPath})`;
    for (const notice of findBareNarrowedDenyRules(settings)) {
      startupNotices.push(`  ${label}: ${notice}`);
    }
    if (mayContainLegacyToolName(settings)) {
      layers.push({ label, settings });
    }
  };

  collect('user', userSettingsPath);
  collectAgentDirectoryWarnings(
    'user',
    join(harnessConfigHomeDir, 'agents'),
    seenAgentDirs,
    startupNotices,
  );
  collectLegacyTomlCommandWarnings(
    'user',
    join(harnessConfigHomeDir, 'commands'),
    seenCommandDirs,
    startupNotices,
  );
  for (const workspaceDir of workspaces) {
    if (!isLegacyFolderTrusted(workspaceDir, effectiveEnv)) continue;
    const projectConfigDir = join(workspaceDir, projectConfigDirName);
    const projectSettingsPath = join(projectConfigDir, 'settings.json');
    if (
      canonicalPathKey(workspaceDir) === homeKey ||
      settingsPathKey(projectSettingsPath) === userSettingsPathKey
    ) {
      continue;
    }
    collect('project', projectSettingsPath);
    collect('local', join(projectConfigDir, 'settings.local.json'));
    collectAgentDirectoryWarnings(
      'project',
      join(projectConfigDir, 'agents'),
      seenAgentDirs,
      startupNotices,
    );
    collectLegacyTomlCommandWarnings(
      'project',
      join(projectConfigDir, 'commands'),
      seenCommandDirs,
      startupNotices,
    );
  }

  if (layers.length > 0) {
    const { labelLegacyToolNames, legacyToolNamesMessage } = await import(
      '../legacy-tool-settings.js'
    );
    const message = legacyToolNamesMessage(
      layers.flatMap(({ label, settings }) =>
        labelLegacyToolNames(label, settings),
      ),
    );
    if (message) {
      throw Object.assign(
        new Error(
          `${message}\nPlease fix the configuration file(s) and try again.`,
        ),
        { exitCode: FATAL_CONFIG_EXIT_CODE },
      );
    }
  }

  if (startupNotices.length > 0) {
    const writeWarning =
      options?.writeWarning ??
      ((line: string) => process.stderr.write(`${line}\n`));
    writeWarning(
      ['Migration notice for 1.x configuration:', ...startupNotices].join('\n'),
    );
  }
}
