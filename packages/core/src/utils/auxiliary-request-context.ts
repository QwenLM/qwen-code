/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';

const auxiliaryTimingContext = new AsyncLocalStorage<boolean>();

/**
 * Marks requests issued inside `run` as auxiliary for output-speed timing
 * while keeping their prompt id, request counts, token counts and lifecycle
 * records unchanged.
 */
export function withAuxiliaryRequestTiming<T>(run: () => T): T {
  return auxiliaryTimingContext.run(true, run);
}

export function isAuxiliaryRequestTiming(): boolean {
  return auxiliaryTimingContext.getStore() === true;
}
