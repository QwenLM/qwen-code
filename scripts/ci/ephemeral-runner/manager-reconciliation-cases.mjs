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
import { createManager, command } from './manager.mjs';
import { runFleet } from './fleet.mjs';

async function setup(t, fleetNodeId) {
  t.mock.timers.enable({ apis: ['Date'], now: 1000000 });
  const f = await managerFixture(t);
  const path = join(f.config.stateDir, 'slot-1.json');
  const read = async () => JSON.parse(await readFile(path, 'utf8'));
  const requests = () => f.calls.filter((c) => c.program === 'gh');
  const manager = createManager(f.config, {
    fleetNodeId,
    async command(program, args, options) {
      if (args[0] === 'wait') f.setRunner({ ...f.runnerList()[0], busy: true });
      return f.command(program, args, options);
    },
  });
  f.setRejectFirstDelete();
  await assert.rejects(manager.cycle(1), { pending: true, retryAt: 1010000 });
  assert.deepEqual(manager.cleanupStatus(), { pendingCleanup: 1 });
  assert.deepEqual(f.networkIds(), []);
  assert.ok(f.calls.some((c) => c.args[0] === 'rm'));
  const record = await read();
  assert.deepEqual(Object.keys(record).sort(), [
    'deferred',
    'name',
    'poolId',
    'repo',
    'runnerId',
    'runnerName',
    'slot',
    'uncertain',
  ]);
  const restart = (quota) =>
    createManager(f.config, { command: f.command, quota }).start({
      cleanupOnly: true,
    });
  return { f, path, read, record, requests, restart };
}

test('deferred records survive a backward clock step and reject excess retry windows', async (t) => {
  const { path, record, restart } = await setup(t);
  const at = record.deferred.updatedAt;
  await writeFile(
    path,
    JSON.stringify({
      ...record,
      deferred: {
        ...record.deferred,
        attempts: 4,
        updatedAt: at,
        retryAt: at + 60000,
      },
    }),
  );
  t.mock.timers.setTime(at - 500);
  await assert.rejects(restart(), { pending: true, retryAt: at + 60000 });
  await writeFile(
    path,
    JSON.stringify({
      ...record,
      deferred: { ...record.deferred, updatedAt: at, retryAt: at + 60001 },
    }),
  );
  await assert.rejects(restart(), /Invalid slot state/);
  const future = 9_000_000_000_000_000;
  await writeFile(
    path,
    JSON.stringify({
      ...record,
      deferred: {
        since: future,
        attempts: 1,
        updatedAt: future,
        retryAt: future + 60000,
      },
    }),
  );
  await assert.rejects(restart(), /Invalid slot state/);
});

test('rejects malformed deferred records at every validation boundary', async (t) => {
  const { path, record, restart } = await setup(t);
  const base = record.deferred;
  const day = 24 * 60 * 60 * 1000;
  const invalid = [
    { ...record, uncertain: true },
    { ...record, deferred: { ...base, updatedAt: base.since - 1 } },
    {
      ...record,
      deferred: {
        ...base,
        updatedAt: base.since + 8 * day,
        retryAt: base.since + 8 * day + 1000,
      },
    },
    {
      ...record,
      deferred: {
        ...base,
        updatedAt: undefined,
        retryAt: base.since + 8 * day,
      },
    },
    { ...record, deferred: { ...base, attempts: 0 } },
    { ...record, deferred: { ...base, attempts: 5 } },
    { ...record, deferred: { ...base, attempts: 1.5 } },
    { ...record, deferred: { ...base, retryAt: base.since } },
    {
      ...record,
      deferred: {
        since: base.since,
        attempts: 4,
        retryAt: base.since + 8 * day,
      },
    },
    {
      ...record,
      deferred: {
        since: 1,
        attempts: 4,
        retryAt: base.since + 8 * day,
      },
    },
  ];
  for (const state of invalid) {
    await writeFile(path, JSON.stringify(state));
    await assert.rejects(restart(), /Invalid slot state/);
  }
});

test('far-future deferred clocks are normalized to bounded waits', async (t) => {
  const { path, record, read, restart } = await setup(t);
  const future = 1000000 + 6 * 24 * 60 * 60 * 1000;
  for (const deferred of [
    { since: future, attempts: 1, updatedAt: future, retryAt: future + 10000 },
    { since: future, attempts: 1, retryAt: future + 10000 },
  ]) {
    await writeFile(path, JSON.stringify({ ...record, deferred }));
    await assert.rejects(restart(), { pending: true, retryAt: 1010000 });
    const saved = (await read()).deferred;
    assert.deepEqual(
      {
        since: saved.since,
        updatedAt: saved.updatedAt,
        retryAt: saved.retryAt,
      },
      { since: 1000000, updatedAt: 1000000, retryAt: 1010000 },
    );
  }
});

test('stale legacy deferred records remain recoverable after deferred rewrite', async (t) => {
  const { path, record, read, restart } = await setup(t);
  await writeFile(
    path,
    JSON.stringify({
      ...record,
      deferred: { since: 1, attempts: 1, retryAt: 10001 },
    }),
  );
  await assert.rejects(restart(), { issue: 'timeout', retryAt: 1060000 });
  assert.equal((await read()).deferred.updatedAt, 1000000);
  await assert.rejects(restart(), { issue: 'timeout', retryAt: 1060000 });
});

test('legacy deferred records from a later retry remain recoverable after upgrade', async (t) => {
  const { f, path, record, restart } = await setup(t);
  await writeFile(
    path,
    JSON.stringify({
      ...record,
      deferred: { since: 1000000, attempts: 4, retryAt: 1760000 },
    }),
  );
  t.mock.timers.tick(700000);
  await assert.rejects(restart(), { issue: 'timeout', retryAt: 1760000 });
  await writeFile(
    path,
    JSON.stringify({
      ...record,
      deferred: {
        since: 1000000,
        attempts: 4,
        retryAt: 9_000_000_000_000_000,
      },
    }),
  );
  await assert.rejects(restart(), /Invalid slot state/);
  await writeFile(
    path,
    JSON.stringify({
      ...record,
      deferred: { since: 1000000, attempts: 4, retryAt: 1760000 },
    }),
  );
  t.mock.timers.tick(60000);
  f.setRunner({ ...f.runnerList()[0], busy: false });
  await restart();
  assert.deepEqual(f.runnerList(), []);
});

test('legacy far-future retryAt is rebased to a bounded wait', async (t) => {
  const { path, record, read, restart } = await setup(t);
  const day = 24 * 60 * 60 * 1000;
  const retryAt = 7 * day + 60000;
  for (const expected of [
    { pending: true, retryAt: 1060000 },
    { issue: 'timeout', retryAt: 1060000 },
  ]) {
    await writeFile(
      path,
      JSON.stringify({
        ...record,
        deferred: {
          since: expected.pending ? 1000000 : 1,
          attempts: 4,
          retryAt: 1000000 + retryAt,
        },
      }),
    );
    await assert.rejects(restart(), expected);
    const saved = (await read()).deferred;
    assert.equal(saved.updatedAt, 1000000);
    assert.equal(saved.retryAt, 1060000);
  }
});

test('defer preserves persisted updatedAt and retryAt after rollback past since', async (t) => {
  const { f, path, record, read, restart } = await setup(t);
  await writeFile(
    path,
    JSON.stringify({
      ...record,
      deferred: {
        since: 1000000,
        attempts: 4,
        updatedAt: 1070000,
        retryAt: 1130000,
      },
    }),
  );
  t.mock.timers.setTime(1130000);
  const rolled = createManager(f.config, {
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('/actions/runners?'))
      )
        t.mock.timers.setTime(1000000);
      return f.command(program, args, options);
    },
  });
  await assert.rejects(rolled.start({ cleanupOnly: true }), {
    pending: true,
    retryAt: 1130000,
  });
  const saved = (await read()).deferred;
  assert.equal(saved.updatedAt, 1070000);
  assert.equal(saved.retryAt, 1130000);
  t.mock.timers.setTime(1130000);
  f.setRunner({ ...f.runnerList()[0], busy: false });
  await restart();
  assert.deepEqual(f.runnerList(), []);
});

test('defer clamps updatedAt when the clock rolls back past since during listRunners', async (t) => {
  const { f, read, restart } = await setup(t);
  t.mock.timers.tick(10000);
  const rolled = createManager(f.config, {
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('/actions/runners?'))
      )
        t.mock.timers.setTime(999000);
      return f.command(program, args, options);
    },
  });
  await assert.rejects(rolled.start({ cleanupOnly: true }), {
    pending: true,
    retryAt: 1020000,
  });
  const record = await read();
  assert.equal(record.deferred.updatedAt, 1000000);
  assert.equal(record.deferred.retryAt, 1020000);
  t.mock.timers.setTime(1020000);
  f.setRunner({ ...f.runnerList()[0], busy: false });
  await restart();
  assert.deepEqual(f.runnerList(), []);
});

test('new slot records are scoped before the JIT request', async (t) => {
  const f = await managerFixture(t);
  const path = join(f.config.stateDir, 'slot-1.json');
  let written;
  await createManager(f.config, {
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => String(arg).includes('generate-jitconfig'))
      )
        written = JSON.parse(await readFile(path, 'utf8'));
      return f.command(program, args, options);
    },
  }).cycle(1);
  assert.deepEqual(
    { repo: written.repo, poolId: written.poolId, slot: written.slot },
    { repo: f.config.repo, poolId: f.config.poolId, slot: 1 },
  );
  assert.ok(written.name.startsWith('ecs-qwen-trial-1-'));
  assert.ok(written.runnerName.startsWith('ecs-qwen-trial-01-'));
  assert.equal(written.uncertain, true);
  assert.ok(!Number.isNaN(Date.parse(written.createdAt)));
});

test('rejects malformed repository and pool identifiers', async (t) => {
  const f = await managerFixture(t);
  for (const repo of ['owner/..', '../repo', './repo', ['owner/repo'], null])
    assert.throws(
      () => createManager({ ...f.config, repo }),
      /Invalid manager configuration/,
    );
  for (const poolId of [1, null, '', '-pool', 'a'.repeat(41)])
    assert.throws(
      () => createManager({ ...f.config, poolId }),
      /Invalid manager configuration/,
    );
});

for (const [label, instance] of [
  ['legacy', 'ecs-qwen-trial-1-deadbeef'],
  ['foreign', 'ecs-qwen-other-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'],
]) {
  test(`mixed UUID and ${label} container labels fail closed as disagreeing`, async (t) => {
    const f = await managerFixture(t);
    const pool = { 'qwen.pool': 'trial', 'qwen.slot': '1' };
    f.addOrphanContainer({
      ...pool,
      'qwen.instance': 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
    });
    f.addOrphanContainer({
      ...pool,
      'qwen.instance': instance,
    });
    f.setRunner({ id: 77, name: 'ecs-qwen-trial-01-deadbeef' });
    await assert.rejects(
      createManager(f.config, { command: f.command }).cycle(1),
      /Orphaned resources carry no unambiguous slot identity/,
    );
    assert.equal(
      f.calls.filter((c) => c.program === 'gh' && c.args.includes('DELETE'))
        .length,
      0,
    );
  });
}

test('identity and timeout cleanup diagnoses come from the real manager', async (t) => {
  const { f, path, record } = await setup(t);
  await writeFile(path, JSON.stringify({ ...record, repo: 'other/repo' }));
  const identity = createManager(f.config, { command: f.command });
  await assert.rejects(
    identity.start({ cleanupOnly: true }),
    /Invalid slot state/,
  );
  assert.deepEqual(identity.cleanupStatus(), {
    pendingCleanup: 1,
    cleanupIssue: 'identity',
  });
  await writeFile(path, JSON.stringify(record));
  t.mock.timers.tick(600000);
  const timeout = createManager(f.config, { command: f.command });
  await assert.rejects(timeout.start({ cleanupOnly: true }), {
    issue: 'timeout',
    retryAt: 1660000,
  });
  assert.deepEqual(timeout.cleanupStatus(), {
    pendingCleanup: 1,
    cleanupIssue: 'timeout',
  });
});

test('pending settlement wait does not report the slot as failed', async (t) => {
  const { f } = await setup(t);
  const samples = [];
  let manager;
  manager = createManager(f.config, {
    command: f.command,
    sleep: async () => {
      samples.push(manager.slotUsage());
      manager.stop();
    },
  });
  await manager.start();
  assert.equal(samples.length, 1);
  assert.equal(samples[0].failed, 0);
  assert.equal(samples[0].unknown, 1);
});

test('busy 422 releases local resources, persists bounded waits and rechecks before DELETE', async (t) => {
  const { f, read, requests, restart } = await setup(t);
  for (const delay of [10, 20, 40, 60, 60, 60, 60]) {
    const before = requests().length;
    assert.equal((await read()).deferred.retryAt - Date.now(), delay * 1000);
    t.mock.timers.tick(delay * 1000 - 1);
    await assert.rejects(restart(), { pending: true });
    assert.equal(requests().length, before);
    t.mock.timers.tick(1);
    await assert.rejects(restart(), { pending: true });
    assert.equal(requests().length, before + 1);
  }
  t.mock.timers.tick(60000);
  f.setRunner({ ...f.runnerList()[0], busy: false });
  const quota = {
    left: 2,
    resetAt: Date.now() + 100000,
    until: Date.now() + 30000,
  };
  await assert.rejects(restart(quota), /budget paused/);
  assert.equal(quota.left, 2);
  t.mock.timers.tick(30000);
  await restart(quota);
  assert.equal(quota.left, 0);
  assert.deepEqual(f.runnerList(), []);
  await assert.rejects(read(), { code: 'ENOENT' });
  assert.equal(requests().filter((c) => c.args.includes('DELETE')).length, 2);
  assert.equal(requests().filter((c) => c.args.includes('POST')).length, 1);
});

test('scope, exact pair and ambiguous names fail closed on restart', async (t) => {
  const { f, path, record, requests, restart } = await setup(t);
  t.mock.timers.tick(10000);
  for (const change of [
    { repo: 'other/repo' },
    { slot: 2 },
    { poolId: 'else' },
    { deferred: {} },
    { runnerName: 'ecs-qwen-trial-02-deadbeef' },
  ]) {
    await writeFile(path, JSON.stringify({ ...record, ...change }));
    await assert.rejects(restart(), /Invalid slot state/);
  }
  assert.equal(requests().length, 3);
  await writeFile(path, JSON.stringify(record));
  for (const change of [{ id: 2 }, { name: 'ecs-qwen-trial-01' }]) {
    f.setRunner({ id: 1, name: record.runnerName, ...change });
    await assert.rejects(restart(), /identity mismatch/);
  }
  f.setExtraRunners([{ id: 2, name: record.runnerName }]);
  await assert.rejects(restart(), /identity mismatch/);
  assert.equal(requests().filter((c) => c.args.includes('DELETE')).length, 1);
});

test('ambiguous exact runner matches reject when no recorded id selects one', async (t) => {
  const { f, path } = await setup(t);
  await writeFile(
    path,
    JSON.stringify({
      repo: f.config.repo,
      poolId: f.config.poolId,
      slot: 1,
      name: 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
      runnerName: 'ecs-qwen-trial-01-deadbeef',
      uncertain: true,
    }),
  );
  f.setRunner({
    id: 1,
    name: 'ecs-qwen-trial-01-deadbeef',
    status: 'offline',
    busy: false,
  });
  f.setExtraRunners([
    { id: 2, name: 'ecs-qwen-trial-01-deadbeef', status: 'offline' },
  ]);
  const deletes = () =>
    f.calls.filter((c) => c.program === 'gh' && c.args.includes('DELETE'))
      .length;
  const before = deletes();
  const manager = createManager(f.config, { command: f.command });
  await assert.rejects(manager.cycle(1), /Ambiguous runner identity/);
  assert.equal(deletes(), before);
});

test('DELETE 422 busy body defers even when the list reports not busy', async (t) => {
  const f = await managerFixture(t);
  const path = join(f.config.stateDir, 'slot-1.json');
  await writeFile(
    path,
    JSON.stringify({
      repo: f.config.repo,
      poolId: f.config.poolId,
      slot: 1,
      name: 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
      runnerName: 'ecs-qwen-trial-01-deadbeef',
      runnerId: 1,
      uncertain: false,
    }),
  );
  f.setRunner({
    id: 1,
    name: 'ecs-qwen-trial-01-deadbeef',
    status: 'offline',
    busy: false,
  });
  await writeFile(
    join(f.config.stateDir, 'gh'),
    `#!/bin/sh
printf 'HTTP/2 422 Error\\n\\n{"message":"runner is currently running a job"}'
exit 1\n`,
    { mode: 0o755 },
  );
  const manager = createManager(f.config, {
    async command(program, args, options) {
      if (program === 'gh' && args.includes('DELETE'))
        return command('gh', [], { env: { PATH: f.config.stateDir } });
      return f.command(program, args, options);
    },
  });
  await assert.rejects(manager.cycle(1), { pending: true });
  const saved = JSON.parse(await readFile(path, 'utf8'));
  assert.ok(saved.deferred.attempts >= 1);
  assert.deepEqual(manager.cleanupStatus(), { pendingCleanup: 1 });
});

test('fleet rotation retires a deferred slot only in its recorded predecessor repository', async (t) => {
  const { f, record, requests, read } = await setup(t, 'old-node');
  const marker = join(f.config.stateDir, 'fleet-pool.json');
  const previous = { repo: record.repo, poolId: record.poolId };
  await writeFile(marker, JSON.stringify(previous));
  const next = { ...f.config, repo: 'other/project' };
  const recover = () =>
    createManager(next, { command: f.command, fleetNodeId: 'new-node' }).start({
      cleanupOnly: true,
    });
  await assert.rejects(recover(), { pending: true });
  assert.deepEqual(JSON.parse(await readFile(marker, 'utf8')), previous);
  assert.deepEqual(await read(), record);
  assert.equal(requests().length, 3);
  t.mock.timers.tick(10000);
  f.setRunner({ ...f.runnerList()[0], busy: false });
  await recover();
  assert.equal(JSON.parse(await readFile(marker, 'utf8')).repo, next.repo);
  assert.deepEqual(f.runnerList(), []);
  assert.equal(requests().length, 5);
  assert.ok(
    requests().every(
      ({ args }) =>
        args.some((arg) =>
          arg.startsWith('/repos/owner/repo/actions/runners/'),
        ) ||
        args.some((arg) =>
          arg.startsWith('/repos/owner/repo/actions/runners?'),
        ),
    ),
  );
});

test('deferred cleanup never removes another local instance in the same slot', async (t) => {
  const { f, requests, restart } = await setup(t);
  const foreign = f.addForeignNetwork({
    'qwen.pool': 'trial',
    'qwen.slot': '1',
    'qwen.instance': 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
  });
  t.mock.timers.tick(10000);
  await assert.rejects(restart(), /Local runner identity mismatch/);
  assert.deepEqual(f.networkIds(), [foreign]);
  assert.equal(requests().length, 3);
});

test('overdue settlement remains recoverable and cannot retire online runner', async (t) => {
  const { f, read, restart } = await setup(t);
  t.mock.timers.tick(600000);
  await assert.rejects(restart(), { issue: 'timeout', retryAt: 1660000 });
  assert.equal((await read()).runnerId, 1);
  await assert.rejects(restart(), { issue: 'timeout', retryAt: 1660000 });
  t.mock.timers.tick(60000);
  f.setRunner({ ...f.runnerList()[0], status: 'online', busy: false });
  await assert.rejects(restart(), /unconfirmed/);
  f.setRunner({ name: 'other', id: 2 });
  await restart();
  assert.equal(f.runnerList()[0].id, 2);
});

for (const status of [401, 403, 404, 422, 429])
  test(`HTTP ${status} alone never proves busy or absent`, async (t) => {
    const f = await managerFixture(t);
    f.setFailDelete(true, status);
    const manager = createManager(f.config, f);
    await assert.rejects(manager.cycle(1), { status });
    const record = JSON.parse(
      await readFile(join(f.config.stateDir, 'slot-1.json'), 'utf8'),
    );
    assert.equal(record.deferred, undefined);
    assert.deepEqual(manager.cleanupStatus(), {
      pendingCleanup: 1,
      ...(status !== 429 && {
        cleanupIssue: status < 410 ? 'access' : 'remote',
      }),
    });
    if (status === 404) {
      f.setListStatus(404);
      await assert.rejects(manager.start({ cleanupOnly: true }), {
        status: 404,
      });
    }
  });

test('overdue settlement still raises a stall alert', async (t) => {
  const { f } = await setup(t);
  t.mock.timers.tick(600000);
  const messages = [];
  t.mock.method(console, 'log', (message) => messages.push(String(message)));
  let manager;
  manager = createManager(
    { ...f.config, stallAlertSeconds: 1 },
    {
      command: f.command,
      sleep: async (ms) => {
        t.mock.timers.tick(ms);
        if (
          messages.some((message) => message.includes('STALL ALERT')) ||
          Date.now() >= 1_700_000
        )
          manager.stop();
      },
    },
  );
  await manager.start();
  assert.equal(
    messages.filter((message) => message.includes('STALL ALERT')).length,
    1,
  );
});

test('classifies the GitHub busy message without exposing the response', async (t) => {
  const f = await managerFixture(t);
  await writeFile(
    join(f.config.stateDir, 'gh'),
    `#!/bin/sh
printf 'HTTP/2 422 Error\\n\\n{"message":"runner private-name is currently running a job"}'
exit 1\n`,
    { mode: 0o755 },
  );
  await assert.rejects(
    command('gh', [], { env: { PATH: f.config.stateDir } }),
    (error) =>
      error.runnerBusy &&
      !`${error.message}\n${error.stack}\n${JSON.stringify(error)}`.includes(
        'private-name',
      ),
  );
});

test('shutdown during a pending settlement resolves without losing the record', async (t) => {
  const f = await managerFixture(t);
  const shutdown = new AbortController();
  const log = [];
  const bodies = [];
  t.mock.method(console, 'error', (...args) => log.push(args.join(' ')));
  let starts = 0;
  await runFleet(
    f.config,
    {
      version: 1,
      nodeId: 'local',
      serverUrl: 'https://example.invalid',
      deviceToken: 'fake',
    },
    shutdown.signal,
    {
      makeManager: () => ({
        async start() {
          starts += 1;
          throw Object.assign(new Error('Runner settlement pending'), {
            pending: true,
            retryAt: Date.now() + 10000,
          });
        },
        stop() {},
        cleanupStatus: () => ({ pendingCleanup: 1 }),
      }),
      async request(_, options) {
        bodies.push(JSON.parse(options.body));
        return Response.json({ enabled: false });
      },
      async wait() {
        shutdown.abort();
      },
    },
  );
  assert.equal(starts, 2);
  assert.equal(bodies.length, 2);
  assert.equal(bodies.at(-1).runner.state, 'draining');
  assert.deepEqual(bodies.at(-1).resources.budget, { pendingCleanup: 1 });
  assert.ok(
    log.some((line) =>
      line.includes('shutdown cleanup deferred; record retained'),
    ),
  );
});

test('shutdown aggregates a pending slot with a real cleanup failure as nonzero', async (t) => {
  const f = await managerFixture(t);
  const shutdown = new AbortController();
  let starts = 0;
  await assert.rejects(
    runFleet(
      f.config,
      {
        version: 1,
        nodeId: 'local',
        serverUrl: 'https://example.invalid',
        deviceToken: 'fake',
      },
      shutdown.signal,
      {
        makeManager: () => ({
          async start() {
            starts += 1;
            throw Object.assign(new Error('Runner settlement pending'), {
              pending: true,
              retryAt: Date.now() + 10000,
            });
          },
          stop() {},
          cleanupStatus: () => ({ pendingCleanup: 2, cleanupIssue: 'local' }),
        }),
        async request() {
          return Response.json({ enabled: false });
        },
        async wait() {
          shutdown.abort();
        },
      },
    ),
    { pending: true },
  );
  assert.equal(starts, 2);
});

test('cleanupOnly prefers a non-pending slot failure over a pending sibling', async (t) => {
  const f = await managerFixture(t);
  const now = Date.now();
  await writeFile(
    join(f.config.stateDir, 'slot-1.json'),
    JSON.stringify({
      repo: f.config.repo,
      poolId: f.config.poolId,
      slot: 1,
      name: 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
      runnerName: 'ecs-qwen-trial-01-deadbeef',
      runnerId: 1,
      uncertain: false,
      deferred: {
        since: now,
        attempts: 1,
        updatedAt: now,
        retryAt: now + 60000,
      },
    }),
  );
  await writeFile(join(f.config.stateDir, 'slot-2.json'), '{bad json');
  const manager = createManager(f.config, { command: f.command });
  await assert.rejects(
    manager.start({ cleanupOnly: true }),
    /Invalid slot state/,
  );
  assert.deepEqual(manager.cleanupStatus(), {
    pendingCleanup: 2,
    cleanupIssue: 'identity',
  });
});

test('cleanup failure logs the concrete error without leaking it into budget', async (t) => {
  const f = await managerFixture(t);
  const shutdown = new AbortController();
  const log = [];
  const bodies = [];
  t.mock.method(console, 'error', (...args) => log.push(args.join(' ')));
  const message =
    'Pool contains resources outside configured slots; reconcile before starting';
  let starts = 0;
  await runFleet(
    f.config,
    {
      version: 1,
      nodeId: 'local',
      serverUrl: 'https://example.invalid',
      deviceToken: 'fake',
    },
    shutdown.signal,
    {
      makeManager: () => ({
        async start() {
          starts += 1;
          if (starts === 1) throw new Error(message);
        },
        stop() {},
        cleanupStatus: () => ({}),
      }),
      async request(_, options) {
        bodies.push(JSON.parse(options.body));
        return Response.json({ enabled: false });
      },
      async wait() {
        shutdown.abort();
      },
    },
  );
  assert.equal(bodies.length, 1);
  assert.deepEqual(bodies[0].resources.budget, { cleanupFailed: true });
  assert.ok(log.some((line) => line.includes(message)));
});

for (const risk of ['budget', 'sampling'])
  test(
    `storage ${risk} drains before 422 and survives restart, quota cooldown and uncertain release`,
    { timeout: 5000 },
    async (t) => {
      t.mock.timers.enable({ apis: ['Date'], now: 1000000 });
      const f = await managerFixture(t);
      f.config.storage = { mode: 'soft', bytes: 1024 };
      f.config.observeJobs = true;
      const path = join(f.config.stateDir, 'slot-1.json');
      const storage = {};
      let limited = false;
      const deps = {
        fleetNodeId: 'local',
        storage,
        observeSlots: true,
        statfs: async () => ({ bavail: 100, bsize: 4096 }),
        sleep: () => new Promise((resolve) => setImmediate(resolve)),
        async command(program, args, options) {
          if (args[0] === 'info') return '"/fixture"\n"overlay2"\n[]';
          if (args[0] === 'wait')
            return new Promise((resolve) =>
              options.signal.addEventListener('abort', () => resolve('0')),
            );
          if (args.includes('--size')) {
            f.setRunner({
              ...f.runnerList()[0],
              status: 'offline',
              busy: true,
            });
            if (risk === 'sampling') throw new Error('probe failed');
            return '1025\nnull';
          }
          if (limited && program === 'gh') {
            limited = false;
            throw Object.assign(new Error('limited'), {
              status: 429,
              retry: 30,
            });
          }
          return f.command(program, args, options);
        },
      };
      f.setRejectFirstDelete(422);
      const manager = createManager(f.config, deps);
      await manager.start();
      assert.equal(storage.blocked, risk);
      assert.equal(manager.slotUsage().draining, 1);
      assert.deepEqual(manager.cleanupStatus(), { pendingCleanup: 1 });
      const record = JSON.parse(await readFile(path, 'utf8'));
      assert.equal(record.deferred.retryAt, 1010000);
      assert.deepEqual(f.networkIds(), []);
      const rm = f.calls.findIndex((c) => c.args[0] === 'rm');
      const net = f.calls.findIndex(
        (c) => c.args[0] === 'network' && c.args[1] === 'rm',
      );
      const del = f.calls.findIndex((c) => c.args.includes('DELETE'));
      assert.ok(rm >= 0 && rm < net && net < del);
      const runner = f.runnerList()[0];
      const shutdown = new AbortController();
      const reports = [];
      limited = true;
      await runFleet(
        f.config,
        {
          version: 1,
          nodeId: 'local',
          serverUrl: 'https://example.invalid',
          deviceToken: 'fake',
        },
        shutdown.signal,
        {
          makeManager: (config, shared) =>
            createManager(config, { ...deps, ...shared, storage }),
          async request(_, options) {
            reports.push(JSON.parse(options.body));
            return Response.json({ enabled: true });
          },
          async wait() {
            switch (reports.length) {
              case 1:
                t.mock.timers.tick(10000);
                break;
              case 2:
                t.mock.timers.tick(29999);
                break;
              case 3:
                t.mock.timers.tick(1);
                f.setRunner({ ...runner, id: 2, busy: false });
                break;
              case 4:
                f.setRunner({ ...runner, status: undefined, busy: false });
                break;
              case 5:
                f.setRunner({ ...runner, busy: undefined });
                break;
              case 6:
                f.setRunner({ ...runner, busy: false });
                break;
              default:
                shutdown.abort();
            }
          },
        },
      );
      assert.deepEqual(
        reports.map((r) => r.runner.state),
        [...Array(6).fill('draining'), 'stopped'],
      );
      assert.deepEqual(
        reports.map((r) => r.resources.budget?.cleanupIssue),
        [
          undefined,
          undefined,
          undefined,
          'identity',
          'remote',
          'remote',
          undefined,
        ],
      );
      assert.deepEqual(
        reports.slice(0, 3).map((r) => r.resources.budget.cooldownMs),
        [undefined, 30000, 1],
      );
      for (const report of reports.slice(0, 3)) {
        assert.equal(report.resources.storage.risk, risk);
        assert.equal(report.resources.budget.pendingCleanup, 1);
        assert.equal(report.resources.budget.cleanupFailed, undefined);
      }
      assert.equal(reports.at(-1).resources.storage.risk, risk);
      assert.deepEqual(
        f.calls
          .filter((c) => c.program === 'gh' && c.args.includes('-X'))
          .map((c) => c.args.find((arg) => arg.startsWith('/repos/'))),
        [
          '/repos/owner/repo/actions/runners/generate-jitconfig',
          '/repos/owner/repo/actions/runners/1',
          '/repos/owner/repo/actions/runners/1',
        ],
      );
      assert.deepEqual(f.runnerList(), []);
      await assert.rejects(readFile(path), { code: 'ENOENT' });
    },
  );

test('fleet keeps the last pending cleanup evidence when a later probe fails early', async (t) => {
  const f = await managerFixture(t);
  const shutdown = new AbortController();
  const reports = [];
  let starts = 0;
  await runFleet(
    f.config,
    {
      version: 1,
      nodeId: 'local',
      serverUrl: 'https://example.invalid',
      deviceToken: 'fake',
    },
    shutdown.signal,
    {
      makeManager: () => ({
        async start() {
          starts++;
          if (starts === 1)
            throw Object.assign(new Error('pending'), {
              pending: true,
              retryAt: Date.now() + 1000,
            });
          if (starts === 2) throw new Error('docker daemon unavailable');
        },
        stop() {},
        cleanupStatus: () => (starts === 1 ? { pendingCleanup: 1 } : {}),
      }),
      async request(_, options) {
        reports.push(JSON.parse(options.body));
        return Response.json({ enabled: false });
      },
      async wait() {
        if (reports.length === 2) shutdown.abort();
      },
    },
  );
  assert.deepEqual(reports[0].resources.budget, { pendingCleanup: 1 });
  assert.deepEqual(reports[1].resources.budget, {
    pendingCleanup: 1,
    cleanupFailed: true,
  });
});

test('fleet carries running-manager cleanup evidence into the next failed reconciliation', async (t) => {
  const f = await managerFixture(t);
  const shutdown = new AbortController();
  const reports = [];
  let managers = 0;
  await runFleet(
    f.config,
    {
      version: 1,
      nodeId: 'local',
      serverUrl: 'https://example.invalid',
      deviceToken: 'fake',
    },
    shutdown.signal,
    {
      makeManager: () => {
        const index = managers++;
        return {
          async start(options) {
            if (index === 0 || (index === 3 && options)) return;
            throw new Error('docker daemon unavailable');
          },
          stop() {},
          cleanupStatus: () =>
            index === 0 ? { pendingCleanup: 1, cleanupIssue: 'access' } : {},
        };
      },
      async request(_, options) {
        reports.push(JSON.parse(options.body));
        return Response.json({ enabled: reports.length === 1 });
      },
      async wait() {
        if (reports.length === 1) {
          await new Promise((resolve) => setTimeout(resolve, 0));
        } else {
          shutdown.abort();
        }
      },
    },
  );
  assert.equal(reports[0].runner.state, 'stopped');
  assert.equal(reports[1].runner.state, 'draining');
  assert.deepEqual(reports[1].resources.budget, {
    pendingCleanup: 1,
    cleanupIssue: 'access',
    cleanupFailed: true,
  });
});

test('fleet stays draining through settlement and failed local removal', async (t) => {
  const { f, record } = await setup(t, 'local');
  const shutdown = new AbortController();
  const reports = [];
  f.addForeignNetwork({
    'qwen.pool': record.poolId,
    'qwen.slot': '1',
    'qwen.instance': record.name,
  });
  f.setFailNetworkRemove(true);
  await runFleet(
    f.config,
    {
      version: 1,
      nodeId: 'local',
      serverUrl: 'https://example.invalid',
      deviceToken: 'fake',
    },
    shutdown.signal,
    {
      makeManager: (config, deps) =>
        createManager(config, { ...deps, command: f.command }),
      async request(_, options) {
        reports.push(JSON.parse(options.body));
        return Response.json({ enabled: reports.length < 3 });
      },
      async wait() {
        if (reports.length === 1) f.setFailNetworkRemove(false);
        if (reports.length === 2) {
          t.mock.timers.tick(10000);
          f.setRunner({ ...f.runnerList()[0], busy: false });
        }
        if (reports.length === 3) shutdown.abort();
      },
    },
  );
  assert.deepEqual(
    reports.map((r) => r.runner.state),
    ['draining', 'draining', 'stopped'],
  );
  assert.deepEqual(
    reports.map((r) => r.resources.budget),
    [
      { pendingCleanup: 1, cleanupIssue: 'local', cleanupFailed: true },
      { pendingCleanup: 1 },
      undefined,
    ],
  );
  assert.ok(!JSON.stringify(reports).includes(record.runnerName));
});
