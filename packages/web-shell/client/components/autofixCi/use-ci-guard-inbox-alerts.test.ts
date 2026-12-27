// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { act, cleanup, renderHook } from '@testing-library/react';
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
  it('returns null for unavailable/disabled/healthy states and emits p0/p1 alerts on failures', () => {
    for (const status of [
      makeStatus({
        available: false,
        reason: 'not-a-repository',
        health: 'unknown',
      }),
      makeStatus({ owner: 'acme', repo: 'demo', branch: 'main' }),
      makeStatus({
        owner: 'acme',
        repo: 'demo',
        branch: 'main',
        health: 'failing',
        config: { ...BASE_CONFIG, enabled: false },
      }),
    ]) {
      expect(mapCiGuardStatusToAlert('/repo', status)).toBeNull();
    }
    const base = {
      owner: 'acme',
      repo: 'app',
      branch: 'main',
      health: 'failing' as const,
    };
    const probeFailure = {
      action: 'fix' as const,
      actionable: true,
      branch: 'main',
      tipSha: 'abc123',
      lastGreenSha: 'def456',
      checkedAt: '2026-12-19T06:00:00Z',
      reason: 'Unit tests failed',
      failure: {
        runId: 10,
        runAttempt: 1,
        runUrl: 'https://github.com/acme/app/actions/runs/10',
        workflowName: 'CI',
        headSha: 'abc123',
        signatureKey: 'ci::unit::test:foo',
        sig12: 'deadbeef1234',
        allInfra: false,
        failedJobs: [],
      },
    };
    expect(
      mapCiGuardStatusToAlert(
        '/repo/app',
        makeStatus({ ...base, lastProbe: probeFailure }),
      ),
    ).toMatchObject({
      workspaceCwd: '/repo/app',
      repoLabel: 'acme/app',
      branch: 'main',
      sig12: 'deadbeef1234',
      severity: 'p0',
      runUrl: 'https://github.com/acme/app/actions/runs/10',
    });
    const openPr = {
      number: 77,
      url: 'https://github.com/acme/app/pull/77',
      headRefName: 'autofix-ci/main-deadbeef-abc1234',
      sig12: 'deadbeef1234',
      runId: 10,
      baseSha: 'abc123',
      createdAt: '2026-12-19T06:05:00Z',
      strategy: 'fix' as const,
    };
    expect(
      mapCiGuardStatusToAlert(
        '/repo/app',
        makeStatus({ ...base, openFixPrs: [openPr] }),
      ),
    ).toMatchObject({
      severity: 'p1',
      prNumber: 77,
      prUrl: 'https://github.com/acme/app/pull/77',
    });
  });
});

describe('useCiGuardInboxAlerts', () => {
  it('refreshes on cadence, skips hidden ticks, and reloads on visibility and focus', async () => {
    vi.useFakeTimers();
    const bad = { branch: 'main', health: 'failing', config: BASE_CONFIG };
    const status = makeStatus(bad);
    const restFetch = vi.fn(() =>
      Promise.resolve({ ok: true, json: async () => status } as Response),
    ) as unknown as typeof globalThis.fetch;
    const targets = [{ id: 'ws-1', cwd: '/repo/alpha' }];
    const { result, unmount } = renderHook(() =>
      useCiGuardInboxAlerts({ enabled: true, targets, restFetch }),
    );
    const tick = (ms = 0, fn?: () => void) =>
      act(async () => {
        fn?.();
        await vi.advanceTimersByTimeAsync(ms);
      });
    let visibility: DocumentVisibilityState = 'visible';
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibility,
    });
    await tick();
    expect(restFetch).toHaveBeenCalledTimes(1);
    expect(result.current.alerts).toHaveLength(1);
    await tick(CI_GUARD_ALERT_REFRESH_MS);
    expect(restFetch).toHaveBeenCalledTimes(2);
    restFetch.mockRejectedValueOnce(new Error('down'));
    await tick(CI_GUARD_ALERT_REFRESH_MS);
    expect(result.current.alerts).toHaveLength(1);
    visibility = 'hidden';
    await tick(CI_GUARD_ALERT_REFRESH_MS);
    expect(restFetch).toHaveBeenCalledTimes(3);
    visibility = 'visible';
    await tick(0, () => document.dispatchEvent(new Event('visibilitychange')));
    expect(restFetch).toHaveBeenCalledTimes(4);
    await tick(0, () => window.dispatchEvent(new Event('focus')));
    expect(restFetch).toHaveBeenCalledTimes(5);
    unmount();
    await tick(CI_GUARD_ALERT_REFRESH_MS);
    await tick(0, () => window.dispatchEvent(new Event('focus')));
    expect(restFetch).toHaveBeenCalledTimes(5);
    cleanup();
    vi.useRealTimers();
  });
});
