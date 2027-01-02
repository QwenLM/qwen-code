/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { resetHomeEnvBootstrapForTesting } from '@qwen-code/settings/config/settings.js';

const ENV_KEYS = [
  'QWEN_HOME',
  'QWEN_RUNTIME_DIR',
  'QWEN_CODE_SYSTEM_SETTINGS_PATH',
  'QWEN_CODE_SYSTEM_DEFAULTS_PATH',
  'QWEN_CODE_SAFE_MODE',
  'QWEN_CODE_SIMPLE',
] as const;

export function isolateScheduledTasksSettingsHome(scratch: string): () => void {
  const saved = new Map<string, string | undefined>(
    ENV_KEYS.map((key) => [key, process.env[key]]),
  );
  process.env['QWEN_HOME'] = path.join(scratch, 'qwen-home');
  // Point at scratch itself (not scratch/runtime): Storage.setRuntimeBaseDir(scratch)
  // and the pinned runtime context share this base; a nested runtime/ dir makes
  // seedTask and the route disagree on the durable tasks path (R3-2).
  process.env['QWEN_RUNTIME_DIR'] = scratch;
  process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'] = path.join(
    scratch,
    'system-settings.json',
  );
  process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'] = path.join(
    scratch,
    'system-defaults.json',
  );
  delete process.env['QWEN_CODE_SAFE_MODE'];
  delete process.env['QWEN_CODE_SIMPLE'];
  resetHomeEnvBootstrapForTesting();

  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetHomeEnvBootstrapForTesting();
  };
}
