/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { createManager } from './manager.mjs';
import { managerFixture } from './manager-test-fixture.mjs';

const run = {
  id: 42,
  run_attempt: 2,
  status: 'in_progress',
  repository: { full_name: 'owner/repo' },
  head_branch: 'fix/one',
  pull_requests: [{ number: 17 }],
};
const job = {
  id: 78,
  run_id: 42,
  run_attempt: 2,
  runner_id: 1,
  status: 'in_progress',
  started_at: '2026-01-01T00:00:00Z',
  name: 'Linux',
  steps: ['private'],
  html_url: 'https://invalid.example',
};
const runsPath = '/repos/owner/repo/actions/runs?status=in_progress&per_page=5';
const jobsPath =
  '/repos/owner/repo/actions/runs/42/attempts/2/jobs?per_page=100';
async function busy(
  t,
  {
    enabled = true,
    runs = [run],
    jobs = [job],
    failure,
    responseStatus = 200,
    quota = {},
    pending,
    partial = false,
  } = {},
) {
  const host = process.env.GH_HOST;
  process.env.GH_HOST = 'github.com';
  t.after(() => {
    if (host === undefined) delete process.env.GH_HOST;
    else process.env.GH_HOST = host;
  });
  const f = await managerFixture(t);
  const ready = Promise.withResolvers();
  const exit = Promise.withResolvers();
  const calls = [];
  const onJobsReady = t.mock.fn();
  const sleepers = [];
  let monotonicNow = 0;
  t.mock.method(performance, 'now', () => monotonicNow);
  t.mock.timers.enable({
    apis: ['Date'],
    now: Date.parse('2026-01-01T00:01:00Z'),
  });
  const advance = (ms) => {
    t.mock.timers.tick(Math.floor(ms));
    monotonicNow += ms;
  };
  const manager = createManager(
    { ...f.config, ...(enabled && { observeJobs: true }) },
    {
      observeSlots: true,
      onJobsReady,
      quota,
      sleep: () => new Promise((resolve) => sleepers.push(resolve)),
      async command(program, args, options) {
        if (args[0] === 'wait') return exit.promise;
        if (args[0] === 'top') {
          ready.resolve();
          return '2 Runner.Worker';
        }
        if (
          program === 'gh' &&
          args.some((arg) => arg.includes('/actions/runs'))
        ) {
          calls.push([...args]);
          if (pending) await pending.promise;
          if (failure) throw failure;
          const body = args.includes(runsPath)
            ? { total_count: runs.length, workflow_runs: runs }
            : { total_count: jobs.length + Number(partial), jobs };
          if (responseStatus !== 200)
            return `HTTP/2 ${responseStatus} Error\nX-RateLimit-Remaining: 80\nX-RateLimit-Reset: 1767230000\n\n{"message":"denied"}`;
          return `HTTP/2 200 OK\nX-RateLimit-Remaining: 80\nX-RateLimit-Reset: 1767230000\n\n${JSON.stringify(body)}`;
        }
        return f.command(program, args, options);
      },
    },
  );
  const cycle = manager.cycle(1);
  t.after(async () => {
    manager.stop();
    exit.resolve('0');
    pending?.resolve();
    await cycle;
  });
  await ready.promise;
  await flush();
  const refresh = async () => {
    while (!sleepers.length) await flush();
    for (const resolve of sleepers.splice(0)) resolve();
    await flush();
    await flush();
  };
  const sample = () => manager.slotUsage().busyRunners[0];
  const read = () => sample()?.job;
  return { calls, read, sample, refresh, manager, onJobsReady, advance };
}

test('job validMs stays an integer after fractional monotonic elapsed time', async (t) => {
  const { read, sample, refresh, advance } = await busy(t);
  read();
  await flush();
  advance(12000.5);
  await refresh();
  assert.ok(sample().validMs > 0 && sample().validMs <= 12000);
  const projected = read();
  assert.ok(Number.isSafeInteger(projected.validMs));
  assert.equal(projected.validMs, 17999);
});

test('no metadata calls by default', async (t) => {
  const { read, calls } = await busy(t, { enabled: false });
  read();
  await flush();
  assert.deepEqual(calls, []);
});

test('shares a bounded scan and projects only current runner metadata', async (t) => {
  const { read, sample, refresh, calls, onJobsReady, advance } = await busy(t, {
    jobs: [{ ...job, runner_id: 99, id: 99 }, job],
  });
  assert.equal(read(), undefined);
  read();
  await flush();
  assert.deepEqual(
    calls,
    [runsPath, jobsPath].map((path) => [
      'api',
      '--include',
      '--hostname',
      'github.com',
      path,
    ]),
  );
  assert.deepEqual(read(), {
    id: 78,
    runId: 42,
    name: 'Linux',
    pr: 17,
    branch: 'fix/one',
    elapsedMs: 60000,
    validMs: 30000,
  });
  assert.ok(sample().validMs > 0 && sample().validMs <= 12000);
  advance(12000);
  await refresh();
  assert.equal(read().elapsedMs, 72000);
  assert.ok(sample().validMs > 0 && sample().validMs <= 12000);
  assert.equal(calls.length, 2);
  assert.equal(onJobsReady.mock.callCount(), 1);
  advance(18000);
  await refresh();
  assert.equal(read(), undefined);
  await flush();
  assert.equal(calls.length, 4);
  assert.equal(onJobsReady.mock.callCount(), 2);
});

for (const [label, options, count] of [
  [
    'foreign repository',
    { runs: [{ ...run, repository: { full_name: 'another/repo' } }] },
    1,
  ],
  ['wrong runner', { jobs: [{ ...job, runner_id: 2 }] }, 2],
  ['wrong attempt', { jobs: [{ ...job, run_attempt: 1 }] }, 2],
  ['ambiguous', { jobs: [job, { ...job, id: 79 }] }, 2],
  ['invalid job id', { jobs: [{ ...job, id: 0 }] }, 2],
  ['invalid job name', { jobs: [{ ...job, name: '\u202e' }] }, 2],
  ['completed', { jobs: [{ ...job, status: 'completed' }] }, 2],
  [
    'completed_at set',
    { jobs: [{ ...job, completed_at: '2026-01-01T00:00:00Z' }] },
    2,
  ],
  ['partial', { partial: true }, 2],
  ['too many runs', { runs: Array(6).fill(run) }, 1],
  [
    'request cap',
    {
      runs: Array.from({ length: 5 }, (_, i) => ({ ...run, id: 42 + i })),
      jobs: [],
    },
    6,
  ],
])
  test(`unknown on ${label}`, async (t) => {
    const { read, calls, onJobsReady } = await busy(t, options);
    read();
    await flush();
    assert.equal(read(), undefined);
    assert.equal(calls.length, count);
    assert.equal(onJobsReady.mock.callCount(), 0);
  });

for (const status of [401, 403, 404, 429])
  test(`degrades on ${status} without repeating calls`, async (t) => {
    const quota = {};
    const { read, calls, advance } = await busy(t, {
      quota,
      failure: Object.assign(new Error('private'), {
        status,
        ...(status === 429 && { retry: 90 }),
      }),
    });
    read();
    await flush();
    advance(31000);
    assert.equal(read(), undefined);
    await flush();
    assert.equal(calls.length, 1);
    if (status === 429) assert.equal(quota.until, Date.now() + 59000);
    else assert.equal(quota.until, undefined);
    quota.until = undefined;
  });

test('backs off an HTTP denial response as well as a thrown command error', async (t) => {
  const quota = {};
  const { read, calls, advance } = await busy(t, {
    quota,
    responseStatus: 403,
  });
  read();
  await flush();
  assert.equal(read(), undefined);
  assert.equal(calls.length, 1);
  advance(31000);
  assert.equal(read(), undefined);
  await flush();
  assert.equal(calls.length, 1);
  assert.ok(quota.nextJobScan > performance.now());
  assert.ok(quota.nextJobScan < Date.now());
});

test('does not query github.com from an enterprise host', async (t) => {
  const { read, calls } = await busy(t);
  process.env.GH_HOST = 'enterprise.invalid';
  read();
  await flush();
  assert.deepEqual(calls, []);
});

test('queries github.com when GH_HOST is unset', async (t) => {
  const { read, calls } = await busy(t);
  delete process.env.GH_HOST;
  read();
  await flush();
  assert.equal(calls.length, 2);
});

test('omits PR and branch when run metadata is ambiguous or unsafe', async (t) => {
  const { read } = await busy(t, {
    runs: [
      {
        ...run,
        pull_requests: [{ number: 17 }, { number: 18 }],
        head_branch: '\u202e',
      },
    ],
    jobs: [job],
  });
  read();
  await flush();
  const projected = read();
  assert.equal(projected?.name, 'Linux');
  assert.equal(projected?.pr, undefined);
  assert.equal(projected?.branch, undefined);
});

test('does not scan jobs when remaining calls are within the cleanup reserve', async (t) => {
  const quota = {};
  const { read, calls } = await busy(t, { quota });
  Object.assign(quota, { left: 3, resetAt: Date.now() + 60_000 });
  read();
  await flush();
  assert.deepEqual(calls, []);
  assert.equal(quota.left, 3);
});

test('allows a job list call just above the cleanup reserve', async (t) => {
  const quota = {};
  const { read, calls } = await busy(t, { quota });
  Object.assign(quota, { left: 4, resetAt: 1_800_000_000_000 });
  read();
  await flush();
  assert.equal(calls.length, 1);
  assert.equal(quota.left, 3);
});

test('leaves cleanup reserve untouched', async (t) => {
  const quota = {};
  const { read, calls } = await busy(t, { quota });
  Object.assign(quota, { left: 2, resetAt: Date.now() + 60000 });
  read();
  await flush();
  assert.equal(calls.length, 0);
  assert.equal(quota.left, 2);
  quota.left = undefined;
});

test('slow reads do not block samples or issue follow-up requests after stop', async (t) => {
  const pending = Promise.withResolvers();
  const { read, calls, manager, advance } = await busy(t, { pending });
  read();
  assert.equal(manager.slotUsage().busy, 1);
  advance(12000);
  assert.equal(read(), undefined);
  assert.equal(calls.length, 1);
  manager.stop();
  pending.resolve();
  await flush();
  assert.equal(read(), undefined);
  assert.equal(calls.length, 1);
  advance(31000);
  assert.equal(read(), undefined);
  assert.equal(calls.length, 1);
});
