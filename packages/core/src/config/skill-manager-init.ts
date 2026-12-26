/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  Extension,
  ExtensionManager,
} from '../extension/extensionManager.js';
import { SkillManager } from '../skills/skill-manager.js';
import { authoredSkillName, type SkillConfig } from '../skills/types.js';
import type { DebugLogger } from '../utils/debugLogger.js';
import { getErrorMessage } from '../utils/errors.js';
import type { Config, SkillSettingsLists } from './config.js';
import type { SkillWatcherAcquirer } from '../skills/shared-skill-watcher.js';

export interface SkillManagerWarningsContext {
  manager: SkillManager;
  skillSettingsListsProvider?: (() => SkillSettingsLists) | null;
  getExtensions: () => Extension[];
  extensionManager: ExtensionManager;
  warnings: string[];
  debugLogger: Pick<DebugLogger, 'warn'>;
  collectGrantWarnings: (
    lists: SkillSettingsLists,
    skills: readonly SkillConfig[],
    defaultOffNames: ReadonlySet<string>,
  ) => string[];
}

export async function collectConfigSkillSettingsWarnings(
  ctx: SkillManagerWarningsContext,
): Promise<void> {
  if (!ctx.skillSettingsListsProvider) {
    return;
  }
  try {
    const lists = ctx.skillSettingsListsProvider();
    const skills = await ctx.manager.listSkills();
    const extensionIdByName = new Map(
      ctx.getExtensions().map((extension) => [extension.name, extension.id]),
    );
    const defaultOffNames = new Set<string>();
    for (const skill of skills) {
      const extensionId = skill.extensionName
        ? extensionIdByName.get(skill.extensionName)
        : undefined;
      if (skill.level !== 'extension' || !extensionId) continue;
      const state = ctx.extensionManager.getExtensionSkillState(
        extensionId,
        authoredSkillName(skill),
      );
      if (state.defaultEnabled === false && !state.workspaceEnabled) {
        defaultOffNames.add(skill.name.trim().toLowerCase());
      }
    }
    ctx.warnings.push(
      ...ctx.collectGrantWarnings(lists, skills, defaultOffNames),
    );
  } catch (error) {
    ctx.debugLogger.warn(
      `Skill settings migration warning skipped: ${getErrorMessage(error)}`,
    );
  }
}

export interface EnsureSkillManagerContext {
  config: Config;
  isUnavailable: () => boolean;
  isShutdownRequested: () => boolean;
  refreshOnly: boolean;
  acquireSkillWatcher?: SkillWatcherAcquirer;
  getCurrent: () => SkillManager | null;
  setCurrent: (manager: SkillManager) => void;
  getInFlight: () => Promise<SkillManager | null> | null;
  setInFlight: (promise: Promise<SkillManager | null> | null) => void;
  onInitialized: (manager: SkillManager) => Promise<void>;
}

/**
 * Lazily initializes the SkillManager when bootstrap skipped it (e.g.
 * standby-only lightweight ACP bootstrap) and a later workspace skills RPC
 * requests it. Deduplicates concurrent calls and starts watching to match
 * Config.initialize().
 */
export async function ensureConfigSkillManagerInitialized(
  ctx: EnsureSkillManagerContext,
): Promise<SkillManager | null> {
  if (ctx.isUnavailable()) {
    return null;
  }
  const existing = ctx.getCurrent();
  if (existing) {
    return existing;
  }
  let inFlight = ctx.getInFlight();
  if (!inFlight) {
    inFlight = (async () => {
      if (ctx.isUnavailable()) {
        return null;
      }
      const manager = new SkillManager(ctx.config, ctx.acquireSkillWatcher);
      try {
        if (ctx.refreshOnly) {
          await manager.refreshCache();
        } else {
          await manager.startWatching();
        }
      } catch (error) {
        manager.stopWatching();
        throw error;
      }
      if (ctx.isShutdownRequested()) {
        manager.stopWatching();
        return null;
      }
      ctx.setCurrent(manager);
      await ctx.onInitialized(manager);
      return manager;
    })().finally(() => {
      ctx.setInFlight(null);
    });
    ctx.setInFlight(inFlight);
  }
  return inFlight;
}
