import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { runFleet } from './fleet.mjs';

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
      makeManager(localConfig) {
        assert.equal(localConfig, config);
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
