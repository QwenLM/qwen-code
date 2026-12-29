// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonPrWatchDiagnosticsSnapshot } from '../../daemon/workspace/types';
import {
  usePrWatchDiagnostics,
  type UsePrWatchDiagnosticsState,
} from './use-pr-watch-diagnostics';

const mocks = vi.hoisted(() => ({
  actions: {} as {
    getPrWatchDiagnostics?: () => Promise<DaemonPrWatchDiagnosticsSnapshot | null>;
  },
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspaceActions: () => mocks.actions,
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
});

function snapshot(
  over: Partial<DaemonPrWatchDiagnosticsSnapshot> = {},
): DaemonPrWatchDiagnosticsSnapshot {
  return {
    v: 1,
    now: '2026-12-18T01:00:00.000Z',
    watches: [],
    unreadableCount: 0,
    invalidCount: 0,
    truncated: false,
    ...over,
  };
}

async function flush() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function mountHook(enabled: boolean, reloadSignal?: unknown) {
  let latest!: UsePrWatchDiagnosticsState;
  function Harness({
    enabled: on,
    signal,
  }: {
    enabled: boolean;
    signal?: unknown;
  }) {
    const value = usePrWatchDiagnostics(on, signal);
    latest = value;
    useEffect(() => {});
    return null;
  }
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<Harness enabled={enabled} signal={reloadSignal} />);
  });
  return {
    get current() {
      return latest;
    },
    rerender(opts: { enabled: boolean; signal?: unknown }) {
      act(() => {
        root!.render(<Harness enabled={opts.enabled} signal={opts.signal} />);
      });
    },
  };
}

describe('usePrWatchDiagnostics', () => {
  it('loads diagnostics on mount, reloads on refresh signal, and exposes reload', async () => {
    const getPrWatchDiagnostics = vi
      .fn<() => Promise<DaemonPrWatchDiagnosticsSnapshot | null>>()
      .mockResolvedValueOnce(snapshot({ unreadableCount: 1 }))
      .mockResolvedValueOnce(snapshot({ unreadableCount: 2 }));
    mocks.actions = { getPrWatchDiagnostics };
    const hook = mountHook(true, 1);
    await flush();
    expect(getPrWatchDiagnostics).toHaveBeenCalledTimes(1);
    expect(hook.current.snapshot?.unreadableCount).toBe(1);

    hook.rerender({ enabled: true, signal: 2 });
    await flush();
    expect(getPrWatchDiagnostics).toHaveBeenCalledTimes(2);
    expect(hook.current.snapshot?.unreadableCount).toBe(2);

    await act(async () => {
      await hook.current.reload();
    });
    expect(getPrWatchDiagnostics).toHaveBeenCalledTimes(3);
  });

  it('keeps the previous snapshot on failure and tolerates older daemons', async () => {
    mocks.actions = {
      getPrWatchDiagnostics: () =>
        Promise.resolve(snapshot({ unreadableCount: 1 })),
    };
    const hook = mountHook(true);
    await flush();
    expect(hook.current.snapshot?.unreadableCount).toBe(1);

    mocks.actions = {
      getPrWatchDiagnostics: () => Promise.reject(new Error('offline')),
    };
    hook.rerender({ enabled: true, signal: 2 });
    await flush();
    expect(hook.current.snapshot?.unreadableCount).toBe(1);

    mocks.actions = {};
    hook.rerender({ enabled: true, signal: 3 });
    await flush();
    expect(hook.current.snapshot).toBeNull();
  });

  it('does not fetch while disabled', async () => {
    const getPrWatchDiagnostics = vi.fn().mockResolvedValue(snapshot());
    mocks.actions = { getPrWatchDiagnostics };
    const hook = mountHook(false);
    await flush();
    expect(getPrWatchDiagnostics).not.toHaveBeenCalled();
    expect(hook.current.snapshot).toBeNull();
  });

  it('keeps the newest response when an older request resolves last', async () => {
    let resolveFirst!: (value: DaemonPrWatchDiagnosticsSnapshot | null) => void;
    let resolveSecond!: (
      value: DaemonPrWatchDiagnosticsSnapshot | null,
    ) => void;
    const first = new Promise<DaemonPrWatchDiagnosticsSnapshot | null>(
      (resolve) => {
        resolveFirst = resolve;
      },
    );
    const second = new Promise<DaemonPrWatchDiagnosticsSnapshot | null>(
      (resolve) => {
        resolveSecond = resolve;
      },
    );
    const getPrWatchDiagnostics = vi
      .fn<() => Promise<DaemonPrWatchDiagnosticsSnapshot | null>>()
      .mockReturnValueOnce(first)
      .mockReturnValueOnce(second);
    mocks.actions = { getPrWatchDiagnostics };
    const hook = mountHook(true, 1);
    await flush();
    expect(getPrWatchDiagnostics).toHaveBeenCalledTimes(1);

    hook.rerender({ enabled: true, signal: 2 });
    await flush();
    expect(getPrWatchDiagnostics).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveSecond(snapshot({ unreadableCount: 2 }));
      await Promise.resolve();
    });
    expect(hook.current.snapshot?.unreadableCount).toBe(2);
    await act(async () => {
      resolveFirst(snapshot({ unreadableCount: 1 }));
      await Promise.resolve();
    });
    expect(hook.current.snapshot?.unreadableCount).toBe(2);
  });

  it('ignores an in-flight response after the hook is disabled', async () => {
    let resolveFetch!: (value: DaemonPrWatchDiagnosticsSnapshot | null) => void;
    const pending = new Promise<DaemonPrWatchDiagnosticsSnapshot | null>(
      (resolve) => {
        resolveFetch = resolve;
      },
    );
    mocks.actions = {
      getPrWatchDiagnostics: vi.fn(() => pending),
    };
    const hook = mountHook(true);
    await flush();
    hook.rerender({ enabled: false });
    await flush();
    await act(async () => {
      resolveFetch(snapshot({ unreadableCount: 9 }));
      await Promise.resolve();
    });
    expect(hook.current.snapshot).toBeNull();
  });
});
