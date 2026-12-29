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
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import './fleet.lifecycle.test.mjs';
import './fleet.r9.test.mjs';
import './fleet.review2.test.mjs';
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

function fixture(cleanup = async () => {}) {
  const shutdown = new AbortController();
  const events = [];
  const requests = [];
  const managers = [];
  const stats = { managerCreations: 0 };
  const run = (responses, wait = async () => {}) =>
    runFleet(config, worker, shutdown.signal, {
      statfs: async () => ({ bavail: 3, bsize: 4096 }),
      makeManager(localConfig, { fleetNodeId }) {
        stats.managerCreations++;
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

test(
  'concurrent slots keep distinct resources when both register before Docker creates',
  { timeout: 10_000 },
  async (t) => {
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
    await manager.start();
    const ids = [];
    for (const slot of [1, 2]) {
      const id = (
        await f.command('docker', ['ps', '--filter', `label=qwen.slot=${slot}`])
      ).trim();
      assert.ok(id);
      ids.push(id);
    }
    assert.notEqual(ids[0], ids[1]);
    assert.equal(f.networkIds().length, 2);
    assert.equal(f.runnerList().length, 2);
    f.setFailRemove(false);
    await createManager(f.config, f).start({ cleanupOnly: true });
    assert.deepEqual(f.runnerList(), []);
    assert.deepEqual(f.networkIds(), []);
  },
);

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

test('a malformed predecessor cannot select a standalone pool for cleanup', async (t) => {
  const inputs = [
    '{not json',
    JSON.stringify({ repo: 42, poolId: `fleet-${'a'.repeat(32)}` }),
    JSON.stringify({ repo: 'owner/repo', poolId: 'local' }),
  ];
  for (const input of inputs) {
    const f = await managerFixture(t);
    await writeFile(join(f.config.stateDir, 'fleet-pool.json'), input);
    const manager = createManager(f.config, { ...f, fleetNodeId: 'a' });
    await assert.rejects(
      manager.start({ cleanupOnly: true }),
      /Invalid fleet pool state/,
    );
    assert.deepEqual(f.calls, []);
  }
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

for (const [reason, reply] of [
  ['rejection', () => Response.json({ enabled: true }, { status: 403 })],
  ['malformed response', 'true'],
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

test('the five-second deadline aborts the request and drains before retry', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  let timeout;
  const timer = t.mock.method(AbortSignal, 'timeout', () => {
    timeout = new AbortController();
    return timeout.signal;
  });
  const f = fixture();
  await f.run(
    [
      true,
      ({ signal }) => {
        timeout.abort(new DOMException('timeout', 'TimeoutError'));
        signal.throwIfAborted();
        return Response.json({ enabled: true });
      },
      true,
    ],
    async () => {
      if (f.requests.length === 3) f.managers[0].resolve();
    },
  );
  assert.equal(timer.mock.calls[1].arguments[0], 5000);
  assert.equal(f.requests[1].signal.aborted, true);
  assert.match(log.mock.calls[0].arguments[0], /report failed \(timeout\)/);
  assert.equal(JSON.parse(f.requests[2].body).runner.state, 'draining');
  assert.deepEqual(f.events, ['start', 'stop']);
});

test('a late grant cannot start a stopped manager after the report deadline', async (t) => {
  const timeout = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => timeout.signal);
  const f = fixture();
  await f.run([
    () => {
      timeout.abort();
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

test('a successful report renews the lease but a stalled one cannot extend it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  const done = f.run([
    true,
    () => {
      t.mock.timers.tick(10_000);
      return Response.json({ enabled: true });
    },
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
  f.managers[0].resolve();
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
      f.managers[0].resolve();
      await new Promise((resolve) => setImmediate(resolve));
    }
  });
  assert.deepEqual(
    f.requests.map(({ body }) => JSON.parse(body).runner.state),
    ['draining', 'stopped', 'running', 'draining', 'stopped'],
  );
  assert.deepEqual(f.events, ['start', 'stop', 'start', 'stop']);
  assert.equal(attempts, 6);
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
        if (states.length === 2) throw new Error('offline');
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
  for (const patch of [
    { version: 2 },
    { nodeId: ' ' },
    { deviceToken: 'device secret' },
  ]) {
    await assert.rejects(
      runFleet(config, { ...worker, ...patch }, new AbortController().signal),
      /Invalid paired worker/,
    );
  }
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
      statfs: async () => ({ bavail: 3, bsize: 4096 }),
      makeManager: () => ({}),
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

test('pre-aborted fleet does not start a manager or send reports', async (t) => {
  const f = await managerFixture(t);
  const shutdown = new AbortController();
  shutdown.abort();
  let starts = 0;
  const request = t.mock.fn();
  await runFleet(f.config, worker, shutdown.signal, {
    statfs: async () => ({ bavail: 3, bsize: 4096 }),
    makeManager: () => ({
      start: async () => {
        starts++;
      },
      stop() {},
    }),
    request,
    wait: async () => {},
  });
  assert.equal(starts, 0);
  assert.equal(request.mock.callCount(), 0);
});

test('non-ok report responses cancel their body', async (t) => {
  let cancelled = false;
  t.mock.method(console, 'error', () => {});
  const f = fixture();
  await f.run([
    () => ({
      ok: false,
      status: 503,
      body: {
        cancel: async () => {
          cancelled = true;
        },
      },
    }),
  ]);
  assert.equal(cancelled, true);
});

test('re-pairing prunes logs of the recorded predecessor pool', async (t) => {
  const f = await managerFixture(t);
  const oldPool = `fleet-${'a'.repeat(32)}`;
  const oldLog = join(f.config.logDir, `qwen-${oldPool}-old.log`);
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
