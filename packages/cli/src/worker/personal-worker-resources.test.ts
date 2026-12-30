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

it('omits unavailable observations without delaying presence indefinitely', async () => {
  vi.useFakeTimers();
  vi.spyOn(fs, 'statfs').mockImplementation(() => new Promise<never>(() => {}));
  vi.spyOn(os, 'cpus').mockReturnValue([]);
  vi.spyOn(os, 'totalmem').mockImplementation(() => {
    throw new Error('unavailable');
  });
  const result = new WorkerResourceSampler().sample(['/slow']);
  await vi.advanceTimersByTimeAsync(200);
  expect(await result).toEqual({ arch: process.arch });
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
