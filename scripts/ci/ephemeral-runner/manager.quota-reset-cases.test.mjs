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
      quota,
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
      quota,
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
      quota,
      async command(program, args, options) {
        if (
          program === 'gh' &&
          args.some((arg) => arg.includes('generate-jitconfig'))
        ) {
          const index = started++;
          if (started === errors.length) allStarted.resolve();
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
  return { quota, gates, runs };
}

test('short Retry-After shortens a preexisting synthetic window', async (t) => {
  const { quota, gates, runs } = await concurrentQuotaErrors(t, [
    { status: 403, remaining: 0 },
    { status: 429, remaining: 0, retry: 1 },
  ]);
  gates[0].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(quota.until, 1_015_000);
  assert.equal(quota.resetAt, 1_015_000);
  assert.equal(quota.resetSynthetic, true);
  gates[1].resolve();
  await runs;
  assert.equal(quota.until, 1_001_000);
  assert.equal(quota.resetAt, 1_001_000);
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
