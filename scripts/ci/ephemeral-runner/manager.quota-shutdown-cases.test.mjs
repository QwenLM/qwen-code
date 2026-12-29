import assert from 'node:assert/strict';
import { chmod, readFile, writeFile } from 'node:fs/promises';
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
