import assert from 'node:assert/strict';
import { readFile, readdir, rename, utimes, writeFile } from 'node:fs/promises';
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

test('downsized standalone takeover retires slot two before starting the same pool', async (t) => {
  const f = await fixture(t);
  const fleet = createManager(
    { ...f.config, slots: 2 },
    { ...f, fleetNodeId: 'worker' },
  );
  f.setFailRemove(true);
  await assert.rejects(fleet.cycle(2), /docker unavailable/);
  const marker = join(f.config.stateDir, 'fleet-pool.json');
  const { repo, poolId } = JSON.parse(await readFile(marker, 'utf8'));
  const slot = join(f.config.stateDir, 'slot-2.json');
  const previous = JSON.parse(await readFile(slot, 'utf8'));
  assert.equal(previous.poolId, poolId);
  assert.equal(previous.runnerName, f.runnerList()[0].name);
  assert.equal(f.runnerList().length, 1);
  f.setFailRemove(false);
  const starts = [];
  const standalone = createManager(
    { ...f.config, repo, poolId, slots: 1 },
    {
      ...f,
      async command(program, args, options) {
        if (program === 'docker' && args[0] === 'start') {
          starts.push(f.runnerList().map((runner) => runner.name));
          standalone.stop();
        }
        return f.command(program, args, options);
      },
    },
  );
  const timeout = setTimeout(() => standalone.stop(), 5000);
  try {
    await standalone.start();
  } finally {
    clearTimeout(timeout);
  }
  assert.equal(starts.length, 1);
  assert.equal(starts[0].length, 1);
  assert.notEqual(starts[0][0], previous.runnerName);
  await assert.rejects(readFile(slot), { code: 'ENOENT' });
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
  assert.deepEqual(f.runnerList(), []);
  assert.deepEqual(f.networkIds(), []);
  assert.equal(await f.command('docker', ['ps']), '');
});

test('a cleanup probe leaves an unmarked state directory unclaimed', async (t) => {
  const f = await fixture(t);
  await createManager(f.config, { ...f, fleetNodeId: 'worker' }).start({
    cleanupOnly: true,
  });
  await assert.rejects(readFile(join(f.config.stateDir, 'fleet-pool.json')), {
    code: 'ENOENT',
  });
});

test('an unmarked fleet cleanup probe does not reactivate a retired pool', async (t) => {
  const f = await fixture(t);
  const fleet = () => createManager(f.config, { ...f, fleetNodeId: 'worker' });
  const marker = join(f.config.stateDir, 'fleet-pool.json');
  const archive = join(f.config.stateDir, 'retired-fleet-pools.json');
  await fleet().cycle(1);
  const { poolId } = JSON.parse(await readFile(marker, 'utf8'));
  await writeFile(
    join(f.config.logDir, 'qwen-' + poolId + '-1-orphan-container.log'),
    'diagnostic',
  );
  await createManager(f.config, f).start({ cleanupOnly: true });
  await fleet().start({ cleanupOnly: true });
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
  assert.deepEqual(JSON.parse(await readFile(archive, 'utf8')), [poolId]);
});

test('standalone takeover keeps its own active pool out of retired diagnostics', async (t) => {
  const f = await fixture(t);
  const poolId = 'fleet-' + 'a'.repeat(32);
  const older = 'fleet-' + 'b'.repeat(32);
  const marker = join(f.config.stateDir, 'fleet-pool.json');
  const archive = join(f.config.stateDir, 'retired-fleet-pools.json');
  await writeFile(
    marker,
    JSON.stringify({ repo: f.config.repo, poolId, retiredPools: [older] }),
  );
  for (const id of [poolId, older])
    await writeFile(
      join(f.config.logDir, 'qwen-' + id + '-1-orphan-container.log'),
      'diagnostic',
    );
  await createManager({ ...f.config, poolId }, f).start({ cleanupOnly: true });
  assert.deepEqual(JSON.parse(await readFile(archive, 'utf8')), [older]);
});

test('standalone restarts prune only diagnostics inherited from the previous fleet', async (t) => {
  const f = await fixture(t);
  const poolId = 'fleet-' + 'a'.repeat(32);
  const older = 'fleet-' + 'b'.repeat(32);
  const marker = join(f.config.stateDir, 'fleet-pool.json');
  const archive = join(f.config.stateDir, 'retired-fleet-pools.json');
  await writeFile(
    marker,
    JSON.stringify({ repo: f.config.repo, poolId, retiredPools: [older] }),
  );
  const log = (id) =>
    join(f.config.logDir, 'qwen-' + id + '-1-orphan-container.log');
  const foreign = log('fleet-' + 'c'.repeat(32));
  const paths = [log(poolId), log(older), foreign];
  for (const file of paths) await writeFile(file, 'diagnostic');
  const cleanup = () => createManager(f.config, f).start({ cleanupOnly: true });
  await cleanup();
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
  const past = new Date(Date.now() - 8 * 86400000);
  for (const file of paths) await utimes(file, past, past);
  await cleanup();
  for (const file of [log(poolId), log(older), archive]) {
    await assert.rejects(readFile(file), { code: 'ENOENT' });
  }
  assert.equal(await readFile(foreign, 'utf8'), 'diagnostic');
});

test('a failed diagnostics handoff preserves both records for retry', async (t) => {
  const f = await fixture(t);
  const marker = join(f.config.stateDir, 'fleet-pool.json');
  const archive = join(f.config.stateDir, 'retired-fleet-pools.json');
  const poolId = 'fleet-' + 'd'.repeat(32);
  const older = 'fleet-' + 'e'.repeat(32);
  const saved = JSON.stringify({ repo: f.config.repo, poolId });
  await writeFile(marker, saved);
  await writeFile(archive, JSON.stringify([older]));
  for (const id of [poolId, older]) {
    await writeFile(
      join(f.config.logDir, 'qwen-' + id + '-1-orphan-container.log'),
      'diagnostic',
    );
  }
  await assert.rejects(
    createManager(f.config, {
      ...f,
      async rename() {
        throw new Error('archive unavailable');
      },
    }).start({ cleanupOnly: true }),
    /archive unavailable/,
  );
  assert.equal(await readFile(marker, 'utf8'), saved);
  assert.deepEqual(JSON.parse(await readFile(archive, 'utf8')), [older]);
  await createManager(f.config, f).start({ cleanupOnly: true });
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
  assert.deepEqual(JSON.parse(await readFile(archive, 'utf8')).sort(), [
    poolId,
    older,
  ]);
});

for (const fleet of [false, true]) {
  test(`a displaced ${fleet ? 'fleet' : 'standalone'} manager preserves its successor's pool records`, async (t) => {
    const f = await fixture(t);
    const marker = join(f.config.stateDir, 'fleet-pool.json');
    const archive = join(f.config.stateDir, 'retired-fleet-pools.json');
    const lock = join(f.config.stateDir, 'manager.lock');
    const poolId = 'fleet-' + 'd'.repeat(32);
    const older = 'fleet-' + 'e'.repeat(32);
    await writeFile(marker, JSON.stringify({ repo: f.config.repo, poolId }));
    await writeFile(archive, JSON.stringify([older]));
    await writeFile(
      join(f.config.logDir, 'qwen-' + older + '-1-orphan-container.log'),
      'diagnostic',
    );
    const source = fleet ? archive : marker;
    const before = await readFile(source, 'utf8');
    const manager = createManager(f.config, {
      ...f,
      ...(fleet && { fleetNodeId: 'worker' }),
      async rename(from, to) {
        await rename(from, to);
        if (to === (fleet ? marker : archive)) {
          await writeFile(lock, '99999999:foreign\n');
        }
      },
    });
    await assert.rejects(
      manager.start({ cleanupOnly: true }),
      /Manager lock ownership lost/,
    );
    assert.equal(await readFile(lock, 'utf8'), '99999999:foreign\n');
    assert.equal(await readFile(source, 'utf8'), before);
  });
}

test('validates retired pool IDs and carries their logs back into fleet mode', async (t) => {
  const f = await fixture(t);
  const archive = join(f.config.stateDir, 'retired-fleet-pools.json');
  const marker = join(f.config.stateDir, 'fleet-pool.json');
  const fleet = () => createManager(f.config, { ...f, fleetNodeId: 'worker' });
  for (const data of ['{', '{}', '["other"]']) {
    await writeFile(archive, data);
    await assert.rejects(fleet().cycle(1), {
      message: `Invalid fleet pool state in ${archive}; manual reconciliation required`,
    });
    assert.equal(await readFile(archive, 'utf8'), data);
  }
  const id = 'fleet-' + 'c'.repeat(32);
  await writeFile(archive, JSON.stringify([id]));
  await writeFile(
    join(f.config.logDir, 'qwen-' + id + '-1-orphan-container.log'),
    'diagnostic',
  );
  await fleet().start({ cleanupOnly: true });
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
  await fleet().cycle(1);
  assert.deepEqual(JSON.parse(await readFile(marker, 'utf8')).retiredPools, [
    id,
  ]);
  await assert.rejects(readFile(archive), { code: 'ENOENT' });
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
