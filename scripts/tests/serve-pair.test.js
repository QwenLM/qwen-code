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
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import {
  endpoint,
  measure,
  resolveBenchmarkServerJar,
  runPairs,
  sandboxArgs,
} from '../startup-benchmark/serve-pair.mjs';

const { spawn, processTree, rssMb } = vi.hoisted(() => ({
  spawn: vi.fn(),
  processTree: vi.fn((pid) => [{ pid }, { pid: pid + 1 }]),
  rssMb: vi.fn((pids) => pids.length * 10),
}));
vi.mock('node:child_process', async (original) => ({
  ...(await original()),
  spawn,
}));
vi.mock('node:timers/promises', () => ({
  // Without a real delay, a poll that never ends starves the test timeout and
  // fills the heap with mock calls, which ends the whole run.
  setTimeout: vi.fn(() => {
    if (delay.mock.calls.length > 100) throw new Error('Polling never ended');
  }),
}));
vi.mock('../startup-benchmark/lib.mjs', () => ({ processTree, rssMb }));

const repoRoot = path.resolve(import.meta.dirname, '../..');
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
  vi.restoreAllMocks();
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
  for (const dest of ['/app/dist', '/app/node_modules']) {
    const index = args.indexOf(dest);
    expect(index).toBeGreaterThan(-1);
    expect(args[index - 2]).toBe('--ro-bind');
    expect(args[index - 1]).toBe(path.join(repoRoot, dest.slice(5)));
  }
});

it('points missing server-local builds at the AOT profile', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'serve-pair-jar-'));
  try {
    const parent = path.join(root, 'packages', 'managed-agent-server');
    fs.mkdirSync(parent, { recursive: true });
    fs.writeFileSync(
      path.join(parent, 'pom.xml'),
      '<project><artifactId>qwen-managed-agent-parent</artifactId><version>1.0</version></project>',
    );
    expect(() => resolveBenchmarkServerJar(root)).toThrow(
      'Managed server JAR not found under',
    );
    expect(() => resolveBenchmarkServerJar(root)).toThrow(
      '-Pmanaged-local-aot',
    );
    const fullJar = path.join(
      parent,
      'server',
      'target',
      'qwen-managed-agent-server-1.0-exec.jar',
    );
    fs.mkdirSync(path.dirname(fullJar), { recursive: true });
    fs.writeFileSync(fullJar, 'full-jar');
    expect(() => resolveBenchmarkServerJar(root)).toThrow(
      `Found ${fullJar}, but this benchmark needs the AOT server-local JAR`,
    );
    expect(() => resolveBenchmarkServerJar(root)).toThrow(
      '-Pmanaged-local-aot',
    );
    const localJar = path.join(
      parent,
      'server-local',
      'target',
      'qwen-managed-agent-server-local-1.0-exec.jar',
    );
    fs.mkdirSync(path.dirname(localJar), { recursive: true });
    fs.writeFileSync(localJar, 'local-jar');
    expect(resolveBenchmarkServerJar(root)).toBe(localJar);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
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
    const run = runPairs(base, sample);
    run.catch(() => {});
    await vi.advanceTimersByTimeAsync(29999);
    expect(child.kill.mock.calls).toEqual([['SIGTERM']]);
    await vi.advanceTimersByTimeAsync(1);
    await expect(run).rejects.toThrow('SIGKILL');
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

it('fails fast on an unexpected health status', async () => {
  const child = launch(legacy);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ status: 404 })),
  );
  await expect(measure('legacy')).rejects.toThrow('Health probe returned 404');
  expect(child.kill).toHaveBeenCalledWith('SIGTERM');
});

it('waits for a 200 status:ok health response before timing readiness', async () => {
  const child = launch(legacy);
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce({
      status: 200,
      json: async () => ({ status: 'degraded' }),
    })
    .mockResolvedValueOnce({
      status: 503,
      json: async () => ({ status: 'ok' }),
    })
    .mockImplementation(async () => Response.json({ status: 'ok' }));
  vi.stubGlobal('fetch', fetchMock);
  const result = await measure('legacy');
  expect(fetchMock).toHaveBeenCalledTimes(4);
  expect(result).toMatchObject({ processes: 2, idleRssMiB: 20 });
  expect(child.kill).toHaveBeenCalledWith('SIGTERM');
});

it('keeps managed data under the single writable bind', async () => {
  const child = launch(
    `Mode: managed-only (no legacy local daemon)\n${managed}`,
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ status: 'ok' })),
  );
  await measure('managed-only');
  const cliArgs = spawn.mock.calls[0][1];
  const sandbox = sandboxArgs(
    '/tmp/state',
    '/tmp/runtime',
    '/jdk',
    'managed-only',
  );
  const bindTarget = sandbox[sandbox.indexOf('--bind') + 2];
  const dataDir = cliArgs[cliArgs.indexOf('--managed-data-dir') + 1];
  expect(dataDir.startsWith(`${bindTarget}/`)).toBe(true);
  expect(child.kill).toHaveBeenCalledWith('SIGTERM');
});

it('rejects incomplete process trees and zero RSS at idle', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ status: 'ok' })),
  );
  processTree.mockReturnValueOnce([{ pid: 43 }]);
  const treeChild = launch(legacy);
  await expect(measure('legacy')).rejects.toThrow('Not healthy at idle');
  expect(treeChild.kill).toHaveBeenCalledWith('SIGTERM');
  rssMb.mockReturnValueOnce(0);
  const rssChild = launch(legacy);
  await expect(measure('legacy')).rejects.toThrow('Not healthy at idle');
  expect(rssChild.kill).toHaveBeenCalledWith('SIGTERM');
});

const cacheDir = '/state/data/runtime-cache/key';
const archive = `${cacheDir}/application.jsa`;
const mapping = (file, kb) =>
  `1000-2000 r--p 0000 00:00 1 ${file}\nRss: ${kb} kB\n`;
const withTrainer = [{ pid: 42 }, { pid: 43 }, { pid: 44 }];

function launchManaged(smaps, extraService = false) {
  const child = launch(
    `Mode: managed-only (no legacy local daemon)\n${managed}`,
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ status: 'ok' })),
  );
  const jar = `-jar\0${cacheDir}/app/server.jar\0`;
  vi.spyOn(fs, 'readFileSync').mockImplementation((file) => {
    if (file === '/proc/42/cmdline') return 'node\0';
    if (file === '/proc/43/cmdline')
      return `/jdk/bin/java\0-XX:SharedArchiveFile=${archive}\0${jar}`;
    if (file === '/proc/44/cmdline')
      return extraService
        ? `/jdk/bin/java\0-XX:SharedArchiveFile=${archive}\0${jar}`
        : `/jdk/bin/java\0-XX:ArchiveClassesAtExit=tmp\0${jar}`;
    if (file === '/proc/43/smaps' && smaps !== undefined) return smaps;
    throw new Error('unreadable');
  });
  vi.spyOn(fs, 'lstatSync').mockImplementation((file) =>
    file === archive ? { isFile: () => true, size: 1 } : undefined,
  );
  return child;
}

it('adds CDS only to managed samples when enabled', async () => {
  const child = launch(legacy);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ status: 'ok' })),
  );
  const result = await measure('legacy', 'cold');
  expect(result).not.toHaveProperty('cds');
  expect(delay.mock.calls).toEqual([[5000]]);
  expect(child.kill).toHaveBeenCalledWith('SIGTERM');
});

it('forwards the cache slot only when CDS observation is enabled', () => {
  const without = sandboxArgs(
    '/tmp/state',
    '/tmp/runtime',
    '/jdk',
    'managed-only',
  );
  expect(without.at(-1)).toBe('managed-only');
  expect(without).not.toContain(undefined);
  expect(without.at(-2)).toContain('process.argv[2]');
  const enabled = sandboxArgs(
    '/tmp/state',
    '/tmp/runtime',
    '/jdk',
    'managed-only',
    'cold',
  );
  expect(enabled.slice(-2)).toEqual(['managed-only', 'cold']);
  expect(enabled.at(-3)).toContain('process.argv[2]');
});

it('waits for publication and trainer exit without replacing the 5 s snapshot', async () => {
  launchManaged();
  processTree.mockReturnValueOnce(withTrainer).mockReturnValueOnce(withTrainer);
  const result = await measure('managed-only', 'cold');
  expect(delay.mock.calls).toEqual([[5000], [250]]);
  expect(result).toMatchObject({
    idleRssMiB: 30,
    processes: 3,
    cds: {
      training: 'completed',
      archivePresent: true,
      rssMiB: 20,
      processes: 2,
    },
  });
  expect(fetch).toHaveBeenCalledTimes(3);
});

it.each(['publication', 'rss'])(
  'rejects late %s even when polling began on time',
  async (stage) => {
    launchManaged();
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    if (stage === 'publication') {
      fs.lstatSync.mockImplementationOnce(() => {
        now += 60000;
        return { isFile: () => true, size: 1 };
      });
    } else {
      rssMb.mockReturnValueOnce(30).mockImplementationOnce(() => {
        now += 60000;
        return 20;
      });
    }
    expect((await measure('managed-only', 'cold')).cds).toEqual({
      training: 'timeout',
      archivePresent: true,
    });
    expect(rssMb).toHaveBeenCalledTimes(stage === 'publication' ? 1 : 2);
  },
);

it('treats a zero-byte archive as unpublished until timeout', async () => {
  launchManaged();
  fs.lstatSync.mockImplementation((file) =>
    file === archive ? { isFile: () => true, size: 0 } : undefined,
  );
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  delay
    .mockImplementationOnce(() => {
      now += 5000;
    })
    .mockImplementationOnce(() => {
      now += 60000;
    });
  expect((await measure('managed-only', 'cold')).cds).toEqual({
    training: 'timeout',
    archivePresent: false,
  });
  expect(rssMb).toHaveBeenCalledTimes(1);
});

it('rejects zero post-training RSS instead of reporting it', async () => {
  const child = launchManaged();
  rssMb.mockReturnValueOnce(30).mockReturnValueOnce(0);
  await expect(measure('managed-only', 'cold')).rejects.toThrow(
    'Missing post-CDS RSS',
  );
  expect(child.kill).toHaveBeenCalledWith('SIGTERM');
});

it('retries a transient cold proc read race', async () => {
  launchManaged();
  const read = fs.readFileSync.getMockImplementation();
  let fail = true;
  fs.readFileSync.mockImplementation((file) => {
    if (fail && file === '/proc/42/cmdline') {
      fail = false;
      const error = new Error('gone');
      error.code = 'ENOENT';
      throw error;
    }
    return read(file);
  });
  const result = await measure('managed-only', 'cold');
  expect(result.cds).toMatchObject({
    training: 'completed',
    archivePresent: true,
    rssMiB: 20,
  });
  expect(delay.mock.calls).toEqual([[5000], [250]]);
});

it('returns unknown when cold retries never reach archive inspection', async () => {
  launchManaged();
  const read = fs.readFileSync.getMockImplementation();
  fs.readFileSync.mockImplementation((file) => {
    if (file === '/proc/43/cmdline') {
      const error = new Error('gone');
      error.code = 'ENOENT';
      throw error;
    }
    return read(file);
  });
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  delay
    .mockImplementationOnce(() => {
      now += 5000;
    })
    .mockImplementationOnce(() => {
      now += 60000;
    });
  expect((await measure('managed-only', 'cold')).cds).toEqual({
    training: 'unknown',
    archivePresent: null,
  });
  expect(fs.lstatSync).not.toHaveBeenCalled();
  expect(rssMb).toHaveBeenCalledTimes(1);
});

it('omits post-training measurements on timeout without publication', async () => {
  launchManaged();
  fs.lstatSync.mockReturnValue(undefined);
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  delay
    .mockImplementationOnce(() => {
      now += 5000;
    })
    .mockImplementationOnce(() => {
      now += 60000;
    });
  expect((await measure('managed-only', 'cold')).cds).toEqual({
    training: 'timeout',
    archivePresent: false,
  });
  expect(rssMb).toHaveBeenCalledTimes(1);
});

it.each([
  [
    mapping(archive, 4) + mapping('/classes.jsa', 99) + mapping(archive, 8),
    12,
    true,
  ],
  [mapping('/other/application.jsa', 8) + mapping(archive, 0), 0, false],
  [mapping('/classes.jsa', 80), 0, false],
  [mapping(`${archive}.tmp-1234`, 9) + mapping(archive, 4), 4, true],
  ['', null, null],
  [undefined, null, null],
])(
  'checks service mappings on restart: %s',
  async (smaps, archiveRssKiB, hit) => {
    launchManaged(smaps);
    processTree
      .mockReturnValueOnce(withTrainer)
      .mockReturnValueOnce(withTrainer);
    expect((await measure('managed-only', 'warm')).cds).toEqual({
      archivePresent: true,
      archiveRssKiB,
      hit,
    });
    expect(delay.mock.calls).toEqual([[5000]]);
  },
);

it('does not infer a hit without an identifiable service', async () => {
  launchManaged(mapping(archive, 12));
  processTree
    .mockReturnValueOnce(withTrainer)
    .mockReturnValueOnce([{ pid: 42 }, { pid: 44 }]);
  expect((await measure('managed-only', 'warm')).cds).toEqual({
    archivePresent: null,
    archiveRssKiB: null,
    hit: null,
  });
});

it('reports an absent archive on restart without waiting for training', async () => {
  launchManaged(mapping('/classes.jsa', 80));
  fs.lstatSync.mockReturnValue(undefined);
  processTree.mockReturnValueOnce(withTrainer).mockReturnValueOnce(withTrainer);
  expect((await measure('managed-only', 'warm')).cds).toEqual({
    archivePresent: false,
    archiveRssKiB: 0,
    hit: false,
  });
  expect(delay.mock.calls).toEqual([[5000]]);
});

it('does not infer a hit when more than one service matches', async () => {
  launchManaged(mapping(archive, 12), true);
  processTree.mockReturnValueOnce(withTrainer).mockReturnValueOnce(withTrainer);
  expect((await measure('managed-only', 'warm')).cds).toEqual({
    archivePresent: null,
    archiveRssKiB: null,
    hit: null,
  });
});

it('does not infer a hit after the CLI root has vanished', async () => {
  launchManaged(mapping(archive, 12));
  processTree
    .mockReturnValueOnce([{ pid: 42 }, { pid: 43 }])
    .mockReturnValueOnce([{ pid: 43 }]);
  expect((await measure('managed-only', 'warm')).cds).toEqual({
    archivePresent: null,
    archiveRssKiB: null,
    hit: null,
  });
});

it('rejects an unhealthy second snapshot and shuts down', async () => {
  const child = launchManaged();
  const ok = () => Response.json({ status: 'ok' });
  fetch
    .mockImplementationOnce(ok)
    .mockImplementationOnce(ok)
    .mockResolvedValueOnce(Response.json({ status: 'degraded' }));
  await expect(measure('managed-only', 'cold')).rejects.toThrow(
    'Not healthy after CDS observation',
  );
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
    expect(result).not.toHaveProperty('cds');
    expect(delay).toHaveBeenCalledWith(5000);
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
