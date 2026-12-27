/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import type {
  GlobalSettingsLayersSnapshot,
  LoadedSettings,
} from '@qwen-code/settings/config/settings.js';
import type { BackupScheduler } from './backup/scheduler.js';
import { isLoopbackAddress } from './loopback-binds.js';

interface BackupRuntime {
  core: typeof import('./core-runtime.js');
  globalSettings: GlobalSettingsLayersSnapshot | LoadedSettings | undefined;
  historyRuntimeBaseDir: string | undefined;
  managedRoot?: string;
  primarySessionRuntimeBaseDir: string;
  runtimeEffectiveEnv: NodeJS.ProcessEnv;
  boundWorkspace: string;
  workspaceInputs: ReadonlyArray<{ cwd: string }>;
  runtimeReady: Promise<void>;
  warn(message: string): void;
}

async function canonical(dir: string) {
  return realpath(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return resolve(dir);
  });
}

export function createServeBackups(
  configFile: string | undefined,
  bindHostname: string,
  hostedHarness: boolean,
  sandboxed: boolean,
) {
  if (configFile === undefined) return undefined;
  if (!isLoopbackAddress(bindHostname) || hostedHarness || sandboxed) {
    throw new Error('--backup-config requires a local unsandboxed daemon.');
  }

  let scheduler: BackupScheduler | undefined;
  let closing = false;
  return {
    async initialize(input: BackupRuntime) {
      if (scheduler || closing) return;
      const { core, historyRuntimeBaseDir, globalSettings, warn } = input;
      if (!historyRuntimeBaseDir || !globalSettings) {
        throw new Error('Cannot determine data roots for --backup-config');
      }
      const roots = {
        qwenHome: await canonical(core.Storage.getGlobalQwenDir()),
        runtimeRoot: await canonical(historyRuntimeBaseDir),
        managedRoot: input.managedRoot,
        sessionRoot: await canonical(input.primarySessionRuntimeBaseDir),
        memoryRoot: await canonical(
          core.getMemoryBaseDir(
            input.primarySessionRuntimeBaseDir,
            input.runtimeEffectiveEnv,
            input.boundWorkspace,
          ),
        ),
      };
      const { loadOwnerBackupTargets } = await import(
        './backup/owner-config.js'
      );
      const { createBackupScheduler, protectedBackupRoots } = await import(
        './backup/targets.js'
      );
      const targets = await loadOwnerBackupTargets(configFile, [
        ...input.workspaceInputs.map(({ cwd }) => cwd),
        ...protectedBackupRoots(roots),
      ]);
      scheduler = createBackupScheduler(
        targets,
        roots,
        (id, category) => warn(`Backup target ${id}: ${category}`),
        globalSettings.system.settings.context?.fileName ??
          globalSettings.user.settings.context?.fileName ??
          globalSettings.systemDefaults.settings.context?.fileName,
      );
      if (scheduler.list().length !== targets.length) {
        warn('Invalid or duplicate backup schedules disabled');
      }
      void input.runtimeReady.then(
        () => {
          if (!closing) scheduler?.start();
        },
        () => {},
      );
    },
    async close() {
      closing = true;
      await scheduler?.close();
    },
  };
}
