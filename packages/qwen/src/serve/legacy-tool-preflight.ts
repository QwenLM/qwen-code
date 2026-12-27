/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  getHomeEnvFallbackVarsFastPath,
  preResolveServeFastPathHomeEnvOverrides,
} from '@qwen-code/serve/fast-path-settings.js';
import { isLegacyFolderTrusted } from '../legacy-folder-trust.js';
import { isRecord } from '../legacy-settings-keys.js';
import { stripJsonc } from '../legacy-settings-migration.js';
import {
  LEGACY_TOOL_ENTRIES,
  LEGACY_TOOL_HOOK_EVENTS,
  LEGACY_TOOL_RULE_LISTS,
  describeLegacyToolName,
} from '../legacy-tool-names.js';
import { resolveLegacyAndHarnessConfigHomes } from '../legacy-transcript/legacy-paths.js';

const FATAL_CONFIG_EXIT_CODE = 52;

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
  try {
    return realpathSync(filePath);
  } catch {
    return filePath;
  }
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

// Fast superset check that avoids importing `@qwen-code/core` on the serve fast
// path unless a rule or hook matcher actually matches a 0.28 tool name.
function mayContainLegacyToolName(
  settings: Record<string | symbol, unknown>,
): boolean {
  for (const [section, key] of LEGACY_TOOL_RULE_LISTS) {
    const parent = settings[section];
    const rules = isRecord(parent) ? parent[key] : undefined;
    if (
      Array.isArray(rules) &&
      rules.some(
        (rule) => typeof rule === 'string' && describeLegacyToolName(rule),
      )
    ) {
      return true;
    }
  }

  const hooks = settings['hooks'];
  if (!isRecord(hooks)) return false;
  for (const event of LEGACY_TOOL_HOOK_EVENTS) {
    const entries = hooks[event];
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!isRecord(entry) || typeof entry['matcher'] !== 'string') continue;
      const matcher = entry['matcher'];
      let regex: RegExp;
      let whole: RegExp;
      try {
        regex = new RegExp(matcher);
        whole = new RegExp(`^(?:${matcher})$`);
      } catch {
        if (describeLegacyToolName(matcher)) return true;
        continue;
      }
      if (
        LEGACY_TOOL_ENTRIES.some(
          ([name, replacement]) =>
            whole.test(name) && (!replacement || !regex.test(replacement)),
        )
      ) {
        return true;
      }
    }
  }
  return false;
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

  collect('user', join(harnessConfigHomeDir, 'settings.json'));
  for (const workspaceDir of resolveWorkspaces(workspace)) {
    if (!isLegacyFolderTrusted(workspaceDir)) continue;
    const projectConfigDir = join(workspaceDir, projectConfigDirName);
    collect('project', join(projectConfigDir, 'settings.json'));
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
