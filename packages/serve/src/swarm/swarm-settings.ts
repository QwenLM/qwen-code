/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readSettingsSnapshot } from '@qwen-code/settings/config/settings.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import {
  normalizeSwarmDreamConfig,
  type SwarmDreamStopPolicy,
} from './swarm-dream.js';
import type { SwarmDreamConsolidationConfig } from './types.js';

/**
 * Merged settings for one workspace runtime. This must not go through
 * `loadSettings`: that loader also exports the workspace's `.env` into the
 * daemon's `process.env`, so one workspace's variables would leak into every
 * later read in the process.
 */
export function readSwarmSettingsSnapshot(runtime: WorkspaceRuntime) {
  const environment =
    runtime.env?.effectiveEnv ??
    (runtime.env?.mode === 'parent-process' ? process.env : undefined);
  if (!environment) return undefined;
  try {
    return readSettingsSnapshot(runtime.workspaceCwd, {
      environment,
      workspaceTrusted: runtime.trusted,
    }).merged;
  } catch {
    return undefined;
  }
}

function parseDreamConsolidationFromSettings(
  merged: ReturnType<typeof readSwarmSettingsSnapshot>,
): SwarmDreamConsolidationConfig | undefined {
  const raw = merged?.experimental?.swarmDreamConsolidation as
    | Record<string, unknown>
    | undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const config: SwarmDreamConsolidationConfig = {};
  if (typeof raw['enabled'] === 'boolean') {
    config.enabled = raw['enabled'];
  }
  if (typeof raw['maxEntries'] === 'number') {
    config.maxEntries = raw['maxEntries'];
  }
  if (config.enabled === undefined && config.maxEntries === undefined) {
    return undefined;
  }
  try {
    normalizeSwarmDreamConfig(config);
    return config;
  } catch {
    return { enabled: false };
  }
}

/** The Dream gates for one stop, read per stop so toggling them needs no restart. */
export function readSwarmDreamStopPolicy(
  runtime: WorkspaceRuntime,
): SwarmDreamStopPolicy {
  const merged = readSwarmSettingsSnapshot(runtime);
  const dreamConfig = parseDreamConsolidationFromSettings(merged);
  return {
    swarmEnabled: merged?.experimental?.swarm === true,
    teamMemoryEnabled: merged?.memory?.enableTeamMemory === true,
    ...(dreamConfig ? { dreamConfig } : {}),
  };
}
