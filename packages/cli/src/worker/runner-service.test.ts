/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isolateRunnerUnits } from '../test-utils/isolate-runner-units.js';
import { withPersonalWorkerLock } from './personal-worker-policy.js';
import {
  assertRunnerDisconnected,
  checkRunnerPairing,
  manageRunnerService,
  runnerRuntimeDir,
} from './runner-service.js';

const timeouts = vi.hoisted(() => new Map<string, number>());
const run = vi.hoisted(() => vi.fn<(...args: string[]) => Promise<string>>());
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  execFile: (
    command: string,
    args: string[],
    options: { timeout: number; env: NodeJS.ProcessEnv },
    done: (error: unknown, result?: { stdout: string }) => void,
  ) => {
    expect(options.env?.['PATH']).toBe('/usr/bin:/bin');
    expect(options.env?.['DBUS_SESSION_BUS_ADDRESS']).toBe(
      'unix:path=/test/user-bus',
    );
    timeouts.set(args[1], options.timeout);
    void run(command, ...args).then((stdout) => done(null, { stdout }), done);
  },
}));

const unit = 'qwen-worker-runner.service';
const args = [
  '/bin/node',
  '/opt/a b/cli.js',
  'worker',
  'runner',
  'start',
  '--config',
  '/tmp/%i-$USER',
  '--manager-config',
  '/tmp/runner.json',
];
describe.runIf(process.platform === 'linux')('runner service', () => {
  let root: string;
  let file: string;
  let manager: string;
  let failures: string[];
  let properties: Record<string, string>;
  let activeState: string;
  let result: string;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'runner-service-'));
    isolateRunnerUnits([root]);
    file = path.join(root, 'systemd', 'user', unit);
    manager = path.join(root, 'manager.json');
    vi.stubEnv('XDG_CONFIG_HOME', root);
    vi.stubEnv('GH_TOKEN', 'secret-value');
    vi.stubEnv('DBUS_SESSION_BUS_ADDRESS', 'unix:path=/test/user-bus');
    timeouts.clear();
    failures = [];
    properties = {};
    activeState = 'inactive';
    result = 'success';
    let enabled = false;
    run
      .mockReset()
      .mockImplementation(async (command, user, action, ...rest) => {
        expect([command, user]).toEqual(['systemctl', '--user']);
        if (action !== 'daemon-reload') expect(rest.at(-1)).toBe(unit);
        if (action === 'start') {
          activeState = failures.includes(action) ? 'failed' : 'active';
          result = failures.includes(action) ? 'exit-code' : 'success';
        }
        if (failures.includes(action)) throw new Error(`${action} failed`);
        if (action === 'reset-failed') result = 'success';
        if (action === 'disable') {
          enabled = false;
          if (rest.includes('--now')) {
            activeState = 'inactive';
            if (failures.includes('cleanup')) result = 'exit-code';
          }
        }
        if (action === 'enable') enabled = true;
        if (action !== 'show') return '';
        const fields: Record<string, string> = {
          LoadState: (await fs.stat(file).catch(() => null))
            ? 'loaded'
            : 'not-found',
          FragmentPath: file,
          DropInPaths: '',
          NeedDaemonReload: 'no',
          ActiveState: activeState,
          UnitFileState: enabled ? 'enabled' : 'disabled',
          Result: result,
          ...properties,
        };
        return rest[0]
          .replace(/^--property=/, '')
          .split(',')
          .map((key) => `${key}=${fields[key]}`)
          .join('\n');
      });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('reports missing services without starting or removing them', async () => {
    for (const action of ['drain', 'disable'] as const)
      expect(await manageRunnerService(action)).toContain('not installed');
    await expect(manageRunnerService('resume')).rejects.toThrow(
      'Enable ' + unit + ' first',
    );
    expect(run.mock.calls.map((call) => call[2])).toEqual([
      'show',
      'show',
      'show',
    ]);
  });

  it('matches a resolved FragmentPath when the config directory is a symlink', async () => {
    const actual = path.join(root, 'actual');
    await fs.mkdir(actual);
    const link = path.join(root, 'linked');
    await fs.symlink(actual, link);
    vi.stubEnv('XDG_CONFIG_HOME', link);
    file = path.join(actual, 'systemd', 'user', unit);
    properties['FragmentPath'] = path.join(
      await fs.realpath(actual),
      'systemd',
      'user',
      unit,
    );
    await manageRunnerService('enable', args);
    expect(await manageRunnerService('status')).toContain('active');
    await assertRunnerDisconnected('/tmp/other.json');
    await expect(assertRunnerDisconnected(args[6])).rejects.toThrow(
      /runner disable/,
    );
    await manageRunnerService('disable');
    await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('installs an isolated, escaped service and manages persistent drain/resume', async () => {
    expect(await manageRunnerService('status')).toContain('not installed');
    expect(run.mock.calls.map((call) => call[2])).toEqual(['show']);
    run.mockClear();
    await manageRunnerService('enable', args);
    const text = await fs.readFile(file, 'utf8');
    expect(text).toContain(
      'ExecStart=/bin/node "/opt/a b/cli.js" worker runner start --config "/tmp/%%i-$$USER" --manager-config /tmp/runner.json',
    );
    expect(text).toContain('Environment="PATH=/bin:');
    expect(text).not.toMatch(/GH_TOKEN|secret-value/);
    expect(text).toContain('Restart=on-failure\nRestartSec=10');
    expect(text).toContain(
      'KillMode=mixed\nTimeoutStopSec=3600\nSuccessExitStatus=143',
    );
    expect(text).toContain('WantedBy=default.target');
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    expect((await fs.stat(path.dirname(file))).mode & 0o777).toBe(0o700);
    expect(await manageRunnerService('status')).toBe(
      `${unit}: active, enabled`,
    );
    await manageRunnerService('drain');
    expect(run).toHaveBeenCalledWith(
      'systemctl',
      '--user',
      'disable',
      '--now',
      unit,
    );
    expect(await fs.readFile(file, 'utf8')).toBe(text);
    await manageRunnerService('resume');
    await manageRunnerService('disable');
    expect(run.mock.calls.map((call) => call[2])).toEqual([
      'daemon-reload',
      'show',
      'start',
      'enable',
      'show',
      'show',
      'show',
      'disable',
      'show',
      'show',
      'start',
      'enable',
      'show',
      'show',
      'disable',
      'show',
      'daemon-reload',
    ]);
    await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['start', 'enable', 'daemon-reload'])(
    'removes the unit after rolling back a failed %s',
    async (command) => {
      failures.push(command);
      await expect(manageRunnerService('enable', args)).rejects.toThrow(
        `${command} failed`,
      );
      await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(run.mock.calls.at(-1)?.[2]).toBe('daemon-reload');
      expect(
        run.mock.calls.filter((call) => call[2] === 'daemon-reload'),
      ).toHaveLength(2);
      if (command !== 'daemon-reload')
        expect(run).toHaveBeenCalledWith(
          'systemctl',
          '--user',
          'disable',
          '--now',
          unit,
        );
    },
  );

  it.each([
    ['enable', 'lock', 'link'],
    ['enable', 'daemon-reload', 'start'],
    ['drain', 'show', 'disable'],
    ['disable', 'disable', 'unlink'],
  ] as const)(
    'stops %s after losing the lock during %s, before %s',
    async (action, step, forbidden) => {
      if (action !== 'enable') await manageRunnerService('enable', args);
      const link = vi.spyOn(fs, 'link');
      const systemctl = run.getMockImplementation()!;
      run.mockClear();
      vi.spyOn(lockfile, 'lock').mockImplementationOnce(async (_, options) => {
        const loseLock = () => options?.onCompromised?.(new Error('lock lost'));
        if (step === 'lock') loseLock();
        run.mockImplementation(async (...command) => {
          const output = await systemctl(...command);
          if (command[2] === step) loseLock();
          return output;
        });
        return async () => {};
      });
      await expect(manageRunnerService(action, args)).rejects.toThrow(
        /lock lost/,
      );
      if (action === 'enable')
        await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
      if (forbidden === 'link') expect(link).not.toHaveBeenCalled();
      else if (forbidden === 'unlink')
        await expect(fs.stat(file)).resolves.toBeDefined();
      else
        expect(run.mock.calls.map((call) => call[2])).not.toContain(forbidden);
    },
  );

  it.each(['start', 'enable'])(
    'rolls back when the pairing lock is lost during %s',
    async (action) => {
      const lock = new AbortController();
      const systemctl = run.getMockImplementation()!;
      run.mockImplementation(async (...command) => {
        const output = await systemctl(...command);
        if (command[2] === action) lock.abort(new Error('pairing lock lost'));
        return output;
      });
      await expect(
        manageRunnerService('enable', args, 0, lock.signal),
      ).rejects.toThrow('pairing lock lost');
      expect(activeState).toBe('inactive');
      await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );

  it('bounds user-bus queries and keeps the full stop deadline for long drains', async () => {
    await manageRunnerService('enable', args, 7200);
    expect(timeouts.get('show')).toBe(5000);
    expect(timeouts.get('enable')).toBe(30_000);
    failures.push('show');
    await assertRunnerDisconnected('/tmp/unrelated.json');
    for (const action of ['status', 'drain', 'disable', 'resume'] as const) {
      await expect(manageRunnerService(action)).rejects.toThrow(
        /systemctl --user show failed.*login session.*user bus/,
      );
    }
    expect(timeouts.has('disable')).toBe(false);
    failures = [];
    await manageRunnerService('drain');
    expect(timeouts.get('disable')).toBeGreaterThan(7500 * 1000);
  });

  it.each(['show', 'disable'])(
    'keeps the service when %s times out',
    async (step) => {
      await manageRunnerService('enable', args);
      const systemctl = run.getMockImplementation()!;
      run.mockImplementation(async (...command) => {
        if (command[2] === step)
          throw Object.assign(new Error('expired'), { killed: true });
        return systemctl(...command);
      });
      await expect(manageRunnerService('disable')).rejects.toThrow(
        step + ' timed out',
      );
      if (step === 'disable')
        expect(run).toHaveBeenCalledWith(
          'systemctl',
          '--user',
          'disable',
          '--now',
          unit,
        );
      await expect(fs.stat(file)).resolves.toBeDefined();
    },
  );

  it('shows the systemctl failure detail without echoing stdout', async () => {
    await manageRunnerService('enable', args);
    const missing = Object.assign(new Error('not found'), { code: 'ENOENT' });
    run.mockRejectedValueOnce(missing);
    await expect(manageRunnerService('status')).rejects.toThrow(
      'systemctl in /usr/bin:/bin',
    );
    run.mockRejectedValueOnce(
      Object.assign(new Error('child process failed'), {
        stderr: '\x1b[31mControl process exited. See journalctl.\x1b[0m\n',
        stdout: 'unrelated unit metadata',
      }),
    );
    await expect(manageRunnerService('status')).rejects.toThrow(
      /^systemctl --user show failed\. Control process exited\. See journalctl\.\nCheck .*user bus is available\.$/,
    );
  });

  it('allows drain and removal after an earlier run failed', async () => {
    await manageRunnerService('enable', args);
    activeState = 'failed';
    result = 'exit-code';
    expect(await manageRunnerService('drain')).toContain('drained');
    await manageRunnerService('resume');
    activeState = 'failed';
    result = 'exit-code';
    expect(await manageRunnerService('disable')).toContain('removed');
    await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['activating', 'inactive'])(
    'clears the stale result of an %s runner before uninstalling',
    async (state) => {
      await manageRunnerService('enable', args);
      activeState = state;
      result = 'exit-code';
      run.mockClear();
      await expect(manageRunnerService('disable')).resolves.toContain(
        'removed',
      );
      expect(run.mock.calls.map((call) => call[2])).toEqual([
        'show',
        'reset-failed',
        'disable',
        'show',
        'daemon-reload',
      ]);
      await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );

  it.each(['start', 'disable'])(
    'preserves a replacement unit when %s races enable rollback',
    async (step) => {
      await manageRunnerService('enable', args, 7200);
      const replacement = await fs.readFile(file, 'utf8');
      await manageRunnerService('disable');
      run.mockClear();
      failures.push('enable');
      const systemctl = run.getMockImplementation()!;
      run.mockImplementation(async (...command) => {
        const output = await systemctl(...command);
        if (command[2] === step) await fs.writeFile(file, replacement);
        return output;
      });
      await expect(manageRunnerService('enable', args)).rejects.toThrow(
        'enable failed',
      );
      expect(await fs.readFile(file, 'utf8')).toBe(replacement);
      expect(run.mock.calls.some((call) => call[2] === 'disable')).toBe(
        step === 'disable',
      );
    },
  );

  it.each(['enable', 'resume'] as const)(
    'does not report success on %s when the service exits immediately',
    async (action) => {
      if (action === 'resume') {
        await manageRunnerService('enable', args);
        await manageRunnerService('drain');
      }
      const systemctl = run.getMockImplementation()!;
      run.mockImplementation(async (...command) => {
        const output = await systemctl(...command);
        if (command[2] === 'enable') {
          activeState = 'failed';
          result = 'exit-code';
        }
        return output;
      });
      await expect(manageRunnerService(action, args)).rejects.toThrow(
        /startup not confirmed/,
      );
      expect(activeState).toBe('inactive');
      expect(await manageRunnerService('status')).toContain(
        action === 'resume' ? 'disabled' : 'not installed',
      );
    },
  );

  it('keeps an addressable unit if rollback cannot stop the manager', async () => {
    failures.push('enable', 'disable');
    await expect(manageRunnerService('enable', args)).rejects.toMatchObject({
      message: expect.stringMatching(
        /enable failed.*Rollback failed.*disable failed/s,
      ),
      cause: expect.objectContaining({
        message: expect.stringContaining('enable failed'),
      }),
    });
    await expect(assertRunnerDisconnected(args[6])).rejects.toThrow(
      'runner disable',
    );
    failures = [];
    await manageRunnerService('disable');
    await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not overwrite existing files or operate on modified units', async () => {
    await manageRunnerService('enable', args);
    await fs.appendFile(file, '# local edits');
    run.mockClear();
    await expect(manageRunnerService('enable', args)).rejects.toMatchObject({
      code: 'EEXIST',
      message: expect.stringContaining('runner disable'),
    });
    for (const action of ['drain', 'resume', 'disable', 'status'] as const) {
      await expect(manageRunnerService(action)).rejects.toThrow(/modified/);
    }
    expect(run).not.toHaveBeenCalled();
    expect(await fs.readFile(file, 'utf8')).toContain('# local edits');
    await expect(assertRunnerDisconnected(args[6])).rejects.toThrow(
      /runner disable/,
    );
  });

  it('preserves a unit changed while systemd was stopping it', async () => {
    await manageRunnerService('enable', args);
    const systemctl = run.getMockImplementation()!;
    run.mockImplementation(async (...command) => {
      const result = await systemctl(...command);
      if (command[2] === 'disable') await fs.appendFile(file, '# edited');
      return result;
    });
    await expect(manageRunnerService('disable')).rejects.toThrow(/modified/);
    expect(await fs.readFile(file, 'utf8')).toContain('# edited');
  });

  it.each(['missing', 'malformed'])(
    'refuses new worker roots when the installed manager configuration is %s',
    async (condition) => {
      await manageRunnerService('enable', [...args.slice(0, -1), manager]);
      if (condition === 'malformed') await fs.writeFile(manager, '{');
      const pairing = condition === 'missing' ? '/tmp/other.json' : args[6];
      const workspace = path.join(root, 'workspace');
      await expect(checkRunnerPairing(pairing, [workspace])).rejects.toThrow(
        `Cannot read the installed runner manager configuration at ${manager} referenced by ${file}.`,
      );
    },
  );

  it('reports invalid installed paths separately from a root conflict', async () => {
    await manageRunnerService('enable', [...args.slice(0, -1), manager]);
    await fs.writeFile(
      manager,
      JSON.stringify({ stateDir: root, logDir: 'relative' }),
    );
    await expect(checkRunnerPairing(args[6], [root])).rejects.toThrow(
      /Invalid runner manager configuration.*manager.json.*logDir/,
    );
  });

  it('blocks disconnect only for the exact installed configuration, even while drained', async () => {
    const config = args[6];
    await assertRunnerDisconnected(config);
    await manageRunnerService('enable', args);
    await manageRunnerService('drain');
    await assertRunnerDisconnected('/tmp/runner.json');
    await assertRunnerDisconnected('/tmp/%i');
    await expect(assertRunnerDisconnected(config)).rejects.toThrow(
      'qwen worker runner disable',
    );
    await manageRunnerService('disable');
    await assertRunnerDisconnected(config);
    await fs.writeFile(file, 'unrelated');
    await assertRunnerDisconnected(config);
  });

  it.each(['/bin/node', '/usr/bin/nodejs'])(
    'recognizes all override options written by enable with %s',
    async (node) => {
      await manageRunnerService('enable', [
        node,
        ...args.slice(1),
        '--repo=org/name',
        '--slots=3',
        '--labels=linux,x64',
      ]);
      await assertRunnerDisconnected('/tmp/other.json');
      await expect(assertRunnerDisconnected(args[6])).rejects.toThrow(
        /runner disable/,
      );
    },
  );

  it.each([
    ['/bin/sh', '-c', '/opt/runner'],
    ['/usr/bin/env', 'PATH=/tmp/bin'],
    ['/usr/bin/env'],
    ['/bin/bash', '/opt/cli.js'],
  ])('does not trust a marked unit that wraps %s', async (...launcher) => {
    await manageRunnerService('enable', [...launcher, ...args.slice(2)]);
    await expect(assertRunnerDisconnected(args[6])).rejects.toThrow(
      /cannot determine/i,
    );
  });

  it('follows systemd continuations and ignores commented runner commands on disconnect', async () => {
    await manageRunnerService('enable', args);
    const command = [
      'ExecStart=/bin/qwen worker runner start \\',
      '  # local config',
      '  --config \\',
      '  "/tmp/%%i-$$USER" --manager-config /tmp/manager.json',
    ].join('\n');
    await fs.writeFile(file, '[Service]\n' + command);
    await expect(assertRunnerDisconnected(args[6])).rejects.toThrow(
      'runner disable',
    );
    await assertRunnerDisconnected('/tmp/manager.json');
    await fs.writeFile(file, '[Service]\n# ' + command);
    await assertRunnerDisconnected(args[6]);
  });

  it.each([
    '',
    '--config " "',
    '--config %h/.qwen/personal-worker.json',
    '--config ${HOME}/.qwen/personal-worker.json',
    '--config .qwen/personal-worker.json',
    '--config /tmp/a.json --config=/tmp/b.json',
  ])('refuses to infer a service pairing from %j', async (option) => {
    vi.spyOn(os, 'userInfo').mockReturnValue({
      ...os.userInfo(),
      homedir: root,
    });
    vi.stubEnv('HOME', root);
    vi.stubEnv('QWEN_PERSONAL_WORKER_CONFIG', '/tmp/shell-only.json');
    const config = path.join(
      await fs.realpath(root),
      '.qwen/personal-worker.json',
    );
    await manageRunnerService('enable', args);
    const command =
      'ExecStart=/bin/qwen worker runner start --manager-config /tmp/runner.json';
    await fs.writeFile(file, `[Service]\n${command} ${option}\n`);
    await expect(assertRunnerDisconnected(config)).rejects.toThrow(
      /cannot determine/i,
    );
    await expect(
      assertRunnerDisconnected('/tmp/shell-only.json'),
    ).rejects.toThrow(/cannot determine/i);
    // A redirected HOME changes the client, not the user manager.
    vi.stubEnv('HOME', path.join(root, 'other-shell'));
    await expect(assertRunnerDisconnected(config)).rejects.toThrow(
      /cannot determine/i,
    );
    await fs.writeFile(
      file,
      `[Service]\n${command} --config /tmp/other.json\n`,
    );
    await assertRunnerDisconnected(config);
    await fs.writeFile(file, '[Service]\nExecStart=/bin/true\n');
    await assertRunnerDisconnected(config);
  });

  it('does not inspect Linux units on other platforms', async () => {
    await manageRunnerService('enable', args);
    run.mockClear();
    vi.stubGlobal('process', { ...process, platform: 'darwin' });
    try {
      await assertRunnerDisconnected(args[6]);
      await expect(manageRunnerService('status')).rejects.toThrow(
        /Linux systemd/,
      );
      expect(run).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('inspects a readable unit owned by a different user without managing it', async () => {
    await manageRunnerService('enable', args);
    run.mockClear();
    const uid = (await fs.stat(file)).uid;
    const getuid = vi
      .spyOn(process as { getuid(): number }, 'getuid')
      .mockReturnValue(uid + 1);
    try {
      await expect(manageRunnerService('disable')).rejects.toThrow('foreign');
      await expect(assertRunnerDisconnected(args[6])).rejects.toThrow(
        'runner disable',
      );
      expect(run).not.toHaveBeenCalled();
      await assertRunnerDisconnected('/tmp/other.json');
      expect(run.mock.calls.map((call) => call[2])).toEqual(['show']);
    } finally {
      getuid.mockRestore();
    }
  });

  it('protects modules loaded by a CLI shim outside its bin directory', async () => {
    const shim = path.join(root, 'qwen');
    const target = path.join(root, 'dist', 'cli.js');
    await fs.mkdir(path.dirname(target));
    await fs.symlink(target, shim);
    await fs.writeFile(target, '#!/bin/sh\nexec node /opt/cli.js "$@"\n', {
      mode: 0o755,
    });
    await fs.writeFile(
      manager,
      JSON.stringify({ stateDir: root, logDir: root }),
    );
    await manageRunnerService('enable', [shim, ...args.slice(2, -1), manager]);
    await expect(
      checkRunnerPairing(args[6], [runnerRuntimeDir()]),
    ).rejects.toThrow(/outside worker roots/);
    await expect(
      checkRunnerPairing(args[6], [
        path.join(root, 'dist', 'ephemeral-runner'),
      ]),
    ).rejects.toThrow(/outside worker roots/);
    await checkRunnerPairing(args[6], [path.join(root, 'other')]);
  });

  it('keeps the installed CLI and runner modules outside new roots', async () => {
    await fs.writeFile(
      manager,
      JSON.stringify({ stateDir: root, logDir: root }),
    );
    const workspace = path.join(root, '100% mine');
    vi.stubEnv('PATH', path.join(workspace, 'bin'));
    await manageRunnerService('enable', [...args.slice(0, -1), manager]);
    vi.stubEnv('PATH', '/usr/bin');
    for (const dir of [
      '/opt/a b',
      '/opt/a b/ephemeral-runner',
      workspace,
      path.dirname(file),
      file + '.d',
    ]) {
      await expect(checkRunnerPairing(args[6], [dir])).rejects.toThrow(
        /outside worker roots/,
      );
    }
    await fs.appendFile(file, '# edited\n');
    await expect(checkRunnerPairing(args[6], [workspace])).rejects.toThrow(
      /outside worker roots/,
    );
  });

  it('names an existing but unreadable unit or drop-in directory', async () => {
    await manageRunnerService('enable', args);
    const failure = Object.assign(new Error('permission denied'), {
      code: 'EACCES',
    });
    vi.spyOn(fs, 'realpath').mockRejectedValueOnce(failure);
    await expect(assertRunnerDisconnected('/tmp/other.json')).rejects.toThrow(
      'Cannot inspect ' + file,
    );
    await fs.mkdir(file + '.d');
    vi.spyOn(fs, 'readdir').mockRejectedValueOnce(failure);
    await expect(assertRunnerDisconnected('/tmp/other.json')).rejects.toThrow(
      'Cannot inspect ' + file + '.d',
    );
  });

  it.each([true, false])(
    'checks shared units before changing a pairing (offline=%s)',
    async (offline) => {
      if (offline) failures.push('show');
      const shared = path.join(root, 'shared');
      vi.stubEnv('XDG_CONFIG_DIRS', shared);
      const dir = path.join(shared, 'systemd', 'user');
      properties = { LoadState: 'loaded', FragmentPath: path.join(dir, unit) };
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(
        manager,
        JSON.stringify({ stateDir: path.join(root, 'state'), logDir: root }),
      );
      await fs.writeFile(
        path.join(dir, unit),
        `[Service]\nExecStart=/bin/node /opt/cli.js worker runner start --config /tmp/paired.json --manager-config "${manager}"\n`,
      );
      await expect(
        assertRunnerDisconnected('/tmp/paired.json'),
      ).rejects.toThrow(/runner disable/);
      await expect(
        checkRunnerPairing('/tmp/paired.json', [path.join(root, 'state')]),
      ).rejects.toThrow(/outside worker roots/);
      await assertRunnerDisconnected('/tmp/other.json');
    },
  );

  it('refuses disconnect if systemd reports an override outside the user directory', async () => {
    await manageRunnerService('enable', args);
    properties['DropInPaths'] =
      '/etc/systemd/user/qwen-worker-runner.service.d/custom.conf';
    await expect(assertRunnerDisconnected('/tmp/second.json')).rejects.toThrow(
      /drop-in/,
    );
  });

  it('rejects a loaded service whose definition needs a reload', async () => {
    await manageRunnerService('enable', args);
    properties['NeedDaemonReload'] = 'yes';
    await expect(assertRunnerDisconnected('/tmp/other.json')).rejects.toThrow(
      /daemon-reload/,
    );
    await expect(manageRunnerService('resume')).rejects.toThrow(
      /daemon-reload/,
    );
  });

  it('protects a loaded service outside the current XDG configuration', async () => {
    await manageRunnerService('enable', args);
    vi.stubEnv('XDG_CONFIG_HOME', path.join(root, 'other'));
    await expect(assertRunnerDisconnected(args[6])).rejects.toThrow(file);
    await expect(assertRunnerDisconnected(args[6])).rejects.toThrow(
      /cannot determine/i,
    );
    for (const action of ['status', 'drain', 'disable', 'resume'] as const) {
      await expect(manageRunnerService(action)).rejects.toThrow(file);
    }
    await expect(fs.stat(file)).resolves.toBeDefined();
  });

  it('can report status while a drain holds the service lock', async () => {
    await manageRunnerService('enable', args);
    activeState = 'deactivating';
    await withPersonalWorkerLock(file, 'service', async () => {
      await expect(manageRunnerService('status')).resolves.toContain(
        'deactivating',
      );
    });
  }, 15000);

  it('does not report stale status if the unit disappears during show', async () => {
    await manageRunnerService('enable', args);
    const systemctl = run.getMockImplementation()!;
    run.mockImplementation(async (...command) => {
      const output = await systemctl(...command);
      if (command[2] === 'show') await fs.unlink(file);
      return output;
    });
    await expect(manageRunnerService('status')).rejects.toThrow(
      `${file} changed`,
    );
  });

  it.each([
    ['Environment=PAIR=/tmp/second.json', '--config $PAIR'],
    ['Environment="FLAGS=--config /tmp/second.json"', '$FLAGS'],
    ['Environment=EXTRA=--config=/tmp/second.json', '${EXTRA}'],
    ['Environment=OPTION=config', '--${OPTION}=/tmp/second.json'],
    [
      'Environment=EXTRA=--config=/tmp/second.json',
      '--config /tmp/other.json ${EXTRA}',
    ],
    ['EnvironmentFile=/tmp/runner.env', '--config=${PAIR}'],
    ['WorkingDirectory=/tmp', '--config second.json'],
    ['Environment=QWEN_PERSONAL_WORKER_CONFIG=/tmp/second.json', ''],
    ['PassEnvironment=QWEN_PERSONAL_WORKER_CONFIG', ''],
    ['PassEnvironment=HOME', '--config ${HOME}/second.json'],
    ['Environment=HOME=/tmp', '--config ${HOME}/second.json'],
    ['EnvironmentFile=/tmp/runner.env', ''],
    ['', '--config %t/second.json'],
    ['', '--config /tmp/%u/second.json'],
    ['', '--config /tmp/${USER}/second.json'],
  ])(
    'preserves pairings for runtime-dependent settings %s %s',
    async (setting, option) => {
      vi.stubEnv('HOME', os.userInfo().homedir);
      await manageRunnerService('enable', args);
      await fs.writeFile(
        file,
        `[Service]\n${setting}\nExecStart=/bin/qwen worker runner start --manager-config /tmp/manager.json ${option}\n`,
      );
      await expect(
        assertRunnerDisconnected('/tmp/second.json'),
      ).rejects.toThrow(/cannot determine/i);
    },
  );

  it.each([
    '/bin/true ; /bin/qwen worker runner start --config /tmp/worker.json --manager-config /tmp/manager.json',
    '/bin/qwen worker runner start --config /tmp/other.json ; /opt/local/run-worker',
  ])(
    'refuses a compound service command even without a user bus: %s',
    async (command) => {
      await manageRunnerService('enable', args);
      failures.push('show');
      await fs.writeFile(
        file,
        `[Service]\nType=oneshot\nExecStart=${command}\n`,
      );
      await expect(
        assertRunnerDisconnected('/tmp/worker.json'),
      ).rejects.toThrow(/cannot determine/i);
    },
  );

  it.each([
    '/bin/sh -c "exec /bin/qwen worker runner start --config /tmp/worker.json"',
    '/opt/local/run-worker',
    '/usr/bin/env -S "qwen worker runner start --config /tmp/worker.json"',
    '/usr/bin/env bash -lc "qwen worker runner start --config /tmp/worker.json"',
    '/usr/bin/env QWEN_PERSONAL_WORKER_CONFIG=/tmp/worker.json /bin/qwen worker runner start',
  ])('protects the pairing behind the command wrapper %s', async (command) => {
    vi.stubEnv('HOME', os.userInfo().homedir);
    await manageRunnerService('enable', args);
    await fs.writeFile(file, `[Service]\nExecStart=${command}\n`);
    await expect(assertRunnerDisconnected('/tmp/worker.json')).rejects.toThrow(
      /cannot determine/i,
    );
  });

  it('gives an explicit runner config precedence over an env assignment', async () => {
    await manageRunnerService('enable', args);
    await fs.writeFile(
      file,
      '[Service]\nExecStart=/usr/bin/env QWEN_PERSONAL_WORKER_CONFIG=/tmp/other.json /bin/qwen worker runner start --config /tmp/worker.json\n',
    );
    await assertRunnerDisconnected('/tmp/other.json');
    await expect(assertRunnerDisconnected('/tmp/worker.json')).rejects.toThrow(
      'runner disable',
    );
  });

  it('recognizes a symlink to the same pairing in an edited unit', async () => {
    await manageRunnerService('enable', args);
    const config = path.join(root, 'worker.json');
    const alias = path.join(root, 'worker alias.json');
    await fs.writeFile(config, '{}');
    await fs.symlink(config, alias);
    await fs.writeFile(
      file,
      `[Service]\nExecStart=/bin/qwen worker runner start --config '${alias}'\n`,
    );
    await expect(
      assertRunnerDisconnected(await fs.realpath(config)),
    ).rejects.toThrow('runner disable');
  });

  it.each([
    'ExecCondition',
    'ExecStartPre',
    'ExecStartPost',
    'ExecReload',
    'ExecStop',
    'ExecStopPost',
  ])('protects the pairing referenced only by %s', async (directive) => {
    await manageRunnerService('enable', args);
    await fs.writeFile(
      file,
      `[Service]\n${directive}=/bin/qwen worker runner start --config /tmp/worker.json --manager-config /tmp/manager.json\nExecStart=/bin/true\n`,
    );
    await expect(assertRunnerDisconnected('/tmp/worker.json')).rejects.toThrow(
      'runner disable',
    );
    await assertRunnerDisconnected('/tmp/manager.json');
  });

  it('ignores config-like text inside a different argument or directive', async () => {
    await manageRunnerService('enable', args);
    await fs.writeFile(
      file,
      [
        '[Service]',
        'ExecSearchPath=/tmp/with --config /tmp/worker.json',
        'Environment="EXTRA= --config /tmp/worker.json "',
        'ExecStart=/bin/qwen worker runner start --manager-config "/tmp/with --config /tmp/worker.json inside" --config /tmp/worker.json.bak',
      ].join('\n'),
    );
    await assertRunnerDisconnected('/tmp/worker.json');
  });

  it('stops a resumed service if restoring autostart fails', async () => {
    await manageRunnerService('enable', args);
    await manageRunnerService('drain');
    failures.push('enable');
    await expect(manageRunnerService('resume')).rejects.toThrow(
      'enable failed',
    );
    expect(run.mock.calls.slice(-2).map((call) => call[2])).toEqual([
      'disable',
      'show',
    ]);
  });

  it('keeps long drains within the systemd deadline and checks rollback cleanup', async () => {
    failures.push('enable', 'cleanup');
    await expect(manageRunnerService('enable', args, 7200)).rejects.toThrow(
      /cleanup not confirmed/,
    );
    expect(await fs.readFile(file, 'utf8')).toContain('TimeoutStopSec=7500');
  });

  it('refuses symlinks even to an owned unit', async () => {
    await manageRunnerService('enable', args);
    await fs.rename(file, `${file}.orig`);
    await fs.symlink(`${file}.orig`, file);
    run.mockClear();
    await expect(manageRunnerService('disable')).rejects.toMatchObject({
      code: 'ELOOP',
    });
    await expect(assertRunnerDisconnected(args[6])).rejects.toThrow(
      /runner disable/,
    );
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    ['ActiveState', 'active'],
    ['UnitFileState', 'enabled'],
  ])(
    'keeps the unit if %s remains %s after disable --now',
    async (key, value) => {
      await manageRunnerService('enable', args);
      properties[key] = value;
      for (const action of ['drain', 'disable'] as const) {
        await expect(manageRunnerService(action)).rejects.toThrow(
          /cleanup not confirmed/,
        );
        expect((await fs.stat(file)).isFile()).toBe(true);
      }
    },
  );

  it('does not report a successful drain or uninstall if Fleet exited with a cleanup error', async () => {
    await manageRunnerService('enable', args);
    failures.push('cleanup');
    for (const action of ['drain', 'disable'] as const) {
      await expect(manageRunnerService(action)).rejects.toThrow(
        /cleanup not confirmed/,
      );
    }
    expect((await fs.stat(file)).isFile()).toBe(true);
  });

  it('leaves installed units alone on drain failure', async () => {
    await manageRunnerService('enable', args);
    failures.push('disable');
    for (const action of ['drain', 'disable'] as const)
      await expect(manageRunnerService(action)).rejects.toThrow(
        'disable failed',
      );
    expect((await fs.stat(file)).isFile()).toBe(true);
  });

  it.each([
    ['LoadState', 'not-found'],
    ['FragmentPath', '/etc/systemd/user/other.service'],
    ['DropInPaths', '/etc/systemd/user/custom.conf'],
  ])('refuses to manage a unit with unexpected %s', async (key, value) => {
    await manageRunnerService('enable', args);
    properties[key] = value;
    run.mockClear();
    await expect(manageRunnerService('resume')).rejects.toThrow(/overrides/);
    expect(run.mock.calls.map((call) => call[2])).toEqual(['show']);
    expect((await fs.stat(file)).isFile()).toBe(true);
  });
});
