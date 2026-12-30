/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { managerFixture } from './manager-test-fixture.mjs';
import { createManager } from './manager.mjs';

function clock(t) {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  return (ms) => t.mock.timers.tick(ms);
}

function response(remaining, reset, body) {
  return `HTTP/2 200 OK\nX-RateLimit-Remaining: ${remaining}\nX-RateLimit-Reset: ${reset}\n\n${body}`;
}

const yieldingSleep = () => new Promise((resolve) => setImmediate(resolve));

test('fresh 429 replaces a synthetic fallback window and honors Retry-After', async (t) => {
  const f = await managerFixture(t);
  const advance = clock(t);
  const quota = {};
  const firstStarted = Promise.withResolvers();
  const secondStarted = Promise.withResolvers();
  const releaseFirst = Promise.withResolvers();
  const releaseSecond = Promise.withResolvers();
  const manager = createManager(
    { ...f.config, slots: 2 },
    {
      ...f,
      quota,
      sleep: yieldingSleep,
      async command(program, args, options) {
        if (
          program === 'gh' &&
          args.includes('/repos/owner/repo/actions/runners/generate-jitconfig')
        ) {
          const slot = Number(
            /-(\d{2})-[0-9a-f]{8}$/.exec(JSON.parse(options.input).name)?.[1],
          );
          if (slot === 1) {
            firstStarted.resolve();
            await releaseFirst.promise;
            return `HTTP/2 201 Created\nX-RateLimit-Remaining: 1\n\n${await f.command(program, args, options)}`;
          }
          if (slot === 2) {
            secondStarted.resolve();
            await releaseSecond.promise;
            throw Object.assign(new Error('gh failed (exit 1, HTTP 429)'), {
              status: 429,
              reset: 1005,
              retry: 60,
              limitMessage: true,
            });
          }
        }
        return f.command(program, args, options);
      },
    },
  );
  const first = manager.cycle(1);
  const second = manager.cycle(2);
  await Promise.all([firstStarted.promise, secondStarted.promise]);
  advance(1);
  releaseFirst.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(quota.left, 1);
  assert.equal(quota.resetAt, 1_030_001);
  assert.equal(quota.resetSynthetic, true);
  releaseSecond.resolve();
  await assert.rejects(second, (error) => {
    assert.equal(error.status, 429);
    assert.equal(error.retryAt, 1_060_001);
    return true;
  });
  assert.equal(quota.resetAt, 1_005_000);
  assert.equal(quota.resetSynthetic, false);
  assert.equal(quota.until, 1_060_001);
  manager.stop();
  const [firstResult, secondResult] = await Promise.allSettled([first, second]);
  assert.equal(firstResult.status, 'rejected');
  assert.match(firstResult.reason.message, /budget paused/);
  assert.equal(firstResult.reason.retryAt, 1_060_001);
  assert.equal(secondResult.reason.status, 429);
  await assert.rejects(manager.cycle(1), /budget paused/);
});

test('stale-reset 429 honors Retry-After without extending the new window', async (t) => {
  const f = await managerFixture(t);
  clock(t);
  const quota = {};
  const oldStarted = Promise.withResolvers();
  const releaseOld = Promise.withResolvers();
  let jitCalls = 0;
  const manager = createManager(
    { ...f.config, slots: 2 },
    {
      ...f,
      quota,
      sleep: yieldingSleep,
      async command(program, args, options) {
        if (
          program === 'gh' &&
          args.includes('/repos/owner/repo/actions/runners/generate-jitconfig')
        ) {
          jitCalls++;
          if (jitCalls === 1) {
            oldStarted.resolve();
            await releaseOld.promise;
            throw Object.assign(new Error('gh failed (exit 1, HTTP 429)'), {
              status: 429,
              remaining: 0,
              reset: 1050,
              retry: 5,
              limitMessage: true,
            });
          }
          return response(100, 1100, await f.command(program, args, options));
        }
        return f.command(program, args, options);
      },
    },
  );
  const first = manager.cycle(1);
  await oldStarted.promise;
  await manager.cycle(2);
  releaseOld.resolve();
  await assert.rejects(first, (error) => {
    assert.equal(error.status, 429);
    assert.equal(error.retryAt, 1_005_000);
    return true;
  });
  assert.equal(quota.until, 1_005_000);
  assert.equal(quota.resetAt, 1_100_000);
  assert.ok(quota.left > 0);
});

async function concurrentQuotaErrors(t, errors) {
  const f = await managerFixture(t);
  clock(t);
  t.mock.method(Math, 'random', () => 0);
  const quota = {};
  const gates = errors.map(() => Promise.withResolvers());
  const allStarted = Promise.withResolvers();
  let started = 0;
  const manager = createManager(
    { ...f.config, slots: errors.length },
    {
      ...f,
      quota,
      sleep: yieldingSleep,
      async command(program, args, options) {
        if (
          program === 'gh' &&
          args.some((arg) => arg.includes('generate-jitconfig'))
        ) {
          const slot = Number(JSON.parse(options.input).name.split('-').at(-2));
          const index = slot - 1;
          if (++started === errors.length) allStarted.resolve();
          await gates[index].promise;
          throw Object.assign(new Error('gh failed'), errors[index]);
        }
        return f.command(program, args, options);
      },
    },
  );
  const runs = Promise.allSettled(
    errors.map((_, index) => manager.cycle(index + 1)),
  );
  await allStarted.promise;
  return { quota, gates, runs, manager };
}

test('short Retry-After shortens a preexisting synthetic window', async (t) => {
  const { quota, gates, runs, manager } = await concurrentQuotaErrors(t, [
    { status: 403, remaining: 0 },
    { status: 429, remaining: 0, retry: 1 },
  ]);
  gates[0].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(quota.until, 1_015_000);
  assert.equal(quota.resetAt, 1_030_000);
  assert.equal(quota.resetSynthetic, true);
  gates[1].resolve();
  await runs;
  assert.equal(quota.until, 1_001_000);
  assert.equal(quota.resetAt, 1_001_000);
  assert.equal(quota.resetSynthetic, true);
  await assert.rejects(manager.cycle(1), (error) => {
    assert.equal(error.retryAt, 1_001_000);
    return true;
  });
});

test('status-less transport errors do not shorten a synthetic quota window', async (t) => {
  const { quota, gates, runs, manager } = await concurrentQuotaErrors(t, [
    { status: 429, remaining: 1, retry: 1 },
    {},
  ]);
  gates[0].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(quota.left, 1);
  assert.equal(quota.resetAt, 1_030_000);
  assert.equal(quota.resetSynthetic, true);
  t.mock.timers.tick(500);
  gates[1].resolve();
  await runs;
  assert.equal(quota.left, 1);
  assert.equal(quota.resetAt, 1_030_000);
  assert.equal(quota.resetSynthetic, true);
  t.mock.timers.tick(2000);
  await assert.rejects(manager.cycle(1), (error) => {
    assert.equal(
      error.retryAt,
      1_030_000,
      `${error.message} status=${error.status} left=${quota.left} resetAt=${quota.resetAt}`,
    );
    return true;
  });
});

test('repeated exhausted responses without reset keep synthetic backoff replaceable', async (t) => {
  const { quota, gates, runs } = await concurrentQuotaErrors(t, [
    { status: 403, remaining: 0 },
    { status: 429, remaining: 0, limitMessage: true },
    { status: 429, remaining: 0, retry: 2 },
  ]);
  gates[0].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(quota.until, 1_015_000);
  gates[1].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(quota.until, 1_030_000);
  assert.equal(quota.resetAt, 1_030_000);
  assert.equal(quota.untilSynthetic, true);
  gates[2].resolve();
  await runs;
  assert.equal(quota.until, 1_002_000);
  assert.equal(quota.resetAt, 1_002_000);
  assert.equal(quota.resetSynthetic, true);
});

test('short Retry-After does not shorten an explicit longer retry deadline', async (t) => {
  const { quota, gates, runs } = await concurrentQuotaErrors(t, [
    { status: 403, remaining: 0 },
    { status: 429, remaining: 0, retry: 60 },
    { status: 429, remaining: 0, retry: 1 },
  ]);
  gates[0].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  gates[1].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(quota.until, 1_060_000);
  gates[2].resolve();
  await runs;
  assert.equal(quota.until, 1_060_000);
});

test('authoritative reset replaces a synthetic window deadline', async (t) => {
  const { quota, gates, runs } = await concurrentQuotaErrors(t, [
    { status: 403, remaining: 0 },
    { status: 429, remaining: 0, reset: 1006 },
  ]);
  gates[0].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(quota.until, 1_015_000);
  gates[1].resolve();
  await runs;
  assert.equal(quota.until, 1_006_000);
  assert.equal(quota.resetAt, 1_006_000);
  assert.equal(quota.resetSynthetic, false);
});

test('rejects overlength repository names', async (t) => {
  const f = await managerFixture(t);
  for (const repo of [`${'a'.repeat(101)}/repo`, `owner/${'b'.repeat(101)}`])
    assert.throws(
      () => createManager({ ...f.config, repo }),
      /Invalid manager configuration/,
    );
  assert.doesNotThrow(() =>
    createManager({
      ...f.config,
      repo: `${'a'.repeat(100)}/${'b'.repeat(100)}`,
    }),
  );
});

test('non-exhausted Retry-After shortens a synthetic window', async (t) => {
  const { quota, gates, runs, manager } = await concurrentQuotaErrors(t, [
    { status: 403, remaining: 0 },
    { status: 429, remaining: 50, retry: 2 },
  ]);
  gates[0].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(quota.until, 1_015_000);
  gates[1].resolve();
  await runs;
  assert.equal(quota.until, 1_002_000);
  assert.equal(quota.resetAt, 1_002_000);
  await assert.rejects(manager.cycle(1), (error) => {
    assert.equal(error.retryAt, 1_002_000);
    return true;
  });
});

test('fallback extension preserves an earlier explicit Retry-After floor', async (t) => {
  const { quota, gates, runs, manager } = await concurrentQuotaErrors(t, [
    { status: 429, remaining: 50, retry: 10 },
    { status: 429, remaining: 50 },
    { status: 429, remaining: 50, retry: 1 },
  ]);
  gates[0].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(quota.until, 1_010_000);
  gates[1].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(quota.until, 1_030_000);
  assert.equal(quota.untilExplicit, 1_010_000);
  gates[2].resolve();
  await runs;
  assert.equal(quota.until, 1_010_000);
  await assert.rejects(manager.cycle(1), (error) => {
    assert.equal(error.retryAt, 1_010_000);
    return true;
  });
});

test('expired until does not replace a new synthetic reserve window', async (t) => {
  const f = await managerFixture(t);
  const advance = clock(t);
  const quota = {};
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
        if (jitCalls === 1)
          throw Object.assign(new Error('limited'), {
            status: 429,
            remaining: 50,
            retry: 30,
          });
      }
      if (
        program === 'gh' &&
        args.some((arg) => arg.includes('/actions/runners?'))
      )
        return 'HTTP/2 200 OK\nX-RateLimit-Remaining: 2\n\n{"runners":[],"total_count":0}';
      return f.command(program, args, options);
    },
  });
  await assert.rejects(manager.cycle(1), (error) => {
    assert.equal(error.retryAt, 1_030_000);
    return true;
  });
  assert.equal(quota.resetAt, undefined);
  advance(30_001);
  await manager.cleanup(1, {
    name: 'ecs-qwen-trial-01-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
    runnerName: 'ecs-qwen-trial-01-aaaaaaaa',
    runnerId: 1,
    uncertain: false,
  });
  assert.equal(quota.left, 2);
  assert.equal(quota.resetSynthetic, true);
  assert.equal(quota.resetAt, 1_060_001);
  const before = jitCalls;
  await assert.rejects(manager.cycle(1), (error) => {
    assert.equal(error.retryAt, 1_060_001);
    return true;
  });
  assert.equal(jitCalls, before);
});

test('explicit shorter Retry-After protects its deadline from further shortening', async (t) => {
  const { quota, gates, runs } = await concurrentQuotaErrors(t, [
    { status: 403, remaining: 0 },
    { status: 429, retry: 10 },
    { status: 429, retry: 1 },
  ]);
  gates[0].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  gates[1].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(quota.until, 1_010_000);
  gates[2].resolve();
  await runs;
  assert.equal(quota.until, 1_010_000);
});

test('fresh exhaustion with a stale reset pauses until the known window reset', async (t) => {
  const { quota, gates, runs, manager } = await concurrentQuotaErrors(t, [
    { status: 201, remaining: 50, reset: 1100 },
    { status: 201, remaining: 0, reset: 1090 },
  ]);
  gates[0].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(quota.resetAt, 1_100_000);
  gates[1].resolve();
  await runs;
  assert.equal(quota.left, 0);
  assert.equal(quota.resetAt, 1_100_000);
  assert.equal(quota.until, 1_100_000);
  await assert.rejects(manager.cycle(1), (error) => {
    assert.equal(error.retryAt, 1_100_000);
    return true;
  });
});

test('adopted authoritative reset raises the explicit floor for later Retry-After', async (t) => {
  const { quota, gates, runs, manager } = await concurrentQuotaErrors(t, [
    { status: 403, remaining: 0 },
    { status: 429, remaining: 50, retry: 10 },
    { status: 429, remaining: 50 },
    { status: 201, remaining: 50, reset: 1012 },
    { status: 429, remaining: 50, retry: 1 },
  ]);
  gates[0].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  gates[1].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  gates[2].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  gates[3].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(quota.until, 1_012_000);
  assert.equal(quota.untilExplicit, 1_012_000);
  assert.equal(quota.untilSynthetic, false);
  gates[4].resolve();
  await runs;
  assert.equal(quota.until, 1_012_000);
  await assert.rejects(manager.cycle(1), (error) => {
    assert.equal(error.retryAt, 1_012_000);
    return true;
  });
});

test('limited reset-only response never zeroes quota.until', async (t) => {
  const { quota, gates, runs } = await concurrentQuotaErrors(t, [
    { status: 403, remaining: 0 },
    { status: 429, remaining: 50, reset: 1006 },
  ]);
  gates[0].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  gates[1].resolve();
  await runs;
  assert.ok(quota.until >= 1_015_000);
  assert.equal(quota.resetAt, 1_006_000);
  assert.equal(quota.resetSynthetic, false);
});

test('2xx authoritative reset shortens a synthetic window deadline', async (t) => {
  const { quota, gates, runs } = await concurrentQuotaErrors(t, [
    { status: 403, remaining: 0 },
    { status: 201, remaining: 50, reset: 1005 },
    { status: 429, remaining: 50, retry: 1 },
  ]);
  gates[0].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(quota.until, 1_015_000);
  gates[1].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(quota.until, 1_005_000);
  assert.equal(quota.resetAt, 1_005_000);
  assert.equal(quota.resetSynthetic, false);
  assert.equal(quota.untilSynthetic, false);
  gates[2].resolve();
  await runs;
  assert.equal(quota.until, 1_005_000);
});

test('authoritative reset shortening a synthetic window preserves the explicit floor', async (t) => {
  const { quota, gates, runs, manager } = await concurrentQuotaErrors(t, [
    { status: 403, remaining: 0 },
    { status: 429, remaining: 50, retry: 60 },
    { status: 429, remaining: 50 },
    { status: 429, remaining: 50 },
    { status: 201, remaining: 50, reset: 1020 },
  ]);
  gates[0].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(quota.until, 1_015_000);
  gates[1].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(quota.until, 1_060_000);
  gates[2].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  gates[3].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(quota.until > 1_060_000);
  assert.equal(quota.untilSynthetic, true);
  gates[4].resolve();
  await runs;
  assert.equal(quota.until, 1_060_000);
  assert.equal(quota.resetAt, 1_020_000);
  await assert.rejects(manager.cycle(1), (error) => {
    assert.equal(error.retryAt, 1_060_000);
    return true;
  });
});

test('2xx authoritative reset later than a synthetic window does not extend it', async (t) => {
  const { quota, gates, runs } = await concurrentQuotaErrors(t, [
    { status: 403, remaining: 0 },
    { status: 201, remaining: 50, reset: 1030 },
    { status: 200, remaining: 50, reset: 1010 },
  ]);
  gates[0].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(quota.until, 1_015_000);
  gates[1].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(quota.until, 1_015_000);
  assert.equal(quota.resetAt, 1_030_000);
  assert.equal(quota.resetSynthetic, false);
  gates[2].resolve();
  await runs;
  assert.equal(quota.until, 1_015_000);
  assert.equal(quota.untilSynthetic, true);
});
