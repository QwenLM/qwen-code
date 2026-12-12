/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type * as child_process from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getGitVersion,
  getNpmVersion,
  probeNpmVersion,
} from './version-probes.js';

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

const setExecFileError = (err: Error, stderr = '') => {
  mockedExecFile.mockImplementation(((
    _file: string,
    _args: readonly string[],
    _options: object,
    callback: ExecFileCb,
  ) => {
    callback(err, '', stderr);
    return {};
  }) as unknown as typeof child_process.execFile);
};

describe('version-probes', () => {
  const originalPlatform = process.platform;
  const originalExecPath = process.execPath;
  const originalEnv = { ...process.env };
  const tempDirs: string[] = [];

  const makeTempDir = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-version-probes-'));
    tempDirs.push(dir);
    return dir;
  };

  const createFile = (filePath: string) => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, '', 'utf-8');
  };

  const npmCliIn = (dir: string) =>
    path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js');

  beforeEach(() => {
    Object.defineProperty(process, 'platform', {
      value: 'linux',
      configurable: true,
    });
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', {
      value: originalPlatform,
      configurable: true,
    });
    Object.defineProperty(process, 'execPath', {
      value: originalExecPath,
      configurable: true,
    });
    process.env = { ...originalEnv };
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
    vi.clearAllMocks();
    vi.resetAllMocks();
  });

  it('should return npm version when available', async () => {
    setExecFileStdout('10.0.0\n');
    expect(await getNpmVersion()).toBe('10.0.0');
  });

  it('should return unknown when npm command fails', async () => {
    setExecFileError(new Error('npm not found'));
    expect(await getNpmVersion()).toBe('unknown');
  });

  it('should return unknown instead of rejecting when execFile throws synchronously', async () => {
    mockedExecFile.mockImplementation((() => {
      const err = new Error('spawn EINVAL') as NodeJS.ErrnoException;
      err.code = 'EINVAL';
      throw err;
    }) as unknown as typeof child_process.execFile);

    expect(await getNpmVersion()).toBe('unknown');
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

  it('should fall back to node + npm-cli.js from PATH on Windows when bare npm fails with ENOENT', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const nodeDir = makeTempDir();
    createFile(path.join(nodeDir, 'npm.cmd'));
    const npmCli = npmCliIn(nodeDir);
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

    expect(await getNpmVersion()).toBe('12.2.3');
  });

  it('should fall back to npm-cli.js alongside process.execPath on Windows when PATH only has a shim', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const shimDir = makeTempDir();
    const runtimeDir = makeTempDir();
    createFile(path.join(shimDir, 'npm.cmd'));
    const npmCli = npmCliIn(runtimeDir);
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

    expect(await getNpmVersion()).toBe('11.21.3');
  });

  it('should require npm.cmd in a PATH entry before accepting its nested npm-cli.js', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const noCmdDir = makeTempDir();
    const validDir = makeTempDir();
    const unshimmedCli = npmCliIn(noCmdDir);
    const validCli = npmCliIn(validDir);
    createFile(unshimmedCli);
    createFile(path.join(validDir, 'npm.cmd'));
    createFile(validCli);
    Object.defineProperty(process, 'execPath', {
      value: path.join(makeTempDir(), 'node.exe'),
      configurable: true,
    });
    process.env = { ...originalEnv, PATH: `${noCmdDir};${validDir}` };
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
      } else if (file === process.execPath && args[0] === unshimmedCli) {
        callback(null, '99.0.0\n', '');
      } else if (file === process.execPath && args[0] === validCli) {
        callback(null, '12.4.0\n', '');
      } else {
        callback(new Error('unexpected call'), '', '');
      }
      return {};
    }) as unknown as typeof child_process.execFile);

    expect(await getNpmVersion()).toBe('12.4.0');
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
    const siblingCli = npmCliIn(runtimeDir);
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
    const npmCli = npmCliIn(nodeDir);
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
    createFile(npmCliIn(nodeDir));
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

  it('should trigger Windows fallback on EINVAL and avoid redundant probe on win32 whitespace stdout', async () => {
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

    mockedExecFile.mockClear();
    setExecFileStdout('   \r\n\t ');
    expect(await getNpmVersion()).toBe('unknown');
    expect(mockedExecFile).toHaveBeenCalledTimes(1);
  });

  it('should subtract elapsed time for the Windows fallback timeout and abort when budget is exhausted', async () => {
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

  it('should skip non-existent or self-entrypoint npm_execpath and fall back to PATH', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const nodeDir = makeTempDir();
    createFile(path.join(nodeDir, 'npm.cmd'));
    const pathNpmCli = npmCliIn(nodeDir);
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
      process.env = {
        ...originalEnv,
        PATH: nodeDir,
        npm_execpath: missingNpmCli,
      };
      delete process.env['Path'];
      expect(await getNpmVersion()).toBe('11.5.0');

      process.argv[1] = selfNpmCli;
      process.env['npm_execpath'] = selfNpmCli;
      expect(await getNpmVersion()).toBe('11.5.0');
    } finally {
      process.argv[1] = originalArgv1;
    }
  });

  it('should report resolutionFailed when Windows fallback cannot find npm-cli.js', async () => {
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

  it('should surface fallback probe failure diagnostics without setting resolutionFailed', async () => {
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
        const err = new Error('spawn npm ENOENT') as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        callback(err, '', '');
      } else if (file === process.execPath && args[0] === npmCli) {
        callback(
          Object.assign(new Error('Command failed'), {
            code: 2,
            killed: false,
          }),
          '',
          '\nCannot find module npm-cli.js\nstack trace\n',
        );
      } else {
        callback(new Error('unexpected call'), '', '');
      }
      return {};
    }) as unknown as typeof child_process.execFile);

    expect(await probeNpmVersion()).toEqual({
      version: 'unknown',
      errorCode: 'EEXIT',
      exitCode: 2,
      stderr: 'Cannot find module npm-cli.js',
    });
    expect(mockedExecFile).toHaveBeenCalledTimes(2);
  });

  it('should classify timeout, external signal, and non-zero exit with stderr without running the Windows fallback', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const nodeDir = makeTempDir();
    createFile(path.join(nodeDir, 'npm.cmd'));
    createFile(npmCliIn(nodeDir));
    process.env = { ...originalEnv, PATH: nodeDir };
    delete process.env['Path'];
    delete process.env['npm_execpath'];

    // 1. Node's real timeout error: `code: null, killed: true, signal: 'SIGTERM'`.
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

    // 2. External signal termination: `code: null, killed: false, signal: 'SIGKILL'`.
    mockedExecFile.mockClear();
    setExecFileError(
      Object.assign(new Error('Command failed: npm --version'), {
        code: null,
        killed: false,
        signal: 'SIGKILL',
      }),
    );
    expect(await probeNpmVersion()).toEqual({
      version: 'unknown',
      errorCode: 'ESIGNAL',
    });
    expect(mockedExecFile).toHaveBeenCalledTimes(1);

    // 3. Non-zero exit carries numeric `code` and optional stderr.
    mockedExecFile.mockClear();
    setExecFileError(
      Object.assign(new Error('Command failed: npm --version'), {
        code: 1,
        killed: false,
      }),
      '\n  npm: could not determine executable to run  \nsecond line\n',
    );
    expect(await probeNpmVersion()).toEqual({
      version: 'unknown',
      errorCode: 'EEXIT',
      exitCode: 1,
      stderr: 'npm: could not determine executable to run',
    });
    expect(mockedExecFile).toHaveBeenCalledTimes(1);
  });

  it('should resolve npm-cli.js from PATH entries padded with whitespace on Windows', async () => {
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

  it('should prefer the PATH npm-cli.js over the process.execPath sibling on Windows', async () => {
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

  it('should use a synchronous EINVAL throw to trigger the Windows fallback and report it when unavailable', async () => {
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
