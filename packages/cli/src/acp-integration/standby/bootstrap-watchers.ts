/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { StandbyExtensionPin } from '@qwen-code/acp-bridge/standbyChannelPool';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { DebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import type { LoadedSettings } from '../../config/settings.js';
import type { SettingsWatcher } from '../../config/settingsWatcher.js';
import { startAcpHooksSettingsWatcher } from '../hooks-settings-reload.js';

export interface AcpStandbyBootstrapOptions {
  settingsWatcher?: SettingsWatcher;
  standbyOnlyLightweightBootstrap?: boolean;
  onPostInitialize?: () => SettingsWatcher | undefined;
  compiledIndexPath?: string;
  extensionPins?: readonly StandbyExtensionPin[];
}

export interface AcpHooksSettingsWatcherLifecycle {
  startImmediateIfEnabled(): void;
  onInitializeResponse(): void;
  markClosing(): void;
  stop(): void;
}

export function createAcpHooksSettingsWatcherLifecycle(params: {
  config: Config;
  settings: LoadedSettings;
  getAgent: () =>
    | { applyHooksReloadToKnownConfigs(force: boolean): Promise<unknown> }
    | undefined;
  options?: AcpStandbyBootstrapOptions;
  debugLogger: Pick<DebugLogger, 'warn'>;
}): AcpHooksSettingsWatcherLifecycle {
  const { config, settings, getAgent, options, debugLogger } = params;
  let stopHooksSettingsWatcher: () => void = () => {};
  let postInitializeWatchersStarted = false;
  let acpClosing = false;

  const reloadHooks = () => {
    const agent = getAgent();
    return agent
      ? agent.applyHooksReloadToKnownConfigs(true)
      : Promise.resolve();
  };

  return {
    startImmediateIfEnabled() {
      if (
        !config.getShellExecutionSandbox?.() &&
        options?.standbyOnlyLightweightBootstrap !== true
      ) {
        stopHooksSettingsWatcher = startAcpHooksSettingsWatcher(
          settings,
          reloadHooks,
          options?.settingsWatcher,
        );
      }
    },
    onInitializeResponse() {
      if (
        options?.standbyOnlyLightweightBootstrap === true &&
        !postInitializeWatchersStarted &&
        !acpClosing &&
        !config.getShellExecutionSandbox?.()
      ) {
        postInitializeWatchersStarted = true;
        try {
          const deferredWatcher = options.onPostInitialize?.();
          stopHooksSettingsWatcher = startAcpHooksSettingsWatcher(
            settings,
            reloadHooks,
            deferredWatcher ?? options.settingsWatcher,
          );
        } catch (err) {
          debugLogger.warn(
            `[ACP] Deferred settings watcher startup failed: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
    },
    markClosing() {
      acpClosing = true;
    },
    stop() {
      stopHooksSettingsWatcher();
    },
  };
}

export async function ensureStandbyBootstrapSkillManager(
  enabled: boolean,
  bootstrapConfig: Config,
  targetConfig: Config,
): Promise<void> {
  if (
    enabled &&
    targetConfig === bootstrapConfig &&
    !targetConfig.getSkillManager()
  ) {
    await targetConfig.ensureSkillManagerInitialized?.();
  }
}
