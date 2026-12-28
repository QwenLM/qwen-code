/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { buildTimeline } from '../../trajectory/buildTimeline';
import { buildTrajectory } from '../../trajectory/buildTrajectory';
import {
  buildTrajectorySearchIndex,
  filterTrajectory,
} from '../../trajectory/filterTrajectory';
import { projectTrajectoryWindow } from '../../trajectory/projectTrajectoryWindow';
import { summarizeTrajectory } from '../../trajectory/summarizeTrajectory';
import {
  projectJavaAgentEvent,
  projectJavaAgentItem,
} from './java-managed-agent-event-projector';
import type {
  ManagedAgentProvider,
  ManagedAgentRequestOptions,
  ManagedAgentSessionEvent,
  ManagedAgentSessionEventType,
  ManagedAgentSessionTranscript,
} from './managed-agent-provider';
import { createManagedTrajectoryTranscriptClient } from './managed-trajectory';

const SESSION_ID = 'sess-phase-1';
const REQUEST: ManagedAgentRequestOptions = { clientId: 'client-1' };
const T0 = 1_760_000_000_000;

function ev(
  id: number,
  type: ManagedAgentSessionEventType,
  turnId: string,
  at: number,
  data: Record<string, unknown> = {},
): ManagedAgentSessionEvent {
  return {
    id,
    at,
    type,
    sessionId: SESSION_ID,
    turnId,
    data,
  };
}

function promptEvent(
  id: number,
  turnId: string,
  at: number,
  text: string,
  itemId = `item-u-${turnId}`,
): ManagedAgentSessionEvent {
  return ev(id, 'accepted', turnId, at, {
    itemId,
    prompt: [{ type: 'text', text }],
  });
}

function assistantEvent(
  id: number,
  turnId: string,
  at: number,
  text: string,
  itemId = `item-a-${turnId}`,
): ManagedAgentSessionEvent {
  return ev(id, 'assistant_delta', turnId, at, { itemId, text });
}

function makeTranscript(
  events: ManagedAgentSessionEvent[],
  olderCursor?: string,
): ManagedAgentSessionTranscript {
  return {
    events,
    lastEventId: events.length > 0 ? events[events.length - 1]!.id : 0,
    ...(olderCursor !== undefined ? { olderCursor } : {}),
  };
}

function makeProvider(
  getTranscript: ManagedAgentProvider['getTranscript'],
): ManagedAgentProvider {
  return {
    mode: 'managed',
    listSessions: vi.fn(),
    getSession: vi.fn(),
    getTranscript,
    createSession: vi.fn(),
    submitPrompt: vi.fn(),
    cancelTurn: vi.fn(),
    subscribeEvents: vi.fn(),
    listPendingActions: vi.fn(),
    respondAction: vi.fn(),
  } as unknown as ManagedAgentProvider;
}

async function readPage(
  events: ManagedAgentSessionEvent[],
  olderCursor?: string,
) {
  const client = createManagedTrajectoryTranscriptClient(
    makeProvider(vi.fn(async () => makeTranscript(events, olderCursor))),
    REQUEST,
    { toolTiming: false, modelStats: false },
  );
  return client.getSessionTranscriptPage(SESSION_ID, { limit: 100 });
}

describe('managed trajectory coarse phase timings', () => {
  it('extracts environment ready, dispatch wait, and wall time without polluting requestActiveMs', async () => {
    const page = await readPage([
      promptEvent(1, 'turn-1', T0, 'boot workspace'),
      ev(2, 'runtime_starting', 'turn-1', T0 + 200),
      ev(3, 'runtime_ready', 'turn-1', T0 + 15_200),
      ev(4, 'agent_started', 'turn-1', T0 + 15_500),
      assistantEvent(5, 'turn-1', T0 + 18_000, 'ready'),
      ev(6, 'completed', 'turn-1', T0 + 20_000),
    ]);

    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    expect(trajectory.turns).toHaveLength(1);
    expect(trajectory.turns[0]?.phaseTimings).toEqual({
      wallMs: 20_000,
      dispatchWaitMs: 15_500,
      environmentProvisionMs: 15_000,
      environmentStartedAt: T0 + 200,
      environmentStatus: 'ready',
    });

    expect(trajectory.rows.map((row) => row.kind)).toEqual([
      'user',
      'phase',
      'message',
    ]);
    const phaseRow = trajectory.rows[1];
    expect(phaseRow?.kind).toBe('phase');
    if (phaseRow?.kind === 'phase') {
      expect(phaseRow.key).toBe('phase:env:turn-1');
      expect(phaseRow.status).toBe('ready');
      expect(phaseRow.timing).toEqual({
        startedAt: T0 + 200,
        durationMs: 15_000,
      });
    }

    const timeline = buildTimeline(trajectory, { mode: 'active' });
    expect(timeline).toBeDefined();
    expect(timeline?.spans).toHaveLength(1);
    expect(timeline?.spans[0]).toMatchObject({
      rowKey: 'phase:env:turn-1',
      lane: 0,
      start: 0,
      end: 15_000,
      error: false,
    });

    const summary = summarizeTrajectory(trajectory);
    expect(summary.elapsedMs).toBe(15_000);
    expect(summary.activeMs).toBe(15_000);
    expect(summary.plottedCount).toBe(1);
    expect(summary.requestCount).toBe(0);
    expect(summary.requestActiveMs).toBeUndefined();
  });

  it('records failed environment setup with error status and timeline error flag', async () => {
    const page = await readPage([
      promptEvent(1, 'turn-fail', T0, 'start failing env'),
      ev(2, 'runtime_starting', 'turn-fail', T0 + 100),
      ev(3, 'runtime_failed', 'turn-fail', T0 + 12_100),
      ev(4, 'failed', 'turn-fail', T0 + 12_200),
    ]);

    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    expect(trajectory.turns[0]?.phaseTimings).toEqual({
      wallMs: 12_200,
      environmentProvisionMs: 12_000,
      environmentStartedAt: T0 + 100,
      environmentStatus: 'failed',
    });
    expect('dispatchWaitMs' in trajectory.turns[0]!.phaseTimings!).toBe(false);

    const phaseRow = trajectory.rows.find((row) => row.kind === 'phase');
    expect(phaseRow?.kind === 'phase' && phaseRow.status).toBe('failed');

    const timeline = buildTimeline(trajectory);
    expect(timeline?.spans[0]?.error).toBe(true);

    const searchIndex = buildTrajectorySearchIndex(trajectory);
    expect(
      filterTrajectory(searchIndex, {
        query: '',
        type: 'all',
        status: 'error',
        slow: 10,
      }),
    ).toEqual(['phase:env:turn-fail']);
  });

  it('produces zero extra rows when a turn has no environment provisioning', async () => {
    const page = await readPage([
      promptEvent(1, 'turn-warm', T0, 'warm turn'),
      ev(2, 'agent_started', 'turn-warm', T0 + 350),
      assistantEvent(3, 'turn-warm', T0 + 1200, 'done'),
      ev(4, 'completed', 'turn-warm', T0 + 1800),
    ]);

    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    expect(trajectory.rows.map((row) => row.kind)).toEqual(['user', 'message']);
    expect(trajectory.turns[0]?.phaseTimings).toEqual({
      wallMs: 1800,
      dispatchWaitMs: 350,
    });
    expect('environmentProvisionMs' in trajectory.turns[0]!.phaseTimings!).toBe(
      false,
    );
  });

  it('never fabricates duration when only runtime_starting is present', async () => {
    const page = await readPage([
      promptEvent(1, 'turn-inflight', T0, 'booting'),
      ev(2, 'runtime_starting', 'turn-inflight', T0 + 250),
      ev(3, 'agent_started', 'turn-inflight', T0 + 1500),
    ]);

    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    expect(trajectory.rows.map((row) => row.kind)).toEqual(['user']);
    expect(trajectory.turns[0]?.phaseTimings).toEqual({
      dispatchWaitMs: 1500,
    });
    expect('environmentProvisionMs' in trajectory.turns[0]!.phaseTimings!).toBe(
      false,
    );
    expect('environmentStartedAt' in trajectory.turns[0]!.phaseTimings!).toBe(
      false,
    );
    expect('wallMs' in trajectory.turns[0]!.phaseTimings!).toBe(false);
  });

  it('drops inverted clocks and non-finite timestamps without emitting negatives or synthetic zeros', async () => {
    const page = await readPage([
      promptEvent(1, 'turn-skew', T0 + 5000, 'clock skew'),
      ev(2, 'agent_started', 'turn-skew', T0 + 4000),
      ev(3, 'runtime_starting', 'turn-skew', T0 + 6000),
      ev(4, 'runtime_ready', 'turn-skew', T0 + 5900),
      ev(5, 'completed', 'turn-skew', T0 + 3000),
      assistantEvent(6, 'turn-skew', T0 + 6100, 'reply'),
    ]);

    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    expect(trajectory.rows.map((row) => row.kind)).toEqual(['user', 'message']);
    expect(trajectory.turns[0]?.phaseTimings).toBeUndefined();

    const nanPage = await readPage([
      promptEvent(1, 'turn-nan', T0, 'bad ts'),
      ev(2, 'agent_started', 'turn-nan', Number.NaN),
      ev(3, 'runtime_starting', 'turn-nan', 0),
      ev(4, 'runtime_ready', 'turn-nan', Number.POSITIVE_INFINITY),
      ev(5, 'cancelled', 'turn-nan', -5),
    ]);
    const nanTrajectory = buildTrajectory(
      projectTrajectoryWindow(nanPage.events),
    );
    expect(nanTrajectory.turns[0]?.phaseTimings).toBeUndefined();
    expect(nanTrajectory.rows.map((row) => row.kind)).toEqual(['user']);
  });

  it('preserves genuine zero-ms intervals when recorded timestamps are equal', async () => {
    const page = await readPage([
      promptEvent(1, 'turn-zero', T0, 'instant'),
      ev(2, 'runtime_starting', 'turn-zero', T0),
      ev(3, 'runtime_ready', 'turn-zero', T0),
      ev(4, 'agent_started', 'turn-zero', T0),
      ev(5, 'cancelled', 'turn-zero', T0),
    ]);

    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    expect(trajectory.turns[0]?.phaseTimings).toEqual({
      wallMs: 0,
      dispatchWaitMs: 0,
      environmentProvisionMs: 0,
      environmentStartedAt: T0,
      environmentStatus: 'ready',
    });
    expect(trajectory.rows.map((row) => row.kind)).toEqual(['user', 'phase']);
  });

  it('isolates phase timings per turnId and across page boundaries without leaking', async () => {
    const olderEvents: ManagedAgentSessionEvent[] = [
      promptEvent(1, 'turn-1', T0, 'first turn'),
      ev(2, 'runtime_starting', 'turn-1', T0 + 100),
      ev(3, 'runtime_ready', 'turn-1', T0 + 14_100),
      ev(4, 'agent_started', 'turn-1', T0 + 14_300),
      assistantEvent(5, 'turn-1', T0 + 16_000, 'first reply'),
      ev(6, 'completed', 'turn-1', T0 + 17_000),
      // Split across page boundary: only accepted + runtime_starting on older page.
      promptEvent(7, 'turn-split', T0 + 20_000, 'split turn'),
      ev(8, 'runtime_starting', 'turn-split', T0 + 20_100),
    ];
    const newerEvents: ManagedAgentSessionEvent[] = [
      // Split turn tail on newer page: no accepted and no runtime_starting here.
      ev(9, 'runtime_ready', 'turn-split', T0 + 25_100),
      assistantEvent(10, 'turn-split', T0 + 26_000, 'split reply'),
      ev(11, 'completed', 'turn-split', T0 + 27_000),
      // Warm turn 2 on newer page.
      promptEvent(12, 'turn-2', T0 + 30_000, 'second turn'),
      ev(13, 'agent_started', 'turn-2', T0 + 30_200),
      assistantEvent(14, 'turn-2', T0 + 31_000, 'second reply'),
      ev(15, 'completed', 'turn-2', T0 + 31_500),
    ];

    const olderPage = await readPage(olderEvents);
    const newerPage = await readPage(newerEvents, 'cursor-older');

    const newerOnly = buildTrajectory(
      projectTrajectoryWindow(newerPage.events),
    );
    expect(newerOnly.turns).toHaveLength(2);
    // Leading partial turn has no accepted/runtime_starting on this page -> no fabricated durations.
    expect(newerOnly.turns[0]?.partial).toBe(true);
    expect(newerOnly.turns[0]?.phaseTimings).toBeUndefined();
    expect(newerOnly.turns[1]?.phaseTimings).toEqual({
      wallMs: 1500,
      dispatchWaitMs: 200,
    });

    // Prepending older page preserves stable keys and keeps every turn isolated.
    const combined = buildTrajectory(
      projectTrajectoryWindow([...olderPage.events, ...newerPage.events]),
    );
    expect(combined.turns).toHaveLength(3);
    expect(combined.turns[0]?.phaseTimings?.environmentProvisionMs).toBe(
      14_000,
    );
    expect(combined.turns[1]?.phaseTimings).toBeUndefined();
    expect(combined.turns[2]?.phaseTimings).toEqual({
      wallMs: 1500,
      dispatchWaitMs: 200,
    });
    expect(combined.rows.filter((row) => row.kind === 'phase')).toHaveLength(1);
    expect(combined.rows.find((row) => row.kind === 'phase')?.key).toBe(
      'phase:env:turn-1',
    );
  });

  it('ignores events with empty turnId and never leaks a later unaccepted turn onto a previous turn', async () => {
    const page = await readPage([
      promptEvent(1, 'turn-a', T0, 'turn A'),
      ev(2, 'completed', 'turn-a', T0 + 1000),
      // Empty turnId must never pair together.
      ev(3, 'runtime_starting', '', T0 + 100),
      ev(4, 'runtime_ready', '', T0 + 9_100),
      // A different turnId appearing after turn-a without its own accepted frame.
      ev(5, 'runtime_starting', 'turn-orphan', T0 + 2000),
      ev(6, 'runtime_ready', 'turn-orphan', T0 + 12_000),
      assistantEvent(7, 'turn-orphan', T0 + 12_500, 'orphan text'),
    ]);

    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    expect(trajectory.turns).toHaveLength(1);
    expect(trajectory.turns[0]?.phaseTimings).toEqual({ wallMs: 1000 });
    expect(trajectory.rows.filter((row) => row.kind === 'phase')).toHaveLength(
      0,
    );
  });

  it('anchors a leading partial turn environment phase cleanly when both runtime events are on the page', async () => {
    const page = await readPage([
      ev(10, 'runtime_starting', 'turn-partial', T0 + 100),
      ev(11, 'runtime_ready', 'turn-partial', T0 + 8_100),
      assistantEvent(12, 'turn-partial', T0 + 9_000, 'tail reply'),
      promptEvent(13, 'turn-next', T0 + 15_000, 'next prompt'),
      ev(14, 'completed', 'turn-next', T0 + 16_000),
    ]);

    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    expect(trajectory.turns).toHaveLength(2);
    expect(trajectory.turns[0]?.partial).toBe(true);
    expect(trajectory.turns[0]?.phaseTimings).toEqual({
      environmentProvisionMs: 8_000,
      environmentStartedAt: T0 + 100,
      environmentStatus: 'ready',
    });
    expect(trajectory.turns[1]?.phaseTimings).toEqual({ wallMs: 1000 });
    expect(trajectory.rows.map((row) => [row.turnIndex, row.kind])).toEqual([
      [1, 'phase'],
      [1, 'message'],
      [2, 'user'],
    ]);
  });

  it('uses the latest provisioning retry even when runtime_starting events arrive out of order', async () => {
    const page = await readPage([
      promptEvent(1, 'turn-retry', T0, 'retry boot'),
      ev(2, 'runtime_starting', 'turn-retry', T0 + 4_000),
      ev(3, 'runtime_failed', 'turn-retry', T0 + 3_100),
      ev(4, 'runtime_starting', 'turn-retry', T0 + 100),
      ev(5, 'runtime_ready', 'turn-retry', T0 + 10_000),
      ev(6, 'agent_started', 'turn-retry', T0 + 10_200),
      ev(7, 'completed', 'turn-retry', T0 + 12_000),
    ]);

    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    expect(trajectory.turns[0]?.phaseTimings).toEqual({
      wallMs: 12_000,
      dispatchWaitMs: 10_200,
      environmentProvisionMs: 6_000,
      environmentStartedAt: T0 + 4_000,
      environmentStatus: 'ready',
    });
  });

  it('works end-to-end with projectJavaAgentItem and projectJavaAgentEvent wire payloads', async () => {
    const itemEvents = [
      ...projectJavaAgentItem({
        itemId: 'item-u1',
        sessionId: SESSION_ID,
        turnId: 'turn-java-1',
        type: 'message',
        role: 'user',
        status: 'completed',
        firstSequence: 1,
        lastSequence: 1,
        createdAt: T0,
        updatedAt: T0,
        content: [
          {
            type: 'input_text',
            text: 'run diagnostics',
            firstSequence: 1,
            lastSequence: 1,
          },
        ],
      }),
      ...projectJavaAgentItem({
        itemId: 'item-a1',
        sessionId: SESSION_ID,
        turnId: 'turn-java-1',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        firstSequence: 5,
        lastSequence: 5,
        createdAt: T0 + 17_000,
        updatedAt: T0 + 17_000,
        content: [
          {
            type: 'output_text',
            text: 'all clear',
            firstSequence: 5,
            lastSequence: 5,
          },
        ],
      }),
    ];
    const tailEvents = [
      {
        sequence: 2,
        type: 'environment.provisioning',
        sessionId: SESSION_ID,
        turnId: 'turn-java-1',
        createdAt: T0 + 150,
        data: {},
      },
      {
        sequence: 3,
        type: 'environment.ready',
        sessionId: SESSION_ID,
        turnId: 'turn-java-1',
        createdAt: T0 + 15_150,
        data: {},
      },
      {
        sequence: 4,
        type: 'turn.started',
        sessionId: SESSION_ID,
        turnId: 'turn-java-1',
        createdAt: T0 + 15_400,
        data: {},
      },
      {
        sequence: 6,
        type: 'turn.completed',
        sessionId: SESSION_ID,
        turnId: 'turn-java-1',
        createdAt: T0 + 18_000,
        data: {},
      },
    ].flatMap((raw) => {
      const projected = projectJavaAgentEvent(raw);
      return projected ? [projected] : [];
    });

    const page = await readPage(
      [...itemEvents, ...tailEvents].sort((a, b) => a.id - b.id),
    );
    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    expect(trajectory.turns[0]?.phaseTimings).toEqual({
      wallMs: 18_000,
      dispatchWaitMs: 15_400,
      environmentProvisionMs: 15_000,
      environmentStartedAt: T0 + 150,
      environmentStatus: 'ready',
    });
    expect(trajectory.rows.map((row) => row.kind)).toEqual([
      'user',
      'phase',
      'message',
    ]);
  });
});
