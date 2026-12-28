/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lstat, realpath } from 'node:fs/promises';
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
  openaiLoggingDir?: string;
  primarySessionRuntimeBaseDir: string;
  runtimeEffectiveEnv: NodeJS.ProcessEnv;
  boundWorkspace: string;
  workspaceInputs: ReadonlyArray<{ cwd: string; openaiLoggingDir?: string }>;
  runtimeReady: Promise<void>;
  warn(message: string): void;
}

async function canonical(dir: string, required = false): Promise<string> {
  try {
    const resolved = await realpath(dir);
    if (!(await lstat(resolved)).isDirectory()) {
      throw new Error('Expected a backup source directory for --backup-config');
    }
    return resolved;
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
      const { resolveOpenAILogDir } = await import(
        '@qwen-code/qwen-code-core/utils/openaiLogger.js'
      );
      const openaiLogRoots = new Set<string>();
      for (const { cwd, openaiLoggingDir } of input.workspaceInputs) {
        const custom = input.openaiLoggingDir || openaiLoggingDir;
        const dir = resolveOpenAILogDir(custom, cwd);
        if (!custom) {
          // The default lives inside the excluded workspace unless linked.
          try {
            await lstat(dir);
          } catch (error) {
            const { code } = error as NodeJS.ErrnoException;
            if (code === 'ENOENT' || code === 'ENOTDIR') continue;
            throw error;
          }
        }
        openaiLogRoots.add(dir);
      }
      const sessionRoot = await canonical(input.primarySessionRuntimeBaseDir);
      const roots = {
        qwenHome: await canonical(core.Storage.getGlobalQwenDir(), true),
        runtimeRoot: sessionRoot,
        managedRoot: input.managedRoot
          ? await canonical(input.managedRoot)
          : undefined,
        conversationsRoot: await canonical(input.conversationsRoot),
        openaiLogRoots: [...openaiLogRoots],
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
        roots.sessionRoot = await canonical(roots.sessionRoot, true);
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
