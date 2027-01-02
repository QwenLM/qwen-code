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
    const task = makeTask('managed', {
      workspaceCwd: 'managed:w1',
      managedWorkspaceId: 'w1',
    });
    expect(
      buildSubSessionFleetEntries([
        { ...task, managedWorkspaceDisplayName: 'Docs' },
        task,
      ]),
    ).toMatchObject([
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
});
