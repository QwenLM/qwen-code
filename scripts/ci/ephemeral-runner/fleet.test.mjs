import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  readFile,
  readdir,
  rename,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises';
import os, { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runFleet } from './fleet.mjs';
import { createManager } from './manager.mjs';
import { managerFixture } from './manager-test-fixture.mjs';
import './runner-storage.test.mjs';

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
  slotUsageOrOptions,
  settings = config,
  overridesOrStorageReport = {},
) {
  const slotUsage =
    typeof slotUsageOrOptions === 'function' ? slotUsageOrOptions : undefined;
  const options =
    slotUsageOrOptions && typeof slotUsageOrOptions === 'object'
      ? slotUsageOrOptions
      : typeof overridesOrStorageReport === 'object'
        ? overridesOrStorageReport
        : {};
  const storageReport =
    typeof overridesOrStorageReport === 'function'
      ? overridesOrStorageReport
      : undefined;
  const cleanupStatus = options.cleanupStatus;
  const shutdown = new AbortController();
  const events = [];
  const requests = [];
  const managers = [];
  const run = (responses, wait = async () => {}) =>
    runFleet(settings, worker, shutdown.signal, {
      statfs: async () => ({ bavail: 3, bsize: 4096, blocks: 10 }),
      ...options,
      makeManager(localConfig, dependencies = {}) {
        const { fleetNodeId } = dependencies;
        assert.equal(localConfig, settings);
        assert.equal(fleetNodeId, worker.nodeId);
        const { promise, resolve, reject } = Promise.withResolvers();
        let retired = false;
        let running = false;
        const managerDone = () => resolve();
        managerDone.resolve = resolve;
        managerDone.reject = reject;
        return {
          cleanupStatus,
          slotUsage: () => slotUsage?.(dependencies),
          storageReport:
            storageReport ??
            (() => ({
              mode: 'observe',
              risk: 'none',
              quota: 'unknown',
              driver: 'overlay2',
              freeBytes: 1234,
            })),
          start(options) {
            if (options?.cleanupOnly)
              return cleanup().catch((error) => {
                retired = true;
                throw error;
              });
            if (retired) events.push('reused retired manager');
            managers.push(managerDone);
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
        requests.push({
          url,
          ...options,
          signalAtRequest: options.signal?.aborted,
        });
        const reply = responses.shift();
        return typeof reply === 'function'
          ? reply(options)
          : Response.json({ enabled: reply });
      },
      async wait(ms, _, { signal } = {}) {
        assert.ok(ms > 0 && ms <= 10_000);
        await wait(ms, signal);
        if (!responses.length) shutdown.abort();
      },
    });
  return { shutdown, requests, events, managers, run };
}

test('a probe timeout has its own reason and does not issue a report', async (t) => {
  const errors = [];
  t.mock.method(console, 'error', (...args) => errors.push(args.join(' ')));
  const f = fixture(undefined, undefined, config, {
    probe: () => new Promise(() => {}),
    probeTimeoutMs: 20,
  });
  await f.run([]);
  assert.equal(f.requests.length, 0);
  assert.ok(
    errors.some((line) => line.includes('report failed (probe timeout)')),
  );
  assert.ok(!errors.some((line) => line.includes('report failed (timeout)')));
});

test('a malformed probe result reports a probe failure without a report', async (t) => {
  const errors = [];
  t.mock.method(console, 'error', (...args) => errors.push(args.join(' ')));
  for (const result of [
    [],
    [null, ''],
    [{ bavail: 100, bsize: 0, blocks: 10 }, ''],
    [{ bavail: 100, bsize: 4096, blocks: 10 }, null],
    [{ bavail: Number.MAX_SAFE_INTEGER, bsize: 4096, blocks: 10 }, ''],
  ]) {
    errors.length = 0;
    const f = fixture(undefined, undefined, config, {
      probe: async () => result,
    });
    await f.run([]);
    assert.equal(f.requests.length, 0);
    assert.ok(
      errors.some((line) => line.includes('report failed (probe failed)')),
      `expected probe failed for ${JSON.stringify(result)}`,
    );
  }
});

test('a slow local probe does not consume the transport timeout', async (t) => {
  const errors = [];
  t.mock.method(console, 'error', (...args) => errors.push(args.join(' ')));
  let resolveProbe;
  const f = fixture(undefined, undefined, config, {
    probe: () =>
      new Promise((resolve) => {
        resolveProbe = resolve;
      }),
    probeTimeoutMs: 1000,
    requestTimeoutMs: 10,
  });
  const run = f.run([true]);
  await new Promise((resolve) => setTimeout(resolve, 30));
  resolveProbe([
    { bavail: 100, bsize: 4096, blocks: 10 },
    'MemAvailable: 1024 kB\n',
  ]);
  await run;
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].signalAtRequest, false);
  assert.ok(!errors.some((line) => line.includes('report failed (timeout)')));
});

test('renews a nearly-expired busy sample no sooner than five seconds', async (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.method(Date, 'now', () => now);
  const waits = [];
  const f = fixture(undefined, () => ({
    busy: 1,
    unknown: 0,
    busyRunners: [{ slot: 1, runnerId: 1, validMs: 800 }],
  }));
  await f.run([true, true], async (ms) => {
    waits.push(ms);
    now += ms;
  });
  assert.ok(
    waits[1] >= 5000 && waits[1] < 10_000,
    `expected a five-second renewal floor, got ${waits[1]}ms`,
  );
});

test('staggered busy samples cover each ten-second UI poll without extending TTL', async (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.method(Date, 'now', () => now);
  const f = fixture(undefined, () => ({
    busy: 2,
    unknown: 0,
    busyRunners: [4000, 1000].map((offset, i) => ({
      slot: i + 1,
      runnerId: i + 10,
      validMs: 12_000 - ((now - offset) % 5000),
    })),
  }));
  await f.run(Array(18).fill(true), async (ms) => {
    now += ms;
  });
  const reports = f.requests.slice(1).map(({ body }) => JSON.parse(body));
  assert.equal(reports[0].sampledAt, 6500);
  assert.ok(reports.at(-1).sampledAt >= 90_000);
  for (const offset of [1000, 7999, 8000, 8500, 9999]) {
    for (let poll = 10_000 + offset; poll < 90_000; poll += 10_000) {
      const last = reports.findLast((r) => r.sampledAt <= poll);
      for (const runner of last.resources.busyRunners) {
        assert.ok(last.sampledAt + runner.validMs > poll);
      }
    }
  }
});

test('a job match wakes only the wait, including when the POST is pending', async (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.method(Date, 'now', () => now);
  let notify;
  let job;
  const f = fixture(undefined, ({ onJobsReady, quota }) => {
    notify = () => {
      job = { id: 78 };
      onJobsReady?.();
    };
    quota.nextJobScan ??= now + 30_000;
    return {
      busy: 1,
      unknown: 1,
      busyRunners: [{ slot: 1, runnerId: 1, validMs: 9000, job }],
    };
  });
  const finishScan = () => {
    notify();
    return Response.json({ enabled: true });
  };
  await f.run(
    [true, finishScan, true, true, true, true, true, true, true],
    async (ms, signal) => {
      if (f.requests.length === 8) notify();
      assert.equal(f.requests.at(-1).signal.aborted, false);
      if (!signal.aborted) now += ms;
    },
  );
  const reports = f.requests.map(({ body }) => JSON.parse(body));
  assert.deepEqual(f.events, ['start', 'stop']);
  assert.deepEqual(
    reports.map((r) => r.sampledAt),
    [0, 6500, 6500, 13000, 19500, 26000, 32500, 36500, 36500],
  );
  assert.equal(reports[1].resources.busyRunners[0].job, undefined);
  assert.equal(reports[2].resources.busyRunners[0].job.id, 78);
});

test('a pending probe preserves a fresh sample but cannot restore an exited slot', async (t) => {
  const f = await managerFixture(t);
  const exit = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  let now = 0;
  let probes = 0;
  const manager = createManager(f.config, {
    observeSlots: true,
    now: () => now,
    async command(program, args, options) {
      if (args[0] === 'wait') return exit.promise;
      if (args[0] === 'top') {
        if (++probes === 1) {
          first.resolve();
          return '2 Runner.Worker';
        }
        second.resolve();
        return pending.promise;
      }
      return f.command(program, args, options);
    },
  });
  const cycle = manager.cycle(1);
  await first.promise;
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(5000);
  now += 5000;
  await second.promise;
  assert.equal(manager.slotUsage().busy, 1);
  t.mock.timers.tick(8000);
  now += 8000;
  assert.equal(manager.slotUsage().busy, 0);
  assert.equal(manager.slotUsage().unknown, 1);
  exit.resolve('0');
  await cycle;
  pending.resolve('2 Runner.Worker');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(manager.slotUsage().unknown, 1);
});

test('keeps the heartbeat and slot identities when job details exceed 8 KiB', async () => {
  const busyRunners = Array.from({ length: 64 }, (_, i) => ({
    slot: i + 1,
    runnerId: i + 1,
    validMs: 9000,
    job: { id: i + 1, runId: 42, name: '测'.repeat(160), validMs: 20000 },
  }));
  const f = fixture(
    undefined,
    () => ({ busy: 64, unknown: 0, busyRunners }),
    {
      ...config,
      slots: 64,
      observeJobs: true,
    },
    { cleanupStatus: () => ({ pendingCleanup: 1, cleanupIssue: 'identity' }) },
  );
  await f.run([true, true]);
  const { body } = f.requests[1];
  assert.ok(Buffer.byteLength(body) <= 8192);
  const { resources } = JSON.parse(body);
  assert.deepEqual(resources.budget, {
    pendingCleanup: 1,
    cleanupIssue: 'identity',
  });
  assert.equal(resources.busyRunners.length, 64);
  assert.deepEqual(resources.busyRunners[0], busyRunners[0]);
  assert.equal(resources.busyRunners.at(-1).job, undefined);
  assert.equal(resources.storage.freeBytes, 1234);
  const labels = Array.from({ length: 100 }, (_, i) =>
    String(i).padStart(63, 'x'),
  );
  const full = fixture(
    undefined,
    () => ({ busy: 64, unknown: 0, busyRunners }),
    {
      ...config,
      slots: 64,
      labels,
      repo: `${'x'.repeat(100)}/${'y'.repeat(100)}`,
      poolId: 'p'.repeat(40),
    },
  );
  await full.run([true, true]);
  for (const request of full.requests) {
    assert.ok(Buffer.byteLength(request.body) <= 8192);
    const report = JSON.parse(request.body);
    assert.deepEqual(report.runner.labels, labels);
    assert.equal(report.resources.storage.freeBytes, 1234);
    assert.equal(report.resources.busyRunners, undefined);
  }
});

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
    assert.equal(usage.busyRunners.length, usage.busy);
    if (kind === 'busy') {
      const [{ slot, runnerId, validMs }] = usage.busyRunners;
      assert.equal(slot, 1);
      assert.ok(runnerId > 0 && validMs > 0 && validMs <= 12000);
      assert.deepEqual(manager.slotUsage().busyRunners, []);
    }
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

test('concurrent slots keep distinct resources when both register before Docker creates', async (t) => {
  const f = await managerFixture(t);
  f.setFailRemove(true);
  const registered = Promise.withResolvers();
  const running = Promise.withResolvers();
  let networks = 0;
  let starts = 0;
  const manager = createManager(
    { ...f.config, slots: 2 },
    {
      ...f,
      async command(program, args, options) {
        if (args[0] === 'network' && args[1] === 'create') {
          if (++networks === 2) registered.resolve();
          await registered.promise;
        }
        if (args[0] === 'start') {
          if (++starts === 2) {
            manager.stop();
            running.resolve();
          }
          await running.promise;
        }
        return f.command(program, args, options);
      },
    },
  );
  let timedOut = false;
  const watchdog = setTimeout(() => {
    timedOut = true;
    manager.stop();
    registered.resolve();
    running.resolve();
  }, 5_000);
  await manager.start().finally(() => clearTimeout(watchdog));
  assert.ok(!timedOut, 'both slots must register and start within 5 seconds');
  const ids = [];
  for (const slot of [1, 2]) {
    const id = (
      await f.command('docker', ['ps', '--filter', `label=qwen.slot=${slot}`])
    ).trim();
    assert.ok(id);
    ids.push(id);
    assert.equal(f.containerNetworkSlot(id), String(slot));
  }
  assert.notEqual(ids[0], ids[1]);
  assert.equal(f.networkIds().length, 2);
  assert.equal(f.runnerList().length, 2);
  assert.equal(new Set(f.runnerList().map((runner) => runner.name)).size, 2);
  f.setFailRemove(false);
  await createManager(f.config, f).start({ cleanupOnly: true });
  assert.deepEqual(f.runnerList(), []);
  assert.deepEqual(f.networkIds(), []);
});

async function leaveFleetSlot(t) {
  const f = await managerFixture(t);
  f.setFailRemove(true);
  const previous = createManager(f.config, {
    ...f,
    fleetNodeId: 'a',
    async command(program, args, options) {
      if (args[0] === 'start') previous.stop();
      return f.command(program, args, options);
    },
  });
  await previous.start();
  assert.equal(f.networkIds().length, 1);
  assert.equal(f.runnerList().length, 1);
  assert.match(
    f.runnerList()[0].name,
    /^ecs-qwen-fleet-[0-9a-f]{32}-01-[0-9a-f]{8}$/,
  );
  f.calls.length = 0;
  return f;
}

test('a local standalone manager retires a previous fleet before taking over', async (t) => {
  const f = await leaveFleetSlot(t);
  await assert.rejects(
    createManager({ ...f.config, dockerHost: 'ssh://runner@host' }, f).start({
      cleanupOnly: true,
    }),
    /local Docker daemon/,
  );
  assert.deepEqual(f.calls, []);
  const recover = () => createManager(f.config, f).start({ cleanupOnly: true });
  await assert.rejects(recover(), /docker unavailable/);
  assert.ok((await readdir(f.config.stateDir)).includes('fleet-pool.json'));
  f.setFailRemove(false);
  await recover();
  assert.deepEqual(f.runnerList(), []);
  assert.deepEqual(f.networkIds(), []);
  assert.equal(await f.command('docker', ['ps']), '');
  const files = await readdir(f.config.stateDir);
  assert.ok(!files.includes('slot-1.json'));
  assert.ok(!files.includes('fleet-pool.json'));
});

test('standalone takeover retires a matching fleet identity only after cleanup', async (t) => {
  const f = await leaveFleetSlot(t);
  const marker = join(f.config.stateDir, 'fleet-pool.json');
  const saved = await readFile(marker, 'utf8');
  const { repo, poolId } = JSON.parse(saved);
  const recover = () =>
    createManager({ ...f.config, repo, poolId }, f).start({
      cleanupOnly: true,
    });
  await assert.rejects(recover(), /docker unavailable/);
  assert.equal(await readFile(marker, 'utf8'), saved);
  f.setFailRemove(false);
  await recover();
  assert.deepEqual(f.runnerList(), []);
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
});

test('cleanup identifies and preserves a slot requiring manual reconciliation', async (t) => {
  const f = await managerFixture(t);
  const slot = join(f.config.stateDir, 'slot-2.json');
  for (const text of ['{', '{"name":"foreign"}']) {
    await writeFile(slot, text);
    await assert.rejects(
      createManager(f.config, f).start({ cleanupOnly: true }),
      /Invalid slot state.*slot-2\.json.*manual reconciliation/,
    );
    assert.equal(await readFile(slot, 'utf8'), text);
  }
});

test('a single fleet cycle retains the previous pool until cleanup succeeds', async (t) => {
  const f = await managerFixture(t);
  const identity = join(f.config.stateDir, 'fleet-pool.json');
  const previous = createManager(f.config, { ...f, fleetNodeId: 'old' });
  f.setFailRemove(true);
  await assert.rejects(previous.cycle(1), /docker unavailable/);
  const original = await readFile(identity, 'utf8');
  const next = createManager(
    { ...f.config, repo: 'new/repo' },
    { ...f, fleetNodeId: 'new' },
  );
  f.calls.length = 0;
  f.setFailRemove(false);
  f.setFailDelete(true);
  await assert.rejects(
    next.start({ cleanupOnly: true }),
    /deletion was rejected/,
  );
  assert.equal(await readFile(identity, 'utf8'), original);
  assert.ok(!f.calls.some((c) => c.args.includes('POST')));
  f.setFailDelete(false);
  await next.start({ cleanupOnly: true });
  assert.deepEqual(f.runnerList(), []);
  const replacement = JSON.parse(await readFile(identity, 'utf8'));
  assert.equal(replacement.repo, 'new/repo');
  assert.notEqual(replacement.poolId, JSON.parse(original).poolId);
  await next.cycle(1);
  assert.ok(
    f.calls.some((c) =>
      c.args.includes('/repos/new/repo/actions/runners/generate-jitconfig'),
    ),
  );
});

test('a replacement pairing retries cleanup of its predecessor before taking over', async (t) => {
  const f = await leaveFleetSlot(t);
  const recover = () =>
    createManager(
      { ...f.config, repo: 'new-owner/repo', poolId: 'new-pool' },
      { ...f, fleetNodeId: 'b' },
    ).start({ cleanupOnly: true });
  await assert.rejects(recover(), /docker unavailable/);
  f.setFailRemove(false);
  await recover();
  assert.deepEqual(f.runnerList(), []);
  assert.deepEqual(f.networkIds(), []);
  assert.equal(await f.command('docker', ['ps']), '');
  assert.ok(!(await readdir(f.config.stateDir)).includes('slot-1.json'));
  assert.ok(
    f.calls.some(
      (c) =>
        c.args.includes('DELETE') &&
        c.args.includes('/repos/owner/repo/actions/runners/1'),
    ),
  );
  assert.ok(!f.calls.some((c) => c.args.includes('POST')));
  f.calls.length = 0;
  await recover();
  assert.equal(f.calls.filter((c) => c.args[0] === 'ps').length, 1);
});

test('a replacement pairing retains then expires only its own predecessor diagnostics', async (t) => {
  const f = await leaveFleetSlot(t);
  f.setFailRemove(false);
  const path = join(f.config.stateDir, 'fleet-pool.json');
  const { repo, poolId } = JSON.parse(await readFile(path, 'utf8'));
  await writeFile(path, JSON.stringify({ repo, poolId }));
  const recover = async (fleetNodeId) => {
    await createManager(f.config, { ...f, fleetNodeId }).start({
      cleanupOnly: true,
    });
    return JSON.parse(await readFile(path, 'utf8'));
  };
  const b = await recover('b');
  assert.deepEqual(b.retiredPools, [poolId]);
  const logs = await readdir(f.config.logDir);
  assert.equal(logs.length, 2);
  const orphan = `qwen-${b.poolId}-1-orphan-container.log`;
  await writeFile(join(f.config.logDir, orphan), 'predecessor');
  await recover('c');
  const reactivated = await recover('a');
  assert.equal(reactivated.poolId, poolId);
  assert.deepEqual(reactivated.retiredPools, [b.poolId]);
  await recover('c');
  const foreign = `ecs-qwen-fleet-${'f'.repeat(32)}-1-orphan-other.log`;
  await writeFile(join(f.config.logDir, foreign), 'another pool');
  const past = new Date(Date.now() - 8 * 86400000);
  for (const name of [...logs, orphan, foreign]) {
    await utimes(join(f.config.logDir, name), past, past);
  }
  assert.deepEqual((await recover('c')).retiredPools, []);
  assert.deepEqual(await readdir(f.config.logDir), [foreign]);
});

test('a failed startup prune reports the filesystem error and preserves the pool for retry', async (t) => {
  const f = await managerFixture(t);
  const path = join(f.config.stateDir, 'fleet-pool.json');
  const poolId = `fleet-${'a'.repeat(32)}`;
  await writeFile(path, JSON.stringify({ repo: f.config.repo, poolId }));
  const messages = [];
  t.mock.method(console, 'log', (message) => messages.push(message));
  const manager = createManager(f.config, {
    ...f,
    fleetNodeId: 'b',
    async command(...args) {
      await rm(f.config.logDir, { recursive: true, force: true });
      return f.command(...args);
    },
  });
  await manager.start({ cleanupOnly: true });
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).retiredPools, [
    poolId,
  ]);
  const message = messages.find((line) => line.includes('could not prune'));
  assert.match(message, /ENOENT/);
  assert.ok(message.includes(f.config.logDir));
});

test('a new pairing can find predecessor resources even after loss of the slot file', async (t) => {
  const f = await leaveFleetSlot(t);
  f.setFailRemove(false);
  await rm(join(f.config.stateDir, 'slot-1.json'));
  f.setRunner({ ...f.runnerList()[0], status: 'offline' });
  await createManager(f.config, { ...f, fleetNodeId: 'b' }).start({
    cleanupOnly: true,
  });
  assert.deepEqual(f.runnerList(), []);
  assert.deepEqual(f.networkIds(), []);
  assert.equal(await f.command('docker', ['ps']), '');
});

test('a malformed predecessor cannot select a standalone pool for cleanup or log pruning', async (t) => {
  const f = await managerFixture(t);
  const poolId = `fleet-${'a'.repeat(32)}`;
  for (const record of [
    { poolId: f.config.poolId },
    { poolId, retiredPools: [f.config.poolId] },
    { poolId, retiredPools: poolId },
  ]) {
    await writeFile(
      join(f.config.stateDir, 'fleet-pool.json'),
      JSON.stringify({ repo: f.config.repo, ...record }),
    );
    const manager = createManager(f.config, { ...f, fleetNodeId: 'a' });
    await assert.rejects(
      manager.start({ cleanupOnly: true }),
      /Invalid fleet pool state/,
    );
  }
  assert.deepEqual(f.calls, []);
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

test('losing ownership during a state write preserves the successor record and removes the temp file', async (t) => {
  const f = await managerFixture(t);
  const slot = join(f.config.stateDir, 'slot-1.json');
  const lock = join(f.config.stateDir, 'manager.lock');
  const manager = createManager(f.config, {
    command: f.command,
    async writeFile(...args) {
      await writeFile(...args);
      await writeFile(lock, '99999999:foreign\n');
      await writeFile(slot, 'successor');
    },
  });
  await assert.rejects(manager.start(), /Manager lock ownership lost/);
  assert.equal(await readFile(slot, 'utf8'), 'successor');
  assert.equal(await readFile(lock, 'utf8'), '99999999:foreign\n');
  assert.ok(
    !(await readdir(f.config.stateDir)).some((p) => p.endsWith('.tmp')),
  );
  assert.ok(!f.calls.some((c) => c.args.includes('POST')));
});

test(
  'a displaced manager removes only its own pre-JIT record',
  { timeout: 5000 },
  async (t) => {
    const f = await managerFixture(t);
    const lock = join(f.config.stateDir, 'manager.lock');
    const slot = join(f.config.stateDir, 'slot-1.json');
    for (const replaced of [false, true]) {
      const manager = createManager(f.config, {
        ...f,
        async rename(from, to) {
          await rename(from, to);
          await writeFile(lock, '99999999:foreign\n');
          if (replaced) {
            const state = JSON.parse(await readFile(slot, 'utf8'));
            state.name =
              'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
            await writeFile(slot, JSON.stringify(state));
          }
        },
      });
      await assert.rejects(manager.start(), /Manager lock ownership lost/);
      assert.equal(await readFile(lock, 'utf8'), '99999999:foreign\n');
      assert.equal(
        (await readdir(f.config.stateDir)).includes('slot-1.json'),
        replaced,
      );
      assert.ok(!f.calls.some((c) => c.args.includes('POST')));
      await rm(lock);
      if (!replaced)
        await createManager(f.config, f).start({ cleanupOnly: true });
    }
  },
);

test('a missing state directory reports a disk failure before contacting the gateway', async (t) => {
  const f = await managerFixture(t);
  const shutdown = new AbortController();
  const log = t.mock.method(console, 'error', () => {});
  const request = t.mock.fn();
  await runFleet(f.config, worker, shutdown.signal, {
    makeManager: () => ({
      start: () => rm(f.config.stateDir, { recursive: true }),
    }),
    request,
    wait: async () => shutdown.abort(),
  });
  assert.equal(request.mock.callCount(), 0);
  assert.match(log.mock.calls[0].arguments[0], /disk check failed.*ENOENT/);
});

test('locked cleanup only touches local leftovers and retries failed shutdown cleanup', async (t) => {
  const f = await managerFixture(t);
  f.setRunner({ id: 99, name: 'ecs-qwen-trial-01' });
  const recover = () => createManager(f.config, f).start({ cleanupOnly: true });
  await recover();
  assert.ok(!f.calls.some((c) => c.program === 'gh'));
  f.setFailDelete(true);
  const command = (program, args, options) => {
    if (args[0] === 'start') manager.stop();
    return f.command(program, args, options);
  };
  const manager = createManager(f.config, { command });
  await manager.start();
  f.calls.length = 0;
  await assert.rejects(recover(), /deletion was rejected/);
  f.setFailDelete(false);
  await recover();
  assert.deepEqual(
    f.runnerList().map((runner) => runner.id),
    [99],
  );
  const interrupted = createManager(f.config, {
    ...f,
    statfs: async () => {
      interrupted.stop();
      return { bavail: 100, bsize: 4096, blocks: 200 };
    },
  });
  await interrupted.cycle(1);
  assert.ok(!f.calls.some((c) => c.args.includes('POST')));
  assert.ok(!(await readdir(f.config.stateDir)).includes('slot-1.json'));
});

test('recovery cleans every old slot after shrinking without replenishing', async (t) => {
  const f = await managerFixture(t);
  const manager = createManager({ ...f.config, slots: 2 }, f);
  f.setFailRemove(true);
  await assert.rejects(manager.cycle(1), /docker unavailable/);
  await assert.rejects(manager.cycle(2), /docker unavailable/);
  assert.equal(f.runnerList().length, 2);
  assert.equal(f.networkIds().length, 2);
  f.setFailRemove(false);
  f.calls.length = 0;
  const smaller = createManager(f.config, f);
  await assert.rejects(smaller.start(), /outside configured slots/);
  await smaller.start({ cleanupOnly: true });
  assert.deepEqual(f.runnerList(), []);
  assert.deepEqual(f.networkIds(), []);
  assert.equal(f.calls.filter((c) => c.args[0] === 'rm').length, 2);
  assert.ok(!f.calls.some((c) => c.args.includes('POST')));
  const files = await readdir(f.config.stateDir);
  assert.ok(!files.some((s) => s.startsWith('slot-')));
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

test('reports only local capacity and selectors; no overlapping restart during drain', async () => {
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
  assert.equal(first.method, 'POST');
  assert.equal(first.redirect, 'error');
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
  assert.ok(body.resources.diskBytes >= body.resources.freeDiskBytes);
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
  assert.equal(body.resources.cpuCount, os.cpus().length);
  assert.ok(
    body.resources.memoryBytes > 0 && body.resources.freeDiskBytes >= 0,
  );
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

for (const [reason, reply] of [
  ['rejection', () => Response.json({ enabled: true }, { status: 403 })],
  ['malformed response', 'true'],
  [
    'timeout',
    () => {
      throw new DOMException('timeout', 'TimeoutError');
    },
  ],
  [
    'transport failure',
    () => {
      throw new Error('connection closed');
    },
  ],
]) {
  test(`${reason} drains before retry; shutdown waits for cleanup`, async () => {
    const f = fixture();
    await f.run([true, reply, true], async () => {
      if (f.requests.length === 3) f.managers[0].resolve();
    });
    assert.equal(JSON.parse(f.requests[2].body).runner.state, 'draining');
    assert.deepEqual(f.events, ['start', 'stop']);
  });
}

test('a slow probe within its bound does not trip the report lease', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.method(Date, 'now', () => now);
  let probes = 0;
  let waits = 0;
  let stoppedDuringReport;
  const f = fixture(undefined, undefined, config, {
    probe: async () => {
      probes += 1;
      if (probes === 2) {
        now += 6000;
        t.mock.timers.tick(6000);
      }
      return [
        { bavail: 100, bsize: 4096, blocks: 10 },
        'MemAvailable: 1024 kB\n',
      ];
    },
  });
  await f.run(
    [
      true,
      () => {
        t.mock.timers.tick(3000);
        stoppedDuringReport = f.events.includes('stop');
        return Response.json({ enabled: true });
      },
    ],
    async (ms) => {
      waits += 1;
      if (waits === 1) {
        now += ms;
        t.mock.timers.tick(ms);
      } else {
        if (stoppedDuringReport) f.managers[0]?.();
        f.shutdown.abort();
      }
    },
  );
  assert.equal(f.requests.length, 2);
  assert.equal(probes, 2);
  assert.equal(stoppedDuringReport, false);
  assert.equal(JSON.parse(f.requests[1].body).runner.state, 'running');
});

test('a report longer than the interval still waits a positive delay', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.method(Date, 'now', () => now);
  let waited;
  const f = fixture(undefined, undefined, config, {
    probe: async () => {
      now += 7000;
      t.mock.timers.tick(7000);
      return [
        { bavail: 100, bsize: 4096, blocks: 10 },
        'MemAvailable: 1024 kB\n',
      ];
    },
  });
  await f.run(
    [
      () => {
        now += 4000;
        t.mock.timers.tick(4000);
        return Response.json({ enabled: true });
      },
      false,
    ],
    async (ms) => {
      waited = ms;
      f.shutdown.abort();
    },
  );
  assert.equal(f.requests.length, 1);
  assert.equal(waited, 1);
});

test('structured rejection codes appear in the report failure log', async (t) => {
  const errors = [];
  t.mock.method(console, 'error', (message) => errors.push(message));
  const f = fixture();
  await f.run(
    [
      true,
      () =>
        Response.json(
          { error: { code: 'invalid_runner_report', message: 'Invalid.' } },
          { status: 400 },
        ),
      true,
    ],
    async () => {
      if (f.requests.length === 3) f.managers[0]();
    },
  );
  assert.ok(
    errors.some((line) => line.includes('HTTP 400 invalid_runner_report')),
  );
});

for (const [label, reply] of [
  [
    'worker token',
    () => Response.json({ error: 'device_secret' }, { status: 400 }),
  ],
  [
    'oversized body',
    () =>
      Response.json(
        { error: 'invalid_runner_report', pad: 'x'.repeat(5000) },
        { status: 400 },
      ),
  ],
]) {
  test(`rejection detail drops ${label}`, async (t) => {
    const errors = [];
    t.mock.method(console, 'error', (message) => errors.push(message));
    const f = fixture();
    await f.run([true, reply, true], async () => {
      if (f.requests.length === 3) f.managers[0]();
    });
    assert.ok(
      errors.some(
        (line) => line === 'fleet: report failed (HTTP 400); disabling runners',
      ),
    );
  });
}

for (const running of [false, true])
  test(`a failed hard capability probe keeps the pool ${running ? 'running' : 'stopped'}`, async () => {
    const settings = {
      ...config,
      slots: 1,
      storage: { mode: 'hard', bytes: 1048576 },
    };
    const f = fixture(undefined, undefined, settings, () => {
      const available = running && !f.requests.length;
      return {
        mode: 'hard',
        quota: available ? 'configured' : 'unknown',
        risk: available ? 'none' : 'quota',
        driver: 'overlay2',
        filesystem: 'xfs',
        freeBytes: 4096,
      };
    });
    await f.run([true, true, true, true], async () => {
      if (f.events.includes('stop')) f.managers[0]();
    });
    for (const { body } of f.requests.slice(1)) {
      const report = JSON.parse(body);
      assert.equal(report.runner.state, running ? 'running' : 'stopped');
      assert.equal(report.resources.storage.risk, 'quota');
    }
    assert.deepEqual(f.events, running ? ['start', 'stop'] : []);
  });

test('a non-default report timeout keeps its configured bounded lease', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(undefined, { reportTimeout: 20_000 });
  let stoppedDuringReport;
  await f.run(
    [
      true,
      () => {
        t.mock.timers.tick(16_000);
        stoppedDuringReport = f.events.includes('stop');
        return Response.json({ enabled: true });
      },
    ],
    async () => {
      if (f.requests.length === 2) f.shutdown.abort();
    },
  );
  assert.equal(stoppedDuringReport, false);
  assert.deepEqual(f.events, ['start', 'stop']);
});

test('a slow host check and a timely POST fit inside the running lease', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(performance, 'now', () => 0);
  const f = fixture(undefined, undefined, config, () => {
    // The next docker info and statfs finish just inside their limits.
    if (f.requests.length === 1) t.mock.timers.tick(2950);
    return { mode: 'observe', risk: 'none', quota: 'unknown' };
  });
  let runningAtRenewal;
  await f.run(
    [
      true,
      () => {
        t.mock.timers.tick(4900);
        runningAtRenewal =
          !f.requests[1].signal.aborted && !f.events.includes('stop');
        if (!runningAtRenewal) f.managers[0]();
        return Response.json({ enabled: true });
      },
    ],
    async (ms) => {
      // A busy event loop can run a scheduled wakeup slightly late.
      if (f.requests.length === 1) t.mock.timers.tick(ms + 200);
    },
  );
  assert.equal(runningAtRenewal, true);
  assert.deepEqual(f.events, ['start', 'stop']);
});

test('shutdown interrupts sleep without composing the lifetime signal on each report', async (t) => {
  const f = fixture();
  const any = t.mock.method(AbortSignal, 'any');
  await f.run([true, true, true], async (_, signal) => {
    if (f.requests.length === 3) {
      f.shutdown.abort();
      assert.equal(signal.aborted, true);
    }
  });
  assert.equal(
    any.mock.calls.filter((call) =>
      call.arguments[0].includes(f.shutdown.signal),
    ).length,
    0,
  );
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

test('a late grant cannot start a stopped manager after the report deadline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(async () => {}, { reportTimeout: 100 });
  await f.run([
    () => {
      t.mock.timers.tick(100);
      return Response.json({ enabled: true });
    },
  ]);
  assert.deepEqual(f.events, []);
});

test('a rejected start is logged and drains until cleanup succeeds', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  let attempts = 0;
  const f = fixture(async () => {
    // Both the exit handler and the next loop iteration try to reconcile.
    if ([2, 3].includes(++attempts)) throw new Error('cleanup pending');
  });
  await f.run([true, true, true], async () => {
    if (f.requests.length === 1) {
      f.managers[0].reject(new Error('start rejected'));
      await new Promise((resolve) => setImmediate(resolve));
    }
  });
  assert.deepEqual(log.mock.calls[0].arguments, [
    'fleet: manager failed',
    'start rejected',
  ]);
  assert.equal(JSON.parse(f.requests[1].body).runner.state, 'draining');
  assert.deepEqual(f.events, ['start', 'start', 'stop']);
});

test('shutdown interrupts sleep cleanly while unrelated wait errors propagate', async () => {
  const f = fixture();
  await f.run([true], async () => {
    f.shutdown.abort();
    throw new DOMException('aborted', 'AbortError');
  });
  assert.deepEqual(f.events, ['start', 'stop']);
  await assert.rejects(
    fixture().run([false], async () => {
      throw new Error('sleep failed');
    }),
    /sleep failed/,
  );
});

test('a stalled report times out before the lease and cannot extend it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  const done = f.run([
    true,
    () => {
      started.resolve();
      return pending.promise;
    },
  ]);
  await started.promise;
  t.mock.timers.tick(4999);
  assert.equal(f.requests[1].signal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(f.requests[1].signal.aborted, true);
  t.mock.timers.tick(9999);
  assert.deepEqual(f.events, ['start']);
  t.mock.timers.tick(1);
  assert.deepEqual(f.events, ['start', 'stop']);
  f.managers[0].resolve();
  pending.resolve(Response.json({ enabled: true }));
  await done;
  assert.deepEqual(f.events, ['start', 'stop']);
});

test('a stalled report cannot extend the running manager lease', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  const done = f.run([
    true,
    () => {
      started.resolve();
      return pending.promise;
    },
  ]);
  await started.promise;
  t.mock.timers.tick(14_999);
  assert.deepEqual(f.events, ['start']);
  t.mock.timers.tick(1);
  assert.deepEqual(f.events, ['start', 'stop']);
  f.managers[0]();
  pending.resolve(Response.json({ enabled: true }));
  await done;
  assert.deepEqual(f.events, ['start', 'stop']);
});

test('a successful report renews the running lease', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(async () => {}, { reportTimeout: 100 });
  await f.run([true, true, true], async (ms) => {
    t.mock.timers.tick(ms);
  });
  assert.deepEqual(
    f.requests.map(({ body }) => JSON.parse(body).runner.state),
    ['stopped', 'running', 'running'],
  );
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

test('failed startup and post-stop cleanup block grants until verified clean', async () => {
  let attempts = 0;
  const f = fixture(async () => {
    attempts++;
    if ([1, 3, 4].includes(attempts)) throw new Error('cleanup failed');
  });
  await f.run([true, true, false, true, true], async () => {
    if (f.requests.length === 3) {
      f.managers[0].resolve();
      await new Promise((resolve) => setImmediate(resolve));
    }
  });
  assert.deepEqual(
    f.requests.map(({ body }) => JSON.parse(body).runner.state),
    ['draining', 'stopped', 'running', 'draining', 'stopped'],
  );
  assert.deepEqual(f.events, ['start', 'stop', 'start', 'stop']);
  assert.deepEqual(
    f.requests.map(({ body }) => JSON.parse(body).resources.budget),
    [
      { cleanupFailed: true },
      undefined,
      undefined,
      { cleanupFailed: true },
      undefined,
    ],
  );
  assert.equal(attempts, 6);
});

test('budget cooldown defers cleanup without reporting a cleanup failure', async () => {
  let attempts = 0;
  const f = fixture(async () => {
    if (++attempts === 1)
      throw Object.assign(new Error('wrapped cleanup cooldown'), {
        cause: { retryAt: Date.now() + 60_000 },
      });
  });
  await f.run([false]);
  assert.equal(f.requests.length, 1);
  const body = JSON.parse(f.requests[0].body);
  assert.equal(body.runner.state, 'draining');
  assert.equal(body.resources.budget, undefined);
});

test('shutdown during a stopped report cannot start a runner', async () => {
  const f = fixture();
  await f.run([
    () => {
      f.shutdown.abort();
      return Response.json({ enabled: true });
    },
  ]);
  assert.equal(f.requests.length, 1);
  assert.equal(JSON.parse(f.requests[0].body).runner.state, 'stopped');
  assert.deepEqual(f.events, []);
});

test('shutdown retries failed cleanup without restarting the manager', async () => {
  let attempts = 0;
  const f = fixture(async () => {
    if (++attempts === 2) throw new Error('temporary failure');
  });
  await f.run([true]);
  assert.equal(attempts, 3);
  assert.deepEqual(f.events, ['start', 'stop']);
});

test('shutdown fails if the final cleanup retry cannot clear the slot', async () => {
  let attempts = 0;
  const f = fixture(async () => {
    if (++attempts > 1) throw new Error('slot remains');
  });
  await assert.rejects(f.run([true]), /slot remains/);
  assert.equal(attempts, 3);
  assert.deepEqual(f.events, ['start', 'stop']);
});

test(
  'lost reports interrupt quota wait; a fresh grant cannot bypass the same pool deadline',
  { timeout: 5000 },
  async (t) => {
    const f = await managerFixture(t);
    t.mock.method(Math, 'random', () => 0);
    const shutdown = new AbortController();
    let now = 1000000;
    t.mock.method(Date, 'now', () => now);
    const times = [];
    const states = [];
    const samples = [];
    let pausedBudget;
    const paused = Promise.withResolvers();
    const stopped = Promise.withResolvers();
    const resumed = Promise.withResolvers();
    const started = Promise.withResolvers();
    let generation = 0;
    await runFleet(f.config, worker, shutdown.signal, {
      makeManager(config, dependencies) {
        assert.equal(dependencies.observeSlots, true);
        const index = ++generation;
        const manager = createManager(config, {
          ...dependencies,
          async command(program, args, options) {
            if (args.includes('POST')) {
              times.push(now);
              if (times.length === 1)
                throw Object.assign(new Error('quota'), {
                  status: 429,
                  retry: 515,
                  remaining: 0,
                  reset: 1500,
                });
            }
            if (args[0] === 'start') started.resolve();
            if (args[0] === 'wait')
              return new Promise((resolve) =>
                options.signal.addEventListener('abort', () => resolve('0')),
              );
            return f.command(program, args, options);
          },
          async sleep(ms) {
            if (index === 1) {
              paused.resolve();
              await stopped.promise;
            } else {
              resumed.resolve();
              now += ms;
              await new Promise((resolve) => setImmediate(resolve));
            }
          },
        });
        return {
          start: manager.start,
          slotUsage: manager.slotUsage,
          stop() {
            manager.stop();
            stopped.resolve();
          },
        };
      },
      async request(url, options) {
        const { runner, resources } = JSON.parse(options.body);
        states.push(runner.state);
        samples.push(resources.slotUsage);
        if (states.length === 2) {
          pausedBudget = resources.budget;
          throw new Error('offline');
        }
        return Response.json({ enabled: true });
      },
      async wait() {
        if (states.length === 1) await paused.promise;
        else if (generation === 2 && states.at(-1) === 'stopped') {
          await resumed.promise;
          await started.promise;
          shutdown.abort();
        } else await new Promise((resolve) => setImmediate(resolve));
      },
    });
    assert.deepEqual(times, [1000000, 1515000]);
    assert.deepEqual(pausedBudget, {
      remaining: 0,
      windowMs: 500000,
      reset: true,
      cooldownMs: 515000,
    });
    assert.equal(samples[1].failed, 1);
    assert.equal(samples[2].draining, 1);
    assert.deepEqual(states.slice(0, 3), ['stopped', 'running', 'draining']);
    assert.equal(states.at(-1), 'stopped');
    assert.deepEqual(f.runnerList(), []);
  },
);

test('an already aborted signal still runs startup cleanup', async () => {
  let cleanups = 0;
  const f = fixture(async () => {
    cleanups += 1;
  });
  f.shutdown.abort();
  await f.run([]);
  assert.equal(cleanups, 1);
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.events, []);
});

test('startup identifies malformed config without printing its contents', async (t) => {
  const f = await managerFixture(t);
  const file = join(f.config.stateDir, 'worker.json');
  await writeFile(file, '{"deviceToken": "secret-token",}');
  const result = spawnSync(process.execPath, ['fleet.mjs', file, file], {
    cwd: import.meta.dirname,
    env: { GH_TOKEN: 'fixture' },
    encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Invalid JSON in .*worker.json/);
  assert.doesNotMatch(result.stderr, /secret-token|deviceToken/);
});

test('fleet refuses remote Docker before recovery', async () => {
  await assert.rejects(
    runFleet(
      { ...config, dockerHost: 'ssh://runner' },
      worker,
      new AbortController().signal,
    ),
    /local Docker/,
  );
});

test('rejects unsafe paired configurations before any report', async () => {
  for (const serverUrl of [
    'http://127.0.0.1.example',
    'http://gateway.example',
    'https://token@gateway.example',
    'https://gateway.example/?token=foo',
    'ftp://localhost',
  ]) {
    await assert.rejects(
      runFleet(
        config,
        { ...worker, serverUrl, allowInsecureHttp: true },
        new AbortController().signal,
      ),
      /Invalid paired worker/,
    );
  }
});
