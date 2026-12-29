/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { runFleet } from './fleet.mjs';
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

test('a stalled disk check reports timeout rather than a disk error', async (t) => {
  const f = await managerFixture(t);
  const shutdown = new AbortController();
  const logs = [];
  t.mock.method(console, 'error', (message) => logs.push(String(message)));
  const request = t.mock.fn();
  await runFleet(f.config, worker, shutdown.signal, {
    statfs: () => new Promise(() => {}),
    reportTimeout: 25,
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
    logs.some((message) => message.includes('fleet: report failed (timeout)')),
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
        statfs: async () => ({ bavail: 3, bsize: 4096 }),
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
      statfs: async () => ({ bavail: 3, bsize: 4096 }),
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
