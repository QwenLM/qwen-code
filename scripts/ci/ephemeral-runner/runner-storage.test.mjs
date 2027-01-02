/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { command, createManager } from './manager.mjs';
import { runFleet } from './fleet.mjs';
import { managerFixture } from './manager-test-fixture.mjs';

async function fixture(t, mode = 'hard') {
  const f = await managerFixture(t);
  if (mode) f.config.storage = { mode, bytes: 1048576, inodes: 100 };
  const storage = {};
  const layerCalls = [];
  const probe = {
    fs: 'xfs',
    readback: '1048576',
    bytes: 200,
    upper: '"/fixture/upper"',
    inodes: 42,
    free: 80,
  };
  const deps = {
    storage,
    observeSlots: true,
    statfs: async () => ({
      bavail: 100,
      bsize: 4096,
      files: 500,
      ffree: probe.free,
    }),
    async command(program, args, options) {
      if (args[0] === 'info' && args[2].includes('DriverStatus'))
        return ['/fixture', 'overlay2', [['Backing Filesystem', probe.fs]]]
          .map((v) => JSON.stringify(v))
          .join('\n');
      if (args[0] === 'create' && probe.reject)
        throw Object.assign(new Error('docker create failed'), {
          stderr: probe.reject,
        });
      if (args[0] === 'inspect' && args[2]?.includes('StorageOpt'))
        return probe.readback;
      if (args.includes('--size')) {
        layerCalls.push(args);
        return `${probe.bytes}\n${probe.upper}`;
      }
      if (program === 'du') return `${probe.inodes}\t/fixture/upper`;
      if (args[0] === 'wait' && probe.exit) return probe.exit.promise;
      return f.command(program, args, options);
    },
  };
  return {
    ...f,
    probe,
    deps,
    layerCalls,
    manager: createManager(f.config, deps),
  };
}

test('refuses invalid local policies and unknown or unsupported hard capability before JIT', async (t) => {
  const f = await fixture(t);
  for (const storage of [
    null,
    {},
    { mode: 'hard', bytes: 0 },
    { mode: 'soft', bytes: 2, inodes: -1 },
    { mode: 'auto', bytes: 1 },
    { mode: 'soft', bytes: 1024, inode: 1 },
  ])
    assert.throws(
      () => createManager({ ...f.config, storage }),
      /storage policy/,
    );
  assert.throws(
    () =>
      createManager({
        ...f.config,
        dockerHost: 'ssh://runner-ctl@hz15',
        storage: { mode: 'soft', bytes: 1024 },
      }),
    /Invalid local storage policy/,
  );
  assert.throws(
    () =>
      createManager({
        ...f.config,
        storage: undefined,
        minFreeInodes: 0,
      }),
    /Invalid local storage policy/,
  );
  for (const fs of ['extfs', null]) {
    f.probe.fs = fs;
    const m = createManager(f.config, { ...f.deps, storage: {} });
    const report = await m.storageReport();
    assert.equal(report.quota, fs ? 'unsupported' : 'unknown');
    assert.equal(report.risk, 'quota');
    await assert.rejects(m.cycle(1), /unavailable/);
  }
  assert.ok(!f.calls.some((c) => c.program === 'gh'));
});

test('an unreadable docker info probe drains observe mode but not hard slots', async (t) => {
  const observe = await fixture(t, null);
  const observeManager = createManager(observe.config, {
    ...observe.deps,
    async command(program, args, options) {
      if (args[0] === 'info' && args[2]?.includes('DriverStatus'))
        throw new Error('daemon busy');
      return observe.deps.command(program, args, options);
    },
  });
  const observeReport = await observeManager.storageReport();
  assert.equal(observeReport.risk, 'reserve');
  assert.equal(observe.deps.storage.blocked, undefined);

  const hard = await fixture(t, 'hard');
  hard.config.minDiskBytes = 1_000_000;
  const hardManager = createManager(hard.config, {
    ...hard.deps,
    async command(program, args, options) {
      if (args[0] === 'info' && args[2]?.includes('DriverStatus'))
        throw new Error('daemon busy');
      return hard.deps.command(program, args, options);
    },
  });
  const hardReport = await hardManager.storageReport();
  assert.equal(hardReport.risk, 'quota');
  assert.equal(hard.deps.storage.blocked, undefined);
});

test('malformed Docker DriverStatus is treated as an unreadable probe', async (t) => {
  const f = await fixture(t, 'hard');
  f.config.minDiskBytes = 1_000_000;
  const manager = createManager(f.config, {
    ...f.deps,
    async command(program, args, options) {
      if (args[0] === 'info' && args[2]?.includes('DriverStatus'))
        return ['/fixture', 'overlay2', {}].map(JSON.stringify).join('\n');
      return f.deps.command(program, args, options);
    },
  });
  const report = await manager.storageReport();
  assert.equal(report.freeBytes, undefined);
  assert.equal(report.quota, 'unknown');
  assert.equal(report.risk, 'quota');
  assert.equal(f.deps.storage.blocked, undefined);
});

test('known Docker reserve shortfall outranks an unavailable hard capability', async (t) => {
  const f = await fixture(t, 'hard');
  f.config.minDiskBytes = 1_000_000;
  f.probe.fs = 'extfs';
  const manager = createManager(f.config, f.deps);
  const report = await manager.storageReport();
  assert.equal(report.quota, 'unsupported');
  assert.equal(report.freeBytes, 100 * 4096);
  assert.equal(report.risk, 'reserve');
  assert.equal(f.deps.storage.blocked, undefined);
  await assert.rejects(manager.cycle(1), /Storage admission refused: reserve/);
});

test('a mixed distribution must not silently ignore a hard policy', async (t) => {
  const f = await fixture(t);
  assert.throws(() => createManager(f.config, f), /updated fleet/);
  await assert.rejects(
    runFleet(
      f.config,
      {
        version: 1,
        nodeId: 'a',
        serverUrl: 'https://fixture.invalid',
        deviceToken: 'fake',
      },
      AbortSignal.abort(),
      { makeManager: () => ({}) },
    ),
    /updated manager/,
  );
});

test('missing Docker reserve drains the pool before registration', async (t) => {
  const f = await fixture(t, null);
  const manager = createManager(f.config, {
    ...f.deps,
    async statfs() {
      throw new Error('unreadable');
    },
  });
  await assert.rejects(manager.cycle(1), /reserve/);
  assert.equal(manager.slotUsage().draining, 1);
  assert.ok(!f.calls.some((c) => c.program === 'gh'));
});

for (const failure of [
  { reject: 'unsupported size' },
  { reject: 'Error response from daemon: unsupported size: 1048576' },
  {
    reject:
      "docker: Error response from daemon: unsupported size\nSee 'docker create --help'.",
  },
  { reject: '--storage-opt is supported only for overlay over xfs' },
  { reject: 'Error response from daemon: unsupported storage-opt.' },
  { reject: 'XFS is missing the pquota mount option' },
  {
    reject: 'Error response from daemon: XFS project quotas are not enabled',
  },
  {
    reject:
      'Error response from daemon: failed to set project quota: Invalid argument',
  },
  { readback: '1' },
  { readback: '' },
])
  test(`hard quota fails closed ${JSON.stringify(failure)}`, async (t) => {
    const f = await fixture(t);
    Object.assign(f.probe, failure);
    await assert.rejects(f.manager.cycle(1), /create failed|not confirmed/);
    assert.equal((await f.manager.storageReport()).risk, 'quota');
    assert.ok(!f.calls.some((c) => c.args[0] === 'start'));
    assert.deepEqual(f.runnerList(), []);
    assert.deepEqual(f.networkIds(), []);
  });

for (const [step, stderr] of [
  ['create', 'Cannot connect to the Docker daemon'],
  [
    'create',
    'Error response from daemon: Cannot connect to the Docker daemon at unix:///var/run/docker.sock',
  ],
  ['create', 'Error pulling image: 502 Bad Gateway'],
  [
    'create',
    'Error pulling registry.example/ci/storage-opt:latest: 502 Bad Gateway',
  ],
  [
    'create',
    'Error response from daemon: Error pulling registry.example/ci/storage-opt:latest: 502 Bad Gateway',
  ],
  [
    'create',
    `Error response from daemon: failed to resolve reference "storage-opt.example.com/ci/image@sha256:${'a'.repeat(64)}": 502 Bad Gateway`,
  ],
  [
    'create',
    'Error response from daemon: pull access denied for storage-opt, repository does not exist',
  ],
  [
    'create',
    'Error response from daemon: failed to pull "pquota:5000/ci/image": connection refused',
  ],
  ['inspect', 'connection reset by peer'],
])
  test(`hard mode retries the slot after ${stderr}`, async (t) => {
    const f = await fixture(t);
    let fail = true;
    const manager = createManager(f.config, {
      ...f.deps,
      async command(program, args, options) {
        if (
          fail &&
          args[0] === step &&
          (step === 'create' || args[2]?.includes('StorageOpt'))
        ) {
          fail = false;
          throw Object.assign(new Error('docker failed'), { stderr });
        }
        return f.deps.command(program, args, options);
      },
    });
    await assert.rejects(manager.cycle(1));
    assert.ok(!f.calls.some((c) => c.args[0] === 'start'));
    assert.deepEqual(f.runnerList(), []);
    assert.deepEqual(f.networkIds(), []);
    assert.equal(f.deps.storage.blocked, undefined);
    assert.equal(manager.slotUsage().draining, 0);
    await manager.cycle(1);
    assert.equal(f.calls.filter((c) => c.args[0] === 'start').length, 1);
  });

for (const mode of ['soft', 'hard', null, 'unreadable'])
  test(`observes live layer independently of Docker host: ${mode}`, async (t) => {
    const unreadable = mode === 'unreadable';
    const f = await fixture(t, unreadable ? null : mode);
    if (unreadable) Object.assign(f.probe, { bytes: -1, inodes: '?' });
    const ready = Promise.withResolvers();
    f.probe.exit = Promise.withResolvers();
    const manager = createManager(f.config, {
      ...f.deps,
      async sleep() {
        ready.resolve();
        await f.probe.exit.promise;
      },
    });
    const cycle = manager.cycle(1);
    await ready.promise;
    await new Promise((resolve) => setImmediate(resolve));
    const report = await manager.storageReport();
    f.probe.exit.resolve('0');
    await cycle;
    const args = f.calls.find((c) => c.args[0] === 'create').args;
    assert.equal(args.includes('--storage-opt'), mode === 'hard');
    if (mode === 'hard')
      assert.equal(args[args.indexOf('--storage-opt') + 1], 'size=1048576');
    assert.equal(report.quota, mode === 'hard' ? 'configured' : 'unknown');
    assert.equal(report.freeBytes, 409600);
    assert.equal(report.freeInodes, 80);
    assert.equal(report.peakBytes, unreadable ? undefined : 200);
    assert.equal(report.peakInodes, unreadable ? undefined : 42);
    assert.equal(report.risk, unreadable ? 'unknown' : 'none');
    assert.equal((await manager.storageReport()).peakBytes, undefined);
  });

for (const excess of [
  { bytes: 1048576 },
  { bytes: 1048577 },
  { inodes: 100 },
  { inodes: 101 },
])
  test(`soft budget at or above drains and stays blocked ${JSON.stringify(excess)}`, async (t) => {
    const f = await fixture(t, 'soft');
    Object.assign(f.probe, excess, { exit: Promise.withResolvers() });
    const manager = createManager(f.config, {
      ...f.deps,
      sleep: () => new Promise((resolve) => setImmediate(resolve)),
    });
    await manager.cycle(1);
    assert.equal(manager.slotUsage().draining, 1);
    assert.deepEqual(f.runnerList(), []);
    assert.equal(
      (await createManager(f.config, f.deps).storageReport()).risk,
      'budget',
    );
  });

test('a runtime cleanup failure keeps its slot state and retries on that slot', async (t) => {
  const f = await fixture(t, null);
  f.setRejectFirstDelete(422);
  const manager = createManager(f.config, f.deps);
  await assert.rejects(manager.cycle(1), /deletion was rejected/);
  const state = JSON.parse(
    await readFile(join(f.config.stateDir, 'slot-1.json'), 'utf8'),
  );
  assert.equal(state.runnerId, 1);
  assert.equal((await manager.storageReport()).risk, 'none');
  assert.equal(f.deps.storage.blocked, undefined);
  assert.equal(manager.slotUsage().draining, 0);
  await manager.cycle(1);
  assert.equal(
    f.calls.filter(
      (c) =>
        c.program === 'gh' &&
        c.args.includes('DELETE') &&
        c.args.includes('/repos/owner/repo/actions/runners/1'),
    ).length,
    2,
  );
  assert.deepEqual(f.runnerList(), []);
});

test('a runtime cleanup failure does not block a sibling slot or mark pool storage risk', async (t) => {
  const f = await fixture(t, null);
  f.config.slots = 2;
  f.setRejectFirstDelete(422);
  let jitRequests = 0;
  let retainedBeforeSibling;
  const manager = createManager(f.config, {
    ...f.deps,
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.includes('/repos/owner/repo/actions/runners/generate-jitconfig') &&
        ++jitRequests === 2
      )
        retainedBeforeSibling = f.runnerList().map((runner) => runner.id);
      return f.deps.command(program, args, options);
    },
  });
  await assert.rejects(manager.cycle(1), /deletion was rejected/);
  assert.deepEqual(
    f.runnerList().map((runner) => runner.id),
    [1],
  );
  assert.equal((await manager.storageReport()).risk, 'none');
  assert.equal(f.deps.storage.blocked, undefined);
  assert.equal(manager.slotUsage().draining, 0);
  await manager.cycle(2);
  assert.ok(retainedBeforeSibling?.includes(1));
  assert.equal(jitRequests, 2);
  assert.equal(
    f.calls.filter(
      (c) =>
        c.program === 'gh' &&
        c.args.includes('DELETE') &&
        c.args.includes('/repos/owner/repo/actions/runners/1'),
    ).length,
    1,
  );
});

test('a transient hard capability probe failure rejects without latching quota', async (t) => {
  const f = await fixture(t, 'hard');
  let failInfo = true;
  const manager = createManager(f.config, {
    ...f.deps,
    async command(program, args, options) {
      if (
        failInfo &&
        program === 'docker' &&
        args[0] === 'info' &&
        args[2]?.includes('DriverStatus')
      ) {
        failInfo = false;
        throw new Error('daemon busy');
      }
      return f.deps.command(program, args, options);
    },
  });
  await assert.rejects(manager.cycle(1), /Hard storage quota unavailable/);
  assert.equal(f.deps.storage.blocked, undefined);
  assert.equal((await manager.storageReport()).risk, 'none');
  await manager.cycle(1);
  assert.equal(
    f.calls.filter((c) => c.program === 'docker' && c.args[0] === 'create')
      .length,
    1,
  );
});

test('a valid prior sample survives a slow replacement scan and expires only past its new deadline', async (t) => {
  const f = await fixture(t, 'soft');
  let storageTime = 1000;
  let wall = 1_000_000;
  t.mock.method(Date, 'now', () => wall);
  const sleepStarted = Promise.withResolvers();
  let nextTick;
  f.probe.exit = Promise.withResolvers();
  const firstScanned = Promise.withResolvers();
  const secondStarted = Promise.withResolvers();
  const releaseSecond = Promise.withResolvers();
  const secondScanned = Promise.withResolvers();
  let scan = 0;
  let layerTick;
  const manager = createManager(f.config, {
    ...f.deps,
    now: () => storageTime,
    layerTimer(callback) {
      layerTick = callback;
      return () => {};
    },
    sleep() {
      sleepStarted.resolve();
      return new Promise((resolve) => {
        nextTick = resolve;
      });
    },
    async command(program, args, options) {
      if (args.includes('--size')) {
        scan++;
        if (scan === 1) return '200\n"/fixture/upper"';
        secondStarted.resolve();
        await releaseSecond.promise;
        return '300\n"/fixture/upper"';
      }
      if (program === 'du') {
        if (scan === 1) firstScanned.resolve();
        else secondScanned.resolve();
        return `${scan === 1 ? 42 : 50}\t/fixture/upper`;
      }
      return f.deps.command(program, args, options);
    },
  });
  const cycle = manager.cycle(1);
  await firstScanned.promise;
  await sleepStarted.promise;
  await new Promise((resolve) => setImmediate(resolve));
  let report = await manager.storageReport();
  assert.equal(report.peakBytes, 200);
  assert.equal(report.risk, 'none');
  wall += 10001;
  storageTime += 10001;
  layerTick();
  nextTick();
  await secondStarted.promise;
  storageTime += 6000;
  report = await manager.storageReport();
  assert.equal(report.risk, 'none');
  assert.equal(report.peakBytes, 200);
  assert.equal(f.deps.storage.blocked, undefined);
  storageTime += 10000;
  report = await manager.storageReport();
  assert.equal(report.risk, 'sampling');
  assert.equal(f.deps.storage.blocked, 'sampling');
  releaseSecond.resolve();
  await secondScanned.promise;
  await new Promise((resolve) => setImmediate(resolve));
  f.probe.exit.resolve('0');
  await cycle;
});

test('a hung replacement scan cannot roll the prior sample past its deadline', async (t) => {
  const f = await fixture(t, 'soft');
  let storageTime = 1000;
  let wall = 1_000_000;
  t.mock.method(Date, 'now', () => wall);
  const sleeps = [];
  const sleep = () => {
    const waiter = Promise.withResolvers();
    sleeps.push(waiter);
    return waiter.promise;
  };
  const nextSleep = async () => {
    while (!sleeps.length)
      await new Promise((resolve) => setImmediate(resolve));
    return sleeps.shift();
  };
  const firstScanned = Promise.withResolvers();
  const secondStarted = Promise.withResolvers();
  let scan = 0;
  let layerTick;
  f.probe.exit = Promise.withResolvers();
  const manager = createManager(f.config, {
    ...f.deps,
    now: () => storageTime,
    layerTimer(callback) {
      layerTick = callback;
      return () => {};
    },
    sleep,
    async command(program, args, options) {
      if (args.includes('--size')) {
        scan++;
        if (scan === 1) return '200\n"/fixture/upper"';
        if (scan === 2) {
          secondStarted.resolve();
          return new Promise((_, reject) => {
            options.signal?.addEventListener(
              'abort',
              () => reject(new Error('aborted')),
              { once: true },
            );
          });
        }
      }
      if (program === 'du') {
        if (scan === 1) firstScanned.resolve();
        return `42\t/fixture/upper`;
      }
      return f.deps.command(program, args, options);
    },
  });
  const cycle = manager.cycle(1);
  let pendingSleep = await nextSleep();
  await firstScanned.promise;
  await new Promise((resolve) => setImmediate(resolve));
  let report = await manager.storageReport();
  assert.equal(report.peakBytes, 200);
  assert.equal(report.risk, 'none');
  wall += 10001;
  storageTime += 10001;
  pendingSleep.resolve();
  layerTick();
  await secondStarted.promise;
  pendingSleep = await nextSleep();
  for (let i = 0; i < 3; i++) {
    wall += 10001;
    storageTime += 10001;
    layerTick();
    await new Promise((resolve) => setImmediate(resolve));
  }
  report = await manager.storageReport();
  assert.equal(scan, 2);
  assert.equal(report.peakBytes, undefined);
  assert.equal(report.risk, 'sampling');
  assert.equal(f.deps.storage.blocked, 'sampling');
  f.probe.exit.resolve('0');
  pendingSleep.resolve();
  await cycle;
});

test('a stalled health check does not let a required layer sample expire', async (t) => {
  const f = await fixture(t, 'soft');
  let now = 1000;
  let layerTick;
  t.mock.method(Date, 'now', () => now);
  const healthStarted = Promise.withResolvers();
  const releaseHealth = Promise.withResolvers();
  f.probe.exit = Promise.withResolvers();
  const manager = createManager(f.config, {
    ...f.deps,
    now: () => now,
    layerTimer(callback) {
      layerTick = callback;
      return () => {};
    },
    sleep(ms) {
      now += ms;
      return Promise.resolve();
    },
    async command(program, args, options) {
      if (program === 'gh' && args.some((arg) => arg.endsWith('/runners/1'))) {
        healthStarted.resolve();
        await releaseHealth.promise;
        return JSON.stringify({ ...f.runnerList()[0], status: 'online' });
      }
      return f.deps.command(program, args, options);
    },
  });
  const cycle = manager.cycle(1);
  await healthStarted.promise;
  for (let i = 0; i < 2; i++) {
    now += 10001;
    layerTick();
    await new Promise((resolve) => setImmediate(resolve));
  }
  const report = await manager.storageReport();
  assert.equal(report.risk, 'none');
  assert.equal(f.deps.storage.blocked, undefined);
  f.probe.exit.resolve('0');
  releaseHealth.resolve();
  await cycle;
});

test('a backward wall-clock step does not suppress the layer scan cadence', async (t) => {
  const f = await fixture(t, 'soft');
  let storageTime = 1000;
  let wall = 1_000_000;
  let layerTick;
  t.mock.method(Date, 'now', () => wall);
  const scanned = Promise.withResolvers();
  f.probe.exit = Promise.withResolvers();
  const manager = createManager(f.config, {
    ...f.deps,
    now: () => storageTime,
    layerTimer(callback) {
      layerTick = callback;
      return () => {};
    },
    async command(program, args, options) {
      if (program === 'du') scanned.resolve();
      return f.deps.command(program, args, options);
    },
    sleep: () => new Promise(() => {}),
  });
  const cycle = manager.cycle(1);
  await scanned.promise;
  await new Promise((resolve) => setImmediate(resolve));
  wall -= 20000;
  storageTime += 11001;
  layerTick();
  await new Promise((resolve) => setImmediate(resolve));
  storageTime += 5000;
  layerTick();
  const report = await manager.storageReport();
  assert.equal(report.risk, 'none');
  assert.equal(f.deps.storage.blocked, undefined);
  f.probe.exit.resolve('0');
  await cycle;
});

test('first required sample in validity is unknown; expiry latches sampling and blocks replenishment', async (t) => {
  const f = await fixture(t, 'soft');
  f.config.slots = 2;
  let now = 1000;
  const inspected = Promise.withResolvers();
  const exit = Promise.withResolvers();
  f.probe.exit = exit;
  let releaseInspect;
  const manager = createManager(f.config, {
    ...f.deps,
    now: () => now,
    async command(program, args, options) {
      if (args.includes('--size')) {
        inspected.resolve();
        return new Promise((resolve) => {
          releaseInspect = () => resolve('200\n"/fixture/upper"');
        });
      }
      return f.deps.command(program, args, options);
    },
    async sleep() {
      await exit.promise;
    },
  });
  const cycle = manager.cycle(1);
  await inspected.promise;
  await new Promise((resolve) => setImmediate(resolve));
  let report = await manager.storageReport();
  assert.equal(report.peakBytes, undefined);
  assert.equal(report.risk, 'unknown');
  assert.equal(f.deps.storage.blocked, undefined);
  now += 15001;
  await assert.rejects(manager.cycle(2), /Storage admission refused: sampling/);
  report = await manager.storageReport();
  assert.equal(report.risk, 'sampling');
  assert.equal(f.deps.storage.blocked, 'sampling');
  assert.equal(
    f.calls.filter(
      (c) =>
        c.program === 'gh' &&
        c.args.includes('/repos/owner/repo/actions/runners/generate-jitconfig'),
    ).length,
    1,
  );
  assert.equal(f.runnerList().length, 1);
  releaseInspect();
  exit.resolve('0');
  await cycle;
  assert.deepEqual(f.runnerList(), []);
  assert.deepEqual(f.networkIds(), []);
});

test('expired advisory readings stay unknown without latching', async (t) => {
  const f = await fixture(t, null);
  f.config.storage = { mode: 'hard', bytes: 1048576 };
  let now = 1000;
  const ready = Promise.withResolvers();
  f.probe.exit = Promise.withResolvers();
  const manager = createManager(f.config, {
    ...f.deps,
    now: () => now,
    async sleep() {
      ready.resolve();
      await f.probe.exit.promise;
    },
  });
  const cycle = manager.cycle(1);
  await ready.promise;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await manager.storageReport()).risk, 'none');
  now += 15001;
  const report = await manager.storageReport();
  assert.equal(report.risk, 'unknown');
  assert.equal(f.deps.storage.blocked, undefined);
  f.probe.exit.resolve('0');
  await cycle;
});

test('expired hard-mode inode readings latch sampling', async (t) => {
  const f = await fixture(t, null);
  f.config.storage = { mode: 'hard', bytes: 1048576, inodes: 100 };
  let now = 1000;
  const ready = Promise.withResolvers();
  f.probe.exit = Promise.withResolvers();
  const manager = createManager(f.config, {
    ...f.deps,
    now: () => now,
    async sleep() {
      ready.resolve();
      await f.probe.exit.promise;
    },
  });
  const cycle = manager.cycle(1);
  await ready.promise;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await manager.storageReport()).risk, 'none');
  now += 15001;
  const report = await manager.storageReport();
  assert.equal(report.risk, 'sampling');
  assert.equal(f.deps.storage.blocked, 'sampling');
  f.probe.exit.resolve('0');
  await cycle;
});

for (const withInodes of [false, true])
  test(`missing GraphDriver still reads bytes; inode budget is required=${withInodes}`, async (t) => {
    const f = await fixture(t, null);
    f.config.storage = {
      mode: 'soft',
      bytes: 1048576,
      ...(withInodes && { inodes: 100 }),
    };
    f.probe.upper = 'null';
    const ready = Promise.withResolvers();
    f.probe.exit = Promise.withResolvers();
    const manager = createManager(f.config, {
      ...f.deps,
      async sleep() {
        ready.resolve();
        await f.probe.exit.promise;
      },
    });
    const cycle = manager.cycle(1);
    await ready.promise;
    await new Promise((resolve) => setImmediate(resolve));
    const report = await manager.storageReport();
    f.probe.exit.resolve('0');
    await cycle;
    assert.ok(
      f.layerCalls.some((args) =>
        args.includes(
          '{{json .SizeRw}}\n{{with .GraphDriver}}{{json .Data.UpperDir}}{{else}}null{{end}}',
        ),
      ),
    );
    assert.equal(report.peakBytes, 200);
    assert.equal(report.peakInodes, undefined);
    if (withInodes) {
      assert.equal(report.risk, 'sampling');
      assert.equal(f.deps.storage.blocked, 'sampling');
      assert.equal(manager.slotUsage().draining, 1);
    } else {
      assert.equal(report.risk, 'unknown');
      assert.equal(f.deps.storage.blocked, undefined);
      assert.equal(manager.slotUsage().draining, 0);
    }
  });

test('soft mode missing byte reading latches sampling', async (t) => {
  const f = await fixture(t, 'soft');
  f.probe.bytes = '?';
  const ready = Promise.withResolvers();
  f.probe.exit = Promise.withResolvers();
  const manager = createManager(f.config, {
    ...f.deps,
    async sleep() {
      ready.resolve();
      await f.probe.exit.promise;
    },
  });
  const cycle = manager.cycle(1);
  await ready.promise;
  await new Promise((resolve) => setImmediate(resolve));
  const report = await manager.storageReport();
  assert.equal(report.risk, 'sampling');
  assert.equal(f.deps.storage.blocked, 'sampling');
  assert.equal(manager.slotUsage().draining, 1);
  f.probe.exit.resolve('0');
  await cycle;
});

test('a slow root read times out without granting capacity', async (t) => {
  const f = await fixture(t, null);
  const manager = createManager(f.config, {
    ...f.deps,
    statfs: () => new Promise(() => {}),
  });
  assert.equal((await manager.storageReport()).risk, 'reserve');
});

for (const failures of [1, 2, 3])
  test(`inode scan with ${failures} transient child removals`, async (t) => {
    const f = await fixture(t, 'soft');
    let attempts = 0;
    const ready = Promise.withResolvers();
    f.probe.exit = Promise.withResolvers();
    const manager = createManager(f.config, {
      ...f.deps,
      async command(program, args, options) {
        if (program === 'du') {
          if (++attempts === 3 || attempts > failures) ready.resolve();
          if (attempts <= failures)
            throw Object.assign(new Error('exit 1'), {
              exitCode: 1,
              stderr:
                "du: cannot access '/fixture/upper/file': No such file or directory",
              stdout: '1000\t/fixture/upper',
            });
        }
        return f.deps.command(program, args, options);
      },
    });
    const cycle = manager.cycle(1);
    await ready.promise;
    await new Promise((resolve) => setImmediate(resolve));
    const report = await manager.storageReport();
    f.probe.exit.resolve('0');
    await cycle;
    assert.equal(report.peakInodes, failures === 3 ? undefined : 42);
    assert.equal(report.risk, failures === 3 ? 'sampling' : 'none');
    assert.equal(attempts, Math.min(3, failures + 1));
    assert.equal(
      f.deps.storage.blocked,
      failures === 3 ? 'sampling' : undefined,
    );
  });

test(
  'file churn and a stalled inode scan do not block reports; real scan failure drains and cleans up',
  { skip: process.platform !== 'linux', timeout: 10000 },
  async (t) => {
    const f = await fixture(t, 'soft');
    const upper = join(f.config.stateDir, 'upper');
    await mkdir(upper);
    const ready = Promise.withResolvers();
    const release = Promise.withResolvers();
    const shutdown = new AbortController();
    const reports = [];
    const failures = [];
    f.probe.exit = Promise.withResolvers();
    const churn = async () => {
      await Promise.all(
        Array.from({ length: 16 }, async (_, i) => {
          const file = join(upper, String(i));
          for (let j = 0; j < 64; j++) {
            await writeFile(file, 'x');
            await rename(file, file + '.moved');
            await unlink(file + '.moved');
          }
        }),
      );
    };
    await runFleet(
      f.config,
      {
        version: 1,
        nodeId: 'a',
        serverUrl: 'https://fixture.invalid',
        deviceToken: 'fake',
      },
      shutdown.signal,
      {
        makeManager(config, deps) {
          return createManager(config, {
            ...f.deps,
            ...deps,
            sleep: () => new Promise((resolve) => setTimeout(resolve, 5)),
            async command(program, args, options) {
              if (args.includes('--size'))
                return `200\n${JSON.stringify(upper)}`;
              if (program !== 'du')
                return f.deps.command(program, args, options);
              ready.resolve();
              await release.promise;
              try {
                return await command(program, args, options);
              } catch (error) {
                failures.push(error.exitCode);
                throw error;
              }
            },
          });
        },
        async request(url, { body }) {
          reports.push(JSON.parse(body));
          return Response.json({ enabled: true });
        },
        async wait() {
          if (reports.length === 1) await ready.promise;
          if (reports.length === 3) {
            await Promise.all([
              churn(),
              (async () => {
                for (let i = 0; i < 8; i++) {
                  try {
                    await command('du', ['--inodes', '-sx', '--', upper]);
                  } catch (error) {
                    assert.equal(error.exitCode, 1);
                  }
                }
              })(),
            ]);
            await rename(upper, upper + '.gone');
            release.resolve();
          }
          if (
            reports.filter(
              (r) =>
                r.runner.state === 'stopped' &&
                r.resources.storage.risk === 'sampling',
            ).length === 2
          )
            shutdown.abort();
          await new Promise((resolve) => setTimeout(resolve, 10));
        },
      },
    );
    assert.deepEqual(
      reports.slice(1, 3).map((r) => r.runner.state),
      ['running', 'running'],
    );
    assert.equal(reports[1].resources.storage.peakInodes, undefined);
    assert.deepEqual(failures, [1, 1]);
    assert.equal(f.calls.filter((c) => c.args.includes('POST')).length, 1);
    assert.ok(f.calls.some((c) => c.args[0] === 'rm'));
    assert.deepEqual(f.runnerList(), []);
    assert.deepEqual(f.networkIds(), []);
  },
);

test('fleet drains on Docker inode pressure, refuses grants until recovery and reports cleanup failure', async (t) => {
  const f = await fixture(t, null);
  f.config.minFreeInodes = 10;
  const shutdown = new AbortController();
  const reports = [];
  let starts = 0,
    stops = 0,
    cleanup = 0;
  await runFleet(
    f.config,
    {
      version: 1,
      nodeId: 'a',
      serverUrl: 'https://fixture.invalid',
      deviceToken: 'fake',
    },
    shutdown.signal,
    {
      makeManager(config) {
        const done = Promise.withResolvers();
        return {
          storageReport: createManager(config, f.deps).storageReport,
          async start(options) {
            if (options?.cleanupOnly) {
              if ([2, 3].includes(++cleanup)) throw new Error('fixture');
              return;
            }
            starts++;
            await done.promise;
          },
          stop() {
            stops++;
            done.resolve();
          },
        };
      },
      async request(url, options) {
        reports.push(JSON.parse(options.body));
        return Response.json({ enabled: true });
      },
      async wait() {
        await new Promise((resolve) => setImmediate(resolve));
        f.probe.free = reports.length < 4 ? 5 : 80;
        if (reports.length === 5) shutdown.abort();
      },
    },
  );
  assert.deepEqual(
    reports.map((r) => r.resources.storage.risk),
    ['none', 'reserve', 'cleanup', 'reserve', 'none'],
  );
  assert.equal(reports[1].runner.state, 'draining');
  assert.equal(starts, 2);
  assert.equal(stops, 3);
});
