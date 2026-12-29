/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import os, { tmpdir } from 'node:os';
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

function fixture(cleanup = async () => {}, options = {}) {
  const shutdown = new AbortController();
  const events = [];
  const requests = [];
  const managers = [];
  const run = (responses, wait = async () => {}) =>
    runFleet(config, worker, shutdown.signal, {
      ...options,
      statfs: async () => ({ bavail: 3, bsize: 4096, blocks: 10 }),
      makeManager(localConfig, { fleetNodeId }) {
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
  return { shutdown, requests, events, managers, run };
}

test('counts only observed runner processes and forgets exited containers', async (t) => {
  const f = await managerFixture(t);
  const calls = [];
  for (const [output, kind] of [
    [null, 'unknown'],
    ['1 sh Runner.Worker', 'unknown'],
    ['1 Runner.Listener', 'idle'],
    ['1 Runner.Listener\n2 Runner.Worker', 'busy'],
    [undefined, 'unknown'],
  ]) {
    f.calls.length = 0;
    const exit = Promise.withResolvers();
    const ready = Promise.withResolvers();
    const manager = createManager(f.config, {
      observeSlots: output !== undefined,
      sleep: () => new Promise((resolve) => setImmediate(resolve)),
      async command(program, args, options) {
        if (args[0] === 'wait') {
          if (output === undefined) ready.resolve();
          return exit.promise;
        }
        if (args[0] === 'top') {
          ready.resolve();
          if (!output) throw new Error('unavailable');
          return output;
        }
        return f.command(program, args, options);
      },
    });
    const cycle = manager.cycle(1);
    await ready.promise;
    await new Promise((resolve) => setImmediate(resolve));
    const usage = manager.slotUsage();
    manager.stop();
    const draining = manager.slotUsage();
    exit.resolve('0');
    await cycle;
    assert.equal(usage[kind], 1);
    assert.equal(draining.draining, 1);
    assert.equal(draining[kind], 1);
    assert.equal(manager.slotUsage().unknown, 1);
    calls.push(f.calls.filter((c) => c.program === 'gh').length);
  }
  assert.equal(new Set(calls).size, 1);
});

test('reports failed slots during backoff', async (t) => {
  const f = await managerFixture(t);
  f.setJitStatus(429);
  let usage;
  const manager = createManager(f.config, {
    ...f,
    observeSlots: true,
    async sleep() {
      usage = manager.slotUsage();
      manager.stop();
    },
  });
  await manager.start();
  assert.equal(usage.failed, 1);
});

test('orphan cleanup sweeps only this slot offline registration when labels disagree', async (t) => {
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
  const own = a.runnerList()[0];
  const other = b.runnerList()[0];
  const poolId = /^ecs-qwen-(.+)-01-[0-9a-f]{8}$/.exec(own.name)?.[1];
  assert.ok(poolId);
  const prefix = `qwen-${poolId}-1-`;
  const messages = [];
  t.mock.method(console, 'log', (message) => messages.push(message));
  a.addOrphanContainer({
    'qwen.pool': poolId,
    'qwen.slot': '1',
    'qwen.instance': `ecs-${prefix}aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa`,
  });
  a.addOrphanContainer({
    'qwen.pool': poolId,
    'qwen.slot': '1',
    'qwen.instance': `ecs-${prefix}bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb`,
  });
  a.setRunner({ ...own, status: 'offline' });
  a.setExtraRunners([
    { ...other, id: 99, status: 'offline' },
    { id: 98, name: `ecs-qwen-${poolId}-01-nothex`, status: 'offline' },
    { id: 97, name: `ecs-qwen-${poolId}-01`, status: 'offline' },
  ]);
  await rm(join(a.config.stateDir, 'slot-1.json'));
  a.setFailRemove(false);
  await createManager(a.config, { ...a, fleetNodeId: 'a' }).start({
    cleanupOnly: true,
  });
  assert.ok(
    messages.some((message) =>
      /sweeping orphaned resources without a recorded identity/.test(message),
    ),
  );
  assert.deepEqual(
    a
      .runnerList()
      .map((r) => r.id)
      .sort((x, y) => x - y),
    [98, 99],
  );
  assert.deepEqual(a.networkIds(), []);
  assert.equal(await a.command('docker', ['ps']), '');
});

test('weights CPU by sampled processors and resets the baseline on hotplug', async (t) => {
  const cpu = (user, idle) => ({
    times: { user, idle, nice: 0, sys: 0, irq: 0 },
  });
  const samples = [
    [cpu(100, 0), cpu(100, 0)],
    [cpu(1000, 500)],
    [cpu(1200, 600)],
    [cpu(1000, 900)],
    [],
  ];
  t.mock.method(os, 'cpus', () => samples.shift());
  t.mock.method(os, 'availableParallelism', () => 1);
  const f = fixture();
  await f.run([false, false, false, false, false]);
  assert.deepEqual(
    f.requests.map(({ body }) => {
      const { cpuCount, cpuUsagePercent } = JSON.parse(body).resources;
      return [cpuCount, cpuUsagePercent];
    }),
    [
      [2, undefined],
      [1, undefined],
      [1, 66.7],
      [1, undefined],
      [1, undefined],
    ],
  );
});

test('reports R9 resources and slot usage with local capacity only', async () => {
  const f = fixture();
  await f.run([
    false,
    true,
    true,
    false,
    true,
    () => {
      f.managers[0].resolve();
      return Response.json({ enabled: true });
    },
    true,
  ]);
  const first = f.requests[0];
  assert.equal(
    first.url.href,
    'https://gateway.example/base/v1/worker/v1/runner-report',
  );
  assert.equal(first.headers.Authorization, 'Bearer device_secret');
  const body = JSON.parse(first.body);
  assert.deepEqual(body.runner, {
    repo: config.repo,
    poolId: config.poolId,
    labels: config.labels,
    state: 'stopped',
  });
  assert.equal(body.resources.slots, 2);
  assert.equal(body.resources.diskBytes, 10 * 4096);
  assert.equal(body.resources.cpuUsagePercent, undefined);
  if (body.resources.availableMemoryBytes !== undefined)
    assert.equal(
      body.resources.availableMemoryBytes + body.resources.usedMemoryBytes,
      body.resources.memoryBytes,
    );
  const samples = f.requests.map(
    ({ body }) => JSON.parse(body).resources.slotUsage,
  );
  assert.equal(samples[0].idle, 2);
  assert.equal(samples[2].unknown, 2);
  assert.equal(samples[4].draining, 2);
  assert.ok(body.resources.cpuCount > 0 && body.resources.memoryBytes > 0);
  assert.equal(body.resources.freeDiskBytes, 3 * 4096);
  assert.doesNotMatch(first.body, /device_secret|local-only/);
  assert.deepEqual(
    f.requests.map(({ body }) => JSON.parse(body).runner.state),
    [
      'stopped',
      'stopped',
      'running',
      'running',
      'draining',
      'draining',
      'stopped',
    ],
  );
  assert.deepEqual(f.events, ['start', 'stop', 'start', 'stop']);
  assert.equal(f.managers.length, 2);
});

test('shutdown while stopped discards a late grant without starting a manager', async () => {
  const f = fixture();
  await f.run([
    () => {
      f.shutdown.abort();
      return Response.json({ enabled: true });
    },
  ]);
  assert.deepEqual(f.events, []);
});

test('shutdown stops a cleanup-only manager during reconcile', async (t) => {
  const f = await managerFixture(t);
  const shutdown = new AbortController();
  const started = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  let stopCalls = 0;
  const run = runFleet(f.config, worker, shutdown.signal, {
    makeManager() {
      return {
        start(options) {
          assert.equal(options?.cleanupOnly, true);
          started.resolve();
          return stopped.promise;
        },
        stop() {
          stopCalls++;
          stopped.resolve();
        },
        slotUsage: () => ({
          busy: 0,
          idle: 0,
          failed: 0,
          unknown: 0,
          draining: 0,
        }),
      };
    },
  });
  await started.promise;
  shutdown.abort();
  await Promise.race([
    run,
    new Promise((_, reject) =>
      setTimeout(
        () => reject(new Error('shutdown hung during reconcile')),
        500,
      ),
    ),
  ]);
  assert.ok(stopCalls >= 1);
});

test('shutdown stops cleanup-only managers created after an aborted running manager', async (t) => {
  const f = await managerFixture(t);
  const shutdown = new AbortController();
  let created = 0;
  let runningStarted = false;
  const stops = [];
  const run = runFleet(f.config, worker, shutdown.signal, {
    makeManager() {
      const id = created++;
      const running = Promise.withResolvers();
      const cleanup = Promise.withResolvers();
      let isRunning = false;
      return {
        start(options) {
          if (options?.cleanupOnly) {
            if (id === 0) return Promise.resolve();
            return cleanup.promise;
          }
          isRunning = true;
          runningStarted = true;
          return running.promise;
        },
        stop() {
          stops.push(id);
          if (isRunning) {
            isRunning = false;
            running.resolve();
          }
          if (id > 0) cleanup.resolve();
        },
        slotUsage: () => ({
          busy: 0,
          idle: 0,
          failed: 0,
          unknown: 0,
          draining: 0,
        }),
      };
    },
    async request() {
      return Response.json({ enabled: true });
    },
    async wait() {
      shutdown.abort();
    },
  });
  await Promise.race([
    run,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('shutdown hung after abort')), 500),
    ),
  ]);
  assert.ok(runningStarted);
  assert.ok(stops.includes(0));
  assert.ok(stops.includes(1));
});

test('abort during a running report ignores a late grant and stops the manager', async () => {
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

test('the report deadline aborts a stalled request and drains before retry', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  const f = fixture(async () => {}, { reportTimeout: 100 });
  await f.run(
    [
      true,
      ({ signal }) =>
        new Promise((_, reject) => {
          const abort = () => reject(signal.reason);
          if (signal.aborted) abort();
          else signal.addEventListener('abort', abort, { once: true });
        }),
      true,
    ],
    async () => {
      if (f.requests.length === 3) f.managers[0].resolve();
    },
  );
  assert.equal(f.requests[1].signal.aborted, true);
  assert.match(log.mock.calls[0].arguments[0], /report failed \(timeout\)/);
  assert.equal(JSON.parse(f.requests[2].body).runner.state, 'draining');
  assert.deepEqual(f.events, ['start', 'stop']);
});
