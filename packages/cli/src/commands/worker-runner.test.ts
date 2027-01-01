/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { realpathSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os, { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import lockfile from 'proper-lockfile';
import yargs from 'yargs';
import { mockCompromisedLock } from '../test-utils/mock-compromised-lock.js';
import { connectPersonalWorker, workerCommand } from './worker.js';
import { isolateRunnerUnits } from '../test-utils/isolate-runner-units.js';
import {
  assertRunnerDisconnected,
  checkRunnerPairing,
  runnerRuntimeDir,
} from '../worker/runner-service.js';

vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  execFile: () => {
    throw new Error('User bus unavailable');
  },
}));

const service = vi.hoisted(() => vi.fn().mockResolvedValue('ok'));
const runFleet = vi.hoisted(() => vi.fn());
vi.mock('../../../../scripts/ci/ephemeral-runner/fleet.mjs', () => ({
  runFleet,
}));
vi.mock('../worker/runner-service.js', async (original) => ({
  ...(await original<typeof import('../worker/runner-service.js')>()),
  manageRunnerService: service,
}));

function parse(...args: string[]) {
  return parseWorker('runner', ...args);
}

function parseWorker(...args: string[]) {
  return yargs(['worker', ...args])
    .command(workerCommand)
    .exitProcess(false)
    .fail((message, error) => {
      throw error ?? new Error(message);
    })
    .parseAsync();
}

it.each([
  'src/commands/worker-runner.js',
  'src/worker/runner-service.js',
  'cli.js',
  'chunks/shared.js',
])('loads the installed runner from dist for %s', (entry) => {
  const dist = join(tmpdir(), 'installed cli', 'dist');
  expect(runnerRuntimeDir(pathToFileURL(join(dist, entry)).href)).toBe(
    join(dist, 'ephemeral-runner'),
  );
});

it('refuses non-Linux runtimes before accessing the pairing', async () => {
  vi.stubGlobal('process', { ...process, platform: 'darwin' });
  try {
    await expect(
      parse('start', '--manager-config', 'missing.json'),
    ).rejects.toThrow(/Linux Node.js CLI/);
  } finally {
    vi.unstubAllGlobals();
  }
});

describe.runIf(process.platform === 'linux')('worker runner', () => {
  const originalArgv = process.argv;
  const originalExitCode = process.exitCode;
  let dir: string;
  let args: string[];
  let worker: string;
  let manager: string;
  const pairing = {
    version: 1,
    serverUrl: 'https://gateway.example',
    nodeId: 'worker',
    deviceToken: 'private-device',
    allowShell: false,
  };
  const settings = {
    poolId: 'ci-a',
    image: `sha256:${'a'.repeat(64)}`,
    runnerGroupId: 1,
    slots: 1,
    repo: 'org/repo',
    labels: ['linux'],
    cpus: 1,
    memory: '2g',
    pidsLimit: 256,
    ttlSeconds: 600,
    shutdownGraceSeconds: 30,
    minDiskBytes: 1000,
  };
  const writeManager = (overrides: Record<string, unknown> = {}) =>
    writeFile(
      manager,
      JSON.stringify({
        ...settings,
        stateDir: join(dir, 'state'),
        logDir: join(dir, 'log'),
        ...overrides,
      }),
    );
  beforeEach(async () => {
    service.mockClear();
    runFleet.mockClear();
    dir = await realpath(await mkdtemp(join(tmpdir(), 'runner unit ')));
    const user = os.userInfo();
    vi.spyOn(os, 'userInfo').mockReturnValue({ ...user, homedir: dir });
    vi.stubEnv('HOME', dir);
    vi.stubEnv('XDG_CONFIG_HOME', join(dir, '.config'));
    vi.stubEnv('QWEN_CODE_CLI', undefined);
    process.argv = [process.execPath, join(dir, 'cli.js')];
    await writeFile(process.argv[1], '');
    worker = join(dir, 'worker.json');
    manager = join(dir, 'manager.json');
    args = ['--config', worker, '--manager-config', manager];
    await writeFile(worker, JSON.stringify(pairing));
    await writeManager();
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    process.argv = originalArgv;
    process.exitCode = originalExitCode;
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });
  it('uses the default pairing and includes both shutdown timeouts', async () => {
    vi.stubEnv('QWEN_PERSONAL_WORKER_CONFIG', worker);
    await writeManager({ drainTimeoutSeconds: 7200, shutdownGraceSeconds: 45 });
    await parse('enable', '--manager-config', manager);
    expect(service).toHaveBeenCalledWith(
      'enable',
      expect.arrayContaining(['--config', worker]),
      7245,
      expect.any(AbortSignal),
    );
  });
  it('keeps the combined stop window within the systemctl timer budget', async () => {
    const max = Math.floor(2_147_483_647 / 1000) - 300 - 30;
    for (const overrides of [
      { drainTimeoutSeconds: max - 29 },
      { shutdownGraceSeconds: 1e21 },
      { drainTimeoutSeconds: 1e21 },
    ]) {
      await writeManager(overrides);
      await expect(parse('enable', ...args)).rejects.toThrow(/stop window/);
    }
    expect(service).not.toHaveBeenCalled();
    await writeManager({ drainTimeoutSeconds: max - 30 });
    await parse('enable', ...args);
    expect(service.mock.calls[0][2]).toBe(max);
  });

  it('validates Fleet storage settings without starting a standalone manager', async () => {
    await writeManager({ storage: { mode: 'soft', bytes: 1024 } });
    await parse('enable', ...args);
    expect(service).toHaveBeenCalledOnce();
    await writeManager({ storage: { mode: 'soft', bytes: 0 } });
    await expect(parse('enable', ...args)).rejects.toThrow(/storage policy/);
    expect(service).toHaveBeenCalledOnce();
  });
  it('rechecks the pairing after acquiring the enable lock', async () => {
    const lock = lockfile.lock;
    const spy = vi
      .spyOn(lockfile, 'lock')
      .mockImplementationOnce(async (file, options) => {
        await writeFile(
          worker,
          JSON.stringify({ ...pairing, allowShell: true }),
        );
        return lock(file, options);
      });
    try {
      await expect(parse('enable', ...args)).rejects.toThrow(/no-shell/);
      expect(spy).toHaveBeenCalledWith(worker, expect.anything());
      expect(service).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
  it('does not install after losing the pairing lock', async () => {
    const { getLockedFile, lockSpy } = mockCompromisedLock();
    try {
      await expect(parse('enable', ...args)).rejects.toThrow(/lock lost/);
      expect(getLockedFile()).toBe(worker);
      expect(service).not.toHaveBeenCalled();
    } finally {
      lockSpy.mockRestore();
    }
  });
  it('does not publish a foreground runner if the pairing changed while waiting for the lock', async () => {
    const lock = lockfile.lock;
    vi.spyOn(lockfile, 'lock').mockImplementationOnce(async (file, options) => {
      await writeFile(worker, JSON.stringify({ ...pairing, allowShell: true }));
      return lock(file, options);
    });
    await expect(parse('start', ...args)).rejects.toThrow(/pairing changed/);
    expect(runFleet).not.toHaveBeenCalled();
  });

  it('rejects a symlinked foreground registry', async () => {
    await mkdir(join(dir, '.qwen'));
    await symlink(dir, join(dir, '.qwen', 'worker-runners'));
    await expect(parse('start', ...args)).rejects.toThrow(
      /private runner directory/,
    );
    expect(runFleet).not.toHaveBeenCalled();
  });

  it('removes only dead runner records and refuses unreadable live records', async () => {
    isolateRunnerUnits([dir]);
    const registry = join(dir, '.qwen', 'worker-runners');
    await mkdir(registry, { recursive: true, mode: 0o700 });
    await writeFile(join(registry, '2147483647-abcd.json'), '{}');
    const kill = vi.spyOn(process, 'kill').mockImplementationOnce(() => {
      throw Object.assign(new Error('no process'), { code: 'ESRCH' });
    });
    await assertRunnerDisconnected(worker);
    expect(kill).toHaveBeenCalledWith(2147483647, 0);
    expect(await readdir(registry)).toEqual([]);
    await writeFile(join(registry, process.pid + '-abcd.json'), '{}');
    await expect(assertRunnerDisconnected(worker)).rejects.toThrow(
      /Invalid runner record/,
    );
    expect(await readdir(registry)).toHaveLength(1);
  });

  it('protects live foreground paths across pairings until the fleet exits', async () => {
    isolateRunnerUnits([dir]);
    const workspace = join(dir, 'workspace');
    const safe = join(dir, 'safe');
    await mkdir(workspace);
    await mkdir(safe);
    const registry = join(dir, '.qwen', 'worker-runners');
    await writeManager({ stateDir: join(workspace, 'state') });
    const add = (root: string) =>
      parseWorker('roots', 'add', root, '--config', worker);
    runFleet.mockImplementationOnce(async () => {
      await expect(add(workspace)).rejects.toThrow(/outside worker roots/);
      await expect(
        parseWorker('disconnect', '--config', worker),
      ).rejects.toThrow(/foreground runner/);
      const fetchImpl = vi.fn();
      await expect(
        connectPersonalWorker({
          configPath: worker,
          serverUrl: 'https://gateway.example',
          roots: [safe],
          allowShell: true,
          enrollmentToken: 'test-pairing',
          fetchImpl,
        }),
      ).rejects.toThrow(/foreground runner/);
      expect(fetchImpl).not.toHaveBeenCalled();
      const other = join(dir, 'other.json');
      await assertRunnerDisconnected(other);
      await writeManager();
      vi.stubEnv('HOME', join(dir, 'other-home'));
      vi.stubEnv('XDG_CONFIG_HOME', join(dir, 'other-config'));
      for (const root of [
        workspace,
        join(dir, 'log'),
        registry,
        runnerRuntimeDir(),
      ]) {
        await expect(checkRunnerPairing(other, [root])).rejects.toThrow(
          /outside worker roots/,
        );
      }
      await add(safe);
      const [entry] = await readdir(registry);
      expect(await readFile(join(registry, entry), 'utf8')).not.toContain(
        pairing.deviceToken,
      );
    });
    await parse('start', ...args);
    expect(runFleet).toHaveBeenCalledOnce();
    expect(await readdir(registry)).toEqual([]);
    await assertRunnerDisconnected(worker);
    await add(workspace);
  });

  it('cleans up foreground signals after a Fleet failure', async () => {
    const counts = () =>
      ['SIGTERM', 'SIGINT'].map((signal) => process.listenerCount(signal));
    const before = counts();
    const code = process.exitCode;
    runFleet.mockRejectedValueOnce(new Error('fleet failed'));
    await expect(parse('start', ...args)).rejects.toThrow(/fleet failed/);
    expect(counts()).toEqual(before);
    expect(await readdir(join(dir, '.qwen', 'worker-runners'))).toEqual([]);
    expect(process.exitCode).toBe(code);
  });

  it('forwards the pairing lock and the selected stable launcher to the installer', async () => {
    const launcher = join(dir, 'qwen');
    await writeFile(launcher, '#!/bin/sh\n', { mode: 0o755 });
    vi.stubEnv('QWEN_CODE_CLI', launcher);
    let loseLock: (() => void) | undefined;
    const spy = vi
      .spyOn(lockfile, 'lock')
      .mockImplementationOnce(async (_, options) => {
        loseLock = () => options?.onCompromised?.(new Error('lock lost'));
        return async () => {};
      });
    try {
      service.mockImplementationOnce(
        async (_action, _start, _timeout, signal: AbortSignal) => {
          expect(signal.aborted).toBe(false);
          loseLock?.();
          expect(signal.aborted).toBe(true);
          return 'ok';
        },
      );
      await expect(parse('enable', ...args)).rejects.toThrow(/lock lost/);
      expect(service.mock.calls[0][1]).toEqual([
        launcher,
        'worker',
        'runner',
        'start',
        ...args,
      ]);
    } finally {
      spy.mockRestore();
    }
  });
  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const)(
    'forwards %s to the installer and suppresses the success summary',
    async (name, code) => {
      const counts = () =>
        ['SIGINT', 'SIGTERM'].map((key) => process.listenerCount(key));
      const before = counts();
      const listeners = process.rawListeners(name);
      const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
      const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      try {
        service.mockImplementationOnce(
          async (_action, _args, _timeout, signal: AbortSignal) => {
            // Invoke just the CLI's once wrapper, leaving the test runner alone.
            const interrupt = process
              .rawListeners(name)
              .find((fn) => !listeners.includes(fn));
            expect(interrupt).toBeDefined();
            interrupt?.call(process, name);
            if (signal.aborted && name === 'SIGINT')
              throw new Error('Rollback failed. Unit retained.');
            return 'enabled and started';
          },
        );
        await parse('enable', ...args);
        expect(service.mock.calls[0][3].aborted).toBe(true);
        expect(process.exitCode).toBe(code);
        if (name === 'SIGINT') {
          expect(stderr).toHaveBeenCalledWith(
            'Rollback failed. Unit retained.\n',
          );
        }
        expect(stdout).not.toHaveBeenCalledWith('enabled and started\n');
        expect(counts()).toEqual(before);
      } finally {
        stdout.mockRestore();
        stderr.mockRestore();
      }
    },
  );

  it('preserves a clean foreground exit and removes both signal listeners', async () => {
    const term = process.listenerCount('SIGTERM');
    const interrupt = process.listenerCount('SIGINT');
    process.exitCode = 0;
    await parse('start', ...args);
    expect(runFleet).toHaveBeenCalledOnce();
    expect(process.exitCode).toBe(0);
    expect(process.listenerCount('SIGTERM')).toBe(term);
    expect(process.listenerCount('SIGINT')).toBe(interrupt);
  });
  it('passes the manager, pairing and shutdown signal to the foreground fleet', async () => {
    const before = process.listenerCount('SIGINT');
    runFleet.mockImplementationOnce(async () => {
      process.emit('SIGTERM', 'SIGTERM');
    });
    await parse('start', ...args);
    expect(runFleet).toHaveBeenCalledWith(
      expect.objectContaining(settings),
      expect.objectContaining(pairing),
      expect.objectContaining({ aborted: true }),
    );
    expect(process.exitCode).toBe(143);
    expect(process.listenerCount('SIGINT')).toBe(before);
  });
  it('installs with explicit paths and overrides, not the paired token', async () => {
    await parse(
      'enable',
      ...args,
      '--repo',
      'test/demo',
      '--slots',
      '3',
      '--labels',
      'linux,x64',
    );
    expect(service).toHaveBeenCalledWith(
      'enable',
      [
        process.execPath,
        join(dir, 'cli.js'),
        'worker',
        'runner',
        'start',
        ...args,
        '--repo=test/demo',
        '--slots=3',
        '--labels=linux,x64',
      ],
      30,
      expect.any(AbortSignal),
    );
  });
  it('replays dash-prefixed labels and canonical config paths on service start', async () => {
    const workerLink = join(dir, 'worker-link.json');
    const managerLink = join(dir, 'manager-link.json');
    await symlink(worker, workerLink);
    await symlink(manager, managerLink);
    const spy = vi.spyOn(lockfile, 'lock');
    try {
      await parse(
        'enable',
        '--config',
        workerLink,
        '--manager-config',
        managerLink,
        '--labels=-nightly,x64',
      );
      expect(spy).toHaveBeenCalledWith(worker, expect.anything());
    } finally {
      spy.mockRestore();
    }
    const launch = service.mock.calls[0][1] as string[];
    expect(launch.slice(5)).toEqual([...args, '--labels=-nightly,x64']);
    await rm(workerLink);
    await rm(managerLink);
    await parse(...launch.slice(4));
    expect(runFleet).toHaveBeenCalledWith(
      expect.objectContaining({ labels: ['-nightly', 'x64'] }),
      expect.objectContaining(pairing),
      expect.any(AbortSignal),
    );
  });
  it('refuses the compiled Bun runtime before loading the runner', async () => {
    vi.stubGlobal('process', {
      ...process,
      versions: { ...process.versions, bun: '1.5.0' },
    });
    vi.stubGlobal('Bun', { isStandaloneExecutable: true });
    await expect(parse('start', ...args)).rejects.toThrow(/Linux Node.js CLI/);
    expect(runFleet).not.toHaveBeenCalled();
  });
  it('points to runner enable when launched from TypeScript', async () => {
    process.argv[1] = join(dir, 'cli.ts');
    await writeFile(process.argv[1], '');
    await expect(parse('enable', ...args)).rejects.toThrow(
      /TypeScript.*qwen worker runner enable.*same options/,
    );
    expect(service).not.toHaveBeenCalled();
  });
  it('explains how to pair even when the config directory is missing', async () => {
    args[1] = join(dir, 'missing', 'worker.json');
    await expect(parse('enable', ...args)).rejects.toThrow(
      /qwen worker connect --no-shell/,
    );
    expect(service).not.toHaveBeenCalled();
  });
  it('reports an unreadable pairing when the enable path crosses a file', async () => {
    args[1] = join(worker, 'not-a-directory');
    await expect(parse('enable', ...args)).rejects.toThrow(
      /^Cannot read the paired worker or runner manager configuration\.$/,
    );
    expect(service).not.toHaveBeenCalled();
  });
  it.each(['start', 'enable'])(
    'reports a missing manager configuration for %s',
    async (action) => {
      await rm(manager);
      await expect(parse(action, ...args)).rejects.toThrow(
        /^Cannot read the paired worker or runner manager configuration\.$/,
      );
      expect(service).not.toHaveBeenCalled();
    },
  );
  it('accepts the full label set supported by the manager and gateway', async () => {
    const labels = Array.from({ length: 100 }, (_, i) => `label-${i}`);
    labels[99] = labels[0];
    const raw = labels.join(',  ');
    await parse('enable', ...args, '--labels', raw);
    const launch = service.mock.calls[0][1] as string[];
    expect(launch.slice(5)).toEqual([...args, '--labels=' + raw]);
    await parse(...launch.slice(4));
    expect(runFleet).toHaveBeenCalledWith(
      expect.objectContaining({ labels }),
      expect.objectContaining(pairing),
      expect.any(AbortSignal),
    );
  });
  it.each(['status', 'resume', 'drain', 'disable'])(
    'routes %s without requiring the paired file',
    async (action) => {
      vi.stubEnv('QWEN_PERSONAL_WORKER_CONFIG', join(dir, 'missing.json'));
      const message = 'service result for ' + action;
      service.mockResolvedValueOnce(message);
      const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
      try {
        await parse(action);
        expect(service).toHaveBeenCalledWith(action);
        expect(output).toHaveBeenCalledWith(message + '\n');
      } finally {
        output.mockRestore();
      }
    },
  );
  it.each([
    ['--slots', '0'],
    ['--slots', '65'],
    ['--repo', 'invalid'],
    ['--repo', `org/${'x'.repeat(101)}`],
    ['--labels', 'a,,b'],
  ])('rejects invalid %s %s before service creation', async (key, value) => {
    await expect(parse('enable', ...args, key, value)).rejects.toThrow(
      /manager configuration/,
    );
    expect(service).not.toHaveBeenCalled();
  });
  it('requires a pairing before starting the foreground fleet', async () => {
    await rm(worker);
    await expect(parse('start', ...args)).rejects.toThrow(
      /qwen worker connect --no-shell/,
    );
    expect(runFleet).not.toHaveBeenCalled();
  });
  it('requires a no-shell pairing before starting', async () => {
    await writeFile(worker, JSON.stringify({ ...pairing, allowShell: true }));
    await expect(parse('start', ...args)).rejects.toThrow(/no-shell/);
  });
  it('accepts a loopback HTTP pairing', async () => {
    const serverUrl = 'http://127.0.0.1:8780';
    await writeFile(worker, JSON.stringify({ ...pairing, serverUrl }));
    await parse('start', ...args);
    expect(runFleet).toHaveBeenCalledWith(
      expect.objectContaining(settings),
      expect.objectContaining({ serverUrl }),
      expect.any(AbortSignal),
    );
  });
  it('requires HTTPS for remote pairings even if the worker allowed plaintext', async () => {
    await writeFile(
      worker,
      JSON.stringify({
        ...pairing,
        serverUrl: 'http://example.org',
        allowInsecureHttp: true,
      }),
    );
    await expect(parse('start', ...args)).rejects.toThrow(/plaintext.*HTTPS/);
  });
  it('refuses a remote Docker manager before creating a service', async () => {
    await writeManager({ dockerHost: 'ssh://runner-ctl@hz15' });
    await expect(parse('enable', ...args)).rejects.toThrow(/local Docker/);
    expect(service).not.toHaveBeenCalled();
  });
  it.each(['worker.json', 'manager.json', 'state', 'log', 'docker.sock'])(
    'keeps %s outside worker roots',
    async (name) => {
      await writeManager({ dockerSocket: join(dir, 'docker.sock') });
      await writeFile(
        worker,
        JSON.stringify({ ...pairing, allowedRoots: [join(dir, name)] }),
      );
      await expect(parse('enable', ...args)).rejects.toThrow(
        /outside worker roots/,
      );
      expect(service).not.toHaveBeenCalled();
    },
  );
  it.each(['start', 'enable'])(
    'keeps the runner executable search path outside workspace roots on %s',
    async (action) => {
      const workspace = join(dir, 'workspace');
      vi.stubEnv('PATH', join(workspace, 'bin') + ':/usr/bin');
      await writeFile(
        worker,
        JSON.stringify({ ...pairing, allowedRoots: [workspace] }),
      );
      await expect(parse(action, ...args)).rejects.toThrow(
        /PATH entries.*outside worker roots/,
      );
      expect(runFleet).not.toHaveBeenCalled();
      expect(service).not.toHaveBeenCalled();
    },
  );
  it('refuses a launcher which cannot be inspected on later root changes', async () => {
    const wrapper = join(dir, 'local-wrapper');
    await writeFile(wrapper, '#!/bin/sh\n', { mode: 0o755 });
    vi.stubEnv('QWEN_CODE_CLI', wrapper);
    await expect(parse('enable', ...args)).rejects.toThrow(
      /installed qwen launcher/,
    );
    expect(service).not.toHaveBeenCalled();
  });

  it('refuses a supported launcher whose path cannot be inspected', async () => {
    const launcher = join(dir, 'qwen');
    await writeFile(launcher, '#!/bin/sh\n', { mode: 0o755 });
    vi.stubEnv('QWEN_CODE_CLI', launcher);
    await writeFile(
      worker,
      JSON.stringify({ ...pairing, allowedRoots: [join(dir, 'workspace')] }),
    );
    const realpath = realpathSync.native;
    const spy = vi.spyOn(realpathSync, 'native').mockImplementation((file) => {
      if (file === launcher)
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      return realpath(file);
    });
    try {
      await expect(parse('enable', ...args)).rejects.toThrow(
        'Cannot check runner path ' + launcher,
      );
      expect(service).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('checks the default directories added to the service PATH', async () => {
    vi.stubEnv('PATH', '/opt/commands');
    const launcher = join(dir, 'qwen');
    await writeFile(launcher, '#!/bin/sh\n', { mode: 0o755 });
    vi.stubEnv('QWEN_CODE_CLI', launcher);
    await writeFile(
      worker,
      JSON.stringify({ ...pairing, allowedRoots: ['/usr/local/bin'] }),
    );
    await expect(parse('enable', ...args)).rejects.toThrow(/PATH entries/);
    expect(service).not.toHaveBeenCalled();
  });

  it('keeps the unit and drop-ins out of worker roots before installing', async () => {
    const config = join(dir, 'config');
    vi.stubEnv('XDG_CONFIG_HOME', config);
    const units = join(config, 'systemd', 'user');
    for (const root of [units, join(units, 'qwen-worker-runner.service.d')]) {
      await writeFile(
        worker,
        JSON.stringify({ ...pairing, allowedRoots: [root] }),
      );
      for (const action of ['start', 'enable'])
        await expect(parse(action, ...args)).rejects.toThrow(
          /outside worker roots/,
        );
    }
    expect(runFleet).not.toHaveBeenCalled();
    expect(service).not.toHaveBeenCalled();
  });
  it('checks the selected launcher runtime before installing', async () => {
    const dist = join(dir, 'installed', 'dist');
    await mkdir(dist, { recursive: true });
    const cli = join(dist, 'cli.js');
    await writeFile(cli, '#!/usr/bin/env node\n', { mode: 0o755 });
    const launcher = join(dir, 'qwen');
    await symlink(cli, launcher);
    vi.stubEnv('QWEN_CODE_CLI', launcher);
    await writeFile(
      worker,
      JSON.stringify({
        ...pairing,
        allowedRoots: [join(dist, 'ephemeral-runner')],
      }),
    );
    await expect(parse('enable', ...args)).rejects.toThrow(
      /outside worker roots/,
    );
    expect(service).not.toHaveBeenCalled();
  });
  it.each(['bin:/usr/bin', ':/usr/bin'])(
    'checks the effective PATH %s for both enable and start',
    async (search) => {
      vi.stubEnv('PATH', search);
      const workspace = join(dir, 'workspace');
      await mkdir(workspace);
      const cwd = vi.spyOn(process, 'cwd').mockReturnValue(workspace);
      try {
        await writeFile(
          worker,
          JSON.stringify({ ...pairing, allowedRoots: [workspace] }),
        );
        await expect(parse('enable', ...args)).rejects.toThrow(
          /outside worker roots/,
        );
        expect(service).not.toHaveBeenCalled();
        await expect(parse('start', ...args)).rejects.toThrow(
          /PATH entries.*outside worker roots/,
        );
        expect(runFleet).not.toHaveBeenCalled();
      } finally {
        cwd.mockRestore();
      }
    },
  );
  it('checks a state directory against both the root spelling and its symlink target', async () => {
    const workspace = join(dir, 'workspace');
    const outside = join(dir, 'outside');
    await mkdir(workspace);
    await mkdir(outside);
    await symlink(outside, join(workspace, 'out'));
    await symlink(workspace, join(outside, 'in'));
    await writeFile(
      worker,
      JSON.stringify({ ...pairing, allowedRoots: [workspace] }),
    );
    await writeManager({ stateDir: join(outside, 'state') });
    await parse('start', ...args);
    for (const stateDir of [
      join(workspace, 'out', 'state'),
      join(outside, 'in', 'state'),
      workspace + '/out/../state',
    ]) {
      await writeManager({ stateDir });
      await expect(parse('start', ...args)).rejects.toThrow(
        /outside worker roots/,
      );
    }
    expect(runFleet).toHaveBeenCalledOnce();
  });
  it('keeps the actual runner modules outside the paired roots', async () => {
    await writeFile(
      worker,
      JSON.stringify({
        ...pairing,
        allowedRoots: [runnerRuntimeDir(import.meta.url)],
      }),
    );
    await expect(parse('start', ...args)).rejects.toThrow(
      /outside worker roots/,
    );
    expect(runFleet).not.toHaveBeenCalled();
  });
  it('keeps the default Docker socket outside worker roots', async () => {
    await writeFile(
      worker,
      JSON.stringify({ ...pairing, allowedRoots: ['/var/run/docker.sock'] }),
    );
    await expect(parse('enable', ...args)).rejects.toThrow(
      /outside worker roots/,
    );
    expect(service).not.toHaveBeenCalled();
  });
  it.each(['null', 'false', '"secret"'])(
    'refuses a non-object manager config (%s)',
    async (json) => {
      await writeFile(manager, json);
      await expect(parse('start', ...args)).rejects.toThrow(
        /^A local Docker manager configuration is required\.$/,
      );
      expect(runFleet).not.toHaveBeenCalled();
    },
  );
  it('does not expose malformed credential contents', async () => {
    await writeFile(worker, 'private-device-not-json');
    await expect(parse('enable', ...args)).rejects.toThrow(
      /^Cannot read the paired worker or runner manager configuration\.$/,
    );
  });
});
