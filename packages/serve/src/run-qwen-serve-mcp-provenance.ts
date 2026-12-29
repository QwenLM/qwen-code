/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  buildWorkspaceRelaunchProvenance,
  type RuntimeEnvironmentSnapshot,
} from '@qwen-code/settings/config/environment.js';

export function replaceRuntimeEffectiveEnvironment(
  target: NodeJS.ProcessEnv,
  snapshot: Pick<
    RuntimeEnvironmentSnapshot,
    'effectiveEnv' | 'workspaceOverlayKeys'
  >,
  runtimeBaseDir: string,
  pinnedMemoryBase: string | undefined,
): void {
  const memoryBaseKey = 'QWEN_CODE_MEMORY_BASE_DIR';
  for (const key of Object.keys(target)) delete target[key];
  for (const [key, value] of Object.entries(snapshot.effectiveEnv)) {
    const name = process.platform === 'win32' ? key.toUpperCase() : key;
    if (name !== memoryBaseKey) target[name] = value;
  }
  target['QWEN_RUNTIME_DIR'] = runtimeBaseDir;
  if (pinnedMemoryBase !== undefined) target[memoryBaseKey] = pinnedMemoryBase;
  Object.assign(
    target,
    buildWorkspaceRelaunchProvenance(snapshot.workspaceOverlayKeys),
  );
}
