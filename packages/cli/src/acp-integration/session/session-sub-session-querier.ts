/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import type { SubSessionQuerier } from '@qwen-code/qwen-code-core';
import { raceWithAbort } from '@qwen-code/qwen-code-core/utils/race-with-abort.js';

/**
 * Build the querier that forwards `list_sub_sessions` / `wait_sub_sessions` to
 * the daemon. The caller's identity is stamped by `request`, never by the model.
 *
 * A cancelled wait must not leave the daemon parked on its own timer, so an
 * aborted call sends the matching `cancelSubSessionQuery`. The pending promise
 * also gets its own rejection handler: `raceWithAbort` settles on the abort
 * first, and a daemon reply arriving afterwards would otherwise be unhandled.
 */
export function createSubSessionQuerier(
  request: (
    method: string,
    params: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>,
): SubSessionQuerier {
  return async (query, signal) => {
    signal.throwIfAborted();
    const requestId = randomUUID();
    const pending = request(SERVE_CONTROL_EXT_METHODS.querySubSessions, {
      ...query,
      requestId,
    });
    pending.catch(() => undefined);
    try {
      return await raceWithAbort(signal, () => pending);
    } finally {
      if (signal.aborted) {
        void request(SERVE_CONTROL_EXT_METHODS.cancelSubSessionQuery, {
          requestId,
        }).catch(() => undefined);
      }
    }
  };
}
