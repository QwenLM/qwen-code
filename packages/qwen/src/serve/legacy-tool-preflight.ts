/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import {
  getHomeEnvFallbackVarsFastPath,
  preResolveServeFastPathHomeEnvOverrides,
} from '@qwen-code/serve/fast-path-settings.js';
import { isLegacyFolderTrusted } from '../legacy-folder-trust.js';
import { isRecord } from '../legacy-settings-keys.js';
import { stripJsonc } from '../legacy-settings-migration.js';
import { findLegacyToolNamesInSettingsWithBuiltins } from '../legacy-tool-names.js';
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

/**
 * Fails fast before `qwen serve` binds or preheats an ACP child when user or
 * trusted startup workspace settings name a 0.28 tool. The spawned `qwen --acp`
 * child enforces the same check via `QwenSettingsService` and exits 52 during
 * `initialize`, which would otherwise leave `qwen serve` stuck in a broken
 * preheat loop.
 */
export async function assertNoLegacyToolNamesForServe(
  workspace: string | readonly string[] | undefined,
): Promise<void> {
  preResolveServeFastPathHomeEnvOverrides();
  // Build a cloned env that includes home .env fallbacks (such as
  // QWEN_CONFIG_DIR) without mutating process.env for the daemon itself.
  const homeEnv = getHomeEnvFallbackVarsFastPath();
  const effectiveEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...homeEnv,
  };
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
  // project settings path aliases the user settings path skips project/local.
  const effectiveHomeDir = effectiveEnv['QWEN_CLI_HOME']?.trim() || homedir();
  const homeKey = canonicalPathKey(effectiveHomeDir);
  const userSettingsPath = join(harnessConfigHomeDir, 'settings.json');
  const userSettingsKey = canonicalPathKey(userSettingsPath);

  const seen = new Set<string>();
  const layers: CandidateLayer[] = [];
  const collect = (kind: 'user' | 'project' | 'local', filePath: string) => {
    const resolvedPath = resolve(filePath);
    const key = canonicalPathKey(resolvedPath);
    if (seen.has(key)) return;
    seen.add(key);
    const settings = readSettingsObject(resolvedPath);
    if (!settings || !mayContainLegacyToolName(settings)) return;
    layers.push({ label: `${kind} settings (${resolvedPath})`, settings });
  };

  collect('user', userSettingsPath);
  for (const workspaceDir of resolveWorkspaces(workspace)) {
    if (!isLegacyFolderTrusted(workspaceDir)) continue;
    const projectConfigDir = join(workspaceDir, projectConfigDirName);
    const projectSettingsPath = join(projectConfigDir, 'settings.json');
    if (
      canonicalPathKey(workspaceDir) === homeKey ||
      canonicalPathKey(projectSettingsPath) === userSettingsKey
    ) {
      continue;
    }
    collect('project', projectSettingsPath);
    collect('local', join(projectConfigDir, 'settings.local.json'));
  }

  if (layers.length === 0) return;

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
