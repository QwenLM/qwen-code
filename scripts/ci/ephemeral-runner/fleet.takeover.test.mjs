/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { createManager } from './manager.mjs';
import { leaveFleetSlot, managerFixture } from './manager-test-fixture.mjs';

test('a local standalone manager retires a previous fleet before taking over', async (t) => {
  const f = await leaveFleetSlot(t);
  await assert.rejects(
    createManager({ ...f.config, dockerHost: 'ssh://runner@host' }, f).start({
      cleanupOnly: true,
    }),
    /local Docker daemon/,
  );
  assert.deepEqual(f.calls, []);
  const recover = () => createManager(f.config, f).start({ cleanupOnly: true });
  await assert.rejects(recover(), /docker unavailable/);
  assert.ok((await readdir(f.config.stateDir)).includes('fleet-pool.json'));
  f.setFailRemove(false);
  await recover();
  assert.deepEqual(f.runnerList(), []);
  assert.deepEqual(f.networkIds(), []);
  assert.equal(await f.command('docker', ['ps']), '');
  const files = await readdir(f.config.stateDir);
  assert.ok(!files.includes('slot-1.json'));
  assert.ok(!files.includes('fleet-pool.json'));
});

test('standalone takeover removes the fleet marker even when the pool ID matches', async (t) => {
  const f = await leaveFleetSlot(t);
  const marker = join(f.config.stateDir, 'fleet-pool.json');
  const saved = await readFile(marker, 'utf8');
  const { repo, poolId } = JSON.parse(saved);
  const recover = () =>
    createManager({ ...f.config, repo, poolId }, f).start({
      cleanupOnly: true,
    });
  await assert.rejects(recover(), /docker unavailable/);
  assert.equal(await readFile(marker, 'utf8'), saved);
  f.setFailRemove(false);
  await recover();
  assert.deepEqual(f.runnerList(), []);
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
});

test('cleanup identifies and preserves a slot requiring manual reconciliation', async (t) => {
  const f = await managerFixture(t);
  const slot = join(f.config.stateDir, 'slot-2.json');
  for (const text of ['{', '{"name":"foreign"}']) {
    await writeFile(slot, text);
    await assert.rejects(
      createManager(f.config, f).start({ cleanupOnly: true }),
      /Invalid slot state.*slot-2\.json.*manual reconciliation/,
    );
    assert.equal(await readFile(slot, 'utf8'), text);
  }
});

test('a single fleet cycle retains the previous pool until cleanup succeeds', async (t) => {
  const f = await managerFixture(t);
  const identity = join(f.config.stateDir, 'fleet-pool.json');
  const previous = createManager(f.config, { ...f, fleetNodeId: 'old' });
  f.setFailRemove(true);
  await assert.rejects(previous.cycle(1), /docker unavailable/);
  const original = await readFile(identity, 'utf8');
  const next = createManager(
    { ...f.config, repo: 'new/repo' },
    { ...f, fleetNodeId: 'new' },
  );
  f.calls.length = 0;
  f.setFailRemove(false);
  f.setFailDelete(true);
  await assert.rejects(
    next.start({ cleanupOnly: true }),
    /deletion was rejected/,
  );
  assert.equal(await readFile(identity, 'utf8'), original);
  assert.ok(!f.calls.some((c) => c.args.includes('POST')));
  f.setFailDelete(false);
  await next.start({ cleanupOnly: true });
  assert.deepEqual(f.runnerList(), []);
  const replacement = JSON.parse(await readFile(identity, 'utf8'));
  assert.equal(replacement.repo, 'new/repo');
  assert.notEqual(replacement.poolId, JSON.parse(original).poolId);
  await next.cycle(1);
  assert.ok(
    f.calls.some((c) =>
      c.args.includes('/repos/new/repo/actions/runners/generate-jitconfig'),
    ),
  );
});
