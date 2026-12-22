/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  DEFAULT_RESTART_RECOVERY_COOLDOWN_MS,
  MAX_RESTART_RECOVERY_COOLDOWN_MS,
  MAX_RESTART_RECOVERY_MAX_CONCURRENCY,
} from '@qwen-code/settings/config/serve-settings.js';
import {
  readSettingsSnapshot,
  type GlobalSettingsLayersSnapshot,
  type LoadedSettings,
} from '@qwen-code/settings/config/settings.js';
import { RESTART_RECOVERY_CONTINUE_CONCURRENCY } from '../routes/session-restart-recovery-continue.js';

export type RestartRecoverySettingsFailClosedReason =
  | 'settings_load_error'
  | 'settings_decode_error';

export interface RestartRecoveryAutoContinueConfig {
  readonly autoContinue: boolean;
  readonly maxConcurrency: number;
  readonly cooldownMs: number;
  readonly failClosedReason?: RestartRecoverySettingsFailClosedReason;
  readonly errorMessages?: readonly string[];
}

export type LoadRestartRecoverySettings = (
  workspaceCwd: string,
) => Pick<LoadedSettings, 'merged' | 'corruptedPath' | 'wasRecovered'>;

export function createRestartRecoverySettingsLoader(
  globalLayersSnapshot?: GlobalSettingsLayersSnapshot,
): LoadRestartRecoverySettings {
  return (workspaceCwd) =>
    readSettingsSnapshot(workspaceCwd, {
      environment: process.env,
      workspaceTrusted: true,
      ...(globalLayersSnapshot !== undefined ? { globalLayersSnapshot } : {}),
    });
}

function clampInteger(
  value: unknown,
  min: number,
  max: number,
  fallback: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  const rounded = Math.trunc(value);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded;
}

/**
 * Resolves `serve.restartRecovery` with strict fail-closed semantics:
 * - Default is `autoContinue: false` (explicit opt-in).
 * - Reads through a side-effect-free settings snapshot so activation checks
 *   never migrate or rewrite workspace/user settings files.
 * - If reading throws OR `LoadedSettings` reports corruption/recovery
 *   (`corruptedPath` / `wasRecovered`), returns `autoContinue: false` so a
 *   corrupt settings file can never silently override an operator opt-out.
 */
export function resolveRestartRecoveryAutoContinueConfig(
  workspaceCwd: string,
  loadSettingsFn: LoadRestartRecoverySettings = createRestartRecoverySettingsLoader(),
): RestartRecoveryAutoContinueConfig {
  let loaded: Pick<LoadedSettings, 'merged' | 'corruptedPath' | 'wasRecovered'>;
  try {
    loaded = loadSettingsFn(workspaceCwd);
  } catch (error) {
    return {
      autoContinue: false,
      maxConcurrency: RESTART_RECOVERY_CONTINUE_CONCURRENCY,
      cooldownMs: DEFAULT_RESTART_RECOVERY_COOLDOWN_MS,
      failClosedReason: 'settings_load_error',
      errorMessages: [error instanceof Error ? error.message : String(error)],
    };
  }

  if (loaded.corruptedPath !== undefined || loaded.wasRecovered) {
    return {
      autoContinue: false,
      maxConcurrency: RESTART_RECOVERY_CONTINUE_CONCURRENCY,
      cooldownMs: DEFAULT_RESTART_RECOVERY_COOLDOWN_MS,
      failClosedReason: 'settings_decode_error',
      errorMessages: [
        loaded.corruptedPath
          ? `Corrupted settings file: ${loaded.corruptedPath}`
          : 'Settings recovered from corrupted file',
      ],
    };
  }

  const raw = loaded.merged.serve?.restartRecovery;
  return {
    autoContinue: raw?.autoContinue === true,
    maxConcurrency: clampInteger(
      raw?.maxConcurrency,
      1,
      MAX_RESTART_RECOVERY_MAX_CONCURRENCY,
      RESTART_RECOVERY_CONTINUE_CONCURRENCY,
    ),
    cooldownMs: clampInteger(
      raw?.cooldownMs,
      0,
      MAX_RESTART_RECOVERY_COOLDOWN_MS,
      DEFAULT_RESTART_RECOVERY_COOLDOWN_MS,
    ),
  };
}
