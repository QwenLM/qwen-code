/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { savePersonalWorkerConfig } from './personal-worker-policy.js';
import {
  getPersonalWorkerServiceStatus,
  getPersonalWorkerServiceTarget,
  getServiceConfigForDisconnect,
  installPersonalWorkerService,
  readPersonalWorkerServiceLogs,
  restartPersonalWorkerService,
  type CommandRunner,
  type PersonalWorkerServiceEnv,
} from './personal-worker-service.js';

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), prefix)),
  );
  tempDirs.push(dir);
  return dir;
}

async function writeValidConfig(home: string): Promise<string> {
  const configPath = path.join(home, '.qwen', 'personal-worker.json');
  const root = path.join(home, 'workspace');
  await fs.mkdir(root, { recursive: true });
  await savePersonalWorkerConfig(
    {
      version: 1,
      serverUrl: 'https://gateway.example.com',
      nodeId: 'pw_guard',
      deviceToken: 'tok_guard',
      displayName: 'Guard',
      allowedRoots: [root],
      allowShell: false,
    },
    configPath,
  );
  return configPath;
}

describe('personal-worker-service install, status, and log guards', () => {
  it.each([
    ['running', 123, true],
    ['exited', 0, false],
  ] as const)(
    'checks the systemd %s state under the config lock',
    async (sub, pid, running) => {
      const home = await makeTempDir('qwen-svc-lock-');
      const configPath = await writeValidConfig(home);
      const env: PersonalWorkerServiceEnv = {
        platform: 'linux',
        homedir: home,
        env: {},
        cliEntry: '/opt/qwen/cli.js',
        runCommand: async (_cmd, args) => {
          if (args[1] !== 'show') {
            expect(await lockfile.check(configPath)).toBe(true);
            return { status: 0, stdout: '', stderr: '' };
          }
          expect(args.join(' ')).toContain('MainPID');
          return {
            status: 0,
            stdout: `LoadState=loaded\nActiveState=active\nSubState=${sub}\nMainPID=${pid}\n`,
            stderr: '',
          };
        },
      };
      expect((await installPersonalWorkerService({ env })).running).toBe(
        running,
      );
      expect(await lockfile.check(configPath)).toBe(false);
      expect((await getPersonalWorkerServiceStatus({ env })).running).toBe(
        running,
      );
    },
  );

  it('waits for a failed config switch to roll back before checking disconnect', async () => {
    const home = await makeTempDir('qwen-svc-switch-');
    const original = await writeValidConfig(home);
    const replacement = await writeValidConfig(path.join(home, 'replacement'));
    let check: Promise<string | null | undefined> | undefined;
    const env: PersonalWorkerServiceEnv = {
      platform: 'darwin',
      uid: 501,
      homedir: home,
      env: {},
      cliEntry: '/opt/qwen/cli.js',
      runCommand: async (_cmd, args) => {
        if (args[0] === 'print') return { status: 113, stdout: '', stderr: '' };
        if (args[0] === 'bootstrap' && !check) {
          const { servicePath } = getPersonalWorkerServiceTarget(env);
          expect(await lockfile.check(servicePath)).toBe(true);
          check = getServiceConfigForDisconnect(env);
          expect(await fs.readFile(servicePath, 'utf8')).toContain(replacement);
          return { status: 1, stdout: '', stderr: 'failed switch' };
        }
        return { status: 0, stdout: '', stderr: '' };
      },
    };
    const { servicePath } = getPersonalWorkerServiceTarget(env);
    await fs.mkdir(path.dirname(servicePath), { recursive: true });
    await fs.writeFile(
      servicePath,
      '<array><string>worker</string><string>start</string></array>',
    );
    await expect(
      installPersonalWorkerService({ env, configPath: replacement }),
    ).rejects.toThrow('failed switch');
    await expect(check).resolves.toBe(original);
  });

  it('validates the config after acquiring the install lock', async () => {
    const home = await makeTempDir('qwen-svc-missing-');
    const configPath = await writeValidConfig(home);
    const lock = lockfile.lock;
    const spy = vi
      .spyOn(lockfile, 'lock')
      .mockImplementationOnce(async (...args) => {
        await fs.unlink(configPath);
        return lock(...args);
      });
    const runCommand = vi.fn();
    try {
      await expect(
        installPersonalWorkerService({
          env: { platform: 'linux', homedir: home, env: {}, runCommand },
        }),
      ).rejects.toThrow(/No personal worker configuration/);
      expect(runCommand).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it.skipIf(process.platform === 'win32')(
    'enforces 0700 on an existing log dir and trims oversized logs on install and restart',
    async () => {
      const home = await makeTempDir('qwen-svc-mac-logs-');
      await writeValidConfig(home);
      const baseEnv: PersonalWorkerServiceEnv = {
        platform: 'darwin',
        homedir: home,
        uid: 501,
        execPath: '/usr/bin/node',
        cliEntry: '/opt/qwen/dist/cli.js',
        isCompiledBun: false,
        env: {},
        sleep: async () => {},
      };
      const target = getPersonalWorkerServiceTarget(baseEnv);
      await fs.mkdir(target.logDir!, { recursive: true, mode: 0o755 });
      await fs.chmod(target.logDir!, 0o755);
      const tailMarker = 'LATEST-CRASH-LINE';
      const cap = 2 * 1024 * 1024;
      const bytes = Buffer.from('中'.repeat(700_000));
      await fs.writeFile(target.stdoutLogPath!, bytes);
      const filler = `${'x'.repeat(399)}\n`.repeat(6000);
      await fs.writeFile(target.stderrLogPath!, filler + tailMarker + '\n');
      let bootstrapped = false;
      const runCommand: CommandRunner = (_cmd, args) => {
        if (args[0] === 'bootstrap') {
          bootstrapped = true;
          return { status: 0, stdout: '', stderr: '' };
        }
        if (args[0] === 'print') {
          return !bootstrapped
            ? { status: 113, stdout: '', stderr: 'Could not find service' }
            : {
                status: 0,
                stdout: 'state = exited\nlast exit code = 1\n',
                stderr: '',
              };
        }
        return { status: 0, stdout: '', stderr: '' };
      };
      const env = { ...baseEnv, runCommand };

      const installed = await installPersonalWorkerService({ env });
      expect((await fs.stat(target.logDir!)).mode & 0o777).toBe(0o700);
      expect(installed.running).toBe(false);
      const trimmed = await fs.readFile(target.stdoutLogPath!);
      expect(trimmed.equals(bytes.subarray(-cap))).toBe(true);
      expect((await fs.stat(target.stdoutLogPath!)).mode & 0o777).toBe(0o600);
      const afterInstall = await fs.readFile(target.stderrLogPath!, 'utf8');
      expect(Buffer.byteLength(afterInstall)).toBeLessThanOrEqual(
        2 * 1024 * 1024,
      );
      expect(afterInstall.trimEnd().endsWith(tailMarker)).toBe(true);

      const before = await fs.stat(target.stderrLogPath!);
      const binary = Buffer.alloc(cap + 1, 0xff);
      await fs.appendFile(target.stderrLogPath!, binary);
      await restartPersonalWorkerService({ env });
      const afterRestart = await fs.readFile(target.stderrLogPath!);
      expect(afterRestart.equals(binary.subarray(-cap))).toBe(true);
      expect((await fs.stat(target.stderrLogPath!)).ino).toBe(before.ino);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'keeps linked logs intact and still restarts if trimming fails',
    async () => {
      const home = await makeTempDir('qwen-svc-linked-');
      const runCommand = vi.fn(() => ({ status: 0, stdout: '', stderr: '' }));
      const env: PersonalWorkerServiceEnv = {
        platform: 'darwin',
        homedir: home,
        uid: 501,
        runCommand,
      };
      const target = getPersonalWorkerServiceTarget(env);
      await fs.mkdir(path.dirname(target.servicePath), { recursive: true });
      await fs.writeFile(target.servicePath, '<plist/>');
      await fs.mkdir(target.logDir!, { recursive: true });
      const bytes = Buffer.alloc(2 * 1024 * 1024 + 1);
      await fs.writeFile(target.stderrLogPath!, bytes);
      await fs.symlink(target.stderrLogPath!, target.stdoutLogPath!);
      const open = vi
        .spyOn(fs, 'open')
        .mockRejectedValueOnce(
          Object.assign(new Error('denied'), { code: 'EACCES' }),
        );
      const warn = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      try {
        await restartPersonalWorkerService({ env });
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining('could not trim'),
        );
        expect(runCommand).toHaveBeenCalledOnce();
        expect((await fs.lstat(target.stdoutLogPath!)).isSymbolicLink()).toBe(
          true,
        );
        expect((await fs.stat(target.stderrLogPath!)).size).toBe(bytes.length);
      } finally {
        open.mockRestore();
        warn.mockRestore();
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'warns and continues when closing the trim handle fails',
    async () => {
      const home = await makeTempDir('qwen-svc-close-fail-');
      const runCommand = vi.fn(() => ({ status: 0, stdout: '', stderr: '' }));
      const env: PersonalWorkerServiceEnv = {
        platform: 'darwin',
        homedir: home,
        uid: 501,
        runCommand,
      };
      const target = getPersonalWorkerServiceTarget(env);
      await fs.mkdir(path.dirname(target.servicePath), { recursive: true });
      await fs.writeFile(target.servicePath, '<plist/>');
      await fs.mkdir(target.logDir!, { recursive: true });
      const cap = 2 * 1024 * 1024;
      await fs.writeFile(target.stderrLogPath!, Buffer.alloc(cap + 1));
      const realOpen = fs.open;
      const handles: FileHandle[] = [];
      const open = vi
        .spyOn(fs, 'open')
        .mockImplementation(async (file, flags, mode) => {
          const handle = await realOpen(file, flags, mode);
          if (file === target.stderrLogPath) {
            handles.push(handle);
            const realClose = handle.close.bind(handle);
            let failed = false;
            Object.assign(handle, {
              close: async () => {
                if (!failed) {
                  failed = true;
                  throw Object.assign(new Error('close failed'), {
                    code: 'EIO',
                  });
                }
                return realClose();
              },
            });
          }
          return handle;
        });
      const warn = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      try {
        await restartPersonalWorkerService({ env });
        expect(warn).toHaveBeenCalledExactlyOnceWith(
          `Warning: could not close log file ${target.stderrLogPath}: Error: close failed\n`,
        );
        expect(runCommand).toHaveBeenCalledOnce();
        expect((await fs.stat(target.stderrLogPath!)).size).toBe(cap);
      } finally {
        open.mockRestore();
        warn.mockRestore();
        for (const handle of handles) {
          await handle.close().catch(() => {});
        }
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'writes the retained tail at offset 0 before truncating, so live followers never see a replay',
    async () => {
      const home = await makeTempDir('qwen-svc-trim-order-');
      const runCommand = vi.fn(() => ({ status: 0, stdout: '', stderr: '' }));
      const env: PersonalWorkerServiceEnv = {
        platform: 'darwin',
        homedir: home,
        uid: 501,
        runCommand,
      };
      const target = getPersonalWorkerServiceTarget(env);
      await fs.mkdir(path.dirname(target.servicePath), { recursive: true });
      await fs.writeFile(target.servicePath, '<plist/>');
      await fs.mkdir(target.logDir!, { recursive: true });
      const cap = 2 * 1024 * 1024;
      const original = Buffer.alloc(cap + 4096);
      for (let i = 0; i < original.length; i++) original[i] = i % 251;
      await fs.writeFile(target.stderrLogPath!, original);
      // Witness the mutation order on the real handle: the first mutation
      // must be the full tail write while the file still has its original
      // size, and truncate(cap) may only follow it. A truncate-first
      // refactor keeps the final bytes/inode/mode assertions green but
      // replays the tail to attached `tail -f` readers.
      const events: Array<{ op: 'write' | 'truncate'; size: number }> = [];
      const realOpen = fs.open;
      const open = vi
        .spyOn(fs, 'open')
        .mockImplementation(async (file, flags, mode) => {
          const handle = await realOpen(file, flags, mode);
          if (file === target.stderrLogPath) {
            const write = handle.writeFile.bind(handle);
            const truncate = handle.truncate.bind(handle);
            Object.assign(handle, {
              writeFile: async (data: Uint8Array) => {
                events.push({ op: 'write', size: (await handle.stat()).size });
                return write(data);
              },
              truncate: async (len?: number) => {
                events.push({
                  op: 'truncate',
                  size: (await handle.stat()).size,
                });
                return truncate(len);
              },
            });
          }
          return handle;
        });
      try {
        await restartPersonalWorkerService({ env });
        expect(events).toEqual([
          { op: 'write', size: original.length },
          { op: 'truncate', size: original.length },
        ]);
        const trimmed = await fs.readFile(target.stderrLogPath!);
        expect(trimmed.equals(original.subarray(-cap))).toBe(true);
      } finally {
        open.mockRestore();
      }
    },
  );

  it('keeps polling install bootout when print fails with a non-not-found error', async () => {
    const home = await makeTempDir('qwen-svc-mac-poll-');
    await writeValidConfig(home);
    const events: string[] = [];
    const runCommand: CommandRunner = (_cmd, args) => {
      if (args[0] === 'print') {
        events.push('print');
        return events.filter((e) => e === 'print').length === 1
          ? { status: 1, stdout: '', stderr: 'Operation not permitted' }
          : { status: 113, stdout: '', stderr: 'Could not find service' };
      }
      if (args[0] === 'bootstrap') {
        events.push('bootstrap');
        return { status: 0, stdout: '', stderr: 'state = running\n' };
      }
      return { status: 0, stdout: '', stderr: '' };
    };
    const installed = await installPersonalWorkerService({
      env: {
        platform: 'darwin',
        homedir: home,
        uid: 501,
        execPath: '/usr/bin/node',
        cliEntry: '/opt/qwen/dist/cli.js',
        isCompiledBun: false,
        env: {},
        runCommand,
        sleep: async () => {},
      },
    });
    // Four bounded post-bootstrap liveness probes, all not-found.
    expect(events).toEqual([
      'print',
      'print',
      'bootstrap',
      'print',
      'print',
      'print',
      'print',
    ]);
    expect(installed.running).toBe(false);
  });

  it('polls launchd liveness after bootstrap so a delayed RunAtLoad spawn reports running', async () => {
    const home = await makeTempDir('qwen-svc-post-poll-');
    await writeValidConfig(home);
    let bootstrapped = false;
    let postPrints = 0;
    const runCommand: CommandRunner = (_cmd, args) => {
      if (args[0] === 'bootstrap') {
        bootstrapped = true;
        return { status: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'print') {
        if (!bootstrapped)
          return { status: 113, stdout: '', stderr: 'Could not find service' };
        postPrints += 1;
        return postPrints === 1
          ? { status: 0, stdout: 'state = exited\n', stderr: '' }
          : {
              status: 0,
              stdout: 'state = running\npid = 4321\n',
              stderr: '',
            };
      }
      return { status: 0, stdout: '', stderr: '' };
    };
    const sleep = vi.fn(async () => {});
    const installed = await installPersonalWorkerService({
      env: {
        platform: 'darwin',
        homedir: home,
        uid: 501,
        execPath: '/usr/bin/node',
        cliEntry: '/opt/qwen/dist/cli.js',
        isCompiledBun: false,
        env: {},
        runCommand,
        sleep,
      },
    });
    expect(installed.running).toBe(true);
    expect(postPrints).toBe(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(250);
  });

  it.each([
    [
      'exited',
      { status: 0, stdout: 'state = exited\nlast exit code = 1\n', stderr: '' },
    ],
    [
      'not-found',
      { status: 113, stdout: '', stderr: 'Could not find service' },
    ],
  ] as const)(
    'reports running false after the bounded poll when the job stays %s',
    async (_label, postResult) => {
      const home = await makeTempDir('qwen-svc-post-exited-');
      await writeValidConfig(home);
      let bootstrapped = false;
      let postPrints = 0;
      const runCommand: CommandRunner = (_cmd, args) => {
        if (args[0] === 'bootstrap') {
          bootstrapped = true;
          return { status: 0, stdout: '', stderr: '' };
        }
        if (args[0] === 'print') {
          if (!bootstrapped)
            return {
              status: 113,
              stdout: '',
              stderr: 'Could not find service',
            };
          postPrints += 1;
          return postResult;
        }
        return { status: 0, stdout: '', stderr: '' };
      };
      const sleep = vi.fn(async () => {});
      const installed = await installPersonalWorkerService({
        env: {
          platform: 'darwin',
          homedir: home,
          uid: 501,
          execPath: '/usr/bin/node',
          cliEntry: '/opt/qwen/dist/cli.js',
          isCompiledBun: false,
          env: {},
          runCommand,
          sleep,
        },
      });
      expect(installed.running).toBe(false);
      expect(postPrints).toBe(4);
      expect(sleep).toHaveBeenCalledTimes(3);
    },
  );

  it('warns and completes install when tightening the log dir permissions fails', async () => {
    const home = await makeTempDir('qwen-svc-logdir-erofs-');
    await writeValidConfig(home);
    const baseEnv: PersonalWorkerServiceEnv = {
      platform: 'darwin',
      homedir: home,
      uid: 501,
      execPath: '/usr/bin/node',
      cliEntry: '/opt/qwen/dist/cli.js',
      isCompiledBun: false,
      env: {},
      sleep: async () => {},
    };
    const target = getPersonalWorkerServiceTarget(baseEnv);
    await fs.mkdir(target.logDir!, { recursive: true, mode: 0o755 });
    await fs.chmod(target.logDir!, 0o755);
    const realChmod = fs.chmod;
    const chmod = vi
      .spyOn(fs, 'chmod')
      .mockImplementation(async (filePath, mode) => {
        if (filePath === target.logDir)
          throw Object.assign(new Error('read-only file system'), {
            code: 'EROFS',
          });
        return realChmod(filePath, mode);
      });
    const warn = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    let bootstrapped = false;
    const runCommand: CommandRunner = (_cmd, args) => {
      if (args[0] === 'bootstrap') {
        bootstrapped = true;
        return { status: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'print') {
        return bootstrapped
          ? { status: 0, stdout: 'state = running\npid = 4321\n', stderr: '' }
          : { status: 113, stdout: '', stderr: 'Could not find service' };
      }
      return { status: 0, stdout: '', stderr: '' };
    };
    try {
      const installed = await installPersonalWorkerService({
        env: { ...baseEnv, runCommand },
      });
      expect(installed.running).toBe(true);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(
          `could not tighten permissions on ${target.logDir}`,
        ),
      );
      expect((await fs.stat(target.servicePath)).size).toBeGreaterThan(0);
      if (process.platform !== 'win32') {
        expect((await fs.stat(target.logDir!)).mode & 0o777).toBe(0o755);
      }
    } finally {
      chmod.mockRestore();
      warn.mockRestore();
    }
  });

  it('reports managerError and unknown state when darwin status print fails unexpectedly', async () => {
    const home = await makeTempDir('qwen-svc-mac-st-');
    await writeValidConfig(home);
    const baseEnv: PersonalWorkerServiceEnv = {
      platform: 'darwin',
      homedir: home,
      uid: 501,
    };
    const target = getPersonalWorkerServiceTarget(baseEnv);
    await fs.mkdir(path.dirname(target.servicePath), { recursive: true });
    await fs.writeFile(target.servicePath, '<plist/>', 'utf8');
    const status = await getPersonalWorkerServiceStatus({
      env: {
        ...baseEnv,
        runCommand: () => ({
          status: 1,
          stdout: '',
          stderr: 'Operation not permitted',
        }),
      },
    });
    expect(status.state).toBe('unknown');
    expect(status.managerError).toContain('Operation not permitted');
  });

  it('adds a truncation notice when non-follow --lines exceeds the 2 MiB window', async () => {
    const home = await makeTempDir('qwen-svc-mac-tail-');
    const env: PersonalWorkerServiceEnv = {
      platform: 'darwin',
      homedir: home,
      uid: 501,
    };
    const target = getPersonalWorkerServiceTarget(env);
    await fs.mkdir(target.logDir!, { recursive: true });
    const line = `${'l'.repeat(394)}\n`;
    await fs.writeFile(target.stderrLogPath!, line.repeat(8000));
    const result = await readPersonalWorkerServiceLogs({
      lines: 10000,
      env,
    });
    expect(result.streamed).toBe(false);
    expect(result.output).toContain('[Log truncated to the last 2 MiB]');
  });
});
