/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  applyShellPrivilegeDrop,
  parseShellPrivilegeDropConfig,
  SHELL_GID_ENV,
  SHELL_UID_ENV,
  ShellPrivilegeDropError,
  withProcessPrivilegeDropEnv,
  type ShellPrivilegeDropLaunch,
} from './shell-privilege-drop.js';

const SAMPLE_PASSWD = [
  '# comment line',
  'root:x:0:0:root:/root:/bin/bash',
  'worker:x:1000:1000:Worker User,,,:/home/worker:/bin/bash',
  'nohome:x:2000:2000:No Home::/bin/sh',
  'malformed-line',
  'nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin',
].join('\n');

function makeLaunch(
  env: NodeJS.ProcessEnv = {},
  overrides: Partial<ShellPrivilegeDropLaunch> = {},
): ShellPrivilegeDropLaunch {
  return {
    executable: '/bin/bash',
    args: ['-c', 'echo hi'],
    cwd: '/workspace/project',
    env: {
      PATH: '/usr/bin:/bin',
      HOME: '/root',
      USER: 'root',
      LOGNAME: 'root',
      ...env,
    },
    ...overrides,
  };
}

describe('parseShellPrivilegeDropConfig', () => {
  it('returns null when neither env var is set or both are empty', () => {
    expect(parseShellPrivilegeDropConfig({})).toBeNull();
    expect(
      parseShellPrivilegeDropConfig({
        [SHELL_UID_ENV]: undefined,
        [SHELL_GID_ENV]: undefined,
      }),
    ).toBeNull();
    expect(
      parseShellPrivilegeDropConfig({
        [SHELL_UID_ENV]: '',
        [SHELL_GID_ENV]: '',
      }),
    ).toBeNull();
  });

  it('parses valid positive int32 UID and GID', () => {
    expect(
      parseShellPrivilegeDropConfig({
        [SHELL_UID_ENV]: '1000',
        [SHELL_GID_ENV]: '1001',
      }),
    ).toEqual({ uid: 1000, gid: 1001 });
    expect(
      parseShellPrivilegeDropConfig({
        [SHELL_UID_ENV]: '1',
        [SHELL_GID_ENV]: '2147483647',
      }),
    ).toEqual({ uid: 1, gid: 2_147_483_647 });
  });

  it('throws fail-closed when only one of UID or GID is set', () => {
    expect(() =>
      parseShellPrivilegeDropConfig({ [SHELL_UID_ENV]: '1000' }),
    ).toThrow(ShellPrivilegeDropError);
    expect(() =>
      parseShellPrivilegeDropConfig({ [SHELL_GID_ENV]: '1000' }),
    ).toThrow(ShellPrivilegeDropError);
    expect(() =>
      parseShellPrivilegeDropConfig({
        [SHELL_UID_ENV]: '1000',
        [SHELL_GID_ENV]: '',
      }),
    ).toThrow(ShellPrivilegeDropError);
  });

  it.each([
    '0',
    '-1',
    '-1000',
    '01000',
    '+1000',
    ' 1000',
    '1000 ',
    '1000.5',
    '1e3',
    'abc',
    '1000abc',
    '2147483648',
    '99999999999999999999',
  ])('rejects invalid UID value "%s"', (invalid) => {
    expect(() =>
      parseShellPrivilegeDropConfig({
        [SHELL_UID_ENV]: invalid,
        [SHELL_GID_ENV]: '1000',
      }),
    ).toThrow(ShellPrivilegeDropError);
  });

  it.each(['0', '-1', '0100', 'abc', '2147483648'])(
    'rejects invalid GID value "%s"',
    (invalid) => {
      expect(() =>
        parseShellPrivilegeDropConfig({
          [SHELL_UID_ENV]: '1000',
          [SHELL_GID_ENV]: invalid,
        }),
      ).toThrow(ShellPrivilegeDropError);
    },
  );

  it('looks up UID and GID case-insensitively on plain-object env maps', () => {
    expect(
      parseShellPrivilegeDropConfig({
        qwen_code_shell_uid: '1000',
        Qwen_Code_Shell_Gid: '1001',
      }),
    ).toEqual({ uid: 1000, gid: 1001 });

    expect(() =>
      parseShellPrivilegeDropConfig({ qwen_code_shell_uid: '1000' }),
    ).toThrow(ShellPrivilegeDropError);

    expect(() =>
      parseShellPrivilegeDropConfig({
        [SHELL_UID_ENV]: '1000',
        qwen_code_shell_uid: '2000',
        [SHELL_GID_ENV]: '1000',
      }),
    ).toThrow(ShellPrivilegeDropError);
  });
});

describe('withProcessPrivilegeDropEnv', () => {
  it('returns caller env untouched when operator source defines neither UID nor GID', () => {
    const callerEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      [SHELL_UID_ENV]: '2000',
      [SHELL_GID_ENV]: '2001',
    };
    expect(withProcessPrivilegeDropEnv(callerEnv, {})).toBe(callerEnv);
    expect(
      withProcessPrivilegeDropEnv(callerEnv, {
        [SHELL_UID_ENV]: '',
        [SHELL_GID_ENV]: undefined,
      }),
    ).toBe(callerEnv);
  });

  it('gives operator source authoritative precedence over caller env across case variants', () => {
    const callerEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      [SHELL_UID_ENV]: '2000',
      qwen_code_shell_uid: '3000',
      [SHELL_GID_ENV]: '2001',
      Qwen_Code_Shell_Gid: '3001',
    };
    const operatorEnv: NodeJS.ProcessEnv = {
      [SHELL_UID_ENV]: '1000',
      [SHELL_GID_ENV]: '1001',
    };

    const merged = withProcessPrivilegeDropEnv(callerEnv, operatorEnv);

    expect(merged).not.toBe(callerEnv);
    expect(merged['PATH']).toBe('/usr/bin');
    expect(merged[SHELL_UID_ENV]).toBe('1000');
    expect(merged[SHELL_GID_ENV]).toBe('1001');
    expect(merged['qwen_code_shell_uid']).toBeUndefined();
    expect(merged['Qwen_Code_Shell_Gid']).toBeUndefined();
    expect(parseShellPrivilegeDropConfig(merged)).toEqual({
      uid: 1000,
      gid: 1001,
    });
    // Caller env is not mutated.
    expect(callerEnv[SHELL_UID_ENV]).toBe('2000');
    expect(callerEnv['qwen_code_shell_uid']).toBe('3000');
  });

  it('strips both UID and GID from caller env when operator source is partial so it fails closed', () => {
    const mergedUidOnly = withProcessPrivilegeDropEnv(
      {
        PATH: '/usr/bin',
        [SHELL_GID_ENV]: '2000',
        qwen_code_shell_gid: '2000',
      },
      { [SHELL_UID_ENV]: '1000' },
    );
    expect(mergedUidOnly[SHELL_UID_ENV]).toBe('1000');
    expect(mergedUidOnly[SHELL_GID_ENV]).toBeUndefined();
    expect(mergedUidOnly['qwen_code_shell_gid']).toBeUndefined();
    expect(() => parseShellPrivilegeDropConfig(mergedUidOnly)).toThrow(
      ShellPrivilegeDropError,
    );

    const mergedGidOnly = withProcessPrivilegeDropEnv(
      {
        PATH: '/usr/bin',
        [SHELL_UID_ENV]: '2000',
        qwen_code_shell_uid: '2000',
      },
      { qwen_code_shell_gid: '1001' },
    );
    expect(mergedGidOnly['qwen_code_shell_gid']).toBe('1001');
    expect(mergedGidOnly[SHELL_UID_ENV]).toBeUndefined();
    expect(mergedGidOnly['qwen_code_shell_uid']).toBeUndefined();
    expect(() => parseShellPrivilegeDropConfig(mergedGidOnly)).toThrow(
      ShellPrivilegeDropError,
    );
  });

  it('preserves invalid or conflicting operator values over valid caller env so parsing fails closed', () => {
    const mergedInvalid = withProcessPrivilegeDropEnv(
      {
        [SHELL_UID_ENV]: '1000',
        [SHELL_GID_ENV]: '1000',
      },
      {
        [SHELL_UID_ENV]: '0',
        [SHELL_GID_ENV]: '1000',
      },
    );
    expect(() => parseShellPrivilegeDropConfig(mergedInvalid)).toThrow(
      ShellPrivilegeDropError,
    );

    const mergedConflict = withProcessPrivilegeDropEnv(
      {
        [SHELL_UID_ENV]: '1000',
        [SHELL_GID_ENV]: '1000',
      },
      {
        [SHELL_UID_ENV]: '1000',
        qwen_code_shell_uid: '2000',
        [SHELL_GID_ENV]: '1000',
      },
    );
    expect(() => parseShellPrivilegeDropConfig(mergedConflict)).toThrow(
      ShellPrivilegeDropError,
    );
  });
});

describe('applyShellPrivilegeDrop', () => {
  it('returns launch untouched when privilege drop env vars are unset', () => {
    const launch = makeLaunch();
    const result = applyShellPrivilegeDrop(launch, {
      platform: 'darwin',
      getuid: () => 501,
      getgid: () => 20,
    });
    expect(result).toBe(launch);
  });

  it.each<NodeJS.Platform>(['darwin', 'win32', 'freebsd'])(
    'fails closed on non-Linux platform %s when configured',
    (platform) => {
      const launch = makeLaunch({
        [SHELL_UID_ENV]: '1000',
        [SHELL_GID_ENV]: '1000',
      });
      expect(() =>
        applyShellPrivilegeDrop(launch, {
          platform,
          getuid: () => 0,
          getgid: () => 0,
          setprivPath: '/usr/bin/setpriv',
        }),
      ).toThrow(/only supported on Linux/i);
    },
  );

  it('fails closed on win32 even when privilege drop env keys are lowercase', () => {
    const launch = makeLaunch({
      qwen_code_shell_uid: '1000',
      qwen_code_shell_gid: '1000',
    });
    expect(() =>
      applyShellPrivilegeDrop(launch, {
        platform: 'win32',
        getuid: () => 0,
        getgid: () => 0,
        setprivPath: '/usr/bin/setpriv',
      }),
    ).toThrow(/only supported on Linux/i);
  });

  it('enforces --no-new-privs without --reuid/--regid when already running as exact target UID/GID and groups', () => {
    const launch = makeLaunch({
      HOME: '/home/worker',
      USER: 'worker',
      LOGNAME: 'worker',
      [SHELL_UID_ENV]: '1000',
      [SHELL_GID_ENV]: '1000',
      QWEN_CODE_REDACT_EXTENSION_PATHS: '1',
      QWEN_CODE_PROTECT_EXTENSION_CONTEXT: '1',
      KEEP_ME: 'yes',
    });

    const result = applyShellPrivilegeDrop(launch, {
      platform: 'linux',
      getuid: () => 1000,
      geteuid: () => 1000,
      getgid: () => 1000,
      getegid: () => 1000,
      getgroups: () => [1000],
      setprivPath: '/usr/bin/setpriv',
    });

    expect(result.executable).toBe('/usr/bin/setpriv');
    expect(result.args).toEqual([
      '--no-new-privs',
      '--',
      '/bin/bash',
      '-c',
      'echo hi',
    ]);
    expect(result.env['HOME']).toBe('/home/worker');
    expect(result.env['USER']).toBe('worker');
    expect(result.env['LOGNAME']).toBe('worker');
    expect(result.env['KEEP_ME']).toBe('yes');
    expect(result.env[SHELL_UID_ENV]).toBeUndefined();
    expect(result.env[SHELL_GID_ENV]).toBeUndefined();
    expect(result.env['QWEN_CODE_REDACT_EXTENSION_PATHS']).toBeUndefined();
    expect(result.env['QWEN_CODE_PROTECT_EXTENSION_CONTEXT']).toBeUndefined();
    // Original launch env is not mutated.
    expect(launch.env[SHELL_UID_ENV]).toBe('1000');

    // Empty supplementary groups also qualify for the exact-identity path.
    const emptyGroupsResult = applyShellPrivilegeDrop(launch, {
      platform: 'linux',
      getuid: () => 1000,
      geteuid: () => 1000,
      getgid: () => 1000,
      getegid: () => 1000,
      getgroups: () => [],
      setprivPath: '/usr/bin/setpriv',
    });
    expect(emptyGroupsResult.executable).toBe('/usr/bin/setpriv');
    expect(emptyGroupsResult.args).toEqual([
      '--no-new-privs',
      '--',
      '/bin/bash',
      '-c',
      'echo hi',
    ]);
  });

  it('fails closed on exact target non-root identity when setpriv is missing', () => {
    const launch = makeLaunch({
      [SHELL_UID_ENV]: '1000',
      [SHELL_GID_ENV]: '1000',
    });

    expect(() =>
      applyShellPrivilegeDrop(launch, {
        platform: 'linux',
        getuid: () => 1000,
        geteuid: () => 1000,
        getgid: () => 1000,
        getegid: () => 1000,
        getgroups: () => [1000],
        setprivPath: null,
      }),
    ).toThrow(/setpriv/i);
  });

  it('drops privileges via setpriv when setuid-root (uid=1000, euid=0)', () => {
    const launch = makeLaunch({
      [SHELL_UID_ENV]: '1000',
      [SHELL_GID_ENV]: '1000',
      QWEN_CODE_REDACT_EXTENSION_PATHS: '1',
    });

    const result = applyShellPrivilegeDrop(launch, {
      platform: 'linux',
      getuid: () => 1000,
      geteuid: () => 0,
      getgid: () => 1000,
      getegid: () => 1000,
      getgroups: () => [1000, 0],
      setprivPath: '/usr/bin/setpriv',
      passwdReader: () => SAMPLE_PASSWD,
    });

    expect(result.executable).toBe('/usr/bin/setpriv');
    expect(result.args).toEqual([
      '--reuid',
      '1000',
      '--regid',
      '1000',
      '--clear-groups',
      '--no-new-privs',
      '--',
      '/bin/bash',
      '-c',
      'echo hi',
    ]);
    expect(result.env['HOME']).toBe('/home/worker');
    expect(result.env['USER']).toBe('worker');
    expect(result.env['LOGNAME']).toBe('worker');
    expect(result.env[SHELL_UID_ENV]).toBeUndefined();
    expect(result.env['QWEN_CODE_REDACT_EXTENSION_PATHS']).toBeUndefined();
  });

  it('fails closed when non-root process has extra supplementary groups, mismatched egid, or real uid 0', () => {
    const launch = makeLaunch({
      [SHELL_UID_ENV]: '1000',
      [SHELL_GID_ENV]: '1000',
    });

    expect(() =>
      applyShellPrivilegeDrop(launch, {
        platform: 'linux',
        getuid: () => 1000,
        geteuid: () => 1000,
        getgid: () => 1000,
        getegid: () => 1000,
        getgroups: () => [1000, 0],
        setprivPath: '/usr/bin/setpriv',
      }),
    ).toThrow(/supplementary groups/i);

    expect(() =>
      applyShellPrivilegeDrop(launch, {
        platform: 'linux',
        getuid: () => 1000,
        geteuid: () => 1000,
        getgid: () => 1000,
        getegid: () => 0,
        getgroups: () => [1000],
        setprivPath: '/usr/bin/setpriv',
      }),
    ).toThrow(ShellPrivilegeDropError);

    expect(() =>
      applyShellPrivilegeDrop(launch, {
        platform: 'linux',
        getuid: () => 0,
        geteuid: () => 1000,
        getgid: () => 1000,
        getegid: () => 1000,
        getgroups: () => [1000],
        setprivPath: '/usr/bin/setpriv',
      }),
    ).toThrow(ShellPrivilegeDropError);
  });

  it('fails closed when non-root UID or GID does not match requested target', () => {
    const launch = makeLaunch({
      [SHELL_UID_ENV]: '1000',
      [SHELL_GID_ENV]: '1000',
    });

    expect(() =>
      applyShellPrivilegeDrop(launch, {
        platform: 'linux',
        getuid: () => 1001,
        getgid: () => 1000,
        setprivPath: '/usr/bin/setpriv',
      }),
    ).toThrow(ShellPrivilegeDropError);

    expect(() =>
      applyShellPrivilegeDrop(launch, {
        platform: 'linux',
        getuid: () => 1000,
        getgid: () => 1001,
        setprivPath: '/usr/bin/setpriv',
      }),
    ).toThrow(ShellPrivilegeDropError);
  });

  it('wraps with setpriv, updates HOME/USER/LOGNAME from /etc/passwd, and scrubs operator env when running as Linux root', () => {
    const launch = makeLaunch({
      [SHELL_UID_ENV]: '1000',
      [SHELL_GID_ENV]: '1000',
      QWEN_CODE_REDACT_EXTENSION_PATHS: '1',
      QWEN_CODE_PROTECT_EXTENSION_CONTEXT: '1',
      KEEP_ME: 'preserved',
    });

    const result = applyShellPrivilegeDrop(launch, {
      platform: 'linux',
      getuid: () => 0,
      getgid: () => 0,
      setprivPath: '/usr/bin/setpriv',
      passwdReader: () => SAMPLE_PASSWD,
    });

    expect(result.executable).toBe('/usr/bin/setpriv');
    expect(result.args).toEqual([
      '--reuid',
      '1000',
      '--regid',
      '1000',
      '--clear-groups',
      '--no-new-privs',
      '--',
      '/bin/bash',
      '-c',
      'echo hi',
    ]);
    expect(result.env['HOME']).toBe('/home/worker');
    expect(result.env['USER']).toBe('worker');
    expect(result.env['LOGNAME']).toBe('worker');
    expect(result.env['KEEP_ME']).toBe('preserved');
    expect(result.env[SHELL_UID_ENV]).toBeUndefined();
    expect(result.env[SHELL_GID_ENV]).toBeUndefined();
    expect(result.env['QWEN_CODE_REDACT_EXTENSION_PATHS']).toBeUndefined();
    expect(result.env['QWEN_CODE_PROTECT_EXTENSION_CONTEXT']).toBeUndefined();
    // Original launch input is never mutated.
    expect(launch.executable).toBe('/bin/bash');
    expect(launch.args).toEqual(['-c', 'echo hi']);
    expect(launch.env['HOME']).toBe('/root');
    expect(launch.env['USER']).toBe('root');
    expect(launch.env[SHELL_UID_ENV]).toBe('1000');
  });

  it('falls back to cwd and numeric uid when target UID is missing or /etc/passwd is unreadable', () => {
    const launch = makeLaunch({
      [SHELL_UID_ENV]: '10001',
      [SHELL_GID_ENV]: '10001',
    });

    const missingResult = applyShellPrivilegeDrop(launch, {
      platform: 'linux',
      getuid: () => 0,
      getgid: () => 0,
      setprivPath: '/bin/setpriv',
      passwdReader: () => SAMPLE_PASSWD,
    });
    expect(missingResult.executable).toBe('/bin/setpriv');
    expect(missingResult.env['HOME']).toBe('/workspace/project');
    expect(missingResult.env['USER']).toBe('10001');
    expect(missingResult.env['LOGNAME']).toBe('10001');

    const unreadableResult = applyShellPrivilegeDrop(launch, {
      platform: 'linux',
      getuid: () => 0,
      getgid: () => 0,
      setprivPath: '/usr/bin/setpriv',
      passwdReader: () => {
        throw new Error('EACCES');
      },
    });
    expect(unreadableResult.env['HOME']).toBe('/workspace/project');
    expect(unreadableResult.env['USER']).toBe('10001');
    expect(unreadableResult.env['LOGNAME']).toBe('10001');

    // Passwd entry exists with username but empty home directory.
    const emptyHomeLaunch = makeLaunch({
      [SHELL_UID_ENV]: '2000',
      [SHELL_GID_ENV]: '2000',
    });
    const emptyHomeResult = applyShellPrivilegeDrop(emptyHomeLaunch, {
      platform: 'linux',
      getuid: () => 0,
      getgid: () => 0,
      setprivPath: '/usr/bin/setpriv',
      passwdReader: () => SAMPLE_PASSWD,
    });
    expect(emptyHomeResult.env['HOME']).toBe('/workspace/project');
    expect(emptyHomeResult.env['USER']).toBe('nohome');
    expect(emptyHomeResult.env['LOGNAME']).toBe('nohome');
  });

  it('fails closed when setpriv is missing on Linux root (never falls back to root)', () => {
    const launch = makeLaunch({
      [SHELL_UID_ENV]: '1000',
      [SHELL_GID_ENV]: '1000',
    });

    expect(() =>
      applyShellPrivilegeDrop(launch, {
        platform: 'linux',
        getuid: () => 0,
        getgid: () => 0,
        setprivPath: null,
        passwdReader: () => SAMPLE_PASSWD,
      }),
    ).toThrow(/setpriv/i);
  });
});
