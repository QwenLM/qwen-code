/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { BridgeClient } from './bridgeClient.js';
import { SERVE_CONTROL_EXT_METHODS } from './status.js';

const noFlow = async () => {
  throw new Error('not expected');
};

describe('BridgeClient — query and cancel sub-session waits', () => {
  const { querySubSessions, cancelSubSessionQuery } = SERVE_CONTROL_EXT_METHODS;
  const caller = { callerSessionId: 'a', requestId: 'r' };
  const wait = { ...caller, taskIds: ['t'], mode: 'any', timeoutMs: 0 };

  function makeQueryClient(
    query: ConstructorParameters<typeof BridgeClient>[31],
  ) {
    const args: ConstructorParameters<typeof BridgeClient> = [
      () => undefined,
      noFlow as never,
      { request: noFlow } as never,
      0,
      Infinity,
    ];
    args[9] = (id) => id === 'a' || id === 'b';
    args[31] = query;
    return new BridgeClient(...args);
  }

  it('passes only owned caller and query fields to the launcher', async () => {
    const query = vi.fn().mockResolvedValue({ tasks: [] });
    const bridge = makeQueryClient(query);
    await expect(bridge.extMethod(querySubSessions, caller)).resolves.toEqual({
      tasks: [],
    });
    expect(query).toHaveBeenCalledWith(
      { callerSessionId: 'a' },
      expect.any(AbortSignal),
    );
    await bridge.extMethod(querySubSessions, { ...wait, workspace: 'other' });
    expect(query).toHaveBeenLastCalledWith(
      { callerSessionId: 'a', taskIds: ['t'], mode: 'any', timeoutMs: 0 },
      expect.any(AbortSignal),
    );
  });

  it('returns methodNotFound when no query handler is wired', async () => {
    const bridge = makeQueryClient(undefined);
    await expect(
      bridge.extMethod(querySubSessions, caller),
    ).rejects.toMatchObject({ code: -32601 });
    await expect(
      bridge.extMethod(cancelSubSessionQuery, caller),
    ).rejects.toMatchObject({ code: -32601 });
  });

  it.each([
    { callerSessionId: 'foreign' },
    { requestId: '' },
    { requestId: '   ' },
    { requestId: 'x'.repeat(257) },
    { taskIds: [] },
    { taskIds: ['t', 't'] },
    { taskIds: Array.from({ length: 21 }, (_, i) => String(i)) },
    { taskIds: [' '] },
    { taskIds: ['a b'] },
    { taskIds: ['x'.repeat(257)] },
    { taskIds: [1] },
    { mode: 'some' },
    { timeoutMs: 0.5 },
    { timeoutMs: -1 },
    { timeoutMs: 300001 },
  ])('rejects invalid input %j', async (invalid) => {
    const query = vi.fn();
    const bridge = makeQueryClient(query);
    await expect(
      bridge.extMethod(querySubSessions, { ...wait, ...invalid }),
    ).rejects.toMatchObject({ code: -32602 });
    expect(query).not.toHaveBeenCalled();
  });

  it('cancels only the matching wait, releasing its id after settlement', async () => {
    const query = vi.fn(
      (_info: unknown, signal: AbortSignal) =>
        new Promise<Record<string, unknown>>((resolve) => {
          signal.addEventListener('abort', () => resolve({ cancelled: true }));
        }),
    );
    const bridge = makeQueryClient(query);
    const first = bridge.extMethod(querySubSessions, wait);
    const second = bridge.extMethod(querySubSessions, {
      ...wait,
      callerSessionId: 'b',
    });
    await expect(
      bridge.extMethod(querySubSessions, wait),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      bridge.extMethod(cancelSubSessionQuery, {
        ...caller,
        callerSessionId: 'foreign',
      }),
    ).rejects.toMatchObject({ code: -32602 });
    expect(query.mock.calls[0][1].aborted).toBe(false);
    await bridge.extMethod(cancelSubSessionQuery, caller);
    await expect(first).resolves.toEqual({ cancelled: true });
    expect(query.mock.calls[1][1].aborted).toBe(false);
    const third = bridge.extMethod(querySubSessions, wait);
    bridge.abortSubSessionQueries();
    await Promise.all([second, third]);
    expect(query).toHaveBeenCalledTimes(3);
  });

  it('caps concurrent blocking waits per connection and frees slots on abort', async () => {
    const query = vi.fn(
      (_info: unknown, signal: AbortSignal) =>
        new Promise<Record<string, unknown>>((resolve) => {
          signal.addEventListener('abort', () => resolve({ cancelled: true }));
        }),
    );
    const bridge = makeQueryClient(query);
    const inflight = Array.from({ length: 32 }, (_, i) =>
      bridge.extMethod(querySubSessions, { ...wait, requestId: `r-${i}` }),
    );
    await expect(
      bridge.extMethod(querySubSessions, { ...wait, requestId: 'overflow' }),
    ).rejects.toMatchObject({ code: -32602 });
    expect(query).toHaveBeenCalledTimes(32);
    bridge.abortSubSessionQueries();
    await Promise.all(inflight);
    const afterCleanup = bridge.extMethod(querySubSessions, {
      ...wait,
      requestId: 'overflow',
    });
    bridge.abortSubSessionQueries();
    await expect(afterCleanup).resolves.toEqual({ cancelled: true });
  });
});
