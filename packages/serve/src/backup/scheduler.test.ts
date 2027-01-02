/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, expect, it, vi } from 'vitest';
import { BackupScheduler, isValidBackupInterval } from './scheduler.js';

const job = {
  id: 'a',
  name: '磁盘',
  type: 'directory' as const,
  intervalMinutes: 1,
  run: async () => {},
};

afterEach(() => vi.useRealTimers());

it('shares admission between ticks and manual runs, drains and never restarts', async () => {
  vi.useFakeTimers();
  let finish!: () => void;
  const run = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const scheduler = new BackupScheduler([{ ...job, run }]);
  expect(scheduler.run('a')).toBe('unavailable');
  scheduler.start();
  scheduler.start();
  expect(vi.getTimerCount()).toBe(1);
  expect(scheduler.run('a')).toBe('accepted');
  expect(scheduler.run('a')).toBe('busy');
  await vi.advanceTimersByTimeAsync(120_000);
  expect(run).toHaveBeenCalledOnce();
  expect(scheduler.list()[0].status).toBe('running');
  const done = vi.fn();
  const closing = scheduler.close().then(done);
  scheduler.start();
  expect(scheduler.run('a')).toBe('unavailable');
  await vi.advanceTimersByTimeAsync(500);
  expect(done).not.toHaveBeenCalled();
  finish();
  await closing;
  expect(vi.getTimerCount()).toBe(0);
  expect(scheduler.list()[0].lastSuccessAt).toBe(Date.now());
});

it('aborts slow jobs and bounds the entire drain even if a job ignores cancellation', async () => {
  vi.useFakeTimers();
  const warn = vi.fn();
  const cancelled = vi.fn();
  let finish!: () => void;
  const stuck = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const scheduler = new BackupScheduler(
    [
      { ...job, run: () => stuck },
      {
        ...job,
        id: 'b',
        run: (signal: AbortSignal) =>
          new Promise<void>((_, reject) => {
            signal.addEventListener('abort', () => {
              cancelled();
              reject(signal.reason);
            });
          }),
      },
    ],
    warn,
  );
  scheduler.start();
  scheduler.run('a');
  scheduler.run('b');
  const done = vi.fn();
  const closing = scheduler.close().then(done);
  await vi.advanceTimersByTimeAsync(1000);
  expect(cancelled).toHaveBeenCalledOnce();
  expect(done).not.toHaveBeenCalled();
  const again = scheduler.close().then(done);
  await vi.advanceTimersByTimeAsync(1000);
  expect(done).toHaveBeenCalledTimes(2);
  await Promise.all([closing, again]);
  expect(vi.getTimerCount()).toBe(0);
  expect(scheduler.run('a')).toBe('unavailable');
  finish();
  await vi.advanceTimersByTimeAsync(0);
  expect(scheduler.list().map(({ status }) => status)).toEqual([
    'failed',
    'failed',
  ]);
  expect(scheduler.list()[0].lastSuccessAt).toBeUndefined();
  expect(warn.mock.calls).toEqual([
    ['b', 'Backup cancelled'],
    ['a', 'Backup shutdown timeout'],
  ]);
});

it('only reports allowlisted categories and isolates a broken warning sink', async () => {
  vi.useFakeTimers();
  const run = vi
    .fn(job.run)
    .mockRejectedValueOnce(new Error('Possible backup source loss'))
    .mockRejectedValueOnce(
      new Error('Possible backup source loss /private?token=fake'),
    )
    .mockRejectedValueOnce('fake-secret');
  const warn = vi
    .fn()
    .mockImplementationOnce(() => {
      throw new Error('broken logger');
    })
    .mockRejectedValueOnce(new Error('offline'));
  const scheduler = new BackupScheduler([{ ...job, run }], warn);
  scheduler.start();
  await vi.advanceTimersByTimeAsync(240_000);
  await scheduler.close();
  expect(warn.mock.calls).toEqual([
    ['a', 'Possible backup source loss'],
    ['a', 'Backup failed'],
    ['a', 'Backup failed'],
  ]);
  expect(scheduler.list()[0].status).toBe('idle');
});

it('isolates failures, preserves last success and retries on the next tick', async () => {
  vi.useFakeTimers();
  const run = vi
    .fn(job.run)
    .mockResolvedValueOnce(undefined)
    .mockImplementationOnce(() => {
      throw new Error('private');
    });
  const other = vi.fn(job.run);
  const scheduler = new BackupScheduler([
    { ...job, run },
    { ...job, id: 'b', intervalMinutes: 2, run: other },
  ]);
  scheduler.start();
  await vi.advanceTimersByTimeAsync(60_000);
  const first = Date.now();
  expect(other).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(scheduler.list()[0]).toEqual({
    id: 'a',
    name: '磁盘',
    type: 'directory',
    intervalMinutes: 1,
    status: 'failed',
    lastSuccessAt: first,
  });
  expect(scheduler.list()[1].lastSuccessAt).toBe(Date.now());
  await vi.advanceTimersByTimeAsync(60_000);
  expect(scheduler.list()[0].status).toBe('idle');
  expect(scheduler.list()[0].lastSuccessAt).toBe(Date.now());
  await scheduler.close();
});

it('identifies disabled schedules by position and reason without logging input', async () => {
  const warn = vi.fn();
  new BackupScheduler(
    [
      { ...job, id: '/secret' },
      { ...job, name: 'bad!' },
      { ...job, intervalMinutes: 0.5 },
      { ...job, type: 'unknown' } as never,
      job,
      job,
      job,
    ],
    warn,
  );
  await Promise.resolve();
  expect(warn.mock.calls).toEqual([
    ['#1', 'Invalid id'],
    ['#2', 'Invalid name'],
    ['#3', 'Invalid intervalMinutes'],
    ['#4', 'Invalid type'],
    ['#5', 'Duplicate id (all matching schedules disabled)'],
    ['#6', 'Duplicate id (all matching schedules disabled)'],
    ['#7', 'Duplicate id (all matching schedules disabled)'],
  ]);
});

it('reports each position disabled by a non-adjacent duplicate exactly once', async () => {
  const warn = vi.fn();
  const scheduler = new BackupScheduler(
    [job, { ...job, id: 'other' }, job],
    warn,
  );
  await Promise.resolve();
  expect(scheduler.list().map(({ id }) => id)).toEqual(['other']);
  expect(warn.mock.calls).toEqual([
    ['#1', 'Duplicate id (all matching schedules disabled)'],
    ['#3', 'Duplicate id (all matching schedules disabled)'],
  ]);
});

it('rejects duplicate ids, paths in public metadata and unsafe timer delays', () => {
  const healthy = { ...job, id: 'b' };
  const mixed = new BackupScheduler([job, healthy, job, job]);
  expect(mixed.list().map(({ id }) => id)).toEqual(['b']);
  for (const patch of [
    { id: '../home' },
    { name: '/private' },
    { name: ' ' },
    { id: 'x'.repeat(65) },
    { name: 'n'.repeat(81) },
    { intervalMinutes: 0 },
    { intervalMinutes: 36000 },
    { intervalMinutes: 1.2 },
  ]) {
    const scheduler = new BackupScheduler([{ ...job, ...patch }, healthy]);
    expect(scheduler.list().map(({ id }) => id)).toEqual(['b']);
  }
  for (const malformed of [
    { ...job, id: 1 },
    { ...job, name: 1 },
    { ...job, type: 'unknown' },
  ]) {
    const scheduler = new BackupScheduler([
      malformed as never,
      {
        id: job.id,
        name: job.name,
        type: job.type,
        intervalMinutes: 1,
        run: job.run,
      },
    ]);
    expect(scheduler.list().map(({ id }) => id)).toEqual([job.id]);
  }
});

it('keeps a valid job after an invalid same-id job and handles unknown run ids', async () => {
  const badFirst = new BackupScheduler([{ ...job, name: '/bad' }, job]);
  expect(badFirst.list().map(({ id }) => id)).toEqual([job.id]);
  badFirst.start();
  expect(badFirst.run('missing')).toBe('unknown');
  await badFirst.close();
});

it('validates positive integer intervals within Node timer bounds', () => {
  expect(isValidBackupInterval(1)).toBe(true);
  expect(isValidBackupInterval(35791)).toBe(true);
  for (const invalid of [0, -1, 0.5, 35792, Number.NaN, Infinity]) {
    expect(isValidBackupInterval(invalid)).toBe(false);
  }
});
