/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Marks model calls made outside a chat's own conversation: side queries,
 * compaction summaries, prompt hooks, title generation. They can carry the
 * turn's prompt id, so the id alone does not tell them apart from the chat's
 * requests. The mark is read when the call starts, before any await.
 */
const sideRequestContext = new AsyncLocalStorage<boolean>();

export function isSideRequest(): boolean {
  return sideRequestContext.getStore() === true;
}

export function runAsSideRequest<T>(fn: () => T): T {
  return sideRequestContext.run(true, fn);
}
