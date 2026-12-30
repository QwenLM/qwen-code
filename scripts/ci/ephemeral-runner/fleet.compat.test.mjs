/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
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

function fixture(
  cleanup = async () => {},
  { failCreateAt, failCreateError } = {},
) {
  const shutdown = new AbortController();
  const events = [];
  const requests = [];
  const managers = [];
  const stats = { managerCreations: 0 };
  const run = (responses, wait = async () => {}) =>
    runFleet(config, worker, shutdown.signal, {
      statfs: async () => ({ bavail: 3, bsize: 4096, blocks: 10 }),
      makeManager(localConfig, { fleetNodeId }) {
        stats.managerCreations++;
        if (stats.managerCreations === failCreateAt) throw failCreateError;
        assert.equal(localConfig, config);
        assert.equal(fleetNodeId, worker.nodeId);
        const { promise, resolve, reject } = Promise.withResolvers();
        let retired = false;
        let running = false;
        return {
          start(options) {
            if (options?.cleanupOnly)
              return cleanup().catch((error) => {
                retired = true;
                throw error;
              });
            if (retired) events.push('reused retired manager');
            managers.push({ resolve, reject });
            running = true;
            events.push('start');
            return promise;
          },
          stop() {
            retired = true;
            if (running) events.push('stop');
            running = false;
            if (shutdown.signal.aborted) resolve();
          },
        };
      },
      async request(url, options) {
        requests.push({ url, ...options });
        const reply = responses.shift();
        return typeof reply === 'function'
          ? reply(options)
          : Response.json({ enabled: reply });
      },
      async wait(ms) {
        assert.ok(ms > 0 && ms <= 10_000);
        await wait();
        if (!responses.length) shutdown.abort();
      },
    });
  return { shutdown, requests, events, managers, stats, run };
}

test('a rejected report cancels the unread tail of an oversized response', async (t) => {
  const cancel = t.mock.fn();
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(4097));
    },
    cancel,
  });
  const f = fixture();
  await f.run([() => new Response(body, { status: 403 })]);
  assert.equal(cancel.mock.callCount(), 1);
  assert.equal(body.locked, false);
  assert.deepEqual(f.events, []);
});

test('orphan cleanup leaves another pairing with the same pool name alone', async (t) => {
  const a = await managerFixture(t);
  const b = await managerFixture(t);
  for (const [host, fleetNodeId] of [
    [a, 'a'],
    [b, 'b'],
  ]) {
    host.setFailRemove(true);
    const manager = createManager(host.config, { ...host, fleetNodeId });
    await assert.rejects(manager.cycle(1), /docker unavailable/);
  }
  const [other] = b.runnerList();
  a.setRunner({ ...a.runnerList()[0], status: 'offline' });
  a.setExtraRunners([{ ...other, id: 99 }]);
  await rm(join(a.config.stateDir, 'slot-1.json'));
  a.setFailRemove(false);
  await createManager(a.config, { ...a, fleetNodeId: 'a' }).start({
    cleanupOnly: true,
  });
  assert.deepEqual(
    a.runnerList().map((r) => r.id),
    [99],
  );
  assert.deepEqual(a.networkIds(), []);
});

test('signal interrupts a report and discards a late grant', async () => {
  const f = fixture();
  await f.run([
    true,
    () => {
      f.shutdown.abort();
      return Response.json({ enabled: true });
    },
  ]);
  assert.equal(f.requests[1].signal.aborted, true);
  assert.deepEqual(f.events, ['start', 'stop']);
});

for (const [shape, buildError] of [
  [
    'direct retryAt',
    () =>
      Object.assign(new Error('GitHub budget paused'), {
        retryAt: Date.now() + 60000,
      }),
  ],
  [
    'wrapped cause.retryAt',
    () =>
      Object.assign(
        new Error(
          'Runner 7 deletion was rejected (HTTP 429); retrying on the next cycle',
        ),
        {
          status: 429,
          cause: Object.assign(new Error('gh failed'), {
            retryAt: Date.now() + 60000,
          }),
        },
      ),
  ],
])
  test(`quota-paused cleanup logs at info level and replaces the retired manager (${shape})`, async (t) => {
    let attempts = 0;
    const logs = t.mock.method(console, 'log', () => {});
    const errors = t.mock.method(console, 'error', () => {});
    const f = fixture(async () => {
      attempts++;
      if (attempts === 1) throw buildError();
    });
    await f.run([false]);
    assert.equal(attempts, 2);
    assert.equal(errors.mock.callCount(), 0);
    assert.ok(
      logs.mock.calls.some((call) =>
        String(call.arguments[0]).includes('cleanup paused by GitHub quota'),
      ),
    );
    assert.equal(f.stats.managerCreations, 2);
    assert.deepEqual(f.events, []);
  });

test('overdue settlement cleanup is not labeled as a GitHub quota pause', async (t) => {
  let attempts = 0;
  const logs = t.mock.method(console, 'log', () => {});
  const errors = t.mock.method(console, 'error', () => {});
  const f = fixture(async () => {
    attempts++;
    if (attempts === 1)
      throw Object.assign(new Error('Runner settlement overdue'), {
        issue: 'timeout',
        retryAt: Date.now() + 60_000,
      });
  });
  await f.run([false]);
  assert.equal(attempts, 2);
  assert.ok(
    !logs.mock.calls.some((call) =>
      String(call.arguments[0]).includes('cleanup paused by GitHub quota'),
    ),
  );
  assert.equal(errors.mock.callCount(), 0);
});

test('slot replacement aborts fleet without replacing the manager', async (t) => {
  const errors = t.mock.method(console, 'error', () => {});
  let cleanups = 0;
  const f = fixture(async () => {
    cleanups++;
  });
  const error = Object.assign(
    new Error('Slot record belongs to another identity'),
    { slotReplaced: true },
  );
  await assert.rejects(
    f.run([true, true], async () => {
      if (f.requests.length === 1) {
        f.managers[0].reject(error);
        await new Promise((resolve) => setImmediate(resolve));
      }
    }),
    (caught) => caught === error,
  );
  assert.equal(cleanups, 1);
  assert.equal(f.stats.managerCreations, 1);
  assert.ok(
    errors.mock.calls.some((call) =>
      String(call.arguments[1]).includes('Slot record belongs to another'),
    ),
  );
});

test('slot replacement during completion reconciliation rejects without unhandled rejection', async (t) => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));
  let cleanups = 0;
  const error = Object.assign(
    new Error('Slot record belongs to another identity'),
    { slotReplaced: true },
  );
  const f = fixture(async () => {
    cleanups++;
    if (cleanups === 2) throw error;
  });
  await assert.rejects(
    f.run([true], async () => {
      f.managers[0].resolve();
      await new Promise((resolve) => setImmediate(resolve));
    }),
    (caught) => caught === error,
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(unhandled, []);
  assert.equal(f.stats.managerCreations, 2);
});

test('manager creation failure during replacement rejects cleanly', async (t) => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));
  t.mock.method(console, 'error', () => {});
  const error = new Error('config validation failed');
  const f = fixture(async () => {}, {
    failCreateAt: 2,
    failCreateError: error,
  });
  await assert.rejects(
    f.run([true], async () => {
      f.managers[0].resolve();
      await new Promise((resolve) => setImmediate(resolve));
    }),
    (caught) => caught === error,
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(unhandled, []);
  assert.equal(f.stats.managerCreations, 2);
});

test('manager creation failure during reconcile rejects cleanly', async (t) => {
  t.mock.method(console, 'error', () => {});
  const error = new Error('config validation failed');
  let cleanups = 0;
  const f = fixture(
    async () => {
      cleanups++;
      throw new Error('cleanup failed');
    },
    { failCreateAt: 2, failCreateError: error },
  );
  await assert.rejects(f.run([]), (caught) => caught === error);
  assert.equal(cleanups, 1);
  assert.equal(f.stats.managerCreations, 2);
});

test('fleet accepts loopback http worker URLs', async (t) => {
  const f = await managerFixture(t);
  for (const serverUrl of [
    'http://localhost:8080',
    'http://127.0.0.1:8080',
    'http://[::1]:8080',
  ]) {
    const shutdown = new AbortController();
    shutdown.abort();
    await runFleet(f.config, { ...worker, serverUrl }, shutdown.signal, {
      statfs: async () => ({ bavail: 3, bsize: 4096, blocks: 10 }),
      makeManager: () => ({
        start: async () => {},
        stop() {},
      }),
      request: async () => {
        throw new Error('no request expected');
      },
      wait: async () => {},
    });
  }
});

test('quota-paused cleanup is gated until retryAt while reports continue', async (t) => {
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  const logs = t.mock.method(console, 'log', () => {});
  const errors = t.mock.method(console, 'error', () => {});
  let attempts = 0;
  const f = fixture(async () => {
    attempts++;
    throw Object.assign(new Error('GitHub budget paused'), {
      retryAt: now + 60_000,
    });
  });
  await assert.rejects(
    f.run([false, false, false], async () => {
      now += 10_000;
    }),
    /GitHub budget paused/,
  );
  assert.equal(attempts, 2);
  assert.equal(f.stats.managerCreations, 2);
  assert.equal(errors.mock.callCount(), 0);
  assert.ok(
    logs.mock.calls.some((call) =>
      String(call.arguments[0]).includes('cleanup paused by GitHub quota'),
    ),
  );
  assert.deepEqual(
    f.requests.map((request) => JSON.parse(request.body).runner.state),
    ['draining', 'draining', 'draining'],
  );
});

test(
  'a stalled disk check cannot hang shutdown',
  { timeout: 5000 },
  async (t) => {
    const f = await managerFixture(t);
    const shutdown = new AbortController();
    const timer = setTimeout(() => shutdown.abort(), 20);
    let starts = 0;
    try {
      await runFleet(f.config, worker, shutdown.signal, {
        statfs: () => new Promise(() => {}),
        makeManager: () => ({
          start: async () => {
            starts++;
          },
          stop() {},
        }),
        request: t.mock.fn(),
        wait: async () => {},
      });
    } finally {
      clearTimeout(timer);
    }
    assert.equal(starts, 1);
  },
);

test('fleet CLI reports the underlying startup error', async (t) => {
  const f = await managerFixture(t);
  const dir = f.config.stateDir;
  const cfg = join(dir, 'cli-config.json');
  const workerPath = join(dir, 'cli-worker.json');
  await writeFile(cfg, '{}');
  await writeFile(
    workerPath,
    JSON.stringify({ ...worker, serverUrl: 'http://insecure.example.org' }),
  );
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('./fleet.mjs', import.meta.url)), cfg, workerPath],
    { env: { ...process.env, GH_TOKEN: 'local-test' }, encoding: 'utf8' },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Invalid paired worker configuration/);
  await writeFile(workerPath, '{"deviceToken":qw_secret_token_123}');
  const malformed = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('./fleet.mjs', import.meta.url)), cfg, workerPath],
    { env: { ...process.env, GH_TOKEN: 'local-test' }, encoding: 'utf8' },
  );
  assert.equal(malformed.status, 1);
  assert.match(malformed.stderr, /Invalid paired worker configuration JSON/);
  assert.doesNotMatch(malformed.stderr, /qw_secret/);
  await writeFile(cfg, '{"repo":"secret_manager_value",}');
  const malformedManager = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('./fleet.mjs', import.meta.url)), cfg, workerPath],
    { env: { ...process.env, GH_TOKEN: 'local-test' }, encoding: 'utf8' },
  );
  assert.equal(malformedManager.status, 1);
  assert.match(malformedManager.stderr, /Invalid manager configuration JSON/);
  assert.doesNotMatch(malformedManager.stderr, /secret_manager_value/);
});

test('pre-aborted fleet runs only startup cleanup and sends no reports', async (t) => {
  const f = await managerFixture(t);
  const shutdown = new AbortController();
  shutdown.abort();
  let starts = 0;
  const request = t.mock.fn();
  await runFleet(f.config, worker, shutdown.signal, {
    statfs: async () => ({ bavail: 3, bsize: 4096, blocks: 10 }),
    makeManager: () => ({
      start: async (options) => {
        assert.equal(options?.cleanupOnly, true);
        starts++;
      },
      stop() {},
    }),
    request,
    wait: async () => {},
  });
  assert.equal(starts, 1);
  assert.equal(request.mock.callCount(), 0);
});

test('re-pairing prunes logs of the recorded predecessor pool', async (t) => {
  const f = await managerFixture(t);
  const oldPool = `fleet-${'a'.repeat(32)}`;
  const oldLog = join(f.config.logDir, `qwen-${oldPool}-1-orphan-pred.log`);
  await writeFile(oldLog, 'old');
  const old = new Date(Date.now() - 30 * 86400000);
  await utimes(oldLog, old, old);
  await writeFile(
    join(f.config.stateDir, 'fleet-pool.json'),
    JSON.stringify({ repo: f.config.repo, poolId: oldPool }),
  );
  await createManager(f.config, { ...f, fleetNodeId: 'b' }).start({
    cleanupOnly: true,
  });
  await assert.rejects(readFile(oldLog), { code: 'ENOENT' });
});

test('cleanupOnly does not stamp an unmarked state directory', async (t) => {
  const f = await managerFixture(t);
  await createManager(f.config, { ...f, fleetNodeId: 'a' }).start({
    cleanupOnly: true,
  });
  await assert.rejects(readFile(join(f.config.stateDir, 'fleet-pool.json')), {
    code: 'ENOENT',
  });
});
