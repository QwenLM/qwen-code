/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  DaemonSessionSubSessionTaskStatus,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  buildSubSessionFleetEntries,
  classifySubSessionBucket,
  filterSubSessionFleet,
  fleetStatusNotes,
  subSessionSummaryKey,
  summarizeSubSessionFleet,
} from './sub-session-fleet-model';

function makeTask(
  id: string,
  overrides: Partial<DaemonSessionSubSessionTaskStatus> = {},
): DaemonSessionSubSessionTaskStatus {
  return {
    kind: 'session',
    id,
    sessionId: `sess-${id}`,
    workspaceCwd: '/work/qwen-code',
    label: `Worker ${id}`,
    status: 'running',
    startTime: 1000,
    runtimeMs: 500,
    byPerson: false,
    ...overrides,
  };
}

describe('sub-session-fleet-model', () => {
  it('labels Managed launches without offering local cancellation', () => {
    const named = makeTask('managed-docs', {
      managedWorkspaceDisplayName: 'Docs',
      workspaceCwd: 'managed:w1',
      managedWorkspaceId: 'w1',
    });
    const task = makeTask('managed', {
      workspaceCwd: 'managed:w1',
      managedWorkspaceId: 'w1',
    });
    expect(buildSubSessionFleetEntries([named, task])).toMatchObject([
      { location: 'Docs · managed:w1', canCancel: false },
      { location: 'managed:w1', canCancel: false },
    ]);
  });

  it('classifies waiting only while running and ignores stale waiting flags on settled tasks', () => {
    expect(
      classifySubSessionBucket({ status: 'running', waitingForInput: true }),
    ).toBe('waiting');
    expect(
      classifySubSessionBucket({ status: 'running', waitingForInput: false }),
    ).toBe('running');
    expect(
      classifySubSessionBucket({ status: 'completed', waitingForInput: true }),
    ).toBe('completed');
    expect(
      classifySubSessionBucket({ status: 'failed', waitingForInput: true }),
    ).toBe('failed');
  });

  it('keeps a lone new issue visible and gives input priority over tracking loss', () => {
    const interrupted = buildSubSessionFleetEntries([
      makeTask('i', { status: 'interrupted' }),
    ]);
    expect(summarizeSubSessionFleet(interrupted)).toMatchObject({
      failed: 0,
      interrupted: 1,
      shouldShowFleetChip: true,
    });
    expect(
      classifySubSessionBucket({
        status: 'running',
        waitingForInput: true,
        lostContact: true,
      }),
    ).toBe('waiting');
    expect(
      classifySubSessionBucket({
        status: 'running',
        waitingForInput: false,
        lostContact: true,
      }),
    ).toBe('running');
    expect(
      classifySubSessionBucket({
        status: 'failed',
        lostContact: true,
      }),
    ).toBe('unknown');
    const reconnectingOnly = summarizeSubSessionFleet(
      buildSubSessionFleetEntries([
        makeTask('reconnecting', {
          status: 'running',
          trackingStatus: 'lost-contact',
        }),
      ]),
    );
    expect(reconnectingOnly).toMatchObject({
      running: 1,
      reconnecting: 1,
      shouldShowFleetChip: true,
    });
    expect(fleetStatusNotes(reconnectingOnly, (key) => key)).toBe(
      'subSessionFleet.reconnecting 1',
    );
    expect(
      summarizeSubSessionFleet(
        buildSubSessionFleetEntries([
          makeTask('waiting-reconnecting', {
            status: 'running',
            waitingForInput: true,
            trackingStatus: 'lost-contact',
          }),
        ]),
      ),
    ).toMatchObject({ waiting: 1, reconnecting: 1, shouldShowFleetChip: true });
    expect(
      summarizeSubSessionFleet(
        buildSubSessionFleetEntries([
          makeTask('waiting', {
            status: 'running',
            waitingForInput: true,
          }),
        ]),
      ),
    ).toMatchObject({ waiting: 1, shouldShowFleetChip: false });
    const mixed = summarizeSubSessionFleet(
      buildSubSessionFleetEntries([
        makeTask('i', { status: 'interrupted' }),
        makeTask('u', { status: 'failed', lostContact: true }),
      ]),
    );
    expect(mixed).toMatchObject({ interrupted: 1, unknown: 1, failed: 0 });
    expect(fleetStatusNotes(mixed, (key) => key)).toBe(
      'restartRecovery.interrupted 1 · subSessionFleet.unknown 1',
    );
  });

  it('orders waiting -> failed -> running -> completed -> cancelled while preserving intra-bucket order', () => {
    const tasks = [
      makeTask('done-1', { status: 'completed', endTime: 2000 }),
      makeTask('run-b', {
        status: 'running',
        workspaceCwd: '/work/other-repo',
      }),
      makeTask('run-a', { status: 'running' }),
      makeTask('fail-1', { status: 'failed', endTime: 1900 }),
      makeTask('wait-1', { status: 'running', waitingForInput: true }),
      makeTask('cancel-1', { status: 'cancelled', endTime: 1800 }),
    ];

    const catalogSummaries = new Map<string, DaemonSessionSummary>([
      [
        subSessionSummaryKey('sess-run-a', '/work/qwen-code'),
        {
          sessionId: 'sess-run-a',
          workspaceCwd: '/work/qwen-code',
          worktree: {
            path: '/work/qwen-code/.qwen/worktrees/wt-a',
            branch: 'feat/slice-a',
            slug: 'wt-a',
          },
          prs: [
            {
              number: 42,
              url: 'https://github.com/QwenLM/qwen-code/pull/42',
              state: 'open',
              activity: {
                observedAt: '2026-12-14T10:00:00.000Z',
                checks: 'failing',
                failingChecksTotal: 1,
              },
            },
          ],
        },
      ],
    ]);

    const entries = buildSubSessionFleetEntries(tasks, {
      baseWorkspaceCwd: '/work/qwen-code',
      catalogSummaries,
    });

    expect(entries.map((e) => e.task.id)).toEqual([
      'wait-1',
      'fail-1',
      'run-b',
      'run-a',
      'done-1',
      'cancel-1',
    ]);
    expect(entries.find((e) => e.task.id === 'run-a')?.gitBranch).toBe(
      'feat/slice-a',
    );
    expect(entries.find((e) => e.task.id === 'run-a')?.prSignal).toMatchObject({
      number: 42,
      severity: 'danger',
      hasFailingCi: true,
    });
    expect(entries.find((e) => e.task.id === 'run-b')?.location).toBe(
      'other-repo',
    );

    const summary = summarizeSubSessionFleet(entries);
    expect(summary).toEqual({
      total: 6,
      completed: 1,
      running: 2,
      waiting: 1,
      failed: 1,
      interrupted: 0,
      unknown: 0,
      cancelled: 1,
      inProgress: 3,
      attention: 2,
      reconnecting: 0,
      shouldShowFleetChip: true,
    });

    expect(
      filterSubSessionFleet(entries, 'waiting').map((e) => e.task.id),
    ).toEqual(['wait-1']);
    expect(
      filterSubSessionFleet(entries, 'failed').map((e) => e.task.id),
    ).toEqual(['fail-1']);
    expect(
      filterSubSessionFleet(entries, 'issues').map((e) => e.task.id),
    ).toEqual(['fail-1']);
  });

  it('includes failed, interrupted and unknown attempts under the Issues filter', () => {
    const entries = buildSubSessionFleetEntries([
      makeTask('done', { status: 'completed', endTime: 1200 }),
      makeTask('failed', { status: 'failed', endTime: 1200 }),
      makeTask('interrupted', { status: 'interrupted', endTime: 1200 }),
      makeTask('unknown', {
        status: 'failed',
        endTime: 1200,
        lostContact: true,
      }),
      makeTask('waiting', { status: 'running', waitingForInput: true }),
    ]);
    expect(
      new Set(filterSubSessionFleet(entries, 'issues').map((e) => e.task.id)),
    ).toEqual(new Set(['failed', 'interrupted', 'unknown']));
  });

  it('scopes summaries and activity evidence by workspace for duplicate session ids', () => {
    const start = Date.now() - 1000;
    const taskA = makeTask('a', {
      sessionId: 'shared',
      workspaceCwd: '/work/a',
      waitingForInput: true,
      startTime: start,
    });
    const taskB = makeTask('b', {
      sessionId: 'shared',
      workspaceCwd: '/work/b',
      waitingForInput: true,
      startTime: start,
    });
    const summary = (
      workspaceCwd: string,
      branch: string,
      prNumber: number,
      recencyAt: number,
      wait: Partial<DaemonSessionSummary>,
    ): DaemonSessionSummary => ({
      sessionId: 'shared',
      workspaceCwd,
      branch: { name: branch },
      prs: [
        {
          number: prNumber,
          url: `https://github.com/org/repo/pull/${prNumber}`,
          state: 'open',
        },
      ],
      recencyAt: new Date(recencyAt).toISOString(),
      ...wait,
    });
    const catalogSummaries = new Map<string, DaemonSessionSummary>([
      [
        subSessionSummaryKey('shared', '/work/a'),
        summary('/work/a', 'feat/a', 11, start + 100, {
          isWaitingForPermission: true,
        }),
      ],
      [
        subSessionSummaryKey('shared', '/work/b'),
        summary('/work/b', 'feat/b', 22, start + 200, {
          isWaitingForUserQuestion: true,
        }),
      ],
    ]);

    const entries = buildSubSessionFleetEntries([taskA, taskB], {
      catalogSummaries,
    });
    const entryA = entries.find((entry) => entry.task.id === 'a')!;
    const entryB = entries.find((entry) => entry.task.id === 'b')!;
    expect(entryA.gitBranch).toBe('feat/a');
    expect(entryA.prSignal?.number).toBe(11);
    expect(entryA.lastTurnAt).toBe(start + 100);
    expect(entryA.waitingForApproval).toBe(true);
    expect(entryA.waitingForAnswer).toBe(false);
    expect(entryB.gitBranch).toBe('feat/b');
    expect(entryB.prSignal?.number).toBe(22);
    expect(entryB.lastTurnAt).toBe(start + 200);
    expect(entryB.waitingForApproval).toBe(false);
    expect(entryB.waitingForAnswer).toBe(true);

    const mismatched = new Map<string, DaemonSessionSummary>([
      [
        subSessionSummaryKey('shared', '/work/a'),
        summary('/work/b', 'feat/wrong', 99, start + 100, {
          isWaitingForPermission: true,
        }),
      ],
    ]);
    const [wrong] = buildSubSessionFleetEntries([taskA], {
      catalogSummaries: mismatched,
    });
    expect(wrong.gitBranch).toBeUndefined();
    expect(wrong.prs).toBeUndefined();
    expect(wrong.prSignal).toBeUndefined();
    expect(wrong.lastTurnAt).toBeUndefined();
    expect(wrong.waitingForApproval).toBe(false);
    expect(wrong.waitingForAnswer).toBe(false);
  });

  it('keeps daemon recencyAt when it is ahead of the browser clock', () => {
    const start = Date.now() - 1000;
    const recencyAt = Date.now() + 10_000;
    const task = makeTask('skew', {
      sessionId: 'skew',
      waitingForInput: true,
      startTime: start,
    });
    const catalogSummaries = new Map<string, DaemonSessionSummary>([
      [
        subSessionSummaryKey('skew', '/work/qwen-code'),
        {
          sessionId: 'skew',
          workspaceCwd: '/work/qwen-code',
          recencyAt: new Date(recencyAt).toISOString(),
        },
      ],
    ]);
    const [entry] = buildSubSessionFleetEntries([task], {
      catalogSummaries,
    });
    expect(entry.lastTurnAt).toBe(recencyAt);
  });

  it('uses the base workspace for local tasks without an explicit workspaceCwd', () => {
    const start = Date.now() - 1000;
    const task = makeTask('fallback', {
      sessionId: 'fallback-session',
      workspaceCwd: '',
      waitingForInput: true,
      startTime: start,
    });
    const catalogSummaries = new Map<string, DaemonSessionSummary>([
      [
        subSessionSummaryKey('fallback-session', '/work/qwen-code'),
        {
          sessionId: 'fallback-session',
          workspaceCwd: '/work/qwen-code',
          branch: { name: 'feat/fallback' },
          recencyAt: new Date(start + 100).toISOString(),
          isWaitingForPermission: true,
        },
      ],
    ]);
    const [entry] = buildSubSessionFleetEntries([task], {
      baseWorkspaceCwd: '/work/qwen-code',
      catalogSummaries,
    });
    expect(entry.gitBranch).toBe('feat/fallback');
    expect(entry.lastTurnAt).toBe(start + 100);
    expect(entry.waitingForApproval).toBe(true);
  });

  it('disables inline cancel for a running Managed launch and names its workspace', () => {
    const managed = makeTask('managed-1', {
      status: 'running',
      managedWorkspaceId: 'w1',
      managedWorkspaceDisplayName: 'Editorial',
      workspaceCwd: 'managed:w1',
    });
    const entries = buildSubSessionFleetEntries([managed], {
      baseWorkspaceCwd: '/work/qwen-code',
    });
    const entry = entries.find((e) => e.task.id === 'managed-1');
    expect(entry?.canCancel).toBe(false);
    expect(entry?.location).toBe('Editorial · managed:w1');
  });

  it('disables inline cancel for remote daemonLink launches and omits banner when all settled or < 2', () => {
    const remoteRunning = makeTask('remote-1', {
      daemonLink: 'devbox-1',
      status: 'running',
    });
    const localDone = makeTask('done-1', { status: 'completed' });
    const entries = buildSubSessionFleetEntries([remoteRunning, localDone], {
      baseWorkspaceCwd: '/work/qwen-code',
    });
    expect(entries.find((e) => e.task.id === 'remote-1')?.canCancel).toBe(
      false,
    );
    expect(entries.find((e) => e.task.id === 'remote-1')?.location).toBe(
      'devbox-1',
    );

    const allDone = buildSubSessionFleetEntries([
      makeTask('d1', { status: 'completed' }),
      makeTask('d2', { status: 'completed' }),
    ]);
    expect(summarizeSubSessionFleet(allDone).shouldShowFleetChip).toBe(false);

    const singleRunning = buildSubSessionFleetEntries([
      makeTask('r1', { status: 'running' }),
    ]);
    expect(summarizeSubSessionFleet(singleRunning).shouldShowFleetChip).toBe(
      false,
    );
  });

  it('collapses repeated dispatches per target sub-session so recovery supersedes earlier failures', () => {
    const tasks = [
      makeTask('s6-init', {
        sessionId: '0a8ba4af-1111',
        label: 'Inbox x Watch S6',
        status: 'completed',
        startTime: 1000,
        endTime: 3000,
      }),
      makeTask('0a8ba4af-1111:p1', {
        sessionId: '0a8ba4af-1111',
        label: '0a8ba4af',
        status: 'failed',
        startTime: 1100,
        endTime: 2900,
      }),
      makeTask('0a8ba4af-1111:p2', {
        sessionId: '0a8ba4af-1111',
        label: '0a8ba4af',
        status: 'completed',
        startTime: 3100,
        endTime: 4000,
      }),
      makeTask('s8-init', {
        sessionId: 'f1861688-2222',
        label: 'Inbox x Watch S8',
        status: 'completed',
        startTime: 1000,
        endTime: 5000,
      }),
      makeTask('f1861688-2222:p1', {
        sessionId: 'f1861688-2222',
        label: 'f1861688',
        status: 'failed',
        startTime: 1200,
        endTime: 3000,
      }),
      makeTask('f1861688-2222:p2', {
        sessionId: 'f1861688-2222',
        label: 'f1861688',
        status: 'running',
        waitingForInput: true,
        startTime: 5100,
      }),
      makeTask('f1861688-2222:p3', {
        sessionId: 'f1861688-2222',
        label: 'f1861688',
        status: 'running',
        waitingForInput: false,
        startTime: 5200,
      }),
      makeTask('s9-init', {
        sessionId: '466424f8-3333',
        label: 'Inbox x Watch S9',
        status: 'completed',
        startTime: 1000,
        endTime: 2000,
      }),
      makeTask('466424f8-3333:p1', {
        sessionId: '466424f8-3333',
        label: '466424f8',
        status: 'failed',
        startTime: 2100,
        endTime: 2500,
      }),
    ];

    const entries = buildSubSessionFleetEntries(tasks, {
      baseWorkspaceCwd: '/work/qwen-code',
    });

    expect(entries.map((e) => [e.task.sessionId, e.bucket])).toEqual([
      ['f1861688-2222', 'waiting'],
      ['466424f8-3333', 'failed'],
      ['0a8ba4af-1111', 'completed'],
    ]);
    expect(entries[0]?.task.id).toBe('f1861688-2222:p3');
    expect(entries[1]?.task.id).toBe('466424f8-3333:p1');
    expect(entries.map((e) => e.displayLabel)).toEqual([
      'Inbox x Watch S8',
      'Inbox x Watch S9',
      'Inbox x Watch S6',
    ]);
    expect(summarizeSubSessionFleet(entries)).toMatchObject({
      total: 3,
      completed: 1,
      running: 0,
      waiting: 1,
      failed: 1,
      shouldShowFleetChip: true,
    });

    const allRecovered = buildSubSessionFleetEntries([
      ...tasks.slice(0, 5),
      makeTask('466424f8-3333:p2', {
        sessionId: '466424f8-3333',
        label: '466424f8',
        status: 'completed',
        startTime: 2600,
        endTime: 3000,
      }),
    ]);
    expect(summarizeSubSessionFleet(allRecovered)).toMatchObject({
      total: 3,
      completed: 3,
      failed: 0,
      shouldShowFleetChip: false,
    });
  });

  it('selects running dispatches over later settled work and falls back descriptive labels', () => {
    const entries = buildSubSessionFleetEntries(
      [
        makeTask('run-old', {
          sessionId: 'sess-a',
          label: 'Group A',
          status: 'running',
          startTime: 1000,
        }),
        makeTask('run-new', {
          sessionId: 'sess-a',
          label: 'Group A',
          status: 'running',
          startTime: 2000,
        }),
        makeTask('done-later', {
          sessionId: 'sess-a',
          label: 'Group A',
          status: 'completed',
          startTime: 3000,
          endTime: 9000,
        }),
        makeTask('sess-b-done', {
          sessionId: 'sess-b',
          label: 'First B',
          status: 'completed',
          startTime: 1000,
          endTime: 8000,
        }),
        makeTask('sess-b-run', {
          sessionId: 'sess-b',
          label: 'Second B',
          status: 'running',
          startTime: 2000,
        }),
        makeTask('sess-c-1', {
          sessionId: 'abcd1234-c',
          label: 'Oldest Name',
          status: 'completed',
          startTime: 1000,
          endTime: 2000,
        }),
        makeTask('sess-c-2', {
          sessionId: 'abcd1234-c',
          label: 'Newer Name',
          status: 'completed',
          startTime: 3000,
          endTime: 4000,
        }),
        makeTask('sess-c-3', {
          sessionId: 'abcd1234-c',
          label: 'abcd1234',
          status: 'completed',
          startTime: 5000,
          endTime: 6000,
        }),
        makeTask('blank-1', {
          sessionId: 'blank-session-id',
          label: '   ',
          status: 'completed',
          startTime: 1000,
          endTime: 2000,
        }),
      ],
      { baseWorkspaceCwd: '/work/qwen-code' },
    );
    const bySession = new Map(
      entries.map((entry) => [entry.task.sessionId, entry]),
    );
    expect(bySession.get('sess-a')).toMatchObject({
      bucket: 'running',
      task: { id: 'run-new' },
    });
    expect(bySession.get('sess-b')).toMatchObject({
      bucket: 'running',
      task: { id: 'sess-b-run' },
    });
    expect(bySession.get('abcd1234-c')?.displayLabel).toBe('Newer Name');
    expect(bySession.get('blank-session-id')?.displayLabel).toBe('blank-se');
  });

  it('reconciles stale issue buckets with live local catalog summaries while preserving failure guardrails', () => {
    const failedAt = Date.parse('2027-01-02T02:26:06.000Z');
    const tasks = [
      makeTask('recovered-wait', {
        sessionId: 'sess-wait',
        label: 'sess-wai',
        status: 'failed',
        startTime: failedAt - 10_000,
        endTime: failedAt,
      }),
      makeTask('recovered-run', {
        sessionId: 'sess-run',
        label: 'sess-run',
        status: 'interrupted',
        startTime: failedAt - 10_000,
        endTime: failedAt,
      }),
      makeTask('recovered-unknown', {
        sessionId: 'sess-done',
        label: 'sess-don',
        status: 'failed',
        lostContact: true,
        startTime: failedAt - 10_000,
        endTime: failedAt,
      }),
      makeTask('still-turn-error', {
        sessionId: 'sess-err',
        label: 'Still Errored',
        status: 'failed',
        startTime: failedAt - 10_000,
        endTime: failedAt,
      }),
      makeTask('unrecovered-queued-timeout', {
        sessionId: 'sess-stale',
        label: 'Queued Timeout',
        status: 'failed',
        startTime: failedAt - 10_000,
        endTime: failedAt,
      }),
      makeTask('cold-summary', {
        sessionId: 'sess-cold',
        label: 'Cold Summary',
        status: 'failed',
        startTime: failedAt - 10_000,
        endTime: failedAt,
      }),
      makeTask('remote-failed', {
        sessionId: 'sess-done',
        daemonLink: 'devbox',
        label: 'Remote Failed',
        status: 'failed',
        startTime: failedAt - 10_000,
        endTime: failedAt,
      }),
      makeTask('background-not-recovery', {
        sessionId: 'sess-bg',
        label: 'Background Only',
        status: 'failed',
        startTime: failedAt - 10_000,
        endTime: failedAt,
      }),
      makeTask('mtime-only', {
        sessionId: 'sess-mtime-only',
        label: 'Mtime only',
        status: 'failed',
        startTime: failedAt - 10_000,
        endTime: failedAt,
      }),
      makeTask('old-turn-finish', {
        sessionId: 'sess-old-turn-finish',
        label: 'Old turn finish',
        status: 'failed',
        startTime: failedAt - 10_000,
        endTime: failedAt,
      }),
      makeTask('queued-prompt-recovery', {
        sessionId: 'sess-pending',
        label: 'Pending Prompt',
        status: 'failed',
        startTime: failedAt - 10_000,
        endTime: failedAt,
      }),
      makeTask('question-recovery', {
        sessionId: 'sess-question',
        label: 'Waiting Question',
        status: 'failed',
        startTime: failedAt - 10_000,
        endTime: failedAt,
      }),
      makeTask('turn-error-guard', {
        sessionId: 'sess-turn-error-guard',
        label: 'Turn Error Guard',
        status: 'failed',
        startTime: failedAt - 10_000,
        endTime: failedAt,
      }),
      makeTask('stale-updated-at', {
        sessionId: 'sess-stale-updated-at',
        label: 'Stale UpdatedAt',
        status: 'failed',
        startTime: failedAt - 10_000,
        endTime: failedAt,
      }),
    ];

    const catalogSummaries = new Map<string, DaemonSessionSummary>([
      [
        subSessionSummaryKey('sess-wait', '/work/qwen-code'),
        {
          sessionId: 'sess-wait',
          workspaceCwd: '/work/qwen-code',
          displayName: 'Resumed Needs Input',
          isWaitingForPermission: true,
          hasTurnError: false,
          recencyAt: new Date(failedAt + 2_000).toISOString(),
          updatedAt: new Date(failedAt + 5_000).toISOString(),
        },
      ],
      [
        subSessionSummaryKey('sess-run', '/work/qwen-code'),
        {
          sessionId: 'sess-run',
          workspaceCwd: '/work/qwen-code',
          displayName: 'Resumed Running',
          hasActivePrompt: true,
          hasTurnError: false,
          recencyAt: new Date(failedAt + 2_000).toISOString(),
          updatedAt: new Date(failedAt + 5_000).toISOString(),
        },
      ],
      [
        subSessionSummaryKey('sess-done', '/work/qwen-code'),
        {
          sessionId: 'sess-done',
          workspaceCwd: '/work/qwen-code',
          displayName: 'PRIVATE',
          hasActivePrompt: false,
          hasTurnError: false,
          turnError: {
            message: 'stale error after applyLiveState',
            category: 'internal',
            retryable: true,
            timestamp: new Date(failedAt).toISOString(),
          },
          recencyAt: new Date(failedAt + 1_000).toISOString(),
          updatedAt: new Date(failedAt + 5_000).toISOString(),
        },
      ],
      [
        subSessionSummaryKey('sess-err', '/work/qwen-code'),
        {
          sessionId: 'sess-err',
          workspaceCwd: '/work/qwen-code',
          hasTurnError: true,
          hasRunningBackgroundTasks: true,
          updatedAt: new Date(failedAt + 5_000).toISOString(),
        },
      ],
      [
        subSessionSummaryKey('sess-stale', '/work/qwen-code'),
        {
          sessionId: 'sess-stale',
          workspaceCwd: '/work/qwen-code',
          hasActivePrompt: false,
          hasTurnError: false,
          updatedAt: new Date(failedAt).toISOString(),
        },
      ],
      [
        subSessionSummaryKey('sess-cold', '/work/qwen-code'),
        {
          sessionId: 'sess-cold',
          workspaceCwd: '/work/qwen-code',
          hasActivePrompt: false,
          recencyAt: new Date(failedAt + 50).toISOString(),
          updatedAt: new Date(failedAt + 50).toISOString(),
        },
      ],
      [
        subSessionSummaryKey('sess-mtime-only', '/work/qwen-code'),
        {
          sessionId: 'sess-mtime-only',
          workspaceCwd: '/work/qwen-code',
          hasActivePrompt: false,
          hasTurnError: false,
          updatedAt: new Date(failedAt + 50).toISOString(),
        },
      ],
      [
        subSessionSummaryKey('sess-old-turn-finish', '/work/qwen-code'),
        {
          sessionId: 'sess-old-turn-finish',
          workspaceCwd: '/work/qwen-code',
          hasActivePrompt: false,
          hasTurnError: false,
          recencyAt: new Date(failedAt - 20_000).toISOString(),
          updatedAt: new Date(failedAt + 50).toISOString(),
        },
      ],
      [
        subSessionSummaryKey('sess-bg', '/work/qwen-code'),
        {
          sessionId: 'sess-bg',
          workspaceCwd: '/work/qwen-code',
          hasActivePrompt: true,
          hasTurnError: false,
          activeWorkState: 'active',
          hasRunningBackgroundTasks: true,
          backgroundTurn: {
            turnId: 'turn-bg',
            taskId: 'task-bg',
            kind: 'shell',
          },
          updatedAt: new Date(failedAt).toISOString(),
        },
      ],
      [
        subSessionSummaryKey('sess-pending', '/work/qwen-code'),
        {
          sessionId: 'sess-pending',
          workspaceCwd: '/work/qwen-code',
          hasActivePrompt: false,
          pendingPromptCount: 1,
          hasTurnError: false,
          recencyAt: new Date(failedAt + 2_000).toISOString(),
        },
      ],
      [
        subSessionSummaryKey('sess-question', '/work/qwen-code'),
        {
          sessionId: 'sess-question',
          workspaceCwd: '/work/qwen-code',
          isWaitingForUserQuestion: true,
          hasTurnError: false,
          recencyAt: new Date(failedAt + 2_000).toISOString(),
          updatedAt: new Date(failedAt + 5_000).toISOString(),
        },
      ],
      [
        subSessionSummaryKey('sess-turn-error-guard', '/work/qwen-code'),
        {
          sessionId: 'sess-turn-error-guard',
          workspaceCwd: '/work/qwen-code',
          hasActivePrompt: true,
          turnError: { message: 'previous turn failed' },
          recencyAt: new Date(failedAt + 2_000).toISOString(),
          updatedAt: new Date(failedAt + 5_000).toISOString(),
        },
      ],
      [
        subSessionSummaryKey('sess-stale-updated-at', '/work/qwen-code'),
        {
          sessionId: 'sess-stale-updated-at',
          workspaceCwd: '/work/qwen-code',
          hasActivePrompt: false,
          hasTurnError: false,
          recencyAt: new Date(failedAt + 2_000).toISOString(),
          updatedAt: new Date(failedAt - 5_000).toISOString(),
        },
      ],
    ]);

    const entries = buildSubSessionFleetEntries(tasks, {
      baseWorkspaceCwd: '/work/qwen-code',
      catalogSummaries,
    });
    const byId = new Map(entries.map((entry) => [entry.task.id, entry]));

    expect(byId.get('recovered-wait')).toMatchObject({
      bucket: 'waiting',
      displayLabel: 'sess-wai',
      waitingForApproval: true,
      canCancel: true,
    });
    expect(byId.get('recovered-run')).toMatchObject({
      bucket: 'running',
      displayLabel: 'sess-run',
      canCancel: true,
    });
    expect(byId.get('recovered-unknown')).toMatchObject({
      bucket: 'completed',
      displayLabel: 'sess-don',
      lastTurnAt: failedAt + 5_000,
      canCancel: false,
    });
    expect(byId.get('still-turn-error')?.bucket).toBe('failed');
    expect(byId.get('unrecovered-queued-timeout')?.bucket).toBe('failed');
    expect(byId.get('cold-summary')?.bucket).toBe('failed');
    expect(byId.get('remote-failed')?.bucket).toBe('failed');
    // File-mtime / previous-turn completion cannot prove a new turn ran.
    expect(byId.get('mtime-only')?.bucket).toBe('failed');
    expect(byId.get('old-turn-finish')?.bucket).toBe('failed');
    // Background work alone is not evidence the failed sub-session recovered.
    expect(byId.get('background-not-recovery')).toMatchObject({
      bucket: 'failed',
      canCancel: false,
    });
    expect(byId.get('queued-prompt-recovery')).toMatchObject({
      bucket: 'running',
      canCancel: true,
    });
    expect(byId.get('question-recovery')).toMatchObject({
      bucket: 'waiting',
      waitingForAnswer: true,
      waitingForApproval: false,
    });
    // A stale turnError payload blocks recovery while hasTurnError is unset.
    expect(byId.get('turn-error-guard')?.bucket).toBe('failed');
    expect(byId.get('stale-updated-at')).toMatchObject({
      bucket: 'completed',
      lastTurnAt: failedAt + 2_000,
    });
  });
});
