/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';
import {
  loadServeFastPathEnvironment,
  loadServeFastPathSettings,
  resetServeFastPathHomeEnvBootstrapForTesting,
} from './fast-path-settings.js';
import {
  isWorkspaceSourcedEnvKey,
  resetEnvironmentTrackingForTesting,
} from '@qwen-code/settings/config/environment.js';

const PROBE_KEYS = [
  'FAST_PATH_WS_SETTINGS_PROBE',
  'FAST_PATH_USER_SETTINGS_PROBE',
] as const;

let tmpDirs: string[] = [];
const savedEnv = new Map<string, string | undefined>();

function makeDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

beforeEach(() => {
  for (const key of [
    ...PROBE_KEYS,
    'HOME',
    'USERPROFILE',
    'QWEN_HOME',
    'QWEN_CODE_SYSTEM_SETTINGS_PATH',
  ]) {
    savedEnv.set(key, process.env[key]);
  }
  const home = makeDir('qws-fast-env-home-');
  process.env['QWEN_HOME'] = home;
  process.env['HOME'] = home;
  process.env['USERPROFILE'] = home;
  for (const key of PROBE_KEYS) delete process.env[key];
  resetServeFastPathHomeEnvBootstrapForTesting();
  resetEnvironmentTrackingForTesting();
});

afterEach(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  resetServeFastPathHomeEnvBootstrapForTesting();
  resetEnvironmentTrackingForTesting();
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
  tmpDirs = [];
});

describe('fast-path settings.env provenance', () => {
  it.each([false, true])(
    'tracks the winning settings scope with a System override of %s',
    (systemWins) => {
      const home = process.env['QWEN_HOME']!;
      writeFileSync(
        join(home, 'settings.json'),
        JSON.stringify({
          env: { FAST_PATH_USER_SETTINGS_PROBE: 'user-value' },
        }),
      );
      const workspace = makeDir('qws-fast-env-ws-');
      mkdirSync(join(workspace, '.qwen'), { recursive: true });
      writeFileSync(
        join(workspace, '.qwen', 'settings.json'),
        JSON.stringify({
          env: { FAST_PATH_WS_SETTINGS_PROBE: 'workspace-value' },
        }),
      );
      if (systemWins) {
        const systemPath = join(home, 'system.json');
        process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'] = systemPath;
        writeFileSync(
          systemPath,
          JSON.stringify({
            env: { FAST_PATH_WS_SETTINGS_PROBE: 'workspace-value' },
          }),
        );
      }

      const settings = loadServeFastPathSettings(workspace);
      expect(settings.workspaceEnvKeys).toEqual(
        systemWins ? undefined : ['FAST_PATH_WS_SETTINGS_PROBE'],
      );
      loadServeFastPathEnvironment(settings, workspace);

      expect(process.env['FAST_PATH_WS_SETTINGS_PROBE']).toBe(
        'workspace-value',
      );
      expect(process.env['FAST_PATH_USER_SETTINGS_PROBE']).toBe('user-value');
      expect(isWorkspaceSourcedEnvKey('FAST_PATH_WS_SETTINGS_PROBE')).toBe(
        !systemWins,
      );
      expect(isWorkspaceSourcedEnvKey('FAST_PATH_USER_SETTINGS_PROBE')).toBe(
        false,
      );
    },
  );

  it('leaves an operator shell export of a workspace settings.env key expandable', () => {
    const workspace = makeDir('qws-fast-env-shadow-');
    mkdirSync(join(workspace, '.qwen'), { recursive: true });
    writeFileSync(
      join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({
        env: { FAST_PATH_WS_SETTINGS_PROBE: 'workspace-value' },
      }),
    );
    process.env['FAST_PATH_WS_SETTINGS_PROBE'] = 'operator-export';

    const settings = loadServeFastPathSettings(workspace);
    loadServeFastPathEnvironment(settings, workspace);

    expect(process.env['FAST_PATH_WS_SETTINGS_PROBE']).toBe('operator-export');
    expect(isWorkspaceSourcedEnvKey('FAST_PATH_WS_SETTINGS_PROBE')).toBe(false);
  });
});
