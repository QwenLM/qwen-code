/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { StandbyExtensionPin } from '@qwen-code/acp-bridge/standbyChannelPool';
import type {
  Config,
  ConfigInitializeOptions,
} from '@qwen-code/qwen-code-core/config/config.js';
import { enableDeferredConfigWatchers } from '@qwen-code/qwen-code-core/config/deferred-watchers.js';
import type { DebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { SettingScope, type LoadedSettings } from '../../config/settings.js';
import type { SettingsWatcher } from '../../config/settingsWatcher.js';
import { startAcpHooksSettingsWatcher } from '../hooks-settings-reload.js';

export interface AcpStandbyBootstrapOptions {
  settingsWatcher?: SettingsWatcher;
  standbyOnlyLightweightBootstrap?: boolean;
  onFirstTurnSettled?: () => SettingsWatcher | undefined;
  compiledIndexPath?: string;
  extensionPins?: readonly StandbyExtensionPin[];
}

export interface AcpHooksSettingsWatcherLifecycle {
  startImmediateIfEnabled(): void;
  onFirstTurnSettled(): void;
  hasFirstTurnSettled(): boolean;
  armSessionIfSettled(sessionConfig: Config): void;
  markClosing(): void;
  stop(): void;
}

export function deferBehindFirstTurnGate(
  config: Config,
  fallback: () => void,
  task: () => void,
): void {
  const gate = config.getFirstTurnYieldGate?.();
  if (gate?.isArmed()) {
    gate.runAfterDispatch(() => {
      if (!config.isShutdownRequested?.()) task();
    });
    return;
  }
  fallback();
}

export function applyStandbyDeferredInitOptions(
  initializeOptions: ConfigInitializeOptions,
  deferWatchers: boolean,
): ConfigInitializeOptions {
  if (!deferWatchers) return initializeOptions;
  return {
    ...initializeOptions,
    skipFileWatching: initializeOptions.skipFileWatching ?? true,
    deferSkillWatching: initializeOptions.deferSkillWatching ?? true,
    deferBackgroundScans: initializeOptions.deferBackgroundScans ?? true,
  };
}

export function createAcpHooksSettingsWatcherLifecycle(params: {
  config: Config;
  settings: LoadedSettings;
  getAgent: () =>
    | {
        applyHooksReloadToKnownConfigs(force: boolean): Promise<unknown>;
        getActiveSessions?(): ReadonlyArray<{ getConfig(): Config }>;
      }
    | undefined;
  options?: AcpStandbyBootstrapOptions;
  debugLogger: Pick<DebugLogger, 'warn'>;
}): AcpHooksSettingsWatcherLifecycle {
  const { config, settings, getAgent, options, debugLogger } = params;
  let stopHooksSettingsWatcher: () => void = () => {};
  let deferredWatchersScheduled = false;
  let firstTurnSettled = options?.standbyOnlyLightweightBootstrap !== true;
  let acpClosing = false;
  let pendingArmTimer: NodeJS.Immediate | undefined;

  const reloadHooks = () => {
    const agent = getAgent();
    return agent
      ? agent.applyHooksReloadToKnownConfigs(true)
      : Promise.resolve();
  };

  const cancelPendingArm = () => {
    if (pendingArmTimer !== undefined) {
      clearImmediate(pendingArmTimer);
      pendingArmTimer = undefined;
    }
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
    hasFirstTurnSettled() {
      return firstTurnSettled;
    },
    armSessionIfSettled(sessionConfig: Config) {
      if (
        options?.standbyOnlyLightweightBootstrap !== true ||
        !firstTurnSettled ||
        acpClosing
      ) {
        return;
      }
      void enableDeferredConfigWatchers(sessionConfig).catch((err: unknown) => {
        debugLogger.warn(
          `[ACP] Deferred session watcher startup failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });
    },
    onFirstTurnSettled() {
      if (
        options?.standbyOnlyLightweightBootstrap !== true ||
        deferredWatchersScheduled ||
        acpClosing
      ) {
        return;
      }
      deferredWatchersScheduled = true;
      firstTurnSettled = true;
      pendingArmTimer = setImmediate(() => {
        pendingArmTimer = undefined;
        if (acpClosing) return;
        if (!config.getShellExecutionSandbox?.()) {
          try {
            const deferredWatcher = options.onFirstTurnSettled?.();
            stopHooksSettingsWatcher = startAcpHooksSettingsWatcher(
              settings,
              reloadHooks,
              deferredWatcher ?? options.settingsWatcher,
            );
            // Chokidar uses ignoreInitial: true, so disk edits made during
            // Turn 1 emit no event. Reconcile once on startup and sync
            // LoadedSettings scopes so a later revert still diffs as a change.
            if (typeof settings?.reloadScopeFromDisk === 'function') {
              settings.reloadScopeFromDisk(SettingScope.User);
              if (settings.workspaceSettingsActive) {
                settings.reloadScopeFromDisk(SettingScope.Workspace);
              }
            }
            void reloadHooks().catch((err: unknown) => {
              debugLogger.warn(
                `[ACP] Deferred hooks settings reconciliation failed: ${
                  err instanceof Error ? err.message : String(err)
                }`,
              );
            });
          } catch (err) {
            debugLogger.warn(
              `[ACP] Deferred settings watcher startup failed: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
        }
        const agent = getAgent();
        for (const session of agent?.getActiveSessions?.() ?? []) {
          void enableDeferredConfigWatchers(session.getConfig()).catch(
            (err: unknown) => {
              debugLogger.warn(
                `[ACP] Deferred session watcher startup failed: ${
                  err instanceof Error ? err.message : String(err)
                }`,
              );
            },
          );
        }
      });
      pendingArmTimer.unref?.();
    },
    markClosing() {
      acpClosing = true;
      cancelPendingArm();
    },
    stop() {
      acpClosing = true;
      cancelPendingArm();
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
