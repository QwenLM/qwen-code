// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonAutofixCiStatus } from '@qwen-code/sdk/daemon';
import {
  CI_GUARD_ALERT_REFRESH_MS,
  mapCiGuardStatusToAlert,
  useCiGuardInboxAlerts,
} from './use-ci-guard-inbox-alerts';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const BASE_CONFIG: DaemonAutofixCiStatus['config'] = {
  enabled: true,
  branch: '',
  workflows: [],
  ignoreWorkflows: [],
  pollIntervalMinutes: 10,
  mode: 'draft_pr',
  fixStrategy: 'fix_or_revert',
  maxOpenFixPrs: 1,
  maxChangedFiles: 10,
  maxNetLines: 300,
  protectedPaths: ['.github/workflows/**'],
  autoRerunInfra: true,
  infraFailurePatterns: [],
  pushRemote: 'auto',
  closeStaleDraftOnGreen: true,
};

describe('mapCiGuardStatusToAlert', () => {
  it('returns null when repo is unavailable or healthy with no open fix PR', () => {
    expect(
      mapCiGuardStatusToAlert('/repo', {
        v: 1,
        available: false,
        reason: 'not-a-repository',
        health: 'unknown',
        config: BASE_CONFIG,
        lastProbe: null,
        openFixPrs: [],
        recentAttempts: [],
      }),
    ).toBeNull();

    expect(
      mapCiGuardStatusToAlert('/repo', {
        v: 1,
        available: true,
        owner: 'acme',
        repo: 'demo',
        branch: 'main',
        health: 'healthy',
        config: BASE_CONFIG,
        lastProbe: null,
        openFixPrs: [],
        recentAttempts: [],
      }),
    ).toBeNull();
  });

  it('emits p0 when main is failing without an open fix PR and p1 once a Draft PR exists', () => {
    const failing = mapCiGuardStatusToAlert('/repo/app', {
      v: 1,
      available: true,
      owner: 'acme',
      repo: 'app',
      branch: 'main',
      health: 'failing',
      config: BASE_CONFIG,
      lastProbe: {
        action: 'fix',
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
      },
      openFixPrs: [],
      recentAttempts: [],
    });
    expect(failing).toMatchObject({
      workspaceCwd: '/repo/app',
      repoLabel: 'acme/app',
      branch: 'main',
      sig12: 'deadbeef1234',
      severity: 'p0',
      runUrl: 'https://github.com/acme/app/actions/runs/10',
    });

    const withDraftPr = mapCiGuardStatusToAlert('/repo/app', {
      v: 1,
      available: true,
      owner: 'acme',
      repo: 'app',
      branch: 'main',
      health: 'failing',
      config: BASE_CONFIG,
      lastProbe: null,
      openFixPrs: [
        {
          number: 77,
          url: 'https://github.com/acme/app/pull/77',
          headRefName: 'autofix-ci/main-deadbeef-abc1234',
          sig12: 'deadbeef1234',
          runId: 10,
          baseSha: 'abc123',
          createdAt: '2026-12-19T06:05:00Z',
          strategy: 'fix',
        },
      ],
      recentAttempts: [],
    });
    expect(withDraftPr).toMatchObject({
      severity: 'p1',
      prNumber: 77,
      prUrl: 'https://github.com/acme/app/pull/77',
    });
  });
});

function failingStatus(owner = 'acme', repo = 'app'): DaemonAutofixCiStatus {
  return {
    v: 1,
    available: true,
    owner,
    repo,
    branch: 'main',
    health: 'failing',
    config: BASE_CONFIG,
    lastProbe: {
      action: 'fix',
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
    },
    openFixPrs: [],
    recentAttempts: [],
  };
}

describe('useCiGuardInboxAlerts', () => {
  it('routes to the workspace-qualified endpoint with auth, tolerates per-target failures, and refreshes on focus', async () => {
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/workspaces/ws-1/')) {
        return new Response(JSON.stringify(failingStatus()), { status: 200 });
      }
      return new Response('nope', { status: 500 });
    });
    const fetcher = mockFetch as unknown as typeof fetch;

    const { result, unmount } = renderHook(() =>
      useCiGuardInboxAlerts({
        enabled: true,
        baseUrl: 'http://daemon/prefix/',
        token: 'secret-token',
        targets: [
          { id: 'ws-1', cwd: '/repo/app' },
          { id: undefined, cwd: '/repo/primary' },
        ],
        restFetch: fetcher,
      }),
    );

    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.alerts).toHaveLength(1);
    expect(result.current.alerts[0]?.workspaceCwd).toBe('/repo/app');
    expect(mockFetch.mock.calls.map((call) => String(call[0]))).toEqual([
      'http://daemon/prefix/workspaces/ws-1/autofix-ci/status',
      'http://daemon/prefix/autofix-ci/status',
    ]);
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>)['Authorization']).toBe(
      'Bearer secret-token',
    );

    const callsBeforeFocus = mockFetch.mock.calls.length;
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() =>
      expect(mockFetch.mock.calls.length).toBeGreaterThan(callsBeforeFocus),
    );

    unmount();
  });

  it('polls on the refresh interval and clears state when disabled', async () => {
    vi.useFakeTimers();
    const mockFetch = vi.fn(
      async () =>
        new Response(JSON.stringify(failingStatus()), { status: 200 }),
    );
    const fetcher = mockFetch as unknown as typeof fetch;
    const { result, rerender } = renderHook(
      (props: { enabled: boolean }) =>
        useCiGuardInboxAlerts({
          enabled: props.enabled,
          targets: [{ cwd: '/repo/app' }],
          restFetch: fetcher,
        }),
      { initialProps: { enabled: true } },
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.loaded).toBe(true);
    const initialCalls = mockFetch.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CI_GUARD_ALERT_REFRESH_MS);
    });
    expect(mockFetch.mock.calls.length).toBeGreaterThan(initialCalls);

    // A transient failed poll keeps the last known alert for that workspace.
    mockFetch.mockRejectedValueOnce(new Error('offline'));
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.alerts).toHaveLength(1);

    rerender({ enabled: false });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.alerts).toEqual([]);
  });
});
