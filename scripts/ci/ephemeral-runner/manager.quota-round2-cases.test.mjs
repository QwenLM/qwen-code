/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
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
  const marker = join(
    f.config.stateDir,
    'slot-3.1234567890abcdef.rejected.json',
  );
  await writeFile(
    marker,
    JSON.stringify({
      name: 'ecs-qwen-trial-3-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
      rejected: true,
    }),
  );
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

test('JIT cleanup rewrap preserves stale 403 Retry-After zero from deletion', async (t) => {
  const f = await managerFixture(t);
  const advance = clock(t);
  t.mock.method(Math, 'random', () => 0);
  const logs = [];
  t.mock.method(console, 'log', (message) => logs.push(String(message)));
  const quota = { left: 100, resetAt: 1_005_000, resetSynthetic: false };
  let runnerName;
  let manager;
  manager = createManager(f.config, {
    ...f,
    quota,
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('generate-jitconfig'))
      ) {
        runnerName = JSON.parse(options.input).name;
        throw Object.assign(new Error('rejected'), {
          status: 422,
          remaining: 100,
        });
      }
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('/actions/runners?'))
      )
        return `HTTP/2 200 OK\nX-RateLimit-Remaining: 100\nX-RateLimit-Reset: 1005\n\n${JSON.stringify(
          {
            total_count: 1,
            runners: [{ id: 1, name: runnerName, status: 'offline' }],
          },
        )}`;
      if (program === 'gh' && args.includes('DELETE')) {
        advance(6000);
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
