/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expectTypeOf, it } from 'vitest';
import type {
  DaemonAvailableMemorySource,
  DaemonMemoryPressureLevel,
  DaemonMemoryPressureSource,
  DaemonStatusReport,
  DaemonTreeMemoryPressure,
} from '../../src/index.js';
import type { DaemonTreeMemoryPressure as DaemonEntryTreeMemoryPressure } from '../../src/daemon/index.js';

describe('DaemonTreeMemoryPressure SDK surface', () => {
  it('exposes runtime.memory.treePressure as an additive optional member', () => {
    expectTypeOf<
      NonNullable<DaemonStatusReport['runtime']['memory']>['treePressure']
    >().toEqualTypeOf<DaemonTreeMemoryPressure | undefined>();
    expectTypeOf<DaemonTreeMemoryPressure>().toEqualTypeOf<DaemonEntryTreeMemoryPressure>();
  });

  it('mirrors all daemon-memory-pressure fields faithfully', () => {
    expectTypeOf<DaemonTreeMemoryPressure>().toEqualTypeOf<{
      level: DaemonMemoryPressureLevel;
      ratio: number;
      source: DaemonMemoryPressureSource;
      treeRssBytes: number;
      rootRssBytes: number;
      childrenRssBytes: number;
      treeRssRatio: number;
      availableBytes: number;
      availableMemorySource: DaemonAvailableMemorySource;
      childrenSampled: number;
      activeAcpChildren: number;
      coverageComplete: boolean;
    }>();
  });
});
