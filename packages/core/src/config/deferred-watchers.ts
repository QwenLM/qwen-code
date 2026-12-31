/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fsPromises from 'node:fs/promises';
import type { Config } from './config.js';
import { cleanupStaleAgentWorktrees } from '../services/worktreeCleanup.js';
import { maybeRunAutoSkillCurator } from '../skills/skill-curator.js';
import { resolveProjectSkillsAnchorRoot } from '../skills/skill-manager.js';
import { createDebugLogger, type DebugLogger } from '../utils/debugLogger.js';
import { findGitRoot } from '../utils/gitUtils.js';
import { resolveWorktreeRootPath } from '../utils/worktree-root.js';

const defaultDebugLogger = createDebugLogger('CONFIG');
type DeferredWatcherLogger = Pick<DebugLogger, 'debug' | 'info' | 'warn'>;

export async function runAutoSkillCuratorForConfig(
  config: Config,
  logger: DeferredWatcherLogger = defaultDebugLogger,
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
      resolveProjectSkillsAnchorRoot(config),
    );
    if (curatorResult.status === 'ran') {
      logger.debug(
        `Auto-skill curator checked ${curatorResult.result.checked} skill(s) and archived ${curatorResult.result.archived.length}.`,
      );
    }
  } catch (error) {
    logger.warn(
      `Auto-skill curator skipped: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function scheduleStaleAgentWorktreeSweep(
  config: Config,
  logger: DeferredWatcherLogger = defaultDebugLogger,
): void {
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
        logger.debug(
          `Stale worktree sweep skipped: ${worktreesDir} does not exist`,
        );
        return;
      }
      const removed = await cleanupStaleAgentWorktrees(root, {
        worktreeRoot,
      });
      if (removed > 0) {
        logger.info(
          `Stale worktree sweep removed ${removed} ephemeral worktree(s) under ${root}`,
        );
      } else {
        logger.debug(
          `Stale worktree sweep ran under ${root}: nothing to remove`,
        );
      }
    } catch (error: unknown) {
      logger.warn(`Stale worktree sweep failed (non-fatal): ${error}`);
    }
  })();
}

/**
 * Arms file watchers and background hygiene scans that were deferred during
 * fast-start/standby session initialization once the first turn has settled.
 */
export async function enableDeferredConfigWatchers(
  config: Config,
  logger: DeferredWatcherLogger = defaultDebugLogger,
): Promise<void> {
  if (config.isShutdownRequested?.()) return;
  config.clearHooksSkipFileWatching?.();
  try {
    await config.getSkillManager()?.armWatchersIfCached?.();
  } catch (error: unknown) {
    logger.warn(`Deferred skill watcher startup failed: ${error}`);
  }
  if (config.isShutdownRequested?.()) return;
  try {
    await config.getHookSystem()?.enableFileWatching?.();
  } catch (error: unknown) {
    logger.warn(`Deferred hook watcher startup failed: ${error}`);
  }
  if (config.isShutdownRequested?.()) return;
  if (config.consumeDeferredBackgroundScans?.()) {
    if (config.getSkillManager()) {
      await runAutoSkillCuratorForConfig(config, logger);
    }
    if (!config.isShutdownRequested?.()) {
      scheduleStaleAgentWorktreeSweep(config, logger);
    }
  }
}
