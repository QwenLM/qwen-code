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

function deferredFleet() {
  const pending: Array<(value: FleetFetchResult) => void> = [];
  const getFleet = vi.fn(
    () =>
      new Promise<FleetFetchResult>((resolve) => {
        pending.push(resolve);
      }),
  );
  return { pending, getFleet };
}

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

describe('useAutofixPrFleet refresh races', () => {
  it('does not let a pre-action fleet GET erase a just-queued single-start marker', async () => {
    const { pending, getFleet } = deferredFleet();
    const startClient: AutofixPrStartClient = {
      startWatch: vi.fn().mockResolvedValue({ ok: true, queued: true }),
      getFleet,
      pauseFleet: vi.fn(),
      resumeFleet: vi.fn(),
    };
    const hook = mountHook(baseOptions(startClient));
    await act(async () => {
      pending[0]!(emptySnapshot);
    });
    await flush();

    act(() => {
      void hook.current.reloadFleet();
    });
    expect(getFleet).toHaveBeenCalledTimes(2);

    const key = 'github.com/acme/widgets#901';
    await act(async () => {
      await hook.current.startWatchNonPreemptive({
        prNumber: 901,
        prUrl: 'https://github.com/acme/widgets/pull/901',
        sessionId: 's-901',
        workspaceCwd: '/repo',
        fallbackPrompt: '/autofix-pr 901',
      });
    });
    expect(getFleet).toHaveBeenCalledTimes(3);
    expect(hook.current.queuedPrKeys.has(key)).toBe(true);

    await act(async () => {
      pending[1]!(emptySnapshot);
    });
    await flush();
    expect(hook.current.queuedPrKeys.has(key)).toBe(true);

    await act(async () => {
      pending[2]!({
        supported: true,
        snapshot: {
          paused: false,
          running: 0,
          maxConcurrent: 4,
          queued: 1,
          items: [{ prKey: key, prNumber: 901, state: 'queued' }],
        },
      });
    });
    await flush();
    expect(hook.current.snapshot?.queued).toBe(1);
    expect(hook.current.queuedPrKeys.has(key)).toBe(true);
  });

  it('does not let a pre-action fleet GET erase a just-queued batch marker', async () => {
    const { pending, getFleet } = deferredFleet();
    const startClient: AutofixPrStartClient = {
      startWatch: vi.fn().mockResolvedValue({ ok: true, queued: true }),
      getFleet,
      pauseFleet: vi.fn(),
      resumeFleet: vi.fn(),
    };
    const hook = mountHook(baseOptions(startClient));
    await act(async () => {
      pending[0]!(emptySnapshot);
    });
    await flush();

    act(() => {
      void hook.current.reloadFleet();
    });
    expect(getFleet).toHaveBeenCalledTimes(2);

    const key = 'github.com/acme/widgets#902';
    let summary!: Awaited<
      ReturnType<AutofixPrFleetContextValue['startBatchWatch']>
    >;
    await act(async () => {
      summary = await hook.current.startBatchWatch([
        {
          prNumber: 902,
          prUrl: 'https://github.com/acme/widgets/pull/902',
          sessionId: 's-902',
          workspaceCwd: '/repo',
          fallbackPrompt: '/autofix-pr 902',
        },
      ]);
    });
    expect(summary.queued).toBe(1);
    expect(getFleet).toHaveBeenCalledTimes(3);
    expect(hook.current.queuedPrKeys.has(key)).toBe(true);
    expect(hook.current.lastNotice).toEqual({
      kind: 'batch_started',
      started: 1,
      queued: 1,
    });

    await act(async () => {
      pending[1]!(emptySnapshot);
    });
    await flush();
    expect(hook.current.queuedPrKeys.has(key)).toBe(true);
    expect(hook.current.snapshot?.queued).toBe(0);

    await act(async () => {
      pending[2]!({
        supported: true,
        snapshot: {
          paused: false,
          running: 0,
          maxConcurrent: 4,
          queued: 1,
          items: [{ prKey: key, prNumber: 902, state: 'queued' }],
        },
      });
    });
    await flush();
    expect(hook.current.snapshot?.queued).toBe(1);
    expect(hook.current.queuedPrKeys.has(key)).toBe(true);
  });

  it('re-probes on explicit reload and visibility change while a probe never settles', async () => {
    const { pending, getFleet } = deferredFleet();
    const startClient: AutofixPrStartClient = {
      startWatch: vi.fn().mockResolvedValue({ ok: true, queued: false }),
      getFleet,
      pauseFleet: vi.fn(),
      resumeFleet: vi.fn(),
    };
    const hook = mountHook(baseOptions(startClient));
    expect(getFleet).toHaveBeenCalledTimes(1);

    act(() => {
      void hook.current.reloadFleet();
    });
    expect(getFleet).toHaveBeenCalledTimes(2);

    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(getFleet).toHaveBeenCalledTimes(3);

    await act(async () => {
      pending[2]!(emptySnapshot);
    });
    await flush();
    expect(hook.current.fleetApiAvailable).toBe(true);
  });
});
