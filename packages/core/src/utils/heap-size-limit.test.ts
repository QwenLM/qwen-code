/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, expect, it, vi } from 'vitest';

const { peak, full, physical } = vi.hoisted(() => ({
  peak: vi.fn<() => { peak: number }>(),
  full: vi.fn(() => ({ heap_size_limit: 123 })),
  physical: vi.fn(() => 1000),
}));

vi.mock('node:module', () => ({
  createRequire: () => () => ({ memoryUsage: peak }),
}));
vi.mock('node:os', () => ({ totalmem: physical }));
vi.mock('node:v8', () => ({ getHeapStatistics: full }));

async function reader(bun?: string) {
  vi.stubGlobal('process', {
    ...process,
    versions: { ...process.versions, bun },
  });
  return (await import('./heap-size-limit.js')).getHeapSizeLimit;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
  vi.clearAllMocks();
});

it('recomputes the Bun limit as peak usage and the memory cap change', async () => {
  const read = await reader('1.5.0');
  peak.mockReturnValueOnce({ peak: 20 }).mockReturnValue({ peak: 180 });
  expect(read()).toBe(200);
  expect(read()).toBe(1000);
  physical.mockReturnValueOnce(512);
  expect(read()).toBe(512);
  expect(full).not.toHaveBeenCalled();
});

it.each([undefined, '1.6.0'])(
  'uses the runtime API for Bun version %s',
  async (bun) => {
    const read = await reader(bun);
    full.mockReturnValueOnce({ heap_size_limit: 456 });
    expect(read()).toBe(456);
    expect(read()).toBe(123);
    expect(peak).not.toHaveBeenCalled();
  },
);

it('falls back permanently when the fast path fails', async () => {
  const read = await reader('1.5.0');
  peak.mockImplementationOnce(() => {
    throw new Error('unavailable');
  });
  expect(read()).toBe(123);
  expect(read()).toBe(123);
  expect(peak).toHaveBeenCalledTimes(1);
});
