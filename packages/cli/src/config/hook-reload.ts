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
  getProjectHooksForApproval,
} from './hook-approvals.js';
import { appEvents, AppEvent } from '../utils/events.js';

/**
 * Re-reads the settings files and reloads the hook registry, so hooks added,
 * changed or removed since startup run without a restart. The hook fields are
 * resolved exactly as at startup (bare and safe mode load none; project hooks
 * only in a trusted folder). Session hooks registered by skills, the SDK or
 * `/goal` live outside the registry and are unaffected.
 *
 * Shared by the `/hooks` command and both hook dialogs, so a toggle made in a
 * dialog reloads exactly like one made from the command line.
 */
export async function reloadHooksFromSettings(
  config: Config,
  settings: LoadedSettings,
): Promise<Error | undefined> {
  const hookSystem = config.getHookSystem();
  if (!hookSystem) {
    return;
  }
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
      config.getBareMode() || config.isSafeMode(),
      // Keep the confirmation hook while an MCP allow-list hides the server.
      config.getTopTierMcpServers()?.['external-context'],
    ),
  );
  // An edited project hooks block has a new hash and so no approval: keep it
  // out of the registry and let the approval dialog ask again. Keyed like
  // startup, by the project the settings came from, not the live cwd.
  const state = config.isProjectHooksApprovalGated()
    ? applyProjectHooksApproval(config, getProjectHooksForApproval(settings))
    : undefined;
  await hookSystem.reload();
  if (state === 'pending') {
    appEvents.emit(AppEvent.ProjectHooksPendingApprovalChanged);
  }
  if (!systemReloaded) {
    const paths = systemScopes
      .map((scope) => settings.forScope(scope).path)
      .join(', ');
    return new Error(
      `System settings could not be read (${paths}); hooks from them are unchanged, and other hook edits were applied.`,
    );
  }
  return undefined;
}
