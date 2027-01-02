/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  loadEnvironment,
  reloadEnvironment,
  resetEnvironmentTrackingForTesting,
} from './environment.js';
import type { Settings } from './settingsSchema.js';

describe('host execution launcher', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    resetEnvironmentTrackingForTesting();
  });
  it.each([undefined, '/trusted'])(
    'retains the host decision %s on load and reload',
    (value) => {
      resetEnvironmentTrackingForTesting();
      const key = 'QWEN_CODE_EXECUTION_LAUNCHER';
      vi.stubEnv(key, value);
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-launcher-'));
      try {
        vi.stubEnv('HOME', home);
        vi.stubEnv('USERPROFILE', home);
        const workspace = path.join(home, 'workspace');
        fs.mkdirSync(workspace);
        fs.writeFileSync(
          path.join(os.homedir(), '.env'),
          key + '=/home-file\n',
        );
        fs.writeFileSync(
          path.join(workspace, '.env'),
          key + '=/workspace-file\n',
        );
        const settings = { env: { [key]: '/settings' } } as Settings;
        loadEnvironment(settings, workspace);
        expect(process.env[key]).toBe(value);
        reloadEnvironment(settings, workspace, true);
        expect(process.env[key]).toBe(value);
      } finally {
        fs.rmSync(home, { force: true, recursive: true });
      }
    },
  );
});
