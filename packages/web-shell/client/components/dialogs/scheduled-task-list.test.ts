/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonScheduledTask } from '../../daemon/workspace/types';
import { latestTaskRun, needsTaskAttention } from './scheduled-task-attention';
import { initialFilters, selectScheduledTasks } from './scheduled-task-list';

const task: DaemonScheduledTask = {
  id: 'same',
  name: 'Zulu',
  prompt: 'Inspect invoices',
  enabled: true,
  recurring: true,
  cron: '0 * * * *',
  createdAt: 1,
  lastFiredAt: 100,
  nextRunAt: 500,
  sessionId: 'owner',
  runs: [],
};
const failed = { at: 1, sessionDispatchFailed: true };

describe('needsTaskAttention', () => {
  it.each(['failed', 'blocked', 'quiet', 'delivered'] as const)(
    'uses current %s gate rather than old history',
    (lastOutcome) => {
      expect(
        needsTaskAttention({
          ...task,
          gate: './probe.sh',
          gateStatus: {
            lastOutcome,
            lastAt: 3,
            quietSinceDelivery: 0,
            consecutiveFailures: 0,
          },
          runs: [{ at: 2, gate: 'failed' }],
        }),
      ).toBe(lastOutcome === 'blocked' || lastOutcome === 'failed');
    },
  );
  it('only counts a latest failed dispatch without a run session, even when paused', () => {
    expect(
      needsTaskAttention({ ...task, enabled: false, runs: [failed] }),
    ).toBe(true);
    expect(
      needsTaskAttention({
        ...task,
        runs: [{ ...failed, sessionId: 'fallback' }],
      }),
    ).toBe(false);
    expect(needsTaskAttention({ ...task, runs: [failed, { at: 2 }] })).toBe(
      false,
    );
    expect(needsTaskAttention({ ...task, runs: [{ at: 2 }, failed] })).toBe(
      false,
    );
    expect(
      needsTaskAttention({
        ...task,
        runs: [{ at: 1 }, { at: 3, sessionDispatchFailed: true }, { at: 2 }],
      }),
    ).toBe(true);
    expect(
      needsTaskAttention({ ...task, runs: [{ at: 2, gate: 'blocked' }] }),
    ).toBe(false);
    expect(needsTaskAttention(task)).toBe(false);
    expect(
      needsTaskAttention({
        ...task,
        gate: null,
        gateStatus: {
          lastOutcome: 'failed',
          lastAt: 3,
          quietSinceDelivery: 0,
          consecutiveFailures: 1,
        },
      }),
    ).toBe(false);
  });
  it('tolerates missing run history defensively', () => {
    expect(latestTaskRun(undefined)).toBeUndefined();
  });
});

const second: DaemonScheduledTask = {
  ...task,
  name: null,
  prompt: 'Alpha',
  workspaceCwd: '/other',
  workspaceId: 'secondary',
  sessionMode: 'per_run',
  createdAt: 2,
  lastFiredAt: 200,
  nextRunAt: 400,
  gate: 'check',
  runs: [failed],
  lifecycle: { pr: 321, role: 'verify', repo: 'org/repo', revision: 'rev' },
};
const third = {
  ...task,
  sessionId: 'another',
  name: 'Beta',
  prompt: 'Run /autofix-pr tick org/repo#42',
  enabled: false,
  recurring: false,
  createdAt: 60001,
  lastFiredAt: 60000,
  nextRunAt: null,
};
const tasks = Object.freeze([task, second, third]);
function view(filters: Partial<typeof initialFilters>) {
  return selectScheduledTasks(
    tasks,
    { ...initialFilters, ...filters },
    new Map([['/other', 'Finance']]),
    '/primary',
  );
}

describe('scheduled task list', () => {
  it.each([' FINANCE ', '/OTHER', 'Alpha', '321', '#321'])(
    'finds a workspace or PR by %s',
    (search) => {
      expect(view({ search }).visible).toEqual([second]);
    },
  );
  it('combines filters and counts before choosing status without merging task identities', () => {
    expect(
      view({
        search: 'inVOices',
        workspace: '/primary',
        mode: 'persistent',
        schedule: 'repeat',
      }).visible[0],
    ).toBe(task);
    expect(view({ search: 'zulu', status: 'enabled' }).visible).toEqual([task]);
    expect(view({ feature: 'watch', status: 'paused' })).toEqual({
      visible: [third],
      counts: { all: 2, enabled: 1, paused: 1, attention: 1 },
    });
    expect(
      view({
        status: 'attention',
        feature: 'gate',
        mode: 'per_run',
        workspace: '/other',
      }).visible[0],
    ).toBe(second);
    expect(view({ schedule: 'once', feature: 'gate' }).visible).toEqual([]);
  });
  it('matches configured webhook and both delivery shapes', () => {
    const delivery = {
      kind: 'channel',
      target: { channelName: 'bot', type: 'chat', id: 'x' },
    } as const;
    const hook: DaemonScheduledTask = {
      ...task,
      webhook: {
        enabled: false,
        authMode: 'bearer',
        secretPreview: '',
        triggerPath: '',
        createdAt: 1,
        updatedAt: 1,
        secretUpdatedAt: 1,
      },
    };
    const list = [
      task,
      hook,
      { ...task, delivery },
      { ...task, deliveries: [], delivery },
      { ...task, deliveries: [delivery] },
    ];
    expect(
      selectScheduledTasks(
        list,
        { ...initialFilters, feature: 'channel' },
        new Map(),
      ).visible,
    ).toEqual(list.slice(2));
    expect(
      selectScheduledTasks(
        list,
        { ...initialFilters, feature: 'webhook' },
        new Map(),
      ).visible,
    ).toEqual([hook]);
  });
  it('sorts only the view, keeping missing times and creation stamps behind real fires', () => {
    expect(view({}).visible).toEqual([third, second, task]);
    expect(view({ sort: 'next' }).visible).toEqual([second, task, third]);
    expect(view({ sort: 'recent' }).visible).toEqual([second, task, third]);
    expect(view({ sort: 'name' }).visible).toEqual([second, third, task]);
    expect(view({ sort: 'attention' }).visible).toEqual([second, task, third]);
  });
  it('ranks recorded run history over seeded lastFiredAt anchors when sorting recent', () => {
    const real = {
      ...task,
      id: 'real',
      lastFiredAt: 5_000,
      runs: [{ at: 2_000 }, { at: 9_000 }, { at: 1_000 }],
    };
    const anchored = {
      ...task,
      id: 'anchored',
      lastFiredAt: 9_000_000,
      runs: [],
    };
    const visible = selectScheduledTasks(
      [anchored, real],
      { ...initialFilters, sort: 'recent' },
      new Map(),
    ).visible;
    expect(visible.map((item) => item.id)).toEqual(['real', 'anchored']);
  });
  it('counts gate checks for recent sorting only when a gate is configured', () => {
    const gated = {
      ...task,
      id: 'gated',
      gate: './probe.sh',
      gateStatus: {
        lastAt: 12_000,
        lastOutcome: 'quiet' as const,
        quietSinceDelivery: 1,
        consecutiveFailures: 0,
      },
      runs: [],
    };
    const staleGateStatus = {
      ...task,
      id: 'stale-gate-status',
      gate: null,
      gateStatus: {
        lastAt: 99_000,
        lastOutcome: 'failed' as const,
        quietSinceDelivery: 0,
        consecutiveFailures: 1,
      },
      runs: [],
    };
    const recorded = {
      ...task,
      id: 'recorded',
      lastFiredAt: 1,
      runs: [{ at: 11_000 }],
    };
    const visible = selectScheduledTasks(
      [staleGateStatus, recorded, gated],
      { ...initialFilters, sort: 'recent' },
      new Map(),
    ).visible;
    expect(visible.map((item) => item.id)).toEqual([
      'gated',
      'recorded',
      'stale-gate-status',
    ]);
  });
});
