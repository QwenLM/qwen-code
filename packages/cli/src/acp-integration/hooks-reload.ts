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
  getProjectHooksApprovalState,
  getProjectHooksForApproval,
  hashProjectHooks,
} from '../config/hook-approvals.js';
import { normalizeProjectRoot } from '../config/approval-project-root.js';
import { sessionWorkspaceRoot } from './workspace-settings.js';

// Fallback snapshot for test doubles that lack Config.setProjectHooksApproval;
// real Config instances store the live subject via setProjectHooksApproval so
// SettingsWatcher updates and reloadHooks stay in sync.
const reloadedHashes = new WeakMap<Config, string | undefined>();

export function loadedProjectHooksHash(config: Config): string | undefined {
  if (typeof config.setProjectHooksApproval === 'function') {
    const subject = config.getProjectHooksApprovalSubject();
    return subject && hashProjectHooks(subject);
  }
  if (reloadedHashes.has(config)) return reloadedHashes.get(config);
  const subject = config.getProjectHooksApprovalSubject();
  return subject && hashProjectHooks(subject);
}

/**
 * Apply a project-hooks approval decision to the configs the caller scoped to
 * the decision's workspace. A hash-bound decision reaches only a config
 * holding the exact block it names; anything else stays pending for the block
 * it actually has, so a decision made for superseded hooks never clears the
 * card for their replacement.
 */
export async function applyProjectHooksDecision(
  configs: Iterable<Config>,
  decision: 'approve' | 'reject',
  decisionHash: string | undefined,
): Promise<void> {
  for (const config of configs) {
    if (
      decisionHash !== undefined &&
      loadedProjectHooksHash(config) !== decisionHash
    ) {
      continue;
    }
    config.setProjectHooksPendingApproval(
      decision !== 'approve',
      decision === 'reject',
    );
    await config.waitForHookSystemInitialization?.();
    await config.getHookSystem()?.reload();
  }
}

function isPolicyLocked(config: Config): boolean {
  if (typeof config.canToggleDisableAllHooks === 'function') {
    return !config.canToggleDisableAllHooks();
  }
  return config.getBareMode() || config.isSafeMode();
}

export async function reloadHooks(
  settings: LoadedSettings,
  bootstrapConfig: Config,
  sessions: ReadonlyMap<string, { getConfig(): Config }>,
  cwd: string,
  extraConfigs: Iterable<Config> = [],
): Promise<Record<string, unknown>> {
  const root = normalizeProjectRoot(cwd);
  const initializing = new Set(extraConfigs);
  const configs = new Set(
    [
      bootstrapConfig,
      ...initializing,
      ...[...sessions.values()].map((s) => s.getConfig()),
    ].filter((config) => {
      if (normalizeProjectRoot(sessionWorkspaceRoot(config)) !== root) {
        return false;
      }
      if (config === bootstrapConfig) return true;
      const hasHookSystem = Boolean(config.getHookSystem());
      // Never inject workspace/user hooks into policy-locked read-only
      // sessions (agentHostReadOnly, sshWorkspace, sandbox, skipHooks) that
      // intentionally skipped HookSystem initialization.
      if (isPolicyLocked(config) && !hasHookSystem) return false;
      return (
        hasHookSystem ||
        config.isHookSystemInitializing?.() === true ||
        initializing.has(config) ||
        config.getDisableAllHooks?.() === true
      );
    }),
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
  const targetDisableAll = settings.merged.disableAllHooks ?? false;
  for (const config of configs) {
    let hadHookSystem = false;
    try {
      while (config.isHookSystemInitializing?.()) {
        await config.waitForHookSystemInitialization?.();
      }
      hadHookSystem = Boolean(config.getHookSystem());
    } catch {
      allReloaded = false;
      continue;
    }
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
    // Always sync the approval subject on Config (matching TUI `/hooks`
    // reload) so exiting command-line YOLO evaluates the replacement block,
    // never a stale startup subject.
    if (config.isProjectHooksApprovalGated() || !hadHookSystem) {
      applyProjectHooksApproval(config, approval);
    } else {
      config.setProjectHooksApproval?.(
        approval,
        getProjectHooksApprovalState(approval),
      );
    }
    try {
      await config.setDisableAllHooks?.(targetDisableAll);
      if (
        typeof config.getDisableAllHooks === 'function' &&
        config.getDisableAllHooks() !== targetDisableAll &&
        (config === bootstrapConfig || !isPolicyLocked(config))
      ) {
        allReloaded = false;
      }
      if (hadHookSystem) {
        await config.getHookSystem()?.reload();
      }
    } catch {
      allReloaded = false;
    }
  }
  return { reloaded: allReloaded };
}
