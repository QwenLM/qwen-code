/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Live-session hook reload behind the daemon's hooks management writes.
 * Mirrors the TUI `/hooks` reload (re-read settings, replace the config's
 * hook maps, re-derive the project-hooks approval gate, reload the registry)
 * for every live config bound to the workspace root — the same scoping the
 * projectHooksApprove control uses, so a session/cd into a subdirectory does
 * not move the write's audience.
 */

import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { SettingScope, type LoadedSettings } from '../config/settings.js';
import { resolveHookSettingsForConfig } from '../config/hook-settings.js';
import {
  applyProjectHooksApproval,
  getProjectHooksForApproval,
  hashProjectHooks,
} from '../config/hook-approvals.js';
import { normalizeProjectRoot } from '../config/approval-project-root.js';
import { sessionWorkspaceRoot } from './workspace-settings.js';

// Config retains its startup subject. Snapshot the replacement's hash (including
// project env) at swap time; an empty replacement also supersedes startup.
const reloadedHashes = new WeakMap<Config, string | undefined>();

export function loadedProjectHooksHash(config: Config): string | undefined {
  if (reloadedHashes.has(config)) return reloadedHashes.get(config);
  const subject = config.getProjectHooksApprovalSubject();
  return subject && hashProjectHooks(subject);
}

export async function reloadHooks(
  settings: LoadedSettings,
  bootstrapConfig: Config,
  sessions: ReadonlyMap<string, { getConfig(): Config }>,
  cwd: string,
): Promise<Record<string, unknown>> {
  const root = normalizeProjectRoot(cwd);
  const configs = new Set(
    [
      bootstrapConfig,
      ...[...sessions.values()].map((s) => s.getConfig()),
    ].filter(
      (config) =>
        normalizeProjectRoot(sessionWorkspaceRoot(config)) === root &&
        (config === bootstrapConfig || Boolean(config.getHookSystem())),
    ),
  );
  if (configs.size === 0) {
    return { reloaded: false };
  }
  // Keep the startup settings paths and never run corruption recovery while
  // refreshing live sessions; a broken administrator file must not block the
  // user's own edit, so system scopes reload separately and best-effort.
  if (
    !settings.reloadScopesFromDiskAtomically([
      SettingScope.User,
      SettingScope.Workspace,
    ])
  ) {
    throw new Error(
      'Settings could not be read; the previous hooks are still active.',
    );
  }
  const systemReloaded = settings.reloadScopesFromDiskAtomically([
    SettingScope.System,
    SettingScope.SystemDefaults,
  ]);
  let allReloaded = systemReloaded;
  for (const config of configs) {
    const approval = getProjectHooksForApproval(settings);
    const hash = approval && hashProjectHooks(approval);
    config.setHooksFromSettings(
      resolveHookSettingsForConfig(
        structuredClone(settings.merged.hooks),
        {
          systemHooks: structuredClone(settings.getSystemHooks()),
          userHooks: structuredClone(settings.getUserHooks()),
          projectHooks: structuredClone(settings.getProjectHooks()),
        },
        config.getBareMode() || config.isSafeMode(),
        config.getTopTierMcpServers()?.['external-context'],
      ),
    );
    reloadedHashes.set(config, hash);
    // An edited project block has a new hash and no approval: re-derive the
    // gate so it stays pending until re-approved instead of running under
    // the previous block's decision.
    if (config.isProjectHooksApprovalGated()) {
      applyProjectHooksApproval(config, approval);
    }
    try {
      await config.getHookSystem()?.reload();
    } catch {
      allReloaded = false;
    }
  }
  return { reloaded: allReloaded };
}
