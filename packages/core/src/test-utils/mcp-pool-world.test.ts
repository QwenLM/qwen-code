/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as GenAiLib from '@google/genai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeMCPServerStatus } from '../tools/mcp-status.js';
import type { McpTransportPool } from '../tools/mcp-transport-pool.js';
import { fake, fakeMcpToTool, resetFake } from './mcp-fake-sdk.js';
import { add, settlePool, world } from './mcp-pool-world.js';

vi.mock('@modelcontextprotocol/client', async (importOriginal) =>
  (await import('./mcp-fake-sdk.js')).fakeClientModule(importOriginal),
);
vi.mock('@modelcontextprotocol/client/stdio', async () =>
  (await import('./mcp-fake-sdk.js')).fakeStdioModule(),
);
vi.mock('../mcp/oauth-token-storage.js', () => ({
  MCPOAuthTokenStorage: vi.fn(() => ({ getCredentials: async () => null })),
}));
vi.mock('@google/genai', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  mcpToTool: vi.fn(),
}));

beforeEach(() => {
  resetFake();
  vi.mocked(GenAiLib.mcpToTool).mockImplementation(
    fakeMcpToTool as unknown as typeof GenAiLib.mcpToTool,
  );
});

afterEach(() => {
  removeMCPServerStatus('srv');
  vi.restoreAllMocks();
});

describe('settlePool', () => {
  it('waits for zero-delay draining entries to leave draining state', async () => {
    const entry = { currentState: 'draining' };
    const pool = {
      settling: new Map<Promise<unknown>, unknown>(),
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
      settling: new Map<Promise<unknown>, unknown>(),
      entries: new Map([['e1', entry]]),
      opts: { drainDelayMs: 1_000 },
    } as unknown as McpTransportPool;

    await settlePool(pool);
    expect(entry.currentState).toBe('draining');
  });

  it('waits for a real zero-delay pool entry whose transport close is gated', async () => {
    const { pool, open } = world({ drainDelayMs: 0 });
    const session = open('a');
    await add(session, 'one');

    expect(fake.live.size).toBe(1);
    expect(fake.processes.size).toBe(1);
    expect(pool.getSnapshot().total).toBe(1);

    let releaseClose!: () => void;
    const closeGate = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    const [proc] = [...fake.processes];
    const origClose = proc.close;
    proc.close = async () => {
      await closeGate;
      await origClose();
    };

    pool.releaseSession(session.id);

    const { entries, settling } = pool as unknown as {
      entries: Map<string, { currentState: string }>;
      settling: Map<Promise<unknown>, unknown>;
    };
    expect([...entries.values()].map((e) => e.currentState)).toEqual([
      'draining',
    ]);

    let settled = false;
    const settlingPromise = settlePool(pool).then(() => {
      settled = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(settled).toBe(false);

    releaseClose();
    await settlingPromise;

    expect(settled).toBe(true);
    expect(fake.live.size).toBe(0);
    expect(fake.processes.size).toBe(0);
    expect(pool.getSnapshot().total).toBe(0);
    expect(settling.size).toBe(0);
  });
});
