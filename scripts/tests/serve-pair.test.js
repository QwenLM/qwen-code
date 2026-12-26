/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import {
  endpoint,
  measure,
  runPairs,
  sandboxArgs,
} from '../startup-benchmark/serve-pair.mjs';

const spawn = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (original) => ({
  ...(await original()),
  spawn,
}));
vi.mock('node:timers/promises', () => ({ setTimeout: vi.fn() }));
vi.mock('../startup-benchmark/lib.mjs', () => ({
  processTree: (pid) => [{ pid }, { pid: pid + 1 }],
  rssMb: (pids) => pids.length * 10,
}));

const url = 'http://127.0.0.1:32123';
const managed = `WebShell: ${url}/#token=fake`;
const legacy = `qwen serve listening on ${url} (mode=local, workspace=/state/project)`;

function launch(output) {
  const child = Object.assign(new EventEmitter(), {
    pid: 42,
    stdout: new PassThrough(),
    kill: vi.fn(() => child.emit('exit', 0)),
  });
  child.stdout.end(`${output}\n`);
  spawn.mockReturnValueOnce(child);
  return child;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('restarts with the same state only within a mode', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'serve-pair-test-'));
  try {
    const samples = await runPairs(base, async (state, mode, cache) => {
      for (const dir of ['home', 'qwen', 'project']) {
        const marker = path.join(state, dir, 'marker');
        if (cache === 'cold') fs.writeFileSync(marker, mode, { flag: 'wx' });
        else expect(fs.readFileSync(marker, 'utf8')).toBe(mode);
      }
    });
    expect(samples.map(({ mode, cache }) => `${mode}:${cache}`)).toEqual([
      'legacy:cold',
      'legacy:warm',
      'managed-only:cold',
      'managed-only:warm',
    ]);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

it('accepts only the selected loopback banner and separates the token', () => {
  expect(endpoint('managed-only', managed)).toEqual({ url, token: 'fake' });
  expect(endpoint('legacy', legacy)).toEqual({ url });
  expect(endpoint('managed-only', legacy)).toBeUndefined();
  expect(endpoint('legacy', managed)).toBeUndefined();
  expect(
    endpoint('legacy', legacy.replace('127.0.0.1', 'example.org')),
  ).toBeUndefined();
});

it('uses private namespaces and only binds the mode state writable', () => {
  const args = sandboxArgs('/tmp/state', '/tmp/runtime', '/jdk', 'legacy');
  expect(args).toEqual(
    expect.arrayContaining([
      '--unshare-all',
      '--die-with-parent',
      '--proc',
      '--tmpfs',
      '--new-session',
    ]),
  );
  expect(args).not.toContain('--share-net');
  expect(args).not.toContain('/');
  expect(args.filter((x) => x === '--bind')).toHaveLength(1);
  expect(
    args.slice(args.indexOf('--bind'), args.indexOf('--bind') + 3),
  ).toEqual(['--bind', '/tmp/state', '/state']);
});

it('allows a missing /lib64 without making /lib optional', () => {
  const args = sandboxArgs('/tmp/state', '/tmp/runtime', '/jdk', 'legacy');
  expect(args[args.indexOf('/lib64') - 1]).toBe('--ro-bind-try');
  expect(args[args.indexOf('/lib') - 1]).toBe('--ro-bind');
});

it('does not restart from state left by a forced cold shutdown', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'serve-pair-test-'));
  const child = launch(legacy);
  child.kill.mockImplementation((signal) => {
    if (signal === 'SIGKILL') child.emit('exit', null, signal);
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ status: 'ok' })),
  );
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const sample = vi.fn().mockImplementationOnce(() => measure('legacy'));
    await Promise.all([
      expect(runPairs(base, sample)).rejects.toThrow('SIGKILL'),
      vi.advanceTimersByTimeAsync(30000),
    ]);
    expect(child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
    expect(sample).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

it('rejects a nonzero shutdown even after successful probes', async () => {
  const child = launch(legacy);
  child.kill.mockImplementation(() => child.emit('exit', 1, null));
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ status: 'ok' })),
  );
  await expect(measure('legacy')).rejects.toThrow('CLI shutdown failed (1)');
});

it('refuses a hybrid gateway even with a WebShell banner and stops the CLI', async () => {
  const child = launch(managed);
  await expect(measure('managed-only')).rejects.toThrow(
    'Expected managed-only',
  );
  expect(child.kill).toHaveBeenCalledWith('SIGTERM');
});

it('stops on a failed probe without reporting a sample', async () => {
  const child = launch(legacy);
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('failed probe')));
  await expect(measure('legacy')).rejects.toThrow('failed probe');
  expect(child.kill).toHaveBeenCalledWith('SIGTERM');
});

it.each(['legacy', 'managed-only'])(
  'checks %s twice and sums the entire tree',
  async (mode) => {
    const child = launch(
      mode === 'legacy'
        ? legacy
        : `Mode: managed-only (no legacy local daemon)\n${managed}`,
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ status: 'ok' })),
    );
    const result = await measure(mode);
    expect(spawn.mock.calls[0][1].includes('--managed-only')).toBe(
      mode === 'managed-only',
    );
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledWith(
      `${url}/health`,
      expect.objectContaining({
        redirect: 'error',
        headers:
          mode === 'managed-only' ? { Authorization: 'Bearer fake' } : {},
      }),
    );
    expect(result).toMatchObject({ processes: 2, idleRssMiB: 20 });
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  },
);
