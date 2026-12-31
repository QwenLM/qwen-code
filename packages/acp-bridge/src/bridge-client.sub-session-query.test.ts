/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SubSessionQueryResult } from '@qwen-code/acp-protocol/child/families/sub-sessions.js';
import { describe, expect, it, vi } from 'vitest';
import {
  MAX_CONCURRENT_SUB_SESSION_QUERIES,
  MAX_SUB_SESSION_QUERY_TASK_IDS,
  MAX_SUB_SESSION_QUERY_TIMEOUT_MS,
  MAX_SUB_SESSION_TASK_ID_CHARS,
} from '@qwen-code/qwen-code-core/subSessionConstants';
import { BridgeClient } from './bridgeClient.js';
import { SERVE_CONTROL_EXT_METHODS } from './status.js';

const ABORTED: SubSessionQueryResult = { tasks: [], timedOut: false };

const noFlow = async () => {
  throw new Error('not expected');
};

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

describe('BridgeClient — query and cancel sub-session waits', () => {
  const { querySubSessions, cancelSubSessionQuery } = SERVE_CONTROL_EXT_METHODS;
  const caller = { callerSessionId: 'a', requestId: 'r' };
  const wait = { ...caller, taskIds: ['t'], mode: 'any', timeoutMs: 0 };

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
        new Promise<SubSessionQueryResult>((resolve) => {
          signal.addEventListener('abort', () => resolve(ABORTED));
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
    await expect(first).resolves.toEqual(ABORTED);
    expect(query.mock.calls[1][1].aborted).toBe(false);
    const third = bridge.extMethod(querySubSessions, wait);
    bridge.abortSubSessionQueries();
    await Promise.all([second, third]);
    expect(query).toHaveBeenCalledTimes(3);
  });

  it('caps concurrent blocking waits per connection and frees slots on abort', async () => {
    const query = vi.fn(
      (_info: unknown, signal: AbortSignal) =>
        new Promise<SubSessionQueryResult>((resolve) => {
          signal.addEventListener('abort', () => resolve(ABORTED));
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
    await expect(afterCleanup).resolves.toEqual(ABORTED);
  });

  it('frees the slot of a rejected query, so invalid params cannot exhaust the cap', async () => {
    const query = vi.fn().mockResolvedValue({ tasks: [] });
    const bridge = makeQueryClient(query);
    for (let i = 0; i < MAX_CONCURRENT_SUB_SESSION_QUERIES * 2; i++) {
      await expect(
        bridge.extMethod(querySubSessions, {
          ...wait,
          requestId: `bad-${i}`,
          taskIds: [],
        }),
      ).rejects.toMatchObject({ code: -32602 });
    }
    expect(query).not.toHaveBeenCalled();
    await expect(
      bridge.extMethod(querySubSessions, { ...wait, requestId: 'still-free' }),
    ).resolves.toEqual({ tasks: [] });
  });

  it('still cancels a parked wait while the cap is full', async () => {
    const bridge = makeQueryClient(parkingQuery());
    const inflight = Array.from(
      { length: MAX_CONCURRENT_SUB_SESSION_QUERIES },
      (_, i) =>
        bridge.extMethod(querySubSessions, { ...wait, requestId: `r-${i}` }),
    );
    await expect(
      bridge.extMethod(querySubSessions, { ...wait, requestId: 'overflow' }),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      bridge.extMethod(cancelSubSessionQuery, {
        callerSessionId: 'a',
        requestId: 'r-0',
      }),
    ).resolves.toEqual({});
    await expect(inflight[0]).resolves.toEqual(ABORTED);
    // The freed slot admits one more wait even though the rest still park.
    const admitted = bridge.extMethod(querySubSessions, {
      ...wait,
      requestId: 'overflow',
    });
    await expect(
      bridge.extMethod(cancelSubSessionQuery, {
        callerSessionId: 'a',
        requestId: 'overflow',
      }),
    ).resolves.toEqual({});
    await expect(admitted).resolves.toEqual(ABORTED);
    bridge.abortSubSessionQueries();
    await Promise.all(inflight);
  });
});

// Parks until aborted; the fallback timer keeps a missed abort from hanging
// the suite and discriminates it ({ timedOut } instead of { cancelled }).
function parkingQuery() {
  return vi.fn(
    (_info: unknown, signal: AbortSignal) =>
      new Promise<SubSessionQueryResult>((resolve) => {
        const timer = setTimeout(
          () => resolve({ tasks: [], timedOut: true }),
          250,
        );
        signal.addEventListener('abort', () => {
          clearTimeout(timer);
          resolve(ABORTED);
        });
      }),
  );
}

describe('BridgeClient — filterless list queries share the registration path', () => {
  const { querySubSessions, cancelSubSessionQuery } = SERVE_CONTROL_EXT_METHODS;
  const caller = { callerSessionId: 'a', requestId: 'r' };
  const wait = { ...caller, taskIds: ['t'], mode: 'any', timeoutMs: 0 };

  it('rejects a filterless list once blocking waits fill the cap', async () => {
    const query = parkingQuery();
    const bridge = makeQueryClient(query);
    const inflight = Array.from(
      { length: MAX_CONCURRENT_SUB_SESSION_QUERIES },
      (_, i) =>
        bridge.extMethod(querySubSessions, { ...wait, requestId: `r-${i}` }),
    );
    await expect(
      bridge.extMethod(querySubSessions, { ...caller, requestId: 'list' }),
    ).rejects.toMatchObject({ code: -32602 });
    expect(query).toHaveBeenCalledTimes(MAX_CONCURRENT_SUB_SESSION_QUERIES);
    bridge.abortSubSessionQueries();
    await Promise.all(inflight);
    const afterCleanup = bridge.extMethod(querySubSessions, {
      ...caller,
      requestId: 'list',
    });
    bridge.abortSubSessionQueries();
    await expect(afterCleanup).resolves.toEqual(ABORTED);
  });

  it('cancels a filterless list by requestId and frees its id on settlement', async () => {
    const query = parkingQuery();
    const bridge = makeQueryClient(query);
    const first = bridge.extMethod(querySubSessions, caller);
    await bridge.extMethod(cancelSubSessionQuery, caller);
    await expect(first).resolves.toEqual(ABORTED);
    const second = bridge.extMethod(querySubSessions, caller);
    bridge.abortSubSessionQueries();
    await expect(second).resolves.toEqual(ABORTED);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('aborts an in-flight filterless list on connection teardown', async () => {
    const query = parkingQuery();
    const bridge = makeQueryClient(query);
    const inflight = bridge.extMethod(querySubSessions, caller);
    bridge.abortSubSessionQueries();
    await expect(inflight).resolves.toEqual(ABORTED);
  });

  it('still rejects a duplicate requestId while a filterless list is in flight', async () => {
    const query = parkingQuery();
    const bridge = makeQueryClient(query);
    const first = bridge.extMethod(querySubSessions, caller);
    await expect(
      bridge.extMethod(querySubSessions, caller),
    ).rejects.toMatchObject({ code: -32602 });
    bridge.abortSubSessionQueries();
    await expect(first).resolves.toEqual(ABORTED);
    expect(query).toHaveBeenCalledTimes(1);
  });
});

describe('BridgeClient — query boundaries track the shared core constants', () => {
  const { querySubSessions } = SERVE_CONTROL_EXT_METHODS;
  const caller = { callerSessionId: 'a', requestId: 'r' };

  it('accepts every boundary at its shared maximum', async () => {
    const query = vi.fn().mockResolvedValue({ tasks: [] });
    const bridge = makeQueryClient(query);
    const maxIds = Array.from(
      { length: MAX_SUB_SESSION_QUERY_TASK_IDS },
      (_, i) => `${i}`.padStart(MAX_SUB_SESSION_TASK_ID_CHARS, 't'),
    );
    await expect(
      bridge.extMethod(querySubSessions, {
        callerSessionId: 'a',
        requestId: 'x'.repeat(MAX_SUB_SESSION_TASK_ID_CHARS),
        taskIds: maxIds,
        mode: 'all',
        timeoutMs: MAX_SUB_SESSION_QUERY_TIMEOUT_MS,
      }),
    ).resolves.toEqual({ tasks: [] });
    expect(query).toHaveBeenCalledWith(
      {
        callerSessionId: 'a',
        taskIds: maxIds,
        mode: 'all',
        timeoutMs: MAX_SUB_SESSION_QUERY_TIMEOUT_MS,
      },
      expect.any(AbortSignal),
    );
  });

  it.each([
    { requestId: 'x'.repeat(MAX_SUB_SESSION_TASK_ID_CHARS + 1) },
    {
      taskIds: Array.from(
        { length: MAX_SUB_SESSION_QUERY_TASK_IDS + 1 },
        (_, i) => String(i),
      ),
    },
    { taskIds: ['t'.repeat(MAX_SUB_SESSION_TASK_ID_CHARS + 1)] },
    { timeoutMs: MAX_SUB_SESSION_QUERY_TIMEOUT_MS + 1 },
  ])('rejects one past the shared maximum %j', async (invalid) => {
    const query = vi.fn();
    const bridge = makeQueryClient(query);
    await expect(
      bridge.extMethod(querySubSessions, {
        ...caller,
        taskIds: ['t'],
        mode: 'any',
        timeoutMs: 0,
        ...invalid,
      }),
    ).rejects.toMatchObject({ code: -32602 });
    expect(query).not.toHaveBeenCalled();
  });

  it('caps blocking waits at the shared concurrency maximum', async () => {
    const query = parkingQuery();
    const bridge = makeQueryClient(query);
    const inflight = Array.from(
      { length: MAX_CONCURRENT_SUB_SESSION_QUERIES },
      (_, i) =>
        bridge.extMethod(querySubSessions, {
          ...caller,
          taskIds: ['t'],
          mode: 'any',
          timeoutMs: 0,
          requestId: `r-${i}`,
        }),
    );
    await expect(
      bridge.extMethod(querySubSessions, {
        ...caller,
        taskIds: ['t'],
        mode: 'any',
        timeoutMs: 0,
        requestId: 'overflow',
      }),
    ).rejects.toMatchObject({ code: -32602 });
    bridge.abortSubSessionQueries();
    await Promise.all(inflight);
  });
});
