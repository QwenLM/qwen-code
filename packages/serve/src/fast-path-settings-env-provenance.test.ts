/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
  'QWEN_CODE_EXECUTION_LAUNCHER',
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

it('ignores the execution launcher in home dotenv and workspace settings', () => {
  const key = 'QWEN_CODE_EXECUTION_LAUNCHER';
  const workspace = makeDir('qws-launcher-');
  mkdirSync(join(workspace, '.qwen'));
  writeFileSync(
    join(process.env['QWEN_HOME']!, '.env'),
    key + '=/home-file\nFAST_PATH_USER_SETTINGS_PROBE=ok\n',
  );
  writeFileSync(
    join(workspace, '.qwen', 'settings.json'),
    JSON.stringify({ env: { [key]: '/settings' } }),
  );
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  try {
    loadServeFastPathEnvironment(
      loadServeFastPathSettings(workspace),
      workspace,
    );
    expect(process.env['FAST_PATH_USER_SETTINGS_PROBE']).toBe('ok');
    expect(process.env[key]).toBeUndefined();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining(
        `cannot set ${key}; ignored. Export it in the launch environment instead.`,
      ),
    );
  } finally {
    stderr.mockRestore();
  }
});
