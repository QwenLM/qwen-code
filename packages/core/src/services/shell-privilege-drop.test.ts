/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  applyShellPrivilegeDrop,
  parseShellPrivilegeDropConfig,
  SHELL_GID_ENV,
  SHELL_UID_ENV,
  ShellPrivilegeDropError,
} from './shell-privilege-drop.js';

describe('shell-privilege-drop', () => {
  it('returns null / no-op when unset', () => {
    expect(parseShellPrivilegeDropConfig({})).toBeNull();
    const launch = {
      executable: 'bash',
      args: ['-c', 'echo ok'],
      env: { PATH: '/usr/bin' },
      cwd: '/work',
    };
    expect(applyShellPrivilegeDrop(launch)).toEqual({
      executable: launch.executable,
      args: launch.args,
      env: launch.env,
    });
  });

  it('fails closed on partial, zero, non-numeric, or conflicting config', () => {
    expect(() =>
      parseShellPrivilegeDropConfig({ [SHELL_UID_ENV]: '1000' }),
    ).toThrow(ShellPrivilegeDropError);
    expect(() =>
      parseShellPrivilegeDropConfig({
        [SHELL_UID_ENV]: '0',
        [SHELL_GID_ENV]: '1000',
      }),
    ).toThrow(ShellPrivilegeDropError);
    expect(() =>
      parseShellPrivilegeDropConfig({
        [SHELL_UID_ENV]: '01000',
        [SHELL_GID_ENV]: '1000',
      }),
    ).toThrow(ShellPrivilegeDropError);
    expect(() =>
      parseShellPrivilegeDropConfig({
        [SHELL_UID_ENV]: '1000',
        qwen_code_shell_uid: '2000',
        [SHELL_GID_ENV]: '1000',
      }),
    ).toThrow(ShellPrivilegeDropError);
  });

  it('wraps root execution with setpriv, updates HOME/USER, and strips operator env', () => {
    const result = applyShellPrivilegeDrop(
      {
        executable: 'bash',
        args: ['-c', 'id'],
        cwd: '/mnt/workspace',
        env: {
          PATH: '/usr/bin',
          HOME: '/root',
          USER: 'root',
          [SHELL_UID_ENV]: '1000',
          [SHELL_GID_ENV]: '1000',
          QWEN_CODE_PROTECT_EXTENSION_CONTEXT: '1',
        },
      },
      {
        platform: 'linux',
        getuid: () => 0,
        getgid: () => 0,
        setprivPath: '/usr/bin/setpriv',
      },
    );

    expect(result.executable).toBe('/usr/bin/setpriv');
    expect(result.args).toEqual([
      '--reuid',
      '1000',
      '--regid',
      '1000',
      '--clear-groups',
      '--no-new-privs',
      '--',
      'bash',
      '-c',
      'id',
    ]);
    expect(result.env['HOME']).toBe('/mnt/workspace');
    expect(result.env['USER']).toBe('1000');
    expect(result.env['LOGNAME']).toBe('1000');
    expect(result.env[SHELL_UID_ENV]).toBeUndefined();
    expect(result.env['QWEN_CODE_PROTECT_EXTENSION_CONTEXT']).toBeUndefined();
  });

  it('wraps matching non-root with --no-new-privs and fails closed on non-Linux, mismatch, or missing setpriv', () => {
    const env = { [SHELL_UID_ENV]: '1000', [SHELL_GID_ENV]: '1000' };
    const base = { executable: 'bash', args: ['-c', 'id'], cwd: '/w', env };

    const matching = applyShellPrivilegeDrop(base, {
      platform: 'linux',
      getuid: () => 1000,
      getgid: () => 1000,
      setprivPath: '/usr/bin/setpriv',
    });
    expect(matching.args).toEqual(['--no-new-privs', '--', 'bash', '-c', 'id']);

    expect(() =>
      applyShellPrivilegeDrop(base, {
        platform: 'darwin',
        getuid: () => 0,
        getgid: () => 0,
      }),
    ).toThrow(ShellPrivilegeDropError);
    expect(() =>
      applyShellPrivilegeDrop(base, {
        platform: 'linux',
        getuid: () => 1001,
        getgid: () => 1001,
      }),
    ).toThrow(ShellPrivilegeDropError);
    expect(() =>
      applyShellPrivilegeDrop(base, {
        platform: 'linux',
        getuid: () => 0,
        getgid: () => 0,
        setprivPath: null,
      }),
    ).toThrow(ShellPrivilegeDropError);
  });
});
