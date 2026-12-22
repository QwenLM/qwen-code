/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as os from 'node:os';
import * as path from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  getHomeEnvFallbackPaths,
  preResolveHomeEnvOverrides,
} from '@qwen-code/settings/config/environment.js';
import { getOperatorSettingsPaths } from '@qwen-code/settings/config/execution-sandbox-settings.js';
import {
  loadSettings,
  type LoadedSettings,
} from '@qwen-code/settings/config/settings.js';
import {
  getSystemDefaultsPath,
  getSystemSettingsPath,
} from '@qwen-code/settings/config/storage-paths-lite.js';
import {
  realpathOr,
  setBoundedLru,
  statSig,
  touchLru,
} from '@qwen-code/serve/support/serve/stat-cache-utils.js';

const MAX_CACHE_ENTRIES = 32;
const ENV_PLACEHOLDER_RE = /\$(?:(\w+)|{([^}]+)})/g;

const HOSTED_LOAD_SETTINGS_OPTIONS = {
  skipLoadEnvironment: true,
  skipWorkspaceSettings: true,
  workspaceTrusted: false,
} as const;

interface HostedSettingsCacheEntry {
  readonly settings: LoadedSettings;
  readonly fingerprint: string;
  readonly envSnapshot: ReadonlyArray<readonly [string, string | undefined]>;
}

const cache = new Map<string, HostedSettingsCacheEntry>();

function isLoadedSettingsInstance(settings: LoadedSettings): boolean {
  return (
    settings !== null &&
    typeof settings === 'object' &&
    settings.constructor?.name === 'LoadedSettings' &&
    typeof settings.forScope === 'function' &&
    settings.system?.originalSettings !== undefined &&
    settings.systemDefaults?.originalSettings !== undefined &&
    settings.user?.originalSettings !== undefined
  );
}

function collectReferencedEnvVars(
  value: unknown,
  out: Set<string>,
  visited: WeakSet<object>,
): void {
  if (typeof value === 'string') {
    ENV_PLACEHOLDER_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = ENV_PLACEHOLDER_RE.exec(value)) !== null) {
      const name = match[1] || match[2];
      if (name) out.add(name);
    }
    return;
  }
  if (value === null || typeof value !== 'object') return;
  if (visited.has(value)) return;
  visited.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectReferencedEnvVars(item, out, visited);
    return;
  }
  for (const entry of Object.values(value)) {
    collectReferencedEnvVars(entry, out, visited);
  }
}

function buildEnvSnapshot(
  settings: LoadedSettings,
): ReadonlyArray<readonly [string, string | undefined]> {
  const names = new Set<string>();
  const visited = new WeakSet<object>();
  collectReferencedEnvVars(settings.system.originalSettings, names, visited);
  collectReferencedEnvVars(
    settings.systemDefaults.originalSettings,
    names,
    visited,
  );
  collectReferencedEnvVars(settings.user.originalSettings, names, visited);
  return Array.from(names, (name) => [name, process.env[name]] as const);
}

function envSnapshotMatches(
  snapshot: ReadonlyArray<readonly [string, string | undefined]>,
): boolean {
  for (const [name, value] of snapshot) {
    if (process.env[name] !== value) return false;
  }
  return true;
}

function computeHostedSettingsFingerprint(resolvedCwd: string): string | null {
  try {
    const homeDir = os.homedir();
    const paths = [
      ...new Set([
        getSystemSettingsPath(),
        getSystemDefaultsPath(),
        Storage.getGlobalSettingsPath(),
        path.join(homeDir, '.qwen', 'settings.json'),
        ...getHomeEnvFallbackPaths(),
        ...getOperatorSettingsPaths(),
      ]),
    ];
    return [
      process.env['QWEN_HOME'] ?? '',
      process.env['QWEN_RUNTIME_DIR'] ?? '',
      process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'] ?? '',
      process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'] ?? '',
      homeDir,
      realpathOr(homeDir),
      realpathOr(resolvedCwd),
      ...paths.map((p) => `${p}=${statSig(p)}`),
    ].join('\0');
  } catch {
    return null;
  }
}

/**
 * Stat- and env-validated cache for the untrusted, skip-workspace, skip-env
 * settings load used by Hosted Harness Turns.
 *
 * Avoids re-reading, parsing, migrating, cloning, and merging system/user
 * settings files on every Turn and across intra-Turn callers while reflecting
 * on-disk edits, `QWEN_HOME`/system-path switches, and changes to any
 * `${VAR}`/`$VAR` placeholder referenced in the loaded settings immediately.
 * Callers must treat the returned `LoadedSettings` as read-only.
 */
export function loadHostedSettings(cwd: string): LoadedSettings {
  if ('mock' in loadSettings) {
    return loadSettings(cwd, HOSTED_LOAD_SETTINGS_OPTIONS);
  }
  preResolveHomeEnvOverrides();
  const key = path.resolve(cwd);
  const preLoadFingerprint = computeHostedSettingsFingerprint(key);
  if (preLoadFingerprint !== null) {
    const entry = cache.get(key);
    if (
      entry &&
      entry.fingerprint === preLoadFingerprint &&
      envSnapshotMatches(entry.envSnapshot)
    ) {
      touchLru(cache, key, entry);
      return entry.settings;
    }
    if (entry) cache.delete(key);
  }

  const settings = loadSettings(cwd, HOSTED_LOAD_SETTINGS_OPTIONS);
  if (preLoadFingerprint !== null && isLoadedSettingsInstance(settings)) {
    setBoundedLru(
      cache,
      key,
      {
        settings,
        fingerprint: preLoadFingerprint,
        envSnapshot: buildEnvSnapshot(settings),
      },
      MAX_CACHE_ENTRIES,
    );
  }
  return settings;
}

export function clearHostedSettingsCacheForTesting(): void {
  cache.clear();
}
