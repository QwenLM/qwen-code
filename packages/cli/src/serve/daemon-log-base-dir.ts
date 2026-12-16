/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { RunQwenServeDeps } from './run-qwen-serve.js';
import { resolveDaemonLogBaseDir } from './daemon-logger.js';
import type { ServeFastPathSettings } from './fast-path-settings.js';

export async function resolveDaemonLogBaseDirForRun(
  input: {
    deps: RunQwenServeDeps;
    bootSettings: ServeFastPathSettings | undefined;
    boundWorkspace: string;
  },
  loadCoreRuntime: () => Promise<typeof import('./core-runtime.js')>,
): Promise<string> {
  if (input.deps.daemonLogBaseDir) {
    return input.deps.daemonLogBaseDir;
  }
  if (input.deps.bootSettings === undefined) {
    const core = await loadCoreRuntime();
    if (core.Storage.getRuntimeBaseDir() !== core.Storage.getGlobalQwenDir()) {
      return core.Storage.getGlobalDebugDir();
    }
  }
  if (input.bootSettings?.advanced?.runtimeOutputDir !== undefined) {
    return resolveDaemonLogBaseDir(
      input.bootSettings.advanced.runtimeOutputDir,
      input.boundWorkspace,
    );
  }
  if (input.deps.bootSettings !== undefined) {
    return resolveDaemonLogBaseDir(undefined, input.boundWorkspace);
  }
  const core = await loadCoreRuntime();
  return core.Storage.getGlobalDebugDir();
}
