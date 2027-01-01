/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { parseArgs } from 'node:util';
import {
  BRAND_FIXED_ENV_PREFIX,
  ENV_AGENT_SDK_ENTRYPOINT,
  ENV_REMOTE_WORKER,
  ENV_RUNTIME_ROLE,
} from './brand.js';

export type EntrySurface = 'tui' | 'headless' | 'sdk' | 'acp' | 'remote_worker';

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

export function getEntrySurface(): EntrySurface | 'cloud_worker' | 'remote_controller' {
  const role = process.env[ENV_RUNTIME_ROLE];
  if (isTruthyEnv(ENV_REMOTE_WORKER) || role === 'rc_worker') {
    return 'remote_worker';
  }
  if (
    role === 'cloud_worker' ||
    isTruthyEnv(`${BRAND_FIXED_ENV_PREFIX}CLOUD_WORKER`)
  ) {
    return 'cloud_worker';
  }
  if (
    role === 'rc_controller' ||
    isTruthyEnv(`${BRAND_FIXED_ENV_PREFIX}REMOTE_CONTROLLER`)
  ) {
    return 'remote_controller';
  }
  let values: ReturnType<typeof parseArgs>['values'];
  try {
    values = parseArgs({
      args: process.argv.slice(2),
      strict: false,
      allowPositionals: true,
      options: {
        sdk: { type: 'boolean' },
        acp: { type: 'boolean' },
        print: { type: 'boolean', short: 'p' },
        prompt: { type: 'string' },
        'prompt-interactive': { type: 'string', short: 'i' },
        'input-format': { type: 'string' },
      },
    }).values;
  } catch {
    values = {};
  }
  if (values['sdk'] === true) return 'sdk';
  if (values['acp'] === true) return 'acp';
  if (process.env[ENV_AGENT_SDK_ENTRYPOINT]) return 'sdk';
  if (
    values['print'] === true ||
    !!values['prompt'] ||
    values['input-format'] === 'stream-json' ||
    process.env['CI'] === 'true' ||
    process.env['GITHUB_ACTIONS'] === 'true' ||
    !process.stdin.isTTY ||
    !process.stdout.isTTY
  )
    return 'headless';
  return 'tui';
}

function isTruthyEnv(name: string): boolean {
  const value = process.env[name]?.trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'yes' || value === 'on';
}
