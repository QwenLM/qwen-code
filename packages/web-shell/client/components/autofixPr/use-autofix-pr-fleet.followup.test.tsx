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
import {
  AUTOFIX_PR_WATCHES_BACKGROUND_RELOAD_MS,
  AUTOFIX_PR_WATCHES_RELOAD_MS,
} from '../../hooks/useAutofixPrWatches';
import { createSettingsGuardCancelError } from '../../hooks/use-settings-leave-guard';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  vi.useRealTimers();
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

const emptySnapshot: FleetFetchResult = {
  supported: true,
  snapshot: {
    paused: false,
    running: 0,
    maxConcurrent: 4,
    queued: 0,
    items: [],
  },
};

function baseOptions(
  startClient: AutofixPrStartClient,
): UseAutofixPrFleetOptions {
  return {
    enabled: true,
    activeView: true,
    startClient,
    workspaces: [{ id: 'ws-1', cwd: '/repo', primary: true }],
    reloadWatches: vi.fn().mockResolvedValue(undefined),
    fallbackStartInSession: vi.fn().mockResolvedValue(undefined),
    fallbackStartInNewSession: vi.fn().mockResolvedValue(undefined),
  };
}

describe('useAutofixPrFleet follow-up review guards', () => {
  it('polls at the background cadence when the view is inactive', async () => {
    vi.useFakeTimers();
    const getFleet = vi.fn().mockResolvedValue(emptySnapshot);
    const startClient: AutofixPrStartClient = {
      startWatch: vi.fn().mockResolvedValue({ ok: true, queued: false }),
      getFleet,
      pauseFleet: vi.fn(),
      resumeFleet: vi.fn(),
    };
    const hook = mountHook({ ...baseOptions(startClient), activeView: false });
    await flush();
    expect(hook.current.fleetApiAvailable).toBe(true);
    expect(getFleet).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTOFIX_PR_WATCHES_RELOAD_MS);
    });
    expect(getFleet).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        AUTOFIX_PR_WATCHES_BACKGROUND_RELOAD_MS - AUTOFIX_PR_WATCHES_RELOAD_MS,
      );
    });
    expect(getFleet).toHaveBeenCalledTimes(2);
  });

  it('ignores explicit and visibility fleet reads while pause is awaiting', async () => {
    let resolvePause!: (value: FleetMutationResult) => void;
    const getFleet = vi.fn().mockResolvedValue(emptySnapshot);
    const startClient: AutofixPrStartClient = {
      startWatch: vi.fn().mockResolvedValue({ ok: true, queued: false }),
      getFleet,
      pauseFleet: vi.fn(
        () =>
          new Promise<FleetMutationResult>((resolve) => {
            resolvePause = resolve;
          }),
      ),
      resumeFleet: vi.fn(),
    };
    const hook = mountHook(baseOptions(startClient));
    await flush();
    expect(getFleet).toHaveBeenCalledTimes(1);

    let pausePromise!: Promise<void>;
    act(() => {
      pausePromise = hook.current.pauseFleet();
    });
    expect(hook.current.busyAction).toBe('pause');

    act(() => {
      void hook.current.reloadFleet();
    });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(getFleet).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolvePause({
        supported: true,
        ok: true,
        snapshot: {
          paused: true,
          running: 0,
          maxConcurrent: 4,
          queued: 0,
          items: [],
        },
      });
      await pausePromise;
    });
    expect(hook.current.snapshot?.paused).toBe(true);
    expect(getFleet).toHaveBeenCalledTimes(1);
  });

  it('passes surfaceFailure when degrading a direct start to the session fallback', async () => {
    const fallbackStartInSession = vi
      .fn()
      .mockRejectedValue(new Error('legacy failed'));
    const startClient: AutofixPrStartClient = {
      startWatch: vi.fn().mockResolvedValue({ ok: false, unsupported: true }),
      getFleet: vi.fn().mockResolvedValue({ supported: false, snapshot: null }),
      pauseFleet: vi.fn(),
      resumeFleet: vi.fn(),
    };
    const hook = mountHook({
      ...baseOptions(startClient),
      fallbackStartInSession,
    });
    await flush();

    let outcome!: Awaited<
      ReturnType<AutofixPrFleetContextValue['startWatchNonPreemptive']>
    >;
    await act(async () => {
      outcome = await hook.current.startWatchNonPreemptive({
        prNumber: 601,
        prUrl: 'https://github.com/acme/widgets/pull/601',
        sessionId: 'sess-601',
        workspaceCwd: '/repo',
        fallbackPrompt: '/autofix-pr 601',
      });
    });
    expect(fallbackStartInSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'sess-601',
        keepView: true,
        surfaceFailure: true,
      }),
    );
    expect(outcome).toMatchObject({ ok: false, transport: 'legacy_session' });
  });

  it('treats a settings guard cancel during new-session fallback as silent cancellation', async () => {
    const fallbackStartInNewSession = vi
      .fn()
      .mockRejectedValue(createSettingsGuardCancelError());
    const startClient: AutofixPrStartClient = {
      startWatch: vi.fn().mockResolvedValue({ ok: false, unsupported: true }),
      getFleet: vi.fn().mockResolvedValue({ supported: false, snapshot: null }),
      pauseFleet: vi.fn(),
      resumeFleet: vi.fn(),
    };
    const hook = mountHook({
      ...baseOptions(startClient),
      fallbackStartInNewSession,
    });
    await flush();
    let outcome!: Awaited<
      ReturnType<AutofixPrFleetContextValue['startWatchNonPreemptive']>
    >;
    await act(async () => {
      outcome = await hook.current.startWatchNonPreemptive({
        prNumber: 602,
        prUrl: 'https://github.com/acme/widgets/pull/602',
        workspaceCwd: '/repo',
        fallbackPrompt: '/autofix-pr 602',
      });
    });
    expect(fallbackStartInNewSession).toHaveBeenCalledWith(
      expect.objectContaining({ surfaceFailure: true }),
    );
    expect(outcome.ok).toBe(false);
    expect(outcome.cancelled).toBe(true);
    expect(outcome.transport).toBe('legacy_new_session');
    expect(hook.current.lastNotice).toBeNull();
  });
  it('clears the local queued marker when the refresh turns fleet unsupported', async () => {
    let resolveSecond!: (value: FleetFetchResult) => void;
    const getFleet = vi
      .fn()
      .mockResolvedValueOnce(emptySnapshot)
      .mockImplementationOnce(
        () =>
          new Promise<FleetFetchResult>((resolve) => {
            resolveSecond = resolve;
          }),
      );
    const startClient: AutofixPrStartClient = {
      startWatch: vi.fn().mockResolvedValue({ ok: true, queued: true }),
      getFleet,
      pauseFleet: vi.fn(),
      resumeFleet: vi.fn(),
    };
    const hook = mountHook(baseOptions(startClient));
    await flush();
    expect(getFleet).toHaveBeenCalledTimes(1);

    const key = 'github.com/acme/widgets#602';
    await act(async () => {
      await hook.current.startWatchNonPreemptive({
        prNumber: 602,
        prUrl: 'https://github.com/acme/widgets/pull/602',
        sessionId: 'sess-602',
        workspaceCwd: '/repo',
        fallbackPrompt: '/autofix-pr 602',
      });
    });
    expect(getFleet).toHaveBeenCalledTimes(2);
    expect(hook.current.queuedPrKeys.has(key)).toBe(true);

    await act(async () => {
      resolveSecond({ supported: false, snapshot: null });
    });
    await flush();
    expect(hook.current.fleetApiAvailable).toBe(false);
    expect(hook.current.queuedPrKeys.has(key)).toBe(false);
  });
});
