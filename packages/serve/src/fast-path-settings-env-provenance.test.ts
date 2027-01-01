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

const STORE_MODE = 'QWEN_CODE_IMMUTABLE_EXTENSION_STORE';
const PROBE_KEYS = [
  STORE_MODE,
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
  for (const key of [...PROBE_KEYS, 'HOME', 'USERPROFILE', 'QWEN_HOME']) {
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
  it('marks a workspace-scope settings.env key but not a user-scope one', () => {
    const home = process.env['QWEN_HOME']!;
    writeFileSync(
      join(home, 'settings.json'),
      JSON.stringify({ env: { FAST_PATH_USER_SETTINGS_PROBE: 'user-value' } }),
    );
    const workspace = makeDir('qws-fast-env-ws-');
    mkdirSync(join(workspace, '.qwen'), { recursive: true });
    writeFileSync(
      join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({
        env: { FAST_PATH_WS_SETTINGS_PROBE: 'workspace-value' },
      }),
    );

    const settings = loadServeFastPathSettings(workspace);
    expect(settings.workspaceEnvKeys).toEqual(['FAST_PATH_WS_SETTINGS_PROBE']);
    loadServeFastPathEnvironment(settings, workspace);

    expect(process.env['FAST_PATH_WS_SETTINGS_PROBE']).toBe('workspace-value');
    expect(process.env['FAST_PATH_USER_SETTINGS_PROBE']).toBe('user-value');
    expect(isWorkspaceSourcedEnvKey('FAST_PATH_WS_SETTINGS_PROBE')).toBe(true);
    expect(isWorkspaceSourcedEnvKey('FAST_PATH_USER_SETTINGS_PROBE')).toBe(
      false,
    );
  });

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

describe('fast-path extension store policy', () => {
  it.each(['home', 'home-qwen', 'custom'])(
    'ignores the store flag from %s dotenv',
    (scope) => {
      const home = process.env['HOME']!;
      delete process.env['QWEN_HOME'];
      const dir =
        scope === 'home'
          ? home
          : scope === 'custom'
            ? makeDir('qws-store-')
            : join(home, '.qwen');
      if (scope === 'custom') process.env['QWEN_HOME'] = dir;
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, '.env'),
        STORE_MODE + '=1\nFAST_PATH_USER_SETTINGS_PROBE=loaded\n',
      );
      loadServeFastPathEnvironment({}, makeDir('qws-ws-'));
      expect(process.env['FAST_PATH_USER_SETTINGS_PROBE']).toBe('loaded');
      expect(process.env[STORE_MODE]).toBeUndefined();
    },
  );

  it('preserves the host decision', () => {
    process.env[STORE_MODE] = '1';
    writeFileSync(join(process.env['QWEN_HOME']!, '.env'), STORE_MODE + '=0\n');
    loadServeFastPathEnvironment({}, makeDir('qws-ws-'));
    expect(process.env[STORE_MODE]).toBe('1');
  });
});
