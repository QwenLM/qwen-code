/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  assertRunnerDisconnected,
  manageRunnerService,
} from './runner-service.js';

const run = vi.hoisted(() => vi.fn<(...args: string[]) => Promise<string>>());
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  execFile: (
    command: string,
    args: string[],
    done: (error: unknown, result?: { stdout: string }) => void,
  ) => {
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
  let failures: string[];
  let overrides: string;
  let failed: boolean;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'runner-service-'));
    file = path.join(root, 'systemd', 'user', unit);
    vi.stubEnv('XDG_CONFIG_HOME', root);
    vi.stubEnv('GH_TOKEN', 'secret-value');
    failures = [];
    overrides = '';
    failed = false;
    let running = false;
    run
      .mockReset()
      .mockImplementation(async (command, user, action, ...rest) => {
        expect([command, user]).toEqual(['systemctl', '--user']);
        if (action !== 'daemon-reload') expect(rest.at(-1)).toBe(unit);
        if (action === 'start') failed = failures.includes(action);
        if (failures.includes(action)) throw new Error(`${action} failed`);
        if (action === 'reset-failed') failed = false;
        if (action === 'disable') running = false;
        if (action === 'start') running = true;
        if (action !== 'show') return '';
        const active = failed ? 'failed' : running ? 'active' : 'inactive';
        const result =
          failed || failures.includes('cleanup') ? 'exit-code' : 'success';
        return `LoadState=loaded\nFragmentPath=${file}\nDropInPaths=${overrides}\nActiveState=${active}\nUnitFileState=${running ? 'enabled' : 'disabled'}\nResult=${result}\n`;
      });
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('installs an isolated, escaped service and manages persistent drain/resume', async () => {
    expect(await manageRunnerService('status')).toContain('not installed');
    expect(run).not.toHaveBeenCalled();
    await manageRunnerService('enable', args);
    const text = await fs.readFile(file, 'utf8');
    expect(text).toContain(
      'ExecStart=/bin/node "/opt/a b/cli.js" worker runner start --config "/tmp/%%i-$$USER" --manager-config /tmp/runner.json',
    );
    expect(text).toContain('Environment="PATH=/bin:');
    expect(text).not.toMatch(/GH_TOKEN|secret-value/);
    expect(text).toContain(
      'KillMode=mixed\nTimeoutStopSec=3600\nSuccessExitStatus=143',
    );
    expect(text).toContain('WantedBy=default.target');
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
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
      'disable',
      'show',
      'show',
      'start',
      'enable',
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

  it('allows drain and removal after an earlier run failed', async () => {
    await manageRunnerService('enable', args);
    failed = true;
    expect(await manageRunnerService('drain')).toContain('drained');
    await manageRunnerService('resume');
    failed = true;
    expect(await manageRunnerService('disable')).toContain('removed');
    await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps an addressable unit if rollback cannot stop the manager', async () => {
    failures.push('enable', 'disable');
    await expect(manageRunnerService('enable', args)).rejects.toThrow(
      'disable failed',
    );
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
    });
    for (const action of ['drain', 'resume', 'disable', 'status'] as const) {
      await expect(manageRunnerService(action)).rejects.toThrow(/modified/);
    }
    expect(run).not.toHaveBeenCalled();
    expect(await fs.readFile(file, 'utf8')).toContain('# local edits');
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
    expect(run).not.toHaveBeenCalled();
  });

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

  it('leaves installed units alone on drain failure or external overrides', async () => {
    await manageRunnerService('enable', args);
    failures.push('disable');
    await expect(manageRunnerService('disable')).rejects.toThrow(
      'disable failed',
    );
    overrides = '/etc/systemd/user/custom.conf';
    run.mockClear();
    await expect(manageRunnerService('resume')).rejects.toThrow(/overrides/);
    expect(run.mock.calls.map((call) => call[2])).toEqual(['show']);
    expect((await fs.stat(file)).isFile()).toBe(true);
  });
});
