/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import type {
  GlobalSettingsLayersSnapshot,
  LoadedSettings,
} from '@qwen-code/settings/config/settings.js';
import type { BackupScheduler } from './backup/scheduler.js';
import { isLoopbackAddress } from './loopback-binds.js';

interface BackupRuntime {
  core: typeof import('./core-runtime.js');
  globalSettings: GlobalSettingsLayersSnapshot | LoadedSettings | undefined;
  managedRoot?: string;
  conversationsRoot: string;
  openaiLogRoot?: string;
  primarySessionRuntimeBaseDir: string;
  runtimeEffectiveEnv: NodeJS.ProcessEnv;
  boundWorkspace: string;
  workspaceInputs: ReadonlyArray<{ cwd: string }>;
  runtimeReady: Promise<void>;
  warn(message: string): void;
}

async function canonical(dir: string, required = false): Promise<string> {
  try {
    return await realpath(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || required)
      throw error;
    const parent = dirname(dir);
    return parent === dir
      ? resolve(dir)
      : join(await canonical(parent), basename(dir));
  }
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
      const { core, globalSettings, warn } = input;
      if (!globalSettings) {
        throw new Error('Cannot determine data roots for --backup-config');
      }
      const sessionRoot = await canonical(input.primarySessionRuntimeBaseDir);
      const roots = {
        qwenHome: await canonical(core.Storage.getGlobalQwenDir(), true),
        runtimeRoot: sessionRoot,
        managedRoot: input.managedRoot
          ? await canonical(input.managedRoot)
          : undefined,
        conversationsRoot: await canonical(input.conversationsRoot),
        openaiLogRoot: input.openaiLogRoot
          ? await canonical(input.openaiLogRoot)
          : undefined,
        sessionRoot,
        memoryRoot: await canonical(
          core.getMemoryBaseDir(
            input.primarySessionRuntimeBaseDir,
            input.runtimeEffectiveEnv,
            input.boundWorkspace,
          ),
          true,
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
      if (targets.some((target) => target.includeSessions)) {
        roots.sessionRoot = await realpath(roots.sessionRoot);
      }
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
