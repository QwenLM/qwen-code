/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { EXECUTION_POLICY_OPERATOR_ENV_KEYS } from '@qwen-code/qwen-code-core/services/shell-execution-policy.js';
import {
  buildRuntimeEnvironment,
  getHomeEnvFallbackVars,
  loadEnvironment,
  reloadEnvironment,
  resetEnvironmentTrackingForTesting,
} from './environment.js';
import type { Settings } from './settingsSchema.js';

afterEach(() => {
  resetEnvironmentTrackingForTesting();
  vi.unstubAllEnvs();
});

it.for(['project', 'project/.qwen', 'home', 'home/.qwen', 'settings.env'])(
  'keeps execution policy launch-only through %s load, reload and snapshots',
  (source, { onTestFinished }) => {
    const home = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'policy-env-')),
    );
    onTestFinished(() => fs.rmSync(home, { recursive: true, force: true }));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('QWEN_HOME', undefined);
    vi.stubEnv('RUNTIME_CONTROL', undefined);
    const workspace = path.join(home, 'project');
    fs.mkdirSync(workspace);
    const entries: Record<string, string> = { RUNTIME_CONTROL: 'ok' };
    for (const key of EXECUTION_POLICY_OPERATOR_ENV_KEYS) {
      for (const spelling of [key, key.replace('QWEN_CODE', 'qwen_Code')]) {
        vi.stubEnv(spelling, undefined);
        entries[spelling] = 'from-file';
      }
    }
    const settings = {} as Settings;
    if (source === 'settings.env') {
      settings.env = entries;
    } else {
      const directory = path.join(home, source.replace(/^home/, ''));
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(
        path.join(directory, '.env'),
        Object.entries(entries)
          .map(([k, v]) => k + '=' + v)
          .join('\n'),
      );
    }

    const withoutOperator = buildRuntimeEnvironment(
      settings,
      workspace,
      {},
      true,
    );
    expect(withoutOperator.effectiveEnv).toEqual({ RUNTIME_CONTROL: 'ok' });
    if (source.startsWith('home')) {
      expect.soft(getHomeEnvFallbackVars()).toEqual({ RUNTIME_CONTROL: 'ok' });
    }

    vi.stubEnv('QWEN_CODE_EXECUTION_POLICY_ENABLED', '1');
    vi.stubEnv('QWEN_CODE_EXECUTION_POLICY_TEMP_DIR', '');
    const check = () => {
      expect(process.env['RUNTIME_CONTROL']).toBe('ok');
      const applied = Object.fromEntries(
        Object.entries(process.env).filter(([key]) =>
          key.toUpperCase().startsWith('QWEN_CODE_EXECUTION_POLICY_'),
        ),
      );
      expect(applied).toEqual({
        QWEN_CODE_EXECUTION_POLICY_ENABLED: '1',
        QWEN_CODE_EXECUTION_POLICY_TEMP_DIR: '',
      });
    };
    loadEnvironment(settings, workspace);
    check();
    reloadEnvironment(settings, workspace, true);
    check();
  },
);
