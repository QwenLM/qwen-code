import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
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
  slotUsage,
  settings = config,
  storageReport,
  cleanupStatus,
) {
  const shutdown = new AbortController();
  const events = [];
  const requests = [];
  const managers = [];
  const run = (responses, wait = async () => {}) =>
    runFleet(settings, worker, shutdown.signal, {
      makeManager(localConfig, dependencies) {
        assert.equal(localConfig, settings);
        const { promise, resolve } = Promise.withResolvers();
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
            if (options?.cleanupOnly) return cleanup();
            managers.push(resolve);
            events.push('start');
            return promise;
          },
          stop() {
            events.push('stop');
            if (shutdown.signal.aborted) resolve();
          },
        };
      },
      async request(url, options) {
        requests.push({ url, ...options });
        const reply = responses.shift();
        return typeof reply === 'function'
          ? reply()
          : Response.json({ enabled: reply });
      },
      async wait(ms, _, { signal }) {
        assert.ok(ms > 0 && ms <= 10_000);
        await wait(ms, signal);
        if (!responses.length) shutdown.abort();
      },
    });
  return { shutdown, requests, events, managers, run };
}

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
    undefined,
    () => ({ pendingCleanup: 1, cleanupIssue: 'identity' }),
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
  assert.deepEqual(f.runnerList(), []);
  const interrupted = createManager(f.config, {
    ...f,
    statfs: async () => {
      interrupted.stop();
      return { bavail: 100, bsize: 4096 };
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
  const [first] = f.runnerList();
  await assert.rejects(manager.cycle(2), /docker unavailable/);
  f.setExtraRunners([first]);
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

test('reports only local capacity and selectors; no overlapping restart during drain', async () => {
  const f = fixture();
  await f.run([
    false,
    true,
    true,
    false,
    true,
    () => {
      f.managers[0]();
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
  assert.ok(
    body.resources.cpuCount > 0 &&
      body.resources.memoryBytes > 0 &&
      body.resources.freeDiskBytes >= 0,
  );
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
]) {
  test(`${reason} drains before retry; shutdown waits for cleanup`, async () => {
    const f = fixture();
    await f.run([true, reply, true], async () => {
      if (f.requests.length === 3) f.managers[0]();
    });
    assert.equal(JSON.parse(f.requests[2].body).runner.state, 'draining');
    assert.deepEqual(f.events, ['start', 'stop']);
  });
}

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
  t.mock.timers.tick(4999);
  assert.equal(f.requests[1].signal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(f.requests[1].signal.aborted, true);
  t.mock.timers.tick(9999);
  assert.deepEqual(f.events, ['start']);
  t.mock.timers.tick(1);
  assert.deepEqual(f.events, ['start', 'stop']);
  f.managers[0]();
  pending.resolve(Response.json({ enabled: true }));
  await done;
  assert.deepEqual(f.events, ['start', 'stop']);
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

test('failed startup and post-stop cleanup block grants until verified clean', async () => {
  let attempts = 0;
  const f = fixture(async () => {
    attempts++;
    if ([1, 3, 4].includes(attempts)) throw new Error('cleanup failed');
  });
  await f.run([true, true, false, true, true], async () => {
    if (f.requests.length === 3) {
      f.managers[0]();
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
