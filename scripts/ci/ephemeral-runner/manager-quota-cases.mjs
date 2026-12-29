import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { managerFixture } from './manager-test-fixture.mjs';
import { command, createManager } from './manager.mjs';

function clock(t) {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  return (ms) => t.mock.timers.tick(ms);
}

test('Core exhaustion pauses the pool for 515s then replenishes without restart', async (t) => {
  const f = await managerFixture(t);
  const advance = clock(t);
  t.mock.method(Math, 'random', () => 0);
  const messages = [];
  t.mock.method(console, 'log', (message) => messages.push(message));
  await writeFile(
    join(f.config.stateDir, 'gh'),
    `#!/bin/sh
printf 'HTTP/2.0 403 Forbidden\\r\\nx-Ratelimit-Remaining: 0\\r\\nX-RateLimit-Reset: 1515\\r\\nRetry-After: 4\\r\\nCookie: secret-cookie\\r\\n\\r\\nsecret-body'
echo 'secret-stderr (HTTP 403)' >&2
exit 1
`,
    { mode: 0o755 },
  );
  const times = [];
  const manager = createManager(f.config, {
    async command(program, args, options) {
      if (program === 'gh') {
        times.push(Date.now());
        if (times.length === 1)
          return command('gh', args, { env: { PATH: f.config.stateDir } });
      }
      if (args[0] === 'start') manager.stop();
      return f.command(program, args, options);
    },
    async sleep(ms) {
      advance(ms);
      if (Date.now() > 1_520_000) manager.stop();
    },
  });
  await manager.start();
  assert.deepEqual(times, [1_000_000, 1_515_000, 1_515_000, 1_515_000]);
  assert.equal(f.calls.filter((c) => c.args[0] === 'start').length, 1);
  assert.match(messages.join(' '), /remaining=0.*reset=1515/);
  assert.doesNotMatch(messages.join(' '), /secret-/);
});

test('Retry-After applies across slots without waiting on an unexhausted reset', async (t) => {
  const f = await managerFixture(t);
  const advance = clock(t);
  const times = [];
  const manager = createManager(
    { ...f.config, slots: 2 },
    {
      async command(program, args, options) {
        if (program === 'gh') {
          times.push(Date.now());
          if (times.length === 1)
            throw Object.assign(new Error('denied'), {
              status: 403,
              remaining: 90,
              reset: 2000,
              retry: 75,
            });
        }
        return f.command(program, args, options);
      },
    },
  );
  await assert.rejects(manager.cycle(1), /denied/);
  advance(74999);
  await assert.rejects(manager.cycle(2), /budget paused/);
  assert.deepEqual(times, [1000000]);
  advance(1);
  await manager.cycle(2);
  assert.equal(times[1], 1075000);
});

function response(remaining, reset, body) {
  return `HTTP/2 200 OK\nX-RateLimit-Remaining: ${remaining}\nX-RateLimit-Reset: ${reset}\n\n${body}`;
}

test('a paused budget does not emit a false watchdog health alert', async (t) => {
  const f = await managerFixture(t);
  const advance = clock(t);
  const messages = [];
  t.mock.method(console, 'log', (message) => messages.push(message));
  const quota = {};
  let manager;
  const command = (program, args, options) => {
    if (program === 'docker' && args[0] === 'start')
      quota.until = Date.now() + 60_000;
    if (program === 'docker' && args[0] === 'wait')
      return new Promise(() => {});
    return f.command(program, args, options);
  };
  manager = createManager(
    { ...f.config, ttlSeconds: 0.1 },
    {
      quota,
      command,
      sleep: async (ms) => {
        advance(ms);
        if (Date.now() >= 1_003_000) manager.stop();
      },
    },
  );
  await manager.start();
  assert.match(messages.join(' '), /started runner/);
  assert.doesNotMatch(messages.join(' '), /runner health unconfirmed/);
});

test('exhaustion retains the slot for cleanup before recovery', async (t) => {
  const f = await managerFixture(t);
  const advance = clock(t);
  const requests = [];
  const manager = createManager(f.config, {
    async command(program, args, options) {
      const result = await f.command(program, args, options);
      if (program !== 'gh') return result;
      requests.push(
        args.includes('POST')
          ? 'POST'
          : args.includes('DELETE')
            ? 'DELETE'
            : 'GET',
      );
      if (requests.length === 1 || requests.length === 2)
        return response(requests.length === 1 ? 2 : 0, 1600, result);
      return result;
    },
  });
  await assert.rejects(manager.cycle(1), /deletion was rejected/);
  assert.deepEqual(f.networkIds(), []);
  assert.equal(
    JSON.parse(await readFile(join(f.config.stateDir, 'slot-1.json'))).runnerId,
    1,
  );
  await assert.rejects(manager.start({ cleanupOnly: true }), /budget paused/);
  assert.deepEqual(requests, ['POST', 'GET']);
  advance(600000);
  await manager.cycle(1);
  assert.deepEqual(requests, [
    'POST',
    'GET',
    'GET',
    'DELETE',
    'POST',
    'GET',
    'DELETE',
  ]);
  assert.deepEqual(f.runnerList(), []);
});

for (const rollover of [false, true])
  test(`reserve admits cleanup; reset during DELETE: ${rollover}`, async (t) => {
    const f = await managerFixture(t);
    const advance = clock(t);
    const manager = createManager(f.config, {
      async command(program, args, options) {
        const result = await f.command(program, args, options);
        if (args.includes('POST'))
          return response(2, Date.now() / 1000 + 100, result);
        if (rollover && args.includes('DELETE')) {
          advance(100000);
          return response(500, Date.now() / 1000 + 3600, result);
        }
        return result;
      },
    });
    await manager.cycle(1);
    assert.deepEqual(f.runnerList(), []);
    if (!rollover) {
      await assert.rejects(manager.cycle(1), /budget paused/);
      assert.equal(f.calls.filter((c) => c.program === 'gh').length, 3);
      advance(100000);
    }
    await manager.cycle(1);
  });

test('parallel cleanups share only in-flight pages and discard a failed scan', async (t) => {
  const f = await managerFixture(t);
  let scans = 0;
  let deletes = 0;
  const manager = createManager(
    { ...f.config, slots: 2 },
    {
      async command(program, args, options) {
        if (args.includes('DELETE')) deletes++;
        else if (program === 'gh') {
          if (args.at(-1).endsWith('&page=2')) throw new Error('page failed');
          if (++scans === 1) {
            await new Promise((resolve) => setImmediate(resolve));
            return 'HTTP/2 200 OK\nLink: <ignored>; rel="next"\n\n{"runners":[{"id":1,"name":"slot1"}],"total_count":2}';
          }
        }
        return f.command(program, args, options);
      },
    },
  );
  const clean = (slot) =>
    manager.cleanup(slot, {
      name: `slot${slot}`,
      runnerName: `slot${slot}`,
      runnerId: slot,
    });
  const both = await Promise.allSettled([clean(1), clean(2)]);
  for (const result of both) assert.match(result.reason.message, /page failed/);
  assert.equal(scans, 1);
  assert.equal(deletes, 0);
  f.setRunner({ name: 'slot1', id: 1 });
  await clean(1);
  f.setRunner({ name: 'slot1', id: 99 });
  await assert.rejects(clean(1), /identity mismatch/);
  assert.equal(scans, 3);
  assert.equal(deletes, 1);
});

test('a stale previous-hour response cannot lower the current budget', async (t) => {
  const f = await managerFixture(t);
  const advance = clock(t);
  const quota = {};
  let posts = 0;
  const manager = createManager(
    { ...f.config, slots: 3 },
    {
      quota,
      async command(program, args, options) {
        const result = await f.command(program, args, options);
        if (program === 'gh' && args.includes('POST')) {
          posts++;
          if (posts === 1)
            return response(4999, Date.now() / 1000 + 3600, result);
          if (posts === 2) {
            const reset = (Date.now() + 1000) / 1000;
            advance(2000);
            return response(2, reset, result);
          }
        }
        return result;
      },
    },
  );
  await manager.cycle(1);
  await manager.cycle(2);
  assert.ok(quota.left > 100);
  assert.ok(quota.resetAt > Date.now());
  const before = posts;
  await manager.cycle(3);
  assert.equal(posts, before + 1);
});

test('a stale previous-hour response arriving first cannot poison a new window', async (t) => {
  const f = await managerFixture(t);
  const advance = clock(t);
  const quota = {};
  let posts = 0;
  const manager = createManager(
    { ...f.config, slots: 3 },
    {
      quota,
      async command(program, args, options) {
        const result = await f.command(program, args, options);
        if (program === 'gh' && args.includes('POST')) {
          posts++;
          if (posts === 1) {
            const reset = (Date.now() + 1000) / 1000;
            advance(2000);
            return response(2, reset, result);
          }
          if (posts === 2)
            return response(4999, Date.now() / 1000 + 3600, result);
        }
        return result;
      },
    },
  );
  await manager.cycle(1);
  await manager.cycle(2);
  assert.ok(quota.left > 100);
  assert.ok(quota.resetAt > Date.now());
  const before = posts;
  await manager.cycle(3);
  assert.equal(posts, before + 1);
});

test('a stale previous-window rate-limit response does not start a cooldown', async (t) => {
  const f = await managerFixture(t);
  const advance = clock(t);
  const quota = {};
  const manager = createManager(f.config, {
    quota,
    async command(program, args, options) {
      if (program === 'gh' && args.includes('POST')) {
        const reset = (Date.now() + 1000) / 1000;
        advance(2000);
        throw Object.assign(new Error('old limit'), {
          status: 429,
          remaining: 0,
          reset,
        });
      }
      return f.command(program, args, options);
    },
  });
  await assert.rejects(manager.cycle(1));
  assert.equal(quota.until, undefined);
});

test('a fresh 429 with an expired reset header still pauses the shared budget', async (t) => {
  const f = await managerFixture(t);
  clock(t);
  t.mock.method(Math, 'random', () => 0);
  const quota = {};
  const manager = createManager(f.config, {
    quota,
    async command(program, args, options) {
      if (program === 'gh' && args.includes('POST'))
        throw Object.assign(new Error('fresh limit'), {
          status: 429,
          remaining: 0,
          reset: Date.now() / 1000 - 100,
        });
      return f.command(program, args, options);
    },
  });
  await assert.rejects(manager.cycle(1));
  assert.ok(quota.until > Date.now());
  assert.ok(quota.until <= Date.now() + 30_000);
});

test('an explicit Retry-After is honored even when the response reset has passed', async (t) => {
  const f = await managerFixture(t);
  clock(t);
  const quota = {};
  const manager = createManager(f.config, {
    quota,
    async command(program, args, options) {
      if (program === 'gh' && args.includes('POST'))
        throw Object.assign(new Error('old window retry'), {
          status: 429,
          remaining: 0,
          reset: Date.now() / 1000 - 100,
          retry: 90,
        });
      return f.command(program, args, options);
    },
  });
  await assert.rejects(manager.cycle(1));
  assert.equal(quota.until, Date.now() + 90_000);
});

test('near-reserve remaining calls without a reset header use the fallback window', async (t) => {
  const f = await managerFixture(t);
  clock(t);
  const quota = {};
  const manager = createManager(f.config, {
    quota,
    async command(program, args, options) {
      const result = await f.command(program, args, options);
      if (program === 'gh' && args.includes('POST'))
        return `HTTP/2 200 OK\nX-RateLimit-Remaining: 1\n\n${result}`;
      return result;
    },
  });
  await assert.rejects(manager.cycle(1));
  assert.equal(quota.left <= 1, true);
  assert.ok(quota.resetAt >= Date.now() + 29_000);
  assert.ok(quota.resetAt <= Date.now() + 30_000);
});

test('out-of-order current-window responses cannot raise the remaining budget', async (t) => {
  const f = await managerFixture(t);
  clock(t);
  const quota = {};
  let posts = 0;
  const manager = createManager(
    { ...f.config, slots: 2 },
    {
      quota,
      async command(program, args, options) {
        const result = await f.command(program, args, options);
        if (program === 'gh' && args.includes('POST')) {
          posts++;
          if (posts === 1) return response(7, Date.now() / 1000 + 3600, result);
          if (posts === 2)
            return response(2997, Date.now() / 1000 + 3600, result);
        }
        return result;
      },
    },
  );
  await manager.cycle(1);
  await manager.cycle(2);
  assert.ok(
    quota.left < 100,
    `out-of-order response raised remaining to ${quota.left}`,
  );
});

test('an exhausted response without a reset header honors the known window', async (t) => {
  const f = await managerFixture(t);
  const advance = clock(t);
  const quota = { left: 50, resetAt: Date.now() + 100_000 };
  let ghCalls = 0;
  const manager = createManager(f.config, {
    quota,
    command(program, args, options) {
      if (program === 'gh') {
        ghCalls += 1;
        if (ghCalls === 1)
          throw Object.assign(new Error('exhausted'), {
            status: 403,
            remaining: 0,
            limitMessage: true,
          });
      }
      return f.command(program, args, options);
    },
  });
  await assert.rejects(manager.cycle(1));
  assert.equal(quota.left, 0);
  assert.equal(quota.until, quota.resetAt);
  assert.equal(quota.resetAt, Date.now() + 100_000);
  advance(60_000);
  await assert.rejects(manager.cycle(2), /budget paused/);
  assert.equal(ghCalls, 1);
});

test('an exhausted response without any window uses a fallback deadline', async (t) => {
  const f = await managerFixture(t);
  clock(t);
  const quota = {};
  let called = false;
  const manager = createManager(f.config, {
    quota,
    command(program, args, options) {
      if (program === 'gh' && !called) {
        called = true;
        throw Object.assign(new Error('limited'), {
          status: 429,
          remaining: 0,
        });
      }
      return f.command(program, args, options);
    },
  });
  await assert.rejects(manager.cycle(1));
  assert.equal(quota.left, 0);
  assert.equal(quota.resetAt, Date.now() + 30_000);
  assert.ok(
    quota.until >= Date.now() + 15_000 && quota.until <= Date.now() + 30_000,
  );
});

test('an optional call pauses at the cleanup reserve', async (t) => {
  const f = await managerFixture(t);
  clock(t);
  const quota = { left: 2, resetAt: Date.now() + 60_000 };
  const manager = createManager(f.config, { quota, command: f.command });
  await assert.rejects(
    manager.cycle(1),
    (error) =>
      /budget paused/.test(error.message) && error.retryAt === quota.resetAt,
  );
  assert.equal(f.calls.filter((c) => c.program === 'gh').length, 0);
});

test('a successful response resets the rate-limit failure ladder', async (t) => {
  const f = await managerFixture(t);
  const advance = clock(t);
  const quota = {};
  let jit = 0;
  const manager = createManager(f.config, {
    quota,
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('generate-jitconfig'))
      ) {
        jit++;
        if (jit === 1 || jit === 3)
          throw Object.assign(new Error('limited'), { status: 429 });
        return `HTTP/2 200 OK\n\n${await f.command(program, args, options)}`;
      }
      return f.command(program, args, options);
    },
  });
  await assert.rejects(manager.cycle(1));
  assert.equal(quota.failures, 1);
  advance(quota.until - Date.now());
  await manager.cycle(1);
  assert.equal(quota.failures, 0);
  await assert.rejects(manager.cycle(1));
  assert.equal(quota.failures, 1);
  const delay = quota.until - Date.now();
  assert.ok(
    delay >= 15_000 && delay <= 30_000,
    `expected the first rate-limit step, got ${delay}ms`,
  );
});

async function retrySeconds(t, fields) {
  const f = await managerFixture(t);
  t.mock.method(Math, 'random', () => 0);
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const messages = [];
  t.mock.method(console, 'log', (message) => messages.push(message));
  let manager;
  manager = createManager(f.config, {
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('generate-jitconfig'))
      )
        throw Object.assign(new Error('gh failed (exit 1, HTTP 403)'), fields);
      return f.command(program, args, options);
    },
    async sleep() {
      manager.stop();
    },
  });
  await manager.start();
  const match = /retrying in (\d+)s/.exec(messages.join(' '));
  assert.ok(match, messages.join(' '));
  return Number(match[1]);
}

for (const [label, fields, min, max] of [
  [
    'an explicit rate-limit 403 with a stale reset',
    { status: 403, remaining: 100, reset: 0, limitMessage: true },
    15,
    30,
  ],
  [
    'a Core-exhausted 403 with a stale reset',
    { status: 403, remaining: 0, reset: 0 },
    15,
    30,
  ],
  [
    'a Retry-After: 0 rate-limit 403 with a stale reset',
    { status: 403, remaining: 100, reset: 0, retry: 0 },
    15,
    30,
  ],
  ['a permission-only 403', { status: 403, remaining: 100 }, 5, 10],
])
  test(`${label} keeps the expected retry ladder`, async (t) => {
    const seconds = await retrySeconds(t, fields);
    assert.ok(
      seconds >= min && seconds <= max,
      `expected ${min}-${max}s, got ${seconds}s`,
    );
  });

for (const [label, random, seconds] of [
  ['minimum', 0, 30],
  ['maximum', 0.999999, 35],
])
  test(`a shared retryAt deadline adds bounded retry jitter (${label})`, async (t) => {
    const f = await managerFixture(t);
    clock(t);
    t.mock.method(Math, 'random', () => random);
    const messages = [];
    t.mock.method(console, 'log', (message) => messages.push(message));
    let manager;
    manager = createManager(f.config, {
      async command(program, args, options) {
        if (
          program === 'gh' &&
          args.some((arg) => arg.includes('generate-jitconfig'))
        )
          throw Object.assign(new Error('limited'), {
            status: 429,
            retry: 30,
          });
        return f.command(program, args, options);
      },
      async sleep() {
        manager.stop();
      },
    });
    await manager.start();
    const match = /retrying in (\d+)s/.exec(messages.join(' '));
    assert.ok(match, messages.join(' '));
    assert.equal(Number(match[1]), seconds);
  });
