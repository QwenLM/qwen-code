/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonEvent } from '@qwen-code/sdk/daemon';
import { buildTimeline } from './buildTimeline';
import { buildTrajectory } from './buildTrajectory';
import {
  buildTrajectoryLayout,
  visibleTrajectoryRows,
} from './buildTrajectoryLayout';
import {
  buildTrajectorySearchIndex,
  filterTrajectory,
} from './filterTrajectory';
import { createManagedPhaseFrame } from './managed-phase-meta';
import { projectTrajectoryWindow } from './projectTrajectoryWindow';
import { summarizeTrajectory } from './summarizeTrajectory';
import type { TrajectoryEntry } from './types';

const BASE = 1_760_000_000_000;

function userEvent(text: string, recordId: string): DaemonEvent {
  return {
    v: 1,
    type: 'session_update',
    data: {
      sessionId: 'sess-1',
      update: {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text },
        _meta: {
          'qwen.session.recordId': recordId,
          qwenTranscript: {
            segmentId: `${recordId}:0`,
            sourceRecordIds: [recordId],
          },
        },
      },
    },
  };
}

function requestTimingEvent(
  recordId: string,
  startedAt: number,
  durationMs: number,
): DaemonEvent {
  return {
    v: 1,
    type: 'session_update',
    data: {
      sessionId: 'sess-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: {
          'qwen.session.recordId': recordId,
          timing: {
            kind: 'request',
            model: 'qwen-max',
            startedAt,
            durationMs,
            status: 'ok',
          },
        },
      },
    },
  };
}

describe('trajectory phase projection, layout, timeline, and summary', () => {
  it('intercepts malformed _meta.managedPhase frames before normalizeDaemonEvent without emitting blank blocks', () => {
    const malformed: DaemonEvent[] = [
      userEvent('hello', 'rec-u1'),
      {
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'sess-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '' },
            _meta: {
              managedPhase: {
                v: 1,
                wallMs: -50,
                dispatchWaitMs: Number.NaN,
                environmentProvisionMs: 1000,
                // Missing environmentStartedAt and environmentStatus.
              },
            },
          },
        },
      },
      {
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'sess-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '' },
            _meta: {
              managedPhase: {
                v: 99,
                wallMs: 5000,
              },
            },
          },
        },
      },
    ];

    const entries = projectTrajectoryWindow(malformed);
    expect(entries.filter((entry) => entry.kind === 'turnPhase')).toEqual([]);
    const trajectory = buildTrajectory(entries);
    expect(trajectory.rows.map((row) => row.kind)).toEqual(['user']);
    expect(trajectory.turns[0]?.phaseTimings).toBeUndefined();
  });

  it('places environment phase rows before requests in layout and timeline while keeping summary categories accurate', () => {
    const phaseFrame = createManagedPhaseFrame('sess-1', {
      turnId: 'turn-1',
      phaseTimings: {
        wallMs: 19_000,
        dispatchWaitMs: 15_300,
        environmentProvisionMs: 15_000,
        environmentStartedAt: BASE,
        environmentStatus: 'ready',
      },
    })!;

    const events: DaemonEvent[] = [
      userEvent('cold start', 'rec-u1'),
      phaseFrame,
      requestTimingEvent('rec-r1', BASE + 15_500, 3_000),
    ];

    const trajectory = buildTrajectory(projectTrajectoryWindow(events));
    expect(trajectory.rows.map((row) => row.kind)).toEqual([
      'user',
      'phase',
      'request',
    ]);

    const layout = buildTrajectoryLayout(trajectory);
    const turnKey = layout.rows[0]!.key;
    expect(layout.ancestors.get('phase:env:turn-1')).toEqual([turnKey]);
    expect(layout.unresolvedParents.has('phase:env:turn-1')).toBe(false);
    expect(
      visibleTrajectoryRows(layout, layout.rows, new Set([turnKey])).map(
        (item) => item.key,
      ),
    ).toEqual([turnKey]);

    const activeTimeline = buildTimeline(trajectory, { mode: 'active' })!;
    expect(
      activeTimeline.spans.map((span) => [
        span.rowKey,
        span.lane,
        span.start,
        span.end,
      ]),
    ).toEqual([
      ['phase:env:turn-1', 0, 0, 15_000],
      ['req:rec-r1', 0, 15_000, 18_000],
    ]);
    expect(activeTimeline.total).toBe(18_000);

    const clockTimeline = buildTimeline(trajectory, { mode: 'clock' })!;
    expect(clockTimeline.total).toBe(18_500);
    expect(clockTimeline.activeMs).toBe(18_000);

    const summary = summarizeTrajectory(trajectory);
    expect(summary.elapsedMs).toBe(18_500);
    expect(summary.activeMs).toBe(18_000);
    expect(summary.requestCount).toBe(1);
    expect(summary.mainRequestMs).toBe(3_000);
    expect(summary.requestActiveMs).toBe(3_000);
    expect(summary.plottedCount).toBe(2);

    const index = buildTrajectorySearchIndex(trajectory);
    expect(
      filterTrajectory(index, {
        query: 'environment',
        type: 'all',
        status: 'all',
      }),
    ).toEqual(['phase:env:turn-1']);
    expect(
      filterTrajectory(index, {
        query: '',
        type: 'all',
        status: 'success',
        slow: 10,
      }),
    ).toEqual(['phase:env:turn-1']);
  });

  it('drops invalid environment spans directly passed to buildTrajectory', () => {
    const entries: TrajectoryEntry[] = [
      {
        kind: 'turnPhase',
        turnId: 'turn-bad',
        phaseTimings: {
          wallMs: 2500,
          dispatchWaitMs: -1,
          environmentProvisionMs: -10,
          environmentStartedAt: BASE,
          environmentStatus: 'ready',
        },
      },
    ];

    const trajectory = buildTrajectory(entries);
    expect(trajectory.turns).toHaveLength(1);
    expect(trajectory.turns[0]?.phaseTimings).toEqual({ wallMs: 2500 });
    expect(trajectory.rows).toHaveLength(0);
  });

  it('deduplicates repeated turnPhase frames for the same turn without creating duplicate phase rows', () => {
    const first = createManagedPhaseFrame('sess-1', {
      turnId: 'turn-dup',
      phaseTimings: {
        dispatchWaitMs: 5000,
        environmentProvisionMs: 4500,
        environmentStartedAt: BASE,
        environmentStatus: 'ready',
      },
    })!;
    const second = createManagedPhaseFrame('sess-1', {
      turnId: 'turn-dup',
      phaseTimings: {
        wallMs: 9000,
        environmentProvisionMs: 4500,
        environmentStartedAt: BASE,
        environmentStatus: 'ready',
      },
    })!;

    const trajectory = buildTrajectory(
      projectTrajectoryWindow([userEvent('dedup', 'u1'), first, second]),
    );
    expect(trajectory.rows.filter((row) => row.kind === 'phase')).toHaveLength(
      1,
    );
    expect(trajectory.turns[0]?.phaseTimings).toEqual({
      wallMs: 9000,
      dispatchWaitMs: 5000,
      environmentProvisionMs: 4500,
      environmentStartedAt: BASE,
      environmentStatus: 'ready',
    });
  });
});
