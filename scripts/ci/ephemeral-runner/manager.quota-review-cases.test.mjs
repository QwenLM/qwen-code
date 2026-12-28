import assert from 'node:assert/strict';
import { chmod, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { managerFixture } from './manager-test-fixture.mjs';
import { createManager } from './manager.mjs';

function clock(t) {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  return (ms) => t.mock.timers.tick(ms);
}

for (const status of [429, 422])
  test(`ownership loss during rejected JIT (${status}) leaves a recoverable slot`, async (t) => {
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
    if (status === 429) {
      await assert.rejects(readFile(slot), { code: 'ENOENT' });
    } else {
      assert.equal(JSON.parse(await readFile(slot, 'utf8')).rejected, true);
    }
    await rm(lock);
    await createManager(f.config, f).start({ cleanupOnly: true });
  });

for (const [label, advanceMs, expectedPages, expectsError] of [
  ['before', 0, [1, 2], false],
  ['after', 60001, [1], true],
])
  test(`pagination shutdown deadline ${label} grace`, async (t) => {
    const f = await managerFixture(t);
    const advance = clock(t);
    const listed = [];
    const deletes = [];
    const manager = createManager(
      { ...f.config, shutdownGraceSeconds: 60 },
      {
        ...f,
        async command(program, args, options) {
          if (
            program === 'gh' &&
            args.some((arg) => arg.includes('/actions/runners?'))
          ) {
            const page = Number(/[?&]page=(\d+)/.exec(args.at(-1))?.[1] ?? 1);
            listed.push(page);
            if (page === 1)
              return 'HTTP/2 200 OK\nLink: <https://example.invalid?page=2>; rel="next"\n\n{"total_count":2,"runners":[{"id":1,"name":"slot1"}]}';
            return 'HTTP/2 200 OK\n\n{"total_count":2,"runners":[{"id":2,"name":"slot2"}]}';
          }
          if (program === 'gh' && args.includes('DELETE')) {
            deletes.push(1);
            return '';
          }
          return f.command(program, args, options);
        },
      },
    );
    manager.stop();
    advance(advanceMs);
    const state = {
      name: 'ecs-qwen-trial-01-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
      runnerName: 'slot1',
      runnerId: 1,
    };
    if (expectsError) {
      await assert.rejects(
        manager.cleanup(1, state),
        /shutdown deadline elapsed/,
      );
    } else {
      await manager.cleanup(1, state);
      assert.equal(deletes.length, 1);
    }
    assert.deepEqual(listed, expectedPages);
  });

test('positive remaining inside reserve falls back without reset header', async (t) => {
  const f = await managerFixture(t);
  clock(t);
  const quota = {};
  let leftAtList;
  let jitCalls = 0;
  const manager = createManager(f.config, {
    ...f,
    quota,
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('generate-jitconfig'))
      ) {
        jitCalls++;
        const result = await f.command(program, args, options);
        return `HTTP/2 201 Created\nX-RateLimit-Remaining: 2\n\n${result}`;
      }
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('/actions/runners?'))
      )
        leftAtList ??= quota.left;
      return f.command(program, args, options);
    },
  });
  await manager.cycle(1);
  assert.equal(leftAtList, 1);
  assert.equal(quota.resetAt, 1_030_000);
  await assert.rejects(manager.cycle(1), /budget paused/);
  assert.equal(jitCalls, 1);
});

for (const [label, payload] of [
  [
    'empty page with next',
    'HTTP/2 200 OK\nLink: <https://example.invalid?page=2>; rel="next"\n\n{"total_count":0,"runners":[]}',
  ],
  ['negative total', 'HTTP/2 200 OK\n\n{"total_count":-1,"runners":[]}'],
])
  test(`runner scan rejects ${label} after one request`, async (t) => {
    const f = await managerFixture(t);
    let lists = 0;
    let deletes = 0;
    const manager = createManager(f.config, {
      ...f,
      async command(program, args, options) {
        if (
          program === 'gh' &&
          args.some((arg) => arg.includes('/actions/runners?'))
        ) {
          lists++;
          return payload;
        }
        if (program === 'gh' && args.includes('DELETE')) {
          deletes++;
          return '';
        }
        return f.command(program, args, options);
      },
    });
    await assert.rejects(
      manager.cleanup(1, {
        name: 'ecs-qwen-trial-01-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
        runnerName: 'slot1',
        runnerId: 1,
      }),
      /Invalid GitHub runner list/,
    );
    assert.equal(lists, 1);
    assert.equal(deletes, 0);
  });

for (const [label, props] of [
  ['422 limit marker', { status: 422, limitMessage: true, retry: 60 }],
  ['503 Retry-After', { status: 503, retry: 60 }],
])
  test(`${label} pauses the whole pool`, async (t) => {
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
        )
          throw Object.assign(new Error('limited'), props);
        return f.command(program, args, options);
      },
    });
    await assert.rejects(manager.cycle(1), (error) => {
      assert.equal(error.retryAt, 1_060_000);
      return true;
    });
    assert.equal(quota.until, 1_060_000);
    await assert.rejects(manager.cycle(2), /budget paused/);
  });

test('failed slot-record removal preserves the rate-limit error', async (t) => {
  const f = await managerFixture(t);
  const dir = f.config.stateDir;
  const manager = createManager(f.config, {
    ...f,
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('generate-jitconfig'))
      ) {
        await chmod(dir, 0o500);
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
      assert.ok(error.retryAt > 0);
      return true;
    });
  } finally {
    await chmod(dir, 0o700);
  }
});

test('multi-slot exhaustion staggers wake times', async (t) => {
  const f = await managerFixture(t);
  const advance = clock(t);
  const rolls = [0, 0.5];
  t.mock.method(Math, 'random', () => rolls.shift() ?? 0.5);
  const times = [];
  let wakes = 0;
  const manager = createManager(
    { ...f.config, slots: 2 },
    {
      ...f,
      async command(program, args, options) {
        if (
          program === 'gh' &&
          args.some((arg) => arg.includes('generate-jitconfig'))
        ) {
          times.push(Date.now());
          if (Date.now() > 1_000_000 && ++wakes >= 2) manager.stop();
          throw Object.assign(new Error('limited'), {
            status: 403,
            remaining: 0,
            reset: 1005,
            limitMessage: true,
          });
        }
        return f.command(program, args, options);
      },
      async sleep(ms) {
        advance(ms);
      },
    },
  );
  await manager.start();
  const after = times.filter((time) => time > 1_000_000);
  assert.equal(after.length, 2);
  assert.notEqual(after[0], after[1]);
  assert.ok(Math.abs(after[0] - after[1]) >= 1000);
});

test('fixture does not record a phantom runner on rejected JIT', async (t) => {
  const f = await managerFixture(t);
  f.setJitStatus(422);
  const manager = createManager(f.config, f);
  await assert.rejects(manager.cycle(1));
  assert.deepEqual(f.runnerList(), []);
});

test('fixture serves single-runner GET for health checks', async (t) => {
  const f = await managerFixture(t);
  f.setRunner({
    id: 7,
    name: 'ecs-qwen-trial-01-abcdef12',
    status: 'online',
  });
  const runner = JSON.parse(
    await f.command('gh', ['api', '/repos/owner/repo/actions/runners/7']),
  );
  assert.equal(runner.id, 7);
  assert.equal(runner.status, 'online');
  await assert.rejects(
    f.command('gh', ['api', '/repos/owner/repo/actions/runners/8']),
    (error) => error.status === 404,
  );
});
