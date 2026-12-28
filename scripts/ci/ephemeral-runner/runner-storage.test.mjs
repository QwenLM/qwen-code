import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { command, createManager } from './manager.mjs';
import { runFleet } from './fleet.mjs';
import { managerFixture } from './manager-test-fixture.mjs';

async function fixture(t, mode = 'hard') {
  const f = await managerFixture(t);
  if (mode) f.config.storage = { mode, bytes: 1048576, inodes: 100 };
  const storage = {};
  const probe = {
    fs: 'xfs',
    readback: '1048576',
    bytes: 200,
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
        throw new Error('unsupported size');
      if (args[0] === 'inspect' && args[2]?.includes('StorageOpt'))
        return probe.readback;
      if (args.includes('--size')) return `${probe.bytes}\n"/fixture/upper"`;
      if (program === 'du') return `${probe.inodes}\t/fixture/upper`;
      if (args[0] === 'wait' && probe.exit) return probe.exit.promise;
      return f.command(program, args, options);
    },
  };
  return { ...f, probe, deps, manager: createManager(f.config, deps) };
}

test('refuses invalid local policies and unknown or unsupported hard capability before JIT', async (t) => {
  const f = await fixture(t);
  for (const storage of [
    null,
    {},
    { mode: 'hard', bytes: 0 },
    { mode: 'soft', bytes: 2, inodes: -1 },
    { mode: 'auto', bytes: 1 },
  ])
    assert.throws(
      () => createManager({ ...f.config, storage }),
      /storage policy/,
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

for (const failure of [{ reject: true }, { readback: '1' }, { readback: '' }])
  test(`hard quota fails closed ${JSON.stringify(failure)}`, async (t) => {
    const f = await fixture(t);
    Object.assign(f.probe, failure);
    await assert.rejects(f.manager.cycle(1), /unsupported size|not confirmed/);
    assert.equal((await f.manager.storageReport()).risk, 'quota');
    assert.ok(!f.calls.some((c) => c.args[0] === 'start'));
    assert.deepEqual(f.runnerList(), []);
    assert.deepEqual(f.networkIds(), []);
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

for (const excess of [{ bytes: 1048577 }, { inodes: 101 }])
  test(`soft budget drains and stays blocked ${JSON.stringify(excess)}`, async (t) => {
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

test('a slow root read times out without granting capacity', async (t) => {
  const f = await fixture(t, null);
  const manager = createManager(f.config, {
    ...f.deps,
    statfs: () => new Promise(() => {}),
  });
  assert.equal((await manager.storageReport()).risk, 'reserve');
});

test('a transient inode failure retries once without latching', async (t) => {
  const f = await fixture(t, 'soft');
  let attempts = 0;
  const ready = Promise.withResolvers();
  f.probe.exit = Promise.withResolvers();
  const manager = createManager(f.config, {
    ...f.deps,
    async command(program, args, options) {
      if (program === 'du') {
        if (++attempts === 1)
          throw Object.assign(new Error('exit 1'), { exitCode: 1 });
        ready.resolve();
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
  assert.equal(report.peakInodes, 42);
  assert.equal(attempts, 2);
  assert.equal(f.deps.storage.blocked, undefined);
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
  assert.equal(stops, 2);
});
