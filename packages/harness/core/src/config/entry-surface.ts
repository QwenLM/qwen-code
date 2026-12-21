/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ENV_AGENT_SDK_ENTRYPOINT,
  ENV_REMOTE_WORKER,
} from './brand.js';

export type EntrySurface =
  | 'tui'
  | 'headless'
  | 'sdk'
  | 'acp'
  | 'remote_worker';

export interface EntrySurfaceConfig {
  getAcpMode?: () => boolean;
  isInteractive?: () => boolean;
}

export function inferEntrySurface(config: EntrySurfaceConfig): EntrySurface {
  const cfg = config;
  if (isTruthyEnv(ENV_REMOTE_WORKER)) return 'remote_worker';
  if (cfg.getAcpMode?.()) return 'acp';
  if (process.env[ENV_AGENT_SDK_ENTRYPOINT]) return 'sdk';
  return cfg.isInteractive?.() ? 'tui' : 'headless';
}

function isTruthyEnv(name: string): boolean {
  const value = process.env[name]?.trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'yes' || value === 'on';
}
