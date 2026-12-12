/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { SettingScope } from './settings.js';
import type { LoadedSettings } from './settings.js';
import { resolveHookSettingsForConfig } from './hook-settings.js';
import {
  applyProjectHooksApproval,
  getProjectHooksApprovalState,
  getProjectHooksForApproval,
} from './hook-approvals.js';
import { appEvents, AppEvent } from '../utils/events.js';

const NO_ACTIVE_HOOK_SYSTEM =
  'There is no active hook system to reload. Changes to hook settings take effect after restarting this session.';

const ALL_HOOKS_DRIFT =
  'The all-hooks switch is saved, but its value is read when a session is initialized; restart this session to apply it.';

/**
 * Re-reads the settings files and reloads the hook registry, so hooks added,
 * changed or removed since startup run without a restart. The hook fields are
 * resolved exactly as at startup (bare and safe mode load none; project hooks
 * only in a trusted folder). Session hooks registered by skills, the SDK or
 * `/goal` live outside the registry and are unaffected.
 *
 * Shared by the `/hooks` command and both hook dialogs, so a toggle made in a
 * dialog reloads exactly like one made from the command line. Read-only opening
 * works without an active HookSystem; mutation callers apply hot
 * `disableAllHooks` transitions when the Config permits them, restoring the
 * hash-bound approval subject before initializing a HookSystem while never
 * mutating approval state or emitting prompts in bare, safe, locked, or
 * all-disabled sessions.
 */
export async function reloadHooksFromSettings(
  config: Config,
  settings: LoadedSettings,
  requireActiveHookSystem = false,
): Promise<Error | undefined> {
  const bareOrSafe = Boolean(config.getBareMode?.() || config.isSafeMode?.());
  const hasHotToggle = typeof config.setDisableAllHooks === 'function';
  let hookSystem = config.getHookSystem();
  const hadHookSystem = hookSystem !== undefined;

  if (!hadHookSystem) {
    if (bareOrSafe || !requireActiveHookSystem) {
      return requireActiveHookSystem
        ? new Error(NO_ACTIVE_HOOK_SYSTEM)
        : undefined;
    }
    if (!hasHotToggle) {
      return new Error(NO_ACTIVE_HOOK_SYSTEM);
    }
  }

  const wasApprovalGated = config.isProjectHooksApprovalGated();
  const hadApprovalSubject =
    config.getProjectHooksApprovalSubject?.() !== undefined;
  const wasPendingApproval = config.isProjectHooksPendingApproval?.() === true;
  const hadDisableAllHooks = config.getDisableAllHooks?.() === true;

  // Keep the startup settings paths after --worktree changes cwd, and never
  // run startup corruption recovery while refreshing an active session.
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
  const nextAllDisabled = settings.merged.disableAllHooks === true;

  // Without an active HookSystem, keeping or re-saving disableAllHooks: true
  // cannot reload hook definitions and must not touch project approval state.
  if (!hadHookSystem && nextAllDisabled) {
    if (!hadDisableAllHooks && hasHotToggle) {
      await config.setDisableAllHooks(true);
      if (config.getDisableAllHooks?.() === true) {
        return undefined;
      }
      return new Error(ALL_HOOKS_DRIFT);
    }
    return new Error(NO_ACTIVE_HOOK_SYSTEM);
  }

  // The system files are reloaded on their own: a user usually cannot repair
  // an administrator's file, so a broken one must not block the user's own
  // edits. On failure their previous snapshot stays in effect.
  const systemScopes = [SettingScope.System, SettingScope.SystemDefaults];
  const systemReloaded = settings.reloadScopesFromDiskAtomically(systemScopes);
  config.setHooksFromSettings(
    resolveHookSettingsForConfig(
      settings.merged.hooks,
      {
        systemHooks: settings.getSystemHooks(),
        userHooks: settings.getUserHooks(),
        projectHooks: settings.getProjectHooks(),
      },
      bareOrSafe,
      // Keep the confirmation hook while an MCP allow-list hides the server.
      config.getTopTierMcpServers()?.['external-context'],
    ),
  );

  // Restore the approval subject and hash-bound decision BEFORE a lazy
  // `setDisableAllHooks(false)` initializes HookSystem, so a previously
  // rejected block is never loaded and an approved block is served. If lazy
  // initialization is refused (e.g. disableAllHooksLocked), undo any newly
  // attached approval subject below so locked sessions stay unmutated.
  let approvalState: ReturnType<typeof applyProjectHooksApproval>;
  const approval = !bareOrSafe
    ? getProjectHooksForApproval(settings)
    : undefined;
  const approvalStoreState = !bareOrSafe
    ? getProjectHooksApprovalState(approval)
    : undefined;
  if (!bareOrSafe) {
    config.setProjectHooksApproval?.(approval, approvalStoreState);
    if (wasApprovalGated) {
      approvalState = applyProjectHooksApproval(config, approval);
    }
  }

  try {
    if (!bareOrSafe && hasHotToggle) {
      await config.setDisableAllHooks(nextAllDisabled);
      hookSystem = config.getHookSystem();
    }
  } finally {
    // If lazy HookSystem initialization did not happen (policy-locked or
    // initialization threw), clear the provisionally loaded hook blocks before
    // resetting approval state so `config.getProjectHooks()` can never expose
    // unapproved or rejected repository hooks.
    if (!bareOrSafe && !hadHookSystem && !config.getHookSystem()) {
      config.setHooksFromSettings({
        hooks: undefined,
        systemHooks: undefined,
        userHooks: undefined,
        projectHooks: undefined,
      });
      if (!hadApprovalSubject && !wasPendingApproval) {
        config.setProjectHooksApproval?.(undefined, undefined);
      }
    }
  }

  if (hookSystem) {
    if (!bareOrSafe && !hadHookSystem && config.isProjectHooksApprovalGated()) {
      approvalState = applyProjectHooksApproval(config, approval);
    }
    await hookSystem.reload();
    if (!bareOrSafe && !nextAllDisabled && approvalState === 'pending') {
      appEvents.emit(AppEvent.ProjectHooksPendingApprovalChanged);
    }
  } else if (requireActiveHookSystem) {
    const drift = (config.getDisableAllHooks?.() === true) !== nextAllDisabled;
    return new Error(drift ? ALL_HOOKS_DRIFT : NO_ACTIVE_HOOK_SYSTEM);
  }

  const errors: string[] = [];
  if (!systemReloaded) {
    const paths = systemScopes
      .map((scope) => settings.forScope(scope).path)
      .join(', ');
    errors.push(
      `System settings could not be read (${paths}); hooks from them are unchanged, and other hook edits were applied.`,
    );
  }
  if (
    !bareOrSafe &&
    (config.getDisableAllHooks?.() === true) !== nextAllDisabled
  ) {
    errors.push(ALL_HOOKS_DRIFT);
  }
  return errors.length > 0 ? new Error(errors.join(' ')) : undefined;
}
