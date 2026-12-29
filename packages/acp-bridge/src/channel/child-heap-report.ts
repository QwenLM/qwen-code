/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChildHeapReport } from '../bridgeTypes.js';

/**
 * Two children's heap marks as one: each high-water mark keeps its maximum,
 * the way the daemon combines workspaces, and an unknown space seen by either
 * child stays named.
 */
export function maxChildHeap(
  a: ChildHeapReport,
  b: ChildHeapReport,
): ChildHeapReport {
  return {
    peakOldGenerationBytes: Math.max(
      a.peakOldGenerationBytes,
      b.peakOldGenerationBytes,
    ),
    peakLiveSetBytes: Math.max(a.peakLiveSetBytes, b.peakLiveSetBytes),
    peakTotalHeapBytes: Math.max(a.peakTotalHeapBytes, b.peakTotalHeapBytes),
    majorGcCount: Math.max(a.majorGcCount, b.majorGcCount),
    majorGcMs: Math.max(a.majorGcMs, b.majorGcMs),
    unclassifiedSpaceNames: [
      ...new Set([...a.unclassifiedSpaceNames, ...b.unclassifiedSpaceNames]),
    ],
  };
}
