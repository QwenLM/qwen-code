import assert from 'node:assert/strict';
import { readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { managerFixture as fixture } from './manager-test-fixture.mjs';
import { command, createManager } from './manager.mjs';

const name = 'qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const runnerName = 'ecs-qwen-trial-01-deadbeef';

async function stateFixture(t) {
  const f = await fixture(t);
  await writeFile(
    join(f.config.stateDir, 'slot-1.json'),
    JSON.stringify({ name, runnerName, runnerId: 42, uncertain: false }),
  );
  return f;
}

test('preserves gh stderr diagnostics when stdout has no HTTP head', async (t) => {
  const f = await fixture(t);
  await writeFile(
    join(f.config.stateDir, 'gh'),
    '#!/bin/sh\necho "gh: API rate limit exceeded" >&2\nexit 1\n',
    { mode: 0o755 },
  );
  await assert.rejects(
    command('gh', ['api', '/repos/owner/repo/actions/runners'], {
      env: {
        ...process.env,
        PATH: `${f.config.stateDir}:${process.env.PATH}`,
      },
    }),
    (error) => {
      assert.match(error.stderr, /API rate limit exceeded/);
      assert.equal(error.limitMessage, true);
      return true;
    },
  );
});

test('rejects an empty runner page that still advertises a next page', async (t) => {
  const f = await stateFixture(t);
  let pages = 0;
  const command = (program, args, options) => {
    if (
      program === 'gh' &&
      args.some((arg) => arg.includes('/actions/runners?'))
    ) {
      pages += 1;
      if (pages === 1)
        return 'HTTP/2 200 OK\nLink: <https://example.invalid>; rel="next"\n\n{"runners":[],"total_count":1}';
      return `HTTP/2 200 OK\n\n{"runners":[{"id":42,"name":"${runnerName}"}],"total_count":1}`;
    }
    return f.command(program, args, options);
  };
  await assert.rejects(
    createManager(f.config, { command }).cycle(1),
    /Invalid GitHub runner list/,
  );
  assert.equal(pages, 1);
});

test('rejects a runner list that omits rows from total_count', async (t) => {
  const f = await stateFixture(t);
  const command = (program, args, options) => {
    if (
      program === 'gh' &&
      args.some((arg) => arg.includes('/actions/runners?'))
    )
      return `HTTP/2 200 OK\n\n{"runners":[{"id":42,"name":"${runnerName}"}],"total_count":2}`;
    return f.command(program, args, options);
  };
  await assert.rejects(
    createManager(f.config, { command }).cycle(1),
    /Incomplete GitHub runner list/,
  );
});

test('rejects a runner list without total_count', async (t) => {
  const f = await stateFixture(t);
  const command = (program, args, options) => {
    if (
      program === 'gh' &&
      args.some((arg) => arg.includes('/actions/runners?'))
    )
      return `HTTP/2 200 OK\n\n{"runners":[{"id":42,"name":"${runnerName}"}]}`;
    return f.command(program, args, options);
  };
  await assert.rejects(
    createManager(f.config, { command }).cycle(1),
    /Invalid GitHub runner list/,
  );
});

test('losing ownership during a fleet marker write preserves the successor record and removes the temp file', async (t) => {
  const f = await fixture(t);
  const marker = join(f.config.stateDir, 'fleet-pool.json');
  const lock = join(f.config.stateDir, 'manager.lock');
  const publish = t.mock.fn(rename);
  const manager = createManager(f.config, {
    fleetNodeId: 'worker',
    rename: publish,
    command: f.command,
    async writeFile(...args) {
      await writeFile(...args);
      await writeFile(lock, '99999999:foreign\n');
      await writeFile(marker, 'successor');
    },
  });
  await assert.rejects(manager.cycle(1), /Manager lock ownership lost/);
  assert.equal(publish.mock.callCount(), 0);
  assert.equal(await readFile(marker, 'utf8'), 'successor');
  assert.equal(await readFile(lock, 'utf8'), '99999999:foreign\n');
  assert.ok(
    !(await readdir(f.config.stateDir)).some((p) => p.endsWith('.tmp')),
  );
  assert.ok(!f.calls.some((c) => c.args.includes('POST')));
});

test('a scoped slot requires a runner name before reconciliation', async (t) => {
  const f = await fixture(t);
  const slot = join(f.config.stateDir, 'slot-1.json');
  const record = JSON.stringify({
    name,
    repo: f.config.repo,
    poolId: f.config.poolId,
    slot: 1,
    uncertain: true,
  });
  await writeFile(slot, record);
  await assert.rejects(createManager(f.config, f).cycle(1), {
    message: `Invalid slot state in ${slot}; manual reconciliation required`,
  });
  assert.equal(await readFile(slot, 'utf8'), record);
  assert.ok(!f.calls.some((call) => call.program === 'gh'));
});

test('only a complete instance label identifies diagnostics after slot state is lost', async (t) => {
  for (const [instance, expected, blocked] of [
    [name, name, false],
    [`ecs-${name}`, `ecs-${name}`, false],
    [name.slice(0, -1), 'qwen-trial-1-orphan', true],
    [`${name}a`, 'qwen-trial-1-orphan', true],
  ]) {
    const f = await fixture(t);
    const id = f.addOrphanContainer({
      'qwen.pool': f.config.poolId,
      'qwen.slot': '1',
      'qwen.instance': instance,
    });
    const cleanup = createManager(f.config, f).cleanup(1);
    if (blocked) {
      await assert.rejects(
        cleanup,
        /Orphaned resources carry no unambiguous slot identity/,
      );
      assert.equal(
        f.calls.some((call) => call.program === 'gh'),
        false,
      );
    } else {
      await cleanup;
    }
    const file = join(f.config.logDir, `${expected}-${id.slice(0, 12)}.log`);
    assert.equal(await readFile(file, 'utf8'), 'runner log');
  }
});

test('a deterministic JIT rejection stays recoverable after failed cleanup', async (t) => {
  const f = await fixture(t);
  let rejectJit = true;
  let failList = true;
  const command = (program, args, options) => {
    const path = args.find((arg) => arg.startsWith('/'));
    if (program === 'gh' && rejectJit && path?.includes('generate-jitconfig')) {
      rejectJit = false;
      return Promise.reject(
        Object.assign(new Error('gh failed (exit 1, HTTP 422)'), {
          status: 422,
        }),
      );
    }
    if (
      program === 'gh' &&
      failList &&
      args.some((arg) => arg.includes('/actions/runners?'))
    )
      return Promise.reject(new Error('list failed'));
    return f.command(program, args, options);
  };
  const manager = createManager(f.config, { command });
  await assert.rejects(manager.cycle(1), /list failed/);
  const state = JSON.parse(
    await readFile(join(f.config.stateDir, 'slot-1.json'), 'utf8'),
  );
  assert.equal(state.rejected, true);
  failList = false;
  await manager.cycle(1);
  await assert.rejects(readFile(join(f.config.stateDir, 'slot-1.json')), {
    code: 'ENOENT',
  });
});

test('a refused generate-jitconfig clears its slot state without deleting a runner', async (t) => {
  const f = await fixture(t);
  f.setJitStatus(403);
  await assert.rejects(
    createManager(f.config, { command: f.command }).cycle(1),
    (error) => error.status === 403 && !error.retryAt,
  );
  await assert.rejects(readFile(join(f.config.stateDir, 'slot-1.json')), {
    code: 'ENOENT',
  });
  assert.equal(f.calls.filter((call) => call.program === 'gh').length, 1);
  assert.equal(
    f.calls.filter(
      (call) => call.program === 'gh' && call.args.includes('DELETE'),
    ).length,
    0,
  );
  assert.deepEqual(f.runnerList(), []);
});

test('starts two slots concurrently with distinct registrations', async (t) => {
  const f = await fixture(t);
  const exit = Promise.withResolvers();
  let started = 0;
  let manager;
  let fallback;
  const command = (program, args, options) => {
    if (program === 'docker' && args[0] === 'wait') return exit.promise;
    if (program === 'docker' && args[0] === 'start') {
      started += 1;
      if (started === 2) {
        clearTimeout(fallback);
        manager.stop();
        exit.resolve('0');
      }
    }
    return f.command(program, args, options);
  };
  manager = createManager({ ...f.config, slots: 2 }, { command });
  fallback = setTimeout(() => {
    manager.stop();
    exit.resolve('0');
  }, 1000);
  try {
    await manager.start();
  } finally {
    clearTimeout(fallback);
  }
  assert.equal(started, 2);
  const registrations = f.calls.filter(
    (call) =>
      call.program === 'gh' &&
      call.args.some((arg) => arg.includes('/generate-jitconfig')),
  );
  assert.equal(registrations.length, 2);
  const names = registrations.map(
    (call) => JSON.parse(call.options.input).name,
  );
  assert.equal(new Set(names).size, 2);
  const deleted = f.calls
    .filter((call) => call.program === 'gh' && call.args.includes('DELETE'))
    .map((call) => call.args.find((arg) => arg.startsWith('/')))
    .sort();
  assert.deepEqual(deleted, [
    '/repos/owner/repo/actions/runners/1',
    '/repos/owner/repo/actions/runners/2',
  ]);
  assert.deepEqual(f.runnerList(), []);
});
