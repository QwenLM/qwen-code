// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { DaemonAutofixCiStatus } from '@qwen-code/sdk/daemon';
import {
  CI_GUARD_ALERT_REFRESH_MS,
  mapCiGuardStatusToAlert,
  useCiGuardInboxAlerts,
} from './use-ci-guard-inbox-alerts';
import {
  makeCiGuardConfig,
  makeCiGuardStatus,
} from './test-utils/ciGuardFixtures';
const BASE_CONFIG = makeCiGuardConfig({ enabled: true });
const makeStatus = (over: Partial<DaemonAutofixCiStatus> = {}) =>
  makeCiGuardStatus({ config: BASE_CONFIG, ...over });
describe('mapCiGuardStatusToAlert', () => {
  it('returns null for unavailable/disabled/healthy states and emits p0/p1 alerts', () => {
    const off = makeCiGuardConfig();
    for (const status of [
      { available: false, config: BASE_CONFIG },
      { available: true, branch: 'main', config: BASE_CONFIG, openFixPrs: [] },
      { available: true, branch: 'main', health: 'failing', config: off },
    ] as DaemonAutofixCiStatus[]) {
      expect(mapCiGuardStatusToAlert('/repo', status)).toBeNull();
    }
    const base = {
      owner: 'acme',
      repo: 'app',
      branch: 'main',
      health: 'failing' as const,
    };
    const runUrl = 'https://github.com/acme/app/actions/runs/10';
    expect(
      mapCiGuardStatusToAlert(
        '/repo/app',
        makeStatus({
          ...base,
          lastProbe: {
            reason: 'Unit tests failed',
            failure: { sig12: 'deadbeef1234', runUrl },
          } as never,
        }),
      ),
    ).toMatchObject({
      workspaceCwd: '/repo/app',
      repoLabel: 'acme/app',
      branch: 'main',
      sig12: 'deadbeef1234',
      severity: 'p0',
      runUrl,
    });
    const prUrl = 'https://github.com/acme/app/pull/77';
    expect(
      mapCiGuardStatusToAlert(
        '/repo/app',
        makeStatus({
          ...base,
          openFixPrs: [{ number: 77, url: prUrl } as never],
        }),
      ),
    ).toMatchObject({ severity: 'p1', prNumber: 77, prUrl });
  });
});

describe('useCiGuardInboxAlerts', () => {
  it('refreshes primary and encoded routes with bearer auth, filtering failures and aborting on unmount', async () => {
    vi.useFakeTimers();
    const restFetch = vi.fn(async (url: string) =>
      url.endsWith('/prefix/autofix-ci/status')
        ? ({
            ok: true,
            json: async () =>
              makeStatus({
                owner: 'acme',
                repo: 'app',
                branch: 'main',
                health: 'failing',
              }),
          } as Response)
        : ({ ok: false, json: async () => null } as Response),
    );
    const tick = (ms = 0, fn?: () => void) =>
      act(async () => {
        fn?.();
        await vi.advanceTimersByTimeAsync(ms);
      });
    const { result, unmount } = renderHook(() =>
      useCiGuardInboxAlerts({
        enabled: true,
        baseUrl: 'http://daemon/prefix/',
        token: 'secret',
        targets: [{ cwd: '/repo/alpha' }, { id: 'ws/b', cwd: '/repo/beta' }],
        restFetch: restFetch as unknown as typeof globalThis.fetch,
      }),
    );
    let visibility: DocumentVisibilityState = 'visible';
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibility,
    });
    await tick();
    expect(restFetch.mock.calls.map(([url]) => url)).toEqual([
      'http://daemon/prefix/autofix-ci/status',
      'http://daemon/prefix/workspaces/ws%2Fb/autofix-ci/status',
    ]);
    expect(restFetch.mock.calls[0]?.[1]).toMatchObject({
      headers: { Authorization: 'Bearer secret' },
    });
    expect(result.current.alerts.map((a) => a.workspaceCwd)).toEqual([
      '/repo/alpha',
    ]);
    expect(result.current.loadedCwds).toEqual(['/repo/alpha']);
    await tick(CI_GUARD_ALERT_REFRESH_MS);
    expect(restFetch).toHaveBeenCalledTimes(4);
    visibility = 'hidden';
    await tick(CI_GUARD_ALERT_REFRESH_MS);
    expect(restFetch).toHaveBeenCalledTimes(4);
    visibility = 'visible';
    await tick(0, () => document.dispatchEvent(new Event('visibilitychange')));
    await tick(0, () => window.dispatchEvent(new Event('focus')));
    expect(restFetch).toHaveBeenCalledTimes(8);
    let signal: AbortSignal | undefined;
    restFetch.mockImplementationOnce(((_url: string, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      return new Promise<Response>(() => {});
    }) as never);
    await tick(0, () => window.dispatchEvent(new Event('focus')));
    unmount();
    expect(signal?.aborted).toBe(true);
    await tick(CI_GUARD_ALERT_REFRESH_MS);
    expect(restFetch).toHaveBeenCalledTimes(10);
    vi.useRealTimers();
  });
});
