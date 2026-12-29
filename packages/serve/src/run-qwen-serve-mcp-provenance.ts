/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  buildWorkspaceRelaunchProvenance,
  type RuntimeEnvironmentSnapshot,
} from '@qwen-code/settings/config/environment.js';

type RuntimeEnvironment = Pick<
  RuntimeEnvironmentSnapshot,
  'effectiveEnv' | 'workspaceOverlayKeys'
>;

export function bindRuntimeEffectiveEnvironment(
  initial: RuntimeEnvironment,
  runtimeBaseDir: string,
  pinnedMemoryBase: string | undefined,
) {
  const memoryBaseKey = 'QWEN_CODE_MEMORY_BASE_DIR';
  const envName = (key: string): string =>
    process.platform === 'win32' ? key.toUpperCase() : key;
  const pinnedEnv = {
    QWEN_RUNTIME_DIR: runtimeBaseDir,
    [memoryBaseKey]: pinnedMemoryBase,
  };
  const pinnedWorkspaceKeys = initial.workspaceOverlayKeys
    .map(envName)
    .filter((key) => key === memoryBaseKey && pinnedMemoryBase !== undefined);
  const effectiveEnv: NodeJS.ProcessEnv = {};
  const replace = (snapshot: RuntimeEnvironment): void => {
    for (const key of Object.keys(effectiveEnv)) delete effectiveEnv[key];
    for (const [key, value] of Object.entries(snapshot.effectiveEnv)) {
      const name = envName(key);
      if (!Object.hasOwn(pinnedEnv, name)) effectiveEnv[name] = value;
    }
    for (const [key, value] of Object.entries(pinnedEnv)) {
      if (value !== undefined) effectiveEnv[key] = value;
    }
    const workspaceKeys = snapshot.workspaceOverlayKeys
      .map(envName)
      .filter((key) => !Object.hasOwn(pinnedEnv, key));
    Object.assign(
      effectiveEnv,
      buildWorkspaceRelaunchProvenance([
        ...workspaceKeys,
        ...pinnedWorkspaceKeys,
      ]),
    );
  };
  replace(initial);
  return { effectiveEnv, replace };
}
