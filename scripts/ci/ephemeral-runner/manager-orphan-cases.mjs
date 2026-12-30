/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { managerFixture } from './manager-test-fixture.mjs';
import { createManager } from './manager.mjs';

const labels = {
  'qwen.pool': 'trial',
  'qwen.slot': '1',
  'qwen.instance': 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
};
const runner = { id: 77, name: 'ecs-qwen-trial-01-deadbeef' };
const otherLabels = {
  ...labels,
  'qwen.instance': 'ecs-qwen-trial-1-bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
};

for (const [scenario, instances, networkLabels, failed] of [
  ['container only', [labels], null, 0],
  ['shared identity', [labels], labels, 0],
  ['distinct network', [labels], otherLabels, 1],
  ['two containers', [labels, otherLabels], labels, 1],
]) {
  test(`failed label inspection preserves every orphan identity (${scenario})`, async (t) => {
    const f = await managerFixture(t);
    const ids = instances.map((instance) => f.addOrphanContainer(instance));
    if (networkLabels) ids.push(f.addForeignNetwork(networkLabels));
    f.setRunner(runner);
    if (instances.includes(otherLabels) || networkLabels === otherLabels)
      f.setExtraRunners([{ id: 78, name: 'ecs-qwen-trial-01-beef5678' }]);
    const manager = createManager(f.config, {
      async command(program, args, options) {
        if (
          program === 'docker' &&
          args.at(-1) === ids[failed] &&
          args.some((arg) => arg.includes('qwen.instance'))
        )
          throw new Error('temporary inspect failure');
        return f.command(program, args, options);
      },
    });

    await assert.rejects(
      manager.start({ cleanupOnly: true }),
      /inspect failure/,
    );
    assert.deepEqual(manager.cleanupStatus(), {
      pendingCleanup: 1,
      cleanupIssue: 'local',
    });
    assert.ok(
      !f.calls.some((c) => c.program === 'gh' || c.args.includes('rm')),
    );

    const restart = createManager(f.config, { command: f.command });
    await restart.start({ cleanupOnly: true });
    assert.deepEqual(f.runnerList(), []);
    assert.deepEqual(f.networkIds(), []);
    assert.ok(!f.calls.some((c) => c.args.includes('POST')));
  });
}

for (const status of ['online', undefined, null]) {
  test(`multi-identity sweep keeps anchors until offline (status ${status})`, async (t) => {
    const f = await managerFixture(t);
    f.addOrphanContainer(labels);
    f.addOrphanContainer(otherLabels);
    f.setRunner({ ...runner, status, busy: true });
    if (status === 'online') {
      f.addForeignNetwork(labels);
      f.setExtraRunners([{ id: 78, name: 'ecs-qwen-trial-01-beef5678' }]);
    }
    const manager = createManager(f.config, { command: f.command });
    await assert.rejects(manager.cycle(1), /Runner status unconfirmed/);
    assert.equal(manager.cleanupStatus().cleanupIssue, 'identity');
    assert.equal(f.calls.filter((c) => c.args[0] === 'rm').length, 2);
    const anchors = f.networkIds();
    assert.equal(anchors.length, 2);
    assert.ok(
      (await readdir(f.config.logDir)).some((name) =>
        name.includes('-orphan-'),
      ),
      'container diagnostics are exported before removal',
    );

    await assert.rejects(manager.cycle(1), /Runner status unconfirmed/);
    assert.deepEqual(f.networkIds(), anchors);
    assert.ok(!f.calls.some((c) => c.args.includes('DELETE')));
    assert.ok(!f.calls.some((c) => c.args.includes('POST')));

    f.setRunner({ ...runner, status: 'offline', busy: false });
    await manager.start({ cleanupOnly: true });
    assert.deepEqual(f.runnerList(), []);
    assert.deepEqual(f.networkIds(), []);
    assert.deepEqual(manager.cleanupStatus(), {});
  });
}

test('duplicate orphan identities create only one network anchor each', async (t) => {
  const f = await managerFixture(t);
  f.addOrphanContainer(labels);
  f.addOrphanContainer(labels);
  f.addOrphanContainer(otherLabels);
  f.setRunner({ ...runner, status: 'online' });
  const manager = createManager(f.config, { command: f.command });
  await assert.rejects(manager.cycle(1), /Runner status unconfirmed/);
  assert.equal(f.networkIds().length, 2);
});

test('anchored cleanup fails when a container survives a successful rm', async (t) => {
  const f = await managerFixture(t);
  f.addOrphanContainer(labels);
  f.addOrphanContainer(otherLabels);
  f.setRunner({ ...runner, status: 'online' });
  f.setKeepContainerAfterRemove(true);
  const manager = createManager(f.config, { command: f.command });
  await assert.rejects(manager.cycle(1), /Container cleanup failed/);
  assert.equal(f.networkIds().length, 2);
});

test('a malformed legacy prefix label still sweeps its offline registration', async (t) => {
  const f = await managerFixture(t);
  f.addOrphanContainer({
    ...labels,
    'qwen.instance': 'ecs-qwen-trial-1-deadbeef',
  });
  f.setRunner({
    id: 77,
    name: 'ecs-qwen-trial-01-deadbeef',
    status: 'offline',
  });
  const manager = createManager(f.config, { command: f.command });
  await manager.cycle(1);
  assert.ok(
    f.calls.some(
      (c) =>
        c.program === 'gh' &&
        c.args.includes('DELETE') &&
        c.args.includes('/repos/owner/repo/actions/runners/77'),
    ),
    'offline registration under the slot prefix is swept',
  );
});

test('blocked orphan sweep keeps labelled networks as retry anchors', async (t) => {
  const f = await managerFixture(t);
  f.addOrphanContainer({
    ...labels,
    'qwen.instance': 'ecs-qwen-other-1-deadbeef',
  });
  const network = f.addForeignNetwork(labels);
  f.setRunner(runner);
  const manager = createManager(f.config, { command: f.command });
  await assert.rejects(
    manager.cycle(1),
    /Orphaned resources carry no unambiguous/,
  );
  assert.deepEqual(f.networkIds(), [network]);
});

test('identity-less sweep refuses duplicate registration names before DELETE', async (t) => {
  const f = await managerFixture(t);
  f.addOrphanContainer(labels);
  f.addOrphanContainer(otherLabels);
  f.setRunner({ ...runner, status: 'offline' });
  f.setExtraRunners([{ id: 78, name: runner.name }]);
  const manager = createManager(f.config, { command: f.command });
  await assert.rejects(manager.cycle(1), /Ambiguous runner identity/);
  assert.ok(
    !f.calls.some((c) => c.program === 'gh' && c.args.includes('DELETE')),
  );
});

test('legacy unscoped slot state still rejects foreign local resource labels', async (t) => {
  const f = await managerFixture(t);
  f.addOrphanContainer(otherLabels);
  await writeFile(
    join(f.config.stateDir, 'slot-1.json'),
    JSON.stringify({
      name: labels['qwen.instance'],
      runnerName: runner.name,
      runnerId: 77,
      uncertain: false,
    }),
  );
  const manager = createManager(f.config, { command: f.command });
  await assert.rejects(manager.cycle(1), /Local runner identity mismatch/);
  assert.equal(manager.cleanupStatus().cleanupIssue, 'identity');
  assert.ok(!f.calls.some((c) => c.program === 'docker' && c.args[0] === 'rm'));
});

test('a failed multi-identity runner list is a remote failure', async (t) => {
  const f = await managerFixture(t);
  f.addOrphanContainer(labels);
  f.addOrphanContainer(otherLabels);
  f.setListStatus(503);
  const manager = createManager(f.config, { command: f.command });
  await assert.rejects(manager.cycle(1), { status: 503 });
  assert.equal(manager.cleanupStatus().cleanupIssue, 'remote');
});

for (const count of [1, 2]) {
  test(`Docker errors stay local during orphan recovery (identities: ${count})`, async (t) => {
    const f = await managerFixture(t);
    f.addOrphanContainer(labels);
    if (count === 2) f.addOrphanContainer(otherLabels);
    f.setRunner({ ...runner, status: 'online' });
    const manager = createManager(f.config, { command: f.command });

    f.setFailNetworkCreate(true);
    await assert.rejects(manager.cycle(1), /network creation failed/);
    assert.equal(manager.cleanupStatus().cleanupIssue, 'local');
    assert.ok(!f.calls.some((c) => c.args.includes('rm')));

    f.setFailNetworkCreate(false);
    f.setFailRemove(true);
    await assert.rejects(manager.cycle(1), /docker unavailable/);
    assert.equal(manager.cleanupStatus().cleanupIssue, 'local');
    assert.equal(f.networkIds().length, count);

    f.setFailRemove(false);
    await assert.rejects(manager.cycle(1), /unconfirmed|not reported offline/);
    assert.equal(manager.cleanupStatus().cleanupIssue, 'identity');

    f.setRunner({ ...runner, status: 'offline' });
    f.setFailNetworkRemove(true);
    await assert.rejects(manager.cycle(1), /network removal failed/);
    assert.equal(manager.cleanupStatus().cleanupIssue, 'local');
    assert.deepEqual(f.runnerList(), []);
    await assert.rejects(manager.cycle(1), /network removal failed/);
    assert.equal(manager.cleanupStatus().cleanupIssue, 'local');
  });
}
