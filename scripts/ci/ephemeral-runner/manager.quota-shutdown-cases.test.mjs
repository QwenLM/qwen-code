/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {
  chmod,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { managerFixture } from './manager-test-fixture.mjs';
import { createManager } from './manager.mjs';

test('cleanup-only stop after resource-anchored delete clears resources and state', async (t) => {
  const f = await managerFixture(t);
  const name = 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
  const slot = join(f.config.stateDir, 'slot-1.json');
  await writeFile(slot, JSON.stringify({ name, uncertain: true }));
  f.setRunner({ id: 1, name, status: 'offline' });
  f.addOrphanContainer({
    'qwen.pool': 'trial',
    'qwen.slot': '1',
    'qwen.instance': name,
  });
  f.addForeignNetwork({
    'qwen.pool': 'trial',
    'qwen.slot': '1',
    'qwen.instance': name,
  });
  let manager;
  manager = createManager(f.config, {
    ...f,
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.includes('DELETE') &&
        args.some((arg) => arg.includes('/actions/runners/1'))
      )
        manager.stop();
      return f.command(program, args, options);
    },
  });
  await manager.start({ cleanupOnly: true });
  await assert.rejects(readFile(slot), { code: 'ENOENT' });
  assert.deepEqual(f.runnerList(), []);
  assert.equal(
    (
      await f.command('docker', [
        'ps',
        '-aq',
        '--filter',
        'label=qwen.pool=trial',
      ])
    ).trim(),
    '',
  );
  assert.deepEqual(f.networkIds(), []);
});

test('cleanup-only stop during rejected resource delete preserves error and leaves anchor', async (t) => {
  const f = await managerFixture(t);
  const name = 'ecs-qwen-trial-1-bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
  const slot = join(f.config.stateDir, 'slot-1.json');
  await writeFile(slot, JSON.stringify({ name, uncertain: true }));
  f.setRunner({ id: 1, name, status: 'offline' });
  f.addOrphanContainer({
    'qwen.pool': 'trial',
    'qwen.slot': '1',
    'qwen.instance': name,
  });
  f.setFailDelete(true, 422);
  let manager;
  manager = createManager(f.config, {
    ...f,
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.includes('DELETE') &&
        args.some((arg) => arg.includes('/actions/runners/1'))
      )
        manager.stop();
      return f.command(program, args, options);
    },
  });
  await assert.rejects(
    manager.start({ cleanupOnly: true }),
    /deletion was rejected.*HTTP 422/,
  );
  assert.deepEqual(f.networkIds(), []);
  assert.match(await readFile(slot, 'utf8'), /"uncertain":true/);
  assert.equal(f.runnerList().length, 1);
});

test('unreadable state directory still remembers a rejected preflight', async (t) => {
  if (process.getuid?.() === 0)
    return t.skip('requires non-root chmod enforcement');
  const f = await managerFixture(t);
  const dir = f.config.stateDir;
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  let hideDirectory = true;
  const manager = createManager(f.config, {
    ...f,
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('generate-jitconfig'))
      ) {
        if (hideDirectory) {
          hideDirectory = false;
          await chmod(dir, 0o000);
        }
        throw Object.assign(new Error('gh failed (exit 1, HTTP 429)'), {
          status: 429,
          remaining: 0,
          reset: 1005,
          limitMessage: true,
        });
      }
      return f.command(program, args, options);
    },
  });
  try {
    await assert.rejects(manager.cycle(1), (error) => {
      assert.equal(error.status, 429);
      return true;
    });
  } finally {
    await chmod(dir, 0o700);
  }
  t.mock.timers.tick(5000);
  await assert.rejects(manager.cycle(1), (error) => {
    assert.equal(error.status, 429);
    return true;
  });
});

test('reconciled runner deletion survives slot removal failure in memory', async (t) => {
  if (process.getuid?.() === 0)
    return t.skip('requires non-root chmod enforcement');
  const f = await managerFixture(t);
  const dir = f.config.stateDir;
  const slot = join(dir, 'slot-1.json');
  const knownRejected = new Map();
  await writeFile(
    slot,
    JSON.stringify({
      name: 'ecs-qwen-trial-1-ffffffff-ffff-4fff-ffff-ffffffffffff',
      runnerName: 'ecs-qwen-trial-01-ffffffff',
      uncertain: true,
    }),
  );
  f.setRunner({
    id: 1,
    name: 'ecs-qwen-trial-01-ffffffff',
    status: 'offline',
  });
  let failRemove = true;
  const manager = createManager(f.config, {
    ...f,
    knownRejected,
    async command(program, args, options) {
      const result = await f.command(program, args, options);
      if (
        failRemove &&
        program === 'gh' &&
        args.includes('DELETE') &&
        args.some((arg) => arg.includes('/actions/runners/1'))
      ) {
        failRemove = false;
        await chmod(dir, 0o500);
      }
      return result;
    },
  });
  try {
    await assert.rejects(manager.start({ cleanupOnly: true }), (error) => {
      assert.equal(error.code, 'EACCES');
      return true;
    });
  } finally {
    await chmod(dir, 0o700);
  }
  assert.deepEqual(f.runnerList(), []);
  const saved = JSON.parse(await readFile(slot, 'utf8'));
  assert.equal(saved.uncertain, true);
  assert.equal(knownRejected.get(1), saved.name);
  const replacement = createManager(f.config, { ...f, knownRejected });
  await replacement.start({ cleanupOnly: true });
  await assert.rejects(readFile(slot), { code: 'ENOENT' });
  assert.equal(knownRejected.size, 0);
});

test('resource-anchored reconcile success survives later cleanup failure', async (t) => {
  const f = await managerFixture(t);
  const name = 'ecs-qwen-trial-1-11111111-1111-4111-8111-111111111111';
  const slot = join(f.config.stateDir, 'slot-1.json');
  await writeFile(slot, JSON.stringify({ name, uncertain: true }));
  f.setRunner({ id: 1, name, status: 'offline' });
  f.addOrphanContainer({
    'qwen.pool': 'trial',
    'qwen.slot': '1',
    'qwen.instance': name,
  });
  f.addForeignNetwork({
    'qwen.pool': 'trial',
    'qwen.slot': '1',
    'qwen.instance': name,
  });
  f.setFailNetworkRemove(true);
  const knownRejected = new Map();
  const manager = createManager(f.config, { ...f, knownRejected });
  await assert.rejects(
    manager.start({ cleanupOnly: true }),
    /network removal failed/,
  );
  assert.deepEqual(f.runnerList(), []);
  assert.match(await readFile(slot, 'utf8'), /"uncertain":true/);
  assert.equal(knownRejected.size, 1);
  f.setFailNetworkRemove(false);
  await createManager(f.config, { ...f, knownRejected }).start({
    cleanupOnly: true,
  });
  await assert.rejects(readFile(slot), { code: 'ENOENT' });
  assert.deepEqual(f.networkIds(), []);
  assert.equal(knownRejected.size, 0);
});

test('cleanup-only stop during anchor creation preserves error and container', async (t) => {
  const f = await managerFixture(t);
  const name = 'ecs-qwen-trial-1-dddddddd-dddd-4ddd-dddd-dddddddddddd';
  const slot = join(f.config.stateDir, 'slot-1.json');
  await writeFile(slot, JSON.stringify({ name, uncertain: true }));
  f.setRunner({ id: 1, name, status: 'offline' });
  f.addOrphanContainer({
    'qwen.pool': 'trial',
    'qwen.slot': '1',
    'qwen.instance': name,
  });
  f.setFailDelete(true, 422);
  let manager;
  manager = createManager(f.config, {
    ...f,
    async command(program, args, options) {
      if (program === 'docker' && args[0] === 'network' && args[1] === 'create')
        manager.stop();
      return f.command(program, args, options);
    },
  });
  await assert.rejects(
    manager.start({ cleanupOnly: true }),
    /deletion was rejected.*HTTP 422/,
  );
  assert.equal(f.networkIds().length, 1);
  assert.notEqual(
    (
      await f.command('docker', [
        'ps',
        '-aq',
        '--filter',
        'label=qwen.pool=trial',
      ])
    ).trim(),
    '',
  );
  assert.match(await readFile(slot, 'utf8'), /"uncertain":true/);
  assert.equal(f.runnerList().length, 1);
});

test('normal cleanup rejects ownership loss before touching resources', async (t) => {
  const f = await managerFixture(t);
  const name = 'ecs-qwen-trial-1-eeeeeeee-eeee-4eee-eeee-eeeeeeeeeeee';
  const slot = join(f.config.stateDir, 'slot-1.json');
  const lock = join(f.config.stateDir, 'manager.lock');
  await writeFile(slot, JSON.stringify({ name, uncertain: true }));
  f.setRunner({ id: 1, name, status: 'offline' });
  f.addOrphanContainer({
    'qwen.pool': 'trial',
    'qwen.slot': '1',
    'qwen.instance': name,
  });
  const manager = createManager(f.config, {
    ...f,
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('/actions/runners?'))
      )
        await writeFile(lock, '99999999:foreign\n');
      return f.command(program, args, options);
    },
  });
  await assert.rejects(manager.start(), (error) => {
    assert.equal(error.ownershipLost, true);
    return true;
  });
  assert.ok(
    !f.calls.some(
      (call) =>
        call.program === 'docker' &&
        call.args[0] === 'network' &&
        call.args[1] === 'create',
    ),
    'ownership loss must not create an anchor network',
  );
  assert.ok(
    !f.calls.some((call) => call.program === 'docker' && call.args[0] === 'rm'),
    'ownership loss must not remove the container',
  );
  assert.notEqual(
    (
      await f.command('docker', [
        'ps',
        '-aq',
        '--filter',
        'label=qwen.pool=trial',
      ])
    ).trim(),
    '',
  );
  assert.match(await readFile(slot, 'utf8'), /"uncertain":true/);
  assert.equal(f.runnerList().length, 1);
});

for (const [label, props] of [
  ['retry', { status: 503, reset: 1005, retry: 60 }],
  ['limit marker', { status: 503, reset: 1005, limitMessage: true }],
  ['zero remaining', { status: 503, reset: 1005, remaining: 0 }],
])
  test(`stale-window ${label} JIT failure keeps a rejected anchor`, async (t) => {
    const f = await managerFixture(t);
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
    const advance = (ms) => t.mock.timers.tick(ms);
    const slot = join(f.config.stateDir, 'slot-1.json');
    let lists = 0;
    const manager = createManager(f.config, {
      ...f,
      async command(program, args, options) {
        if (
          program === 'gh' &&
          args.some((arg) => arg.includes('generate-jitconfig'))
        ) {
          advance(5000);
          throw Object.assign(new Error('gh failed (exit 1, HTTP 503)'), props);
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
    const saved = JSON.parse(await readFile(slot, 'utf8'));
    assert.equal(saved.rejected, true);
    assert.equal(saved.uncertain, true);
  });

test('stale-window Retry-After uses rate-limit backoff in start loop', async (t) => {
  const f = await managerFixture(t);
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(Math, 'random', () => 0);
  const times = [];
  let manager;
  manager = createManager(f.config, {
    ...f,
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('generate-jitconfig'))
      ) {
        times.push(now);
        if (times.length === 2) manager.stop();
        now += 5000;
        throw Object.assign(new Error('gh failed (exit 1, HTTP 503)'), {
          status: 503,
          reset: 1005,
          retry: 60,
        });
      }
      return f.command(program, args, options);
    },
    async sleep(ms) {
      now += ms;
    },
  });
  await manager.start();
  assert.equal(times.length, 2);
  assert.equal(times[1] - times[0], 20000);
});

for (const quotaSlot of [1, 2])
  test(`quota pause and real cleanup error both surface (quota slot ${quotaSlot})`, async (t) => {
    const f = await managerFixture(t);
    for (const slot of [1, 2])
      await writeFile(
        join(f.config.stateDir, `slot-${slot}.json`),
        JSON.stringify({
          name: `ecs-qwen-trial-${slot}-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa`,
          runnerName: `ecs-qwen-trial-0${slot}-aaaaaaaa`,
          runnerId: slot,
          uncertain: false,
        }),
      );
    const manager = createManager(
      { ...f.config, slots: 2 },
      {
        ...f,
        async command(program, args, options) {
          if (program === 'docker' && args[0] === 'ps') {
            for (const slot of [1, 2]) {
              if (!args.includes(`label=qwen.slot=${slot}`)) continue;
              if (slot === quotaSlot)
                throw Object.assign(new Error('GitHub budget paused'), {
                  retryAt: 1_060_000,
                });
              throw new Error('real cleanup failure');
            }
          }
          return f.command(program, args, options);
        },
      },
    );
    await assert.rejects(manager.start({ cleanupOnly: true }), (error) => {
      assert.equal(error.message, 'real cleanup failure');
      assert.equal(error.retryAt, 1_060_000);
      assert.equal(error.quotaPaused, true);
      return true;
    });
  });

test('cleanup-only stop after runner list skips deletion', async (t) => {
  const f = await managerFixture(t);
  const slot = join(f.config.stateDir, 'slot-1.json');
  await writeFile(
    slot,
    JSON.stringify({
      name: 'ecs-qwen-trial-1-33333333-3333-4333-8333-333333333333',
      runnerName: 'ecs-qwen-trial-01-aaaaaaaa',
      runnerId: 1,
      uncertain: false,
    }),
  );
  f.setRunner({
    id: 1,
    name: 'ecs-qwen-trial-01-aaaaaaaa',
    status: 'offline',
  });
  let deletes = 0;
  let manager;
  manager = createManager(f.config, {
    ...f,
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('/actions/runners?'))
      ) {
        const result = await f.command(program, args, options);
        manager.stop();
        return result;
      }
      if (program === 'gh' && args.includes('DELETE')) deletes++;
      return f.command(program, args, options);
    },
  });
  await assert.rejects(
    manager.start({ cleanupOnly: true }),
    /Manager shutdown deadline elapsed/,
  );
  assert.equal(deletes, 0);
  assert.equal(f.runnerList().length, 1);
  assert.equal(JSON.parse(await readFile(slot, 'utf8')).runnerId, 1);
});

test('resource-anchored cleanup failure preserves quota retryAt', async (t) => {
  const f = await managerFixture(t);
  const name = 'ecs-qwen-trial-1-44444444-4444-4444-8444-444444444444';
  const slot = join(f.config.stateDir, 'slot-1.json');
  await writeFile(slot, JSON.stringify({ name, uncertain: true }));
  f.setRunner({ id: 1, name, status: 'offline' });
  f.addOrphanContainer({
    'qwen.pool': 'trial',
    'qwen.slot': '1',
    'qwen.instance': name,
  });
  f.addForeignNetwork({
    'qwen.pool': 'trial',
    'qwen.slot': '1',
    'qwen.instance': name,
  });
  f.setFailDelete(true, 429);
  f.setFailRemove(true);
  const manager = createManager(f.config, f);
  await assert.rejects(manager.start({ cleanupOnly: true }), (error) => {
    assert.equal(error.message, 'docker unavailable');
    assert.ok(error.retryAt > Date.now());
    assert.equal(error.quotaPaused, true);
    return true;
  });
});

test('resource-anchored top-level quota retryAt survives anchor creation failure', async (t) => {
  const f = await managerFixture(t);
  const name = 'ecs-qwen-trial-1-55555555-5555-4555-8555-555555555555';
  const slot = join(f.config.stateDir, 'slot-1.json');
  const retryAt = Date.now() + 60000;
  await writeFile(slot, JSON.stringify({ name, uncertain: true }));
  f.setRunner({ id: 1, name, status: 'offline' });
  f.addOrphanContainer({
    'qwen.pool': 'trial',
    'qwen.slot': '1',
    'qwen.instance': name,
  });
  f.setFailNetworkCreate(true);
  const manager = createManager(f.config, {
    ...f,
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('/actions/runners?'))
      )
        throw Object.assign(new Error('GitHub budget paused'), { retryAt });
      return f.command(program, args, options);
    },
  });
  await assert.rejects(manager.start({ cleanupOnly: true }), (error) => {
    assert.match(error.message, /network/);
    assert.equal(error.retryAt, retryAt);
    assert.equal(error.quotaPaused, true);
    return true;
  });
});

test('cleanup-only removes an orphan rejected marker with no slot state', async (t) => {
  const f = await managerFixture(t);
  const name = 'ecs-qwen-trial-1-22222222-2222-4222-8222-222222222222';
  const { createHash } = await import('node:crypto');
  const digest = createHash('sha256').update(name).digest('hex').slice(0, 16);
  const marker = join(f.config.stateDir, `slot-1.${digest}.rejected.json`);
  await writeFile(marker, JSON.stringify({ name, rejected: true }));
  const manager = createManager(f.config, f);
  await manager.start({ cleanupOnly: true });
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
});

test('zero Retry-After on a 503 JIT error does not pause quota', async (t) => {
  const f = await managerFixture(t);
  const quota = {};
  const manager = createManager(f.config, {
    ...f,
    quota,
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('generate-jitconfig'))
      )
        throw Object.assign(new Error('gh failed (exit 1, HTTP 503)'), {
          status: 503,
          retry: 0,
        });
      return f.command(program, args, options);
    },
  });
  await assert.rejects(manager.cycle(1), /JIT response was lost/);
  assert.equal(quota.until, undefined);
});

test('ownership loss keeps priority over quota without inheriting retryAt', async (t) => {
  const f = await managerFixture(t);
  for (const slot of [1, 2])
    await writeFile(
      join(f.config.stateDir, `slot-${slot}.json`),
      JSON.stringify({
        name: `ecs-qwen-trial-${slot}-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa`,
        runnerName: `ecs-qwen-trial-0${slot}-aaaaaaaa`,
        runnerId: slot,
        uncertain: false,
      }),
    );
  const manager = createManager(
    { ...f.config, slots: 2 },
    {
      ...f,
      async command(program, args, options) {
        if (program === 'docker' && args[0] === 'ps') {
          if (args.includes('label=qwen.slot=1'))
            throw Object.assign(new Error('Manager lock ownership lost'), {
              ownershipLost: true,
            });
          if (args.includes('label=qwen.slot=2'))
            throw Object.assign(new Error('GitHub budget paused'), {
              retryAt: 1_060_000,
            });
        }
        return f.command(program, args, options);
      },
    },
  );
  await assert.rejects(manager.start({ cleanupOnly: true }), (error) => {
    assert.equal(error.ownershipLost, true);
    assert.equal(error.retryAt, undefined);
    return true;
  });
});

test('multiple quota pauses and wrapped quota failure do not hide real errors', async (t) => {
  for (const slots of [3, 2]) {
    const f = await managerFixture(t);
    const count = slots;
    for (let slot = 1; slot <= count; slot++)
      await writeFile(
        join(f.config.stateDir, `slot-${slot}.json`),
        JSON.stringify({
          name: `ecs-qwen-trial-${slot}-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa`,
          runnerName: `ecs-qwen-trial-0${slot}-aaaaaaaa`,
          runnerId: slot,
          uncertain: false,
        }),
      );
    const manager = createManager(
      { ...f.config, slots: count },
      {
        ...f,
        async command(program, args, options) {
          if (program === 'docker' && args[0] === 'ps') {
            if (args.includes(`label=qwen.slot=${count}`))
              throw new Error('real cleanup failure');
            for (let slot = 1; slot < count; slot++) {
              if (!args.includes(`label=qwen.slot=${slot}`)) continue;
              if (count === 3)
                throw Object.assign(new Error('GitHub budget paused'), {
                  retryAt: 1_060_000,
                });
              throw Object.assign(
                new Error('Runner 1 deletion was rejected; retrying'),
                {
                  cause: Object.assign(new Error('gh failed'), {
                    retryAt: 1_060_000,
                  }),
                },
              );
            }
          }
          return f.command(program, args, options);
        },
      },
    );
    await assert.rejects(manager.start({ cleanupOnly: true }), (error) => {
      assert.equal(error.message, 'real cleanup failure');
      assert.equal(error.retryAt, 1_060_000);
      assert.equal(error.quotaPaused, true);
      return true;
    });
  }
});

test('normal stop surfaces paginated cleanup interruption', async (t) => {
  const f = await managerFixture(t);
  const slot = join(f.config.stateDir, 'slot-1.json');
  let manager;
  manager = createManager(
    { ...f.config, drainTimeoutSeconds: 0, shutdownGraceSeconds: 0 },
    {
      ...f,
      async command(program, args, options) {
        if (
          program === 'gh' &&
          args.some((arg) => arg.includes('/actions/runners?'))
        ) {
          const page = Number(/[?&]page=(\d+)/.exec(args.at(-1))?.[1] ?? 1);
          const runners =
            page === 1
              ? f.runnerList()
              : [{ id: 999, name: 'other', status: 'offline' }];
          const link =
            page === 1
              ? 'Link: <https://example.invalid?page=2>; rel="next"\n'
              : '';
          return `HTTP/2 200 OK\n${link}\n${JSON.stringify({
            total_count: f.runnerList().length + 1,
            runners,
          })}`;
        }
        const result = await f.command(program, args, options);
        if (program === 'docker' && args[0] === 'start') manager.stop();
        return result;
      },
    },
  );
  await assert.rejects(manager.start(), /shutdown deadline elapsed/);
  assert.equal(f.runnerList().length, 1);
  assert.equal(JSON.parse(await readFile(slot, 'utf8')).runnerId, 1);
});

test('short Retry-After with zero remaining is not stretched by reset fallback', async (t) => {
  const f = await managerFixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const quota = {};
  const manager = createManager(f.config, {
    ...f,
    quota,
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('/actions/runners?'))
      )
        return 'HTTP/2 429 Too Many Requests\nX-RateLimit-Remaining: 0\nRetry-After: 1\n\n{"runners":[],"total_count":0}';
      return f.command(program, args, options);
    },
  });
  await assert.rejects(
    manager.cleanup(1, {
      name: 'ecs-qwen-trial-1-66666666-6666-4666-8666-666666666666',
      runnerName: 'slot1',
      runnerId: 1,
    }),
    /HTTP 429/,
  );
  assert.equal(quota.until, 1_001_000);
  assert.equal(quota.resetAt, 1_001_000);
});

test('rejected cleanup ownership loss writes marker instead of shared state', async (t) => {
  const f = await managerFixture(t);
  const lock = join(f.config.stateDir, 'manager.lock');
  const slot = join(f.config.stateDir, 'slot-1.json');
  let renames = 0;
  let jitDone = false;
  const manager = createManager(f.config, {
    ...f,
    async rename(from, to) {
      renames++;
      if (renames === 2)
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      return rename(from, to);
    },
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('generate-jitconfig'))
      ) {
        jitDone = true;
        throw Object.assign(new Error('gh failed (exit 1, HTTP 422)'), {
          status: 422,
        });
      }
      if (jitDone && program === 'docker' && args[0] === 'ps')
        await writeFile(lock, '99999999:foreign\n');
      return f.command(program, args, options);
    },
  });
  await assert.rejects(manager.start(), (error) => {
    assert.equal(error.ownershipLost, true);
    return true;
  });
  await rm(lock);
  const pending = JSON.parse(await readFile(slot, 'utf8'));
  assert.equal(pending.uncertain, true);
  assert.equal(pending.rejected, undefined);
  assert.ok(
    (await readdir(f.config.stateDir)).some((name) =>
      name.endsWith('.rejected.json'),
    ),
  );
  await createManager(f.config, f).start({ cleanupOnly: true });
  await assert.rejects(readFile(slot), { code: 'ENOENT' });
});

for (const [label, buildError, expected] of [
  [
    'real cleanup error',
    () => new Error('real cleanup failure'),
    /real cleanup failure/,
  ],
  [
    'ownership loss',
    () =>
      Object.assign(new Error('Manager lock ownership lost'), {
        ownershipLost: true,
      }),
    /Manager lock ownership lost/,
  ],
  [
    'quota failure',
    () =>
      Object.assign(new Error('GitHub budget paused'), {
        retryAt: 1_060_000,
      }),
    /GitHub budget paused/,
  ],
])
  test(`cleanup-only prefers ${label} over a shutdown deadline`, async (t) => {
    const f = await managerFixture(t);
    for (const slot of [1, 2])
      await writeFile(
        join(f.config.stateDir, `slot-${slot}.json`),
        JSON.stringify({
          name: `ecs-qwen-trial-${slot}-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa`,
          runnerName: `ecs-qwen-trial-0${slot}-aaaaaaaa`,
          runnerId: slot,
          uncertain: false,
        }),
      );
    const secondFailed = Promise.withResolvers();
    let manager;
    manager = createManager(
      { ...f.config, slots: 2 },
      {
        ...f,
        async command(program, args, options) {
          if (program === 'docker' && args[0] === 'ps') {
            if (args.includes('label=qwen.slot=2')) {
              secondFailed.resolve();
              throw buildError();
            }
            if (args.includes('label=qwen.slot=1')) {
              await secondFailed.promise;
              manager.stop();
            }
          }
          return f.command(program, args, options);
        },
      },
    );
    await assert.rejects(manager.start({ cleanupOnly: true }), expected);
  });

for (const ownershipSlot of [1, 2])
  test(`cleanup-only prefers ownership loss over a real error (slot ${ownershipSlot})`, async (t) => {
    const f = await managerFixture(t);
    for (const slot of [1, 2])
      await writeFile(
        join(f.config.stateDir, `slot-${slot}.json`),
        JSON.stringify({
          name: `ecs-qwen-trial-${slot}-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa`,
          runnerName: `ecs-qwen-trial-0${slot}-aaaaaaaa`,
          runnerId: slot,
          uncertain: false,
        }),
      );
    const manager = createManager(
      { ...f.config, slots: 2 },
      {
        ...f,
        async command(program, args, options) {
          if (program === 'docker' && args[0] === 'ps') {
            for (const slot of [1, 2]) {
              if (!args.includes(`label=qwen.slot=${slot}`)) continue;
              throw slot === ownershipSlot
                ? Object.assign(new Error('Manager lock ownership lost'), {
                    ownershipLost: true,
                  })
                : new Error('real cleanup failure');
            }
          }
          return f.command(program, args, options);
        },
      },
    );
    await assert.rejects(
      manager.start({ cleanupOnly: true }),
      /Manager lock ownership lost/,
    );
  });

test('a rejected deletion keeps rate-limit metadata through the rewrap', async (t) => {
  const f = await managerFixture(t);
  const pool = { 'qwen.pool': 'trial', 'qwen.slot': '1' };
  f.addOrphanContainer({
    ...pool,
    'qwen.instance': 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
  });
  f.addOrphanContainer({
    ...pool,
    'qwen.instance': 'ecs-qwen-trial-1-bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
  });
  f.setRunner({ id: 77, name: 'ecs-qwen-trial-01-deadbeef' });
  const retryAt = Date.now() + 60_000;
  const command = (program, args, options) => {
    if (program === 'gh' && args.includes('DELETE')) {
      return Promise.reject(
        Object.assign(new Error('gh failed (exit 1, HTTP 403)'), {
          status: 403,
          limitMessage: true,
          remaining: 0,
          retryAt,
        }),
      );
    }
    return f.command(program, args, options);
  };
  await assert.rejects(
    createManager(f.config, { command }).cycle(1),
    (error) => {
      assert.equal(error.status, 403);
      assert.equal(error.limitMessage, true);
      assert.equal(error.remaining, 0);
      assert.ok(error.retryAt > Date.now());
      assert.match(error.message, /deletion was rejected/);
      return true;
    },
  );
});
