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
    if (shard?.count !== 2) return super.shard(files);

    // Both runners must compute the same plan, even with different checkout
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

    // JUnit excludes file collection. Keep file counts even by splitting
    // each pair, giving the more expensive file to the lighter shard.
    const totals = [0, 0];
    const selected = [];
    for (let i = 0; i < ranked.length; i += 2) {
      const lighter = totals[0] <= totals[1] ? 0 : 1;
      const heavier = 1 - lighter;
      const first = ranked[i];
      const second = ranked[i + 1];
      totals[lighter] += first.seconds;
      totals[heavier] += second?.seconds ?? 0;
      const pick = shard.index === lighter + 1 ? first : second;
      if (pick) selected.push(pick.file);
    }
    return selected;
  }
}

export const linuxUnitSequence = process.env['UNIT_TEST_SHARD']
  ? { sequencer: LinuxUnitSequencer }
  : {};
