/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type {
  DaemonChannelWorkerGroupSnapshot,
  DaemonStatusReport,
  DaemonStatusReportSession,
} from '@qwen-code/sdk/daemon';
import { makeDaemonStatusReport } from '../daemon-status-test-fixtures';
import {
  releaseDiagnosticsSession,
  ReleaseRunningSessionError,
} from './daemon-ops-actions';
import {
  ACTIVE_LONG_HELD_MS,
  IDLE_LONG_HELD_MS,
  classifyDiagnosticsSession,
  computeDiagnosticsSessionCounts,
  isChannelWorkerUnhealthy,
  matchesDiagnosticsSessionFilter,
  resolveRecoverableChannelIssue,
  resolveRestartTargetChannels,
  resolveWorkerRecoveryTarget,
} from './daemon-ops-model';

const NOW = Date.parse('2026-12-14T12:00:00.000Z');

function makeSession(
  overrides: Partial<DaemonStatusReportSession> = {},
): DaemonStatusReportSession {
  return {
    sessionId: 'sess-1',
    workspaceCwd: '/work/primary',
    createdAt: new Date(NOW - 10 * 60_000).toISOString(),
    displayName: 'Task 1',
    clientCount: 1,
    subscriberCount: 1,
    attachCount: 1,
    pendingPromptCount: 0,
    pendingPermissionCount: 0,
    hasActivePrompt: false,
    lastEventId: 10,
    lastSeenAt: NOW - 5 * 60_000,
    ...overrides,
  };
}

function makeWorker(
  overrides: Partial<DaemonChannelWorkerGroupSnapshot> = {},
): DaemonChannelWorkerGroupSnapshot {
  return {
    workspaceId: 'ws-1',
    workspaceCwd: '/work/primary',
    primary: true,
    enabled: true,
    state: 'running',
    channels: ['github'],
    requestedChannels: ['github'],
    ...overrides,
  };
}

describe('daemon-ops-model: diagnostics sessions', () => {
  it('rejects release of a background-only session at the action boundary', async () => {
    const closeSession = vi.fn();
    await expect(
      releaseDiagnosticsSession(
        { closeSession },
        makeSession({ hasRunningBackgroundTasks: true }),
      ),
    ).rejects.toBeInstanceOf(ReleaseRunningSessionError);
    expect(closeSession).not.toHaveBeenCalled();
  });

  it('flags evictions, prompt backlog, long-held sessions, and pending permissions accurately', () => {
    const evictedQueued = classifyDiagnosticsSession(
      makeSession({
        sessionId: 's-evicted',
        hasActivePrompt: true,
        pendingPromptCount: 3,
        pendingPermissionCount: 2,
        eventRingEvictedEvents: 42,
        createdAt: new Date(NOW - ACTIVE_LONG_HELD_MS - 60_000).toISOString(),
      }),
      NOW,
    );
    expect(evictedQueued.isRunning).toBe(true);
    expect(evictedQueued.hasEvictions).toBe(true);
    expect(evictedQueued.hasHighQueue).toBe(true);
    expect(evictedQueued.isLongHeld).toBe(true);
    expect(evictedQueued.canCancel).toBe(true);
    expect(evictedQueued.canRelease).toBe(false);
    expect(evictedQueued.riskFlags.map((f) => f.kind)).toEqual([
      'evicted',
      'queued',
      'long_held',
      'pending_permissions',
    ]);

    const idleLongHeld = classifyDiagnosticsSession(
      makeSession({
        sessionId: 's-idle',
        lastSeenAt: NOW - IDLE_LONG_HELD_MS - 1_000,
      }),
      NOW,
      'other-session',
    );
    expect(idleLongHeld.isRunning).toBe(false);
    expect(idleLongHeld.isLongHeld).toBe(true);
    expect(idleLongHeld.canCancel).toBe(false);
    expect(idleLongHeld.canRelease).toBe(true);

    const currentIdle = classifyDiagnosticsSession(
      makeSession({ sessionId: 's-current' }),
      NOW,
      's-current',
    );
    expect(currentIdle.isCurrent).toBe(true);
    expect(currentIdle.canRelease).toBe(false);

    const background = classifyDiagnosticsSession(
      makeSession({ hasRunningBackgroundTasks: true }),
      NOW,
    );
    expect(matchesDiagnosticsSessionFilter(background, 'background')).toBe(
      true,
    );
    expect(background.canCancel).toBe(false);
    expect(background.canRelease).toBe(false);

    const counts = computeDiagnosticsSessionCounts([
      evictedQueued,
      idleLongHeld,
      currentIdle,
      background,
    ]);
    expect(counts).toEqual({
      all: 4,
      running: 1,
      background: 1,
      evicted: 1,
      releasable: 1,
      pending_permissions: 1,
    });
    expect(matchesDiagnosticsSessionFilter(evictedQueued, 'evicted')).toBe(
      true,
    );
    expect(matchesDiagnosticsSessionFilter(idleLongHeld, 'releasable')).toBe(
      true,
    );
    expect(matchesDiagnosticsSessionFilter(currentIdle, 'releasable')).toBe(
      false,
    );
    expect(
      matchesDiagnosticsSessionFilter(evictedQueued, 'pending_permissions'),
    ).toBe(true);
    expect(
      matchesDiagnosticsSessionFilter(idleLongHeld, 'pending_permissions'),
    ).toBe(false);
  });
});

describe('daemon-ops-model: channel recovery resolution', () => {
  it('resolves channel_restore_failed workspace and channel names including truncated suffix', () => {
    const report = makeDaemonStatusReport() as DaemonStatusReport;
    const target = resolveRecoverableChannelIssue(
      {
        code: 'channel_restore_failed',
        severity: 'warning',
        message:
          'serve.channels for workspace /work/secondary were not restored: telegram (connect ECONNREFUSED 127.0.0.1:443; retried 3 times); github (403 rate limit); and 2 more.',
      },
      report,
    );
    expect(target).toEqual({
      key: 'issue:channel_restore_failed:/work/secondary',
      workspaceCwd: '/work/secondary',
      channelNames: ['telegram', 'github'],
      issueCode: 'channel_restore_failed',
    });
  });

  it('drops the all selection sentinel from worker restart targets', () => {
    expect(
      resolveRestartTargetChannels(
        makeWorker({
          state: 'failed',
          channels: ['all'],
          requestedChannels: ['all'],
        }),
      ),
    ).toEqual([]);
    expect(
      resolveWorkerRecoveryTarget(
        makeWorker({
          state: 'failed',
          channels: ['all'],
          requestedChannels: ['all'],
        }),
      ),
    ).toEqual({
      key: 'worker:/work/primary',
      workspaceCwd: '/work/primary',
      channelNames: [],
    });
  });

  it('matches longest workspace prefix in multi-workspace channel_worker_exited and channel_worker_partial_connect', () => {
    const workers = [
      makeWorker({
        workspaceId: 'primary',
        workspaceCwd: '/work/app',
        primary: true,
        state: 'running',
        channels: ['slack'],
        requestedChannels: ['slack'],
      }),
      makeWorker({
        workspaceId: 'secondary',
        workspaceCwd: '/work/app-2',
        primary: false,
        state: 'exited',
        channels: [],
        requestedChannels: ['github', 'dingtalk'],
      }),
    ];
    const report = makeDaemonStatusReport({
      runtime: {
        ...makeDaemonStatusReport().runtime,
        channelWorkers: workers,
      },
    }) as DaemonStatusReport;

    const exitedTarget = resolveRecoverableChannelIssue(
      {
        code: 'channel_worker_exited',
        severity: 'error',
        section: 'runtime.channelWorkers',
        message: 'Channel worker for workspace /work/app-2 is exited (code=1).',
      },
      report,
    );
    expect(exitedTarget).toEqual({
      key: 'issue:channel_worker_exited:/work/app-2',
      workspaceCwd: '/work/app-2',
      channelNames: ['github', 'dingtalk'],
      issueCode: 'channel_worker_exited',
    });

    const partialTarget = resolveRecoverableChannelIssue(
      {
        code: 'channel_worker_partial_connect',
        severity: 'warning',
        section: 'runtime.channelWorkers',
        message:
          'Channel worker for workspace /work/app-2 connected 1/2 channel(s). Failed: dingtalk.',
      },
      report,
    );
    expect(partialTarget).toEqual({
      key: 'issue:channel_worker_partial_connect:/work/app-2',
      workspaceCwd: '/work/app-2',
      channelNames: ['dingtalk'],
      issueCode: 'channel_worker_partial_connect',
    });
  });

  it('never falls back to primary when a multi-workspace issue cannot be mapped to a workspace', () => {
    const report = makeDaemonStatusReport({
      runtime: {
        ...makeDaemonStatusReport().runtime,
        channelWorkers: [
          makeWorker({
            workspaceId: 'w1',
            workspaceCwd: '/work/one',
            primary: true,
          }),
          makeWorker({
            workspaceId: 'w2',
            workspaceCwd: '/work/two',
            primary: false,
          }),
        ],
      },
    }) as DaemonStatusReport;

    expect(
      resolveRecoverableChannelIssue(
        {
          code: 'channel_worker_exited',
          severity: 'error',
          section: 'runtime.channelWorkers',
          message: 'Channel worker for workspace /work/unknown is exited.',
        },
        report,
      ),
    ).toBeNull();

    expect(
      resolveRecoverableChannelIssue(
        {
          code: 'pending_permissions',
          severity: 'warning',
          message: '1 pending permission',
        },
        report,
      ),
    ).toBeNull();
  });

  it('resolves single-workspace channel issues using daemon.workspaceCwd and prioritizes missing channels on partial connect', () => {
    const base = makeDaemonStatusReport();
    const report = makeDaemonStatusReport({
      daemon: { ...base.daemon, workspaceCwd: '/work/solo' },
      runtime: {
        ...base.runtime,
        channelWorker: {
          enabled: true,
          state: 'running',
          channels: ['slack'],
          requestedChannels: ['slack', 'github'],
        },
      },
    }) as DaemonStatusReport;

    expect(resolveRestartTargetChannels(report.runtime.channelWorker)).toEqual([
      'github',
    ]);
    expect(isChannelWorkerUnhealthy(report.runtime.channelWorker)).toBe(true);

    const target = resolveRecoverableChannelIssue(
      {
        code: 'channel_worker_partial_connect',
        severity: 'warning',
        section: 'runtime.channelWorker',
        message: 'Channel worker connected 1/2 channel(s). Failed: github.',
      },
      report,
    );
    expect(target).toEqual({
      key: 'issue:channel_worker_partial_connect:/work/solo',
      workspaceCwd: '/work/solo',
      channelNames: ['github'],
      issueCode: 'channel_worker_partial_connect',
    });

    const workerTarget = resolveWorkerRecoveryTarget(
      makeWorker({
        workspaceCwd: '/work/solo',
        state: 'failed',
        channels: [],
        requestedChannels: ['github'],
      }),
    );
    expect(workerTarget).toEqual({
      key: 'worker:/work/solo',
      workspaceCwd: '/work/solo',
      channelNames: ['github'],
    });
  });
});
