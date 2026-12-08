/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import {
  getSystemInfo,
  getExtendedSystemInfo,
  getGitVersion,
  getNpmVersion,
  probeNpmVersion,
  getSandboxEnv,
  getIdeClientName,
} from './systemInfo.js';
import type { CommandContext } from './commands/types.js';
import { createMockCommandContext } from '../test-utils/mockCommandContext.js';
import type * as child_process from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IdeClient } from '@qwen-code/qwen-code-core';
import * as versionUtils from '../utils/version.js';

// `getNpmVersion` / `getGitVersion` use `execFile` callback-style. Mock
// the named export via `vi.hoisted` so the spy reference is the same one
// the module imports — the synchronous factory return ensures the mock is
// applied before `systemInfo.ts` evaluates its imports.
const { mockedExecFile } = vi.hoisted(() => ({
  mockedExecFile: vi.fn(),
}));
vi.mock('node:child_process', async () => {
  const actual =
    await vi.importActual<typeof import('node:child_process')>(
      'node:child_process',
    );
  return {
    ...actual,
    default: { ...actual, execFile: mockedExecFile },
    execFile: mockedExecFile,
  };
});

type ExecFileCb = (err: Error | null, stdout: string, stderr: string) => void;
const setExecFileStdout = (stdout: string) => {
  mockedExecFile.mockImplementation(((
    _file: string,
    _args: readonly string[],
    _options: object,
    callback: ExecFileCb,
  ) => {
    callback(null, stdout, '');
    return {};
  }) as unknown as typeof child_process.execFile);
};
const setExecFileError = (err: Error) => {
  mockedExecFile.mockImplementation(((
    _file: string,
    _args: readonly string[],
    _options: object,
    callback: ExecFileCb,
  ) => {
    callback(err, '', '');
    return {};
  }) as unknown as typeof child_process.execFile);
};

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    default: {
      ...actual,
      release: vi.fn(),
    },
  };
});

vi.mock('../utils/version.js', () => ({
  getCliVersion: vi.fn(),
}));

vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    IdeClient: {
      getInstance: vi.fn(),
    },
  };
});

const { mockGetTuiRendererOfRecord } = vi.hoisted(() => ({
  mockGetTuiRendererOfRecord: vi.fn(
    (): 'ink' | 'opentui' | undefined => undefined,
  ),
}));
vi.mock('./tui-renderer-of-record.js', () => ({
  getTuiRendererOfRecord: mockGetTuiRendererOfRecord,
}));

describe('systemInfo', () => {
  let mockContext: CommandContext;
  const originalPlatform = process.platform;
  const originalArch = process.arch;
  const originalVersion = process.version;
  const originalEnv = { ...process.env };

  beforeEach(() => {
    mockContext = createMockCommandContext({
      services: {
        config: {
          getModel: vi.fn().mockReturnValue('test-model'),
          getIdeMode: vi.fn().mockReturnValue(true),
          getSessionId: vi.fn().mockReturnValue('test-session-id'),
          getAuthType: vi.fn().mockReturnValue('test-auth'),
          getProxy: vi.fn().mockReturnValue(undefined),
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            baseUrl: 'https://api.openai.com',
          }),
        },
        settings: {
          merged: {
            security: {
              auth: {
                selectedType: 'test-auth',
              },
            },
          },
        },
      },
    } as unknown as CommandContext);

    vi.mocked(versionUtils.getCliVersion).mockResolvedValue('test-version');
    setExecFileStdout('10.0.0');
    vi.mocked(os.release).mockReturnValue('22.0.0');
    process.env['GOOGLE_CLOUD_PROJECT'] = 'test-gcp-project';
    Object.defineProperty(process, 'platform', {
      value: 'test-os',
    });
    Object.defineProperty(process, 'arch', {
      value: 'x64',
    });
    Object.defineProperty(process, 'version', {
      value: 'v20.0.0',
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    Object.defineProperty(process, 'platform', {
      value: originalPlatform,
    });
    Object.defineProperty(process, 'arch', {
      value: originalArch,
    });
    Object.defineProperty(process, 'version', {
      value: originalVersion,
    });
    process.env = originalEnv;
    vi.clearAllMocks();
    vi.resetAllMocks();
  });

  describe('getNpmVersion', () => {
    const tempDirs: string[] = [];
    const originalExecPath = process.execPath;

    const makeTempDir = () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-sysinfo-npm-'));
      tempDirs.push(dir);
      return dir;
    };

    const createFile = (filePath: string) => {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, '', 'utf-8');
    };

    afterEach(() => {
      Object.defineProperty(process, 'execPath', {
        value: originalExecPath,
        configurable: true,
      });
      while (tempDirs.length > 0) {
        fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
      }
    });

    it('should return npm version when available', async () => {
      setExecFileStdout('10.0.0\n');
      const version = await getNpmVersion();
      expect(version).toBe('10.0.0');
    });

    it('should return unknown when npm command fails', async () => {
      setExecFileError(new Error('npm not found'));
      const version = await getNpmVersion();
      expect(version).toBe('unknown');
    });

    it('should return unknown instead of rejecting when execFile throws synchronously', async () => {
      mockedExecFile.mockImplementation((() => {
        const err = new Error('spawn EINVAL') as NodeJS.ErrnoException;
        err.code = 'EINVAL';
        throw err;
      }) as unknown as typeof child_process.execFile);

      const version = await getNpmVersion();
      expect(version).toBe('unknown');
    });

    it('should fall back to node + npm-cli.js from PATH on Windows when bare npm fails with ENOENT', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const nodeDir = makeTempDir();
      const npmCmd = path.join(nodeDir, 'npm.cmd');
      const npmCli = path.join(
        nodeDir,
        'node_modules',
        'npm',
        'bin',
        'npm-cli.js',
      );
      createFile(npmCmd);
      createFile(npmCli);
      process.env = { ...originalEnv, PATH: `"${nodeDir}"` };
      delete process.env['Path'];
      delete process.env['npm_execpath'];

      mockedExecFile.mockImplementation(((
        file: string,
        args: readonly string[],
        options: { shell?: boolean },
        callback: ExecFileCb,
      ) => {
        expect(options.shell).toBeUndefined();
        if (file === 'npm') {
          const err = new Error('spawn npm ENOENT') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          callback(err, '', '');
        } else if (
          file === process.execPath &&
          args[0] === npmCli &&
          args[1] === '--version'
        ) {
          callback(null, '12.2.3\n', '');
        } else {
          callback(
            new Error(`unexpected execFile: ${file} ${args.join(' ')}`),
            '',
            '',
          );
        }
        return {};
      }) as unknown as typeof child_process.execFile);

      const version = await getNpmVersion();
      expect(version).toBe('12.2.3');
    });

    it('should fall back to npm-cli.js alongside process.execPath on Windows when PATH only has a shim', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const shimDir = makeTempDir();
      const runtimeDir = makeTempDir();
      createFile(path.join(shimDir, 'npm.cmd'));
      const npmCli = path.join(
        runtimeDir,
        'node_modules',
        'npm',
        'bin',
        'npm-cli.js',
      );
      createFile(npmCli);
      Object.defineProperty(process, 'execPath', {
        value: path.join(runtimeDir, 'node.exe'),
        configurable: true,
      });
      process.env = { ...originalEnv, Path: shimDir };
      delete process.env['PATH'];
      delete process.env['npm_execpath'];

      mockedExecFile.mockImplementation(((
        file: string,
        args: readonly string[],
        _options: object,
        callback: ExecFileCb,
      ) => {
        if (file === 'npm') {
          const err = new Error('spawn npm ENOENT') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          callback(err, '', '');
        } else if (file === process.execPath && args[0] === npmCli) {
          callback(null, '11.21.3\n', '');
        } else {
          callback(new Error('unexpected call'), '', '');
        }
        return {};
      }) as unknown as typeof child_process.execFile);

      const version = await getNpmVersion();
      expect(version).toBe('11.21.3');
    });

    it('should fall back to npm_execpath on Windows only when it points to npm-cli.js', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const emptyDir = makeTempDir();
      const customNpmDir = makeTempDir();
      const npmCli = path.join(customNpmDir, 'npm-cli.js');
      const pnpmCli = path.join(customNpmDir, 'pnpm.cjs');
      createFile(npmCli);
      createFile(pnpmCli);
      Object.defineProperty(process, 'execPath', {
        value: path.join(emptyDir, 'node.exe'),
        configurable: true,
      });
      process.env = { ...originalEnv, PATH: emptyDir, npm_execpath: pnpmCli };
      delete process.env['Path'];

      // R1-1: Fail only bare `npm` with ENOENT and return a sentinel for
      // `process.execPath`, so deleting the `/npm-cli\.js$/i` filter fails this test.
      mockedExecFile.mockImplementation(((
        file: string,
        args: readonly string[],
        _options: object,
        callback: ExecFileCb,
      ) => {
        if (file === 'npm') {
          const err = new Error('spawn npm ENOENT') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          callback(err, '', '');
        } else if (file === process.execPath && args[0] === pnpmCli) {
          callback(null, '9.9.9\n', '');
        } else if (file === process.execPath && args[0] === npmCli) {
          callback(null, '10.9.8\n', '');
        } else {
          callback(new Error('unexpected call'), '', '');
        }
        return {};
      }) as unknown as typeof child_process.execFile);

      expect(await getNpmVersion()).toBe('unknown');

      process.env['npm_execpath'] = npmCli;
      expect(await getNpmVersion()).toBe('10.9.8');
    });

    it('should prefer npm_execpath over PATH and execPath sibling on Windows', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const runtimeDir = makeTempDir();
      const siblingCli = path.join(
        runtimeDir,
        'node_modules',
        'npm',
        'bin',
        'npm-cli.js',
      );
      createFile(path.join(runtimeDir, 'npm.cmd'));
      createFile(siblingCli);
      const launchingDir = makeTempDir();
      const launchingCli = path.join(launchingDir, 'npm-cli.js');
      createFile(launchingCli);
      Object.defineProperty(process, 'execPath', {
        value: path.join(runtimeDir, 'node.exe'),
        configurable: true,
      });
      process.env = {
        ...originalEnv,
        PATH: runtimeDir,
        npm_execpath: launchingCli,
      };
      delete process.env['Path'];

      mockedExecFile.mockImplementation(((
        file: string,
        args: readonly string[],
        _options: object,
        callback: ExecFileCb,
      ) => {
        if (file === 'npm') {
          const err = new Error('spawn npm ENOENT') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          callback(err, '', '');
        } else if (file === process.execPath && args[0] === launchingCli) {
          callback(null, '11.0.0\n', '');
        } else if (file === process.execPath && args[0] === siblingCli) {
          callback(null, '10.0.0\n', '');
        } else {
          callback(new Error('unexpected call'), '', '');
        }
        return {};
      }) as unknown as typeof child_process.execFile);

      expect(await getNpmVersion()).toBe('11.0.0');
    });

    it('should scan all case-variants of PATH and continue past shim-only entries on Windows', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const emptyDir = makeTempDir();
      const shimOnlyDir = makeTempDir();
      const nodeDir = makeTempDir();
      createFile(path.join(shimOnlyDir, 'npm.cmd'));
      createFile(path.join(nodeDir, 'npm.cmd'));
      const npmCli = path.join(
        nodeDir,
        'node_modules',
        'npm',
        'bin',
        'npm-cli.js',
      );
      createFile(npmCli);
      Object.defineProperty(process, 'execPath', {
        value: path.join(emptyDir, 'node.exe'),
        configurable: true,
      });
      process.env = {
        ...originalEnv,
        PATH: emptyDir,
        Path: `${shimOnlyDir};${nodeDir}`,
      };
      delete process.env['npm_execpath'];

      mockedExecFile.mockImplementation(((
        file: string,
        args: readonly string[],
        _options: object,
        callback: ExecFileCb,
      ) => {
        if (file === 'npm') {
          const err = new Error('spawn npm ENOENT') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          callback(err, '', '');
        } else if (file === process.execPath && args[0] === npmCli) {
          callback(null, '12.2.3\n', '');
        } else {
          callback(new Error('unexpected call'), '', '');
        }
        return {};
      }) as unknown as typeof child_process.execFile);

      expect(await getNpmVersion()).toBe('12.2.3');
    });

    it('should not run Windows fallback on ETIMEDOUT, direct win32 success, or non-Windows failure', async () => {
      const nodeDir = makeTempDir();
      createFile(path.join(nodeDir, 'npm.cmd'));
      createFile(
        path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      );
      process.env = { ...originalEnv, PATH: nodeDir };
      delete process.env['Path'];
      delete process.env['npm_execpath'];

      // 1. ETIMEDOUT on Windows must not spawn a second probe
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const timeoutErr = new Error('timed out') as NodeJS.ErrnoException;
      timeoutErr.code = 'ETIMEDOUT';
      setExecFileError(timeoutErr);
      expect(await getNpmVersion()).toBe('unknown');
      expect(mockedExecFile).toHaveBeenCalledTimes(1);

      // 2. Direct `npm` success on Windows must call execFile only once
      mockedExecFile.mockClear();
      setExecFileStdout('12.1.0\n');
      expect(await getNpmVersion()).toBe('12.1.0');
      expect(mockedExecFile).toHaveBeenCalledTimes(1);

      // 3. Non-Windows ENOENT must not run the Windows fallback
      mockedExecFile.mockClear();
      Object.defineProperty(process, 'platform', { value: 'linux' });
      const enoent = new Error('spawn npm ENOENT') as NodeJS.ErrnoException;
      enoent.code = 'ENOENT';
      setExecFileError(enoent);
      expect(await getNpmVersion()).toBe('unknown');
      expect(mockedExecFile).toHaveBeenCalledTimes(1);
    });

    it('should return unknown on whitespace-only stdout and when getGitVersion throws synchronously', async () => {
      setExecFileStdout('   \n\t  ');
      expect(await getNpmVersion()).toBe('unknown');

      mockedExecFile.mockImplementation((() => {
        const err = new Error('spawn EINVAL') as NodeJS.ErrnoException;
        err.code = 'EINVAL';
        throw err;
      }) as unknown as typeof child_process.execFile);
      expect(await getGitVersion()).toBe('unknown');
    });

    it('should trigger Windows fallback on EINVAL and avoid redundant probe on win32 whitespace stdout (R2-3)', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const nodeDir = makeTempDir();
      createFile(path.join(nodeDir, 'npm.cmd'));
      const npmCli = path.join(
        nodeDir,
        'node_modules',
        'npm',
        'bin',
        'npm-cli.js',
      );
      createFile(npmCli);
      Object.defineProperty(process, 'execPath', {
        value: path.join(nodeDir, 'node.exe'),
        configurable: true,
      });
      process.env = { ...originalEnv, PATH: nodeDir };
      delete process.env['Path'];
      delete process.env['npm_execpath'];

      mockedExecFile.mockImplementation(((
        file: string,
        args: readonly string[],
        _options: object,
        callback: ExecFileCb,
      ) => {
        if (file === 'npm') {
          const err = new Error('spawn npm EINVAL') as NodeJS.ErrnoException;
          err.code = 'EINVAL';
          callback(err, '', '');
        } else if (file === process.execPath && args[0] === npmCli) {
          callback(null, '11.3.0\n', '');
        } else {
          callback(new Error('unexpected call'), '', '');
        }
        return {};
      }) as unknown as typeof child_process.execFile);

      expect(await getNpmVersion()).toBe('11.3.0');
      expect(mockedExecFile).toHaveBeenCalledTimes(2);

      // Whitespace-only stdout on win32 succeeded (no errorCode), so fallback must not spawn.
      mockedExecFile.mockClear();
      setExecFileStdout('   \r\n\t ');
      expect(await getNpmVersion()).toBe('unknown');
      expect(mockedExecFile).toHaveBeenCalledTimes(1);
    });

    it('should subtract elapsed time for the Windows fallback timeout and abort when budget is exhausted (R2-2)', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const nodeDir = makeTempDir();
      createFile(path.join(nodeDir, 'npm.cmd'));
      const npmCli = path.join(
        nodeDir,
        'node_modules',
        'npm',
        'bin',
        'npm-cli.js',
      );
      createFile(npmCli);
      Object.defineProperty(process, 'execPath', {
        value: path.join(nodeDir, 'node.exe'),
        configurable: true,
      });
      process.env = { ...originalEnv, PATH: nodeDir };
      delete process.env['Path'];
      delete process.env['npm_execpath'];

      const observedTimeouts: Array<number | undefined> = [];
      let nowMs = 1_000;
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
      try {
        mockedExecFile.mockImplementation(((
          file: string,
          args: readonly string[],
          options: { timeout?: number },
          callback: ExecFileCb,
        ) => {
          observedTimeouts.push(options.timeout);
          if (file === 'npm') {
            nowMs += 1_200;
            const err = new Error('spawn npm ENOENT') as NodeJS.ErrnoException;
            err.code = 'ENOENT';
            callback(err, '', '');
          } else if (file === process.execPath && args[0] === npmCli) {
            callback(null, '11.4.0\n', '');
          } else {
            callback(new Error('unexpected call'), '', '');
          }
          return {};
        }) as unknown as typeof child_process.execFile);

        expect(await getNpmVersion()).toBe('11.4.0');
        expect(observedTimeouts).toEqual([5_000, 3_800]);

        // Exhausted budget (>= 5000ms) must return ETIMEDOUT without spawning fallback.
        mockedExecFile.mockClear();
        observedTimeouts.length = 0;
        nowMs = 10_000;
        mockedExecFile.mockImplementation(((
          file: string,
          _args: readonly string[],
          options: { timeout?: number },
          callback: ExecFileCb,
        ) => {
          observedTimeouts.push(options.timeout);
          if (file === 'npm') {
            nowMs += 5_000;
            const err = new Error('spawn npm ENOENT') as NodeJS.ErrnoException;
            err.code = 'ENOENT';
            callback(err, '', '');
          } else {
            callback(new Error('fallback should not run'), '', '');
          }
          return {};
        }) as unknown as typeof child_process.execFile);

        expect(await probeNpmVersion()).toEqual({
          version: 'unknown',
          errorCode: 'ETIMEDOUT',
        });
        expect(mockedExecFile).toHaveBeenCalledTimes(1);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('should skip non-existent or self-entrypoint npm_execpath and fall back to PATH (R2-4)', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const nodeDir = makeTempDir();
      createFile(path.join(nodeDir, 'npm.cmd'));
      const pathNpmCli = path.join(
        nodeDir,
        'node_modules',
        'npm',
        'bin',
        'npm-cli.js',
      );
      createFile(pathNpmCli);
      const missingNpmCli = path.join(makeTempDir(), 'npm-cli.js');
      const selfNpmCli = path.join(makeTempDir(), 'npm-cli.js');
      createFile(selfNpmCli);

      Object.defineProperty(process, 'execPath', {
        value: path.join(makeTempDir(), 'node.exe'),
        configurable: true,
      });

      const originalArgv1 = process.argv[1];
      mockedExecFile.mockImplementation(((
        file: string,
        args: readonly string[],
        _options: object,
        callback: ExecFileCb,
      ) => {
        if (file === 'npm') {
          const err = new Error('spawn npm ENOENT') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          callback(err, '', '');
        } else if (file === process.execPath && args[0] === pathNpmCli) {
          callback(null, '11.5.0\n', '');
        } else if (file === process.execPath && args[0] === missingNpmCli) {
          callback(null, '99.0.0\n', '');
        } else if (file === process.execPath && args[0] === selfNpmCli) {
          callback(null, '88.0.0\n', '');
        } else {
          callback(new Error('unexpected call'), '', '');
        }
        return {};
      }) as unknown as typeof child_process.execFile);

      try {
        // 1. Stale/non-existent npm_execpath must be skipped in favor of PATH.
        process.env = {
          ...originalEnv,
          PATH: nodeDir,
          npm_execpath: missingNpmCli,
        };
        delete process.env['Path'];
        expect(await getNpmVersion()).toBe('11.5.0');

        // 2. npm_execpath matching process.argv[1] must be skipped in favor of PATH.
        process.argv[1] = selfNpmCli;
        process.env['npm_execpath'] = selfNpmCli;
        expect(await getNpmVersion()).toBe('11.5.0');
      } finally {
        process.argv[1] = originalArgv1;
      }
    });

    it('should report resolutionFailed when Windows fallback cannot find npm-cli.js (R2-1)', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const shimOnlyDir = makeTempDir();
      createFile(path.join(shimOnlyDir, 'npm.cmd'));
      Object.defineProperty(process, 'execPath', {
        value: path.join(makeTempDir(), 'node.exe'),
        configurable: true,
      });
      process.env = { ...originalEnv, PATH: shimOnlyDir };
      delete process.env['Path'];
      delete process.env['npm_execpath'];

      const enoent = new Error('spawn npm ENOENT') as NodeJS.ErrnoException;
      enoent.code = 'ENOENT';
      setExecFileError(enoent);

      expect(await probeNpmVersion()).toEqual({
        version: 'unknown',
        errorCode: 'ENOENT',
        resolutionFailed: true,
      });
    });

    const npmCliIn = (dir: string) =>
      path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js');

    it('should classify real execFile timeout and non-zero exit shapes without running the Windows fallback (R3-1)', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const nodeDir = makeTempDir();
      createFile(path.join(nodeDir, 'npm.cmd'));
      createFile(npmCliIn(nodeDir));
      process.env = { ...originalEnv, PATH: nodeDir };
      delete process.env['Path'];
      delete process.env['npm_execpath'];

      // Node's real timeout error: `code: null, killed: true, signal: 'SIGTERM'`.
      setExecFileError(
        Object.assign(new Error('Command failed: npm --version'), {
          code: null,
          killed: true,
          signal: 'SIGTERM',
        }),
      );
      expect(await probeNpmVersion()).toEqual({
        version: 'unknown',
        errorCode: 'ETIMEDOUT',
      });
      expect(mockedExecFile).toHaveBeenCalledTimes(1);

      // A non-zero exit carries a numeric `code`.
      mockedExecFile.mockClear();
      setExecFileError(
        Object.assign(new Error('Command failed: npm --version'), {
          code: 1,
          killed: false,
        }),
      );
      expect(await probeNpmVersion()).toEqual({
        version: 'unknown',
        errorCode: 'EEXIT',
      });
      expect(mockedExecFile).toHaveBeenCalledTimes(1);
    });

    it('should resolve npm-cli.js from PATH entries padded with whitespace on Windows (R3-3)', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const shimOnlyDir = makeTempDir();
      const nodeDir = makeTempDir();
      createFile(path.join(shimOnlyDir, 'npm.cmd'));
      createFile(path.join(nodeDir, 'npm.cmd'));
      const npmCli = npmCliIn(nodeDir);
      createFile(npmCli);
      Object.defineProperty(process, 'execPath', {
        value: path.join(makeTempDir(), 'node.exe'),
        configurable: true,
      });
      process.env = { ...originalEnv, PATH: `${shimOnlyDir}; ${nodeDir} ` };
      delete process.env['Path'];
      delete process.env['npm_execpath'];

      mockedExecFile.mockImplementation(((
        file: string,
        args: readonly string[],
        _options: object,
        callback: ExecFileCb,
      ) => {
        if (file === 'npm') {
          const err = new Error('spawn npm ENOENT') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          callback(err, '', '');
        } else if (file === process.execPath && args[0] === npmCli) {
          callback(null, '12.2.3\n', '');
        } else {
          callback(new Error('unexpected call'), '', '');
        }
        return {};
      }) as unknown as typeof child_process.execFile);

      expect(await getNpmVersion()).toBe('12.2.3');
    });

    it('should prefer the PATH npm-cli.js over the process.execPath sibling on Windows (R3-4)', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const pathDir = makeTempDir();
      const execDir = makeTempDir();
      createFile(path.join(pathDir, 'npm.cmd'));
      const pathCli = npmCliIn(pathDir);
      const execCli = npmCliIn(execDir);
      createFile(pathCli);
      createFile(execCli);
      Object.defineProperty(process, 'execPath', {
        value: path.join(execDir, 'node.exe'),
        configurable: true,
      });
      process.env = { ...originalEnv, PATH: pathDir };
      delete process.env['Path'];
      delete process.env['npm_execpath'];

      mockedExecFile.mockImplementation(((
        file: string,
        args: readonly string[],
        _options: object,
        callback: ExecFileCb,
      ) => {
        if (file === 'npm') {
          const err = new Error('spawn npm ENOENT') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          callback(err, '', '');
        } else if (file === process.execPath && args[0] === pathCli) {
          callback(null, '11.0.0\n', '');
        } else if (file === process.execPath && args[0] === execCli) {
          callback(null, '10.0.0\n', '');
        } else {
          callback(new Error('unexpected call'), '', '');
        }
        return {};
      }) as unknown as typeof child_process.execFile);

      expect(await getNpmVersion()).toBe('11.0.0');
    });

    it('should use a synchronous EINVAL throw to trigger the Windows fallback and report it when the fallback is unavailable (R3-5)', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const nodeDir = makeTempDir();
      createFile(path.join(nodeDir, 'npm.cmd'));
      const npmCli = npmCliIn(nodeDir);
      createFile(npmCli);
      Object.defineProperty(process, 'execPath', {
        value: path.join(nodeDir, 'node.exe'),
        configurable: true,
      });
      process.env = { ...originalEnv, PATH: nodeDir };
      delete process.env['Path'];
      delete process.env['npm_execpath'];

      mockedExecFile.mockImplementation(((
        file: string,
        args: readonly string[],
        _options: object,
        callback: ExecFileCb,
      ) => {
        if (file === 'npm') {
          const err = new Error('spawn EINVAL') as NodeJS.ErrnoException;
          err.code = 'EINVAL';
          throw err;
        }
        if (file === process.execPath && args[0] === npmCli) {
          callback(null, '11.3.0\n', '');
        } else {
          callback(new Error('unexpected call'), '', '');
        }
        return {};
      }) as unknown as typeof child_process.execFile);

      expect(await getNpmVersion()).toBe('11.3.0');
      expect(mockedExecFile).toHaveBeenCalledTimes(2);

      // Failure-only variant: no npm-cli.js anywhere, so the EINVAL surfaces.
      mockedExecFile.mockClear();
      fs.rmSync(npmCli);
      mockedExecFile.mockImplementation((() => {
        const err = new Error('spawn EINVAL') as NodeJS.ErrnoException;
        err.code = 'EINVAL';
        throw err;
      }) as unknown as typeof child_process.execFile);
      expect(await probeNpmVersion()).toEqual({
        version: 'unknown',
        errorCode: 'EINVAL',
        resolutionFailed: true,
      });
    });
  });

  describe('getSandboxEnv', () => {
    it('should return "no sandbox" when SANDBOX is not set', () => {
      delete process.env['SANDBOX'];
      expect(getSandboxEnv()).toBe('no sandbox');
    });

    it('should return sandbox-exec info when SANDBOX is sandbox-exec', () => {
      process.env['SANDBOX'] = 'sandbox-exec';
      process.env['SEATBELT_PROFILE'] = 'test-profile';
      expect(getSandboxEnv()).toBe('sandbox-exec (test-profile)');
    });

    it('should return sandbox name without prefix when stripPrefix is true', () => {
      process.env['SANDBOX'] = 'qwen-code-test-sandbox';
      expect(getSandboxEnv(true)).toBe('test-sandbox');
    });

    it('should return sandbox name with prefix when stripPrefix is false', () => {
      process.env['SANDBOX'] = 'qwen-code-test-sandbox';
      expect(getSandboxEnv(false)).toBe('qwen-code-test-sandbox');
    });

    it('should handle qwen- prefix removal', () => {
      process.env['SANDBOX'] = 'qwen-custom-sandbox';
      expect(getSandboxEnv(true)).toBe('custom-sandbox');
    });
  });

  describe('getIdeClientName', () => {
    it('should return IDE client name when IDE mode is enabled', async () => {
      vi.mocked(IdeClient.getInstance).mockResolvedValue({
        getDetectedIdeDisplayName: vi.fn().mockReturnValue('test-ide'),
      } as unknown as IdeClient);

      const ideClient = await getIdeClientName(mockContext);
      expect(ideClient).toBe('test-ide');
    });

    it('should return empty string when IDE mode is disabled', async () => {
      vi.mocked(mockContext.services.config!.getIdeMode).mockReturnValue(false);

      const ideClient = await getIdeClientName(mockContext);
      expect(ideClient).toBe('');
    });

    it('should return empty string when IDE client detection fails', async () => {
      vi.mocked(IdeClient.getInstance).mockRejectedValue(
        new Error('IDE client error'),
      );

      const ideClient = await getIdeClientName(mockContext);
      expect(ideClient).toBe('');
    });
  });

  describe('getSystemInfo', () => {
    it('reports the Config policy and skips host binary probes', async () => {
      mockContext.services.config!.getShellExecutionSandbox = vi
        .fn()
        .mockReturnValue({
          requestedBackend: 'bwrap',
          effectiveBackend: 'bwrap',
          enforcement: 'full',
          filesystem: 'read-only',
          network: 'closed',
        });
      const info = await getExtendedSystemInfo(mockContext);
      expect(info.sandboxEnv).toBe(
        'tools / bwrap → bwrap (full) / read-only / command network: closed',
      );
      expect(info.npmVersion).toBe(
        'not probed (tool execution sandbox active)',
      );
      expect(mockedExecFile).not.toHaveBeenCalled();
    });

    it('should collect all system information', async () => {
      // Ensure SANDBOX is not set for this test
      delete process.env['SANDBOX'];
      vi.mocked(IdeClient.getInstance).mockResolvedValue({
        getDetectedIdeDisplayName: vi.fn().mockReturnValue('test-ide'),
      } as unknown as IdeClient);
      setExecFileStdout('10.0.0');

      const systemInfo = await getSystemInfo(mockContext);

      expect(systemInfo).toEqual({
        cliVersion: 'test-version',
        osPlatform: 'test-os',
        osArch: 'x64',
        osRelease: '22.0.0',
        nodeVersion: 'v20.0.0',
        npmVersion: '10.0.0',
        sandboxEnv: 'no sandbox',
        modelVersion: 'test-model',
        selectedAuthType: 'test-auth',
        ideClient: 'test-ide',
        sessionId: 'test-session-id',
        proxy: undefined,
      });
    });

    it('should handle missing config gracefully', async () => {
      mockContext.services.config = null;
      vi.mocked(IdeClient.getInstance).mockResolvedValue({
        getDetectedIdeDisplayName: vi.fn().mockReturnValue(''),
      } as unknown as IdeClient);

      const systemInfo = await getSystemInfo(mockContext);

      expect(systemInfo.modelVersion).toBe('Unknown');
      expect(systemInfo.sessionId).toBe('unknown');
    });
  });

  describe('getExtendedSystemInfo', () => {
    it('should redact userinfo from the persisted fast model selector', async () => {
      vi.mocked(IdeClient.getInstance).mockResolvedValue({
        getDetectedIdeDisplayName: vi.fn().mockReturnValue(''),
      } as unknown as IdeClient);
      setExecFileStdout('10.0.0');

      (mockContext.services.settings.merged as Record<string, unknown>)[
        'fastModel'
      ] = 'openai:fast\0https://user:sk-secret@fast.example/v1';

      const extendedInfo = await getExtendedSystemInfo(mockContext);

      expect(extendedInfo.fastModel).toBe(
        'openai:fast (https://fast.example/v1)',
      );
      expect(JSON.stringify(extendedInfo)).not.toContain('sk-secret');
    });

    it('should resolve a non-string fast model setting instead of rejecting', async () => {
      vi.mocked(IdeClient.getInstance).mockResolvedValue({
        getDetectedIdeDisplayName: vi.fn().mockReturnValue(''),
      } as unknown as IdeClient);
      setExecFileStdout('10.0.0');

      // Settings get no type validation on load, so a workspace-scope
      // settings.json can carry a number here. `getExtendedSystemInfo` has no
      // enclosing try, so this used to reject the whole promise — taking out
      // `/status`, `/about`, `/bug` and both `/settings` Status tabs.
      (mockContext.services.settings.merged as Record<string, unknown>)[
        'fastModel'
      ] = 42;

      const extendedInfo = await getExtendedSystemInfo(mockContext);

      expect(extendedInfo.fastModel).toBe('42');
    });

    it('should include memory usage and base URL', async () => {
      vi.mocked(IdeClient.getInstance).mockResolvedValue({
        getDetectedIdeDisplayName: vi.fn().mockReturnValue('test-ide'),
      } as unknown as IdeClient);
      setExecFileStdout('10.0.0');

      const { AuthType } = await import('@qwen-code/qwen-code-core');
      // Update the mock context to use OpenAI auth
      mockContext.services.settings.merged.security!.auth!.selectedType =
        AuthType.USE_OPENAI;
      vi.mocked(mockContext.services.config!.getAuthType).mockReturnValue(
        AuthType.USE_OPENAI,
      );

      const extendedInfo = await getExtendedSystemInfo(mockContext);

      expect(extendedInfo.memoryUsage).toBeDefined();
      expect(extendedInfo.memoryUsage).toMatch(/\d+\.\d+ (KB|MB|GB)/);
      expect(extendedInfo.baseUrl).toBe('https://api.openai.com');
    });

    it('renders a pinned fast model without the raw endpoint disambiguator (#12760)', async () => {
      vi.mocked(IdeClient.getInstance).mockResolvedValue({
        getDetectedIdeDisplayName: vi.fn().mockReturnValue(''),
      } as unknown as IdeClient);
      setExecFileStdout('10.0.0');

      // The picker persists `authType:id\0<baseUrl>`; every display surface
      // (/about, /status, /bug, settings) consumes ExtendedSystemInfo, so the
      // scrub-aware rendering happens here at the producer.
      (mockContext.services.settings.merged as Record<string, unknown>)[
        'fastModel'
      ] = 'openai:shared-fast\0https://free-quota.example.com/v1';

      const extendedInfo = await getExtendedSystemInfo(mockContext);

      expect(extendedInfo.fastModel).toBe(
        'openai:shared-fast (https://free-quota.example.com/v1)',
      );
      expect(extendedInfo.fastModel).not.toContain('\0');
    });

    it('should include provider diagnostics for OpenAI Responses auth', async () => {
      vi.mocked(IdeClient.getInstance).mockResolvedValue({
        getDetectedIdeDisplayName: vi.fn().mockReturnValue('test-ide'),
      } as unknown as IdeClient);
      setExecFileStdout('10.0.0');

      const { AuthType } = await import('@qwen-code/qwen-code-core');
      vi.mocked(mockContext.services.config!.getAuthType).mockReturnValue(
        AuthType.USE_OPENAI_RESPONSES,
      );
      vi.mocked(
        mockContext.services.config!.getContentGeneratorConfig,
      ).mockReturnValue({
        model: 'gpt-5',
        baseUrl: 'https://api.example.com',
        apiKeyEnvKey: 'OPENAI_API_KEY',
      });

      const extendedInfo = await getExtendedSystemInfo(mockContext);

      expect(extendedInfo.baseUrl).toBe('https://api.example.com');
      expect(extendedInfo.apiKeyEnvKey).toBe('OPENAI_API_KEY');
    });

    it('should use sandbox env without prefix for bug reports', async () => {
      process.env['SANDBOX'] = 'qwen-code-test-sandbox';
      vi.mocked(IdeClient.getInstance).mockResolvedValue({
        getDetectedIdeDisplayName: vi.fn().mockReturnValue(''),
      } as unknown as IdeClient);
      setExecFileStdout('10.0.0');

      const extendedInfo = await getExtendedSystemInfo(mockContext);

      expect(extendedInfo.sandboxEnv).toBe('test-sandbox');
    });

    it('should not include base URL for non-OpenAI auth', async () => {
      vi.mocked(IdeClient.getInstance).mockResolvedValue({
        getDetectedIdeDisplayName: vi.fn().mockReturnValue(''),
      } as unknown as IdeClient);
      setExecFileStdout('10.0.0');

      const extendedInfo = await getExtendedSystemInfo(mockContext);

      expect(extendedInfo.baseUrl).toBeUndefined();
    });

    it('should include formatted LSP status when config exposes it', async () => {
      vi.mocked(IdeClient.getInstance).mockResolvedValue({
        getDetectedIdeDisplayName: vi.fn().mockReturnValue(''),
      } as unknown as IdeClient);
      const getLspStatusSnapshot = vi.fn().mockReturnValue({
        enabled: true,
        configuredServers: 2,
        readyServers: 1,
        failedServers: 1,
        inProgressServers: 0,
        notStartedServers: 0,
        servers: [
          {
            name: 'clangd',
            status: 'READY',
            languages: ['cpp'],
            transport: 'stdio',
          },
          {
            name: 'pyright',
            status: 'FAILED',
            languages: ['python'],
            transport: 'stdio',
            error: 'startup failed',
          },
        ],
      });
      mockContext.services.config = {
        ...(mockContext.services.config ?? {}),
        getLspStatusSnapshot,
        getDebugMode: vi.fn().mockReturnValue(false),
      } as unknown as CommandContext['services']['config'];

      const extendedInfo = await getExtendedSystemInfo(mockContext);

      expect(getLspStatusSnapshot).toHaveBeenCalledTimes(1);
      expect(extendedInfo.lspStatus).toBe('enabled, 1/2 ready (1 failed)');
    });

    it('should report unavailable LSP status distinctly', async () => {
      vi.mocked(IdeClient.getInstance).mockResolvedValue({
        getDetectedIdeDisplayName: vi.fn().mockReturnValue(''),
      } as unknown as IdeClient);
      mockContext.services.config = {
        ...(mockContext.services.config ?? {}),
        getLspStatusSnapshot: vi.fn().mockReturnValue({
          enabled: true,
          configuredServers: 0,
          readyServers: 0,
          failedServers: 0,
          inProgressServers: 0,
          notStartedServers: 0,
          servers: [],
          statusUnavailable: true,
        }),
        getDebugMode: vi.fn().mockReturnValue(false),
      } as unknown as CommandContext['services']['config'];

      const extendedInfo = await getExtendedSystemInfo(mockContext);

      expect(extendedInfo.lspStatus).toBe('enabled, status unavailable');
    });

    it('should omit LSP status when the status snapshot throws', async () => {
      vi.mocked(IdeClient.getInstance).mockResolvedValue({
        getDetectedIdeDisplayName: vi.fn().mockReturnValue(''),
      } as unknown as IdeClient);
      mockContext.services.config = {
        ...(mockContext.services.config ?? {}),
        getLspStatusSnapshot: vi.fn(() => {
          throw new Error('snapshot failed');
        }),
        getDebugMode: vi.fn().mockReturnValue(false),
      } as unknown as CommandContext['services']['config'];

      const extendedInfo = await getExtendedSystemInfo(mockContext);

      expect(extendedInfo.lspStatus).toBeUndefined();
    });

    it.each([
      [
        'disabled',
        {
          enabled: false,
          configuredServers: 0,
          readyServers: 0,
          failedServers: 0,
          inProgressServers: 0,
          notStartedServers: 0,
          servers: [],
        },
        'disabled',
      ],
      [
        'initialization failed',
        {
          enabled: true,
          configuredServers: 0,
          readyServers: 0,
          failedServers: 0,
          inProgressServers: 0,
          notStartedServers: 0,
          servers: [],
          initializationError: 'discovery failed',
        },
        'enabled, initialization failed: discovery failed',
      ],
      [
        'no servers configured',
        {
          enabled: true,
          configuredServers: 0,
          readyServers: 0,
          failedServers: 0,
          inProgressServers: 0,
          notStartedServers: 0,
          servers: [],
        },
        'enabled, no servers configured',
      ],
      [
        'starting and not-started servers',
        {
          enabled: true,
          configuredServers: 3,
          readyServers: 1,
          failedServers: 0,
          inProgressServers: 1,
          notStartedServers: 1,
          servers: [],
        },
        'enabled, 1/3 ready (1 starting, 1 not started)',
      ],
    ])(
      'should format LSP status when %s',
      async (_name, snapshot, expected) => {
        vi.mocked(IdeClient.getInstance).mockResolvedValue({
          getDetectedIdeDisplayName: vi.fn().mockReturnValue(''),
        } as unknown as IdeClient);
        mockContext.services.config = {
          ...(mockContext.services.config ?? {}),
          getLspStatusSnapshot: vi.fn().mockReturnValue(snapshot),
          getDebugMode: vi.fn().mockReturnValue(false),
        } as unknown as CommandContext['services']['config'];

        const extendedInfo = await getExtendedSystemInfo(mockContext);

        expect(extendedInfo.lspStatus).toBe(expected);
      },
    );
  });

  describe('agentLoop line', () => {
    beforeEach(() => {
      vi.mocked(IdeClient.getInstance).mockResolvedValue({
        getDetectedIdeDisplayName: vi.fn().mockReturnValue(''),
      } as unknown as IdeClient);
      setExecFileStdout('10.0.0');
      mockGetTuiRendererOfRecord.mockReturnValue(undefined);
      mockContext.services.config = {
        ...(mockContext.services.config ?? {}),
        getScreenReader: vi.fn().mockReturnValue(false),
        getAgentLoopPath: vi.fn().mockReturnValue('legacy'),
      } as unknown as CommandContext['services']['config'];
    });

    it('reports headless for non_interactive mode', async () => {
      mockContext.executionMode = 'non_interactive';
      const info = await getExtendedSystemInfo(mockContext);
      expect(info.agentLoop).toBe('headless: legacy');
    });

    it('reports acp for acp mode', async () => {
      mockContext.executionMode = 'acp';
      const info = await getExtendedSystemInfo(mockContext);
      expect(info.agentLoop).toBe('acp: legacy');
    });

    it('reports the renderer of record for interactive mode', async () => {
      mockContext.executionMode = 'interactive';
      mockGetTuiRendererOfRecord.mockReturnValue('opentui');
      const info = await getExtendedSystemInfo(mockContext);
      expect(info.agentLoop).toBe('opentui: legacy');
    });

    it('omits the line when no renderer has been recorded', async () => {
      // The entry records the renderer on both the OpenTUI success path and
      // the ink fallback; with nothing recorded the line is omitted rather
      // than re-deriving the selection gate.
      mockContext.executionMode = 'interactive';
      mockGetTuiRendererOfRecord.mockReturnValue(undefined);
      const info = await getExtendedSystemInfo(mockContext);
      expect(info.agentLoop).toBeUndefined();
    });

    it('reports the mounted renderer after an OpenTUI-to-ink boot fallback', async () => {
      // A requested OpenTUI failed to boot and ink is serving; the per-surface
      // switches differ, so re-deriving the gate would name the wrong renderer
      // and the wrong loop. The recorded renderer (ink) must win.
      mockContext.executionMode = 'interactive';
      mockGetTuiRendererOfRecord.mockReturnValue('ink');
      (mockContext.services.config as unknown as Record<string, unknown>)[
        'getAgentLoopPath'
      ] = vi.fn((surface: string) => (surface === 'ink' ? 'legacy' : 'kernel'));
      const info = await getExtendedSystemInfo(mockContext);
      expect(info.agentLoop).toBe('ink: legacy');
    });

    it('reflects the resolved path', async () => {
      mockContext.executionMode = 'non_interactive';
      (mockContext.services.config as unknown as Record<string, unknown>)[
        'getAgentLoopPath'
      ] = vi.fn().mockReturnValue('kernel');
      const info = await getExtendedSystemInfo(mockContext);
      expect(info.agentLoop).toBe('headless: kernel');
    });

    it('omits the line when there is no execution mode (Settings dialog)', async () => {
      mockContext.executionMode = undefined;
      const info = await getExtendedSystemInfo(mockContext);
      expect(info.agentLoop).toBeUndefined();
    });

    it('omits the line when config lacks getAgentLoopPath', async () => {
      mockContext.executionMode = 'non_interactive';
      delete (
        mockContext.services.config as unknown as Record<string, unknown>
      )['getAgentLoopPath'];
      const info = await getExtendedSystemInfo(mockContext);
      expect(info.agentLoop).toBeUndefined();
    });
  });
});
