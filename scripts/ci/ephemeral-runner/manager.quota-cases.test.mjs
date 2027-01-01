/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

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
    const quota = {};
    const manager = createManager(f.config, {
      quota,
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
    if (rollover) {
      assert.equal(quota.left, undefined);
      assert.equal(quota.resetAt, undefined);
      assert.equal(quota.generation, 1);
    }
    if (!rollover) {
      await assert.rejects(manager.cycle(1), /budget paused/);
      assert.equal(f.calls.filter((c) => c.program === 'gh').length, 3);
      advance(100000);
    }
    await manager.cycle(1);
  });

for (const [remaining, reset] of [
  [1, 1005],
  [0, 1005],
  [1, 1050],
  [10, 1100],
])
  test(`delayed JIT cannot revive an expired window or refund calls (remaining=${remaining}, reset=${reset})`, async (t) => {
    const f = await managerFixture(t);
    const advance = clock(t);
    const quota = {};
    const oldStarted = Promise.withResolvers();
    const releaseOld = Promise.withResolvers();
    let jitCalls = 0;
    const manager = createManager(
      { ...f.config, slots: 2 },
      {
        quota,
        async command(program, args, options) {
          if (
            program === 'gh' &&
            args.includes(
              '/repos/owner/repo/actions/runners/generate-jitconfig',
            )
          ) {
            jitCalls++;
            if (jitCalls === 1) {
              oldStarted.resolve();
              await releaseOld.promise;
              const result = await f.command(program, args, options);
              return `HTTP/2 201 Created\nX-RateLimit-Remaining: ${remaining}\nX-RateLimit-Reset: ${reset}\n\n${result}`;
            }
            const result = await f.command(program, args, options);
            return response(8, 1100, result);
          }
          return f.command(program, args, options);
        },
      },
    );
    const first = manager.cycle(1);
    await oldStarted.promise;
    advance(6000);
    await manager.cycle(2);
    assert.equal(quota.left, 6);
    releaseOld.resolve();
    await first;
    assert.equal(jitCalls, 2);
    assert.equal(quota.left, 4);
    assert.equal(quota.resetAt, 1_100_000);
    assert.ok(
      !(quota.until > Date.now()),
      'stale exhaustion must not delay the new window',
    );
  });

test('a deterministic 4xx JIT rejection is not stranded by a quota-paused cleanup', async (t) => {
  const f = await managerFixture(t);
  const advance = clock(t);
  const file = join(f.config.stateDir, 'slot-1.json');
  let jitCalls = 0;
  const manager = createManager(f.config, {
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.includes('/repos/owner/repo/actions/runners/generate-jitconfig')
      ) {
        jitCalls++;
        if (jitCalls === 1)
          throw Object.assign(new Error('gh failed (exit 1, HTTP 422)'), {
            status: 422,
            remaining: 0,
            reset: Date.now() / 1000 + 100,
          });
      }
      return f.command(program, args, options);
    },
  });
  await assert.rejects(manager.cycle(1), /budget paused/);
  const pending = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(pending.rejected, true);
  assert.equal(pending.uncertain, true);
  advance(100001);
  await manager.cycle(1);
  assert.equal(jitCalls, 2);
  assert.deepEqual(f.runnerList(), []);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
});

test('a definitive 4xx rejection never deletes the colliding registration', async (t) => {
  const f = await managerFixture(t);
  const file = join(f.config.stateDir, 'slot-1.json');
  let jitCalls = 0;
  const manager = createManager(f.config, {
    ...f,
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.includes('/repos/owner/repo/actions/runners/generate-jitconfig')
      ) {
        jitCalls++;
        if (jitCalls === 1) {
          const { name } = JSON.parse(options.input);
          f.setRunner({ id: 77, name });
          throw Object.assign(new Error('gh failed (exit 1, HTTP 422)'), {
            status: 422,
          });
        }
      }
      if (
        program === 'gh' &&
        failList &&
        args.some((arg) => arg.includes('/actions/runners?'))
      ) {
        failList = false;
        throw Object.assign(new Error('unavailable'), { status: 503 });
      }
      return f.command(program, args, options);
    },
  });
  let failList = true;
  await assert.rejects(manager.cycle(1), { status: 503 });
  assert.deepEqual(
    f.runnerList().map((runner) => runner.id),
    [77],
  );
  assert.equal(JSON.parse(await readFile(file, 'utf8')).rejected, true);
  await manager.cycle(1);
  assert.equal(jitCalls, 2);
  assert.deepEqual(
    f.runnerList().map((runner) => runner.id),
    [77],
  );
  assert.ok(
    !f.calls.some(
      ({ args }) =>
        args.includes('DELETE') &&
        args.includes('/repos/owner/repo/actions/runners/77'),
    ),
  );
});

test('fresh 429 with an expired reset header still honors Retry-After', async (t) => {
  const f = await managerFixture(t);
  const advance = clock(t);
  const quota = {};
  const oldStarted = Promise.withResolvers();
  const releaseOld = Promise.withResolvers();
  let jitCalls = 0;
  const manager = createManager(
    { ...f.config, slots: 2 },
    {
      quota,
      async command(program, args, options) {
        if (
          program === 'gh' &&
          args.includes('/repos/owner/repo/actions/runners/generate-jitconfig')
        ) {
          jitCalls++;
          if (jitCalls === 1) {
            oldStarted.resolve();
            await releaseOld.promise;
            throw Object.assign(new Error('gh failed (exit 1, HTTP 429)'), {
              status: 429,
              reset: 999,
              retry: 60,
              limitMessage: true,
            });
          }
          return response(100, 1100, await f.command(program, args, options));
        }
        return f.command(program, args, options);
      },
    },
  );
  const first = manager.cycle(1);
  await oldStarted.promise;
  advance(1);
  await manager.cycle(2);
  advance(1);
  releaseOld.resolve();
  await assert.rejects(first, (error) => {
    assert.equal(error.status, 429);
    assert.equal(error.retryAt, 1_060_002);
    return true;
  });
  assert.equal(quota.until, 1_060_002);
});

test('remaining=0 without reset clears budget and honors known reset', async (t) => {
  const f = await managerFixture(t);
  clock(t);
  const quota = { left: 50, resetAt: 1_100_000 };
  let jitCalls = 0;
  const manager = createManager(f.config, {
    quota,
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.includes('/repos/owner/repo/actions/runners/generate-jitconfig')
      ) {
        jitCalls++;
        throw Object.assign(new Error('gh failed (exit 1, HTTP 403)'), {
          status: 403,
          remaining: 0,
          limitMessage: true,
        });
      }
      return f.command(program, args, options);
    },
  });
  await assert.rejects(manager.cycle(1), (error) => {
    assert.equal(error.status, 403);
    assert.equal(error.retryAt, 1_100_000);
    return true;
  });
  assert.equal(quota.left, 0);
  assert.equal(quota.resetAt, 1_100_000);
  assert.equal(quota.until, 1_100_000);
  await assert.rejects(manager.cycle(2), /budget paused/);
  assert.equal(jitCalls, 1);
});

test('runner pagination stops when manager lock ownership is lost', async (t) => {
  const f = await managerFixture(t);
  const lock = join(f.config.stateDir, 'manager.lock');
  const slot = join(f.config.stateDir, 'slot-1.json');
  const state = {
    name: 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
    runnerName: 'ecs-qwen-trial-01-abcdef12',
    runnerId: 1,
    uncertain: false,
  };
  await writeFile(slot, JSON.stringify(state));
  let page2 = false;
  const manager = createManager(f.config, {
    ...f,
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('/actions/runners?'))
      ) {
        if (args.at(-1).endsWith('&page=1')) {
          await writeFile(lock, '99999999:foreign\n');
          return 'HTTP/2 200 OK\nLink: <https://example.invalid?page=2>; rel="next"\n\n{"total_count":1,"runners":[{"id":1,"name":"ecs-qwen-trial-01-abcdef12"}]}';
        }
        page2 = true;
      }
      return f.command(program, args, options);
    },
  });
  await assert.rejects(
    manager.start({ cleanupOnly: true }),
    /Manager lock ownership lost/,
  );
  assert.equal(page2, false);
  assert.equal(JSON.parse(await readFile(slot, 'utf8')).name, state.name);
});

test('runner pagination stops after the shutdown deadline', async (t) => {
  const f = await managerFixture(t);
  let page2 = false;
  const manager = createManager(f.config, {
    ...f,
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('/actions/runners?'))
      ) {
        if (args.at(-1).endsWith('&page=1'))
          return 'HTTP/2 200 OK\nLink: <https://example.invalid?page=2>; rel="next"\n\n{"total_count":1,"runners":[{"id":1,"name":"slot1"}]}';
        page2 = true;
      }
      return f.command(program, args, options);
    },
  });
  manager.stop();
  await assert.rejects(
    manager.cleanup(1, {
      name: 'ecs-qwen-trial-01-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
      runnerName: 'slot1',
      runnerId: 1,
    }),
    /shutdown deadline elapsed/,
  );
  assert.equal(page2, false);
});

for (const staleStatus of [403, 429])
  test(`delayed previous-window ${staleStatus} does not extend new cooldown`, async (t) => {
    const f = await managerFixture(t);
    const advance = clock(t);
    const quota = {};
    const oldStarted = Promise.withResolvers();
    const releaseOld = Promise.withResolvers();
    let jitCalls = 0;
    const manager = createManager(
      { ...f.config, slots: 2 },
      {
        quota,
        async command(program, args, options) {
          if (
            program === 'gh' &&
            args.includes(
              '/repos/owner/repo/actions/runners/generate-jitconfig',
            )
          ) {
            jitCalls++;
            if (jitCalls === 1) {
              oldStarted.resolve();
              await releaseOld.promise;
              throw Object.assign(
                new Error(`gh failed (exit 1, HTTP ${staleStatus})`),
                {
                  status: staleStatus,
                  remaining: 0,
                  reset: 1005,
                  retry: 5,
                  limitMessage: true,
                },
              );
            }
            return response(100, 1100, await f.command(program, args, options));
          }
          return f.command(program, args, options);
        },
      },
    );
    const first = manager.cycle(1);
    await oldStarted.promise;
    advance(6000);
    await manager.cycle(2);
    releaseOld.resolve();
    await assert.rejects(first, (error) => error.status === staleStatus);
    assert.equal(jitCalls, 2);
    assert.equal(quota.left, 98);
    assert.equal(quota.resetAt, 1_100_000);
    assert.ok(!(quota.until > Date.now()));
    await assert.rejects(readFile(join(f.config.stateDir, 'slot-1.json')), {
      code: 'ENOENT',
    });
  });

for (const reset of [0, 900])
  test(`fresh 429 honors Retry-After with reset=${reset}`, async (t) => {
    const f = await managerFixture(t);
    const advance = clock(t);
    const quota = {};
    let jitCalls = 0;
    const manager = createManager(
      { ...f.config, slots: 2 },
      {
        quota,
        async command(program, args, options) {
          if (
            program === 'gh' &&
            args.includes(
              '/repos/owner/repo/actions/runners/generate-jitconfig',
            )
          ) {
            jitCalls++;
            if (jitCalls === 1)
              return response(
                100,
                1100,
                await f.command(program, args, options),
              );
            throw Object.assign(new Error('gh failed (exit 1, HTTP 429)'), {
              status: 429,
              reset,
              retry: 60,
              limitMessage: true,
            });
          }
          return f.command(program, args, options);
        },
      },
    );
    await manager.cycle(1);
    advance(1000);
    await assert.rejects(manager.cycle(1), (error) => {
      assert.equal(error.status, 429);
      const delay = error.retryAt - Date.now();
      assert.ok(delay > 59000 && delay <= 60000);
      return true;
    });
  });

test('delayed previous-window 429 without reset cannot extend new window', async (t) => {
  const f = await managerFixture(t);
  const advance = clock(t);
  const quota = {};
  const oldStarted = Promise.withResolvers();
  const releaseOld = Promise.withResolvers();
  let jitCalls = 0;
  const manager = createManager(
    { ...f.config, slots: 2 },
    {
      quota,
      async command(program, args, options) {
        if (
          program === 'gh' &&
          args.includes('/repos/owner/repo/actions/runners/generate-jitconfig')
        ) {
          jitCalls++;
          if (jitCalls === 1 || jitCalls === 3)
            return response(
              100,
              jitCalls === 1 ? 1100 : 1200,
              await f.command(program, args, options),
            );
          oldStarted.resolve();
          await releaseOld.promise;
          throw Object.assign(new Error('gh failed (exit 1, HTTP 429)'), {
            status: 429,
            retry: 60,
            limitMessage: true,
          });
        }
        return f.command(program, args, options);
      },
    },
  );
  await manager.cycle(2);
  const first = manager.cycle(1);
  await oldStarted.promise;
  advance(100001);
  await manager.cycle(2);
  releaseOld.resolve();
  await assert.rejects(first, (error) => error.status === 429);
  assert.equal(quota.generation, 1);
  assert.equal(quota.resetAt, 1_200_000);
  assert.ok(!(quota.until > Date.now()));
  assert.ok(quota.left > 4);
});

for (const [slots, left, blocked] of [
  [1, 3, false],
  [2, 2, true],
  [2, 4, true],
  [2, 5, false],
])
  test(`cleanup reserve (slots=${slots}, remaining=${left})`, async (t) => {
    const f = await managerFixture(t);
    clock(t);
    const quota = {};
    const manager = createManager(
      { ...f.config, slots },
      {
        quota,
        async command(program, args, options) {
          const result = await f.command(program, args, options);
          return args.includes('POST')
            ? response(left + 2, 1100, result)
            : result;
        },
      },
    );
    await manager.cycle(1);
    assert.equal(quota.left, left);
    if (blocked) {
      await assert.rejects(manager.cycle(slots), /budget paused/);
      assert.equal(f.calls.filter((c) => c.program === 'gh').length, 3);
    } else {
      await manager.cycle(slots);
      assert.equal(quota.left, left - 3);
    }
    assert.deepEqual(f.runnerList(), []);
  });

test('rejects malformed, duplicate and incomplete scans without deleting', async (t) => {
  const f = await managerFixture(t);
  let mode = 0;
  let deletes = 0;
  let pages = 0;
  const state = {
    name: 'ecs-qwen-trial-01-stable',
    runnerName: 'slot1',
    runnerId: 1,
  };
  const manager = createManager(
    { ...f.config, slots: 2 },
    {
      async command(program, args, options) {
        if (program === 'gh') {
          if (args.includes('DELETE')) {
            deletes++;
            return '';
          }
          if (args.some((arg) => arg.includes('/actions/runners?'))) {
            const page = Number(/[?&]page=(\d+)/.exec(args.at(-1))?.[1] ?? 1);
            if (mode === 0)
              return 'HTTP/2 200 OK\n\n{"runners":[{"id":1,"name":"slot1"}]}';
            if (mode === 1) {
              if (page === 1)
                return 'HTTP/2 200 OK\nLink: <https://example.invalid?page=2>; rel="next"\n\n{"total_count":2,"runners":[{"id":1,"name":"slot1"}]}';
              return 'HTTP/2 200 OK\n\n{"total_count":2,"runners":[{"id":1,"name":"slot1"}]}';
            }
            if (mode === 2)
              return 'HTTP/2 200 OK\n\n{"total_count":2,"runners":[{"id":1,"name":"slot1"}]}';
            if (mode === 3) {
              if (page === 1)
                return 'HTTP/2 200 OK\nLink: <https://example.invalid?page=2>; rel="next"\n\n{"total_count":3,"runners":[{"id":1,"name":"slot1"}]}';
              return 'HTTP/2 200 OK\n\n{"total_count":2,"runners":[{"id":2,"name":"slot2"}]}';
            }
            pages++;
            return `HTTP/2 200 OK\nLink: <https://example.invalid?page=${page + 1}>; rel="next"\n\n{"total_count":1001,"runners":[{"id":${page},"name":"slot${page}"}]}`;
          }
        }
        return f.command(program, args, options);
      },
    },
  );
  for (const [index, pattern] of [
    [0, /Invalid GitHub runner list/],
    [1, /Invalid GitHub runner list/],
    [2, /Incomplete GitHub runner list/],
    [3, /Invalid GitHub runner list/],
    [4, /Invalid GitHub runner list/],
  ]) {
    mode = index;
    await assert.rejects(manager.cleanup(1, state), pattern);
  }
  assert.equal(pages, 1000);
  assert.equal(deletes, 0);
});

test('a 422 with a rate-limit marker backs off before retrying JIT', async (t) => {
  const f = await managerFixture(t);
  const advance = clock(t);
  t.mock.method(Math, 'random', () => 0);
  let elapsed = 0;
  const attempts = [];
  const manager = createManager(f.config, {
    async command(program, args, options) {
      if (args.includes('POST')) {
        attempts.push(elapsed);
        if (attempts.length === 2) manager.stop();
        throw Object.assign(new Error('rejected'), {
          status: 422,
          limitMessage: true,
        });
      }
      return f.command(program, args, options);
    },
    async sleep(ms) {
      elapsed += ms;
      advance(ms);
      if (elapsed > 30000) manager.stop();
    },
  });
  await manager.start();
  assert.deepEqual(attempts, [0, 15000]);
});

for (const status of [403, 422])
  test(`ordinary JIT ${status} rejection uses the ordinary backoff ladder`, async (t) => {
    const f = await managerFixture(t);
    t.mock.method(Math, 'random', () => 0);
    let elapsed = 0;
    const attempts = [];
    const manager = createManager(f.config, {
      async command(program, args, options) {
        if (args.includes('POST')) {
          attempts.push(elapsed);
          if (attempts.length === 2) manager.stop();
          throw Object.assign(new Error('rejected'), { status });
        }
        return f.command(program, args, options);
      },
      async sleep(ms) {
        elapsed += ms;
        if (elapsed > 30000) manager.stop();
      },
    });
    await manager.start();
    assert.deepEqual(attempts, [0, 5000]);
  });

test('implausible rate-limit headers fall back to bounded backoff', async (t) => {
  const f = await managerFixture(t);
  clock(t);
  t.mock.method(Math, 'random', () => 0);
  const quota = {};
  const manager = createManager(f.config, {
    quota,
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.includes('/repos/owner/repo/actions/runners/generate-jitconfig')
      )
        throw Object.assign(new Error('gh failed (exit 1, HTTP 429)'), {
          status: 429,
          remaining: 0,
          reset: 999999999999,
          retry: 999999999999,
          limitMessage: true,
        });
      return f.command(program, args, options);
    },
  });
  const started = Date.now();
  await assert.rejects(manager.cycle(1), (error) => error.status === 429);
  assert.equal(quota.left, 0);
  assert.equal(quota.resetAt, started + 30000);
  assert.equal(quota.until, started + 15000);
});

test('numeric Retry-After becomes a bounded wait', async (t) => {
  const f = await managerFixture(t);
  clock(t);
  await writeFile(
    join(f.config.stateDir, 'gh'),
    `#!/bin/sh
printf 'HTTP/2.0 429 Too Many Requests\\r\\nRetry-After: 60\\r\\n\\r\\n{}'
exit 1
`,
    { mode: 0o755 },
  );
  let first = true;
  const manager = createManager(f.config, {
    async command(program, args, options) {
      if (program === 'gh' && first) {
        first = false;
        return command('gh', args, { env: { PATH: f.config.stateDir } });
      }
      return f.command(program, args, options);
    },
  });
  await assert.rejects(manager.cycle(1), (error) => {
    assert.equal(error.status, 429);
    assert.equal(error.retryAt, 1_060_000);
    return true;
  });
});

for (const [status, expectedUntil, expectedError] of [
  [201, undefined, null],
  [302, 1_030_000, /budget paused/],
])
  test(`Retry-After handling for HTTP ${status}`, async (t) => {
    const f = await managerFixture(t);
    clock(t);
    const quota = {};
    const manager = createManager(f.config, {
      ...f,
      quota,
      async command(program, args, options) {
        if (
          program === 'gh' &&
          args.some((arg) => arg.includes('generate-jitconfig'))
        ) {
          const result = await f.command(program, args, options);
          return `HTTP/2 ${status} Response\nRetry-After: 30\nX-RateLimit-Remaining: 50\n\n${result}`;
        }
        return f.command(program, args, options);
      },
    });
    if (expectedError) await assert.rejects(manager.cycle(1), expectedError);
    else await manager.cycle(1);
    assert.equal(quota.until, expectedUntil);
  });

test('HTTP-date Retry-After becomes a bounded wait', async (t) => {
  const f = await managerFixture(t);
  const date = new Date(Date.now() + 60000).toUTCString();
  await writeFile(
    join(f.config.stateDir, 'gh'),
    `#!/bin/sh
printf 'HTTP/2.0 429 Too Many Requests\\r\\nRetry-After: ${date}\\r\\n\\r\\n{}'
exit 1
`,
    { mode: 0o755 },
  );
  let first = true;
  const manager = createManager(f.config, {
    async command(program, args, options) {
      if (program === 'gh' && first) {
        first = false;
        return command('gh', args, { env: { PATH: f.config.stateDir } });
      }
      return f.command(program, args, options);
    },
  });
  const started = Date.now();
  await assert.rejects(manager.cycle(1), (error) => {
    assert.equal(error.status, 429);
    assert.ok(error.retryAt > started + 50000);
    assert.ok(error.retryAt <= started + 61000);
    return true;
  });
});

for (const [label, message] of [
  ['secondary-rate-limit', 'You have exceeded a secondary rate limit.'],
  [
    'abuse-detection',
    'You have triggered an abuse detection mechanism. Please wait a few minutes before you try again.',
  ],
])
  test(`a 403 ${label} body marker pauses on the rate-limit ladder`, async (t) => {
    const f = await managerFixture(t);
    const advance = clock(t);
    t.mock.method(Math, 'random', () => 0);
    await writeFile(
      join(f.config.stateDir, 'gh'),
      `#!/bin/sh
printf 'HTTP/2.0 403 Forbidden\\r\\nX-RateLimit-Remaining: 90\\r\\n\\r\\n${JSON.stringify({ message })}'
exit 1
`,
      { mode: 0o755 },
    );
    let calls = 0;
    let elapsed = 0;
    const attempts = [];
    const manager = createManager(f.config, {
      async command(program, args, options) {
        if (program === 'gh') {
          calls++;
          attempts.push(elapsed);
          if (calls === 2) manager.stop();
          return command('gh', args, { env: { PATH: f.config.stateDir } });
        }
        return f.command(program, args, options);
      },
      async sleep(ms) {
        elapsed += ms;
        advance(ms);
        if (elapsed > 30000) manager.stop();
      },
    });
    await manager.start();
    assert.deepEqual(attempts, [0, 15000]);
  });

test('a 90-minute reset is honored until that deadline', async (t) => {
  const f = await managerFixture(t);
  const advance = clock(t);
  t.mock.method(Math, 'random', () => 0);
  let calls = 0;
  let elapsed = 0;
  const attempts = [];
  const manager = createManager(f.config, {
    async command(program, args, options) {
      if (args.includes('POST')) {
        calls++;
        attempts.push(elapsed);
        if (calls === 2) manager.stop();
        throw Object.assign(new Error('rate limited'), {
          status: 403,
          remaining: 0,
          reset: 6400,
          limitMessage: true,
        });
      }
      return f.command(program, args, options);
    },
    async sleep(ms) {
      elapsed += ms;
      advance(ms);
      if (elapsed > 6_500_000) manager.stop();
    },
  });
  await manager.start();
  assert.deepEqual(attempts, [0, 5_400_000]);
});

test('a retry-after above two hours falls back to bounded backoff', async (t) => {
  const f = await managerFixture(t);
  clock(t);
  t.mock.method(Math, 'random', () => 0);
  const quota = {};
  const manager = createManager(f.config, {
    quota,
    async command(program, args, options) {
      if (args.includes('POST'))
        throw Object.assign(new Error('rate limited'), {
          status: 429,
          remaining: 0,
          retry: 7201,
        });
      return f.command(program, args, options);
    },
  });
  const started = Date.now();
  await assert.rejects(manager.cycle(1), (error) => {
    assert.equal(error.status, 429);
    assert.equal(error.retryAt, started + 15000);
    return true;
  });
  assert.equal(quota.left, 0);
  assert.equal(quota.resetAt, started + 30000);
  assert.equal(quota.until, started + 15000);
});

test('parallel cleanups share only in-flight pages and discard a failed scan', async (t) => {
  const f = await managerFixture(t);
  let scans = 0;
  let deletes = 0;
  const pageEntered = Promise.withResolvers();
  const releasePage = Promise.withResolvers();
  const manager = createManager(
    { ...f.config, slots: 2 },
    {
      async command(program, args, options) {
        if (args.includes('DELETE')) deletes++;
        else if (program === 'gh') {
          if (args.at(-1).endsWith('&page=2')) throw new Error('page failed');
          if (++scans === 1) {
            pageEntered.resolve();
            await releasePage.promise;
            return 'HTTP/2 200 OK\nLink: <ignored>; rel="next"\n\n{"runners":[{"id":1,"name":"slot1"}],"total_count":1}';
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
  const first = clean(1);
  await pageEntered.promise;
  const second = clean(2);
  await new Promise((resolve) => setTimeout(resolve, 100));
  releasePage.resolve();
  const both = await Promise.allSettled([first, second]);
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
