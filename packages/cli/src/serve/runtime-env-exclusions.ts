/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { RuntimeEnvironmentSnapshot } from '@qwen-code/settings/config/environment.js';
import { scrubManagedLocalEnvExclusions } from '@qwen-code/settings/config/managed-env-exclusions.js';

type EnvironmentRuntime =
  typeof import('@qwen-code/settings/config/environment.js');
type SettingsRuntime = typeof import('@qwen-code/settings/config/settings.js');

export function scrubExcludedChildEnvKeys(
  env: NodeJS.ProcessEnv,
  exclude?: (name: string) => boolean,
): NodeJS.ProcessEnv {
  scrubManagedLocalEnvExclusions(env, exclude);
  return env;
}

export function filterRuntimeEnvironmentSnapshot(
  snapshot: RuntimeEnvironmentSnapshot,
  exclude?: (name: string) => boolean,
): RuntimeEnvironmentSnapshot {
  if (!exclude) return snapshot;
  const effectiveEnv = Object.fromEntries(
    Object.entries(snapshot.effectiveEnv).filter(([key]) => !exclude(key)),
  );
  return {
    ...snapshot,
    effectiveEnv: Object.freeze(effectiveEnv),
    overlayKeys: Object.freeze(
      snapshot.overlayKeys.filter((key) => !exclude(key)),
    ),
    workspaceOverlayKeys: Object.freeze(
      snapshot.workspaceOverlayKeys.filter((key) => !exclude(key)),
    ),
  };
}

export function filterEnvironmentReloadResult<
  T extends { updatedKeys: string[]; removedKeys: string[] },
>(result: T, env: NodeJS.ProcessEnv, exclude?: (name: string) => boolean): T {
  if (!exclude) return result;
  scrubExcludedChildEnvKeys(env, exclude);
  return {
    ...result,
    updatedKeys: result.updatedKeys.filter((key) => !exclude(key)),
    removedKeys: result.removedKeys.filter((key) => !exclude(key)),
  };
}

export function createRuntimeEnvironmentExclusions(
  baseEnv: Readonly<NodeJS.ProcessEnv>,
  processEnv: NodeJS.ProcessEnv,
  exclude?: (name: string) => boolean,
) {
  return {
    buildExcludedRuntimeEnvironment(
      environment: EnvironmentRuntime,
      settings: Parameters<EnvironmentRuntime['buildRuntimeEnvironment']>[0],
      workspace: string,
      workspaceTrusted?: boolean,
    ): RuntimeEnvironmentSnapshot {
      return filterRuntimeEnvironmentSnapshot(
        environment.buildRuntimeEnvironment(
          settings,
          workspace,
          baseEnv,
          workspaceTrusted,
        ),
        exclude,
      );
    },
    reloadExcludedEnvironment(
      settingsModule: SettingsRuntime,
      settings: Parameters<SettingsRuntime['reloadEnvironment']>[0],
      workspace: string,
      workspaceTrusted: boolean | undefined,
      options: Parameters<SettingsRuntime['reloadEnvironment']>[3],
    ): ReturnType<SettingsRuntime['reloadEnvironment']> {
      return filterEnvironmentReloadResult(
        settingsModule.reloadEnvironment(
          settings,
          workspace,
          workspaceTrusted,
          options,
        ),
        processEnv,
        exclude,
      );
    },
  };
}
