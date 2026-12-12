/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { applyHooksReload } from '../config/hot-reload.js';
import type { LoadedSettings } from '../config/settings.js';
import { SettingsWatcher } from '../config/settingsWatcher.js';

const debugLogger = createDebugLogger('ACP_HOOKS_RELOAD');

/**
 * Re-applies `disableAllHooks` / pre-init hook definitions across the primary
 * bootstrap Config and every initializing or live session Config, loading each
 * non-primary session's workspace settings so one workspace never bleeds into
 * another. Returns the set of Configs whose reload threw.
 */
export async function applyHooksReloadToConfigs(
  primaryConfig: Config,
  primarySettings: LoadedSettings,
  extraConfigs: Iterable<Config>,
  loadConfigSettings: (config: Config) => LoadedSettings,
): Promise<Set<Config>> {
  const extraSet = new Set<Config>();
  for (const config of extraConfigs) {
    if (config !== primaryConfig) {
      extraSet.add(config);
    }
  }
  const failures = new Set<Config>();
  // Reconcile initializing and live sessions BEFORE updating primaryConfig so
  // callers polling workspace status (backed by primaryConfig) observe the
  // toggled flag only after every live session has finished building or
  // disabling its HookSystem.
  await Promise.all(
    [...extraSet].map(async (config) => {
      try {
        await applyHooksReload(config, loadConfigSettings(config));
      } catch (error) {
        failures.add(config);
        debugLogger.warn(
          `reload: hooks failed for ${config.getSessionId()}: ${error}`,
        );
      }
    }),
  );
  try {
    await applyHooksReload(primaryConfig, primarySettings);
  } catch (error) {
    failures.add(primaryConfig);
    debugLogger.warn(
      `reload: hooks failed for ${primaryConfig.getSessionId()}: ${error}`,
    );
  }
  return failures;
}

/**
 * Watches user and workspace `settings.json` in a live ACP / daemon child so
 * `disableAllHooks` disk edits take effect without an explicit `workspaceReload`
 * RPC. Reuses `existingWatcher` when provided by the CLI entry point so two
 * watchers never race over the same `LoadedSettings` instance.
 */
export function startAcpHooksSettingsWatcher(
  settings: LoadedSettings,
  onChange: () => Promise<unknown>,
  existingWatcher?: SettingsWatcher,
): () => void {
  const attach = (watcher: SettingsWatcher, ownsWatcher: boolean) => {
    const unsubscribe = watcher.addChangeListener(async () => {
      try {
        await onChange();
      } catch (error) {
        debugLogger.warn(`watcher: hooks reload failed: ${error}`);
      }
    });
    if (ownsWatcher) {
      watcher.startWatching();
    }
    let stopped = false;
    return () => {
      if (stopped) return;
      stopped = true;
      unsubscribe();
      if (ownsWatcher) {
        watcher.stopWatching();
      }
    };
  };

  if (existingWatcher) {
    return attach(existingWatcher, false);
  }
  if (
    typeof settings?.user?.path !== 'string' ||
    typeof settings?.workspace?.path !== 'string' ||
    typeof settings?.reloadScopeFromDisk !== 'function'
  ) {
    return () => {};
  }
  return attach(new SettingsWatcher(settings), true);
}
