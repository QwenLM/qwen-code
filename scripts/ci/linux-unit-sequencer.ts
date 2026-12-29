/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { basename, dirname, relative } from 'node:path';
import { BaseSequencer, type TestSpecification } from 'vitest/node';
import timings from './linux-unit-weights.json' with { type: 'json' };

const weights: Record<string, number> = timings;

function packagesBase(root: string): string {
  let dir = dirname(root);
  while (dir !== dirname(dir)) {
    if (basename(dir) === 'packages') return dir;
    dir = dirname(dir);
  }
  return dirname(root);
}

class LinuxUnitSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]) {
    const { root, shard } = this.ctx.config;
    if (!shard || shard.count < 2) return super.shard(files);

    // Every runner must compute the same plan, even with different checkout
    // paths, file discovery order and local Vitest caches.
    const base = packagesBase(root);
    const ranked = files.map((file) => {
      const key = relative(base, file.moduleId).replaceAll('\\', '/');
      return { file, key, seconds: weights[key] ?? 0 };
    });
    ranked.sort(
      (a, b) =>
        b.seconds - a.seconds || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
    );

    // JUnit excludes file collection. Keep file counts even across all shards
    // by splitting each chunk of `count` files, giving heavier files to lighter
    // shards in deterministic index order.
    const count = shard.count;
    const totals = Array<number>(count).fill(0);
    const indices = Array.from({ length: count }, (_, idx) => idx);
    const selected: TestSpecification[] = [];
    for (let i = 0; i < ranked.length; i += count) {
      const order = [...indices].sort((a, b) => totals[a] - totals[b] || a - b);
      for (let k = 0; k < count; k += 1) {
        const entry = ranked[i + k];
        if (!entry) break;
        const bucket = order[k];
        totals[bucket] += entry.seconds;
        if (shard.index === bucket + 1) selected.push(entry.file);
      }
    }
    return selected;
  }
}

export const linuxUnitSequence = process.env['UNIT_TEST_SHARD']
  ? { sequencer: LinuxUnitSequencer }
  : {};
