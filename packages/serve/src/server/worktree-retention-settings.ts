/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  parseWorktreeRoot,
  type ParsedWorktreeRoot,
} from '@qwen-code/qwen-code-core/utils/worktree-root.js';
import { readSettingsSnapshot } from '@qwen-code/settings/config/settings.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';

const DEFAULT_RETENTION_COUNT = 15;

export interface WorktreeRetentionSettings {
  limit: number;
  worktreeRoot: ParsedWorktreeRoot;
  cleanArchived: boolean;
}

export function isRetentionSweepEnabled(
  settings: Pick<WorktreeRetentionSettings, 'limit' | 'cleanArchived'>,
): boolean {
  return settings.limit > 0 || settings.cleanArchived;
}

export function readRetentionSettings(
  runtime: WorkspaceRuntime,
): WorktreeRetentionSettings {
  const environment = runtime.env.effectiveEnv;
  if (!environment) {
    throw new Error(
      'workspace environment is unavailable; retention is paused',
    );
  }
  const settings = readSettingsSnapshot(runtime.workspaceCwd, {
    environment: runtime.env.effectiveEnv,
    workspaceTrusted: runtime.trusted,
  });
  const activeLayers = [
    settings.systemDefaults.settings,
    settings.user.settings,
    ...(runtime.trusted ? [settings.workspace.settings] : []),
    settings.system.settings,
    settings.merged,
  ];
  for (const layer of activeLayers) {
    const section: unknown = (layer as Record<string, unknown>)['worktree'];
    if (
      section !== undefined &&
      (section === null ||
        typeof section !== 'object' ||
        Array.isArray(section))
    ) {
      throw new Error(
        'worktree settings must be an object; retention is paused',
      );
    }
  }
  const configuredLimit = settings.merged.worktree?.maxRetained;
  const value =
    configuredLimit === undefined ? DEFAULT_RETENTION_COUNT : configuredLimit;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(
      'worktree.maxRetained must be a nonnegative safe integer; retention is paused',
    );
  }
  const configuredCleanArchived = settings.merged.worktree?.cleanArchived;
  if (
    configuredCleanArchived !== undefined &&
    typeof configuredCleanArchived !== 'boolean'
  ) {
    throw new Error(
      'worktree.cleanArchived must be a boolean; retention is paused',
    );
  }
  let worktreeRoot: ParsedWorktreeRoot;
  try {
    worktreeRoot = parseWorktreeRoot(settings.merged.worktree?.root);
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}; retention is paused`,
    );
  }
  return {
    limit: value,
    worktreeRoot,
    cleanArchived: configuredCleanArchived ?? false,
  };
}
