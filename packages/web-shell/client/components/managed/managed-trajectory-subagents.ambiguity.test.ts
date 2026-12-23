import { describe, expect, it, vi } from 'vitest';
import type { components } from './generated/managed-agent-api';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionEvent,
  ManagedAgentSessionTranscript,
} from './managed-agent-provider';
import { readManagedTrajectoryBootstrap } from './managed-trajectory';
import { buildTrajectory } from '../../trajectory/buildTrajectory';
import { projectTrajectoryWindow } from '../../trajectory/projectTrajectoryWindow';
import type { TrajectoryToolRow } from '../../trajectory/types';

type Schemas = components['schemas'];
type Invocation = Schemas['ManagedActivityInvocation'];
type AgentInvocation = Schemas['ManagedDiagnosticAgentInvocation'];

const T = 1_700_000_000_000;

function ev(
  id: number,
  type: ManagedAgentSessionEvent['type'],
  data: Record<string, unknown>,
  at = T + id * 100,
): ManagedAgentSessionEvent {
  return { id, sessionId: 'sess-parent', type, at, data };
}

function pageOf(
  events: ManagedAgentSessionEvent[],
): ManagedAgentSessionTranscript {
  return { events, olderCursor: null, lastEventId: events.at(-1)?.id ?? 0 };
}

function userEv(id: number, itemId: string, at: number) {
  return ev(
    id,
    'accepted',
    { itemId, prompt: [{ type: 'text', text: 'go' }] },
    at,
  );
}

function agentTool(
  id: number,
  itemId: string,
  title: string,
  startAt: number,
): ManagedAgentSessionEvent[] {
  return [
    ev(
      id,
      'tool_requested',
      { itemId, toolCallId: 'call_shared', toolName: 'agent', title },
      startAt,
    ),
    ev(
      id + 1,
      'tool_completed',
      {
        itemId,
        toolCallId: 'call_shared',
        toolName: 'agent',
        status: 'completed',
      },
      startAt + 80,
    ),
  ];
}

function inv(
  invocationId: string,
  taskId: string,
  requestedAt: number,
  ms: string,
): Invocation {
  return {
    invocationId,
    assistantMessageId: 'msg-1',
    ordinal: 0,
    functionCallId: 'call_shared',
    toolName: 'agent',
    taskId,
    requestedAt,
    execution: 'success',
    measurements: { executionDurationMs: ms },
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

function traceItem(taskId: string, description: string): AgentInvocation {
  return {
    taskId,
    parentSessionId: 'sess-parent',
    childSessionId: `child-${taskId}`,
    description,
    state: 'settled',
    runtimeState: 'completed',
    createdAt: T + 100,
    startedAt: T + 110,
    settledAt: T + 800,
    predecessorTaskId: null,
  };
}

function providerOf(
  parent: ManagedAgentSessionTranscript,
  entries: Invocation[],
  traceItems: AgentInvocation[],
) {
  const getTranscript = vi.fn(async (sid: string) =>
    sid === 'sess-parent' ? parent : pageOf([]),
  );
  const listAgentTrace = vi.fn(async () => ({
    items: traceItems,
    hasMore: false,
    nextCursor: null,
    partial: false,
  }));
  const provider = {
    storageKey: 'ambiguity',
    getTranscript,
    subscribeEvents: vi.fn(),
    diagnostics: {
      listActivity: vi.fn(async (sid: string) =>
        sid === 'sess-parent' ? toolsPage(entries) : toolsPage([]),
      ),
      listAgentTrace,
    },
  } as unknown as ManagedAgentProvider;
  return { provider, getTranscript, listAgentTrace };
}

async function projectParent(provider: ManagedAgentProvider) {
  const bootstrap = await readManagedTrajectoryBootstrap(
    provider,
    'sess-parent',
    { clientId: 'c1' },
  );
  return buildTrajectory(projectTrajectoryWindow(bootstrap.page.events));
}

describe('managed activity pairing uniqueness on each side', () => {
  it('skips both invocations when one activity entry could belong to either', async () => {
    const parent = pageOf([
      userEv(1, 'item-u1', T + 100),
      ...agentTool(2, 'item-t1', 'First agent', T + 300),
      userEv(4, 'item-u2', T + 1000),
      ...agentTool(5, 'item-t2', 'Second agent', T + 1300),
    ]);
    const { provider, getTranscript, listAgentTrace } = providerOf(
      parent,
      [inv('inv-late', 'task-late', T + 1300, '500')],
      [traceItem('task-late', 'New worker')],
    );

    const trajectory = await projectParent(provider);
    const tools = trajectory.rows.filter(
      (row): row is TrajectoryToolRow => row.kind === 'tool',
    );
    expect(tools).toHaveLength(2);
    for (const tool of tools) {
      expect(tool.timing).toBeUndefined();
      expect(tool.block.subagentType).toBeUndefined();
      expect(tool.subagentSummary).toBeUndefined();
    }
    expect(trajectory.rows.filter((row) => row.depth > 0)).toHaveLength(0);
    expect(listAgentTrace).not.toHaveBeenCalled();
    expect(
      getTranscript.mock.calls.filter(([sid]) => sid !== 'sess-parent'),
    ).toHaveLength(0);
  });

  it('skips the sole invocation when two activity entries could belong to it', async () => {
    const parent = pageOf([
      userEv(1, 'item-u1', T + 100),
      ...agentTool(2, 'item-t1', 'Only agent', T + 300),
    ]);
    const { provider, getTranscript, listAgentTrace } = providerOf(
      parent,
      [
        inv('inv-old', 'task-old', T + 300, '40'),
        inv('inv-new', 'task-new', T + 900, '500'),
      ],
      [
        traceItem('task-old', 'Old worker'),
        traceItem('task-new', 'New worker'),
      ],
    );

    const trajectory = await projectParent(provider);
    const tools = trajectory.rows.filter(
      (row): row is TrajectoryToolRow => row.kind === 'tool',
    );
    expect(tools).toHaveLength(1);
    expect(tools[0]?.timing).toBeUndefined();
    expect(tools[0]?.block.subagentType).toBeUndefined();
    expect(tools[0]?.subagentSummary).toBeUndefined();
    expect(trajectory.rows.filter((row) => row.depth > 0)).toHaveLength(0);
    expect(listAgentTrace).not.toHaveBeenCalled();
    expect(
      getTranscript.mock.calls.filter(([sid]) => sid !== 'sess-parent'),
    ).toHaveLength(0);
  });
});
