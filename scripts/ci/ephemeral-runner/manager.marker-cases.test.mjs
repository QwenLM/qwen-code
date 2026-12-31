/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { createManager } from './manager.mjs';
import { managerFixture } from './manager-test-fixture.mjs';

const first = {
  name: 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
  runnerName: 'ecs-qwen-trial-01-aaaaaaaa',
  runnerId: 1,
  rejected: true,
};
const second = {
  name: 'ecs-qwen-trial-1-bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
  runnerName: 'ecs-qwen-trial-01-bbbbbbbb',
  runnerId: 2,
  rejected: true,
};

async function writeMarker(f, marker) {
  const digest = hash('sha256', marker.name).slice(0, 16);
  const path = join(f.config.stateDir, `slot-1.${digest}.rejected.json`);
  await writeFile(path, JSON.stringify(marker));
  return path;
}

test('cleanup reconciles a marker published during another deletion before returning', async (t) => {
  const f = await managerFixture(t);
  await writeMarker(f, first);
  f.setRunner({ id: first.runnerId, name: first.runnerName });
  const manager = createManager(f.config, {
    ...f,
    async command(program, args, options) {
      if (args.includes('DELETE') && args.at(-1).endsWith('/1')) {
        f.setExtraRunners([{ id: second.runnerId, name: second.runnerName }]);
        await writeMarker(f, second);
      }
      return f.command(program, args, options);
    },
  });
  await manager.start({ cleanupOnly: true });
  assert.deepEqual(f.runnerList(), []);
  assert.equal(f.calls.filter(({ args }) => args.includes('DELETE')).length, 2);
});

for (const [label, override] of [
  ['another pool', { name: first.name.replace('trial', 'other') }],
  ['another slot', { runnerName: first.runnerName.replace('01', '02') }],
  ['an invalid runner ID', { runnerId: 0 }],
  ['an invalid schedule', { deferred: { attempts: 50 } }],
]) {
  test(`cleanup preserves a marker with ${label} without touching GitHub`, async (t) => {
    const f = await managerFixture(t);
    const marker = { ...first, ...override };
    const path = await writeMarker(f, marker);
    f.setRunner({ id: first.runnerId, name: marker.runnerName });
    const manager = createManager(f.config, f);
    await assert.rejects(
      manager.start({ cleanupOnly: true }),
      /Invalid.*marker/,
    );
    assert.equal(
      f.calls.some(({ program }) => program === 'gh'),
      false,
    );
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), marker);
  });
}

test('recovering a network label still checks the runner ID recorded by its marker', async (t) => {
  const f = await managerFixture(t);
  const path = await writeMarker(f, first);
  f.addForeignNetwork({
    'qwen.pool': f.config.poolId,
    'qwen.slot': '1',
    'qwen.instance': first.name,
  });
  f.setRunner({ id: 77, name: first.runnerName });
  const manager = createManager(f.config, f);
  await assert.rejects(
    manager.start({ cleanupOnly: true }),
    /identity mismatch/,
  );
  assert.equal(
    f.calls.some(({ args }) => args.includes('DELETE')),
    false,
  );
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), first);
});

test('a marker filed under another identity cannot settle a lost JIT', async (t) => {
  const f = await managerFixture(t);
  const slot = join(f.config.stateDir, 'slot-1.json');
  const preflight = {
    name: first.name,
    runnerName: first.runnerName,
    uncertain: true,
  };
  await writeFile(slot, JSON.stringify(preflight));
  const path = await writeMarker(f, first);
  await writeFile(path, JSON.stringify(second));
  const manager = createManager(f.config, f);
  await assert.rejects(manager.start({ cleanupOnly: true }), /Invalid.*marker/);
  assert.deepEqual(JSON.parse(await readFile(slot, 'utf8')), preflight);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), second);
  assert.equal(
    f.calls.some(({ program }) => program === 'gh'),
    false,
  );
});

for (const status of [422, 503])
  test(`HTTP ${status} with exhausted quota reconciles only possible JIT registrations`, async (t) => {
    const f = await managerFixture(t);
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
    const manager = createManager(f.config, {
      ...f,
      async command(program, args, options) {
        if (args.includes('POST')) {
          f.setRunner({ id: 77, name: JSON.parse(options.input).name });
          throw Object.assign(new Error('JIT failed'), {
            status,
            remaining: 0,
            reset: 1060,
          });
        }
        return f.command(program, args, options);
      },
    });
    await assert.rejects(manager.cycle(1), /budget paused/);
    t.mock.timers.tick(60_000);
    await createManager(f.config, f).start({ cleanupOnly: true });
    assert.deepEqual(
      f.runnerList().map((runner) => runner.id),
      status === 422 ? [77] : [],
    );
  });

test('a displaced rejected JIT cannot claim a colliding registration via its marker', async (t) => {
  const f = await managerFixture(t);
  const lock = join(f.config.stateDir, 'manager.lock');
  const manager = createManager(f.config, {
    ...f,
    async command(program, args, options) {
      if (args.includes('POST')) {
        f.setRunner({ id: 77, name: JSON.parse(options.input).name });
        await writeFile(lock, '99999999:foreign\n');
        await rm(join(f.config.stateDir, 'slot-1.json'));
        throw Object.assign(new Error('JIT rejected'), { status: 422 });
      }
      return f.command(program, args, options);
    },
  });
  await assert.rejects(manager.start(), /ownership lost/);
  await rm(lock);
  await createManager(f.config, f).start({ cleanupOnly: true });
  assert.deepEqual(
    f.runnerList().map((runner) => runner.id),
    [77],
  );
  assert.equal(
    f.calls.some(({ args }) => args.includes('DELETE')),
    false,
  );
});
