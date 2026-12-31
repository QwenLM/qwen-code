/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import {
  WorkerResourceSampler,
  diskFreeBytes,
} from './personal-worker-resources.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('shares rapid samples and reports busy CPU time only for valid deltas', async () => {
  const sampler = new WorkerResourceSampler();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
  const disk = vi.spyOn(fs, 'statfs');
  let user = 100;
  let idle = 10;
  const cpus = vi.spyOn(os, 'cpus').mockImplementation(() => [
    {
      model: 'cpu',
      speed: 1,
      times: { user, idle, irq: 0, sys: 0, nice: 0 },
    },
  ]);
  const roots = ['/a', '/b'];
  const first = sampler.sample(roots);
  expect(sampler.sample(roots)).toBe(first);
  expect((await first).cpuPercent).toBeUndefined();
  expect(cpus).toHaveBeenCalledTimes(1);
  user += 5;
  idle += 15;
  clock.mockReturnValue(15_000);
  const second = await sampler.sample(roots);
  expect(second.cpuPercent).toBe(25);
  expect(second.cpuCount).toBe(1);
  expect(second.singleRootFreeBytes).toBeUndefined();
  expect(disk).not.toHaveBeenCalled();
  expect(cpus).toHaveBeenCalledTimes(2);
  clock.mockReturnValue(30_000);
  expect((await sampler.sample(roots)).cpuPercent).toBeUndefined();
});

it.each([
  [0, 8192, 3072],
  [4096, 4096, 1024],
])(
  'uses Linux MemAvailable within a %i byte limit',
  async (limit, total, available) => {
    vi.stubGlobal(
      'process',
      Object.create(process, {
        platform: { value: 'linux' },
        constrainedMemory: { value: () => limit },
        availableMemory: { value: () => 1024 },
      }),
    );
    vi.spyOn(os, 'totalmem').mockReturnValue(8192);
    vi.spyOn(fs, 'readFile').mockResolvedValue(
      'MemFree: 1 kB\nMemAvailable:  3 kB\n',
    );
    expect(await new WorkerResourceSampler().sample([])).toMatchObject({
      totalMemoryBytes: total,
      availableMemoryBytes: available,
    });
  },
);

it('keeps total memory when the runtime cannot report available memory', async () => {
  vi.stubGlobal(
    'process',
    Object.create(process, {
      platform: { value: 'linux' },
      constrainedMemory: { value: () => 0 },
      availableMemory: { value: () => undefined },
    }),
  );
  vi.spyOn(os, 'totalmem').mockReturnValue(8192);
  vi.spyOn(fs, 'readFile').mockRejectedValue(new Error('no meminfo'));
  const resources = await new WorkerResourceSampler().sample([]);
  expect(resources.totalMemoryBytes).toBe(8192);
  expect(resources).not.toHaveProperty('availableMemoryBytes');
});

it('omits unavailable observations without delaying presence indefinitely', async () => {
  vi.useFakeTimers();
  let settle: (value: never) => void = () => {};
  vi.spyOn(fs, 'statfs').mockImplementation(
    () =>
      new Promise<never>((resolve) => {
        settle = resolve;
      }),
  );
  vi.spyOn(os, 'cpus').mockReturnValue([]);
  vi.spyOn(os, 'totalmem').mockImplementation(() => {
    throw new Error('unavailable');
  });
  const result = new WorkerResourceSampler().sample(['/slow']);
  await vi.advanceTimersByTimeAsync(200);
  expect(await result).toEqual({ arch: process.arch });
  settle({ bavail: 1, bsize: 1 } as never);
  await vi.advanceTimersByTimeAsync(0);
});

it('does not reuse single-root space when the roots change', async () => {
  const sampler = new WorkerResourceSampler();
  const root = process.cwd();
  expect((await sampler.sample([root])).singleRootFreeBytes).toEqual(
    expect.any(Number),
  );
  expect(
    (await sampler.sample([root, '/other'])).singleRootFreeBytes,
  ).toBeUndefined();
});

it('omits unavailable disk space instead of reporting zero', async () => {
  vi.spyOn(fs, 'statfs').mockRejectedValue(new Error('unavailable'));
  expect(await diskFreeBytes('/gone')).toBeUndefined();
});

it('drops the CPU baseline after a long gap instead of averaging the disconnect', async () => {
  const sampler = new WorkerResourceSampler();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
  let user = 100;
  let idle = 10;
  vi.spyOn(os, 'cpus').mockImplementation(() => [
    {
      model: 'cpu',
      speed: 1,
      times: { user, idle, irq: 0, sys: 0, nice: 0 },
    },
  ]);
  await sampler.sample(['/a']);
  user += 1;
  idle += 3599;
  clock.mockReturnValue(3_600_000);
  expect((await sampler.sample(['/a'])).cpuPercent).toBeUndefined();
});

it('drops the baseline when the visible CPU count changes', async () => {
  const sampler = new WorkerResourceSampler();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
  let cores = 4;
  vi.spyOn(os, 'cpus').mockImplementation(() =>
    Array.from({ length: cores }, () => ({
      model: 'cpu',
      speed: 1,
      times: { user: 100, idle: 10, irq: 0, sys: 0, nice: 0 },
    })),
  );
  await sampler.sample([]);
  clock.mockReturnValue(15_000);
  cores = 8;
  expect((await sampler.sample([])).cpuPercent).toBeUndefined();
});

it('keeps the baseline at the gap boundary and drops it just past', async () => {
  const sampler = new WorkerResourceSampler();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
  let user = 100;
  let idle = 10;
  vi.spyOn(os, 'cpus').mockImplementation(() => [
    {
      model: 'cpu',
      speed: 1,
      times: { user, idle, irq: 0, sys: 0, nice: 0 },
    },
  ]);
  await sampler.sample([]);
  user += 5;
  idle += 15;
  clock.mockReturnValue(30_000);
  expect((await sampler.sample([])).cpuPercent).toBe(25);
  user += 5;
  idle += 15;
  clock.mockReturnValue(60_001);
  expect((await sampler.sample([])).cpuPercent).toBeUndefined();
});

it('compares the gap against the sample time, not a cache hit', async () => {
  const sampler = new WorkerResourceSampler();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
  let user = 100;
  let idle = 10;
  vi.spyOn(os, 'cpus').mockImplementation(() => [
    {
      model: 'cpu',
      speed: 1,
      times: { user, idle, irq: 0, sys: 0, nice: 0 },
    },
  ]);
  await sampler.sample([]);
  clock.mockReturnValue(9_000);
  await sampler.sample([]);
  user += 5;
  idle += 15;
  clock.mockReturnValue(38_000);
  expect((await sampler.sample([])).cpuPercent).toBeUndefined();
});

it('resamples after a backward wall-clock jump instead of freezing the cache', async () => {
  const sampler = new WorkerResourceSampler();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
  const cpus = vi.spyOn(os, 'cpus').mockImplementation(() => [
    {
      model: 'cpu',
      speed: 1,
      times: { user: 100, idle: 10, irq: 0, sys: 0, nice: 0 },
    },
  ]);
  await sampler.sample([]);
  clock.mockReturnValue(1_015_000);
  await sampler.sample([]);
  expect(cpus).toHaveBeenCalledTimes(2);
  clock.mockReturnValue(900_010);
  expect((await sampler.sample([])).cpuPercent).toBeUndefined();
  expect(cpus).toHaveBeenCalledTimes(3);
});

it('reports host core count because the percentage is host-wide', async () => {
  vi.spyOn(os, 'cpus').mockImplementation(() =>
    Array.from({ length: 8 }, () => ({
      model: 'cpu',
      speed: 1,
      times: { user: 1, idle: 1, irq: 0, sys: 0, nice: 0 },
    })),
  );
  vi.spyOn(os, 'availableParallelism').mockReturnValue(2);
  expect((await new WorkerResourceSampler().sample([])).cpuCount).toBe(8);
});

it('starts a new statfs read after the previous one settles', async () => {
  const statfs = vi
    .spyOn(fs, 'statfs')
    .mockResolvedValue({ bavail: 1, bsize: 4096 } as never);
  expect(await diskFreeBytes('/settled')).toBe(4096);
  expect(await diskFreeBytes('/settled')).toBe(4096);
  expect(statfs).toHaveBeenCalledTimes(2);
});

it('shares one statfs read per hung path and stops after two concurrent reads', async () => {
  vi.useFakeTimers();
  const settles: Array<(value: never) => void> = [];
  const statfs = vi.spyOn(fs, 'statfs').mockImplementation(
    () =>
      new Promise<never>((resolve) => {
        settles.push(resolve);
      }),
  );
  const pending = diskFreeBytes('/hung-mount');
  await vi.advanceTimersByTimeAsync(200);
  expect(await pending).toBeUndefined();
  expect(diskFreeBytes('/hung-mount')).toBe(pending);
  expect(statfs).toHaveBeenCalledTimes(1);
  const sibling = diskFreeBytes('/hung-sibling');
  await vi.advanceTimersByTimeAsync(200);
  expect(await sibling).toBeUndefined();
  expect(statfs).toHaveBeenCalledTimes(2);
  expect(await diskFreeBytes('/hung-third')).toBeUndefined();
  expect(statfs).toHaveBeenCalledTimes(2);
  for (const settle of settles) settle({ bavail: 1, bsize: 1 } as never);
  await vi.advanceTimersByTimeAsync(0);
  statfs.mockResolvedValueOnce({ bavail: 1, bsize: 4096 } as never);
  expect(await diskFreeBytes('/hung-mount')).toBe(4096);
});
