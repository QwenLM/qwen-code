// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { AutofixPrFleetContextValue } from './AutofixPrContext';
import type { AutofixPrStartClient } from './autofix-pr-start-client';
import {
  useAutofixPrFleet,
  type UseAutofixPrFleetOptions,
} from './use-autofix-pr-fleet';
import { WATCH_FLEET_PREFS_STORAGE_KEY } from './watch-fleet-model';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  window.localStorage.removeItem(WATCH_FLEET_PREFS_STORAGE_KEY);
  vi.clearAllMocks();
});

function mountHook(options: UseAutofixPrFleetOptions) {
  let latest!: AutofixPrFleetContextValue;
  function Harness({ opts }: { opts: UseAutofixPrFleetOptions }) {
    const value = useAutofixPrFleet(opts);
    useEffect(() => {
      latest = value;
    });
    latest = value;
    return null;
  }
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<Harness opts={options} />);
  });
  return {
    get current() {
      return latest;
    },
  };
}

async function flush() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe('useAutofixPrFleet', () => {
  it('supports concurrent non-preemptive starts with independent pendingPrKeys and queued tracking', async () => {
    const resolvers = new Map<
      number,
      (value: { ok: true; queued: boolean }) => void
    >();
    const startClient: AutofixPrStartClient = {
      startWatch: vi.fn(
        (input) =>
          new Promise((resolve) => {
            resolvers.set(input.prNumber, resolve);
          }),
      ),
      getFleet: vi.fn().mockResolvedValue({
        supported: true,
        snapshot: {
          paused: false,
          running: 1,
          maxConcurrent: 3,
          queued: 0,
          items: [],
        },
      }),
      pauseFleet: vi.fn(),
      resumeFleet: vi.fn(),
    };
    const fallbackStartInSession = vi.fn().mockResolvedValue(undefined);
    const fallbackStartInNewSession = vi.fn().mockResolvedValue(undefined);
    const reloadWatches = vi.fn().mockResolvedValue(undefined);

    const hook = mountHook({
      enabled: true,
      activeView: true,
      startClient,
      workspaces: [{ id: 'ws-alpha', cwd: '/repo', primary: true }],
      reloadWatches,
      fallbackStartInSession,
      fallbackStartInNewSession,
    });
    await flush();

    expect(hook.current.fleetApiAvailable).toBe(true);
    expect(hook.current.snapshot?.maxConcurrent).toBe(3);

    // Start two PRs simultaneously without canceling either.
    let p1!: Promise<unknown>;
    let p2!: Promise<unknown>;
    act(() => {
      p1 = hook.current.startWatchNonPreemptive({
        prNumber: 101,
        prUrl: 'https://github.com/acme/widgets/pull/101',
        sessionId: 'sess-101',
        workspaceCwd: '/repo',
        fallbackPrompt: '/autofix-pr https://github.com/acme/widgets/pull/101',
      });
      p2 = hook.current.startWatchNonPreemptive({
        prNumber: 102,
        prUrl: 'https://github.com/acme/widgets/pull/102',
        sessionId: 'sess-102',
        workspaceCwd: '/repo',
        fallbackPrompt: '/autofix-pr https://github.com/acme/widgets/pull/102',
      });
    });

    expect(hook.current.pendingPrKeys.has('github.com/acme/widgets#101')).toBe(
      true,
    );
    expect(hook.current.pendingPrKeys.has('github.com/acme/widgets#102')).toBe(
      true,
    );

    // Complete PR #101 first while PR #102 stays pending.
    await act(async () => {
      resolvers.get(101)!({ ok: true, queued: false });
      await p1;
    });
    expect(hook.current.pendingPrKeys.has('github.com/acme/widgets#101')).toBe(
      false,
    );
    expect(hook.current.pendingPrKeys.has('github.com/acme/widgets#102')).toBe(
      true,
    );

    // Complete PR #102 as queued.
    await act(async () => {
      resolvers.get(102)!({ ok: true, queued: true });
      await p2;
    });
    expect(hook.current.pendingPrKeys.size).toBe(0);
    expect(hook.current.queuedPrKeys.has('github.com/acme/widgets#102')).toBe(
      true,
    );
    expect(fallbackStartInSession).not.toHaveBeenCalled();
    expect(startClient.startWatch).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceSelector: 'ws-alpha',
        sessionId: 'sess-101',
        prNumber: 101,
        mode: 'auto',
        autonomous: true,
        auditOnStart: false,
      }),
    );
  });

  it('degrades gracefully on 404: hides fleet controls, avoids repeat 404 probes, and falls back sequentially on batch start', async () => {
    const startClient: AutofixPrStartClient = {
      startWatch: vi
        .fn()
        .mockResolvedValue({ ok: false, unsupported: true, status: 404 }),
      getFleet: vi.fn().mockResolvedValue({ supported: false, snapshot: null }),
      pauseFleet: vi.fn(),
      resumeFleet: vi.fn(),
    };
    const fallbackOrder: string[] = [];
    const fallbackStartInSession = vi.fn(async (req: { sessionId: string }) => {
      fallbackOrder.push(`start:${req.sessionId}`);
      await Promise.resolve();
      fallbackOrder.push(`done:${req.sessionId}`);
    });
    const fallbackStartInNewSession = vi.fn().mockResolvedValue(undefined);

    const hook = mountHook({
      enabled: true,
      activeView: true,
      startClient,
      workspaces: [{ id: 'ws-1', cwd: '/repo', primary: true }],
      reloadWatches: vi.fn().mockResolvedValue(undefined),
      fallbackStartInSession,
      fallbackStartInNewSession,
    });
    await flush();

    expect(hook.current.fleetApiAvailable).toBe(false);
    expect(hook.current.snapshot).toBeNull();
    expect(startClient.getFleet).toHaveBeenCalledTimes(1);

    // Subsequent reloadFleet stays silent once 404 was cached.
    await act(async () => {
      await hook.current.reloadFleet();
    });
    expect(startClient.getFleet).toHaveBeenCalledTimes(1);

    // Batch start hits start endpoint once (404), then dispatches sequentially via fallback.
    let summary!: Awaited<
      ReturnType<AutofixPrFleetContextValue['startBatchWatch']>
    >;
    await act(async () => {
      summary = await hook.current.startBatchWatch([
        {
          prNumber: 201,
          prUrl: 'https://github.com/acme/widgets/pull/201',
          sessionId: 's-201',
          workspaceCwd: '/repo',
          fallbackPrompt:
            '/autofix-pr https://github.com/acme/widgets/pull/201',
        },
        {
          prNumber: 202,
          prUrl: 'https://github.com/acme/widgets/pull/202',
          sessionId: 's-202',
          workspaceCwd: '/repo',
          fallbackPrompt:
            '/autofix-pr https://github.com/acme/widgets/pull/202',
        },
      ]);
    });

    expect(startClient.startWatch).toHaveBeenCalledTimes(1);
    expect(fallbackOrder).toEqual([
      'start:s-201',
      'done:s-201',
      'start:s-202',
      'done:s-202',
    ]);
    expect(summary).toEqual({
      total: 2,
      started: 2,
      queued: 0,
      degradedCount: 2,
      failed: [],
    });
    expect(hook.current.lastNotice).toEqual({
      kind: 'batch_degraded',
      started: 2,
      total: 2,
    });
  });

  it('toggles pause and resume against Slice 3 fleet endpoints and persists mode preferences', async () => {
    const startClient: AutofixPrStartClient = {
      startWatch: vi.fn().mockResolvedValue({ ok: true, queued: false }),
      getFleet: vi.fn().mockResolvedValue({
        supported: true,
        snapshot: {
          paused: false,
          running: 2,
          maxConcurrent: 4,
          queued: 1,
          items: [],
        },
      }),
      pauseFleet: vi.fn().mockResolvedValue({
        ok: true,
        supported: true,
        snapshot: {
          paused: true,
          running: 2,
          maxConcurrent: 4,
          queued: 1,
          items: [],
        },
      }),
      resumeFleet: vi.fn().mockResolvedValue({
        ok: true,
        supported: true,
        snapshot: {
          paused: false,
          running: 2,
          maxConcurrent: 4,
          queued: 1,
          items: [],
        },
      }),
    };

    const hook = mountHook({
      enabled: true,
      activeView: true,
      startClient,
      reloadWatches: vi.fn().mockResolvedValue(undefined),
      fallbackStartInSession: vi.fn().mockResolvedValue(undefined),
      fallbackStartInNewSession: vi.fn().mockResolvedValue(undefined),
    });
    await flush();

    act(() => {
      hook.current.setMode('ask');
      hook.current.setAuditOnStart(true);
    });
    expect(hook.current.preferences).toEqual({
      mode: 'ask',
      auditOnStart: true,
    });
    expect(
      JSON.parse(
        window.localStorage.getItem(WATCH_FLEET_PREFS_STORAGE_KEY) ?? '{}',
      ),
    ).toEqual({ mode: 'ask', auditOnStart: true });

    await act(async () => {
      await hook.current.pauseFleet();
    });
    expect(hook.current.snapshot?.paused).toBe(true);
    expect(hook.current.lastNotice).toEqual({ kind: 'paused' });

    await act(async () => {
      await hook.current.resumeFleet();
    });
    expect(hook.current.snapshot?.paused).toBe(false);
    expect(hook.current.lastNotice).toEqual({ kind: 'resumed' });
  });
});
