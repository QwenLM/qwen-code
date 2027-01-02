/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { managerFixture } from './manager-test-fixture.mjs';
import { createManager } from './manager.mjs';

function clock(t) {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  return (ms) => t.mock.timers.tick(ms);
}

const yieldingSleep = () => new Promise((resolve) => setImmediate(resolve));

function response(remaining, reset, body) {
  return `HTTP/2 200 OK\nX-RateLimit-Remaining: ${remaining}\nX-RateLimit-Reset: ${reset}\n\n${body}`;
}

test('an orphan rejected marker above configured capacity does not block start', async (t) => {
  const f = await managerFixture(t);
  const name = 'ecs-qwen-trial-3-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
  const digest = hash('sha256', name).slice(0, 16);
  const marker = join(f.config.stateDir, `slot-3.${digest}.rejected.json`);
  await writeFile(marker, JSON.stringify({ name, rejected: true }));
  let manager;
  manager = createManager(
    { ...f.config, slots: 2 },
    {
      ...f,
      sleep: async () => {
        manager.stop();
      },
      async command(program, args, options) {
        if (args[0] === 'start') manager.stop();
        return f.command(program, args, options);
      },
    },
  );
  await manager.start();
  assert.ok(
    f.calls.some(
      (call) =>
        call.program === 'gh' &&
        call.args.some((arg) => arg.includes('generate-jitconfig')),
    ),
  );
});

test('normal start retires a marker-only slot above reduced capacity', async (t) => {
  const f = await managerFixture(t);
  const { createHash } = await import('node:crypto');
  const markerName = 'ecs-qwen-trial-3-cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const markerRunner = 'ecs-qwen-trial-03-cccccccc';
  const digest = createHash('sha256')
    .update(markerName)
    .digest('hex')
    .slice(0, 16);
  const marker = join(f.config.stateDir, `slot-3.${digest}.rejected.json`);
  await writeFile(
    marker,
    JSON.stringify({
      name: markerName,
      runnerName: markerRunner,
      runnerId: 3,
      rejected: true,
    }),
  );
  f.setRunner({ id: 3, name: markerRunner, status: 'offline' });
  let manager;
  manager = createManager(f.config, {
    ...f,
    sleep: async () => {
      manager.stop();
    },
  });
  const running = manager.start();
  const deadline = performance.now() + 5000;
  for (;;) {
    try {
      await readFile(marker);
    } catch (error) {
      if (error.code === 'ENOENT') break;
      throw error;
    }
    if (performance.now() > deadline)
      throw new Error('overflow rejected marker was not retired');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  manager.stop();
  await running;
  assert.equal(
    f.runnerList().some((runner) => runner.id === 3),
    false,
  );
});

test('overflow marker settlement persists without creating a slot state', async (t) => {
  const f = await managerFixture(t);
  const advance = clock(t);
  const { createHash } = await import('node:crypto');
  const markerName = 'ecs-qwen-trial-3-dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const markerRunner = 'ecs-qwen-trial-03-dddddddd';
  const digest = createHash('sha256')
    .update(markerName)
    .digest('hex')
    .slice(0, 16);
  const marker = join(f.config.stateDir, `slot-3.${digest}.rejected.json`);
  await writeFile(
    marker,
    JSON.stringify({
      name: markerName,
      runnerName: markerRunner,
      runnerId: 3,
      rejected: true,
    }),
  );
  f.setRunner({ id: 3, name: markerRunner, status: 'online', busy: true });
  f.setFailDelete(true, 422);
  const manager = createManager(f.config, f);
  await assert.rejects(manager.cleanup(3, null, true), (error) => {
    assert.equal(error.pending, true);
    return true;
  });
  assert.equal(
    (await readdir(f.config.stateDir)).includes('slot-3.json'),
    false,
  );
  assert.equal(JSON.parse(await readFile(marker, 'utf8')).deferred.attempts, 1);
  advance(10_000);
  f.setFailDelete(false);
  f.setRunner({ id: 3, name: markerRunner, status: 'offline' });
  let next;
  next = createManager(f.config, {
    ...f,
    sleep: async () => {
      next.stop();
    },
  });
  const running = next.start();
  const deadline = performance.now() + 5000;
  for (;;) {
    try {
      await readFile(marker);
    } catch (error) {
      if (error.code === 'ENOENT') break;
      throw error;
    }
    if (performance.now() > deadline)
      throw new Error('overflow rejected marker was not retired');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  next.stop();
  await running;
  assert.equal(
    (await readdir(f.config.stateDir)).includes('slot-3.json'),
    false,
  );
  assert.equal(
    f.runnerList().some((runner) => runner.id === 3),
    false,
  );
});

test('normal start retries a pending overflow marker cleanup in-process', async (t) => {
  const f = await managerFixture(t);
  const advance = clock(t);
  const { createHash } = await import('node:crypto');
  const markerName = 'ecs-qwen-trial-3-eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const markerRunner = 'ecs-qwen-trial-03-eeeeeeee';
  const digest = createHash('sha256')
    .update(markerName)
    .digest('hex')
    .slice(0, 16);
  const marker = join(f.config.stateDir, `slot-3.${digest}.rejected.json`);
  await writeFile(
    marker,
    JSON.stringify({
      name: markerName,
      runnerName: markerRunner,
      runnerId: 3,
      rejected: true,
    }),
  );
  f.setRunner({ id: 3, name: markerRunner, status: 'online', busy: true });
  f.setFailDelete(true, 422);
  let seen = 0;
  let manager;
  manager = createManager(f.config, {
    ...f,
    sleep: async (ms) => {
      advance(ms);
      try {
        seen =
          JSON.parse(await readFile(marker, 'utf8')).deferred?.attempts ?? 0;
      } catch (error) {
        if (error.code === 'ENOENT') seen = 2;
      }
      if (seen >= 2) manager.stop();
    },
  });
  await manager.start();
  assert.ok(seen >= 2);
  assert.equal(
    JSON.parse(await readFile(marker, 'utf8')).deferred.attempts,
    seen,
  );
});

test('overflow cleanup backoff does not pollute configured slotUsage', async (t) => {
  const f = await managerFixture(t);
  const { createHash } = await import('node:crypto');
  const markerName = 'ecs-qwen-trial-2-ffffffff-ffff-4fff-8fff-ffffffffffff';
  const markerRunner = 'ecs-qwen-trial-02-ffffffff';
  const digest = createHash('sha256')
    .update(markerName)
    .digest('hex')
    .slice(0, 16);
  const marker = join(f.config.stateDir, `slot-2.${digest}.rejected.json`);
  await writeFile(
    marker,
    JSON.stringify({
      name: markerName,
      runnerName: markerRunner,
      runnerId: 2,
      rejected: true,
    }),
  );
  f.setRunner({ id: 2, name: markerRunner, status: 'offline' });
  f.setFailDelete(true, 500);
  const logs = [];
  t.mock.method(console, 'log', (...args) => logs.push(args.join(' ')));
  let sample;
  let manager;
  manager = createManager(f.config, {
    ...f,
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('generate-jitconfig'))
      )
        throw Object.assign(new Error('gh failed (exit 1, HTTP 500)'), {
          status: 500,
        });
      return f.command(program, args, options);
    },
    sleep: async () => {
      if (
        !sample &&
        logs.some((line) => line.includes('slot 1:')) &&
        logs.some((line) => line.includes('slot 2:'))
      ) {
        sample = manager.slotUsage();
        manager.stop();
      }
      await new Promise((resolve) => setImmediate(resolve));
    },
  });
  await manager.start();
  assert.ok(sample);
  assert.equal(sample.failed, 1);
  assert.equal(sample.unknown, 0);
  assert.equal(sample.busy + sample.idle + sample.failed + sample.unknown, 1);
});

for (const quotaSlot of [1, 2])
  test(`resource-anchored quota error and real cleanup error both surface (quota slot ${quotaSlot})`, async (t) => {
    const f = await managerFixture(t);
    const realSlot = quotaSlot === 1 ? 2 : 1;
    const name = `ecs-qwen-trial-${quotaSlot}-44444444-4444-4444-8444-444444444444`;
    await writeFile(
      join(f.config.stateDir, `slot-${quotaSlot}.json`),
      JSON.stringify({ name, uncertain: true }),
    );
    await writeFile(
      join(f.config.stateDir, `slot-${realSlot}.json`),
      JSON.stringify({
        name: `ecs-qwen-trial-${realSlot}-55555555-5555-4555-8555-555555555555`,
        runnerName: `ecs-qwen-trial-0${realSlot}-55555555`,
        runnerId: 2,
        uncertain: false,
      }),
    );
    f.setRunner({ id: 1, name, status: 'offline' });
    f.addOrphanContainer({
      'qwen.pool': 'trial',
      'qwen.slot': String(quotaSlot),
      'qwen.instance': name,
    });
    f.addForeignNetwork({
      'qwen.pool': 'trial',
      'qwen.slot': String(quotaSlot),
      'qwen.instance': name,
    });
    f.setFailDelete(true, 429);
    f.setFailRemove(true);
    const manager = createManager(
      { ...f.config, slots: 2 },
      {
        ...f,
        async command(program, args, options) {
          if (
            program === 'docker' &&
            args[0] === 'ps' &&
            args.includes(`label=qwen.slot=${realSlot}`)
          )
            throw new Error('real cleanup failure');
          return f.command(program, args, options);
        },
      },
    );
    await assert.rejects(manager.start({ cleanupOnly: true }), (error) => {
      assert.equal(error.message, 'real cleanup failure');
      assert.ok(error.retryAt > Date.now());
      assert.equal(error.quotaPaused, true);
      return true;
    });
  });

test('rejecting sleep clears the failed slot observation', async (t) => {
  const f = await managerFixture(t);
  const manager = createManager(f.config, {
    ...f,
    async sleep() {
      throw new Error('sleep failed');
    },
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('generate-jitconfig'))
      )
        throw Object.assign(new Error('denied'), { status: 403 });
      return f.command(program, args, options);
    },
  });
  await assert.rejects(manager.start(), /sleep failed/);
  const usage = manager.slotUsage();
  assert.equal(usage.failed, 0);
  assert.equal(usage.unknown, 1);
});

test('discarding a preflight preserves a successor slot record', async (t) => {
  const f = await managerFixture(t);
  const slot = join(f.config.stateDir, 'slot-1.json');
  const successor = {
    name: 'ecs-qwen-trial-1-bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
    runnerName: 'ecs-qwen-trial-01-bbbbbbbb',
    runnerId: 2,
    uncertain: false,
  };
  const manager = createManager(f.config, {
    ...f,
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('generate-jitconfig'))
      ) {
        await writeFile(slot, JSON.stringify(successor));
        throw Object.assign(new Error('gh failed (exit 1, HTTP 403)'), {
          status: 403,
        });
      }
      return f.command(program, args, options);
    },
  });
  await assert.rejects(manager.cycle(1), /HTTP 403/);
  assert.deepEqual(JSON.parse(await readFile(slot, 'utf8')), successor);
});

test('failed preflight removal falls back to marking the record rejected', async (t) => {
  const f = await managerFixture(t);
  const slot = join(f.config.stateDir, 'slot-1.json');
  const manager = createManager(f.config, {
    ...f,
    async rm() {
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    },
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('generate-jitconfig'))
      )
        throw Object.assign(new Error('gh failed (exit 1, HTTP 403)'), {
          status: 403,
        });
      return f.command(program, args, options);
    },
  });
  await assert.rejects(manager.cycle(1), /HTTP 403/);
  const saved = JSON.parse(await readFile(slot, 'utf8'));
  assert.equal(saved.rejected, true);
  assert.equal(saved.uncertain, true);
});

test('resource-anchored quota error does not mark an ownership loss as paused', async (t) => {
  const f = await managerFixture(t);
  const name = 'ecs-qwen-trial-1-66666666-6666-4666-8666-666666666666';
  const lock = join(f.config.stateDir, 'manager.lock');
  await writeFile(
    join(f.config.stateDir, 'slot-1.json'),
    JSON.stringify({ name, uncertain: true }),
  );
  f.setRunner({ id: 1, name, status: 'offline' });
  f.addOrphanContainer({
    'qwen.pool': 'trial',
    'qwen.slot': '1',
    'qwen.instance': name,
  });
  f.setFailDelete(true, 429);
  const manager = createManager(f.config, {
    ...f,
    async command(program, args, options) {
      if (program === 'docker' && args[0] === 'network' && args[1] === 'create')
        await writeFile(lock, '99999999:foreign\n');
      return f.command(program, args, options);
    },
  });
  await assert.rejects(manager.start({ cleanupOnly: true }), (error) => {
    assert.equal(error.ownershipLost, true);
    assert.equal(error.retryAt, undefined);
    assert.equal(error.quotaPaused, undefined);
    return true;
  });
});

test('a rejected JIT keeps its rate-limit marker when cleanup fails', async (t) => {
  const f = await managerFixture(t);
  clock(t);
  t.mock.method(Math, 'random', () => 0);
  let listCalls = 0;
  const manager = createManager(f.config, {
    ...f,
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('generate-jitconfig'))
      )
        throw Object.assign(new Error('rejected'), {
          status: 422,
          limitMessage: true,
        });
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('/actions/runners?'))
      ) {
        listCalls++;
        throw Object.assign(new Error('gh failed (exit 1)'), { status: 500 });
      }
      return f.command(program, args, options);
    },
  });
  await assert.rejects(manager.cycle(1), (error) => {
    assert.equal(error.cause?.status, 422);
    assert.equal(error.cause?.limitMessage, true);
    assert.equal(error.retryAt, 1_015_000);
    return true;
  });
  assert.equal(listCalls, 0);
});

test('a fresh response after a window expires records a new budget window', async (t) => {
  const f = await managerFixture(t);
  const advance = clock(t);
  const quota = {};
  let posts = 0;
  const manager = createManager(f.config, {
    ...f,
    quota,
    sleep: yieldingSleep,
    async command(program, args, options) {
      const result = await f.command(program, args, options);
      if (args.includes('POST')) {
        posts++;
        return response(
          posts === 1 ? 2 : 500,
          Date.now() / 1000 + (posts === 1 ? 100 : 3600),
          result,
        );
      }
      return result;
    },
  });
  await manager.cycle(1);
  assert.deepEqual(f.runnerList(), []);
  advance(100_000);
  await manager.cycle(1);
  assert.equal(posts, 2);
  assert.equal(quota.left, 498);
  assert.equal(quota.resetSynthetic, false);
  assert.equal(quota.resetAt, 4_700_000);
});

for (const status of [408, 500])
  test(`ownership loss during ambiguous JIT (${status}) fails closed without a marker`, async (t) => {
    const f = await managerFixture(t);
    const lock = join(f.config.stateDir, 'manager.lock');
    const slot = join(f.config.stateDir, 'slot-1.json');
    const manager = createManager(f.config, {
      ...f,
      async command(program, args, options) {
        if (
          program === 'gh' &&
          args.some((arg) => arg.includes('generate-jitconfig'))
        ) {
          await writeFile(lock, '99999999:foreign\n');
          throw Object.assign(new Error(`gh failed (exit 1, HTTP ${status})`), {
            status,
          });
        }
        return f.command(program, args, options);
      },
    });
    await assert.rejects(manager.start(), /Manager lock ownership lost/);
    const pending = JSON.parse(await readFile(slot, 'utf8'));
    assert.equal(pending.uncertain, true);
    assert.equal(pending.rejected, undefined);
    assert.deepEqual(
      (await readdir(f.config.stateDir)).filter((name) =>
        name.endsWith('.rejected.json'),
      ),
      [],
    );
    await rm(lock);
    await assert.rejects(
      createManager(f.config, f).start({ cleanupOnly: true }),
      /JIT response was lost/,
    );
  });

test('fixture does not record a phantom runner on rejected JIT', async (t) => {
  const f = await managerFixture(t);
  f.setJitStatus(422);
  await assert.rejects(
    f.command(
      'gh',
      [
        'api',
        '-X',
        'POST',
        '/repos/owner/repo/actions/runners/generate-jitconfig',
      ],
      { input: JSON.stringify({ name: 'ecs-qwen-trial-01-aaaaaaaa' }) },
    ),
  );
  assert.deepEqual(f.runnerList(), []);
  const manager = createManager(f.config, f);
  await assert.rejects(manager.cycle(1));
  assert.deepEqual(f.runnerList(), []);
});

test('a rejected JIT cleanup shutdown deadline is not swallowed', async (t) => {
  const f = await managerFixture(t);
  const advance = clock(t);
  let pages = 0;
  const manager = createManager(f.config, {
    ...f,
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('generate-jitconfig'))
      )
        throw Object.assign(new Error('rejected'), { status: 422 });
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('/actions/runners?'))
      ) {
        const page = Number(/[?&]page=(\d+)/.exec(args.at(-1))?.[1] ?? 1);
        pages = Math.max(pages, page);
        if (page === 1) {
          manager.stop();
          advance(1);
          return 'HTTP/2 200 OK\nLink: <https://example.invalid?page=2>; rel="next"\n\n{"total_count":2,"runners":[{"id":1,"name":"slot1"}]}';
        }
        return 'HTTP/2 200 OK\n\n{"total_count":2,"runners":[{"id":2,"name":"slot2"}]}';
      }
      return f.command(program, args, options);
    },
  });
  await assert.rejects(manager.start(), /shutdown deadline elapsed/);
  assert.equal(pages, 1);
});

for (const anchorSlot of [1, 2])
  test(`pure quota pause does not hide a resource-anchored cleanup failure (anchor slot ${anchorSlot})`, async (t) => {
    const f = await managerFixture(t);
    const pauseSlot = anchorSlot === 1 ? 2 : 1;
    const name = `ecs-qwen-trial-${anchorSlot}-77777777-7777-4777-8777-777777777777`;
    await writeFile(
      join(f.config.stateDir, `slot-${anchorSlot}.json`),
      JSON.stringify({ name, uncertain: true }),
    );
    await writeFile(
      join(f.config.stateDir, `slot-${pauseSlot}.json`),
      JSON.stringify({
        name: `ecs-qwen-trial-${pauseSlot}-88888888-8888-4888-8888-888888888888`,
        runnerName: `ecs-qwen-trial-0${pauseSlot}-88888888`,
        runnerId: 2,
        uncertain: false,
      }),
    );
    f.setRunner({ id: 1, name, status: 'offline' });
    f.addOrphanContainer({
      'qwen.pool': 'trial',
      'qwen.slot': String(anchorSlot),
      'qwen.instance': name,
    });
    f.addForeignNetwork({
      'qwen.pool': 'trial',
      'qwen.slot': String(anchorSlot),
      'qwen.instance': name,
    });
    f.setFailDelete(true, 429);
    f.setFailRemove(true);
    const manager = createManager(
      { ...f.config, slots: 2 },
      {
        ...f,
        async command(program, args, options) {
          if (
            program === 'docker' &&
            args[0] === 'ps' &&
            args.includes(`label=qwen.slot=${pauseSlot}`)
          )
            throw Object.assign(new Error('GitHub budget paused'), {
              retryAt: 1_060_000,
            });
          return f.command(program, args, options);
        },
      },
    );
    await assert.rejects(manager.start({ cleanupOnly: true }), (error) => {
      assert.equal(error.message, 'docker unavailable');
      assert.ok(error.retryAt > Date.now());
      assert.equal(error.quotaPaused, true);
      return true;
    });
  });

test('cross-window rate-limited JIT keeps a rejected anchor without immediate list', async (t) => {
  const f = await managerFixture(t);
  const advance = clock(t);
  const quota = { left: 5, resetAt: 1_005_000, resetSynthetic: false };
  const slot = join(f.config.stateDir, 'slot-1.json');
  let lists = 0;
  const manager = createManager(f.config, {
    ...f,
    quota,
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('generate-jitconfig'))
      ) {
        advance(6000);
        throw Object.assign(new Error('gh failed (exit 1, HTTP 503)'), {
          status: 503,
          remaining: 0,
          retry: 60,
          reset: 1005,
        });
      }
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('/actions/runners?'))
      )
        lists++;
      return f.command(program, args, options);
    },
  });
  await assert.rejects(
    manager.cycle(1),
    (error) => error.status === 503 && error.message.includes('HTTP 503'),
  );
  assert.equal(lists, 0);
  assert.ok(quota.generation >= 1);
  const saved = JSON.parse(await readFile(slot, 'utf8'));
  assert.equal(saved.rejected, true);
  assert.equal(saved.uncertain, true);
});

test('a 403 Retry-After zero pauses the shared budget', async (t) => {
  const f = await managerFixture(t);
  clock(t);
  t.mock.method(Math, 'random', () => 0);
  const quota = {};
  const manager = createManager(f.config, {
    ...f,
    quota,
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('generate-jitconfig'))
      )
        throw Object.assign(new Error('rate limited'), {
          status: 403,
          remaining: 100,
          retry: 0,
        });
      return f.command(program, args, options);
    },
  });
  await assert.rejects(
    manager.cycle(1),
    (error) => error.retryAt === 1_015_000,
  );
  assert.equal(quota.until, 1_015_000);
  await assert.rejects(manager.cycle(1), (error) => {
    assert.equal(error.retryAt, 1_015_000);
    return true;
  });
});

test('a 403 Retry-After zero health probe defers without a watchdog alert', async (t) => {
  const f = await managerFixture(t);
  const advance = clock(t);
  t.mock.method(Math, 'random', () => 0);
  const logs = [];
  t.mock.method(console, 'log', (message) => logs.push(String(message)));
  let healthCalls = 0;
  let manager;
  manager = createManager(
    { ...f.config, ttlSeconds: 0.1 },
    {
      ...f,
      async command(program, args, options) {
        if (
          program === 'gh' &&
          /\/actions\/runners\/\d+$/.test(
            args.find((arg) => arg.startsWith('/')) ?? '',
          )
        ) {
          healthCalls++;
          throw Object.assign(new Error('gh failed (exit 1, HTTP 403)'), {
            status: 403,
            remaining: 100,
            retry: 0,
          });
        }
        return f.command(program, args, options);
      },
      async sleep(ms) {
        advance(ms);
        if (Date.now() >= 1_020_000) manager.stop();
      },
    },
  );
  await manager.start();
  assert.ok(healthCalls >= 2);
  assert.ok(!logs.some((line) => line.includes('runner health unconfirmed')));
});

test('JIT cleanup rewrap preserves 403 Retry-After zero metadata', async (t) => {
  const f = await managerFixture(t);
  const advance = clock(t);
  t.mock.method(Math, 'random', () => 0);
  const logs = [];
  t.mock.method(console, 'log', (message) => logs.push(String(message)));
  let manager;
  manager = createManager(f.config, {
    ...f,
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('generate-jitconfig'))
      )
        throw Object.assign(new Error('rejected'), {
          status: 422,
          remaining: 100,
        });
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('/actions/runners?'))
      ) {
        advance(5000);
        throw Object.assign(new Error('gh failed (exit 1, HTTP 403)'), {
          status: 403,
          remaining: 100,
          reset: 1005,
          retry: 0,
        });
      }
      return f.command(program, args, options);
    },
    async sleep(ms) {
      advance(ms);
      manager.stop();
    },
  });
  await manager.start();
  assert.match(logs.join(' '), /retrying in 15s/);
});

test('an exit-zero HTTP 302 JIT response retains a rejected anchor and recovers', async (t) => {
  const f = await managerFixture(t);
  const advance = clock(t);
  const slot = join(f.config.stateDir, 'slot-1.json');
  const manager = createManager(f.config, {
    ...f,
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('generate-jitconfig'))
      )
        return 'HTTP/2 302 Found\nRetry-After: 30\nX-RateLimit-Remaining: 50\n\n{"message":"Moved Permanently"}';
      return f.command(program, args, options);
    },
  });
  await assert.rejects(manager.cycle(1), /budget paused/);
  const saved = JSON.parse(await readFile(slot, 'utf8'));
  assert.equal(saved.rejected, true);
  assert.equal(saved.uncertain, true);
  advance(30_000);
  await manager.start({ cleanupOnly: true });
  assert.deepEqual(
    (await readdir(f.config.stateDir)).filter(
      (name) => name.startsWith('slot-') || name.endsWith('.rejected.json'),
    ),
    [],
  );
});

for (const status of [422, 500])
  test(`cleanup preserves a successor slot record and resources (HTTP ${status})`, async (t) => {
    const f = await managerFixture(t);
    const slot = join(f.config.stateDir, 'slot-1.json');
    const successor = {
      name: 'ecs-qwen-trial-1-bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
      runnerName: 'ecs-qwen-trial-01-bbbbbbbb',
      runnerId: 2,
      uncertain: false,
    };
    let containerId;
    let networkId;
    const manager = createManager(f.config, {
      ...f,
      async command(program, args, options) {
        if (
          program === 'gh' &&
          args.some((arg) => arg.includes('generate-jitconfig'))
        ) {
          containerId = f.addOrphanContainer({
            'qwen.pool': f.config.poolId,
            'qwen.slot': '1',
            'qwen.instance': successor.name,
          });
          networkId = f.addForeignNetwork({
            'qwen.pool': f.config.poolId,
            'qwen.slot': '1',
            'qwen.instance': successor.name,
          });
          await writeFile(slot, JSON.stringify(successor));
          throw Object.assign(new Error(`gh failed (exit 1, HTTP ${status})`), {
            status,
          });
        }
        return f.command(program, args, options);
      },
    });
    await assert.rejects(manager.cycle(1), (error) => error.status === status);
    assert.deepEqual(JSON.parse(await readFile(slot, 'utf8')), successor);
    assert.ok(f.networkIds().includes(networkId));
    assert.equal(
      (
        await f.command('docker', [
          'ps',
          '-aq',
          '--filter',
          'label=qwen.slot=1',
        ])
      ).trim(),
      containerId,
    );
    const markers = (await readdir(f.config.stateDir)).filter((name) =>
      name.endsWith('.rejected.json'),
    );
    if (status === 500) assert.equal(markers.length, 1);
    else assert.equal(markers.length, 0);
  });

test('an expired reset header against a known window keeps supply and honors Retry-After', async (t) => {
  const f = await managerFixture(t);
  clock(t);
  t.mock.method(Math, 'random', () => 0);
  const quota = { left: 50, resetAt: 4_600_000, resetSynthetic: false };
  const manager = createManager(f.config, {
    ...f,
    quota,
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('generate-jitconfig'))
      )
        throw Object.assign(new Error('limited'), {
          status: 429,
          remaining: 0,
          reset: 999,
          retry: 60,
        });
      return f.command(program, args, options);
    },
  });
  await assert.rejects(manager.cycle(1), (error) => {
    assert.equal(error.retryAt, 1_060_000);
    return true;
  });
  assert.equal(quota.until, 1_060_000);
  assert.equal(quota.resetAt, 4_600_000);
  assert.ok(quota.left > 0);
});

test('cleanup stops if the slot record is replaced during resource listing', async (t) => {
  const f = await managerFixture(t);
  const slot = join(f.config.stateDir, 'slot-1.json');
  const stateA = {
    name: 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
    runnerName: 'ecs-qwen-trial-01-aaaaaaaa',
    runnerId: 1,
    uncertain: false,
  };
  const successor = {
    name: 'ecs-qwen-trial-1-bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
    runnerName: 'ecs-qwen-trial-01-bbbbbbbb',
    runnerId: 2,
    uncertain: false,
  };
  await writeFile(slot, JSON.stringify(stateA));
  let containerId;
  let networkId;
  let mutated = false;
  const manager = createManager(f.config, {
    ...f,
    async command(program, args, options) {
      if (program === 'docker' && args[0] === 'ps' && !mutated) {
        mutated = true;
        containerId = f.addOrphanContainer({
          'qwen.pool': f.config.poolId,
          'qwen.slot': '1',
          'qwen.instance': successor.name,
        });
        networkId = f.addForeignNetwork({
          'qwen.pool': f.config.poolId,
          'qwen.slot': '1',
          'qwen.instance': successor.name,
        });
        await writeFile(slot, JSON.stringify(successor));
      }
      return f.command(program, args, options);
    },
  });
  await assert.rejects(
    manager.cleanup(1, stateA),
    (error) => error.slotReplaced === true,
  );
  assert.deepEqual(JSON.parse(await readFile(slot, 'utf8')), successor);
  assert.ok(f.networkIds().includes(networkId));
  assert.equal(
    (
      await f.command('docker', ['ps', '-aq', '--filter', 'label=qwen.slot=1'])
    ).trim(),
    containerId,
  );
});

test('cleanup rolls back its own resources and keeps the successor identity', async (t) => {
  const f = await managerFixture(t);
  const slot = join(f.config.stateDir, 'slot-1.json');
  const stateA = {
    name: 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
    runnerName: 'ecs-qwen-trial-01-aaaaaaaa',
    runnerId: 1,
    uncertain: false,
  };
  const successor = {
    name: 'ecs-qwen-trial-1-bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
    runnerName: 'ecs-qwen-trial-01-bbbbbbbb',
    runnerId: 2,
    uncertain: false,
  };
  const ownContainer = f.addOrphanContainer({
    'qwen.pool': f.config.poolId,
    'qwen.slot': '1',
    'qwen.instance': stateA.name,
  });
  const ownNetwork = f.addForeignNetwork({
    'qwen.pool': f.config.poolId,
    'qwen.slot': '1',
    'qwen.instance': stateA.name,
  });
  f.setRunner({ id: 1, name: stateA.runnerName, status: 'offline' });
  f.setExtraRunners([{ id: 2, name: successor.runnerName, status: 'offline' }]);
  await writeFile(slot, JSON.stringify(stateA));
  let successorContainer;
  let successorNetwork;
  let mutated = false;
  const manager = createManager(f.config, {
    ...f,
    async command(program, args, options) {
      if (program === 'docker' && args[0] === 'ps' && !mutated) {
        mutated = true;
        successorContainer = f.addOrphanContainer({
          'qwen.pool': f.config.poolId,
          'qwen.slot': '1',
          'qwen.instance': successor.name,
        });
        successorNetwork = f.addForeignNetwork({
          'qwen.pool': f.config.poolId,
          'qwen.slot': '1',
          'qwen.instance': successor.name,
        });
        await writeFile(slot, JSON.stringify(successor));
      }
      return f.command(program, args, options);
    },
  });
  await assert.rejects(
    manager.cleanup(1, stateA),
    (error) => error.slotReplaced === true,
  );
  assert.deepEqual(JSON.parse(await readFile(slot, 'utf8')), successor);
  const containers = (
    await f.command('docker', ['ps', '-aq', '--filter', 'label=qwen.slot=1'])
  )
    .trim()
    .split('\n')
    .filter(Boolean);
  assert.ok(!containers.includes(ownContainer));
  assert.ok(containers.includes(successorContainer));
  assert.ok(!f.networkIds().includes(ownNetwork));
  assert.ok(f.networkIds().includes(successorNetwork));
  assert.deepEqual(
    f.runnerList().map((runner) => runner.id),
    [2],
  );
  const markers = (await readdir(f.config.stateDir)).filter((name) =>
    name.endsWith('.rejected.json'),
  );
  assert.equal(markers.length, 1);
  const marker = JSON.parse(
    await readFile(join(f.config.stateDir, markers[0]), 'utf8'),
  );
  assert.equal(marker.name, stateA.name);
  assert.equal(marker.runnerId, 1);
});

test('start stops on slot replacement and leaves successor resources untouched', async (t) => {
  const f = await managerFixture(t);
  const slot = join(f.config.stateDir, 'slot-1.json');
  const successor = {
    name: 'ecs-qwen-trial-1-bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
    runnerName: 'ecs-qwen-trial-01-bbbbbbbb',
    runnerId: 2,
    uncertain: false,
  };
  let successorContainer;
  let successorNetwork;
  let jits = 0;
  let manager;
  manager = createManager(f.config, {
    ...f,
    sleep: async () => {
      if (jits >= 2) manager.stop();
    },
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('generate-jitconfig'))
      ) {
        jits++;
        if (jits === 1) {
          successorContainer = f.addOrphanContainer({
            'qwen.pool': f.config.poolId,
            'qwen.slot': '1',
            'qwen.instance': successor.name,
          });
          successorNetwork = f.addForeignNetwork({
            'qwen.pool': f.config.poolId,
            'qwen.slot': '1',
            'qwen.instance': successor.name,
          });
          await writeFile(slot, JSON.stringify(successor));
          f.setRunner({ id: 2, name: successor.runnerName, status: 'offline' });
        }
        throw Object.assign(new Error('gh failed (exit 1, HTTP 422)'), {
          status: 422,
        });
      }
      return f.command(program, args, options);
    },
  });
  await assert.rejects(
    manager.start(),
    (error) => error.slotReplaced === true && error.status === 422,
  );
  assert.equal(jits, 1);
  assert.deepEqual(JSON.parse(await readFile(slot, 'utf8')), successor);
  assert.deepEqual(
    f.runnerList().map((runner) => runner.id),
    [2],
  );
  assert.ok(f.networkIds().includes(successorNetwork));
  const containers = (
    await f.command('docker', ['ps', '-aq', '--filter', 'label=qwen.slot=1'])
  ).trim();
  assert.equal(containers, successorContainer);
});

test('cleanup rolls back a label-recovered identity when the slot is replaced', async (t) => {
  const f = await managerFixture(t);
  const slot = join(f.config.stateDir, 'slot-1.json');
  const oldName = 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
  const successor = {
    name: 'ecs-qwen-trial-1-bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
    runnerName: 'ecs-qwen-trial-01-bbbbbbbb',
    runnerId: 2,
    uncertain: false,
  };
  f.addOrphanContainer({
    'qwen.pool': f.config.poolId,
    'qwen.slot': '1',
    'qwen.instance': oldName,
  });
  const ownNetwork = f.addForeignNetwork({
    'qwen.pool': f.config.poolId,
    'qwen.slot': '1',
    'qwen.instance': oldName,
  });
  f.setRunner({
    id: 1,
    name: 'ecs-qwen-trial-01-aaaaaaaa',
    status: 'offline',
  });
  f.setExtraRunners([{ id: 2, name: successor.runnerName, status: 'offline' }]);
  let mutated = false;
  const manager = createManager(f.config, {
    ...f,
    async command(program, args, options) {
      if (program === 'docker' && args[0] === 'ps' && !mutated) {
        mutated = true;
        await writeFile(slot, JSON.stringify(successor));
      }
      return f.command(program, args, options);
    },
  });
  await assert.rejects(
    manager.cleanup(1, null),
    (error) => error.slotReplaced === true,
  );
  assert.deepEqual(JSON.parse(await readFile(slot, 'utf8')), successor);
  assert.equal(
    (
      await f.command('docker', ['ps', '-aq', '--filter', 'label=qwen.slot=1'])
    ).trim(),
    '',
  );
  assert.ok(!f.networkIds().includes(ownNetwork));
  const markers = (await readdir(f.config.stateDir)).filter((name) =>
    name.endsWith('.rejected.json'),
  );
  assert.equal(markers.length, 1);
  const marker = JSON.parse(
    await readFile(join(f.config.stateDir, markers[0]), 'utf8'),
  );
  assert.equal(marker.name, oldName);
  assert.equal(marker.runnerId, 1);
  assert.deepEqual(
    f.runnerList().map((runner) => runner.id),
    [2],
  );
  await manager.cleanup(1, successor);
  await assert.rejects(readFile(slot), { code: 'ENOENT' });
  assert.deepEqual(f.runnerList(), []);
  assert.deepEqual(
    (await readdir(f.config.stateDir)).filter((name) =>
      name.endsWith('.rejected.json'),
    ),
    [],
  );
});

test('cleanup refuses to delete an online label-recovered runner candidate', async (t) => {
  const f = await managerFixture(t);
  const slot = join(f.config.stateDir, 'slot-1.json');
  const oldName = 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
  const successor = {
    name: 'ecs-qwen-trial-1-bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
    runnerName: 'ecs-qwen-trial-01-bbbbbbbb',
    runnerId: 2,
    uncertain: false,
  };
  f.addOrphanContainer({
    'qwen.pool': f.config.poolId,
    'qwen.slot': '1',
    'qwen.instance': oldName,
  });
  f.addForeignNetwork({
    'qwen.pool': f.config.poolId,
    'qwen.slot': '1',
    'qwen.instance': oldName,
  });
  f.setRunner({
    id: 1,
    name: 'ecs-qwen-trial-01-aaaaaaaa',
    status: 'online',
    busy: false,
  });
  f.setExtraRunners([{ id: 2, name: successor.runnerName, status: 'offline' }]);
  let mutated = false;
  const manager = createManager(f.config, {
    ...f,
    async command(program, args, options) {
      if (program === 'docker' && args[0] === 'ps' && !mutated) {
        mutated = true;
        await writeFile(slot, JSON.stringify(successor));
      }
      return f.command(program, args, options);
    },
  });
  await assert.rejects(
    manager.cleanup(1, null),
    (error) => error.slotReplaced === true,
  );
  assert.deepEqual(
    f
      .runnerList()
      .map((runner) => runner.id)
      .sort((a, b) => a - b),
    [1, 2],
  );
  await assert.rejects(manager.cleanup(1, successor), /not reported offline/);
  assert.deepEqual(
    f
      .runnerList()
      .map((runner) => runner.id)
      .sort((a, b) => a - b),
    [1, 2],
  );
  assert.ok(
    (await readdir(f.config.stateDir)).some((name) =>
      name.endsWith('.rejected.json'),
    ),
  );
});

test('ambiguous label-recovered runner candidates leave a reusable marker', async (t) => {
  const f = await managerFixture(t);
  const slot = join(f.config.stateDir, 'slot-1.json');
  const oldName = 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
  const successor = {
    name: 'ecs-qwen-trial-1-cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    runnerName: 'ecs-qwen-trial-01-cccccccc',
    runnerId: 2,
    uncertain: false,
  };
  f.addOrphanContainer({
    'qwen.pool': f.config.poolId,
    'qwen.slot': '1',
    'qwen.instance': oldName,
  });
  f.addForeignNetwork({
    'qwen.pool': f.config.poolId,
    'qwen.slot': '1',
    'qwen.instance': oldName,
  });
  f.setRunner({
    id: 1,
    name: 'ecs-qwen-trial-01-aaaaaaaa',
    status: 'offline',
  });
  f.setExtraRunners([
    { id: 2, name: successor.runnerName, status: 'offline' },
    { id: 3, name: 'ecs-qwen-trial-01-bbbbbbbb', status: 'offline' },
  ]);
  let mutated = false;
  const manager = createManager(f.config, {
    ...f,
    async command(program, args, options) {
      if (program === 'docker' && args[0] === 'ps' && !mutated) {
        mutated = true;
        await writeFile(slot, JSON.stringify(successor));
      }
      return f.command(program, args, options);
    },
  });
  await assert.rejects(
    manager.cleanup(1, null),
    (error) => error.slotReplaced === true,
  );
  const markers = (await readdir(f.config.stateDir)).filter((name) =>
    name.endsWith('.rejected.json'),
  );
  assert.equal(markers.length, 1);
  const marker = JSON.parse(
    await readFile(join(f.config.stateDir, markers[0]), 'utf8'),
  );
  assert.equal(marker.name, oldName);
  assert.equal(marker.runnerName, undefined);
  await assert.rejects(
    manager.cleanup(1, successor),
    /Ambiguous runner identity/,
  );
  assert.deepEqual(
    f
      .runnerList()
      .map((runner) => runner.id)
      .sort((a, b) => a - b),
    [1, 2, 3],
  );
  assert.ok(
    (await readdir(f.config.stateDir)).some((name) =>
      name.endsWith('.rejected.json'),
    ),
  );
  assert.deepEqual(JSON.parse(await readFile(slot, 'utf8')), successor);
});

test('slot replacement rollback keeps a deferred settlement schedule', async (t) => {
  const f = await managerFixture(t);
  clock(t);
  const slot = join(f.config.stateDir, 'slot-1.json');
  const stateA = {
    repo: f.config.repo,
    poolId: f.config.poolId,
    slot: 1,
    name: 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
    runnerName: 'ecs-qwen-trial-01-aaaaaaaa',
    runnerId: 1,
    uncertain: false,
    deferred: {
      since: 500_000,
      attempts: 2,
      retryAt: 1_000_000,
      updatedAt: 990_000,
    },
  };
  const successor = {
    repo: f.config.repo,
    poolId: f.config.poolId,
    slot: 1,
    name: 'ecs-qwen-trial-1-bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
    runnerName: 'ecs-qwen-trial-01-bbbbbbbb',
    runnerId: 2,
    uncertain: false,
  };
  await writeFile(slot, JSON.stringify(stateA));
  f.setFailDelete(true, 422);
  let mutated = false;
  const manager = createManager(f.config, {
    ...f,
    async command(program, args, options) {
      if (program === 'docker' && args[0] === 'ps' && !mutated) {
        mutated = true;
        await writeFile(slot, JSON.stringify(successor));
      }
      return f.command(program, args, options);
    },
  });
  await assert.rejects(
    manager.cleanup(1, stateA),
    (error) => error.slotReplaced === true,
  );
  const markers = (await readdir(f.config.stateDir)).filter((name) =>
    name.endsWith('.rejected.json'),
  );
  assert.equal(markers.length, 1);
  const marker = JSON.parse(
    await readFile(join(f.config.stateDir, markers[0]), 'utf8'),
  );
  assert.deepEqual(marker.deferred, stateA.deferred);
});

test('slot replacement rollback preserves legacy deferred without updatedAt', async (t) => {
  const f = await managerFixture(t);
  clock(t);
  const slot = join(f.config.stateDir, 'slot-1.json');
  const stateA = {
    repo: f.config.repo,
    poolId: f.config.poolId,
    slot: 1,
    name: 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
    runnerName: 'ecs-qwen-trial-01-aaaaaaaa',
    runnerId: 1,
    uncertain: false,
    deferred: { since: 500_000, attempts: 2, retryAt: 1_050_000 },
  };
  const successor = {
    repo: f.config.repo,
    poolId: f.config.poolId,
    slot: 1,
    name: 'ecs-qwen-trial-1-bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
    runnerName: 'ecs-qwen-trial-01-bbbbbbbb',
    runnerId: 2,
    uncertain: false,
  };
  await writeFile(slot, JSON.stringify(stateA));
  f.setFailDelete(true, 422);
  let mutated = false;
  const manager = createManager(f.config, {
    ...f,
    async command(program, args, options) {
      if (program === 'docker' && args[0] === 'ps' && !mutated) {
        mutated = true;
        await writeFile(slot, JSON.stringify(successor));
      }
      return f.command(program, args, options);
    },
  });
  await assert.rejects(
    manager.cleanup(1, stateA),
    (error) => error.slotReplaced === true,
  );
  const markers = (await readdir(f.config.stateDir)).filter((name) =>
    name.endsWith('.rejected.json'),
  );
  assert.equal(markers.length, 1);
  const marker = JSON.parse(
    await readFile(join(f.config.stateDir, markers[0]), 'utf8'),
  );
  assert.deepEqual(marker.deferred, stateA.deferred);
  const reloaded = createManager(f.config, f);
  await assert.rejects(reloaded.cleanup(1, successor), (error) => {
    assert.equal(error.pending, true);
    assert.equal(error.retryAt, 1_050_000);
    return true;
  });
});

test('busy identity marker settlement persists deferred schedule beside a successor state', async (t) => {
  const f = await managerFixture(t);
  const advance = clock(t);
  const slot = join(f.config.stateDir, 'slot-1.json');
  const { createHash } = await import('node:crypto');
  const current = {
    name: 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
    runnerName: 'ecs-qwen-trial-01-aaaaaaaa',
    runnerId: 1,
    uncertain: false,
  };
  const markerName = 'ecs-qwen-trial-1-bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
  const markerRunner = 'ecs-qwen-trial-01-bbbbbbbb';
  const digest = createHash('sha256')
    .update(markerName)
    .digest('hex')
    .slice(0, 16);
  const marker = join(f.config.stateDir, `slot-1.${digest}.rejected.json`);
  await writeFile(slot, JSON.stringify(current));
  await writeFile(
    marker,
    JSON.stringify({
      name: markerName,
      runnerName: markerRunner,
      runnerId: 2,
      rejected: true,
    }),
  );
  f.setRunner({ id: 2, name: markerRunner, status: 'online', busy: true });
  f.setFailDelete(true, 422);
  const manager = createManager(f.config, f);
  await assert.rejects(manager.cleanup(1, current), (error) => {
    assert.equal(error.pending, true);
    assert.equal(error.retryAt, 1_010_000);
    return true;
  });
  assert.deepEqual(JSON.parse(await readFile(marker, 'utf8')).deferred, {
    since: 1_000_000,
    attempts: 1,
    retryAt: 1_010_000,
    updatedAt: 1_000_000,
  });
  advance(10_000);
  await assert.rejects(manager.cleanup(1, current), (error) => {
    assert.equal(error.pending, true);
    assert.equal(error.retryAt, 1_030_000);
    return true;
  });
  assert.deepEqual(JSON.parse(await readFile(marker, 'utf8')).deferred, {
    since: 1_000_000,
    attempts: 2,
    retryAt: 1_030_000,
    updatedAt: 1_010_000,
  });
  advance(600_000);
  await assert.rejects(manager.cleanup(1, current), (error) => {
    assert.equal(error.issue, 'timeout');
    assert.equal(error.pending, undefined);
    assert.equal(error.retryAt, 1_670_000);
    return true;
  });
  assert.equal(JSON.parse(await readFile(marker, 'utf8')).deferred.attempts, 4);
});

test('cleanupOnly prioritizes slot replacement over sibling slot failures', async (t) => {
  const f = await managerFixture(t);
  const slot1 = join(f.config.stateDir, 'slot-1.json');
  const slot2 = join(f.config.stateDir, 'slot-2.json');
  const state1 = {
    name: 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
    runnerName: 'ecs-qwen-trial-01-aaaaaaaa',
    runnerId: 1,
    uncertain: false,
  };
  const state2 = {
    name: 'ecs-qwen-trial-2-bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
    runnerName: 'ecs-qwen-trial-02-bbbbbbbb',
    runnerId: 2,
    uncertain: false,
  };
  const successor = {
    name: 'ecs-qwen-trial-2-cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    runnerName: 'ecs-qwen-trial-02-cccccccc',
    runnerId: 3,
    uncertain: false,
  };
  await writeFile(slot1, JSON.stringify(state1));
  await writeFile(slot2, JSON.stringify(state2));
  let mutated = false;
  const manager = createManager(
    { ...f.config, slots: 2 },
    {
      ...f,
      async command(program, args, options) {
        if (program === 'docker' && args[0] === 'ps') {
          if (args.includes('label=qwen.slot=1'))
            throw new Error('slot one ps failed');
          if (args.includes('label=qwen.slot=2') && !mutated) {
            mutated = true;
            await writeFile(slot2, JSON.stringify(successor));
          }
        }
        return f.command(program, args, options);
      },
    },
  );
  await assert.rejects(manager.start({ cleanupOnly: true }), (error) => {
    assert.equal(error.slotReplaced, true);
    return true;
  });
  assert.deepEqual(JSON.parse(await readFile(slot2, 'utf8')), successor);
});

test('overdue settlement timeout does not annotate a sibling cleanup failure as quota', async (t) => {
  const f = await managerFixture(t);
  const now = Date.now();
  const name = 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
  await writeFile(
    join(f.config.stateDir, 'slot-1.json'),
    JSON.stringify({
      repo: f.config.repo,
      poolId: f.config.poolId,
      slot: 1,
      name,
      runnerName: 'ecs-qwen-trial-01-aaaaaaaa',
      runnerId: 1,
      uncertain: false,
      deferred: {
        since: now - 700_000,
        attempts: 4,
        retryAt: now + 30_000,
        updatedAt: now - 1_000,
      },
    }),
  );
  f.addOrphanContainer({
    'qwen.pool': f.config.poolId,
    'qwen.slot': '2',
  });
  const manager = createManager(
    { ...f.config, slots: 2 },
    {
      ...f,
      async command(program, args, options) {
        if (
          program === 'docker' &&
          args[0] === 'ps' &&
          args.includes('label=qwen.slot=2')
        )
          throw new Error('real cleanup failure');
        return f.command(program, args, options);
      },
    },
  );
  await assert.rejects(manager.start({ cleanupOnly: true }), (error) => {
    assert.equal(error.message, 'real cleanup failure');
    assert.equal(error.retryAt, undefined);
    assert.equal(error.quotaPaused, undefined);
    return true;
  });
});

test('rejected JIT cleanup failure preserves a settlement timeout issue', async (t) => {
  const f = await managerFixture(t);
  const { createHash } = await import('node:crypto');
  const markerName = 'ecs-qwen-trial-1-bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
  const markerRunner = 'ecs-qwen-trial-01-bbbbbbbb';
  const digest = createHash('sha256')
    .update(markerName)
    .digest('hex')
    .slice(0, 16);
  const marker = join(f.config.stateDir, `slot-1.${digest}.rejected.json`);
  let retryAt;
  const manager = createManager(f.config, {
    ...f,
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('generate-jitconfig'))
      ) {
        const now = Date.now();
        retryAt = now + 30_000;
        await writeFile(
          marker,
          JSON.stringify({
            name: markerName,
            runnerName: markerRunner,
            runnerId: 2,
            rejected: true,
            deferred: {
              since: now - 700_000,
              attempts: 4,
              retryAt,
              updatedAt: now - 1_000,
            },
          }),
        );
        throw Object.assign(new Error('gh failed (exit 1, HTTP 422)'), {
          status: 422,
        });
      }
      return f.command(program, args, options);
    },
  });
  await assert.rejects(manager.cycle(1), (error) => {
    assert.equal(error.message, 'Runner settlement overdue');
    assert.equal(error.issue, 'timeout');
    assert.equal(error.retryAt, retryAt);
    return true;
  });
});

test('rejected JIT cleanup failure preserves pending settlement metadata', async (t) => {
  const f = await managerFixture(t);
  const { createHash } = await import('node:crypto');
  const markerName = 'ecs-qwen-trial-1-cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const markerRunner = 'ecs-qwen-trial-01-cccccccc';
  const digest = createHash('sha256')
    .update(markerName)
    .digest('hex')
    .slice(0, 16);
  const marker = join(f.config.stateDir, `slot-1.${digest}.rejected.json`);
  let retryAt;
  const manager = createManager(f.config, {
    ...f,
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('generate-jitconfig'))
      ) {
        const now = Date.now();
        retryAt = now + 30_000;
        await writeFile(
          marker,
          JSON.stringify({
            name: markerName,
            runnerName: markerRunner,
            runnerId: 2,
            rejected: true,
            deferred: {
              since: now - 10_000,
              attempts: 1,
              retryAt,
              updatedAt: now - 1_000,
            },
          }),
        );
        throw Object.assign(new Error('gh failed (exit 1, HTTP 422)'), {
          status: 422,
        });
      }
      return f.command(program, args, options);
    },
  });
  await assert.rejects(manager.cycle(1), (error) => {
    assert.equal(error.message, 'Runner settlement pending');
    assert.equal(error.pending, true);
    assert.equal(error.retryAt, retryAt);
    return true;
  });
});

test('pagination shutdown does not mask ownership loss', async (t) => {
  const f = await managerFixture(t);
  const slot = join(f.config.stateDir, 'slot-1.json');
  const lock = join(f.config.stateDir, 'manager.lock');
  const runnerName = 'ecs-qwen-trial-01-aaaaaaaa';
  await writeFile(
    slot,
    JSON.stringify({
      name: 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
      runnerName,
      runnerId: 1,
      uncertain: false,
    }),
  );
  let pages = 0;
  let manager;
  manager = createManager(f.config, {
    ...f,
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('/actions/runners?'))
      ) {
        pages++;
        await writeFile(lock, '99999999:foreign\n');
        manager.stop();
        return `HTTP/2 200 OK\nLink: <https://example.invalid?page=2>; rel="next"\n\n${JSON.stringify(
          {
            total_count: 2,
            runners: [{ id: 1, name: runnerName, status: 'offline' }],
          },
        )}`;
      }
      return f.command(program, args, options);
    },
  });
  await assert.rejects(manager.start({ cleanupOnly: true }), (error) => {
    assert.equal(error.ownershipLost, true);
    assert.equal(error.shutdownInterrupted, undefined);
    return true;
  });
  assert.equal(pages, 1);
});

test('cleanup without state preserves a successor that appears during listing', async (t) => {
  const f = await managerFixture(t);
  const slot = join(f.config.stateDir, 'slot-1.json');
  const successor = {
    name: 'ecs-qwen-trial-1-bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
    runnerName: 'ecs-qwen-trial-01-bbbbbbbb',
    runnerId: 2,
    uncertain: false,
  };
  let containerId;
  let networkId;
  let mutated = false;
  const manager = createManager(f.config, {
    ...f,
    async command(program, args, options) {
      if (program === 'docker' && args[0] === 'ps' && !mutated) {
        mutated = true;
        containerId = f.addOrphanContainer({
          'qwen.pool': f.config.poolId,
          'qwen.slot': '1',
          'qwen.instance': successor.name,
        });
        networkId = f.addForeignNetwork({
          'qwen.pool': f.config.poolId,
          'qwen.slot': '1',
          'qwen.instance': successor.name,
        });
        await writeFile(slot, JSON.stringify(successor));
      }
      return f.command(program, args, options);
    },
  });
  await assert.rejects(
    manager.cleanup(1),
    (error) => error.slotReplaced === true,
  );
  assert.deepEqual(JSON.parse(await readFile(slot, 'utf8')), successor);
  assert.ok(f.networkIds().includes(networkId));
  assert.equal(
    (
      await f.command('docker', ['ps', '-aq', '--filter', 'label=qwen.slot=1'])
    ).trim(),
    containerId,
  );
});

test('JIT success preserves a successor slot record and its resources', async (t) => {
  const f = await managerFixture(t);
  const slot = join(f.config.stateDir, 'slot-1.json');
  const successor = {
    name: 'ecs-qwen-trial-1-bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
    runnerName: 'ecs-qwen-trial-01-bbbbbbbb',
    runnerId: 2,
    uncertain: false,
  };
  let containerId;
  let networkId;
  const manager = createManager(f.config, {
    ...f,
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('generate-jitconfig'))
      ) {
        containerId = f.addOrphanContainer({
          'qwen.pool': f.config.poolId,
          'qwen.slot': '1',
          'qwen.instance': successor.name,
        });
        networkId = f.addForeignNetwork({
          'qwen.pool': f.config.poolId,
          'qwen.slot': '1',
          'qwen.instance': successor.name,
        });
        await writeFile(slot, JSON.stringify(successor));
      }
      return f.command(program, args, options);
    },
  });
  await assert.rejects(
    manager.cycle(1),
    (error) => error.slotReplaced === true,
  );
  assert.deepEqual(JSON.parse(await readFile(slot, 'utf8')), successor);
  assert.ok(f.networkIds().includes(networkId));
  assert.equal(
    (
      await f.command('docker', ['ps', '-aq', '--filter', 'label=qwen.slot=1'])
    ).trim(),
    containerId,
  );
  assert.deepEqual(f.runnerList(), []);
});

test('rate-limited JIT with a replaced slot persists an identity marker', async (t) => {
  const f = await managerFixture(t);
  clock(t);
  const slot = join(f.config.stateDir, 'slot-1.json');
  const successor = {
    name: 'ecs-qwen-trial-1-bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
    runnerName: 'ecs-qwen-trial-01-bbbbbbbb',
    runnerId: 2,
    uncertain: false,
  };
  let jitRunnerName;
  let containerId;
  let networkId;
  const manager = createManager(f.config, {
    ...f,
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('generate-jitconfig'))
      ) {
        jitRunnerName = JSON.parse(options.input).name;
        containerId = f.addOrphanContainer({
          'qwen.pool': f.config.poolId,
          'qwen.slot': '1',
          'qwen.instance': successor.name,
        });
        networkId = f.addForeignNetwork({
          'qwen.pool': f.config.poolId,
          'qwen.slot': '1',
          'qwen.instance': successor.name,
        });
        await writeFile(slot, JSON.stringify(successor));
        return 'HTTP/2 302 Found\nRetry-After: 30\nX-RateLimit-Remaining: 50\n\n{}';
      }
      return f.command(program, args, options);
    },
  });
  await assert.rejects(manager.cycle(1), (error) => error.status === 302);
  const markers = (await readdir(f.config.stateDir)).filter((name) =>
    name.endsWith('.rejected.json'),
  );
  assert.equal(markers.length, 1);
  const marker = JSON.parse(
    await readFile(join(f.config.stateDir, markers[0]), 'utf8'),
  );
  assert.equal(marker.rejected, true);
  assert.equal(marker.runnerName, jitRunnerName);
  assert.deepEqual(JSON.parse(await readFile(slot, 'utf8')), successor);
  assert.ok(f.networkIds().includes(networkId));
  assert.equal(
    (
      await f.command('docker', ['ps', '-aq', '--filter', 'label=qwen.slot=1'])
    ).trim(),
    containerId,
  );
});

test('cleanup reconciles a runner from an identity-scoped rejected marker', async (t) => {
  const f = await managerFixture(t);
  const name = 'ecs-qwen-trial-1-cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const runnerName = 'ecs-qwen-trial-01-cccccccc';
  const { createHash } = await import('node:crypto');
  const digest = createHash('sha256').update(name).digest('hex').slice(0, 16);
  const marker = join(f.config.stateDir, `slot-1.${digest}.rejected.json`);
  f.setRunner({ id: 3, name: runnerName, status: 'offline' });
  await writeFile(
    marker,
    JSON.stringify({ name, runnerName, runnerId: 3, rejected: true }),
  );
  const manager = createManager(f.config, f);
  await manager.start({ cleanupOnly: true });
  assert.deepEqual(f.runnerList(), []);
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
});

test('normal cycle reconciles another identity rejected marker alongside slot state', async (t) => {
  const f = await managerFixture(t);
  const { createHash } = await import('node:crypto');
  const slot = join(f.config.stateDir, 'slot-1.json');
  const successorName = 'ecs-qwen-trial-1-bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
  const markerName = 'ecs-qwen-trial-1-cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const digest = createHash('sha256')
    .update(markerName)
    .digest('hex')
    .slice(0, 16);
  const marker = join(f.config.stateDir, `slot-1.${digest}.rejected.json`);
  await writeFile(
    slot,
    JSON.stringify({
      repo: f.config.repo,
      poolId: f.config.poolId,
      slot: 1,
      name: successorName,
      runnerName: 'ecs-qwen-trial-01-bbbbbbbb',
      runnerId: 2,
      uncertain: false,
    }),
  );
  await writeFile(
    marker,
    JSON.stringify({
      name: markerName,
      runnerName: 'ecs-qwen-trial-01-cccccccc',
      runnerId: 3,
      rejected: true,
    }),
  );
  f.setRunner({
    id: 2,
    name: 'ecs-qwen-trial-01-bbbbbbbb',
    status: 'offline',
  });
  f.setExtraRunners([
    { id: 3, name: 'ecs-qwen-trial-01-cccccccc', status: 'offline' },
  ]);
  const manager = createManager(f.config, f);
  manager.stop();
  await manager.cycle(1);
  assert.deepEqual(f.runnerList(), []);
  await assert.rejects(readFile(slot), { code: 'ENOENT' });
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
});

test('JIT network creation detects a successor and rolls back its own resources', async (t) => {
  const f = await managerFixture(t);
  const slot = join(f.config.stateDir, 'slot-1.json');
  const successor = {
    name: 'ecs-qwen-trial-1-bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
    runnerName: 'ecs-qwen-trial-01-bbbbbbbb',
    runnerId: 2,
    uncertain: false,
  };
  let successorContainerId;
  let successorNetworkId;
  let ownNetworkId;
  let mutated = false;
  const manager = createManager(f.config, {
    ...f,
    async command(program, args, options) {
      if (
        program === 'docker' &&
        args[0] === 'network' &&
        args[1] === 'create' &&
        !mutated
      ) {
        mutated = true;
        successorContainerId = f.addOrphanContainer({
          'qwen.pool': f.config.poolId,
          'qwen.slot': '1',
          'qwen.instance': successor.name,
        });
        successorNetworkId = f.addForeignNetwork({
          'qwen.pool': f.config.poolId,
          'qwen.slot': '1',
          'qwen.instance': successor.name,
        });
        await writeFile(slot, JSON.stringify(successor));
        ownNetworkId = await f.command(program, args, options);
        return ownNetworkId;
      }
      return f.command(program, args, options);
    },
  });
  await assert.rejects(
    manager.cycle(1),
    (error) => error.slotReplaced === true,
  );
  assert.deepEqual(JSON.parse(await readFile(slot, 'utf8')), successor);
  assert.ok(f.networkIds().includes(successorNetworkId));
  assert.ok(!f.networkIds().includes(ownNetworkId));
  assert.equal(
    (
      await f.command('docker', ['ps', '-aq', '--filter', 'label=qwen.slot=1'])
    ).trim(),
    successorContainerId,
  );
  assert.deepEqual(f.runnerList(), []);
});

test('discardPreflight does not overwrite a successor written during removal', async (t) => {
  const f = await managerFixture(t);
  const slot = join(f.config.stateDir, 'slot-1.json');
  const successor = {
    name: 'ecs-qwen-trial-1-bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
    runnerName: 'ecs-qwen-trial-01-bbbbbbbb',
    runnerId: 2,
    uncertain: false,
  };
  const manager = createManager(f.config, {
    ...f,
    async rm() {
      await writeFile(slot, JSON.stringify(successor));
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    },
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('generate-jitconfig'))
      )
        throw Object.assign(new Error('gh failed (exit 1, HTTP 403)'), {
          status: 403,
        });
      return f.command(program, args, options);
    },
  });
  await assert.rejects(manager.cycle(1), /HTTP 403/);
  assert.deepEqual(JSON.parse(await readFile(slot, 'utf8')), successor);
});

test('cleanupOnly reconciles every identity marker for a slot', async (t) => {
  const f = await managerFixture(t);
  const { createHash } = await import('node:crypto');
  const identities = [
    {
      name: 'ecs-qwen-trial-1-cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      runnerId: 3,
    },
    {
      name: 'ecs-qwen-trial-1-dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      runnerId: 4,
    },
  ];
  f.setRunner({
    id: identities[0].runnerId,
    name: 'ecs-qwen-trial-01-cccccccc',
    status: 'offline',
  });
  f.setExtraRunners([
    {
      id: identities[1].runnerId,
      name: 'ecs-qwen-trial-01-dddddddd',
      status: 'offline',
    },
  ]);
  for (const [index, identity] of identities.entries()) {
    const runnerName = `ecs-qwen-trial-01-${'c'.repeat(8).replace(/c/g, index ? 'd' : 'c')}`;
    const digest = createHash('sha256')
      .update(identity.name)
      .digest('hex')
      .slice(0, 16);
    await writeFile(
      join(f.config.stateDir, `slot-1.${digest}.rejected.json`),
      JSON.stringify({
        name: identity.name,
        runnerName,
        runnerId: identity.runnerId,
        rejected: true,
      }),
    );
  }
  const manager = createManager(f.config, f);
  await manager.start({ cleanupOnly: true });
  assert.deepEqual(f.runnerList(), []);
  assert.deepEqual(
    (await readdir(f.config.stateDir)).filter((name) =>
      name.endsWith('.rejected.json'),
    ),
    [],
  );
});

test('stale rate-limited JIT with a replaced slot persists an identity marker', async (t) => {
  const f = await managerFixture(t);
  const advance = clock(t);
  t.mock.method(Math, 'random', () => 0);
  const quota = { left: 5, resetAt: 1_005_000, resetSynthetic: false };
  const slot = join(f.config.stateDir, 'slot-1.json');
  const successor = {
    name: 'ecs-qwen-trial-1-bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
    runnerName: 'ecs-qwen-trial-01-bbbbbbbb',
    runnerId: 2,
    uncertain: false,
  };
  let jitRunnerName;
  let containerId;
  let networkId;
  const manager = createManager(f.config, {
    ...f,
    quota,
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('generate-jitconfig'))
      ) {
        jitRunnerName = JSON.parse(options.input).name;
        containerId = f.addOrphanContainer({
          'qwen.pool': f.config.poolId,
          'qwen.slot': '1',
          'qwen.instance': successor.name,
        });
        networkId = f.addForeignNetwork({
          'qwen.pool': f.config.poolId,
          'qwen.slot': '1',
          'qwen.instance': successor.name,
        });
        await writeFile(slot, JSON.stringify(successor));
        advance(6000);
        throw Object.assign(new Error('gh failed (exit 1, HTTP 503)'), {
          status: 503,
          remaining: 0,
          retry: 60,
          reset: 1005,
        });
      }
      return f.command(program, args, options);
    },
  });
  await assert.rejects(
    manager.cycle(1),
    (error) =>
      error.status === 503 &&
      error.retryAt === undefined &&
      error.slotReplaced === true,
  );
  const markers = (await readdir(f.config.stateDir)).filter((name) =>
    name.endsWith('.rejected.json'),
  );
  assert.equal(markers.length, 1);
  const marker = JSON.parse(
    await readFile(join(f.config.stateDir, markers[0]), 'utf8'),
  );
  assert.equal(marker.rejected, true);
  assert.equal(marker.runnerName, jitRunnerName);
  assert.deepEqual(JSON.parse(await readFile(slot, 'utf8')), successor);
  assert.ok(f.networkIds().includes(networkId));
  assert.equal(
    (
      await f.command('docker', ['ps', '-aq', '--filter', 'label=qwen.slot=1'])
    ).trim(),
    containerId,
  );
});

test('start treats stale rate-limited JIT slot replacement as fatal', async (t) => {
  const f = await managerFixture(t);
  const advance = clock(t);
  t.mock.method(Math, 'random', () => 0);
  const quota = { left: 5, resetAt: 1_005_000, resetSynthetic: false };
  const slot = join(f.config.stateDir, 'slot-1.json');
  const successor = {
    name: 'ecs-qwen-trial-1-bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
    runnerName: 'ecs-qwen-trial-01-bbbbbbbb',
    runnerId: 2,
    uncertain: false,
  };
  f.setRunner({ id: 2, name: successor.runnerName, status: 'offline' });
  let jits = 0;
  let manager;
  manager = createManager(f.config, {
    ...f,
    quota,
    sleep: async () => {
      manager.stop();
    },
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('generate-jitconfig'))
      ) {
        jits++;
        await writeFile(slot, JSON.stringify(successor));
        advance(6000);
        throw Object.assign(new Error('gh failed (exit 1, HTTP 503)'), {
          status: 503,
          remaining: 0,
          retry: 60,
          reset: 1005,
        });
      }
      return f.command(program, args, options);
    },
  });
  await assert.rejects(manager.start(), (error) => {
    assert.equal(error.status, 503);
    assert.equal(error.slotReplaced, true);
    return true;
  });
  assert.equal(jits, 1);
  assert.deepEqual(JSON.parse(await readFile(slot, 'utf8')), successor);
  assert.deepEqual(
    f.runnerList().map((runner) => runner.id),
    [2],
  );
});

test('cleanup failure after rejected JIT still detects a successor slot record', async (t) => {
  const f = await managerFixture(t);
  const slot = join(f.config.stateDir, 'slot-1.json');
  const successor = {
    name: 'ecs-qwen-trial-1-bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
    runnerName: 'ecs-qwen-trial-01-bbbbbbbb',
    runnerId: 2,
    uncertain: false,
  };
  const manager = createManager(f.config, {
    ...f,
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('generate-jitconfig'))
      )
        throw Object.assign(new Error('gh failed (exit 1, HTTP 422)'), {
          status: 422,
        });
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('/actions/runners?'))
      ) {
        await writeFile(slot, JSON.stringify(successor));
        throw Object.assign(new Error('gh failed (exit 1, HTTP 503)'), {
          status: 503,
        });
      }
      return f.command(program, args, options);
    },
  });
  await assert.rejects(manager.cycle(1), (error) => {
    assert.equal(error.status, 503);
    assert.equal(error.slotReplaced, true);
    return true;
  });
  assert.deepEqual(JSON.parse(await readFile(slot, 'utf8')), successor);
  assert.equal(
    (await readdir(f.config.stateDir)).filter((name) =>
      name.endsWith('.rejected.json'),
    ).length,
    1,
  );
});

test('an ordinary provisioning error with a replaced slot rolls back own resources', async (t) => {
  const f = await managerFixture(t);
  const slot = join(f.config.stateDir, 'slot-1.json');
  const successor = {
    name: 'ecs-qwen-trial-1-bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
    runnerName: 'ecs-qwen-trial-01-bbbbbbbb',
    runnerId: 2,
    uncertain: false,
  };
  let successorContainerId;
  let successorNetworkId;
  let mutated = false;
  const manager = createManager(f.config, {
    ...f,
    async command(program, args, options) {
      if (program === 'docker' && args[0] === 'create' && !mutated) {
        mutated = true;
        successorContainerId = f.addOrphanContainer({
          'qwen.pool': f.config.poolId,
          'qwen.slot': '1',
          'qwen.instance': successor.name,
        });
        successorNetworkId = f.addForeignNetwork({
          'qwen.pool': f.config.poolId,
          'qwen.slot': '1',
          'qwen.instance': successor.name,
        });
        await writeFile(slot, JSON.stringify(successor));
        throw new Error('container create failed');
      }
      return f.command(program, args, options);
    },
  });
  await assert.rejects(
    manager.cycle(1),
    (error) => error.slotReplaced === true,
  );
  assert.deepEqual(JSON.parse(await readFile(slot, 'utf8')), successor);
  assert.deepEqual(f.networkIds(), [successorNetworkId]);
  assert.equal(
    (
      await f.command('docker', ['ps', '-aq', '--filter', 'label=qwen.slot=1'])
    ).trim(),
    successorContainerId,
  );
  assert.deepEqual(f.runnerList(), []);
});

test('cleanupOnly reconciles marker and multi-identity orphan runners', async (t) => {
  const f = await managerFixture(t);
  const { createHash } = await import('node:crypto');
  const markerName = 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
  const markerRunnerName = 'ecs-qwen-trial-01-aaaaaaaa';
  const digest = createHash('sha256')
    .update(markerName)
    .digest('hex')
    .slice(0, 16);
  await writeFile(
    join(f.config.stateDir, `slot-1.${digest}.rejected.json`),
    JSON.stringify({
      name: markerName,
      runnerName: markerRunnerName,
      runnerId: 1,
      rejected: true,
    }),
  );
  f.setRunner({ id: 1, name: markerRunnerName, status: 'offline' });
  f.setExtraRunners([
    { id: 2, name: 'ecs-qwen-trial-01-bbbbbbbb', status: 'offline' },
    { id: 3, name: 'ecs-qwen-trial-01-cccccccc', status: 'offline' },
  ]);
  f.addOrphanContainer({
    'qwen.pool': f.config.poolId,
    'qwen.slot': '1',
    'qwen.instance': 'ecs-qwen-trial-1-bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
  });
  f.addOrphanContainer({
    'qwen.pool': f.config.poolId,
    'qwen.slot': '1',
    'qwen.instance': 'ecs-qwen-trial-1-cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  });
  const manager = createManager(f.config, f);
  await manager.start({ cleanupOnly: true });
  assert.deepEqual(f.runnerList(), []);
  assert.deepEqual(
    (await readdir(f.config.stateDir)).filter((name) =>
      name.endsWith('.rejected.json'),
    ),
    [],
  );
});

test('lock loss during rejected save propagates and persists a marker', async (t) => {
  const f = await managerFixture(t);
  const advance = clock(t);
  t.mock.method(Math, 'random', () => 0);
  const quarantine = join(f.config.stateDir, 'manager.lock');
  const quota = { left: 5, resetAt: 1_005_000, resetSynthetic: false };
  const manager = createManager(f.config, {
    ...f,
    quota,
    async writeSlotTemp(path, data, options) {
      await writeFile(quarantine, '99999999:foreign\n');
      return writeFile(path, data, options);
    },
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('generate-jitconfig'))
      ) {
        advance(6000);
        throw Object.assign(new Error('gh failed (exit 1, HTTP 503)'), {
          status: 503,
          remaining: 0,
          retry: 60,
          reset: 1005,
        });
      }
      return f.command(program, args, options);
    },
  });
  await assert.rejects(manager.start(), /Manager lock ownership lost/);
  assert.ok(
    (await readdir(f.config.stateDir)).some((name) =>
      name.endsWith('.rejected.json'),
    ),
  );
});

test('lock loss during provisioning rolls back own runner and preserves successor', async (t) => {
  const f = await managerFixture(t);
  const slot = join(f.config.stateDir, 'slot-1.json');
  const lock = join(f.config.stateDir, 'manager.lock');
  const successor = {
    name: 'ecs-qwen-trial-1-bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
    runnerName: 'ecs-qwen-trial-01-bbbbbbbb',
    runnerId: 2,
    uncertain: false,
  };
  const manager = createManager(f.config, {
    ...f,
    async writeSlotTemp(path, data, options) {
      await writeFile(lock, '99999999:foreign\n');
      await writeFile(slot, JSON.stringify(successor));
      return writeFile(path, data, options);
    },
  });
  await assert.rejects(manager.start(), /Manager lock ownership lost/);
  assert.deepEqual(JSON.parse(await readFile(slot, 'utf8')), successor);
  assert.deepEqual(f.runnerList(), []);
});

test('lock loss after container creation rolls back own container and network', async (t) => {
  const f = await managerFixture(t);
  const slot = join(f.config.stateDir, 'slot-1.json');
  const lock = join(f.config.stateDir, 'manager.lock');
  const successor = {
    name: 'ecs-qwen-trial-1-bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
    runnerName: 'ecs-qwen-trial-01-bbbbbbbb',
    runnerId: 2,
    uncertain: false,
  };
  const manager = createManager(f.config, {
    ...f,
    async command(program, args, options) {
      if (program === 'docker' && args[0] === 'create') {
        await writeFile(lock, '99999999:foreign\n');
        await writeFile(slot, JSON.stringify(successor));
      }
      return f.command(program, args, options);
    },
  });
  await assert.rejects(manager.start(), /Manager lock ownership lost/);
  assert.deepEqual(JSON.parse(await readFile(slot, 'utf8')), successor);
  assert.deepEqual(f.runnerList(), []);
  assert.deepEqual(f.networkIds(), []);
  assert.equal(
    (
      await f.command('docker', ['ps', '-aq', '--filter', 'label=qwen.slot=1'])
    ).trim(),
    '',
  );
});

test('a cleanup rollover at fifty seconds adopts the fresh remaining budget', async (t) => {
  const f = await managerFixture(t);
  const advance = clock(t);
  const quota = {};
  const manager = createManager(f.config, {
    ...f,
    quota,
    sleep: yieldingSleep,
    async command(program, args, options) {
      const result = await f.command(program, args, options);
      if (args.includes('POST'))
        return response(2, Date.now() / 1000 + 100, result);
      if (args.includes('DELETE')) {
        advance(50_000);
        return response(500, Date.now() / 1000 + 3600, result);
      }
      return result;
    },
  });
  await manager.cycle(1);
  assert.deepEqual(f.runnerList(), []);
  await manager.cycle(1);
  assert.equal(quota.left, 500);
  assert.equal(quota.resetSynthetic, false);
});
