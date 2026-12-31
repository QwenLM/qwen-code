// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonAutofixPrWatchBatchEntry,
  DaemonAutofixPrWatchList,
} from '@qwen-code/web-shell/daemon-react-sdk';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const { actions } = vi.hoisted(() => ({
  actions: {
    listAutofixPrWatches: vi.fn(),
    listAutofixPrWatchesBatch: vi.fn(),
  },
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspaceActions: () => actions,
}));

const {
  AUTOFIX_PR_WATCHES_BACKGROUND_RELOAD_MS,
  AUTOFIX_PR_WATCHES_RELOAD_MS,
  useAutofixPrWatches,
} = await import('./useAutofixPrWatches');

type HookProps = {
  enabled: boolean;
  workspaceIds: ReadonlyArray<string | undefined>;
  activeView?: boolean;
  batchAvailable?: boolean;
  primaryWorkspaceId?: string;
};

let latest: ReturnType<typeof useAutofixPrWatches> | null = null;

function Harness(props: HookProps) {
  latest = useAutofixPrWatches(props.enabled, props.workspaceIds, {
    activeView: props.activeView,
    batchAvailable: props.batchAvailable,
    primaryWorkspaceId: props.primaryWorkspaceId,
  });
  return null;
}

function setDocumentHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', {
    configurable: true,
    value: hidden,
  });
  document.dispatchEvent(new Event('visibilitychange'));
}

describe('useAutofixPrWatches', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    latest = null;
    actions.listAutofixPrWatches.mockReset();
    actions.listAutofixPrWatchesBatch.mockReset();
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    container?.remove();
    container = null;
    vi.useRealTimers();
  });

  async function mount(props: HookProps) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(<Harness {...props} />);
    });
  }

  async function rerender(props: HookProps) {
    await act(async () => {
      root!.render(<Harness {...props} />);
    });
  }

  it('uses listAutofixPrWatchesBatch when batchAvailable and multiple workspaces have concrete selectors', async () => {
    const sharedList: DaemonAutofixPrWatchList = {
      available: true,
      root: '/repo/main',
      watches: [],
    };
    const batchMap = new Map<string, DaemonAutofixPrWatchBatchEntry>([
      ['ws-primary', { ok: true, list: sharedList }],
      ['ws-linked', { ok: true, list: sharedList }],
      ['ws-untrusted', { ok: false, error: 'Workspace is not trusted.' }],
    ]);
    actions.listAutofixPrWatchesBatch.mockResolvedValue(batchMap);

    await mount({
      enabled: true,
      workspaceIds: [undefined, 'ws-linked', 'ws-untrusted'],
      batchAvailable: true,
      primaryWorkspaceId: 'ws-primary',
    });

    expect(actions.listAutofixPrWatchesBatch).toHaveBeenCalledTimes(1);
    expect(actions.listAutofixPrWatchesBatch).toHaveBeenCalledWith([
      'ws-primary',
      'ws-linked',
      'ws-untrusted',
    ]);
    expect(actions.listAutofixPrWatches).not.toHaveBeenCalled();
    expect(latest?.loaded).toBe(true);
    expect(latest?.error).toBe('Workspace is not trusted.');
    expect([...latest!.failedWorkspaceKeys]).toEqual(['ws-untrusted']);
    expect(latest?.lists.get('')).toBe(sharedList);
    expect(latest?.lists.get('ws-linked')).toBe(sharedList);
    expect(latest?.lists.has('ws-untrusted')).toBe(false);
  });

  it('falls back to per-workspace GET when batch is unavailable, single-workspace, or primary id is missing', async () => {
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      watches: [],
    });

    // Single workspace uses plain GET even if batchAvailable is true.
    await mount({
      enabled: true,
      workspaceIds: [undefined],
      batchAvailable: true,
      primaryWorkspaceId: 'ws-primary',
    });
    expect(actions.listAutofixPrWatches).toHaveBeenCalledTimes(1);
    expect(actions.listAutofixPrWatches).toHaveBeenCalledWith(undefined);
    expect(actions.listAutofixPrWatchesBatch).not.toHaveBeenCalled();

    // Multi-workspace with batchAvailable: false uses per-workspace GETs with
    // exact workspace selectors (never hitting the batch endpoint).
    actions.listAutofixPrWatches.mockClear();
    await rerender({
      enabled: true,
      workspaceIds: [undefined, 'ws-2'],
      batchAvailable: false,
      primaryWorkspaceId: 'ws-primary',
    });
    expect(actions.listAutofixPrWatchesBatch).not.toHaveBeenCalled();
    expect(actions.listAutofixPrWatches).toHaveBeenCalledTimes(2);
    expect(actions.listAutofixPrWatches).toHaveBeenNthCalledWith(1, undefined);
    expect(actions.listAutofixPrWatches).toHaveBeenNthCalledWith(2, 'ws-2');

    // Missing primaryWorkspaceId with undefined slot falls back to GET.
    actions.listAutofixPrWatches.mockClear();
    await rerender({
      enabled: true,
      workspaceIds: [undefined, 'ws-2'],
      batchAvailable: true,
      primaryWorkspaceId: undefined,
    });
    expect(actions.listAutofixPrWatchesBatch).not.toHaveBeenCalled();
    expect(actions.listAutofixPrWatches).toHaveBeenCalledTimes(2);
    expect(actions.listAutofixPrWatches).toHaveBeenNthCalledWith(1, undefined);
    expect(actions.listAutofixPrWatches).toHaveBeenNthCalledWith(2, 'ws-2');
  });

  it('pauses background polling while document.hidden and catches up on visibility resume', async () => {
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      watches: [],
    });

    await mount({
      enabled: true,
      workspaceIds: [undefined],
      activeView: true,
    });
    expect(actions.listAutofixPrWatches).toHaveBeenCalledTimes(1);

    // Hide tab before the 15s timer fires.
    await act(async () => {
      vi.advanceTimersByTime(5_000);
      setDocumentHidden(true);
    });
    await act(async () => {
      vi.advanceTimersByTime(120_000);
    });
    // Zero polls fired while hidden for 2 minutes.
    expect(actions.listAutofixPrWatches).toHaveBeenCalledTimes(1);

    // Returning to visible triggers an immediate catch-up poll since >15s passed.
    await act(async () => {
      setDocumentHidden(false);
    });
    expect(actions.listAutofixPrWatches).toHaveBeenCalledTimes(2);

    // Hiding briefly (<15s) and returning waits only the remaining window.
    await act(async () => {
      vi.advanceTimersByTime(4_000);
      setDocumentHidden(true);
      vi.advanceTimersByTime(4_000);
      setDocumentHidden(false);
    });
    expect(actions.listAutofixPrWatches).toHaveBeenCalledTimes(2);
    await act(async () => {
      vi.advanceTimersByTime(6_999);
    });
    expect(actions.listAutofixPrWatches).toHaveBeenCalledTimes(2);
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(actions.listAutofixPrWatches).toHaveBeenCalledTimes(3);
  });

  it('defers the initial poll when mounted in a hidden tab until it becomes visible', async () => {
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: true,
    });
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      watches: [],
    });

    await mount({
      enabled: true,
      workspaceIds: [undefined],
    });
    expect(actions.listAutofixPrWatches).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(actions.listAutofixPrWatches).not.toHaveBeenCalled();

    await act(async () => {
      setDocumentHidden(false);
    });
    expect(actions.listAutofixPrWatches).toHaveBeenCalledTimes(1);
  });

  it('polls every 60s when activeView is false and tightens to 15s when activeView becomes true', async () => {
    expect(AUTOFIX_PR_WATCHES_BACKGROUND_RELOAD_MS).toBe(60_000);
    expect(AUTOFIX_PR_WATCHES_RELOAD_MS).toBe(15_000);
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      watches: [],
    });

    await mount({
      enabled: true,
      workspaceIds: [undefined],
      activeView: false,
    });
    expect(actions.listAutofixPrWatches).toHaveBeenCalledTimes(1);

    // Does not fire at 15s or 59.999s in background mode (literal ms pins).
    await act(async () => {
      vi.advanceTimersByTime(59_999);
    });
    expect(actions.listAutofixPrWatches).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(actions.listAutofixPrWatches).toHaveBeenCalledTimes(2);

    // Switch to activeView after 5s -> fires at the 15s mark (10s later).
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    await rerender({
      enabled: true,
      workspaceIds: [undefined],
      activeView: true,
    });
    expect(actions.listAutofixPrWatches).toHaveBeenCalledTimes(2);

    await act(async () => {
      vi.advanceTimersByTime(9_999);
    });
    expect(actions.listAutofixPrWatches).toHaveBeenCalledTimes(2);

    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(actions.listAutofixPrWatches).toHaveBeenCalledTimes(3);

    // Subsequent ticks continue at 15s while activeView stays true.
    await act(async () => {
      vi.advanceTimersByTime(15_000);
    });
    expect(actions.listAutofixPrWatches).toHaveBeenCalledTimes(4);

    // Relaxing activeView true -> false pushes the pending timer out from 15s to 60s.
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    await rerender({
      enabled: true,
      workspaceIds: [undefined],
      activeView: false,
    });
    await act(async () => {
      vi.advanceTimersByTime(54_999);
    });
    expect(actions.listAutofixPrWatches).toHaveBeenCalledTimes(4);
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(actions.listAutofixPrWatches).toHaveBeenCalledTimes(5);
  });

  it('defaults omitted activeView to 15s, respects enabled transitions, and defers skipIfHidden reloads', async () => {
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      watches: [],
    });

    // Boot disabled -> zero calls for 120s -> flip enabled -> loads immediately
    // and polls on the default 15s cadence when activeView is omitted.
    await mount({
      enabled: false,
      workspaceIds: [undefined],
    });
    await act(async () => {
      vi.advanceTimersByTime(120_000);
    });
    expect(actions.listAutofixPrWatches).not.toHaveBeenCalled();

    await rerender({
      enabled: true,
      workspaceIds: [undefined],
    });
    expect(actions.listAutofixPrWatches).toHaveBeenCalledTimes(1);
    expect(latest?.loaded).toBe(true);

    await act(async () => {
      vi.advanceTimersByTime(14_999);
    });
    expect(actions.listAutofixPrWatches).toHaveBeenCalledTimes(1);
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(actions.listAutofixPrWatches).toHaveBeenCalledTimes(2);

    // Calling reload({ skipIfHidden: true }) while hidden does not fetch;
    // unhiding triggers the deferred reload immediately even inside the 15s window.
    await act(async () => {
      vi.advanceTimersByTime(2_000);
      setDocumentHidden(true);
    });
    await act(async () => {
      await latest?.reload({ skipIfHidden: true });
    });
    expect(actions.listAutofixPrWatches).toHaveBeenCalledTimes(2);
    await act(async () => {
      setDocumentHidden(false);
    });
    expect(actions.listAutofixPrWatches).toHaveBeenCalledTimes(3);

    // Flipping enabled -> false clears the armed timer so no further polls run.
    await rerender({
      enabled: false,
      workspaceIds: [undefined],
    });
    await act(async () => {
      vi.advanceTimersByTime(120_000);
    });
    expect(actions.listAutofixPrWatches).toHaveBeenCalledTimes(3);
  });

  it('deduplicates concurrent manual refreshes, tracks successful list sync, and does not add polling', async () => {
    const deferred = () => {
      let resolve!: (value: DaemonAutofixPrWatchList) => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<DaemonAutofixPrWatchList>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };
    const first = deferred();
    const second = deferred();
    const firstList: DaemonAutofixPrWatchList = {
      available: true,
      root: '/repo/main',
      watches: [],
    };
    const secondList: DaemonAutofixPrWatchList = {
      available: true,
      root: '/repo/main',
      now: '2026-12-16T00:00:10.000Z',
      watches: [],
    };
    actions.listAutofixPrWatches
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    vi.setSystemTime(new Date('2026-12-16T00:00:00.000Z'));

    await mount({
      enabled: true,
      workspaceIds: [undefined],
      activeView: true,
    });
    expect(actions.listAutofixPrWatches).toHaveBeenCalledTimes(1);
    expect(latest?.refreshing).toBe(true);
    expect(latest?.lastSyncedAt).toBeNull();

    // Manual refresh while the mount request is in flight joins it.
    let joined: ReturnType<NonNullable<typeof latest>['refresh']> | undefined;
    let joinedAgain:
      | ReturnType<NonNullable<typeof latest>['refresh']>
      | undefined;
    await act(async () => {
      joined = latest!.refresh();
      joinedAgain = latest!.refresh();
    });
    expect(joinedAgain).toBe(joined);
    expect(actions.listAutofixPrWatches).toHaveBeenCalledTimes(1);

    await act(async () => {
      first.resolve(firstList);
      await joined;
    });
    expect(latest?.refreshing).toBe(false);
    expect(latest?.error).toBeNull();
    expect(latest?.lastSyncedAt).toBe(Date.parse('2026-12-16T00:00:00.000Z'));
    expect(latest?.lists.get('')).toBe(firstList);

    // A new manual refresh starts one request and deduplicates concurrent
    // callers; no extra poll is scheduled by the manual action.
    await act(async () => {
      vi.setSystemTime(new Date('2026-12-16T00:00:05.000Z'));
    });
    let refreshed:
      | ReturnType<NonNullable<typeof latest>['refresh']>
      | undefined;
    let refreshedAgain:
      | ReturnType<NonNullable<typeof latest>['refresh']>
      | undefined;
    await act(async () => {
      refreshed = latest!.refresh();
      refreshedAgain = latest!.refresh();
    });
    expect(refreshedAgain).toBe(refreshed);
    expect(actions.listAutofixPrWatches).toHaveBeenCalledTimes(2);
    expect(latest?.refreshing).toBe(true);
    // The previous successful sync time stays visible while refreshing.
    expect(latest?.lastSyncedAt).toBe(Date.parse('2026-12-16T00:00:00.000Z'));

    await act(async () => {
      second.resolve(secondList);
      await refreshed;
    });
    expect(latest?.lastSyncedAt).toBe(Date.parse('2026-12-16T00:00:05.000Z'));
    expect(latest?.lists.get('')).toBe(secondList);
    expect(actions.listAutofixPrWatches).toHaveBeenCalledTimes(2);
    await act(async () => {
      vi.advanceTimersByTime(14_999);
    });
    expect(actions.listAutofixPrWatches).toHaveBeenCalledTimes(2);
  });

  it('keeps old lists and last sync time on partial failure, then retries cleanly', async () => {
    const oldPrimary: DaemonAutofixPrWatchList = {
      available: true,
      root: '/repo/main',
      watches: [],
    };
    const oldLinked: DaemonAutofixPrWatchList = {
      available: true,
      root: '/repo/linked',
      watches: [],
    };
    const newPrimary: DaemonAutofixPrWatchList = {
      available: true,
      root: '/repo/main',
      now: '2026-12-16T00:01:00.000Z',
      watches: [],
    };
    const newLinked: DaemonAutofixPrWatchList = {
      available: true,
      root: '/repo/linked',
      now: '2026-12-16T00:01:00.000Z',
      watches: [],
    };
    actions.listAutofixPrWatches.mockImplementation(
      async (workspaceId?: string) =>
        workspaceId === 'ws-linked' ? oldLinked : oldPrimary,
    );
    vi.setSystemTime(new Date('2026-12-16T00:00:00.000Z'));

    await mount({
      enabled: true,
      workspaceIds: [undefined, 'ws-linked'],
      activeView: true,
    });
    expect(latest?.lastSyncedAt).toBe(Date.parse('2026-12-16T00:00:00.000Z'));

    await act(async () => {
      vi.setSystemTime(new Date('2026-12-16T00:01:00.000Z'));
    });
    actions.listAutofixPrWatches.mockImplementation(
      async (workspaceId?: string) => {
        if (workspaceId === 'ws-linked') {
          throw new Error('linked offline');
        }
        return newPrimary;
      },
    );
    let result:
      | Awaited<ReturnType<NonNullable<typeof latest>['refresh']>>
      | undefined;
    await act(async () => {
      result = await latest!.refresh();
    });
    expect(result).toEqual({ ok: false, error: 'linked offline' });
    expect(latest?.error).toBe('linked offline');
    expect([...latest!.failedWorkspaceKeys]).toEqual(['ws-linked']);
    expect(latest?.workspaceErrors.get('ws-linked')).toBe('linked offline');
    expect(latest?.workspaceErrors.has('')).toBe(false);
    expect(latest?.refreshing).toBe(false);
    expect(latest?.lists.get('')).toBe(newPrimary);
    expect(latest?.lists.get('ws-linked')).toBe(oldLinked);
    // Failure must not advance the reported successful sync time.
    expect(latest?.lastSyncedAt).toBe(Date.parse('2026-12-16T00:00:00.000Z'));

    await act(async () => {
      vi.setSystemTime(new Date('2026-12-16T00:02:00.000Z'));
    });
    actions.listAutofixPrWatches.mockImplementation(
      async (workspaceId?: string) =>
        workspaceId === 'ws-linked' ? newLinked : newPrimary,
    );
    await act(async () => {
      result = await latest!.refresh();
    });
    expect(result).toEqual({ ok: true, error: null });
    expect(latest?.error).toBeNull();
    expect(latest?.failedWorkspaceKeys.size).toBe(0);
    expect(latest?.workspaceErrors.size).toBe(0);
    expect(latest?.lists.get('ws-linked')).toBe(newLinked);
    expect(latest?.lastSyncedAt).toBe(Date.parse('2026-12-16T00:02:00.000Z'));
  });

  it('ignores a stale response after switching workspaces and resets freshness', async () => {
    const first = (() => {
      let resolve!: (value: DaemonAutofixPrWatchList) => void;
      const promise = new Promise<DaemonAutofixPrWatchList>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    })();
    const second = (() => {
      let resolve!: (value: DaemonAutofixPrWatchList) => void;
      const promise = new Promise<DaemonAutofixPrWatchList>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    })();
    const secondList: DaemonAutofixPrWatchList = {
      available: true,
      root: '/repo/b',
      watches: [],
    };
    actions.listAutofixPrWatches
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    vi.setSystemTime(new Date('2026-12-16T00:00:00.000Z'));

    await mount({
      enabled: true,
      workspaceIds: [undefined],
      activeView: true,
    });
    const staleList: DaemonAutofixPrWatchList = {
      available: true,
      root: '/repo/a',
      watches: [],
    };
    expect(latest?.lists.size).toBe(0);
    expect(latest?.lastSyncedAt).toBeNull();
    const staleRefresh = latest!.refresh;

    await rerender({
      enabled: true,
      workspaceIds: ['ws-b'],
      activeView: true,
    });
    expect(latest?.lastSyncedAt).toBeNull();
    expect(actions.listAutofixPrWatches).toHaveBeenNthCalledWith(2, 'ws-b');
    expect(latest?.loaded).toBe(false);
    expect(latest?.refreshing).toBe(true);
    expect(latest?.lists.size).toBe(0);

    // The old workspace's response must not leak into the new workspace view.
    await act(async () => {
      first.resolve(staleList);
      await Promise.resolve();
    });
    expect(latest?.lists.size).toBe(0);
    expect(latest?.lastSyncedAt).toBeNull();
    expect(latest?.loaded).toBe(false);

    await act(async () => {
      second.resolve(secondList);
      await Promise.resolve();
    });
    expect(latest?.loaded).toBe(true);
    expect(latest?.refreshing).toBe(false);
    expect(latest?.lists.has('ws-b')).toBe(true);
    expect(latest?.lists.get('ws-b')).toBe(secondList);
    expect(latest?.lists.has('')).toBe(false);
    expect(latest?.lastSyncedAt).toBe(Date.parse('2026-12-16T00:00:00.000Z'));

    await act(async () => {
      expect(await staleRefresh()).toEqual({ ok: false, error: null });
    });
    expect(latest?.loaded).toBe(true);
    expect(latest?.lists.get('ws-b')).toBe(secondList);
    expect(actions.listAutofixPrWatches).toHaveBeenCalledTimes(2);
  });

  it('preserves previously loaded lists across a transient batch failure, recovers, and does not stall on backward clock jumps', async () => {
    const initialList: DaemonAutofixPrWatchList = {
      available: true,
      root: '/repo/main',
      watches: [],
    };
    const recoveredList: DaemonAutofixPrWatchList = {
      available: true,
      root: '/repo/main',
      now: '2026-12-05T00:00:00.000Z',
      watches: [],
    };
    actions.listAutofixPrWatchesBatch
      .mockResolvedValueOnce(
        new Map<string, DaemonAutofixPrWatchBatchEntry>([
          ['ws-primary', { ok: true, list: initialList }],
          ['ws-linked', { ok: true, list: initialList }],
        ]),
      )
      .mockRejectedValueOnce(new Error('transient 503'))
      .mockResolvedValueOnce(
        new Map<string, DaemonAutofixPrWatchBatchEntry>([
          ['ws-primary', { ok: true, list: recoveredList }],
          ['ws-linked', { ok: true, list: recoveredList }],
        ]),
      );

    await mount({
      enabled: true,
      workspaceIds: [undefined, 'ws-linked'],
      activeView: true,
      batchAvailable: true,
      primaryWorkspaceId: 'ws-primary',
    });
    expect(latest?.loaded).toBe(true);
    expect(latest?.error).toBeNull();
    expect(latest?.failedWorkspaceKeys.size).toBe(0);
    expect(latest?.lists.size).toBe(2);

    // Second tick fails at request level: error is surfaced, but the previously
    // loaded lists stay intact rather than wiping the map to empty.
    await act(async () => {
      vi.advanceTimersByTime(15_000);
    });
    expect(actions.listAutofixPrWatchesBatch).toHaveBeenCalledTimes(2);
    expect(latest?.error).toBe('transient 503');
    expect([...latest!.failedWorkspaceKeys].sort()).toEqual(['', 'ws-linked']);
    expect(latest?.workspaceErrors.size).toBe(2);
    expect(latest?.lists.size).toBe(2);
    expect(latest?.lists.get('')).toBe(initialList);
    expect(latest?.lists.get('ws-linked')).toBe(initialList);

    // Next 15s tick recovers cleanly and replaces the lists.
    await act(async () => {
      vi.advanceTimersByTime(15_000);
    });
    expect(actions.listAutofixPrWatchesBatch).toHaveBeenCalledTimes(3);
    expect(latest?.error).toBeNull();
    expect(latest?.failedWorkspaceKeys.size).toBe(0);
    expect(latest?.workspaceErrors.size).toBe(0);
    expect(latest?.lists.get('')).toBe(recoveredList);

    // Simulate system clock jumping backward by 1 hour while hidden; returning
    // visible must schedule at most 15s (not 1h + 15s).
    const nowBefore = Date.now();
    await act(async () => {
      setDocumentHidden(true);
      vi.setSystemTime(nowBefore - 3_600_000);
      setDocumentHidden(false);
    });
    await act(async () => {
      vi.advanceTimersByTime(15_000);
    });
    expect(actions.listAutofixPrWatchesBatch).toHaveBeenCalledTimes(4);
  });

  it('clears refreshing when disabled while a request is still in flight', async () => {
    let resolve!: (value: DaemonAutofixPrWatchList) => void;
    actions.listAutofixPrWatches.mockReturnValue(
      new Promise<DaemonAutofixPrWatchList>((res) => {
        resolve = res;
      }),
    );

    await mount({
      enabled: true,
      workspaceIds: [undefined],
      activeView: true,
    });
    expect(latest?.refreshing).toBe(true);

    await rerender({
      enabled: false,
      workspaceIds: [undefined],
      activeView: true,
    });
    expect(latest?.refreshing).toBe(false);

    await act(async () => {
      resolve({ available: true, root: '/repo/main', watches: [] });
      await Promise.resolve();
    });
    expect(latest?.refreshing).toBe(false);
    expect(latest?.loaded).toBe(false);
  });

  it('resolves a joined manual refresh with the superseding load result', async () => {
    const deferred = () => {
      let resolve!: (value: DaemonAutofixPrWatchList) => void;
      const promise = new Promise<DaemonAutofixPrWatchList>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };
    const first = deferred();
    const second = deferred();
    const firstList: DaemonAutofixPrWatchList = {
      available: true,
      root: '/repo/main',
      watches: [],
    };
    const secondList: DaemonAutofixPrWatchList = {
      available: true,
      root: '/repo/main',
      now: '2026-12-16T00:00:10.000Z',
      watches: [],
    };
    actions.listAutofixPrWatches
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    await mount({
      enabled: true,
      workspaceIds: [undefined],
      activeView: true,
    });
    expect(actions.listAutofixPrWatches).toHaveBeenCalledTimes(1);

    let joined: ReturnType<NonNullable<typeof latest>['refresh']> | undefined;
    await act(async () => {
      joined = latest!.refresh();
      void latest!.reload();
    });
    expect(actions.listAutofixPrWatches).toHaveBeenCalledTimes(2);

    await act(async () => {
      first.resolve(firstList);
      await Promise.resolve();
    });
    let result: unknown;
    await act(async () => {
      second.resolve(secondList);
      result = await joined;
    });
    expect(result).toEqual({ ok: true, error: null });
    expect(latest?.lists.get('')).toBe(secondList);
    expect(latest?.refreshing).toBe(false);
  });
});
