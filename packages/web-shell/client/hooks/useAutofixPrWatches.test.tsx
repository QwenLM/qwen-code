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
  });

  it('recovers after a transient batch failure and does not stall on backward clock jumps', async () => {
    const recoveredList: DaemonAutofixPrWatchList = {
      available: true,
      root: '/repo/main',
      watches: [],
    };
    actions.listAutofixPrWatchesBatch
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
    expect(latest?.error).toBe('transient 503');
    expect(latest?.loaded).toBe(true);

    // Next 15s tick recovers cleanly.
    await act(async () => {
      vi.advanceTimersByTime(15_000);
    });
    expect(actions.listAutofixPrWatchesBatch).toHaveBeenCalledTimes(2);
    expect(latest?.error).toBeNull();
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
    expect(actions.listAutofixPrWatchesBatch).toHaveBeenCalledTimes(3);
  });
});
