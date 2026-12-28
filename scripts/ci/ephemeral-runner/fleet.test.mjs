import assert from 'node:assert/strict';
import { readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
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

function fixture(cleanup = async () => {}) {
  const shutdown = new AbortController();
  const events = [];
  const requests = [];
  const managers = [];
  const run = (responses, wait = async () => {}) =>
    runFleet(config, worker, shutdown.signal, {
      makeManager(localConfig, { fleetNodeId }) {
        assert.equal(localConfig, config);
        assert.equal(fleetNodeId, worker.nodeId);
        const { promise, resolve } = Promise.withResolvers();
        return {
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
      async wait(ms) {
        assert.ok(ms > 0 && ms <= 10_000);
        await wait();
        if (!responses.length) shutdown.abort();
      },
    });
  return { shutdown, requests, events, managers, run };
}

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

for (const [change, overrides, nodeId] of [
  ['repository', { repo: 'new/repo' }, worker.nodeId],
  ['pool', { poolId: 'new-pool' }, worker.nodeId],
  ['pairing', {}, 'replacement'],
]) {
  test(`recovers the previous fleet before reporting stopped after a ${change} change`, async (t) => {
    const f = await managerFixture(t);
    const previous = createManager(f.config, {
      ...f,
      fleetNodeId: worker.nodeId,
    });
    f.setFailRemove(true);
    await assert.rejects(previous.cycle(1), /docker unavailable/);
    assert.equal(f.containerIds().length, 1);
    assert.equal(f.networkIds().length, 1);
    const [runner] = f.runnerList();
    if (change === 'pairing') {
      // With no slot record only the previous pool's labels identify the resources.
      f.setRunner({ ...runner, status: 'offline' });
      await rm(join(f.config.stateDir, 'slot-1.json'));
    }
    f.calls.length = 0;
    f.setFailRemove(false);
    const next = { ...f.config, ...overrides };
    const shutdown = new AbortController();
    const reports = [];
    await runFleet(next, { ...worker, nodeId }, shutdown.signal, {
      makeManager: (cfg, deps) => createManager(cfg, { ...f, ...deps }),
      async request(_, options) {
        reports.push(JSON.parse(options.body).runner);
        return Response.json({ enabled: false });
      },
      wait: async () => shutdown.abort(),
    });
    assert.deepEqual(reports, [
      {
        repo: next.repo,
        poolId: next.poolId,
        labels: next.labels,
        state: 'stopped',
      },
    ]);
    assert.deepEqual(f.containerIds(), []);
    assert.deepEqual(f.networkIds(), []);
    assert.deepEqual(f.runnerList(), []);
    assert.ok(!f.calls.some((c) => c.args.includes('POST')));
    assert.deepEqual(
      f.calls
        .filter((c) => c.args.includes('DELETE'))
        .map((c) => c.args.at(-1)),
      [`/repos/${f.config.repo}/actions/runners/${runner.id}`],
    );
  });
}

test('keeps the previous fleet identity until cleanup succeeds and the replacement provisions', async (t) => {
  const f = await managerFixture(t);
  const identity = join(f.config.stateDir, 'fleet-identity.json');
  const previous = createManager(f.config, { ...f, fleetNodeId: 'old' });
  f.setFailRemove(true);
  await assert.rejects(previous.cycle(1), /docker unavailable/);
  const original = await readFile(identity, 'utf8');
  const next = createManager(
    { ...f.config, repo: 'new/repo' },
    {
      ...f,
      fleetNodeId: 'new',
    },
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
  assert.equal(await readFile(identity, 'utf8'), original);
  await next.cycle(1);
  assert.deepEqual(JSON.parse(await readFile(identity, 'utf8')), {
    nodeId: 'new',
    repo: 'new/repo',
    poolId: f.config.poolId,
  });
  assert.ok(
    f.calls.some((c) =>
      c.args.includes('/repos/new/repo/actions/runners/generate-jitconfig'),
    ),
  );
});

test('rejects malformed fleet identities before attempting cleanup', async (t) => {
  const f = await managerFixture(t);
  const manager = createManager(f.config, { ...f, fleetNodeId: worker.nodeId });
  const identity = join(f.config.stateDir, 'fleet-identity.json');
  for (const record of [
    null,
    { nodeId: 'old', repo: 'invalid', poolId: 'ci' },
  ]) {
    await writeFile(identity, JSON.stringify(record));
    await assert.rejects(manager.start({ cleanupOnly: true }), /Invalid/);
  }
  assert.deepEqual(f.calls, []);
});

test('a displaced manager removes only its own pre-JIT record', async (t) => {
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
          state.name = 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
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
});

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

test('shutdown fails if the final cleanup retry cannot clear the slot', async () => {
  let attempts = 0;
  const f = fixture(async () => {
    if (++attempts > 1) throw new Error('slot remains');
  });
  await assert.rejects(f.run([true]), /slot remains/);
  assert.equal(attempts, 3);
  assert.deepEqual(f.events, ['start', 'stop']);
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
