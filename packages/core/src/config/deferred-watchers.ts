/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fsPromises from 'node:fs/promises';
import type { Config } from './config.js';
import { cleanupStaleAgentWorktrees } from '../services/worktreeCleanup.js';
import { maybeRunAutoSkillCurator } from '../skills/skill-curator.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { findGitRoot } from '../utils/gitUtils.js';
import { resolveWorktreeRootPath } from '../utils/worktree-root.js';

const debugLogger = createDebugLogger('CONFIG');

export async function runAutoSkillCuratorForConfig(
  config: Config,
): Promise<void> {
  if (
    config.isShutdownRequested?.() ||
    config.isProvisionalWorkspace() ||
    !config.getAutoSkillEnabled() ||
    !config.isTrustedFolder()
  ) {
    return;
  }
  try {
    const curatorResult = await maybeRunAutoSkillCurator(
      config.getProjectRoot(),
    );
    if (curatorResult.status === 'ran') {
      debugLogger.debug(
        `Auto-skill curator checked ${curatorResult.result.checked} skill(s) and archived ${curatorResult.result.archived.length}.`,
      );
    }
  } catch (error) {
    debugLogger.warn(
      `Auto-skill curator skipped: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function scheduleStaleAgentWorktreeSweep(config: Config): void {
  if (
    config.isShutdownRequested?.() ||
    config.getShellExecutionSandbox?.() ||
    config.getBareMode() ||
    config.getSessionSourceType?.() === 'agent-host' ||
    config.isProvisionalWorkspace()
  ) {
    return;
  }
  void (async () => {
    try {
      const anchorRoot = config.storage.getProjectRoot();
      const root = findGitRoot(anchorRoot) ?? anchorRoot;
      const worktreeRoot = config.getWorktreeRoot();
      const worktreesDir = resolveWorktreeRootPath(root, worktreeRoot);
      try {
        await fsPromises.access(worktreesDir);
      } catch {
        debugLogger.debug(
          `Stale worktree sweep skipped: ${worktreesDir} does not exist`,
        );
        return;
      }
      const removed = await cleanupStaleAgentWorktrees(root, {
        worktreeRoot,
      });
      if (removed > 0) {
        debugLogger.info(
          `Stale worktree sweep removed ${removed} ephemeral worktree(s) under ${root}`,
        );
      } else {
        debugLogger.debug(
          `Stale worktree sweep ran under ${root}: nothing to remove`,
        );
      }
    } catch (error: unknown) {
      debugLogger.warn(`Stale worktree sweep failed (non-fatal): ${error}`);
    }
  })();
}

/**
 * Arms file watchers and background hygiene scans that were deferred during
 * fast-start/standby session initialization once the first turn has settled.
 */
export async function enableDeferredConfigWatchers(
  config: Config,
): Promise<void> {
  if (config.isShutdownRequested?.()) return;
  config.clearHooksSkipFileWatching?.();
  try {
    await config.getSkillManager()?.armWatchersIfCached?.();
  } catch (error: unknown) {
    debugLogger.warn(`Deferred skill watcher startup failed: ${error}`);
  }
  if (config.isShutdownRequested?.()) return;
  try {
    await config.getHookSystem()?.enableFileWatching?.();
  } catch (error: unknown) {
    debugLogger.warn(`Deferred hook watcher startup failed: ${error}`);
  }
  if (config.isShutdownRequested?.()) return;
  if (config.consumeDeferredBackgroundScans?.()) {
    if (config.getSkillManager()) {
      await runAutoSkillCuratorForConfig(config);
    }
    if (!config.isShutdownRequested?.()) {
      scheduleStaleAgentWorktreeSweep(config);
    }
  }
}
