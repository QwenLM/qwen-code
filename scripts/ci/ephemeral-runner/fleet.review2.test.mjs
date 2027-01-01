/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runFleet } from './fleet.mjs';
import { createManager } from './manager.mjs';
import { managerFixture } from './manager-test-fixture.mjs';

const config = {
  repo: 'owner/repo',
  poolId: 'local',
  labels: ['self-hosted'],
  slots: 2,
  stateDir: tmpdir(),
  image: 'local-only',
};
const worker = {
  version: 1,
  nodeId: 'node',
  serverUrl: 'https://gateway.example/base/',
  deviceToken: 'device_secret',
};

test('a stalled disk check reports probe timeout rather than a disk error', async (t) => {
  const f = await managerFixture(t);
  const shutdown = new AbortController();
  const logs = [];
  t.mock.method(console, 'error', (message) => logs.push(String(message)));
  const request = t.mock.fn();
  await runFleet(f.config, worker, shutdown.signal, {
    statfs: () => new Promise(() => {}),
    probeTimeoutMs: 25,
    makeManager: () => ({
      start: async () => {},
      stop() {},
    }),
    request,
    wait: async () => {
      shutdown.abort();
    },
  });
  assert.ok(
    logs.some((message) =>
      message.includes('fleet: report failed (probe timeout)'),
    ),
  );
  assert.equal(request.mock.callCount(), 0);
});

test(
  'a non-abort wait failure stops a running manager before awaiting completion',
  { timeout: 2000 },
  async () => {
    const shutdown = new AbortController();
    const events = [];
    let runningResolve;
    let cleanups = 0;
    await assert.rejects(
      runFleet(config, worker, shutdown.signal, {
        statfs: async () => ({ bavail: 3, bsize: 4096, blocks: 10 }),
        makeManager() {
          return {
            start(options) {
              if (options?.cleanupOnly) {
                cleanups++;
                return Promise.resolve();
              }
              events.push('start');
              return new Promise((resolve) => {
                runningResolve = resolve;
              });
            },
            stop() {
              events.push('stop');
              runningResolve?.();
            },
          };
        },
        request: async () => Response.json({ enabled: true }),
        wait: async () => {
          throw new Error('wait failed');
        },
      }),
      /wait failed/,
    );
    assert.equal(cleanups, 2);
    assert.deepEqual(events, ['start', 'stop']);
  },
);

test(
  'an aborted drain still runs a real final cleanup-only retry',
  { timeout: 5000 },
  async (t) => {
    const f = await managerFixture(t);
    const slot = join(f.config.stateDir, 'slot-1.json');
    const poolId = `fleet-${createHash('sha256')
      .update(JSON.stringify(['node', 'owner/repo', 'trial']))
      .digest('hex')
      .slice(0, 32)}`;
    const name = `ecs-qwen-${poolId}-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa`;
    await writeFile(
      slot,
      JSON.stringify({
        name,
        runnerName: `ecs-qwen-${poolId}-01-aaaaaaaa`,
        runnerId: 1,
        uncertain: false,
      }),
    );
    f.addOrphanContainer({
      'qwen.pool': poolId,
      'qwen.slot': '1',
      'qwen.instance': name,
    });
    const shutdown = new AbortController();
    let managers = 0;
    await runFleet(f.config, worker, shutdown.signal, {
      statfs: async () => ({ bavail: 3, bsize: 4096, blocks: 10 }),
      makeManager(config, dependencies) {
        if (++managers === 1)
          return {
            start(options) {
              if (options?.cleanupOnly)
                return Promise.reject(new Error('temporary cleanup failure'));
              return new Promise(() => {});
            },
            stop() {},
          };
        return createManager(config, { ...dependencies, command: f.command });
      },
      request: async () => Response.json({ enabled: false }),
      wait: async () => {
        shutdown.abort();
      },
    });
    assert.equal(managers, 2);
    assert.equal(
      await f.command('docker', [
        'ps',
        '-aq',
        '--filter',
        `label=qwen.pool=${poolId}`,
      ]),
      '',
    );
    await assert.rejects(readFile(slot), { code: 'ENOENT' });
  },
);

test(
  'a quota-paused cleanup gate reopens after retryAt',
  { timeout: 5000 },
  async (t) => {
    let now = 1_000_000;
    t.mock.method(Date, 'now', () => now);
    t.mock.method(console, 'log', () => {});
    const shutdown = new AbortController();
    const requests = [];
    let cleanups = 0;
    await runFleet(config, worker, shutdown.signal, {
      statfs: async () => ({ bavail: 3, bsize: 4096, blocks: 10 }),
      makeManager() {
        return {
          start(options) {
            if (options?.cleanupOnly) {
              cleanups++;
              if (cleanups === 1)
                return Promise.reject(
                  Object.assign(new Error('GitHub budget paused'), {
                    retryAt: now + 60_000,
                  }),
                );
              return Promise.resolve();
            }
            return new Promise(() => {});
          },
          stop() {},
        };
      },
      async request(_url, options) {
        const state = JSON.parse(options.body).runner.state;
        requests.push(state);
        if (state === 'stopped') shutdown.abort();
        return Response.json({ enabled: false });
      },
      async wait() {
        now += 30_000;
        if (requests.length > 10) shutdown.abort();
      },
    });
    assert.ok(cleanups >= 2);
    assert.deepEqual(requests, ['draining', 'draining', 'stopped']);
  },
);
