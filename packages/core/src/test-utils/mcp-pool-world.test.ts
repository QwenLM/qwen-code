/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { McpTransportPool } from '../tools/mcp-transport-pool.js';
import { settlePool } from './mcp-pool-world.js';

describe('settlePool', () => {
  it('waits for zero-delay draining entries to leave draining state', async () => {
    const entry = { currentState: 'draining' };
    const pool = {
      settling: new Set<Promise<unknown>>(),
      entries: new Map([['e1', entry]]),
      opts: { drainDelayMs: 0 },
    } as unknown as McpTransportPool;

    let settled = false;
    const settling = settlePool(pool).then(() => {
      settled = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(settled).toBe(false);

    entry.currentState = 'closed';
    await settling;
    expect(settled).toBe(true);
  });

  it('does not block on draining entries when drainDelayMs is non-zero', async () => {
    const entry = { currentState: 'draining' };
    const pool = {
      settling: new Set<Promise<unknown>>(),
      entries: new Map([['e1', entry]]),
      opts: { drainDelayMs: 1_000 },
    } as unknown as McpTransportPool;

    await settlePool(pool);
    expect(entry.currentState).toBe('draining');
  });
});
