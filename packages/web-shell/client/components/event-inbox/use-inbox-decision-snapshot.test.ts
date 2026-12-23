// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonInboxCase,
  DaemonInboxCasePage,
} from '@qwen-code/sdk/daemon';
import { useInboxDecisionSnapshot } from './use-inbox-decision-snapshot.js';
import { getCaseEventVersions, setCaseWake } from './inbox-case-wake.js';

function item(id: string, revision = 1): DaemonInboxCase {
  return {
    id,
    workspaceId: 'w',
    correlationKey: 'same',
    title: 'same',
    summary: '',
    eventRefs: [{ id, version: '1' }],
    policyIds: [],
    state: 'awaiting_user',
    revision,
    attempts: 0,
    createdAt: 1,
    updatedAt: 1,
  };
}

function setup() {
  const getInboxAgentStatus = vi
    .fn<DaemonClient['getInboxAgentStatus']>()
    .mockResolvedValue({
      mode: 'assist',
      queued: 0,
      running: 0,
      callsLastHour: 0,
      createdLastDay: 0,
    });
  const listInboxCases = vi
    .fn<DaemonClient['listInboxCases']>()
    .mockResolvedValue({ items: [] });
  const client = {
    getInboxAgentStatus,
    listInboxCases,
  } as unknown as DaemonClient;
  return { client, getInboxAgentStatus, listInboxCases };
}

const unavailable = { available: false, cases: [] };
afterEach(cleanup);

describe('useInboxDecisionSnapshot', () => {
  it('shares an atomic cursor walk without grouping or restarting on render', async () => {
    const { client, listInboxCases, getInboxAgentStatus } = setup();
    const last = Promise.withResolvers<DaemonInboxCasePage>();
    listInboxCases
      .mockResolvedValueOnce({ items: [item('a')], nextCursor: 'next' })
      .mockReturnValueOnce(last.promise);
    const useSnapshot = () => useInboxDecisionSnapshot(client, 'scope');
    const first = renderHook(useSnapshot);
    const second = renderHook(useSnapshot);
    await act(async () => {});
    expect(first.result.current).toMatchObject(unavailable);
    expect(second.result.current).toBe(first.result.current);
    expect(listInboxCases.mock.calls.map(([query]) => query)).toEqual([
      { state: 'awaiting_user', limit: 100 },
      { state: 'awaiting_user', limit: 100, cursor: 'next' },
    ]);
    const refresh = second.result.current.refresh;
    first.unmount();
    expect(listInboxCases.mock.calls[1][1]?.aborted).toBe(false);
    await act(async () =>
      last.resolve({ items: [item('b'), { ...item('c'), state: 'running' }] }),
    );
    second.rerender();
    expect(second.result.current).toEqual({
      available: true,
      cases: [item('a'), item('b')],
      refresh,
    });
    expect(getInboxAgentStatus).toHaveBeenCalledTimes(1);
    const third = renderHook(useSnapshot);
    expect(third.result.current).toBe(second.result.current);
    await act(async () => {});
    expect(second.result.current).toEqual({
      available: true,
      cases: [],
      refresh,
    });
    expect(third.result.current).toBe(second.result.current);
    expect(getInboxAgentStatus).toHaveBeenCalledTimes(2);
    expect(listInboxCases).toHaveBeenCalledTimes(3);
    await act(async () => refresh());
    expect(getInboxAgentStatus).toHaveBeenCalledTimes(3);
  });

  it('revalidates a settled snapshot when a later subscriber joins', async () => {
    const { client, listInboxCases } = setup();
    listInboxCases
      .mockResolvedValueOnce({ items: [item('old')] })
      .mockResolvedValueOnce({ items: [item('fresh')] });
    const useSnapshot = () => useInboxDecisionSnapshot(client, 'scope');
    const first = renderHook(useSnapshot);
    await act(async () => {});
    expect(first.result.current.cases).toEqual([item('old')]);
    expect(listInboxCases).toHaveBeenCalledTimes(1);
    const second = renderHook(useSnapshot);
    expect(second.result.current).toBe(first.result.current);
    await act(async () => {});
    expect(listInboxCases).toHaveBeenCalledTimes(2);
    expect(second.result.current).toMatchObject({
      available: true,
      cases: [item('fresh')],
    });
    expect(first.result.current).toBe(second.result.current);
  });

  it('reuses an in-flight refresh for a subscriber that joins later', async () => {
    const { client, listInboxCases, getInboxAgentStatus } = setup();
    const pending = Promise.withResolvers<DaemonInboxCasePage>();
    listInboxCases.mockReturnValueOnce(pending.promise);
    const useSnapshot = () => useInboxDecisionSnapshot(client, 'scope');
    const first = renderHook(useSnapshot);
    const second = renderHook(useSnapshot);
    await act(async () => {});
    expect(getInboxAgentStatus).toHaveBeenCalledTimes(1);
    expect(listInboxCases).toHaveBeenCalledTimes(1);
    await act(async () => pending.resolve({ items: [item('shared')] }));
    expect(second.result.current).toMatchObject({
      available: true,
      cases: [item('shared')],
    });
    expect(first.result.current).toBe(second.result.current);
  });

  it('isolates clients and scopes and disables reads with undefined scope', async () => {
    const a = setup();
    const b = setup();
    let aCalls = 0;
    a.listInboxCases.mockImplementation(async () => ({
      items: ++aCalls <= 2 ? [item('a')] : [],
    }));
    b.listInboxCases.mockResolvedValue({ items: [item('b')] });
    const useSnapshot = (scope?: string) =>
      useInboxDecisionSnapshot(a.client, scope);
    const original = renderHook(() => useSnapshot('one'));
    const other = renderHook(() => useInboxDecisionSnapshot(b.client, 'one'));
    await act(async () => {});
    expect(original.result.current.cases).toEqual([item('a')]);
    expect(other.result.current.cases).toEqual([item('b')]);
    const changing = renderHook(useSnapshot, {
      initialProps: 'one' as string | undefined,
    });
    expect(changing.result.current).toBe(original.result.current);
    changing.rerender('two');
    expect(changing.result.current).toMatchObject(unavailable);
    await act(async () => {});
    expect(changing.result.current).toMatchObject({
      available: true,
      cases: [],
    });
    changing.rerender(undefined);
    changing.result.current.refresh();
    expect(changing.result.current).toMatchObject(unavailable);
    expect(a.getInboxAgentStatus).toHaveBeenCalledTimes(3);
    expect(original.result.current.cases).toEqual([item('a')]);
  });

  it('marks a failed refresh separately from an empty result and retries when a subscriber joins', async () => {
    const { client, listInboxCases } = setup();
    listInboxCases
      .mockResolvedValueOnce({ items: [item('a')] })
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ items: [] })
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ items: [item('a'), item('b')] });
    const useSnapshot = () => useInboxDecisionSnapshot(client, 'scope');
    const sidebar = renderHook(useSnapshot);
    await act(async () => {});
    expect(sidebar.result.current).toMatchObject({
      available: true,
      cases: [item('a')],
    });
    expect(sidebar.result.current.failed).toBeUndefined();

    await act(async () => sidebar.result.current.refresh());
    expect(sidebar.result.current).toMatchObject(unavailable);
    expect(sidebar.result.current.failed).toBe(true);

    await act(async () => sidebar.result.current.refresh());
    expect(sidebar.result.current).toMatchObject({
      available: true,
      cases: [],
    });
    expect(sidebar.result.current.failed).toBeUndefined();

    await act(async () => sidebar.result.current.refresh());
    expect(sidebar.result.current.failed).toBe(true);

    const panel = renderHook(useSnapshot);
    await act(async () => {});
    expect(listInboxCases).toHaveBeenCalledTimes(5);
    expect(sidebar.result.current).toMatchObject({
      available: true,
      cases: [item('a'), item('b')],
    });
    expect(sidebar.result.current.failed).toBeUndefined();
    expect(panel.result.current).toBe(sidebar.result.current);
  });

  it('treats a missing inbox route as unsupported instead of a failed refresh', async () => {
    const { client, listInboxCases } = setup();
    listInboxCases.mockRejectedValueOnce(
      Object.assign(new Error('not found'), { status: 404 }),
    );
    const { result } = renderHook(() =>
      useInboxDecisionSnapshot(client, 'scope'),
    );
    await act(async () => {});
    expect(result.current).toMatchObject(unavailable);
    expect(result.current.failed).toBeUndefined();
  });

  it('ignores superseded pages even when the transport ignores cancellation', async () => {
    const { client, listInboxCases } = setup();
    const stale = Promise.withResolvers<DaemonInboxCasePage>();
    listInboxCases
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce({ items: [item('fresh')] });
    const { result } = renderHook(() =>
      useInboxDecisionSnapshot(client, 'scope'),
    );
    await act(async () => {});
    await act(async () => result.current.refresh());
    expect(listInboxCases.mock.calls[0][1]?.aborted).toBe(true);
    await act(async () =>
      stale.resolve({ items: [item('old')], nextCursor: 'old' }),
    );
    expect(result.current.cases).toEqual([item('fresh')]);
    expect(listInboxCases).toHaveBeenCalledTimes(2);
  });

  it('aborts on final unsubscribe and never revives released data or callbacks', async () => {
    const { client, getInboxAgentStatus, listInboxCases } = setup();
    listInboxCases.mockResolvedValueOnce({ items: [item('old')] });
    const useSnapshot = () => useInboxDecisionSnapshot(client, 'scope');
    const first = renderHook(useSnapshot);
    await act(async () => {});
    const { refresh } = first.result.current;
    refresh();
    first.unmount();
    expect(getInboxAgentStatus.mock.calls[1][0]?.aborted).toBe(true);
    const second = renderHook(useSnapshot);
    refresh();
    expect(second.result.current).toMatchObject(unavailable);
    await act(async () => {});
    expect(second.result.current).toMatchObject({ available: true, cases: [] });
    expect(getInboxAgentStatus).toHaveBeenCalledTimes(3);
    expect(listInboxCases).toHaveBeenCalledTimes(2);
  });

  it('drops stale and partial totals on failure or a cursor cycle and can recover', async () => {
    const { client, listInboxCases } = setup();
    listInboxCases
      .mockResolvedValueOnce({ items: [item('old')] })
      .mockResolvedValueOnce({ items: [item('a')], nextCursor: 'a' })
      .mockRejectedValueOnce(new Error('gone'))
      .mockResolvedValueOnce({ items: [item('a')], nextCursor: 'a' })
      .mockResolvedValueOnce({ items: [item('b')], nextCursor: 'b' })
      .mockResolvedValueOnce({ items: [item('a')], nextCursor: 'a' });
    const { result } = renderHook(() =>
      useInboxDecisionSnapshot(client, 'scope'),
    );
    await act(async () => {});
    expect(result.current.cases).toEqual([item('old')]);
    await act(async () => result.current.refresh());
    expect(result.current).toMatchObject(unavailable);
    await act(async () => result.current.refresh());
    expect(listInboxCases).toHaveBeenCalledTimes(6);
    expect(result.current).toMatchObject(unavailable);
    await act(async () => result.current.refresh());
    expect(result.current.available).toBe(true);
  });

  it('refreshes subscribed snapshots on the wake cadence only while reminders are pending', async () => {
    vi.useFakeTimers();
    window.localStorage.clear();
    try {
      const { client, listInboxCases } = setup();
      const waiting = item('wake', 7);
      listInboxCases
        .mockResolvedValueOnce({ items: [waiting] })
        .mockResolvedValueOnce({ items: [item('wake', 8)] });
      const { result, unmount } = renderHook(() =>
        useInboxDecisionSnapshot(client, 'scope'),
      );
      await act(async () => {});
      expect(result.current.cases).toEqual([waiting]);

      await act(async () => {
        vi.advanceTimersByTime(60_000);
      });
      await act(async () => {});
      expect(listInboxCases).toHaveBeenCalledTimes(1);

      act(() => {
        setCaseWake(
          waiting,
          {
            kind: 'case_updated',
            updatedAt: waiting.updatedAt,
            eventVersions: getCaseEventVersions(waiting),
          },
          10_000,
        );
      });
      await act(async () => {
        vi.advanceTimersByTime(30_000);
      });
      await act(async () => {});
      expect(listInboxCases).toHaveBeenCalledTimes(2);
      expect(result.current.cases).toEqual([item('wake', 8)]);

      unmount();
      await act(async () => {
        vi.advanceTimersByTime(90_000);
      });
      expect(listInboxCases).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      window.localStorage.clear();
    }
  });

  it('falls back without fetching cases when off or unsupported', async () => {
    const { client, getInboxAgentStatus, listInboxCases } = setup();
    listInboxCases.mockResolvedValueOnce({ items: [item('a')] });
    const { result } = renderHook(() =>
      useInboxDecisionSnapshot(client, 'scope'),
    );
    await act(async () => {});
    expect(result.current.available).toBe(true);
    getInboxAgentStatus
      .mockResolvedValueOnce({
        mode: 'off',
        queued: 0,
        running: 0,
        callsLastHour: 0,
        createdLastDay: 0,
      })
      .mockRejectedValueOnce(new Error('404'));
    await act(async () => result.current.refresh());
    expect(result.current).toMatchObject(unavailable);
    await act(async () => result.current.refresh());
    expect(result.current).toMatchObject(unavailable);
    expect(listInboxCases).toHaveBeenCalledTimes(1);
  });
});
