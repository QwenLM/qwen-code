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
import {
  syncInboxDecisionCase,
  useInboxDecisionSnapshot,
} from './use-inbox-decision-snapshot.js';
import {
  getCaseEventVersions,
  hasPendingCaseWakes,
  setCaseWake,
} from './inbox-case-wake.js';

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
    const revalidate = second.result.current.revalidate;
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
      revalidate,
    });
    expect(getInboxAgentStatus).toHaveBeenCalledTimes(1);
    const third = renderHook(useSnapshot);
    expect(third.result.current).toBe(second.result.current);
    await act(async () => {});
    expect(second.result.current).toEqual({
      available: true,
      cases: [],
      refresh,
      revalidate,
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

  it('reports a failed initial load and retries when a subscriber joins', async () => {
    const { client, listInboxCases } = setup();
    listInboxCases
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ items: [item('a'), item('b')] });
    const useSnapshot = () => useInboxDecisionSnapshot(client, 'scope');
    const sidebar = renderHook(useSnapshot);
    await act(async () => {});
    expect(sidebar.result.current).toMatchObject({
      ...unavailable,
      reason: 'failed',
    });

    const panel = renderHook(useSnapshot);
    await act(async () => {});
    expect(listInboxCases).toHaveBeenCalledTimes(2);
    expect(sidebar.result.current).toMatchObject({
      available: true,
      cases: [item('a'), item('b')],
    });
    expect(sidebar.result.current.reason).toBeUndefined();
    expect(panel.result.current).toBe(sidebar.result.current);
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

  it('keeps the last complete snapshot on transient failure or a cursor cycle and recovers', async () => {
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
    expect(result.current).toMatchObject({
      available: true,
      cases: [item('old')],
    });
    await act(async () => result.current.refresh());
    expect(listInboxCases).toHaveBeenCalledTimes(6);
    expect(result.current).toMatchObject({
      available: true,
      cases: [item('old')],
    });
    await act(async () => result.current.refresh());
    expect(result.current.available).toBe(true);
  });

  it('keeps polling after a transient failure and reloads the full snapshot on recovery', async () => {
    vi.useFakeTimers();
    window.localStorage.clear();
    try {
      const { client, listInboxCases } = setup();
      const snoozed = item('a', 7);
      const sibling = item('b', 2);
      const recovered = item('a', 8);
      listInboxCases
        .mockResolvedValueOnce({ items: [snoozed, sibling] })
        .mockRejectedValueOnce(new Error('transient network failure'))
        .mockResolvedValueOnce({ items: [recovered, sibling] });
      const { result } = renderHook(() =>
        useInboxDecisionSnapshot(client, 'scope'),
      );
      await act(async () => {});
      expect(result.current.cases).toEqual([snoozed, sibling]);
      act(() => {
        setCaseWake(
          snoozed,
          {
            kind: 'case_updated',
            updatedAt: snoozed.updatedAt,
            eventVersions: getCaseEventVersions(snoozed),
          },
          10_000,
        );
      });

      await act(async () => {
        vi.advanceTimersByTime(30_000);
      });
      await act(async () => {});
      expect(result.current).toMatchObject({
        available: true,
        cases: [snoozed, sibling],
        reason: 'failed',
      });
      expect(listInboxCases).toHaveBeenCalledTimes(2);

      await act(async () => {
        vi.advanceTimersByTime(30_000);
      });
      await act(async () => {});
      expect(listInboxCases).toHaveBeenCalledTimes(3);
      expect(result.current.cases).toEqual([recovered, sibling]);
    } finally {
      vi.useRealTimers();
      window.localStorage.clear();
    }
  });

  it('skips timer polls while a paginated refresh is still in flight', async () => {
    vi.useFakeTimers();
    window.localStorage.clear();
    try {
      const { client, listInboxCases } = setup();
      const waiting = item('wake', 7);
      const page1 = Promise.withResolvers<DaemonInboxCasePage>();
      const page2 = Promise.withResolvers<DaemonInboxCasePage>();
      listInboxCases
        .mockResolvedValueOnce({ items: [waiting] })
        .mockReturnValueOnce(page1.promise)
        .mockReturnValueOnce(page2.promise);
      const { result } = renderHook(() =>
        useInboxDecisionSnapshot(client, 'scope'),
      );
      await act(async () => {});
      expect(result.current.cases).toEqual([waiting]);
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
      expect(listInboxCases).toHaveBeenCalledTimes(2);
      const firstSignal = listInboxCases.mock.calls[1][1];
      expect(firstSignal?.aborted).toBe(false);

      await act(async () => {
        vi.advanceTimersByTime(16_000);
        page1.resolve({ items: [item('other', 1)], nextCursor: 'p2' });
      });
      await act(async () => {});
      expect(listInboxCases).toHaveBeenCalledTimes(3);
      const secondSignal = listInboxCases.mock.calls[2][1];
      expect(secondSignal?.aborted).toBe(false);

      await act(async () => {
        vi.advanceTimersByTime(30_000);
      });
      expect(listInboxCases).toHaveBeenCalledTimes(3);
      expect(firstSignal?.aborted).toBe(false);
      expect(secondSignal?.aborted).toBe(false);

      await act(async () => {
        page2.resolve({ items: [item('wake', 8)] });
      });
      await act(async () => {});
      expect(result.current.cases).toEqual([item('other', 1), item('wake', 8)]);
      expect(listInboxCases).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
      window.localStorage.clear();
    }
  });

  it('merges the newest open-detail case into the shared snapshot without downgrading', async () => {
    const { client, listInboxCases } = setup();
    const oldCase = { ...item('detail', 3), updatedAt: 2, title: 'old' };
    const other = item('other', 1);
    const detail = {
      ...item('detail', 3),
      updatedAt: 5,
      title: 'new',
      eventRefs: [{ id: 'detail', version: 'v2' }],
    };
    listInboxCases
      .mockResolvedValueOnce({ items: [oldCase, other] })
      .mockResolvedValue({ items: [oldCase, other] });
    const first = renderHook(() => useInboxDecisionSnapshot(client, 'scope'));
    const second = renderHook(() => useInboxDecisionSnapshot(client, 'scope'));
    await act(async () => {});
    expect(first.result.current.cases).toEqual([oldCase, other]);

    await act(async () => {
      syncInboxDecisionCase(client, detail);
    });
    expect(first.result.current.cases).toEqual([detail, other]);
    expect(second.result.current).toBe(first.result.current);
    const unchanged = first.result.current;
    await act(async () => {
      syncInboxDecisionCase(client, detail);
    });
    expect(first.result.current).toBe(unchanged);

    await act(async () => {
      syncInboxDecisionCase(client, { ...oldCase, title: 'stale' });
    });
    expect(first.result.current.cases).toEqual([detail, other]);
  });

  it('keeps a newer synced case when an older in-flight list response arrives', async () => {
    const { client, listInboxCases } = setup();
    const oldRow = {
      ...item('case', 7),
      updatedAt: 7_000,
      eventRefs: [{ id: 'event', version: 'v1' }],
    };
    const detail = {
      ...item('case', 7),
      updatedAt: 8_000,
      eventRefs: [{ id: 'event', version: 'v2' }],
    };
    const nextUpdate = {
      ...item('case', 7),
      updatedAt: 9_000,
      eventRefs: [{ id: 'event', version: 'v3' }],
    };
    const pending = Promise.withResolvers<DaemonInboxCasePage>();
    listInboxCases
      .mockResolvedValueOnce({ items: [oldRow] })
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ items: [nextUpdate] });
    const { result } = renderHook(() =>
      useInboxDecisionSnapshot(client, 'scope'),
    );
    await act(async () => {});
    expect(result.current.cases).toEqual([oldRow]);

    act(() => result.current.refresh());
    await act(async () => {
      syncInboxDecisionCase(client, detail);
    });
    expect(result.current.cases).toEqual([detail]);
    await act(async () => {
      pending.resolve({ items: [oldRow] });
    });
    expect(result.current.cases).toEqual([detail]);

    await act(async () => result.current.refresh());
    expect(result.current.cases).toEqual([nextUpdate]);
  });

  it('keeps a detail-synced case missing from an in-flight list response and confirms once', async () => {
    window.localStorage.clear();
    try {
      const { client, getInboxAgentStatus, listInboxCases } = setup();
      const initial = item('a', 1);
      const sibling = item('b', 1);
      const detail = item('a', 2);
      const pending = Promise.withResolvers<DaemonInboxCasePage>();
      const confirmation = Promise.withResolvers<DaemonInboxCasePage>();
      listInboxCases
        .mockResolvedValueOnce({ items: [initial, sibling] })
        .mockReturnValueOnce(pending.promise)
        .mockReturnValueOnce(confirmation.promise);
      const { result } = renderHook(() =>
        useInboxDecisionSnapshot(client, 'scope'),
      );
      await act(async () => {});
      await act(async () => {
        result.current.refresh();
      });
      expect(listInboxCases).toHaveBeenCalledTimes(2);
      await act(async () => {
        syncInboxDecisionCase(client, detail);
      });
      expect(result.current.cases).toEqual([detail, sibling]);
      act(() => {
        setCaseWake(
          detail,
          {
            kind: 'until',
            until: Date.now() + 30 * 60 * 1000,
          },
          Date.now(),
        );
      });

      await act(async () => {
        pending.resolve({ items: [sibling] });
      });
      expect(result.current.cases).toEqual([sibling, detail]);
      expect(hasPendingCaseWakes(result.current.cases)).toBe(true);
      expect(listInboxCases).toHaveBeenCalledTimes(3);
      expect(getInboxAgentStatus).toHaveBeenCalledTimes(3);

      await act(async () => {
        confirmation.resolve({ items: [detail, sibling] });
      });
      expect(result.current.cases).toEqual([detail, sibling]);
      expect(listInboxCases).toHaveBeenCalledTimes(3);
    } finally {
      window.localStorage.clear();
    }
  });

  it('does not resurrect a case removed by detail sync from an older list response', async () => {
    const { client, listInboxCases } = setup();
    const waiting = item('a', 1);
    const sibling = item('b', 1);
    const pending = Promise.withResolvers<DaemonInboxCasePage>();
    const confirmation = Promise.withResolvers<DaemonInboxCasePage>();
    listInboxCases
      .mockResolvedValueOnce({ items: [waiting, sibling] })
      .mockReturnValueOnce(pending.promise)
      .mockReturnValueOnce(confirmation.promise);
    const { result } = renderHook(() =>
      useInboxDecisionSnapshot(client, 'scope'),
    );
    await act(async () => {});
    await act(async () => {
      result.current.refresh();
    });
    await act(async () => {
      syncInboxDecisionCase(client, { ...waiting, state: 'deferred' });
    });
    expect(result.current.cases).toEqual([sibling]);

    await act(async () => {
      pending.resolve({ items: [waiting, sibling] });
    });
    expect(result.current.cases).toEqual([sibling]);
    expect(listInboxCases).toHaveBeenCalledTimes(3);

    await act(async () => {
      confirmation.resolve({ items: [sibling] });
    });
    expect(result.current.cases).toEqual([sibling]);
    expect(listInboxCases).toHaveBeenCalledTimes(3);
  });

  it('accepts a newer re-entry returned by the confirmation refresh', async () => {
    const { client, listInboxCases } = setup();
    const waiting = item('a', 1);
    const sibling = item('b', 1);
    const pending = Promise.withResolvers<DaemonInboxCasePage>();
    const confirmation = Promise.withResolvers<DaemonInboxCasePage>();
    listInboxCases
      .mockResolvedValueOnce({ items: [waiting, sibling] })
      .mockReturnValueOnce(pending.promise)
      .mockReturnValueOnce(confirmation.promise);
    const { result } = renderHook(() =>
      useInboxDecisionSnapshot(client, 'scope'),
    );
    await act(async () => {});
    await act(async () => {
      result.current.refresh();
    });
    await act(async () => {
      syncInboxDecisionCase(client, { ...waiting, state: 'deferred' });
    });
    await act(async () => {
      pending.resolve({ items: [waiting, sibling] });
    });
    const reentered = item('a', 2);
    await act(async () => {
      confirmation.resolve({ items: [reentered, sibling] });
    });
    expect(result.current.cases).toEqual([reentered, sibling]);
  });

  it('carries a detail sync across an overlapping refresh before confirming', async () => {
    const { client, listInboxCases } = setup();
    const initial = item('a', 1);
    const sibling = item('b', 1);
    const detail = item('a', 2);
    const first = Promise.withResolvers<DaemonInboxCasePage>();
    const second = Promise.withResolvers<DaemonInboxCasePage>();
    const confirmation = Promise.withResolvers<DaemonInboxCasePage>();
    listInboxCases
      .mockResolvedValueOnce({ items: [initial, sibling] })
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockReturnValueOnce(confirmation.promise);
    const { result } = renderHook(() =>
      useInboxDecisionSnapshot(client, 'scope'),
    );
    await act(async () => {});
    await act(async () => {
      result.current.refresh();
    });
    await act(async () => {
      syncInboxDecisionCase(client, detail);
    });
    expect(result.current.cases).toEqual([detail, sibling]);
    await act(async () => {
      result.current.refresh();
    });
    expect(listInboxCases.mock.calls[1][1]?.aborted).toBe(true);
    expect(listInboxCases).toHaveBeenCalledTimes(3);
    await act(async () => {
      first.resolve({ items: [sibling] });
    });
    expect(result.current.cases).toEqual([detail, sibling]);
    await act(async () => {
      second.resolve({ items: [sibling] });
    });
    expect(result.current.cases).toEqual([sibling, detail]);
    expect(listInboxCases).toHaveBeenCalledTimes(4);
    await act(async () => {
      confirmation.resolve({ items: [detail, sibling] });
    });
    expect(result.current.cases).toEqual([detail, sibling]);
    expect(listInboxCases).toHaveBeenCalledTimes(4);
  });

  it('keeps detail-removed cases tombstoned against later stale list rows', async () => {
    const { client, listInboxCases } = setup();
    const waiting = item('a', 1);
    const sibling = item('b', 1);
    const deferred = { ...waiting, state: 'deferred' as const, revision: 2 };
    const reentered = item('a', 3);
    listInboxCases
      .mockResolvedValueOnce({ items: [waiting, sibling] })
      .mockResolvedValueOnce({ items: [waiting, sibling] })
      .mockResolvedValueOnce({ items: [reentered, sibling] });
    const { result } = renderHook(() =>
      useInboxDecisionSnapshot(client, 'scope'),
    );
    await act(async () => {});
    await act(async () => {
      syncInboxDecisionCase(client, deferred);
    });
    expect(result.current.cases).toEqual([sibling]);
    await act(async () => result.current.refresh());
    expect(result.current.cases).toEqual([sibling]);
    expect(listInboxCases).toHaveBeenCalledTimes(2);
    await act(async () => result.current.refresh());
    expect(result.current.cases).toEqual([reentered, sibling]);
    expect(listInboxCases).toHaveBeenCalledTimes(3);
  });

  it('clears a removal tombstone when an awaiting detail reappears', async () => {
    const { client, listInboxCases } = setup();
    const waiting = item('a', 1);
    const sibling = item('b', 1);
    const deferred = { ...waiting, state: 'deferred' as const, revision: 2 };
    const reentered = item('a', 3);
    listInboxCases
      .mockResolvedValueOnce({ items: [waiting, sibling] })
      .mockResolvedValueOnce({ items: [waiting, sibling] });
    const { result } = renderHook(() =>
      useInboxDecisionSnapshot(client, 'scope'),
    );
    await act(async () => {});
    await act(async () => {
      syncInboxDecisionCase(client, deferred);
      syncInboxDecisionCase(client, reentered);
    });
    expect(result.current.cases).toEqual([sibling, reentered]);
    await act(async () => result.current.refresh());
    expect(result.current.cases).toEqual([reentered, sibling]);
    expect(listInboxCases).toHaveBeenCalledTimes(2);
  });

  it('confirms instead of re-adding a stale awaiting detail removed by the list', async () => {
    const { client, getInboxAgentStatus, listInboxCases } = setup();
    const stale = item('a', 1);
    const sibling = item('b', 1);
    const confirmation = Promise.withResolvers<DaemonInboxCasePage>();
    listInboxCases
      .mockResolvedValueOnce({ items: [stale, sibling] })
      .mockResolvedValueOnce({ items: [sibling] })
      .mockReturnValueOnce(confirmation.promise);
    const { result } = renderHook(() =>
      useInboxDecisionSnapshot(client, 'scope'),
    );
    await act(async () => {});
    await act(async () => result.current.refresh());
    expect(result.current.cases).toEqual([sibling]);
    expect(listInboxCases).toHaveBeenCalledTimes(2);
    await act(async () => {
      syncInboxDecisionCase(client, stale);
    });
    expect(result.current.cases).toEqual([sibling]);
    expect(listInboxCases).toHaveBeenCalledTimes(3);
    expect(getInboxAgentStatus).toHaveBeenCalledTimes(3);
    await act(async () => {
      syncInboxDecisionCase(client, stale);
    });
    expect(listInboxCases).toHaveBeenCalledTimes(3);
    await act(async () => {
      confirmation.resolve({ items: [sibling] });
    });
    expect(result.current.cases).toEqual([sibling]);
    expect(listInboxCases).toHaveBeenCalledTimes(3);
  });

  it('accepts the case when the confirmation list includes it again', async () => {
    const { client, listInboxCases } = setup();
    const stale = item('a', 1);
    const sibling = item('b', 1);
    const confirmation = Promise.withResolvers<DaemonInboxCasePage>();
    listInboxCases
      .mockResolvedValueOnce({ items: [stale, sibling] })
      .mockResolvedValueOnce({ items: [sibling] })
      .mockReturnValueOnce(confirmation.promise);
    const { result } = renderHook(() =>
      useInboxDecisionSnapshot(client, 'scope'),
    );
    await act(async () => {});
    await act(async () => result.current.refresh());
    await act(async () => {
      syncInboxDecisionCase(client, stale);
    });
    expect(result.current.cases).toEqual([sibling]);
    expect(listInboxCases).toHaveBeenCalledTimes(3);
    await act(async () => {
      confirmation.resolve({ items: [stale, sibling] });
    });
    expect(result.current.cases).toEqual([stale, sibling]);
    expect(listInboxCases).toHaveBeenCalledTimes(3);
  });

  it('records a same-revision deferred detail after list removal without refreshing', async () => {
    const { client, getInboxAgentStatus, listInboxCases } = setup();
    const waiting = item('a', 1);
    const sibling = item('b', 1);
    const deferred = { ...waiting, state: 'deferred' as const };
    listInboxCases
      .mockResolvedValueOnce({ items: [waiting, sibling] })
      .mockResolvedValueOnce({ items: [sibling] })
      .mockResolvedValueOnce({ items: [waiting, sibling] });
    const { result } = renderHook(() =>
      useInboxDecisionSnapshot(client, 'scope'),
    );
    await act(async () => {});
    await act(async () => result.current.refresh());
    expect(result.current.cases).toEqual([sibling]);
    expect(listInboxCases).toHaveBeenCalledTimes(2);
    await act(async () => {
      syncInboxDecisionCase(client, deferred);
    });
    expect(result.current.cases).toEqual([sibling]);
    expect(listInboxCases).toHaveBeenCalledTimes(2);
    expect(getInboxAgentStatus).toHaveBeenCalledTimes(2);
    await act(async () => result.current.refresh());
    expect(result.current.cases).toEqual([sibling]);
    expect(listInboxCases).toHaveBeenCalledTimes(3);
  });

  it('blocks a late stale awaiting detail after pruning detail removals into list removals', async () => {
    const { client, listInboxCases } = setup();
    const waiting = item('a', 1);
    const sibling = item('b', 1);
    const deferred = { ...waiting, state: 'deferred' as const, revision: 2 };
    const confirmation = Promise.withResolvers<DaemonInboxCasePage>();
    listInboxCases
      .mockResolvedValueOnce({ items: [waiting, sibling] })
      .mockResolvedValueOnce({ items: [sibling] })
      .mockReturnValueOnce(confirmation.promise);
    const { result } = renderHook(() =>
      useInboxDecisionSnapshot(client, 'scope'),
    );
    await act(async () => {});
    await act(async () => {
      syncInboxDecisionCase(client, deferred);
    });
    expect(result.current.cases).toEqual([sibling]);
    await act(async () => result.current.refresh());
    expect(result.current.cases).toEqual([sibling]);
    expect(listInboxCases).toHaveBeenCalledTimes(2);
    await act(async () => {
      syncInboxDecisionCase(client, waiting);
    });
    expect(result.current.cases).toEqual([sibling]);
    expect(listInboxCases).toHaveBeenCalledTimes(3);
    await act(async () => {
      confirmation.resolve({ items: [sibling] });
    });
    expect(result.current.cases).toEqual([sibling]);
    expect(listInboxCases).toHaveBeenCalledTimes(3);
  });

  it('preserves inherited detail syncs across a transient failed refresh', async () => {
    const { client, listInboxCases } = setup();
    const initial = item('a', 1);
    const sibling = item('b', 1);
    const detail = item('a', 2);
    const first = Promise.withResolvers<DaemonInboxCasePage>();
    const confirmation = Promise.withResolvers<DaemonInboxCasePage>();
    listInboxCases
      .mockResolvedValueOnce({ items: [initial, sibling] })
      .mockReturnValueOnce(first.promise)
      .mockRejectedValueOnce(
        Object.assign(new Error('unavailable'), { status: 503 }),
      )
      .mockResolvedValueOnce({ items: [sibling] })
      .mockReturnValueOnce(confirmation.promise);
    const { result } = renderHook(() =>
      useInboxDecisionSnapshot(client, 'scope'),
    );
    await act(async () => {});
    await act(async () => {
      result.current.refresh();
    });
    await act(async () => {
      syncInboxDecisionCase(client, detail);
    });
    await act(async () => {
      result.current.refresh();
    });
    expect(result.current).toMatchObject({
      available: true,
      cases: [detail, sibling],
      reason: 'failed',
    });
    expect(listInboxCases).toHaveBeenCalledTimes(3);
    await act(async () => {
      result.current.refresh();
    });
    expect(result.current.cases).toEqual([sibling, detail]);
    expect(listInboxCases).toHaveBeenCalledTimes(5);
    await act(async () => {
      confirmation.resolve({ items: [detail, sibling] });
    });
    expect(result.current.cases).toEqual([detail, sibling]);
    expect(listInboxCases).toHaveBeenCalledTimes(5);
    first.resolve({ items: [] });
  });

  it('keeps a newer list removal tombstone against a stale deferred detail', async () => {
    const { client, listInboxCases } = setup();
    const initial = item('a', 7);
    const sibling = item('b', 1);
    const staleDeferred = {
      ...item('a', 5),
      state: 'deferred' as const,
    };
    const staleAwaiting = item('a', 6);
    const confirmation = Promise.withResolvers<DaemonInboxCasePage>();
    listInboxCases
      .mockResolvedValueOnce({ items: [initial, sibling] })
      .mockResolvedValueOnce({ items: [sibling] })
      .mockReturnValueOnce(confirmation.promise);
    const { result } = renderHook(() =>
      useInboxDecisionSnapshot(client, 'scope'),
    );
    await act(async () => {});
    await act(async () => result.current.refresh());
    expect(result.current.cases).toEqual([sibling]);
    expect(listInboxCases).toHaveBeenCalledTimes(2);
    await act(async () => {
      syncInboxDecisionCase(client, staleDeferred);
    });
    expect(result.current.cases).toEqual([sibling]);
    expect(listInboxCases).toHaveBeenCalledTimes(2);
    await act(async () => {
      syncInboxDecisionCase(client, staleAwaiting);
    });
    expect(result.current.cases).toEqual([sibling]);
    expect(listInboxCases).toHaveBeenCalledTimes(3);
    await act(async () => {
      confirmation.resolve({ items: [sibling] });
    });
    expect(result.current.cases).toEqual([sibling]);
    expect(listInboxCases).toHaveBeenCalledTimes(3);
  });

  it('does not resurrect a case when a deferred detail arrives after a failed refresh', async () => {
    const { client, listInboxCases } = setup();
    const initial = item('a', 1);
    const sibling = item('b', 1);
    const deferred = { ...initial, state: 'deferred' as const, revision: 2 };
    const failed = Promise.withResolvers<DaemonInboxCasePage>();
    const confirmation = Promise.withResolvers<DaemonInboxCasePage>();
    listInboxCases
      .mockResolvedValueOnce({ items: [initial, sibling] })
      .mockReturnValueOnce(failed.promise)
      .mockResolvedValueOnce({ items: [initial, sibling] })
      .mockReturnValueOnce(confirmation.promise);
    const { result } = renderHook(() =>
      useInboxDecisionSnapshot(client, 'scope'),
    );
    await act(async () => {});
    await act(async () => {
      result.current.refresh();
    });
    await act(async () => {
      syncInboxDecisionCase(client, initial);
    });
    await act(async () => {
      failed.reject(Object.assign(new Error('unavailable'), { status: 503 }));
    });
    expect(result.current).toMatchObject({ reason: 'failed' });
    await act(async () => {
      syncInboxDecisionCase(client, deferred);
    });
    expect(result.current.cases).toEqual([sibling]);
    await act(async () => {
      result.current.refresh();
    });
    expect(result.current.cases).toEqual([sibling]);
    expect(listInboxCases).toHaveBeenCalledTimes(4);
    await act(async () => {
      confirmation.resolve({ items: [sibling] });
    });
    expect(result.current.cases).toEqual([sibling]);
    expect(listInboxCases).toHaveBeenCalledTimes(4);
  });

  it('blocks a stale list when a deferred detail was recorded before a failed refresh', async () => {
    const { client, listInboxCases } = setup();
    const initial = item('a', 1);
    const sibling = item('b', 1);
    const deferred = { ...initial, state: 'deferred' as const, revision: 2 };
    const failed = Promise.withResolvers<DaemonInboxCasePage>();
    const confirmation = Promise.withResolvers<DaemonInboxCasePage>();
    listInboxCases
      .mockResolvedValueOnce({ items: [initial, sibling] })
      .mockReturnValueOnce(failed.promise)
      .mockResolvedValueOnce({ items: [initial, sibling] })
      .mockReturnValueOnce(confirmation.promise);
    const { result } = renderHook(() =>
      useInboxDecisionSnapshot(client, 'scope'),
    );
    await act(async () => {});
    await act(async () => {
      result.current.refresh();
    });
    await act(async () => {
      syncInboxDecisionCase(client, deferred);
    });
    await act(async () => {
      failed.reject(Object.assign(new Error('unavailable'), { status: 503 }));
    });
    expect(result.current).toMatchObject({
      cases: [sibling],
      reason: 'failed',
    });
    await act(async () => {
      result.current.refresh();
    });
    expect(result.current.cases).toEqual([sibling]);
    expect(listInboxCases).toHaveBeenCalledTimes(4);
    await act(async () => {
      confirmation.resolve({ items: [sibling] });
    });
    expect(result.current.cases).toEqual([sibling]);
    expect(listInboxCases).toHaveBeenCalledTimes(4);
  });

  it('lets a newer awaiting detail re-enter after a deferred detail and failed refresh', async () => {
    const { client, listInboxCases } = setup();
    const initial = item('a', 1);
    const sibling = item('b', 1);
    const deferred = { ...initial, state: 'deferred' as const, revision: 2 };
    const reentered = item('a', 3);
    const failed = Promise.withResolvers<DaemonInboxCasePage>();
    listInboxCases
      .mockResolvedValueOnce({ items: [initial, sibling] })
      .mockReturnValueOnce(failed.promise)
      .mockResolvedValueOnce({ items: [initial, sibling] });
    const { result } = renderHook(() =>
      useInboxDecisionSnapshot(client, 'scope'),
    );
    await act(async () => {});
    await act(async () => {
      result.current.refresh();
    });
    await act(async () => {
      syncInboxDecisionCase(client, initial);
    });
    await act(async () => {
      failed.reject(Object.assign(new Error('unavailable'), { status: 503 }));
    });
    await act(async () => {
      syncInboxDecisionCase(client, deferred);
      syncInboxDecisionCase(client, reentered);
    });
    expect(result.current.cases).toEqual([sibling, reentered]);
    await act(async () => {
      result.current.refresh();
    });
    expect(result.current.cases).toEqual([reentered, sibling]);
    expect(listInboxCases).toHaveBeenCalledTimes(3);
  });

  it('preserves a detail sync that arrives after a failed refresh through the retry', async () => {
    const { client, listInboxCases } = setup();
    const initial = item('a', 1);
    const sibling = item('b', 1);
    const detail = item('a', 2);
    const confirmation = Promise.withResolvers<DaemonInboxCasePage>();
    listInboxCases
      .mockResolvedValueOnce({ items: [initial, sibling] })
      .mockRejectedValueOnce(
        Object.assign(new Error('unavailable'), { status: 503 }),
      )
      .mockResolvedValueOnce({ items: [sibling] })
      .mockReturnValueOnce(confirmation.promise);
    const { result } = renderHook(() =>
      useInboxDecisionSnapshot(client, 'scope'),
    );
    await act(async () => {});
    await act(async () => {
      result.current.refresh();
    });
    expect(result.current).toMatchObject({
      available: true,
      cases: [initial, sibling],
      reason: 'failed',
    });
    await act(async () => {
      syncInboxDecisionCase(client, detail);
    });
    expect(result.current.cases).toEqual([detail, sibling]);
    await act(async () => {
      result.current.refresh();
    });
    expect(result.current.cases).toEqual([sibling, detail]);
    expect(listInboxCases).toHaveBeenCalledTimes(4);
    await act(async () => {
      confirmation.resolve({ items: [detail, sibling] });
    });
    expect(result.current.cases).toEqual([detail, sibling]);
    expect(listInboxCases).toHaveBeenCalledTimes(4);
  });

  it('reconfirms again after a completed confirmation cycle', async () => {
    const { client, listInboxCases } = setup();
    const stale = item('a', 1);
    const sibling = item('b', 1);
    const firstConfirmation = Promise.withResolvers<DaemonInboxCasePage>();
    const secondConfirmation = Promise.withResolvers<DaemonInboxCasePage>();
    listInboxCases
      .mockResolvedValueOnce({ items: [stale, sibling] })
      .mockResolvedValueOnce({ items: [sibling] })
      .mockReturnValueOnce(firstConfirmation.promise)
      .mockReturnValueOnce(secondConfirmation.promise);
    const { result } = renderHook(() =>
      useInboxDecisionSnapshot(client, 'scope'),
    );
    await act(async () => {});
    await act(async () => result.current.refresh());
    await act(async () => {
      syncInboxDecisionCase(client, stale);
    });
    expect(listInboxCases).toHaveBeenCalledTimes(3);
    await act(async () => {
      firstConfirmation.resolve({ items: [sibling] });
    });
    expect(result.current.cases).toEqual([sibling]);
    await act(async () => {
      syncInboxDecisionCase(client, stale);
    });
    expect(listInboxCases).toHaveBeenCalledTimes(4);
    await act(async () => {
      secondConfirmation.resolve({ items: [sibling] });
    });
    expect(result.current.cases).toEqual([sibling]);
    expect(listInboxCases).toHaveBeenCalledTimes(4);
  });

  it('adds an awaiting detail case that arrives after the list omitted it', async () => {
    const { client, listInboxCases } = setup();
    const stale = item('a', 1);
    const sibling = item('b', 1);
    const detail = item('a', 2);
    listInboxCases
      .mockResolvedValueOnce({ items: [stale, sibling] })
      .mockResolvedValueOnce({ items: [sibling] });
    const { result } = renderHook(() =>
      useInboxDecisionSnapshot(client, 'scope'),
    );
    await act(async () => {});
    await act(async () => result.current.refresh());
    expect(result.current.cases).toEqual([sibling]);
    await act(async () => {
      syncInboxDecisionCase(client, detail);
    });
    expect(result.current.cases).toEqual([sibling, detail]);
    const unchanged = result.current;
    await act(async () => {
      syncInboxDecisionCase(client, detail);
    });
    expect(result.current).toBe(unchanged);
  });

  it('ignores a non-awaiting detail case that is absent from the snapshot', async () => {
    const { client, listInboxCases } = setup();
    listInboxCases.mockResolvedValueOnce({ items: [item('a')] });
    const { result } = renderHook(() =>
      useInboxDecisionSnapshot(client, 'scope'),
    );
    await act(async () => {});
    const unchanged = result.current;
    await act(async () => {
      syncInboxDecisionCase(client, {
        ...item('missing'),
        state: 'deferred',
      });
    });
    expect(result.current).toBe(unchanged);
  });

  it('drops cases removed from a refreshed list without a detail sync conflict', async () => {
    const { client, listInboxCases } = setup();
    const processed = item('a', 1);
    const sibling = item('b', 1);
    listInboxCases
      .mockResolvedValueOnce({ items: [processed, sibling] })
      .mockResolvedValueOnce({ items: [sibling] });
    const { result } = renderHook(() =>
      useInboxDecisionSnapshot(client, 'scope'),
    );
    await act(async () => {});
    await act(async () => result.current.refresh());
    expect(result.current.cases).toEqual([sibling]);
    expect(listInboxCases).toHaveBeenCalledTimes(2);
    await act(async () => {});
    expect(listInboxCases).toHaveBeenCalledTimes(2);
  });

  it('records a failed refresh over an empty snapshot and retries until recovery', async () => {
    vi.useFakeTimers();
    try {
      const { client, listInboxCases } = setup();
      const fresh = item('fresh', 1);
      listInboxCases
        .mockResolvedValueOnce({ items: [] })
        .mockRejectedValueOnce(new Error('service unavailable'))
        .mockResolvedValueOnce({ items: [fresh] });
      const { result } = renderHook(() =>
        useInboxDecisionSnapshot(client, 'scope'),
      );
      await act(async () => {});
      expect(result.current).toMatchObject({ available: true, cases: [] });
      expect(result.current.reason).toBeUndefined();

      await act(async () => {
        vi.advanceTimersByTime(30_000);
      });
      await act(async () => {});
      expect(listInboxCases).toHaveBeenCalledTimes(1);

      await act(async () => result.current.revalidate());
      expect(listInboxCases).toHaveBeenCalledTimes(2);
      expect(result.current).toMatchObject({
        available: true,
        cases: [],
        reason: 'failed',
      });

      await act(async () => {
        vi.advanceTimersByTime(30_000);
      });
      await act(async () => {});
      expect(listInboxCases).toHaveBeenCalledTimes(3);
      expect(result.current).toMatchObject({
        available: true,
        cases: [fresh],
      });
      expect(result.current.reason).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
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
      .mockRejectedValueOnce(
        Object.assign(new Error('not found'), { status: 404 }),
      );
    await act(async () => result.current.refresh());
    expect(result.current).toMatchObject({
      ...unavailable,
      reason: 'off',
    });
    await act(async () => result.current.refresh());
    expect(result.current).toMatchObject({
      ...unavailable,
      reason: 'unsupported',
    });
    expect(listInboxCases).toHaveBeenCalledTimes(1);
  });

  it('revalidates only when idle and retains the last snapshot on list failure', async () => {
    const { client, getInboxAgentStatus, listInboxCases } = setup();
    const first = Promise.withResolvers<DaemonInboxCasePage>();
    listInboxCases
      .mockReturnValueOnce(first.promise)
      .mockRejectedValueOnce(new Error('service unavailable'));
    const { result } = renderHook(() =>
      useInboxDecisionSnapshot(client, 'scope'),
    );
    await act(async () => {});
    result.current.revalidate();
    expect(getInboxAgentStatus).toHaveBeenCalledTimes(1);
    expect(listInboxCases).toHaveBeenCalledTimes(1);
    await act(async () => first.resolve({ items: [item('a')] }));
    expect(result.current).toMatchObject({
      available: true,
      cases: [item('a')],
    });
    await act(async () => result.current.revalidate());
    expect(result.current).toMatchObject({
      available: true,
      cases: [item('a')],
      reason: 'failed',
    });
    expect(getInboxAgentStatus).toHaveBeenCalledTimes(2);
    expect(listInboxCases).toHaveBeenCalledTimes(2);
  });

  it('reports a failed initial list load separately from off or unsupported', async () => {
    const { client, listInboxCases } = setup();
    listInboxCases.mockRejectedValueOnce(new Error('service unavailable'));
    const { result } = renderHook(() =>
      useInboxDecisionSnapshot(client, 'scope'),
    );
    await act(async () => {});
    expect(result.current).toMatchObject({
      ...unavailable,
      reason: 'failed',
    });
  });
});
