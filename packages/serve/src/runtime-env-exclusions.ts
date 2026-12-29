/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  buildWorkspaceRelaunchProvenance,
  isWorkspaceSourcedEnvKey,
  type RuntimeEnvironmentSnapshot,
} from '@qwen-code/settings/config/environment.js';
import { scrubManagedLocalEnvExclusions } from '@qwen-code/settings/config/managed-env-exclusions.js';
import type { LoadedSettings } from '@qwen-code/settings/config/settings.js';

type EnvironmentRuntime =
  typeof import('@qwen-code/settings/config/environment.js');
type SettingsRuntime = typeof import('@qwen-code/settings/config/settings.js');
type RuntimeEnvSettings = Pick<
  LoadedSettings,
  'merged' | 'workspaceSettingsEnv'
>;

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
  const workspaceOverlayKeys = Object.freeze(
    Object.keys(baseEnv).filter(
      (key) => baseEnv[key] !== undefined && isWorkspaceSourcedEnvKey(key),
    ),
  );
  // An upgrade passes on these launch values, so freeze their sources with them.
  const baseSnapshot: RuntimeEnvironmentSnapshot = Object.freeze({
    effectiveEnv: Object.freeze({
      ...baseEnv,
      ...buildWorkspaceRelaunchProvenance(workspaceOverlayKeys),
    }),
    overlayKeys: Object.freeze([]),
    workspaceOverlayKeys,
    envFilePaths: Object.freeze([]),
    envFileReadFailed: false,
    envFileReadFailures: Object.freeze([]),
  });
  return {
    baseSnapshot,
    buildExcludedRuntimeEnvironment(
      environment: EnvironmentRuntime,
      settings: RuntimeEnvSettings,
      workspace: string,
      workspaceTrusted?: boolean,
    ): RuntimeEnvironmentSnapshot {
      return filterRuntimeEnvironmentSnapshot(
        environment.buildRuntimeEnvironment(
          settings.merged,
          workspace,
          baseSnapshot.effectiveEnv,
          workspaceTrusted,
          {
            baseWorkspaceKeys: baseSnapshot.workspaceOverlayKeys,
            workspaceSettingsEnv: settings.workspaceSettingsEnv,
          },
        ),
        exclude,
      );
    },
    reloadExcludedEnvironment(
      settingsModule: SettingsRuntime,
      settings: RuntimeEnvSettings,
      workspace: string,
      workspaceTrusted: boolean | undefined,
    ): ReturnType<SettingsRuntime['reloadEnvironment']> {
      return filterEnvironmentReloadResult(
        settingsModule.reloadEnvironment(
          settings.merged,
          workspace,
          workspaceTrusted,
          {
            failClosedOnEnvFileReadError: true,
            workspaceSettingsEnv: settings.workspaceSettingsEnv,
          },
        ),
        processEnv,
        exclude,
      );
    },
  };
}
