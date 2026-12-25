import { describe, expect, it, vi } from 'vitest';
import type { components } from './generated/managed-agent-api';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionEvent,
  ManagedAgentSessionTranscript,
  ManagedDiagnosticStats,
} from './managed-agent-provider';
import { createManagedTrajectoryTranscriptClient } from './managed-trajectory';
import { MAX_SUBAGENT_CHILDREN_PER_PAGE } from './managed-trajectory-subagents';
import { buildTrajectory } from '../../trajectory/buildTrajectory';
import { projectTrajectoryWindow } from '../../trajectory/projectTrajectoryWindow';
import type {
  TrajectoryMessageRow,
  TrajectoryToolRow,
} from '../../trajectory/types';

type Schemas = components['schemas'];
type Invocation = Schemas['ManagedActivityInvocation'];
type AgentInvocation = Schemas['ManagedDiagnosticAgentInvocation'];

const T = 1_700_000_000_000;

function ev(
  id: number,
  type: ManagedAgentSessionEvent['type'],
  data: Record<string, unknown>,
  at = T + id * 100,
  sessionId = 'sess-parent',
): ManagedAgentSessionEvent {
  return { id, sessionId, type, at, data };
}

function inv(
  functionCallId: string,
  toolName: string,
  taskId?: string,
  ms = '60',
): Invocation {
  return {
    invocationId: `inv-${functionCallId}`,
    assistantMessageId: 'msg-1',
    callIndex: 0,
    functionCallId,
    toolName,
    requestedAt: T + 200,
    execution: 'success',
    measurements: { executionDurationMs: ms },
    ...(taskId ? { taskId } : {}),
  };
}

function toolsPage(items: Invocation[]) {
  return {
    kind: 'tools' as const,
    items,
    hasMore: false,
    nextCursor: null,
    readRevision: '1',
    committedSequence: '10',
    stale: false,
    coverageGaps: [],
    partial: false,
  };
}

function traceItem(
  taskId: string,
  childSessionId: string | null,
  description = 'Subagent',
): AgentInvocation {
  return {
    taskId,
    parentSessionId: 'sess-parent',
    childSessionId,
    description,
    state: childSessionId ? 'settled' : 'planned',
    runtimeState: childSessionId ? 'completed' : 'running',
    createdAt: T + 100,
    startedAt: T + 110,
    settledAt: childSessionId ? T + 800 : null,
    predecessorTaskId: null,
  };
}

function oneReqStats(
  sessionId: string,
  durationMs = 200,
): ManagedDiagnosticStats {
  const bucket = {
    requests: { total: 1, success: 1, error: 0, aborted: 0 },
    tokens: { prompt: 50, candidates: 10, cached: 0 },
    usageKnown: { prompt: 1, candidates: 1, cached: 0 },
    latencyMs: durationMs,
    timing: {
      ttftCount: 0,
      totalTtftMs: 0,
      generationCount: 0,
      totalGenerationMs: 0,
      totalGenerationTokens: 0,
      totalTimedGenerationMs: 0,
      totalOutputSpeedTokens: 0,
      totalOutputSpeedDurationMs: 0,
    },
  };
  return {
    schemaVersion: 1,
    sessionId,
    availability: 'available',
    readRevision: '1',
    committedSequence: '10',
    stale: false,
    coverageGaps: [],
    statistics: {
      version: 2,
      updatedAt: T + 2000,
      totals: bucket,
      sources: { main: bucket },
      models: [{ key: 'm1', name: 'qwen3', nameTruncated: false, bucket }],
      recent: [
        {
          executionId: `exec-${sessionId}`,
          at: T + 500,
          durationMs,
          ttftMs: 30,
          generationMs: null,
          outputTokens: 10,
          outcome: 'success',
          source: 'main',
          modelKey: 'm1',
          truncated: false,
          promptId: null,
          errorCode: null,
        },
      ],
      samplesTruncated: false,
      overflow: null,
    },
  } as unknown as ManagedDiagnosticStats;
}

describe('managed trajectory subagent cross-page and lookup bounds', () => {
  it('does not duplicate child frames when a spawning tool call straddles two transcript pages', async () => {
    const olderParent: ManagedAgentSessionTranscript = {
      events: [
        ev(1, 'accepted', {
          itemId: 'u1',
          prompt: [{ type: 'text', text: 'Go' }],
        }),
        ev(2, 'tool_requested', {
          itemId: 'item-agent',
          toolCallId: 'call_straddle',
          toolName: 'agent',
          title: 'Long agent',
        }),
      ],
      olderCursor: null,
      lastEventId: 2,
    };
    const latestParent: ManagedAgentSessionTranscript = {
      events: [
        ev(3, 'tool_completed', {
          itemId: 'item-agent',
          toolCallId: 'call_straddle',
          toolName: 'agent',
          status: 'completed',
        }),
        ev(4, 'assistant_delta', { itemId: 'a1', text: 'All done.' }),
      ],
      olderCursor: 'cur-0',
      lastEventId: 4,
    };
    const childTranscript: ManagedAgentSessionTranscript = {
      events: [
        ev(
          1,
          'tool_requested',
          { itemId: 'ci1', toolCallId: 'c_read', toolName: 'read_file' },
          T + 300,
          'child-straddle',
        ),
        ev(
          2,
          'tool_completed',
          {
            itemId: 'ci1',
            toolCallId: 'c_read',
            toolName: 'read_file',
            status: 'completed',
          },
          T + 350,
          'child-straddle',
        ),
        ev(
          3,
          'assistant_delta',
          { itemId: 'cm1', text: 'Child summary once.' },
          T + 600,
          'child-straddle',
        ),
      ],
      olderCursor: null,
      lastEventId: 3,
    };

    const getTranscript = vi.fn(
      async (sid: string, opts?: { before?: string; limit?: number }) => {
        if (sid === 'sess-parent') {
          return opts?.before === 'cur-0' ? olderParent : latestParent;
        }
        return childTranscript;
      },
    );
    const listAgentTrace = vi.fn(
      async (_sid: string, _opts?: { limit?: number }) => ({
        items: [traceItem('task-straddle', 'child-straddle', 'Long worker')],
        hasMore: false,
        nextCursor: null,
        partial: false,
      }),
    );

    const provider = {
      storageKey: 'straddle',
      getTranscript,
      subscribeEvents: vi.fn(),
      diagnostics: {
        listActivity: vi.fn(async (sid: string) =>
          sid === 'sess-parent'
            ? toolsPage([inv('call_straddle', 'agent', 'task-straddle', '800')])
            : toolsPage([inv('c_read', 'read_file', undefined, '45')]),
        ),
        getStatistics: vi.fn(async (sid: string) =>
          sid === 'child-straddle'
            ? oneReqStats('child-straddle', 240)
            : oneReqStats('sess-parent', 300),
        ),
        listAgentTrace,
      },
    } as unknown as ManagedAgentProvider;

    const client = createManagedTrajectoryTranscriptClient(provider, {
      clientId: 'c1',
    });
    const pageLatest = await client.getSessionTranscriptPage('sess-parent', {});
    const pageOlder = await client.getSessionTranscriptPage('sess-parent', {
      cursor: pageLatest.nextCursor,
    });

    // Older page saw call_straddle was already projected on latest page: zero duplicate fetches.
    const childFetches = getTranscript.mock.calls.filter(
      ([sid]) => sid === 'child-straddle',
    );
    expect(childFetches).toHaveLength(1);
    expect(childFetches[0]?.[1]?.limit).toBe(100);
    expect(listAgentTrace).toHaveBeenCalledTimes(1);
    expect(listAgentTrace.mock.calls[0]?.[1]?.limit).toBe(50);

    const trajectory = buildTrajectory(
      projectTrajectoryWindow([...pageOlder.events, ...pageLatest.events]),
    );
    const parentTool = trajectory.rows.find(
      (r): r is TrajectoryToolRow =>
        r.kind === 'tool' && r.block.toolCallId === 'call_straddle',
    );
    expect(parentTool?.block.subagentType).toBe('Long worker');
    expect(parentTool?.subagentSummary).toEqual({
      requests: 1,
      tools: 1,
      requestMs: 240,
    });
    const childMsgs = trajectory.rows.filter(
      (r): r is TrajectoryMessageRow => r.kind === 'message' && r.depth === 1,
    );
    expect(childMsgs).toHaveLength(1);
    expect(childMsgs[0]?.block.text).toBe('Child summary once.');
  });

  it('skips tasks.get for unattached trace tasks and for tasks beyond the page child cap', async () => {
    const total = MAX_SUBAGENT_CHILDREN_PER_PAGE + 2;
    const events: ManagedAgentSessionEvent[] = [
      ev(1, 'accepted', {
        itemId: 'u1',
        prompt: [{ type: 'text', text: 'Go' }],
      }),
      // Unattached planned task seen in trace with childSessionId: null
      ev(2, 'tool_requested', {
        itemId: 'item-planned',
        toolCallId: 'call_planned',
        toolName: 'agent',
      }),
    ];
    const invocations: Invocation[] = [
      inv('call_planned', 'agent', 'task-planned'),
    ];
    const traceItems: AgentInvocation[] = [
      traceItem('task-planned', null, 'Planned'),
    ];
    for (let i = 0; i < total; i += 1) {
      events.push(
        ev(i + 3, 'tool_requested', {
          itemId: `i-${i}`,
          toolCallId: `call_${i}`,
          toolName: i < MAX_SUBAGENT_CHILDREN_PER_PAGE ? 'agent' : 'workflow',
        }),
      );
      invocations.push(
        inv(
          `call_${i}`,
          i < MAX_SUBAGENT_CHILDREN_PER_PAGE ? 'agent' : 'workflow',
          `task_${i}`,
        ),
      );
      if (i < MAX_SUBAGENT_CHILDREN_PER_PAGE) {
        traceItems.push(traceItem(`task_${i}`, `child-${i}`, `Worker ${i}`));
      }
    }

    const getTask = vi.fn();
    const provider = {
      storageKey: 'cap-tasks',
      getTranscript: vi.fn(async (sid: string) =>
        sid === 'sess-parent'
          ? { events, olderCursor: null, lastEventId: events.length }
          : { events: [], olderCursor: null, lastEventId: 0 },
      ),
      subscribeEvents: vi.fn(),
      diagnostics: {
        listActivity: vi.fn(async (sid: string) =>
          sid === 'sess-parent' ? toolsPage(invocations) : toolsPage([]),
        ),
        listAgentTrace: vi.fn(async () => ({
          items: traceItems,
          hasMore: false,
          nextCursor: null,
          partial: false,
        })),
      },
      tasks: { get: getTask },
    } as unknown as ManagedAgentProvider;

    const client = createManagedTrajectoryTranscriptClient(provider, {
      clientId: 'c1',
    });
    await client.getSessionTranscriptPage('sess-parent', {});

    // Neither the planned trace task nor the 2 workflow tasks past the 12-child cap trigger tasks.get.
    expect(getTask).not.toHaveBeenCalled();
  });
});
