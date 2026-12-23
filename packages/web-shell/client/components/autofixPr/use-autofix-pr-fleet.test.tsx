// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { StrictMode, act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { AUTOFIX_PR_WATCHES_RELOAD_MS } from '../../hooks/useAutofixPrWatches';
import type { AutofixPrFleetContextValue } from './AutofixPrContext';
import type {
  AutofixPrStartClient,
  FleetFetchResult,
  FleetMutationResult,
} from './autofix-pr-start-client';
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
  vi.useRealTimers();
  vi.clearAllMocks();
});

function mountHook(
  options: UseAutofixPrFleetOptions,
  { strict = false }: { strict?: boolean } = {},
) {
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
    root!.render(
      strict ? (
        <StrictMode>
          <Harness opts={options} />
        </StrictMode>
      ) : (
        <Harness opts={options} />
      ),
    );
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
  it('keeps a saved Strict choice fail-closed without capability or session', async () => {
    const store = window.localStorage;
    store.setItem(WATCH_FLEET_PREFS_STORAGE_KEY, '{"strict":true}');
    const fallback = vi.fn();
    const startWatch = vi.fn();
    const noop = vi.fn();
    const empty = { items: [] };
    const noCap = { supported: true, snapshot: empty };
    const cap = {
      supported: true,
      snapshot: { ...empty, strictSupported: true },
    };
    const getFleet = vi
      .fn()
      .mockResolvedValueOnce(noCap)
      .mockResolvedValue(cap);
    const hook = mountHook({
      enabled: true,
      activeView: true,
      startClient: {
        startWatch,
        getFleet,
        pauseFleet: noop,
        resumeFleet: noop,
      },
      reloadWatches: noop,
      fallbackStartInSession: fallback,
      fallbackStartInNewSession: fallback,
    });
    await flush();
    const url = 'https://github.com/acme/widgets/pull/42';
    const target = { prNumber: 42, prUrl: url, fallbackPrompt: 'legacy' };
    await act(async () => {
      const a = await hook.current.startWatchNonPreemptive({
        ...target,
        sessionId: 's',
      });
      expect(a.ok).toBe(false);
      await hook.current.reloadFleet();
      const b = await hook.current.startWatchNonPreemptive(target);
      expect(b.ok).toBe(false);
    });
    expect(startWatch).not.toHaveBeenCalled();
    expect(fallback).not.toHaveBeenCalled();
  });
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
          queued: 1,
          items: [
            {
              prKey: 'github.com/acme/widgets#102',
              prNumber: 102,
              prUrl: 'https://github.com/acme/widgets/pull/102',
              state: 'queued',
            },
          ],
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
      results: [
        {
          prKey: 'github.com/acme/widgets#201',
          prNumber: 201,
          prUrl: 'https://github.com/acme/widgets/pull/201',
          status: 'started',
          queued: false,
          degraded: true,
        },
        {
          prKey: 'github.com/acme/widgets#202',
          prNumber: 202,
          prUrl: 'https://github.com/acme/widgets/pull/202',
          status: 'started',
          queued: false,
          degraded: true,
        },
      ],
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

  it('clears local queued markers when fleet reads are unsupported or omit the PR, while keeping snapshot-derived queued keys', async () => {
    const key = 'github.com/acme/widgets#301';
    const target = {
      prNumber: 301,
      prUrl: 'https://github.com/acme/widgets/pull/301',
      sessionId: 's-301',
      workspaceCwd: '/repo',
      fallbackPrompt: '/autofix-pr https://github.com/acme/widgets/pull/301',
    };
    const runArm = async (getFleet: AutofixPrStartClient['getFleet']) => {
      const startClient: AutofixPrStartClient = {
        startWatch: vi.fn().mockResolvedValue({ ok: true, queued: true }),
        getFleet,
        pauseFleet: vi.fn(),
        resumeFleet: vi.fn(),
      };
      const hook = mountHook({
        enabled: true,
        activeView: true,
        startClient,
        workspaces: [{ id: 'ws-1', cwd: '/repo', primary: true }],
        reloadWatches: vi.fn().mockResolvedValue(undefined),
        fallbackStartInSession: vi.fn().mockResolvedValue(undefined),
        fallbackStartInNewSession: vi.fn().mockResolvedValue(undefined),
      });
      await flush();
      await act(async () => {
        await hook.current.startWatchNonPreemptive(target);
      });
      await flush();
      const queued = hook.current.queuedPrKeys.has(key);
      act(() => root?.unmount());
      root = null;
      container?.remove();
      container = null;
      return queued;
    };

    expect(
      await runArm(
        vi.fn().mockResolvedValue({ supported: false, snapshot: null }),
      ),
    ).toBe(false);
    expect(
      await runArm(
        vi.fn().mockResolvedValue({
          supported: true,
          snapshot: {
            paused: false,
            running: 1,
            maxConcurrent: 4,
            queued: 0,
            items: [],
          },
        }),
      ),
    ).toBe(false);
    expect(
      await runArm(
        vi.fn().mockResolvedValue({
          supported: true,
          snapshot: {
            paused: false,
            running: 1,
            maxConcurrent: 4,
            queued: 1,
            items: [{ prKey: key, prNumber: 301, state: 'queued' }],
          },
        }),
      ),
    ).toBe(true);
  });

  it('counts rejecting legacy fallback dispatches as failed instead of started', async () => {
    const startClient: AutofixPrStartClient = {
      startWatch: vi
        .fn()
        .mockResolvedValue({ ok: false, unsupported: true, status: 404 }),
      getFleet: vi.fn().mockResolvedValue({ supported: false, snapshot: null }),
      pauseFleet: vi.fn(),
      resumeFleet: vi.fn(),
    };
    const fallbackStartInSession = vi
      .fn()
      .mockRejectedValue(new Error('dispatch failed'));
    const hook = mountHook({
      enabled: true,
      activeView: true,
      startClient,
      workspaces: [{ id: 'ws-1', cwd: '/repo', primary: true }],
      reloadWatches: vi.fn().mockResolvedValue(undefined),
      fallbackStartInSession,
      fallbackStartInNewSession: vi.fn().mockResolvedValue(undefined),
    });
    await flush();
    let summary!: Awaited<
      ReturnType<AutofixPrFleetContextValue['startBatchWatch']>
    >;
    await act(async () => {
      summary = await hook.current.startBatchWatch([
        {
          prNumber: 401,
          prUrl: 'https://github.com/acme/widgets/pull/401',
          sessionId: 's-401',
          workspaceCwd: '/repo',
          fallbackPrompt: '/autofix-pr 401',
        },
        {
          prNumber: 402,
          prUrl: 'https://github.com/acme/widgets/pull/402',
          sessionId: 's-402',
          workspaceCwd: '/repo',
          fallbackPrompt: '/autofix-pr 402',
        },
      ]);
    });
    expect(summary.started).toBe(0);
    expect(summary.failed).toHaveLength(2);
    expect(summary.failed.map((item) => item.prNumber).sort()).toEqual([
      401, 402,
    ]);
    expect(summary.failed[0]!.error).toContain('dispatch failed');
    expect(hook.current.lastNotice).toEqual({
      kind: 'batch_partial_failure',
      started: 0,
      total: 2,
      failed: summary.failed,
    });
  });

  it('deduplicates batch targets by canonical PR key and returns ordered per-item results', async () => {
    const startWatch = vi.fn(
      async (input: { prNumber: number; prUrl: string }) =>
        input.prNumber === 902 && input.prUrl.includes('/widgets/')
          ? { ok: false as const, unsupported: false as const, error: 'boom' }
          : { ok: true as const, queued: input.prNumber === 901 },
    );
    const startClient: AutofixPrStartClient = {
      startWatch,
      getFleet: vi.fn().mockResolvedValue({
        supported: true,
        snapshot: {
          paused: false,
          running: 0,
          maxConcurrent: 4,
          queued: 0,
          items: [],
        },
      }),
      pauseFleet: vi.fn(),
      resumeFleet: vi.fn(),
    };
    const hook = mountHook({
      enabled: true,
      activeView: true,
      startClient,
      workspaces: [{ id: 'ws-1', cwd: '/repo', primary: true }],
      reloadWatches: vi.fn().mockResolvedValue(undefined),
      fallbackStartInSession: vi.fn().mockResolvedValue(undefined),
      fallbackStartInNewSession: vi.fn().mockResolvedValue(undefined),
    });
    await flush();
    const target = (repo: string, prNumber: number) => ({
      prNumber,
      prUrl: `https://github.com/acme/${repo}/pull/${prNumber}`,
      sessionId: `s-${repo}-${prNumber}`,
      workspaceCwd: '/repo',
      fallbackPrompt: `/autofix-pr ${repo} ${prNumber}`,
    });
    let summary!: Awaited<
      ReturnType<AutofixPrFleetContextValue['startBatchWatch']>
    >;
    await act(async () => {
      summary = await hook.current.startBatchWatch([
        target('widgets', 901),
        target('widgets', 902),
        target('widgets', 901),
        target('widgets', 903),
        target('other', 902),
      ]);
    });

    expect(summary.total).toBe(4);
    expect(startWatch).toHaveBeenCalledTimes(4);
    expect(
      summary.results?.map((result) => [result.prKey, result.status]),
    ).toEqual([
      ['github.com/acme/widgets#901', 'started'],
      ['github.com/acme/widgets#902', 'failed'],
      ['github.com/acme/widgets#903', 'started'],
      ['github.com/acme/other#902', 'started'],
    ]);
    expect(summary.results?.[0]).toMatchObject({
      status: 'started',
      queued: true,
    });
    expect(summary.results?.[1]).toMatchObject({
      status: 'failed',
      error: 'boom',
    });
    expect(summary.failed.map((failure) => failure.prUrl)).toEqual([
      'https://github.com/acme/widgets/pull/902',
    ]);
  });

  it('marks batch-admitted targets as busy so admitted PRs cannot be started twice', async () => {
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
          running: 0,
          maxConcurrent: 4,
          queued: 0,
          items: [],
        },
      }),
      pauseFleet: vi.fn(),
      resumeFleet: vi.fn(),
    };
    const hook = mountHook({
      enabled: true,
      activeView: true,
      startClient,
      workspaces: [{ id: 'ws-1', cwd: '/repo', primary: true }],
      reloadWatches: vi.fn().mockResolvedValue(undefined),
      fallbackStartInSession: vi.fn().mockResolvedValue(undefined),
      fallbackStartInNewSession: vi.fn().mockResolvedValue(undefined),
    });
    await flush();
    const target = (n: number) => ({
      prNumber: n,
      prUrl: `https://github.com/acme/widgets/pull/${n}`,
      sessionId: `s-${n}`,
      workspaceCwd: '/repo',
      fallbackPrompt: `/autofix-pr ${n}`,
    });
    const key = (n: number) => `github.com/acme/widgets#${n}`;
    let batch!: Promise<unknown>;
    act(() => {
      batch = hook.current.startBatchWatch([
        target(501),
        target(502),
        target(503),
      ]);
    });
    expect(hook.current.pendingPrKeys.has(key(501))).toBe(true);
    expect(hook.current.admittedPrKeys.has(key(502))).toBe(true);
    expect(hook.current.admittedPrKeys.has(key(503))).toBe(true);
    expect(startClient.startWatch).toHaveBeenCalledTimes(1);

    await act(async () => {
      await hook.current.startWatchNonPreemptive(target(502));
    });
    expect(startClient.startWatch).toHaveBeenCalledTimes(1);
    expect(hook.current.admittedPrKeys.has(key(502))).toBe(true);

    await act(async () => {
      resolvers.get(501)!({ ok: true, queued: false });
      await Promise.resolve();
    });
    await flush();
    expect(startClient.startWatch).toHaveBeenCalledTimes(3);
    await act(async () => {
      resolvers.get(502)!({ ok: true, queued: false });
      resolvers.get(503)!({ ok: true, queued: false });
      await batch;
    });
    expect(hook.current.admittedPrKeys.size).toBe(0);
    expect(hook.current.pendingPrKeys.size).toBe(0);
    expect(
      startClient.startWatch.mock.calls.map((call) => call[0].prNumber).sort(),
    ).toEqual([501, 502, 503]);
  });

  it('reports directStartAvailable false once direct start is unsupported or no transport exists', async () => {
    const startClient: AutofixPrStartClient = {
      startWatch: vi
        .fn()
        .mockResolvedValue({ ok: false, unsupported: true, status: 404 }),
      getFleet: vi.fn().mockResolvedValue({ supported: false, snapshot: null }),
      pauseFleet: vi.fn(),
      resumeFleet: vi.fn(),
    };
    const hook = mountHook({
      enabled: true,
      activeView: true,
      startClient,
      workspaces: [{ id: 'ws-1', cwd: '/repo', primary: true }],
      reloadWatches: vi.fn().mockResolvedValue(undefined),
      fallbackStartInSession: vi.fn().mockResolvedValue(undefined),
      fallbackStartInNewSession: vi.fn().mockResolvedValue(undefined),
    });
    await flush();
    expect(hook.current.directStartAvailable).toBe(true);
    await act(async () => {
      await hook.current.startWatchNonPreemptive({
        prNumber: 701,
        prUrl: 'https://github.com/acme/widgets/pull/701',
        sessionId: 's-701',
        workspaceCwd: '/repo',
        fallbackPrompt: '/autofix-pr 701',
      });
    });
    await flush();
    expect(hook.current.directStartAvailable).toBe(false);
    act(() => root?.unmount());
    root = null;
    container?.remove();
    container = null;

    const noTransport = mountHook({
      enabled: true,
      activeView: true,
      workspaces: [{ id: 'ws-1', cwd: '/repo', primary: true }],
      reloadWatches: vi.fn().mockResolvedValue(undefined),
      fallbackStartInSession: vi.fn().mockResolvedValue(undefined),
      fallbackStartInNewSession: vi.fn().mockResolvedValue(undefined),
    });
    await flush();
    expect(noTransport.current.directStartAvailable).toBe(false);
  });

  it('discards a stale fleet GET that resolves after pause wins', async () => {
    const pending = new Map<number, (value: FleetFetchResult) => void>();
    const getFleet = vi.fn(
      () =>
        new Promise<FleetFetchResult>((resolve) => {
          pending.set(pending.size + 1, resolve);
        }),
    );
    const startClient: AutofixPrStartClient = {
      startWatch: vi.fn().mockResolvedValue({ ok: true, queued: false }),
      getFleet,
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
      resumeFleet: vi.fn(),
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
    await act(async () => {
      pending.get(1)!({
        supported: true,
        snapshot: {
          paused: false,
          running: 2,
          maxConcurrent: 4,
          queued: 1,
          items: [],
        },
      });
      await Promise.resolve();
    });
    await flush();

    let staleReload!: Promise<void>;
    act(() => {
      staleReload = hook.current.reloadFleet();
    });
    expect(getFleet).toHaveBeenCalledTimes(2);
    await act(async () => {
      await hook.current.pauseFleet();
    });
    expect(hook.current.snapshot?.paused).toBe(true);

    await act(async () => {
      pending.get(2)!({
        supported: true,
        snapshot: {
          paused: false,
          running: 2,
          maxConcurrent: 4,
          queued: 1,
          items: [],
        },
      });
      await staleReload;
    });
    expect(hook.current.snapshot?.paused).toBe(true);
  });

  it('keeps fleet reads and snapshot alive when pause mutation reports unsupported', async () => {
    let paused = false;
    const startClient: AutofixPrStartClient = {
      startWatch: vi.fn().mockResolvedValue({ ok: true, queued: false }),
      getFleet: vi.fn().mockImplementation(async () => ({
        supported: true as const,
        snapshot: {
          paused,
          running: 2,
          maxConcurrent: 4,
          queued: 1,
          items: [],
        },
      })),
      pauseFleet: vi.fn().mockResolvedValue({
        ok: false,
        supported: false,
        snapshot: null,
      }),
      resumeFleet: vi.fn(),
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
    expect(hook.current.fleetApiAvailable).toBe(true);
    await act(async () => {
      await hook.current.pauseFleet();
    });
    expect(hook.current.fleetApiAvailable).toBe(true);
    expect(hook.current.fleetMutationAvailable).toBe(false);
    expect(hook.current.snapshot).not.toBeNull();
    expect(hook.current.lastNotice).toEqual({ kind: 'control_unsupported' });
    const callsBefore = startClient.getFleet.mock.calls.length;
    paused = true;
    await act(async () => {
      await hook.current.reloadFleet();
    });
    expect(startClient.getFleet.mock.calls.length).toBe(callsBefore + 1);
    expect(hook.current.snapshot?.paused).toBe(true);
  });

  it('ignores startBatchWatch while another fleet action is in flight', async () => {
    let resolvePause!: (value: FleetMutationResult) => void;
    const pauseFleet = vi.fn(
      () =>
        new Promise<FleetMutationResult>((resolve) => {
          resolvePause = resolve;
        }),
    );
    const startClient: AutofixPrStartClient = {
      startWatch: vi.fn().mockResolvedValue({ ok: true, queued: false }),
      getFleet: vi.fn().mockResolvedValue({
        supported: true,
        snapshot: {
          paused: false,
          running: 1,
          maxConcurrent: 4,
          queued: 0,
          items: [],
        },
      }),
      pauseFleet,
      resumeFleet: vi.fn(),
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
    let pausePromise!: Promise<void>;
    act(() => {
      pausePromise = hook.current.pauseFleet();
    });
    expect(hook.current.busyAction).toBe('pause');
    let summary!: Awaited<
      ReturnType<AutofixPrFleetContextValue['startBatchWatch']>
    >;
    await act(async () => {
      summary = await hook.current.startBatchWatch([
        {
          prNumber: 801,
          prUrl: 'https://github.com/acme/widgets/pull/801',
          sessionId: 's-801',
          workspaceCwd: '/repo',
          fallbackPrompt: '/autofix-pr 801',
        },
      ]);
    });
    expect(summary.total).toBe(0);
    expect(startClient.startWatch).not.toHaveBeenCalled();
    await act(async () => {
      resolvePause({
        ok: true,
        supported: true,
        snapshot: {
          paused: true,
          running: 1,
          maxConcurrent: 4,
          queued: 0,
          items: [],
        },
      });
      await pausePromise;
    });
  });

  it('re-arms fleet polling after the first fetch and stops polling once unsupported', async () => {
    vi.useFakeTimers();
    const getFleet = vi
      .fn()
      .mockResolvedValueOnce({
        supported: true,
        snapshot: {
          paused: false,
          running: 1,
          maxConcurrent: 4,
          queued: 0,
          items: [],
        },
      })
      .mockResolvedValueOnce({ supported: false, snapshot: null });
    const startClient: AutofixPrStartClient = {
      startWatch: vi.fn().mockResolvedValue({ ok: true, queued: false }),
      getFleet,
      pauseFleet: vi.fn(),
      resumeFleet: vi.fn(),
    };
    const hook = mountHook({
      enabled: true,
      activeView: true,
      startClient,
      reloadWatches: vi.fn().mockResolvedValue(undefined),
      fallbackStartInSession: vi.fn().mockResolvedValue(undefined),
      fallbackStartInNewSession: vi.fn().mockResolvedValue(undefined),
    });
    await act(async () => {
      await Promise.resolve();
    });
    await flush();
    expect(getFleet).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTOFIX_PR_WATCHES_RELOAD_MS);
    });
    expect(getFleet).toHaveBeenCalledTimes(2);
    expect(hook.current.fleetApiAvailable).toBe(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTOFIX_PR_WATCHES_RELOAD_MS * 3);
    });
    expect(getFleet).toHaveBeenCalledTimes(2);
  });

  it('does not latch direct start unsupported after a scoped workspace_not_found 404', async () => {
    const startWatch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        unsupported: false,
        status: 404,
        error: 'workspace_not_found',
      })
      .mockResolvedValueOnce({ ok: true, queued: false });
    const startClient: AutofixPrStartClient = {
      startWatch,
      getFleet: vi.fn().mockResolvedValue({ supported: false, snapshot: null }),
      pauseFleet: vi.fn(),
      resumeFleet: vi.fn(),
    };
    const fallbackStartInSession = vi.fn().mockResolvedValue(undefined);
    const hook = mountHook({
      enabled: true,
      activeView: true,
      startClient,
      workspaces: [
        { id: 'ws-a', cwd: '/a', primary: true },
        { id: 'ws-b', cwd: '/b' },
      ],
      reloadWatches: vi.fn().mockResolvedValue(undefined),
      fallbackStartInSession,
      fallbackStartInNewSession: vi.fn().mockResolvedValue(undefined),
    });
    await flush();
    await act(async () => {
      await hook.current.startWatchNonPreemptive({
        prNumber: 801,
        prUrl: 'https://github.com/acme/widgets/pull/801',
        sessionId: 's-a',
        workspaceCwd: '/a',
        fallbackPrompt: '/autofix-pr 801',
      });
    });
    expect(hook.current.directStartAvailable).toBe(true);
    expect(fallbackStartInSession).not.toHaveBeenCalled();
    await act(async () => {
      await hook.current.startWatchNonPreemptive({
        prNumber: 802,
        prUrl: 'https://github.com/acme/widgets/pull/802',
        sessionId: 's-b',
        workspaceCwd: '/b',
        fallbackPrompt: '/autofix-pr 802',
      });
    });
    expect(startWatch).toHaveBeenCalledTimes(2);
    expect(startWatch.mock.calls[1]![0]).toMatchObject({
      workspaceSelector: 'ws-b',
      prNumber: 802,
    });
  });

  it('sends a single fleet capability probe when StrictMode replays mount effects', async () => {
    let resolveProbe!: (value: FleetFetchResult) => void;
    const getFleet = vi.fn(
      () =>
        new Promise<FleetFetchResult>((resolve) => {
          resolveProbe = resolve;
        }),
    );
    const startClient: AutofixPrStartClient = {
      startWatch: vi.fn().mockResolvedValue({ ok: true, queued: false }),
      getFleet,
      pauseFleet: vi.fn(),
      resumeFleet: vi.fn(),
    };
    const hook = mountHook(
      {
        enabled: true,
        activeView: true,
        startClient,
        reloadWatches: vi.fn().mockResolvedValue(undefined),
        fallbackStartInSession: vi.fn().mockResolvedValue(undefined),
        fallbackStartInNewSession: vi.fn().mockResolvedValue(undefined),
      },
      { strict: true },
    );
    expect(getFleet).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveProbe({ supported: false, snapshot: null });
    });
    await flush();
    expect(getFleet).toHaveBeenCalledTimes(1);
    expect(hook.current.fleetApiAvailable).toBe(false);

    await act(async () => {
      await hook.current.reloadFleet();
    });
    expect(getFleet).toHaveBeenCalledTimes(1);
  });

  it('maps the Ask preference to autonomous:false while keeping the valid auto workspace mode', async () => {
    const startWatch = vi.fn().mockResolvedValue({ ok: true, queued: false });
    const startClient: AutofixPrStartClient = {
      startWatch,
      getFleet: vi.fn().mockResolvedValue({ supported: false, snapshot: null }),
      pauseFleet: vi.fn(),
      resumeFleet: vi.fn(),
    };
    const hook = mountHook({
      enabled: true,
      activeView: true,
      startClient,
      workspaces: [{ id: 'ws-alpha', cwd: '/repo', primary: true }],
      reloadWatches: vi.fn().mockResolvedValue(undefined),
      fallbackStartInSession: vi.fn().mockResolvedValue(undefined),
      fallbackStartInNewSession: vi.fn().mockResolvedValue(undefined),
    });
    await flush();

    act(() => {
      hook.current.setMode('ask');
      hook.current.setAuditOnStart(true);
    });
    await act(async () => {
      await hook.current.startWatchNonPreemptive({
        prNumber: 401,
        prUrl: 'https://github.com/acme/widgets/pull/401',
        sessionId: 'sess-401',
        workspaceId: 'ws-alpha',
        fallbackPrompt: '/autofix-pr 401',
      });
    });
    expect(startWatch).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'auto',
        autonomous: false,
        auditOnStart: true,
      }),
    );
  });

  it('marks a start rejected by the paused fleet as a paused outcome', async () => {
    const startWatch = vi.fn().mockResolvedValue({ ok: true, queued: false });
    const startClient: AutofixPrStartClient = {
      startWatch,
      getFleet: vi.fn().mockResolvedValue({
        supported: true,
        snapshot: {
          paused: true,
          running: 0,
          maxConcurrent: 4,
          queued: 0,
          items: [],
        },
      }),
      pauseFleet: vi.fn(),
      resumeFleet: vi.fn(),
    };
    const hook = mountHook({
      enabled: true,
      activeView: true,
      startClient,
      workspaces: [{ id: 'ws-1', cwd: '/repo', primary: true }],
      reloadWatches: vi.fn().mockResolvedValue(undefined),
      fallbackStartInSession: vi.fn().mockResolvedValue(undefined),
      fallbackStartInNewSession: vi.fn().mockResolvedValue(undefined),
    });
    await flush();
    let outcome!: Awaited<
      ReturnType<AutofixPrFleetContextValue['startWatchNonPreemptive']>
    >;
    await act(async () => {
      outcome = await hook.current.startWatchNonPreemptive({
        prNumber: 42,
        prUrl: 'https://github.com/acme/widgets/pull/42',
        sessionId: 'sess-42',
        workspaceCwd: '/repo',
        fallbackPrompt: '/autofix-pr 42',
      });
    });
    expect(outcome).toMatchObject({ ok: false, paused: true });
    expect(startWatch).not.toHaveBeenCalled();
  });
});
