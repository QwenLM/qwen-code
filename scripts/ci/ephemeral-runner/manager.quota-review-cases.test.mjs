/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {
  chmod,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { managerFixture } from './manager-test-fixture.mjs';
import { createManager } from './manager.mjs';

function clock(t) {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  return (ms) => t.mock.timers.tick(ms);
}

const STALL_ERROR_MESSAGE = 'gh failed (exit 1, HTTP 403)';

for (const status of [429, 422, 403])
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
    const pending = JSON.parse(await readFile(slot, 'utf8'));
    assert.equal(pending.uncertain, true);
    assert.equal(pending.rejected, undefined);
    await rm(lock);
    await createManager(f.config, f).start({ cleanupOnly: true });
    await assert.rejects(readFile(slot), { code: 'ENOENT' });
    assert.deepEqual(
      (await readdir(f.config.stateDir)).filter((name) =>
        name.endsWith('.rejected.json'),
      ),
      [],
    );
  });

test('ownership loss with failed rejected marker save retries the anchor', async (t) => {
  const f = await managerFixture(t);
  const lock = join(f.config.stateDir, 'manager.lock');
  const slot = join(f.config.stateDir, 'slot-1.json');
  let markerRenames = 0;
  const manager = createManager(f.config, {
    ...f,
    async rename(from, to) {
      if (to.endsWith('.rejected.json') && ++markerRenames === 1)
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      return rename(from, to);
    },
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('generate-jitconfig'))
      ) {
        await writeFile(lock, '99999999:foreign\n');
        throw Object.assign(new Error('gh failed (exit 1, HTTP 422)'), {
          status: 422,
        });
      }
      return f.command(program, args, options);
    },
  });
  await assert.rejects(manager.start(), /Manager lock ownership lost/);
  const pending = JSON.parse(await readFile(slot, 'utf8'));
  assert.equal(pending.uncertain, true);
  assert.equal(pending.rejected, undefined);
  const markers = (await readdir(f.config.stateDir)).filter((name) =>
    name.endsWith('.rejected.json'),
  );
  assert.equal(markerRenames, 2);
  assert.equal(markers.length, 1);
  const marker = JSON.parse(
    await readFile(join(f.config.stateDir, markers[0]), 'utf8'),
  );
  assert.equal(marker.rejected, true);
  assert.equal(marker.runnerName, pending.runnerName);
  await rm(lock);
  await createManager(f.config, f).start({ cleanupOnly: true });
  await assert.rejects(readFile(slot), { code: 'ENOENT' });
  assert.deepEqual(
    (await readdir(f.config.stateDir)).filter((name) =>
      name.endsWith('.rejected.json'),
    ),
    [],
  );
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
  await assert.rejects(readFile(join(f.config.stateDir, 'slot-1.json')), {
    code: 'ENOENT',
  });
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

for (const [label, props, expectedRetryAt] of [
  ['422 limit marker', { status: 422, limitMessage: true }, 1_015_000],
  ['500 limit marker', { status: 500, limitMessage: true }, 1_015_000],
  ['503 Retry-After', { status: 503, retry: 60 }, 1_060_000],
])
  test(`${label} pauses the whole pool`, async (t) => {
    const f = await managerFixture(t);
    clock(t);
    t.mock.method(Math, 'random', () => 0);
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
      assert.equal(error.retryAt, expectedRetryAt);
      return true;
    });
    const preflightFile = join(f.config.stateDir, 'slot-1.json');
    assert.equal(
      JSON.parse(await readFile(preflightFile, 'utf8')).rejected,
      true,
    );
    assert.equal(quota.until, expectedRetryAt);
    await assert.rejects(manager.cycle(2), /budget paused/);
  });

test('failed slot-record removal preserves the rate-limit error and recovers next cycle', async (t) => {
  if (process.getuid?.() === 0)
    return t.skip('requires non-root chmod enforcement');
  const f = await managerFixture(t);
  const dir = f.config.stateDir;
  const advance = clock(t);
  let writeFailure = true;
  const manager = createManager(f.config, {
    ...f,
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('generate-jitconfig'))
      ) {
        if (writeFailure) {
          writeFailure = false;
          await chmod(dir, 0o500);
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
      assert.equal(error.retryAt, 1_005_000);
      return true;
    });
  } finally {
    await chmod(dir, 0o700);
  }
  advance(5000);
  await assert.rejects(manager.cycle(1), (error) => {
    assert.equal(error.status, 429);
    assert.ok(error.retryAt > 1_005_000);
    return true;
  });
});

test('multi-slot exhaustion staggers wake times', async (t) => {
  const f = await managerFixture(t);
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  const rolls = [0, 0.5];
  t.mock.method(Math, 'random', () => rolls.shift() ?? 0.5);
  const attempts = new Map();
  const timers = [];
  let finished = false;
  let manager;
  async function sleep(ms) {
    if (finished) return;
    await new Promise((resolve) => timers.push({ at: now + ms, resolve }));
  }
  async function drive() {
    let spins = 0;
    while (!finished) {
      await new Promise((resolve) => setImmediate(resolve));
      if (finished) break;
      // Advance only after both slots have parked, so they observe the same
      // reset instant regardless of how their startup microtasks interleave.
      if (timers.length < 2) {
        if (++spins > 10000) throw new Error('slot timers stalled');
        continue;
      }
      spins = 0;
      const nextAt = Math.min(...timers.map((timer) => timer.at));
      now = nextAt;
      const due = timers.filter((timer) => timer.at === nextAt);
      for (let i = timers.length - 1; i >= 0; i--)
        if (timers[i].at === nextAt) timers.splice(i, 1);
      for (const timer of due) timer.resolve();
    }
    for (const timer of timers.splice(0)) timer.resolve();
  }
  manager = createManager(
    { ...f.config, slots: 2 },
    {
      ...f,
      async command(program, args, options) {
        if (
          program === 'gh' &&
          args.some((arg) => arg.includes('generate-jitconfig'))
        ) {
          if (now >= 1_005_000) {
            const slot = JSON.parse(options.input).name.match(
              /-(\d+)-[0-9a-f]{8}$/,
            )?.[1];
            if (!attempts.has(slot)) {
              attempts.set(slot, now);
              if (attempts.size === 2) {
                finished = true;
                manager.stop();
              }
            }
            // A plain failure after the reset must not extend the shared
            // cooldown and hide the other slot's staggered wake.
            throw new Error('post-reset probe');
          }
          throw Object.assign(new Error('limited'), {
            status: 403,
            remaining: 0,
            reset: 1005,
            limitMessage: true,
          });
        }
        return f.command(program, args, options);
      },
      sleep,
    },
  );
  await Promise.all([manager.start(), drive()]);
  assert.deepEqual(
    [...attempts.values()].sort((a, b) => a - b),
    [1_005_000, 1_007_500],
  );
});

test('a long quota cooldown does not raise a stall alert on wake', async (t) => {
  const f = await managerFixture(t);
  await writeFile(join(f.config.stateDir, 'flock'), '#!/bin/sh\nexec cat\n', {
    mode: 0o755,
  });
  const previousPath = process.env.PATH;
  process.env.PATH = `${f.config.stateDir}:${previousPath}`;
  t.after(() => {
    process.env.PATH = previousPath;
  });
  const messages = [];
  t.mock.method(console, 'log', (message) => messages.push(String(message)));
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(Math, 'random', () => 0);
  let jits = 0;
  const manager = createManager(
    { ...f.config, stallAlertSeconds: 20 },
    {
      ...f,
      async command(program, args, options) {
        if (
          program === 'gh' &&
          args.some((arg) => arg.includes('generate-jitconfig'))
        ) {
          jits++;
          if (jits === 2) manager.stop();
          throw Object.assign(
            new Error(STALL_ERROR_MESSAGE),
            jits === 1
              ? { status: 403, remaining: 0, reset: 1030, limitMessage: true }
              : { status: 403 },
          );
        }
        return f.command(program, args, options);
      },
      async sleep(ms) {
        now += ms;
      },
    },
  );
  await manager.start();
  assert.equal(jits, 2);
  assert.equal(
    messages.filter((message) => message.includes('STALL ALERT')).length,
    0,
  );
});

test('a quota failure entering cooldown does not alert on prior failures', async (t) => {
  const f = await managerFixture(t);
  await writeFile(join(f.config.stateDir, 'flock'), '#!/bin/sh\nexec cat\n', {
    mode: 0o755,
  });
  const previousPath = process.env.PATH;
  process.env.PATH = `${f.config.stateDir}:${previousPath}`;
  t.after(() => {
    process.env.PATH = previousPath;
  });
  const messages = [];
  t.mock.method(console, 'log', (message) => messages.push(String(message)));
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(Math, 'random', () => 0);
  let infos = 0;
  const manager = createManager(
    { ...f.config, stallAlertSeconds: 20 },
    {
      ...f,
      async command(program, args, options) {
        if (program === 'docker' && args[0] === 'info' && ++infos <= 3)
          throw new Error(STALL_ERROR_MESSAGE);
        if (
          program === 'gh' &&
          args.some((arg) => arg.includes('generate-jitconfig'))
        ) {
          manager.stop();
          throw Object.assign(new Error(STALL_ERROR_MESSAGE), {
            status: 403,
            remaining: 0,
            reset: 1060,
            limitMessage: true,
          });
        }
        return f.command(program, args, options);
      },
      async sleep(ms) {
        now += ms;
      },
    },
  );
  await manager.start();
  assert.equal(infos, 4);
  assert.equal(
    messages.filter((message) => message.includes('STALL ALERT')).length,
    0,
  );
});

test('runner list is detached at write-operation boundaries', async (t) => {
  const f = await managerFixture(t);
  let lists = 0;
  const releases = [];
  const postStarted = Promise.withResolvers();
  const postRelease = Promise.withResolvers();
  const manager = createManager(
    { ...f.config, slots: 4 },
    {
      ...f,
      async command(program, args, options) {
        if (
          program === 'gh' &&
          args.some((arg) => arg.includes('generate-jitconfig'))
        ) {
          postStarted.resolve();
          await postRelease.promise;
          throw Object.assign(new Error('gh failed (exit 1, HTTP 403)'), {
            status: 403,
          });
        }
        if (
          program === 'gh' &&
          args.some((arg) => arg.includes('/actions/runners?'))
        ) {
          lists++;
          return new Promise((resolve) => {
            releases.push(() =>
              resolve('HTTP/2 200 OK\n\n{"runners":[],"total_count":0}'),
            );
          });
        }
        return f.command(program, args, options);
      },
    },
  );
  const clean = (slot) =>
    manager.cleanup(slot, {
      name: `slot${slot}`,
      runnerName: `slot${slot}`,
      runnerId: slot,
    });
  const until = async (predicate) => {
    for (let i = 0; i < 500 && !predicate(); i++)
      await new Promise((resolve) => setTimeout(resolve, 1));
    assert.ok(predicate());
  };
  const first = clean(1);
  await until(() => lists === 1);
  const cycleError = assert.rejects(manager.cycle(2), (error) => {
    assert.equal(error.status, 403);
    return true;
  });
  await postStarted.promise;
  const during = clean(3);
  await until(() => lists === 2);
  postRelease.resolve();
  await cycleError;
  const after = clean(4);
  await until(() => lists === 3);
  for (const release of releases.splice(0)) release();
  await Promise.all([first, during, after]);
});

test('failed rejected marker save still cleans and preserves the JIT error', async (t) => {
  const f = await managerFixture(t);
  const manager = createManager(f.config, {
    ...f,
    writeSlotTemp() {
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    },
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('generate-jitconfig'))
      )
        throw Object.assign(new Error('gh failed (exit 1, HTTP 422)'), {
          status: 422,
        });
      return f.command(program, args, options);
    },
  });
  await assert.rejects(manager.cycle(1), (error) => {
    assert.equal(error.status, 422);
    return true;
  });
  await assert.rejects(readFile(join(f.config.stateDir, 'slot-1.json')), {
    code: 'ENOENT',
  });
  assert.deepEqual(await readdir(f.config.stateDir), []);
});

test('rejected JIT double save failure recovers in the same manager', async (t) => {
  const f = await managerFixture(t);
  const advance = clock(t);
  let renames = 0;
  let jit = 0;
  const manager = createManager(f.config, {
    ...f,
    writeSlotTemp(from, to, options) {
      renames++;
      if (renames <= 2)
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      return writeFile(from, to, options);
    },
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('generate-jitconfig')) &&
        ++jit === 1
      )
        throw Object.assign(new Error('gh failed (exit 1, HTTP 422)'), {
          status: 422,
          remaining: 0,
          reset: 1030,
        });
      return f.command(program, args, options);
    },
  });
  await assert.rejects(manager.cycle(1), (error) => {
    assert.match(error.message, /budget paused/);
    assert.equal(error.retryAt, 1_030_000);
    return true;
  });
  const slot = join(f.config.stateDir, 'slot-1.json');
  const saved = JSON.parse(await readFile(slot, 'utf8'));
  assert.equal(saved.uncertain, true);
  assert.equal(saved.rejected, undefined);
  advance(30000);
  await manager.cycle(1);
  assert.equal(jit, 2);
});

test('ownership loss with double save failure shares rejected preflight memory', async (t) => {
  const f = await managerFixture(t);
  const lock = join(f.config.stateDir, 'manager.lock');
  const slot = join(f.config.stateDir, 'slot-1.json');
  const knownRejected = new Map();
  const manager = createManager(f.config, {
    ...f,
    knownRejected,
    async rename() {
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    },
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('generate-jitconfig'))
      ) {
        await writeFile(lock, '99999999:foreign\n');
        throw Object.assign(new Error('gh failed (exit 1, HTTP 422)'), {
          status: 422,
        });
      }
      return f.command(program, args, options);
    },
  });
  await assert.rejects(manager.start(), /Manager lock ownership lost/);
  const saved = JSON.parse(await readFile(slot, 'utf8'));
  assert.equal(saved.uncertain, true);
  assert.equal(saved.rejected, undefined);
  assert.equal(knownRejected.get(1), saved.name);
  await rm(lock);
  await createManager(f.config, { ...f, knownRejected }).start({
    cleanupOnly: true,
  });
  await assert.rejects(readFile(slot), { code: 'ENOENT' });
  assert.equal(knownRejected.size, 0);
});

test('stop interrupts cleanup-only start between commands', async (t) => {
  const f = await managerFixture(t);
  const slot = join(f.config.stateDir, 'slot-1.json');
  await writeFile(
    slot,
    JSON.stringify({
      name: 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
      runnerName: 'ecs-qwen-trial-01-aaaaaaaa',
      runnerId: 1,
      uncertain: false,
    }),
  );
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const manager = createManager(f.config, {
    ...f,
    async command(program, args, options) {
      if (program === 'docker' && args[0] === 'ps') {
        started.resolve();
        await release.promise;
      }
      return f.command(program, args, options);
    },
  });
  const running = manager.start({ cleanupOnly: true });
  await started.promise;
  manager.stop();
  release.resolve();
  await assert.rejects(running, /Manager shutdown deadline elapsed/);
});

test('cleanup-only stop uses an immediate deadline for pagination', async (t) => {
  const f = await managerFixture(t);
  const slot = join(f.config.stateDir, 'slot-1.json');
  await writeFile(
    slot,
    JSON.stringify({
      name: 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
      runnerName: 'ecs-qwen-trial-01-aaaaaaaa',
      runnerId: 1,
      uncertain: false,
    }),
  );
  const listed = [];
  let manager;
  manager = createManager(
    { ...f.config, shutdownGraceSeconds: 10, drainTimeoutSeconds: 30 },
    {
      ...f,
      async command(program, args, options) {
        if (
          program === 'gh' &&
          args.some((arg) => arg.includes('/actions/runners?'))
        ) {
          const page = Number(/[?&]page=(\d+)/.exec(args.at(-1))?.[1] ?? 1);
          listed.push(page);
          if (page === 1) {
            manager.stop();
            return 'HTTP/2 200 OK\nLink: <https://example.invalid?page=2>; rel="next"\n\n{"total_count":2,"runners":[{"id":1,"name":"slot1"}]}';
          }
          return 'HTTP/2 200 OK\n\n{"total_count":2,"runners":[{"id":2,"name":"slot2"}]}';
        }
        return f.command(program, args, options);
      },
    },
  );
  await assert.rejects(
    manager.start({ cleanupOnly: true }),
    /Manager shutdown deadline elapsed/,
  );
  assert.deepEqual(listed, [1]);
});

test('cleanup-only stop after runner deletion still clears the slot record', async (t) => {
  const f = await managerFixture(t);
  const slot = join(f.config.stateDir, 'slot-1.json');
  await writeFile(
    slot,
    JSON.stringify({
      name: 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
      runnerName: 'ecs-qwen-trial-01-aaaaaaaa',
      uncertain: true,
    }),
  );
  f.setRunner({
    id: 1,
    name: 'ecs-qwen-trial-01-aaaaaaaa',
    status: 'offline',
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
});

test('shared rejected-preflight memory lets a replacement manager recover', async (t) => {
  const f = await managerFixture(t);
  const advance = clock(t);
  const knownRejected = new Map();
  let writes = 0;
  let jit = 0;
  let failJit = true;
  const command = async (program, args, options) => {
    if (
      program === 'gh' &&
      args.some((arg) => arg.includes('generate-jitconfig')) &&
      ++jit > 0 &&
      failJit
    ) {
      failJit = false;
      throw Object.assign(new Error('gh failed (exit 1, HTTP 422)'), {
        status: 422,
        remaining: 0,
        reset: 1030,
      });
    }
    return f.command(program, args, options);
  };
  const failing = createManager(f.config, {
    ...f,
    knownRejected,
    command,
    writeSlotTemp(path, data, options) {
      writes++;
      if (writes <= 2)
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      return writeFile(path, data, options);
    },
  });
  await assert.rejects(failing.cycle(1), /budget paused/);
  const slot = join(f.config.stateDir, 'slot-1.json');
  const saved = JSON.parse(await readFile(slot, 'utf8'));
  assert.equal(writes, 2);
  assert.equal(saved.uncertain, true);
  assert.equal(saved.rejected, undefined);
  assert.deepEqual(
    (await readdir(f.config.stateDir)).filter((name) =>
      name.endsWith('.rejected.json'),
    ),
    [],
  );
  advance(30000);
  const replacement = createManager(f.config, { ...f, knownRejected, command });
  await replacement.cycle(1);
  assert.equal(jit, 2);
});

test('2xx exhausted response ignores Retry-After and waits for reset', async (t) => {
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
      ) {
        const result = await f.command(program, args, options);
        return `HTTP/2 201 Created\nX-RateLimit-Remaining: 0\nX-RateLimit-Reset: 1005\nRetry-After: 30\n\n${result}`;
      }
      return f.command(program, args, options);
    },
  });
  await assert.rejects(manager.cycle(1), /budget paused/);
  assert.equal(quota.until, 1_005_000);
});

test('concurrent rate-limit responses keep the later deadline', async (t) => {
  const f = await managerFixture(t);
  clock(t);
  const quota = {};
  const gates = {
    '01': Promise.withResolvers(),
    '02': Promise.withResolvers(),
  };
  const both = Promise.withResolvers();
  let started = 0;
  const manager = createManager(
    { ...f.config, slots: 2 },
    {
      ...f,
      quota,
      async command(program, args, options) {
        if (
          program === 'gh' &&
          args.some((arg) => arg.includes('generate-jitconfig'))
        ) {
          const slot = JSON.parse(options.input).name.match(
            /-(\d+)-[0-9a-f]{8}$/,
          )?.[1];
          if (++started === 2) both.resolve();
          await gates[slot].promise;
          throw Object.assign(new Error('limited'), {
            status: 429,
            remaining: 90,
            retry: slot === '01' ? 300 : 5,
          });
        }
        return f.command(program, args, options);
      },
    },
  );
  const runs = Promise.allSettled([manager.cycle(1), manager.cycle(2)]);
  await both.promise;
  gates['01'].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(quota.until, 1_300_000);
  gates['02'].resolve();
  const results = await runs;
  assert.equal(quota.until, 1_300_000);
  assert.equal(results[1].reason.retryAt, 1_300_000);
});

test('health probe respects the cleanup reserve', async (t) => {
  const f = await managerFixture(t);
  const advance = clock(t);
  const messages = [];
  t.mock.method(console, 'log', (message) => messages.push(String(message)));
  let healthChecks = 0;
  let finish;
  const manager = createManager(
    { ...f.config, ttlSeconds: 2 },
    {
      ...f,
      async command(program, args, options) {
        if (
          program === 'gh' &&
          args.some((arg) => arg.includes('generate-jitconfig'))
        ) {
          const result = await f.command(program, args, options);
          return `HTTP/2 201 Created\nX-RateLimit-Remaining: 2\n\n${result}`;
        }
        if (
          program === 'gh' &&
          args.includes('/repos/owner/repo/actions/runners/1') &&
          !args.includes('DELETE')
        ) {
          healthChecks++;
          return JSON.stringify(f.runnerList()[0] ?? {});
        }
        if (program === 'docker' && args[0] === 'wait') {
          return new Promise((resolve) => {
            finish = resolve;
          });
        }
        return f.command(program, args, options);
      },
      async sleep(ms) {
        advance(ms);
        if (Date.now() >= 1_006_000) finish?.('0\n');
      },
    },
  );
  await manager.cycle(1);
  assert.equal(healthChecks, 0);
  assert.ok(
    !messages.some((message) => message.includes('runner health unconfirmed')),
  );
});

test('rejected JIT save failure with paused cleanup does not strand the slot', async (t) => {
  const f = await managerFixture(t);
  const advance = clock(t);
  let writes = 0;
  let jit = 0;
  const manager = createManager(f.config, {
    ...f,
    writeSlotTemp(path, data, options) {
      writes++;
      if (writes === 1)
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      return writeFile(path, data, options);
    },
    async command(program, args, options) {
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('generate-jitconfig')) &&
        ++jit === 1
      )
        throw Object.assign(new Error('gh failed (exit 1, HTTP 422)'), {
          status: 422,
          remaining: 0,
          reset: 1030,
        });
      return f.command(program, args, options);
    },
  });
  await assert.rejects(manager.cycle(1), (error) => {
    assert.match(error.message, /budget paused/);
    assert.equal(error.retryAt, 1_030_000);
    return true;
  });
  const slot = join(f.config.stateDir, 'slot-1.json');
  assert.equal(writes, 2);
  assert.equal(
    JSON.parse(await readFile(slot, 'utf8')).rejected,
    true,
    'the cleanup-failure path retries persisting the rejected anchor',
  );
  assert.deepEqual(await readdir(f.config.stateDir), ['slot-1.json']);
  advance(30000);
  await manager.cycle(1);
  assert.equal(jit, 2);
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
