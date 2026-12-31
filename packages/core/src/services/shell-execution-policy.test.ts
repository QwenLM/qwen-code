/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import type { Stats } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  EXECUTION_POLICY_BWRAP_PATH_ENV,
  EXECUTION_POLICY_ENABLED_ENV,
  EXECUTION_POLICY_FILESYSTEM_ENV,
  EXECUTION_POLICY_MASKED_PATHS_ENV,
  EXECUTION_POLICY_OPERATOR_ENV_KEYS,
  EXECUTION_POLICY_TEMP_CWD_SUBDIR_ENV,
  EXECUTION_POLICY_TEMP_DIR_ENV,
  EXECUTION_POLICY_WRITABLE_CWD_SUBDIRS_ENV,
  EXECUTION_POLICY_WRITABLE_PATHS_ENV,
  EXECUTION_POLICY_WRITABLE_ROOTS_ENV,
  resolveActiveExecutionPolicy,
  resolveCommandExecutionPolicyFromEnv,
  resolveSessionExecutionPolicy,
  wrapCommandWithExecutionPolicy,
  type CommandExecutionPolicy,
  type ExecutionPolicyRuntimeDeps,
} from './shell-execution-policy.js';

function fakeStat(mode = 0o100755, isFile = true): Stats {
  return {
    mode,
    isFile: () => isFile,
  } as unknown as Stats;
}

function linuxDeps(
  overrides: Partial<ExecutionPolicyRuntimeDeps> = {},
): ExecutionPolicyRuntimeDeps {
  return {
    platform: 'linux',
    statSync: vi.fn(() =>
      fakeStat(),
    ) as unknown as typeof import('node:fs').statSync,
    accessSync: vi.fn(),
    mkdirSync: vi.fn() as unknown as typeof import('node:fs').mkdirSync,
    canonicalizePath: (p: string) => p,
    ...overrides,
  };
}

describe('shell-execution-policy', () => {
  describe('resolveCommandExecutionPolicyFromEnv', () => {
    it('returns undefined when disabled or unset (default behavior)', () => {
      expect(resolveCommandExecutionPolicyFromEnv({})).toBeUndefined();
      expect(
        resolveCommandExecutionPolicyFromEnv({
          [EXECUTION_POLICY_ENABLED_ENV]: '',
        }),
      ).toBeUndefined();
      expect(
        resolveCommandExecutionPolicyFromEnv({
          [EXECUTION_POLICY_ENABLED_ENV]: '0',
        }),
      ).toBeUndefined();
      expect(
        resolveCommandExecutionPolicyFromEnv({
          [EXECUTION_POLICY_ENABLED_ENV]: 'false',
        }),
      ).toBeUndefined();
    });

    it('throws on invalid boolean switch (fail-closed)', () => {
      expect(() =>
        resolveCommandExecutionPolicyFromEnv({
          [EXECUTION_POLICY_ENABLED_ENV]: 'maybe',
        }),
      ).toThrow(
        /Invalid boolean value "maybe" for QWEN_CODE_EXECUTION_POLICY_ENABLED/,
      );
    });

    it('throws on unsupported filesystem mode', () => {
      expect(() =>
        resolveCommandExecutionPolicyFromEnv({
          [EXECUTION_POLICY_ENABLED_ENV]: '1',
          [EXECUTION_POLICY_FILESYSTEM_ENV]: 'read-write',
        }),
      ).toThrow(/Unsupported QWEN_CODE_EXECUTION_POLICY_FILESYSTEM/);
    });

    it('parses enabled policy with writablePaths, tempDir, and bwrapPath', () => {
      const policy = resolveCommandExecutionPolicyFromEnv({
        [EXECUTION_POLICY_ENABLED_ENV]: '1',
        [EXECUTION_POLICY_WRITABLE_PATHS_ENV]: [
          '/workspace/sessions/s1/data',
          ' /workspace/sessions/s1/artifacts ',
        ].join(path.delimiter),
        [EXECUTION_POLICY_TEMP_DIR_ENV]: '/workspace/sessions/s1/.tmp',
        [EXECUTION_POLICY_BWRAP_PATH_ENV]: '/usr/local/bin/bwrap',
      });

      expect(policy).toEqual({
        enabled: true,
        filesystem: 'read-only',
        writablePaths: [
          '/workspace/sessions/s1/data',
          '/workspace/sessions/s1/artifacts',
        ],
        tempDir: '/workspace/sessions/s1/.tmp',
        bwrapPath: '/usr/local/bin/bwrap',
        failClosed: true,
      });
    });
  });

  describe('wrapCommandWithExecutionPolicy', () => {
    const baseLaunch = {
      executable: '/bin/bash',
      args: ['-c', 'python3 script.py'],
      cwd: '/workspace/sessions/s1',
      env: {
        PATH: '/usr/bin:/bin',
        HOME: '/root',
        QWEN_SERVER_TOKEN: 'secret-token',
        [EXECUTION_POLICY_ENABLED_ENV]: '1',
        [EXECUTION_POLICY_WRITABLE_PATHS_ENV]: '/workspace/sessions/s1',
      },
    };

    it('masks files and directories after binding outputs and before chdir', () => {
      const file = '/workspace/private, notes:1';
      const dir = '/workspace/config';
      const env = {
        [EXECUTION_POLICY_ENABLED_ENV]: '1',
        [EXECUTION_POLICY_MASKED_PATHS_ENV]: JSON.stringify([file, dir, file]),
        [EXECUTION_POLICY_WRITABLE_PATHS_ENV]: '/workspace/out',
      };
      const wrapped = wrapCommandWithExecutionPolicy(
        { ...baseLaunch, env },
        undefined,
        linuxDeps({
          processEnv: env,
          statSync: ((p: string) => ({
            ...fakeStat(),
            isDirectory: () => p === dir,
            nlink: 1,
          })) as unknown as typeof import('node:fs').statSync,
        }),
      );
      expect(wrapped.env[EXECUTION_POLICY_MASKED_PATHS_ENV]).toBeUndefined();
      expect(
        wrapped.args.slice(
          wrapped.args.indexOf('--bind'),
          wrapped.args.indexOf('--chdir'),
        ),
      ).toEqual([
        '--bind',
        '/workspace/out',
        '/workspace/out',
        '--ro-bind',
        '/dev/null',
        file,
        '--tmpfs',
        dir,
        '--remount-ro',
        dir,
      ]);
    });

    it.each(['not json', 'null', 'true', '[2]'])(
      'rejects invalid mask configuration %s',
      (raw) => {
        expect(() =>
          resolveCommandExecutionPolicyFromEnv({
            [EXECUTION_POLICY_ENABLED_ENV]: '1',
            [EXECUTION_POLICY_MASKED_PATHS_ENV]: raw,
          }),
        ).toThrow();
      },
    );

    it('rejects ambiguous and conflicting masks before creating directories', () => {
      const mkdirSync = vi.fn();
      const policy: CommandExecutionPolicy = {
        enabled: true,
        filesystem: 'read-only',
        writablePaths: ['/out'],
        tempCwdSubdir: 'scratch',
        failClosed: true,
      };
      const deps = linuxDeps({
        mkdirSync: mkdirSync as unknown as typeof import('node:fs').mkdirSync,
        canonicalizePath: (p) => (p === '/link' ? '/original' : p),
        statSync: ((p: string) => ({
          ...fakeStat(),
          isDirectory: () => false,
          nlink: p === '/hardlink' ? 2 : 1,
        })) as unknown as typeof import('node:fs').statSync,
      });
      for (const maskedPaths of [
        ['/'],
        ['relative'],
        ['/proc/x'],
        ['/tmp/x'],
        ['/dev/null'],
        ['/sys'],
        ['/workspace'],
        ['/out'],
        ['/out/x'],
        ['/a', '/a/b'],
        ['/a/b', '/a'],
        ['/link'],
        ['/hardlink'],
        ['/x/../secret'],
        [baseLaunch.cwd + '/scratch/private'],
      ]) {
        expect(() =>
          wrapCommandWithExecutionPolicy(
            baseLaunch,
            { ...policy, maskedPaths },
            deps,
          ),
        ).toThrow(/maskedPaths/);
      }
      expect(mkdirSync).not.toHaveBeenCalled();
    });

    it.each(['darwin', 'win32'] as const)(
      'never silently drops masks on %s',
      (platform) => {
        expect(() =>
          wrapCommandWithExecutionPolicy(
            baseLaunch,
            {
              enabled: true,
              filesystem: 'read-only',
              writablePaths: [],
              maskedPaths: ['/private'],
              failClosed: false,
            },
            { platform },
          ),
        ).toThrow(/not supported/);
      },
    );

    it('is a zero-side-effect no-op when disabled across all platforms', () => {
      for (const platform of ['linux', 'darwin', 'win32'] as const) {
        const statSpy = vi.fn();
        const result = wrapCommandWithExecutionPolicy(baseLaunch, undefined, {
          platform,
          processEnv: {},
          statSync: statSpy as unknown as typeof import('node:fs').statSync,
        });
        expect(result.isolated).toBe(false);
        expect(result.executable).toBe('/bin/bash');
        expect(result.args).toEqual(['-c', 'python3 script.py']);
        expect(statSpy).not.toHaveBeenCalled();
      }
    });

    it('wraps command in bwrap on Linux with read-only root, writable bind mounts, /dev/shm isolation, and env scrubbing', () => {
      const policy: CommandExecutionPolicy = {
        enabled: true,
        filesystem: 'read-only',
        writablePaths: [
          '/workspace/sessions/s1/artifacts',
          '/workspace/sessions/s1/artifacts', // duplicate should be deduplicated
        ],
        tempDir: '/workspace/sessions/s1/.tmp',
        failClosed: true,
      };

      const wrapped = wrapCommandWithExecutionPolicy(
        {
          ...baseLaunch,
          env: {
            ...baseLaunch.env,
            TMPDIR: '/worker/tmp',
            TEMP: '/hidden',
            TMP: '/old',
          },
        },
        policy,
        linuxDeps(),
      );

      expect(wrapped.env).toMatchObject({
        TMPDIR: '/tmp',
        TMP: '/tmp',
        TEMP: '/tmp',
      });
      expect(wrapped.isolated).toBe(true);
      expect(wrapped.executable).toBe('/usr/bin/bwrap');
      expect(wrapped.args).toEqual([
        '--unshare-user',
        '--cap-drop',
        'ALL',
        '--die-with-parent',
        '--ro-bind',
        '/',
        '/',
        '--dev-bind',
        '/dev',
        '/dev',
        '--tmpfs',
        '/dev/shm',
        '--bind',
        '/workspace/sessions/s1/.tmp',
        '/tmp',
        '--bind',
        '/workspace/sessions/s1/artifacts',
        '/workspace/sessions/s1/artifacts',
        '--chdir',
        '/workspace/sessions/s1',
        '--',
        '/bin/bash',
        '-c',
        'python3 script.py',
      ]);
      // Preserves HOME and PATH while scrubbing operator switches and control-plane tokens
      expect(wrapped.env['HOME']).toBe('/root');
      expect(wrapped.env['PATH']).toBe('/usr/bin:/bin');
      expect(wrapped.env['QWEN_SERVER_TOKEN']).toBeUndefined();
      expect(wrapped.env[EXECUTION_POLICY_ENABLED_ENV]).toBeUndefined();
      expect(wrapped.env[EXECUTION_POLICY_WRITABLE_PATHS_ENV]).toBeUndefined();
    });

    it('fails closed on macOS and Windows when enabled', () => {
      const policy: CommandExecutionPolicy = {
        enabled: true,
        filesystem: 'read-only',
        writablePaths: ['/workspace/sessions/s1'],
        failClosed: true,
      };

      for (const platform of ['darwin', 'win32'] as const) {
        expect(() =>
          wrapCommandWithExecutionPolicy(baseLaunch, policy, { platform }),
        ).toThrow(new RegExp(`not supported on platform "${platform}"`));
      }
    });

    it('rejects filesystem root in writablePaths or tempDir', () => {
      expect(() =>
        wrapCommandWithExecutionPolicy(
          baseLaunch,
          {
            enabled: true,
            filesystem: 'read-only',
            writablePaths: ['/'],
            failClosed: true,
          },
          linuxDeps(),
        ),
      ).toThrow(/filesystem root cannot be writable/);

      expect(() =>
        wrapCommandWithExecutionPolicy(
          baseLaunch,
          {
            enabled: true,
            filesystem: 'read-only',
            writablePaths: [],
            tempDir: '/',
            failClosed: true,
          },
          linuxDeps(),
        ),
      ).toThrow(/filesystem root cannot be writable/);
    });

    it('rejects relative writablePaths and NUL bytes', () => {
      expect(() =>
        wrapCommandWithExecutionPolicy(
          baseLaunch,
          {
            enabled: true,
            filesystem: 'read-only',
            writablePaths: ['relative/dir'],
            failClosed: true,
          },
          linuxDeps(),
        ),
      ).toThrow(/absolute POSIX path/);

      expect(() =>
        wrapCommandWithExecutionPolicy(
          baseLaunch,
          {
            enabled: true,
            filesystem: 'read-only',
            writablePaths: ['/workspace/bad\0path'],
            failClosed: true,
          },
          linuxDeps(),
        ),
      ).toThrow(/without NUL bytes/);
    });

    it('fails closed when bwrap is missing, not executable, or setuid/setgid', () => {
      const policy: CommandExecutionPolicy = {
        enabled: true,
        filesystem: 'read-only',
        writablePaths: ['/workspace/sessions/s1'],
        failClosed: true,
      };

      expect(() =>
        wrapCommandWithExecutionPolicy(
          baseLaunch,
          policy,
          linuxDeps({
            statSync: vi.fn(() => {
              throw new Error('ENOENT');
            }) as unknown as typeof import('node:fs').statSync,
          }),
        ),
      ).toThrow(/requires an executable, non-setuid bwrap binary/);

      expect(() =>
        wrapCommandWithExecutionPolicy(
          baseLaunch,
          policy,
          linuxDeps({
            statSync: vi.fn(() =>
              fakeStat(0o104755),
            ) as unknown as typeof import('node:fs').statSync,
          }),
        ),
      ).toThrow(/must not have setuid or setgid/);

      expect(() =>
        wrapCommandWithExecutionPolicy(
          baseLaunch,
          policy,
          linuxDeps({
            statSync: vi.fn(() =>
              fakeStat(0o102755),
            ) as unknown as typeof import('node:fs').statSync,
          }),
        ),
      ).toThrow(/must not have setuid or setgid/);

      expect(() =>
        wrapCommandWithExecutionPolicy(
          baseLaunch,
          policy,
          linuxDeps({
            statSync: vi.fn(() =>
              fakeStat(0o040755, false),
            ) as unknown as typeof import('node:fs').statSync,
          }),
        ),
      ).toThrow(/not a regular file/);

      expect(() =>
        wrapCommandWithExecutionPolicy(
          baseLaunch,
          policy,
          linuxDeps({
            accessSync: vi.fn(() => {
              throw new Error('EACCES');
            }),
          }),
        ),
      ).toThrow(/requires an executable, non-setuid bwrap binary/);
    });

    it('always wraps even if launch.executable points to bwrap (no spoofable bypass)', () => {
      const policy: CommandExecutionPolicy = {
        enabled: true,
        filesystem: 'read-only',
        writablePaths: ['/workspace/sessions/s1'],
        failClosed: true,
      };

      const wrapped = wrapCommandWithExecutionPolicy(
        {
          ...baseLaunch,
          executable: '/usr/bin/bwrap',
          args: ['--bind', '/', '/', '--', '/bin/true'],
        },
        policy,
        linuxDeps(),
      );

      expect(wrapped.isolated).toBe(true);
      expect(wrapped.executable).toBe('/usr/bin/bwrap');
      expect(wrapped.args.slice(0, 6)).toEqual([
        '--unshare-user',
        '--cap-drop',
        'ALL',
        '--die-with-parent',
        '--ro-bind',
        '/',
      ]);
      expect(wrapped.args.slice(-7)).toEqual([
        '--',
        '/usr/bin/bwrap',
        '--bind',
        '/',
        '/',
        '--',
        '/bin/true',
      ]);
      expect(wrapped.env['QWEN_SERVER_TOKEN']).toBeUndefined();
    });

    it('isolates per-session cwd subdirectories and tempDir across concurrent sessions', () => {
      const env: NodeJS.ProcessEnv = {
        [EXECUTION_POLICY_ENABLED_ENV]: '1',
        [EXECUTION_POLICY_WRITABLE_CWD_SUBDIRS_ENV]: [
          'artifacts',
          'dataanalyze',
        ].join(path.delimiter),
        [EXECUTION_POLICY_TEMP_CWD_SUBDIR_ENV]: '.tmp',
        [EXECUTION_POLICY_WRITABLE_ROOTS_ENV]: '/mnt/workspace',
      };
      const mkdirSpy = vi.fn() as unknown as typeof import('node:fs').mkdirSync;
      const deps = linuxDeps({ processEnv: env, mkdirSync: mkdirSpy });

      const sessionA = wrapCommandWithExecutionPolicy(
        { ...baseLaunch, cwd: '/mnt/workspace/w/agent/sessions/sA' },
        undefined,
        deps,
      );
      const sessionB = wrapCommandWithExecutionPolicy(
        { ...baseLaunch, cwd: '/mnt/workspace/w/agent/sessions/sB' },
        undefined,
        deps,
      );

      expect(sessionA.args).toContain(
        '/mnt/workspace/w/agent/sessions/sA/artifacts',
      );
      expect(sessionA.args).toContain(
        '/mnt/workspace/w/agent/sessions/sA/dataanalyze',
      );
      expect(sessionA.args).toContain(
        '/mnt/workspace/w/agent/sessions/sA/.tmp',
      );
      expect(sessionA.args).not.toContain(
        '/mnt/workspace/w/agent/sessions/sB/artifacts',
      );

      expect(sessionB.args).toContain(
        '/mnt/workspace/w/agent/sessions/sB/artifacts',
      );
      expect(sessionB.args).toContain(
        '/mnt/workspace/w/agent/sessions/sB/.tmp',
      );
      expect(sessionB.args).not.toContain(
        '/mnt/workspace/w/agent/sessions/sA/artifacts',
      );
      expect(mkdirSpy).toHaveBeenCalledWith(
        '/mnt/workspace/w/agent/sessions/sA/artifacts',
        { recursive: true },
      );
    });

    it('anchors writableCwdSubdirs and tempCwdSubdir to sessionRoot even when command cwd is a subdirectory', () => {
      const mkdirSpy = vi.fn() as unknown as typeof import('node:fs').mkdirSync;
      const policy: CommandExecutionPolicy = {
        enabled: true,
        filesystem: 'read-only',
        sessionRoot: '/mnt/workspace/sessions/sA',
        writablePaths: [],
        writableCwdSubdirs: ['artifacts', 'dataanalyze'],
        tempCwdSubdir: '.tmp',
        writableRootPrefixes: ['/mnt/workspace/sessions'],
        failClosed: true,
      };

      const wrapped = wrapCommandWithExecutionPolicy(
        { ...baseLaunch, cwd: '/mnt/workspace/sessions/sA/analysis' },
        policy,
        linuxDeps({ mkdirSync: mkdirSpy }),
      );

      expect(wrapped.args).toContain('/mnt/workspace/sessions/sA/artifacts');
      expect(wrapped.args).toContain('/mnt/workspace/sessions/sA/dataanalyze');
      expect(wrapped.args).toContain('/mnt/workspace/sessions/sA/.tmp');
      expect(wrapped.args).not.toContain(
        '/mnt/workspace/sessions/sA/analysis/artifacts',
      );
      const chdirIdx = wrapped.args.indexOf('--chdir');
      expect(wrapped.args[chdirIdx + 1]).toBe(
        '/mnt/workspace/sessions/sA/analysis',
      );
      expect(mkdirSpy).not.toHaveBeenCalledWith(
        '/mnt/workspace/sessions/sA/analysis/artifacts',
        expect.anything(),
      );
    });

    it('rejects cwd outside writableRootPrefixes, .. traversal, symlink-to-baseDir, and creates no dirs on failure', () => {
      const mkdirSpy = vi.fn() as unknown as typeof import('node:fs').mkdirSync;
      const policy: CommandExecutionPolicy = {
        enabled: true,
        filesystem: 'read-only',
        writablePaths: [],
        writableCwdSubdirs: ['artifacts'],
        writableRootPrefixes: ['/mnt/workspace'],
        failClosed: true,
      };

      expect(() =>
        wrapCommandWithExecutionPolicy(
          { ...baseLaunch, cwd: '/root/.qwen' },
          policy,
          linuxDeps({ mkdirSync: mkdirSpy }),
        ),
      ).toThrow(/outside configured writableRootPrefixes/);

      expect(() =>
        wrapCommandWithExecutionPolicy(
          { ...baseLaunch, cwd: '/mnt/workspace/sessions/s1' },
          { ...policy, writableCwdSubdirs: ['../.data-agent'] },
          linuxDeps({ mkdirSync: mkdirSpy }),
        ),
      ).toThrow(/stay strictly within/);

      expect(() =>
        wrapCommandWithExecutionPolicy(
          { ...baseLaunch, cwd: '/mnt/workspace/sessions/s1' },
          policy,
          linuxDeps({
            mkdirSync: mkdirSpy,
            canonicalizePath: (p) =>
              p === '/mnt/workspace/sessions/s1/artifacts' ? '/root/.qwen' : p,
          }),
        ),
      ).toThrow(/strict subdirectory/);

      expect(() =>
        wrapCommandWithExecutionPolicy(
          { ...baseLaunch, cwd: '/mnt/workspace/sessions/s1' },
          { ...policy, writableCwdSubdirs: ['valid_first', 'self_link'] },
          linuxDeps({
            mkdirSync: mkdirSpy,
            canonicalizePath: (p) =>
              p === '/mnt/workspace/sessions/s1/self_link'
                ? '/mnt/workspace/sessions/s1'
                : p,
          }),
        ),
      ).toThrow(/strict subdirectory/);

      expect(mkdirSpy).not.toHaveBeenCalled();
    });
    it.each([
      { writablePaths: ['/workspace/out', '/workspace/out/data'] },
      { writablePaths: ['/workspace/out'], tempDir: '/workspace/out/scratch' },
      { writableCwdSubdirs: ['out/data', 'out'] },
      { writableCwdSubdirs: ['out'], tempCwdSubdir: 'out' },
      { writableCwdSubdirs: ['out'], tempCwdSubdir: 'out/tmp' },
      { writablePaths: ['/workspace'], writableCwdSubdirs: ['out'] },
    ])(
      'rejects overlapping mount sources before creating directories: %j',
      (grants) => {
        const deps = linuxDeps();
        expect(() =>
          wrapCommandWithExecutionPolicy(
            baseLaunch,
            {
              enabled: true,
              filesystem: 'read-only',
              failClosed: true,
              writablePaths: [],
              ...grants,
            },
            deps,
          ),
        ).toThrow(/overlap/);
        expect(deps.mkdirSync).not.toHaveBeenCalled();
      },
    );

    it.each([
      { writablePaths: ['/workspace/link'] },
      { tempDir: '/workspace/link' },
      { writableCwdSubdirs: ['link'] },
      { tempCwdSubdir: 'link' },
      { sessionRoot: '/workspace/link' },
    ])(
      'rejects symbolic links even when the target stays inside a prefix: %j',
      (grants) => {
        const deps = linuxDeps({
          canonicalizePath: (file) => file.replace(/[/]link$/, '/other'),
        });
        expect(() =>
          wrapCommandWithExecutionPolicy(
            baseLaunch,
            {
              enabled: true,
              filesystem: 'read-only',
              failClosed: true,
              writablePaths: [],
              writableRootPrefixes: ['/workspace'],
              ...grants,
            },
            deps,
          ),
        ).toThrow(/symbolic links/);
        expect(deps.mkdirSync).not.toHaveBeenCalled();
      },
    );

    it.each([
      { writablePaths: ['/different/out'] },
      { tempDir: '/different/scratch' },
    ])('applies prefixes to absolute mounts: %j', (grants) => {
      const deps = linuxDeps();
      expect(() =>
        wrapCommandWithExecutionPolicy(
          baseLaunch,
          {
            enabled: true,
            filesystem: 'read-only',
            failClosed: true,
            writablePaths: [],
            writableRootPrefixes: ['/workspace'],
            ...grants,
          },
          deps,
        ),
      ).toThrow(/writableRootPrefixes/);
      expect(deps.mkdirSync).not.toHaveBeenCalled();
    });

    it('refuses to shadow the working directory with the temporary mount', () => {
      const deps = linuxDeps();
      expect(() =>
        wrapCommandWithExecutionPolicy(
          { ...baseLaunch, cwd: '/tmp/session' },
          {
            enabled: true,
            filesystem: 'read-only',
            failClosed: true,
            writablePaths: [],
            tempCwdSubdir: 'scratch',
          },
          deps,
        ),
      ).toThrow(/under \/tmp/);
      expect(deps.mkdirSync).not.toHaveBeenCalled();
    });

    it('requires static grants to exist before creating the session directories', () => {
      const deps = linuxDeps({
        statSync: vi.fn((entry) => {
          if (entry === '/work/missing') throw new Error('ENOENT');
          return fakeStat();
        }) as unknown as typeof import('node:fs').statSync,
      });
      expect(() =>
        wrapCommandWithExecutionPolicy(
          baseLaunch,
          {
            enabled: true,
            filesystem: 'read-only',
            failClosed: true,
            writablePaths: ['/work/missing'],
            tempCwdSubdir: 'scratch',
          },
          deps,
        ),
      ).toThrow(/ENOENT/);
      expect(deps.mkdirSync).not.toHaveBeenCalled();
    });
  });

  describe('resolveSessionExecutionPolicy', () => {
    it('returns undefined when disabled, anchors env policy to sessionRoot, and preserves explicit sessionRoot', () => {
      expect(
        resolveSessionExecutionPolicy(undefined, '/mnt/workspace/sA', {}),
      ).toBeUndefined();

      const env: NodeJS.ProcessEnv = {
        [EXECUTION_POLICY_ENABLED_ENV]: '1',
        [EXECUTION_POLICY_WRITABLE_CWD_SUBDIRS_ENV]: 'artifacts',
      };
      const anchoredA = resolveSessionExecutionPolicy(
        undefined,
        '/mnt/workspace/sA',
        env,
      );
      const anchoredB = resolveSessionExecutionPolicy(
        undefined,
        '/mnt/workspace/sB',
        env,
      );
      expect(anchoredA?.sessionRoot).toBe('/mnt/workspace/sA');
      expect(anchoredB?.sessionRoot).toBe('/mnt/workspace/sB');

      const explicitWithRoot: CommandExecutionPolicy = {
        enabled: true,
        filesystem: 'read-only',
        sessionRoot: '/mnt/workspace/fixed',
        writablePaths: [],
        failClosed: true,
      };
      expect(
        resolveSessionExecutionPolicy(
          explicitWithRoot,
          '/mnt/workspace/other',
          {},
        )?.sessionRoot,
      ).toBe('/mnt/workspace/fixed');
    });

    it('never allows explicit { enabled: false } to suppress an operator-enabled env policy', () => {
      const env: NodeJS.ProcessEnv = {
        [EXECUTION_POLICY_ENABLED_ENV]: '1',
        [EXECUTION_POLICY_WRITABLE_CWD_SUBDIRS_ENV]: 'artifacts',
      };
      const disabledExplicit: CommandExecutionPolicy = {
        enabled: false,
        filesystem: 'read-only',
        writablePaths: [],
        failClosed: true,
      };
      const active = resolveActiveExecutionPolicy(disabledExplicit, env);
      expect(active?.enabled).toBe(true);
      expect(active?.writableCwdSubdirs).toEqual(['artifacts']);
    });

    it('rejects group/world-writable bwrap binary or bwrap inside a writable directory', () => {
      const launch = {
        executable: '/bin/bash',
        args: ['-c', 'echo hi'],
        cwd: '/mnt/workspace/sessions/s1',
        env: { PATH: '/usr/bin:/bin' },
      };
      const deps: ExecutionPolicyRuntimeDeps = {
        platform: 'linux',
        statSync: (() => fakeStat(0o100755)) as never,
        accessSync: (() => undefined) as never,
        mkdirSync: (() => undefined) as never,
        canonicalizePath: (p) => p,
      };
      const policy: CommandExecutionPolicy = {
        enabled: true,
        filesystem: 'read-only',
        writablePaths: ['/mnt/workspace/artifacts'],
        bwrapPath: '/usr/bin/bwrap',
        failClosed: true,
      };
      expect(() =>
        wrapCommandWithExecutionPolicy(launch, policy, {
          ...deps,
          statSync: (() => fakeStat(0o100775)) as never,
        }),
      ).toThrow(/group-writable or world-writable/);

      expect(() =>
        wrapCommandWithExecutionPolicy(
          launch,
          {
            ...policy,
            bwrapPath: '/mnt/workspace/artifacts/bwrap',
          },
          deps,
        ),
      ).toThrow(/must not reside inside a writable directory/);
    });

    it('scrubs all operator env keys and all control-plane tokens from child env', () => {
      const envWithAllSecrets: Record<string, string> = {
        PATH: '/usr/bin:/bin',
        QWEN_SERVER_TOKEN: 'srv-secret',
        QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN: 'guard',
        qwen_code_private_acp_capability: 'internal',
        qwen_code_execution_policy_bwrap_path: '/override',
        QWEN_DAEMON_TOKEN: 'daemon-secret',
        QWEN_MANAGED_RUNTIME_BROKER_TOKEN: 'broker-secret',
      };
      for (const key of EXECUTION_POLICY_OPERATOR_ENV_KEYS) {
        envWithAllSecrets[key] = 'operator-val';
      }
      const wrapped = wrapCommandWithExecutionPolicy(
        {
          executable: '/bin/bash',
          args: ['-c', 'env'],
          cwd: '/mnt/workspace/sessions/s1',
          env: envWithAllSecrets,
        },
        {
          enabled: true,
          filesystem: 'read-only',
          writablePaths: ['/mnt/workspace/artifacts'],
          failClosed: true,
        },
        {
          platform: 'linux',
          statSync: (() => fakeStat(0o100755)) as never,
          accessSync: (() => undefined) as never,
          mkdirSync: (() => undefined) as never,
          canonicalizePath: (p) => p,
        },
      );

      expect(wrapped.env['PATH']).toBe('/usr/bin:/bin');
      expect(wrapped.env['QWEN_SERVER_TOKEN']).toBeUndefined();
      expect(wrapped.env['QWEN_DAEMON_TOKEN']).toBeUndefined();
      expect(
        wrapped.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'],
      ).toBeUndefined();
      expect(wrapped.env['qwen_code_private_acp_capability']).toBeUndefined();
      expect(
        wrapped.env['qwen_code_execution_policy_bwrap_path'],
      ).toBeUndefined();
      expect(wrapped.env['QWEN_MANAGED_RUNTIME_BROKER_TOKEN']).toBeUndefined();
      for (const key of EXECUTION_POLICY_OPERATOR_ENV_KEYS) {
        expect(wrapped.env[key]).toBeUndefined();
      }
    });
  });
});
