/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { buildTrajectory } from '../../trajectory/buildTrajectory';
import { projectTrajectoryWindow } from '../../trajectory/projectTrajectoryWindow';
import type {
  ManagedAgentProvider,
  ManagedAgentRequestOptions,
  ManagedAgentSessionEvent,
  ManagedAgentSessionEventType,
  ManagedAgentSessionTranscript,
  ManagedDiagnosticToolActivity,
  ManagedDiagnosticTurnTimingItem,
  ManagedDiagnosticTurnTimingsPage,
} from './managed-agent-provider';
import { createManagedTrajectoryTranscriptClient } from './managed-trajectory';

const SESSION_ID = 'sess-p1-1';
const REQUEST: ManagedAgentRequestOptions = { clientId: 'client-p1' };
const T0 = 1_760_000_000_000;
const TURN_TRACE_ID = '0123456789abcdef0123456789abcdef';
const TOOL_TRACE_ID = 'fedcba9876543210fedcba9876543210';

function ev(
  id: number,
  type: ManagedAgentSessionEventType,
  turnId: string,
  at: number,
  data: Record<string, unknown> = {},
): ManagedAgentSessionEvent {
  return { id, at, type, sessionId: SESSION_ID, turnId, data };
}

function promptEvent(
  id: number,
  turnId: string,
  at: number,
  text: string,
): ManagedAgentSessionEvent {
  return ev(id, 'accepted', turnId, at, {
    itemId: `item-u-${turnId}`,
    prompt: [{ type: 'text', text }],
  });
}

function assistantEvent(
  id: number,
  turnId: string,
  at: number,
  text: string,
): ManagedAgentSessionEvent {
  return ev(id, 'assistant_delta', turnId, at, {
    itemId: `item-a-${turnId}`,
    text,
  });
}

function makeTranscript(
  events: ManagedAgentSessionEvent[],
): ManagedAgentSessionTranscript {
  return {
    events,
    lastEventId: events.length > 0 ? events[events.length - 1]!.id : 0,
  };
}

function makeToolActivity(
  callId: string,
  overrides: Partial<ManagedDiagnosticToolActivity> = {},
): ManagedDiagnosticToolActivity {
  return {
    invocationId: `inv-${callId}`,
    assistantMessageId: 'msg-1',
    ordinal: 0,
    toolName: 'run_shell_command',
    functionCallId: callId,
    providerCallId: null,
    executionCallId: `exec-${callId}`,
    taskId: null,
    toolKind: 'builtin',
    serverId: null,
    admission: 'allowed',
    execution: 'success',
    delivery: 'complete',
    capture: 'complete',
    file: null,
    skill: null,
    requestSequence: '3',
    requestedAt: T0 + 1000,
    measurements: {
      sourceSequence: '4',
      availability: 'available',
      executionDurationMs: '2500',
      file: null,
    },
    ...overrides,
  };
}

function makeTurnTimingsPage(
  items: ManagedDiagnosticTurnTimingItem[],
): ManagedDiagnosticTurnTimingsPage {
  return {
    schemaVersion: 1,
    sessionId: SESSION_ID,
    availability: items.length > 0 ? 'available' : 'not_recorded',
    items,
    hasMore: false,
    nextCursor: null,
  };
}

function makeProvider(options: {
  events: ManagedAgentSessionEvent[];
  tools?: ManagedDiagnosticToolActivity[];
  listTurnTimings?: NonNullable<
    ManagedAgentProvider['diagnostics']
  >['listTurnTimings'];
}): ManagedAgentProvider {
  const listActivity = options.tools
    ? vi.fn(async () => ({
        schemaVersion: 1 as const,
        sessionId: SESSION_ID,
        scope: 'self' as const,
        readRevision: '1',
        coverageStartSequence: '1',
        coveredThroughSequence: '10',
        startedAt: T0,
        availability: 'available' as const,
        coverageReasons: [],
        kind: 'tools' as const,
        items: options.tools!,
        hasMore: false,
        nextCursor: null,
      }))
    : undefined;

  return {
    storageKey: 'managed:test',
    canCancel: true,
    getTranscript: vi.fn(async () => makeTranscript(options.events)),
    subscribeEvents: vi.fn(),
    ...(listActivity || options.listTurnTimings
      ? {
          diagnostics: {
            ...(listActivity ? { listActivity } : {}),
            ...(options.listTurnTimings
              ? { listTurnTimings: options.listTurnTimings }
              : {}),
          },
        }
      : {}),
  } as unknown as ManagedAgentProvider;
}

describe('managed trajectory P1 phase timings & traceId data layer', () => {
  it('fetches turn timings in parallel, merges P1 fields, overrides P0 environmentProvisionMs, and validates traceId', async () => {
    const listTurnTimings = vi.fn(async () =>
      makeTurnTimingsPage([
        {
          turnId: 'turn-1',
          promptId: 'prompt-1',
          phaseTimings: {
            claimWaitMs: 420,
            harnessQueueWaitMs: 880,
            harnessExecutionMs: 3100,
            environmentProvisionMs: 11_400,
            dispatchAttempts: 2,
          },
          traceId: TURN_TRACE_ID,
        },
        {
          turnId: 'turn-2',
          promptId: 'prompt-2',
          phaseTimings: {
            claimWaitMs: 150,
            // No environmentProvisionMs from server -> falls back to P0 diff.
          },
          // Invalid uppercase / wrong-length traceId must be stripped.
          traceId: 'NOT-A-VALID-TRACE-ID',
        },
      ]),
    );

    const events: ManagedAgentSessionEvent[] = [
      promptEvent(1, 'turn-1', T0, 'first turn'),
      ev(2, 'runtime_starting', 'turn-1', T0 + 200),
      ev(3, 'runtime_ready', 'turn-1', T0 + 15_200), // P0 diff = 15_000ms
      ev(4, 'agent_started', 'turn-1', T0 + 15_500),
      assistantEvent(5, 'turn-1', T0 + 18_000, 'done 1'),
      ev(6, 'completed', 'turn-1', T0 + 19_000),
      promptEvent(7, 'turn-2', T0 + 20_000, 'second turn'),
      ev(8, 'runtime_starting', 'turn-2', T0 + 20_100),
      ev(9, 'runtime_ready', 'turn-2', T0 + 22_100), // P0 diff = 2_000ms
      ev(10, 'agent_started', 'turn-2', T0 + 22_300),
      assistantEvent(11, 'turn-2', T0 + 23_000, 'done 2'),
      ev(12, 'completed', 'turn-2', T0 + 24_000),
    ];

    const provider = makeProvider({ events, listTurnTimings });
    const client = createManagedTrajectoryTranscriptClient(provider, REQUEST, {
      modelStats: false,
    });
    const page = await client.getSessionTranscriptPage(SESSION_ID, {
      limit: 100,
    });

    expect(listTurnTimings).toHaveBeenCalledTimes(1);
    expect(listTurnTimings).toHaveBeenCalledWith(SESSION_ID, {
      ...REQUEST,
      turnIds: ['turn-1', 'turn-2'],
    });

    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    expect(trajectory.turns).toHaveLength(2);

    // Turn 1: server-measured environmentProvisionMs overrides P0 (15_000 -> 11_400)
    // while keeping P0 wallMs, dispatchWaitMs, environmentStartedAt, environmentStatus.
    expect(trajectory.turns[0]!.phaseTimings).toEqual({
      wallMs: 19_000,
      dispatchWaitMs: 15_500,
      claimWaitMs: 420,
      harnessQueueWaitMs: 880,
      harnessExecutionMs: 3100,
      dispatchAttempts: 2,
      environmentProvisionMs: 11_400,
      environmentStartedAt: T0 + 200,
      environmentStatus: 'ready',
    });
    expect(trajectory.turns[0]!.traceId).toBe(TURN_TRACE_ID);
    const turn1EnvRow = trajectory.rows.find(
      (row) => row.kind === 'phase' && row.turnId === 'turn-1',
    );
    expect(turn1EnvRow?.kind === 'phase' && turn1EnvRow.timing.durationMs).toBe(
      11_400,
    );

    // Turn 2: falls back to P0 environmentProvisionMs (2_000ms); absent P1 fields stay undefined (never 0).
    expect(trajectory.turns[1]!.phaseTimings).toEqual({
      wallMs: 4_000,
      dispatchWaitMs: 2_300,
      claimWaitMs: 150,
      environmentProvisionMs: 2_000,
      environmentStartedAt: T0 + 20_100,
      environmentStatus: 'ready',
    });
    expect(
      trajectory.turns[1]!.phaseTimings?.harnessQueueWaitMs,
    ).toBeUndefined();
    expect(trajectory.turns[1]!.traceId).toBeUndefined();
  });

  it('caps deduplicated turnIds passed to listTurnTimings at 100', async () => {
    const listTurnTimings = vi.fn(async () => makeTurnTimingsPage([]));
    const events: ManagedAgentSessionEvent[] = [];
    for (let i = 1; i <= 115; i += 1) {
      events.push(promptEvent(i * 2 - 1, `turn-${i}`, T0 + i * 100, `q${i}`));
      events.push(
        assistantEvent(i * 2, `turn-${i}`, T0 + i * 100 + 50, `a${i}`),
      );
    }

    const provider = makeProvider({ events, listTurnTimings });
    const client = createManagedTrajectoryTranscriptClient(provider, REQUEST, {
      modelStats: false,
    });
    await client.getSessionTranscriptPage(SESSION_ID, { limit: 100 });

    expect(listTurnTimings).toHaveBeenCalledTimes(1);
    const [, query] = listTurnTimings.mock.calls[0]!;
    expect(query?.turnIds).toHaveLength(100);
    expect(query?.turnIds?.[0]).toBe('turn-1');
    expect(query?.turnIds?.[99]).toBe('turn-100');
  });

  it('gracefully degrades to P0 coarse phases when listTurnTimings throws 404 or 500 without marking partial', async () => {
    for (const status of [404, 500, 501]) {
      const listTurnTimings = vi.fn(async () => {
        throw Object.assign(new Error(`HTTP ${status}`), { status });
      });
      const events: ManagedAgentSessionEvent[] = [
        promptEvent(1, 'turn-1', T0, 'boot'),
        ev(2, 'runtime_starting', 'turn-1', T0 + 100),
        ev(3, 'runtime_ready', 'turn-1', T0 + 4_100),
        ev(4, 'agent_started', 'turn-1', T0 + 4_300),
        assistantEvent(5, 'turn-1', T0 + 5_000, 'ok'),
        ev(6, 'completed', 'turn-1', T0 + 6_000),
      ];
      const provider = makeProvider({ events, listTurnTimings });
      const client = createManagedTrajectoryTranscriptClient(
        provider,
        REQUEST,
        {
          modelStats: false,
        },
      );

      const page = await client.getSessionTranscriptPage(SESSION_ID, {
        limit: 100,
      });
      expect(page.partial).toBeUndefined();
      const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
      expect(trajectory.turns).toHaveLength(1);
      expect(trajectory.turns[0]!.partial).toBe(false);
      expect(trajectory.turns[0]!.phaseTimings).toEqual({
        wallMs: 6_000,
        dispatchWaitMs: 4_300,
        environmentProvisionMs: 4_000,
        environmentStartedAt: T0 + 100,
        environmentStatus: 'ready',
      });
      expect(trajectory.turns[0]!.traceId).toBeUndefined();
    }
  });

  it('preserves standalone server-measured environmentProvisionMs and traceId when no P0 lifecycle timestamps exist', async () => {
    const listTurnTimings = vi.fn(async () =>
      makeTurnTimingsPage([
        {
          turnId: 'turn-1',
          promptId: 'p1',
          phaseTimings: {
            environmentProvisionMs: 3_250,
          },
          traceId: TURN_TRACE_ID,
        },
      ]),
    );
    const events: ManagedAgentSessionEvent[] = [
      promptEvent(1, 'turn-1', T0, 'hello'),
      assistantEvent(2, 'turn-1', T0 + 500, 'hi'),
    ];
    const provider = makeProvider({ events, listTurnTimings });
    const client = createManagedTrajectoryTranscriptClient(provider, REQUEST, {
      modelStats: false,
    });
    const page = await client.getSessionTranscriptPage(SESSION_ID, {
      limit: 100,
    });
    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    expect(trajectory.turns[0]!.phaseTimings).toEqual({
      environmentProvisionMs: 3_250,
    });
    expect(trajectory.turns[0]!.traceId).toBe(TURN_TRACE_ID);
    // No P0 environmentStartedAt/environmentStatus -> no synthetic environment phase row.
    expect(trajectory.rows.some((row) => row.kind === 'phase')).toBe(false);
  });

  it('projects sanitized tool phaseBreakdown and traceId with executionDurationMs and preserves absent durationMs without fabrication', async () => {
    const events: ManagedAgentSessionEvent[] = [
      promptEvent(1, 'turn-1', T0, 'run tools'),
      ev(2, 'tool_requested', 'turn-1', T0 + 100, {
        toolCallId: 'call-measured',
        toolName: 'run_shell_command',
        title: 'Run tests',
      }),
      ev(3, 'tool_completed', 'turn-1', T0 + 5_000, {
        toolCallId: 'call-measured',
        toolName: 'run_shell_command',
        title: 'Run tests',
        status: 'completed',
      }),
      ev(4, 'tool_requested', 'turn-1', T0 + 5_100, {
        toolCallId: 'call-unmeasured',
        toolName: 'run_shell_command',
        title: 'Denied command',
      }),
      ev(5, 'tool_completed', 'turn-1', T0 + 9_500, {
        toolCallId: 'call-unmeasured',
        toolName: 'run_shell_command',
        title: 'Denied command',
        status: 'failed',
      }),
    ];

    const provider = makeProvider({
      events,
      tools: [
        makeToolActivity('call-measured', {
          measurements: {
            sourceSequence: '3',
            availability: 'available',
            executionDurationMs: '1800',
            file: null,
          },
          phaseTimings: {
            approvalWaitMs: 1200,
            runtimeWaitMs: 450,
            brokerDispatchMs: 180,
            deliveryMs: 90,
            // Malformed / unknown keys should be stripped by S3 extractToolPhaseBreakdown.
            ...({
              negativeMs: -10,
              hostname: 'worker-01.internal',
            } as unknown as Record<string, unknown>),
          },
          traceId: TOOL_TRACE_ID,
        }),
        makeToolActivity('call-unmeasured', {
          execution: 'error',
          measurements: {
            sourceSequence: '5',
            availability: 'not_recorded',
            executionDurationMs: null,
            file: null,
          },
          phaseTimings: {
            approvalWaitMs: 4200,
            runtimeWaitMs: -50 as number,
          },
          traceId: TOOL_TRACE_ID,
        }),
      ],
    });

    const client = createManagedTrajectoryTranscriptClient(provider, REQUEST, {
      modelStats: false,
    });
    const page = await client.getSessionTranscriptPage(SESSION_ID, {
      limit: 100,
    });
    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));

    const toolRows = trajectory.rows.filter((row) => row.kind === 'tool');
    expect(toolRows).toHaveLength(2);

    const measured = toolRows.find(
      (row) => row.block.toolCallId === 'call-measured',
    );
    expect(measured?.timing?.durationMs).toBe(1800);
    expect(measured?.phaseBreakdown).toEqual({
      approvalWaitMs: 1200,
      runtimeWaitMs: 450,
      brokerDispatchMs: 180,
      deliveryMs: 90,
    });
    expect(measured?.traceId).toBe(TOOL_TRACE_ID);

    const unmeasured = toolRows.find(
      (row) => row.block.toolCallId === 'call-unmeasured',
    );
    // Must never fabricate durationMs from phaseBreakdown wait durations.
    expect(unmeasured?.timing).toBeUndefined();
    expect(unmeasured?.phaseBreakdown).toEqual({
      approvalWaitMs: 4200,
    });
    expect(unmeasured?.traceId).toBe(TOOL_TRACE_ID);
  });

  it('preserves validated traceId on request timing frames and strips invalid ones', () => {
    const trajectory = buildTrajectory(
      projectTrajectoryWindow([
        {
          v: 1,
          type: 'session_update',
          data: {
            sessionId: SESSION_ID,
            update: {
              sessionUpdate: 'user_message_chunk',
              content: { type: 'text', text: 'hello' },
              _meta: { 'qwen.session.recordId': 'u1' },
            },
          },
        },
        {
          v: 1,
          type: 'session_update',
          data: {
            sessionId: SESSION_ID,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: '' },
              _meta: {
                'qwen.session.recordId': 'r1',
                timing: {
                  kind: 'request',
                  model: 'qwen-max',
                  durationMs: 900,
                  status: 'ok',
                  traceId: TURN_TRACE_ID,
                },
              },
            },
          },
        },
        {
          v: 1,
          type: 'session_update',
          data: {
            sessionId: SESSION_ID,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: '' },
              _meta: {
                'qwen.session.recordId': 'r2',
                timing: {
                  kind: 'request',
                  model: 'qwen-max',
                  durationMs: 400,
                  status: 'ok',
                  traceId: '00000000000000000000000000000000',
                },
              },
            },
          },
        },
      ]),
    );

    const requests = trajectory.rows.filter((row) => row.kind === 'request');
    expect(requests).toHaveLength(2);
    expect(requests[0]!.traceId).toBe(TURN_TRACE_ID);
    expect(requests[1]!.traceId).toBeUndefined();
  });
});
