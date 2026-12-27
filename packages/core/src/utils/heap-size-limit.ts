/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createRequire } from 'node:module';
import { totalmem } from 'node:os';
import { getHeapStatistics } from 'node:v8';

type MemoryUsage = () => { peak: number };

function loadBunMemoryUsage(): MemoryUsage | undefined {
  // Bun 1.5.0 computes heap_size_limit from peak RSS, but also walks the
  // entire JS heap for unrelated fields. Recheck this formula on upgrades.
  if (process.versions['bun'] !== '1.5.0') return undefined;
  try {
    const jsc = createRequire(import.meta.url)('bun:jsc') as {
      memoryUsage?: MemoryUsage;
    };
    return jsc.memoryUsage;
  } catch {
    return undefined;
  }
}

let memoryUsage = loadBunMemoryUsage();

export function getHeapSizeLimit(): number {
  if (memoryUsage) {
    try {
      // Peak RSS and available physical memory can both change after startup.
      const limit = Math.min(memoryUsage().peak * 10, totalmem());
      if (Number.isFinite(limit) && limit > 0) return limit;
    } catch {
      // Fall back to the runtime's own implementation for this process.
    }
    memoryUsage = undefined;
  }
  return getHeapStatistics().heap_size_limit;
}
