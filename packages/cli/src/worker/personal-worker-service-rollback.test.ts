/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import { promises as nodeFsPromises } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const spawnMocks = vi.hoisted(() => ({
  execFile: vi.fn(),
  spawn: vi.fn(),
}));

vi.mock('node:child_process', () => ({
  execFile: spawnMocks.execFile,
  spawn: spawnMocks.spawn,
}));

import {
  LAUNCHD_LABEL,
  SYSTEMD_UNIT_NAME,
  getPersonalWorkerServiceStatus,
  getPersonalWorkerServiceTarget,
  installPersonalWorkerService,
  getInstalledWorkerConfigPath,
  readPersonalWorkerServiceLogs,
  uninstallPersonalWorkerService,
  type PersonalWorkerServiceEnv,
} from './personal-worker-service.js';
import { savePersonalWorkerConfig } from './personal-worker-policy.js';

const tempDirs: string[] = [];

afterEach(async () => {
  vi.resetAllMocks();
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function makeHomeAndConfig(prefix: string) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(home);
  const configPath = path.join(home, 'custom-worker.json');
  await savePersonalWorkerConfig(
    {
      version: 1,
      serverUrl: 'http://127.0.0.1:8780',
      nodeId: 'pwn_rb',
      deviceToken: 'secret_rb',
      displayName: 'rb',
      allowedRoots: [home],
      allowShell: false,
    },
    configPath,
  );
  return { home, configPath };
}

describe('personal worker service rollback and log buffer', () => {
  it('uses only system directories for systemctl and streaming journalctl', async () => {
    const { home } = await makeHomeAndConfig('worker-service-path-');
    const env: PersonalWorkerServiceEnv = {
      platform: 'linux',
      homedir: home,
      env: {},
    };
    spawnMocks.execFile.mockImplementationOnce((_cmd, _args, _opts, done) =>
      done(null, 'LoadState=not-found\n', ''),
    );
    spawnMocks.spawn.mockImplementationOnce(() => {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('exit', 0));
      return child;
    });
    await getPersonalWorkerServiceStatus({ env });
    await readPersonalWorkerServiceLogs({ env, follow: true });
    for (const [mock, command] of [
      [spawnMocks.execFile, 'systemctl'],
      [spawnMocks.spawn, 'journalctl'],
    ] as const) {
      const [name, , options] = mock.mock.calls[0];
      expect(name).toBe(command);
      expect(options.env?.PATH).toBe('/usr/bin:/bin');
    }
  });

  it('reports where missing Linux service tools were looked up', async () => {
    const { home } = await makeHomeAndConfig('pw-service-missing-');
    const env: PersonalWorkerServiceEnv = {
      platform: 'linux',
      homedir: home,
      env: {},
    };
    const missing = Object.assign(new Error('not found'), { code: 'ENOENT' });
    spawnMocks.execFile.mockImplementation((_cmd, _args, _opts, done) =>
      done(missing, '', ''),
    );
    expect(
      (await getPersonalWorkerServiceStatus({ env })).managerError,
    ).toContain('systemctl in /usr/bin:/bin');
    await expect(readPersonalWorkerServiceLogs({ env })).rejects.toThrow(
      'journalctl in /usr/bin:/bin',
    );
    spawnMocks.spawn.mockImplementationOnce(() => {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('error', missing));
      return child;
    });
    await expect(
      readPersonalWorkerServiceLogs({ env, follow: true }),
    ).rejects.toThrow('journalctl in /usr/bin:/bin');
  });

  it('uses the fixed search path to follow launchd logs', async () => {
    const { home } = await makeHomeAndConfig('pw-tail-');
    const env: PersonalWorkerServiceEnv = {
      platform: 'darwin',
      homedir: home,
      uid: 501,
      env: {},
    };
    const log = path.join(home, '.qwen', 'logs');
    await fs.mkdir(log, { recursive: true });
    await fs.writeFile(path.join(log, 'personal-worker.out.log'), 'fixture');
    spawnMocks.spawn.mockImplementationOnce(() => {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('exit', 0));
      return child;
    });
    await readPersonalWorkerServiceLogs({ env, follow: true });
    const [name, , options] = spawnMocks.spawn.mock.calls[0];
    expect(name).toBe('tail');
    expect(options.env?.PATH).toBe('/usr/bin:/bin');
  });

  it('passes a 32 MiB maxBuffer to execFile for journalctl non-follow logs', async () => {
    const largeOutput = `${'worker log line\n'.repeat(140_000)}`;
    expect(largeOutput.length).toBeGreaterThan(2 * 1024 * 1024);
    spawnMocks.execFile.mockImplementation(
      (
        _cmd: string,
        _args: readonly string[],
        _opts: unknown,
        done: (error: null, stdout: string, stderr: string) => void,
      ) => done(null, largeOutput, ''),
    );
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'pw-log-buf-'));
    tempDirs.push(home);
    const res = await readPersonalWorkerServiceLogs({
      lines: 10_000,
      env: { platform: 'linux', homedir: home, env: {} },
    });
    expect(res.output.length).toBeGreaterThan(2 * 1024 * 1024);
    expect(spawnMocks.execFile.mock.calls[0][2].env?.PATH).toBe(
      '/usr/bin:/bin',
    );
    expect(spawnMocks.execFile).toHaveBeenCalledWith(
      'journalctl',
      ['--user', '-u', SYSTEMD_UNIT_NAME, '-n', '10000', '--no-pager'],
      expect.objectContaining({ maxBuffer: 32 * 1024 * 1024 }),
      expect.any(Function),
    );
  });

  it('re-bootstraps restored previous launchd plist when reinstall bootstrap fails', async () => {
    const { configPath } = await makeHomeAndConfig('pw-launchd-rb-');
    const home = path.dirname(configPath);
    const env: PersonalWorkerServiceEnv = {
      platform: 'darwin',
      homedir: home,
      uid: 501,
      env: {},
      sleep: async () => {},
    };
    const target = getPersonalWorkerServiceTarget(env);
    await fs.mkdir(path.dirname(target.servicePath), { recursive: true });
    await fs.writeFile(target.servicePath, '<old-plist/>', 'utf8');

    let bootstrapCalls = 0;
    await expect(
      installPersonalWorkerService({
        configPath,
        env: {
          ...env,
          runCommand: (_cmd, args) => {
            if (args[0] === 'bootout')
              return { status: 0, stdout: '', stderr: '' };
            if (args[0] === 'bootstrap') {
              bootstrapCalls += 1;
              return bootstrapCalls === 1
                ? { status: 1, stdout: '', stderr: 'bad new plist' }
                : { status: 0, stdout: '', stderr: '' };
            }
            return {
              status: 113,
              stdout: '',
              stderr: 'Could not find service',
            };
          },
        },
      }),
    ).rejects.toThrow(/launchctl bootstrap failed: bad new plist/);
    expect(bootstrapCalls).toBe(2);
    expect(await fs.readFile(target.servicePath, 'utf8')).toBe('<old-plist/>');

    await expect(
      installPersonalWorkerService({
        configPath,
        env: {
          ...env,
          runCommand: (_cmd, args) => {
            if (args[0] === 'bootout')
              return { status: 0, stdout: '', stderr: '' };
            return args[0] === 'bootstrap'
              ? { status: 1, stdout: '', stderr: 'still broken' }
              : { status: 113, stdout: '', stderr: 'Could not find service' };
          },
        },
      }),
    ).rejects.toThrow(/restoring previous launchd service also failed/);
    expect(LAUNCHD_LABEL).toBe('com.qwen.personal-worker');
  });

  it('restarts the old launch agent if the new plist cannot be written', async () => {
    const { home, configPath } = await makeHomeAndConfig('pw-plist-write-');
    const calls: string[] = [];
    const env: PersonalWorkerServiceEnv = {
      platform: 'darwin',
      homedir: home,
      uid: 501,
      env: {},
      sleep: async () => {},
      runCommand: (_cmd, args) => {
        calls.push(args[0]);
        if (args[0] === 'print') {
          return calls.length === 2
            ? { status: 1, stdout: '', stderr: 'transient' }
            : { status: 113, stdout: '', stderr: 'Could not find service' };
        }
        return { status: 0, stdout: '', stderr: '' };
      },
    };
    const { servicePath } = getPersonalWorkerServiceTarget(env);
    await fs.mkdir(path.dirname(servicePath), { recursive: true });
    await fs.writeFile(servicePath, 'previous');
    const spy = vi
      .spyOn(fs, 'rename')
      .mockRejectedValueOnce(new Error('write failed'));
    try {
      await expect(
        installPersonalWorkerService({ configPath, env }),
      ).rejects.toThrow('write failed');
    } finally {
      spy.mockRestore();
    }
    expect(calls).toEqual(['bootout', 'print', 'print', 'bootstrap']);
    expect(await fs.readFile(servicePath, 'utf8')).toBe('previous');
  });

  it('restores the loaded agent if cancelled during bootout', async () => {
    const { home, configPath } = await makeHomeAndConfig('pw-cancel-install-');
    const controller = new AbortController();
    const calls: string[] = [];
    const env: PersonalWorkerServiceEnv = {
      platform: 'darwin',
      uid: 501,
      homedir: home,
      env: {},
      runCommand: (_cmd, args) => {
        calls.push(args[0]);
        if (args[0] === 'bootout') controller.abort();
        return {
          status: args[0] === 'print' ? 113 : 0,
          stdout: '',
          stderr: '',
        };
      },
    };
    const { servicePath } = getPersonalWorkerServiceTarget(env);
    await fs.mkdir(path.dirname(servicePath), { recursive: true });
    await fs.writeFile(servicePath, 'previous');
    await expect(
      installPersonalWorkerService({
        configPath,
        env,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(calls).toEqual(['bootout', 'print', 'bootstrap']);
    expect(await fs.readFile(servicePath, 'utf8')).toBe('previous');
  });

  it('removes the new unit and reports both errors if disable fails during rollback', async () => {
    const { home, configPath } = await makeHomeAndConfig('pw-disable-failure-');
    const env: PersonalWorkerServiceEnv = {
      platform: 'linux',
      homedir: home,
      env: {},
      runCommand: (_cmd, args) => {
        const failed = ['restart', 'disable'].includes(args[1]);
        return {
          status: failed ? 1 : 0,
          stdout: '',
          stderr: failed ? `${args[1]} error` : '',
        };
      },
    };
    await expect(
      installPersonalWorkerService({ configPath, env }),
    ).rejects.toThrow(/restart error.*disable error/);
    await expect(
      fs.stat(getPersonalWorkerServiceTarget(env).servicePath),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not restart a running unit if daemon-reload fails', async () => {
    const { home, configPath } = await makeHomeAndConfig('pw-systemd-reload-');
    const calls: string[] = [];
    const env: PersonalWorkerServiceEnv = {
      platform: 'linux',
      homedir: home,
      env: {},
      runCommand: (_cmd, args) => {
        calls.push(args[1]);
        return calls.length === 2
          ? { status: 1, stdout: '', stderr: 'reload failed' }
          : {
              status: 0,
              stdout: 'ActiveState=active\nUnitFileState=enabled\n',
              stderr: '',
            };
      },
    };
    const { servicePath } = getPersonalWorkerServiceTarget(env);
    await fs.mkdir(path.dirname(servicePath), { recursive: true });
    await fs.writeFile(servicePath, 'previous');
    await expect(
      installPersonalWorkerService({ configPath, env }),
    ).rejects.toThrow('reload failed');
    expect(calls).toEqual(['show', 'daemon-reload', 'daemon-reload']);
    expect(await fs.readFile(servicePath, 'utf8')).toBe('previous');
  });

  it('restores previous systemd unit and restarts it when reinstall fails', async () => {
    const { home, configPath } = await makeHomeAndConfig('pw-systemd-rb-');
    const env: PersonalWorkerServiceEnv = {
      platform: 'linux',
      homedir: home,
      env: {},
    };
    const target = getPersonalWorkerServiceTarget(env);
    await fs.mkdir(path.dirname(target.servicePath), { recursive: true });
    await fs.writeFile(target.servicePath, '[Service]\n# old-unit\n', 'utf8');

    const calls: string[][] = [];
    let restartCalls = 0;
    await expect(
      installPersonalWorkerService({
        configPath,
        env: {
          ...env,
          runCommand: (_cmd, args) => {
            calls.push([...args]);
            if (args[1] === 'show') {
              return {
                status: 0,
                stdout: 'ActiveState=active\nUnitFileState=enabled\n',
                stderr: '',
              };
            }
            if (args[1] === 'restart') {
              restartCalls += 1;
              return restartCalls === 1
                ? { status: 1, stdout: '', stderr: 'new unit crashed' }
                : { status: 0, stdout: '', stderr: '' };
            }
            return { status: 0, stdout: '', stderr: '' };
          },
        },
      }),
    ).rejects.toThrow(/systemctl --user restart failed: new unit crashed/);

    expect(await fs.readFile(target.servicePath, 'utf8')).toContain(
      '# old-unit',
    );
    expect(calls).toEqual([
      [
        '--user',
        'show',
        SYSTEMD_UNIT_NAME,
        '--property=ActiveState,UnitFileState',
      ],
      ['--user', 'daemon-reload'],
      ['--user', 'enable', SYSTEMD_UNIT_NAME],
      ['--user', 'restart', SYSTEMD_UNIT_NAME],
      ['--user', 'daemon-reload'],
      ['--user', 'restart', SYSTEMD_UNIT_NAME],
    ]);
  });

  it('restores prior stopped and disabled systemd state when reinstall fails', async () => {
    const { home, configPath } = await makeHomeAndConfig('pw-systemd-stopped-');
    const env: PersonalWorkerServiceEnv = {
      platform: 'linux',
      homedir: home,
      env: {},
    };
    const target = getPersonalWorkerServiceTarget(env);
    await fs.mkdir(path.dirname(target.servicePath), { recursive: true });
    await fs.writeFile(target.servicePath, '# old-stopped\n', 'utf8');

    const calls: string[][] = [];
    await expect(
      installPersonalWorkerService({
        configPath,
        env: {
          ...env,
          runCommand: (_cmd, args) => {
            calls.push([...args]);
            if (args[1] === 'show') {
              return {
                status: 0,
                stdout: 'ActiveState=inactive\nUnitFileState=disabled\n',
                stderr: '',
              };
            }
            if (args[1] === 'restart') {
              return { status: 1, stdout: '', stderr: 'new unit failed' };
            }
            return { status: 0, stdout: '', stderr: '' };
          },
        },
      }),
    ).rejects.toThrow(/systemctl --user restart failed/);
    expect(await fs.readFile(target.servicePath, 'utf8')).toBe(
      '# old-stopped\n',
    );
    expect(calls.slice(1)).toEqual([
      ['--user', 'daemon-reload'],
      ['--user', 'enable', SYSTEMD_UNIT_NAME],
      ['--user', 'restart', SYSTEMD_UNIT_NAME],
      ['--user', 'daemon-reload'],
      ['--user', 'disable', SYSTEMD_UNIT_NAME],
      ['--user', 'stop', SYSTEMD_UNIT_NAME],
    ]);
  });

  it('ignores transient launchctl print errors until not-found is confirmed on uninstall', async () => {
    const { configPath } = await makeHomeAndConfig('pw-launchd-transient-');
    const home = path.dirname(configPath);
    const env: PersonalWorkerServiceEnv = {
      platform: 'darwin',
      homedir: home,
      uid: 501,
      env: {},
      sleep: async () => {},
    };
    const target = getPersonalWorkerServiceTarget(env);
    await fs.mkdir(path.dirname(target.servicePath), { recursive: true });
    await fs.writeFile(target.servicePath, '<plist/>', 'utf8');

    let printCalls = 0;
    const res = await uninstallPersonalWorkerService({
      env: {
        ...env,
        runCommand: (_cmd, args) => {
          if (args[0] === 'bootout')
            return { status: 0, stdout: '', stderr: '' };
          printCalls += 1;
          if (printCalls === 1)
            return { status: 1, stdout: '', stderr: 'Input/output error' };
          if (printCalls === 2) return { status: null, stdout: '', stderr: '' };
          return { status: 113, stdout: '', stderr: 'Could not find service' };
        },
      },
    });
    expect(res.removed).toBe(true);
    expect(printCalls).toBe(3);
  });

  it('waits for async launchd bootout unload before removing plist on uninstall', async () => {
    const { configPath } = await makeHomeAndConfig('pw-launchd-un-');
    const home = path.dirname(configPath);
    const env: PersonalWorkerServiceEnv = {
      platform: 'darwin',
      homedir: home,
      uid: 501,
      env: {},
      sleep: async () => {},
    };
    const target = getPersonalWorkerServiceTarget(env);
    await fs.mkdir(path.dirname(target.servicePath), { recursive: true });
    await fs.writeFile(target.servicePath, '<plist/>', 'utf8');

    let printCalls = 0;
    const res = await uninstallPersonalWorkerService({
      env: {
        ...env,
        runCommand: (_cmd, args) => {
          if (args[0] === 'bootout') {
            return { status: 0, stdout: '', stderr: '' };
          }
          printCalls += 1;
          return printCalls < 3
            ? { status: 0, stdout: 'state = running', stderr: '' }
            : { status: 113, stdout: '', stderr: 'Could not find service' };
        },
      },
    });
    expect(res.removed).toBe(true);
    expect(printCalls).toBe(3);
    expect(await getInstalledWorkerConfigPath(env)).toBeUndefined();

    await fs.writeFile(target.servicePath, '<plist/>', 'utf8');
    await expect(
      uninstallPersonalWorkerService({
        env: {
          ...env,
          runCommand: (_cmd, args) =>
            args[0] === 'bootout'
              ? { status: 0, stdout: '', stderr: '' }
              : { status: 0, stdout: 'state = running', stderr: '' },
        },
      }),
    ).rejects.toThrow(/Timed out waiting for launchd to unload/);
    expect(await getInstalledWorkerConfigPath(env)).not.toBeUndefined();
  });

  it('reports both the original failure and a failed restore write on systemd rollback', async () => {
    const { home, configPath } = await makeHomeAndConfig('pw-rb-eacces-');
    const env: PersonalWorkerServiceEnv = {
      platform: 'linux',
      homedir: home,
      execPath: '/usr/bin/node',
      cliEntry: '/opt/qwen/dist/cli.js',
      isCompiledBun: false,
      env: {},
      runCommand: (_cmd, args) => {
        if (args[1] === 'show') {
          return {
            status: 0,
            stdout: 'ActiveState=active\nUnitFileState=enabled\n',
            stderr: '',
          };
        }
        return args[1] === 'restart'
          ? { status: 1, stdout: '', stderr: 'original restart boom' }
          : { status: 0, stdout: '', stderr: '' };
      },
    };
    const target = getPersonalWorkerServiceTarget(env);
    await fs.mkdir(path.dirname(target.servicePath), { recursive: true });
    await fs.writeFile(target.servicePath, 'OLD-UNIT', 'utf8');

    const realRename = nodeFsPromises.rename;
    let renames = 0;
    const spy = vi
      .spyOn(nodeFsPromises, 'rename')
      .mockImplementation(async (src, dest) => {
        renames += 1;
        if (renames > 1) {
          throw Object.assign(new Error('rollback restore denied'), {
            code: 'EACCES',
          });
        }
        return realRename(src, dest);
      });
    try {
      await expect(
        installPersonalWorkerService({ configPath, env }),
      ).rejects.toThrow(/original restart boom.*rollback restore denied/s);
    } finally {
      spy.mockRestore();
    }
  });
});
