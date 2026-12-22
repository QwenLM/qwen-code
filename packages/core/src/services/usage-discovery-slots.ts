/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Semaphore } from 'async-mutex';

/**
 * Bounded concurrency for usage discovery I/O (readdir + stat), shared so
 * concurrent usage loads (e.g. multi-root dashboard loads) stay within one
 * global budget of 16 instead of scaling by load count.
 */
export const DISCOVERY_CONCURRENCY = 16;
const discoverySlots = new Semaphore(DISCOVERY_CONCURRENCY);
export const withDiscoverySlot = <T>(fn: () => Promise<T>): Promise<T> =>
  discoverySlots.runExclusive(fn);
