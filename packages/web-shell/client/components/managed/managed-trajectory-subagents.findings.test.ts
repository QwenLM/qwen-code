import { describe, expect, it, vi } from 'vitest';
import type { components } from './generated/managed-agent-api';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionEvent,
  ManagedAgentSessionTranscript,
  ManagedDiagnosticStats,
} from './managed-agent-provider';
import {
  createManagedTrajectoryTranscriptClient,
  readManagedTrajectoryBootstrap,
} from './managed-trajectory';
import {
  childScopedCallId,
  childScopedItemId,
} from './managed-trajectory-subagents';
import { managedToolDetailsLoader } from './managed-tool-details';
import { buildTrajectory } from '../../trajectory/buildTrajectory';
import { buildTrajectoryLayout } from '../../trajectory/buildTrajectoryLayout';
import { projectTrajectoryWindow } from '../../trajectory/projectTrajectoryWindow';
import type {
  TrajectoryMessageRow,
  TrajectoryRequestRow,
  TrajectoryToolRow,
} from '../../trajectory/types';

type Schemas = components['schemas'];
type Invocation = Schemas['ManagedActivityInvocation'];
type AgentTrace = Schemas['ManagedDiagnosticAgentTrace'];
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

function pageOf(
  events: ManagedAgentSessionEvent[],
  olderCursor: string | null = null,
): ManagedAgentSessionTranscript {
  return { events, olderCursor, lastEventId: events.at(-1)?.id ?? 0 };
}

function userEv(
  id: number,
  itemId: string,
  text = 'go',
  at = T + id * 100,
): ManagedAgentSessionEvent {
  return ev(id, 'accepted', { itemId, prompt: [{ type: 'text', text }] }, at);
}

function toolPair(
  startId: number,
  itemId: string,
  callId: string,
  toolName: string,
  opts: {
    title?: string;
    startAt?: number;
    endAt?: number;
    sessionId?: string;
  } = {},
): ManagedAgentSessionEvent[] {
  const sid = opts.sessionId ?? 'sess-parent';
  const startAt = opts.startAt ?? T + startId * 100;
  const endAt = opts.endAt ?? startAt + 100;
  return [
    ev(
      startId,
      'tool_requested',
      {
        itemId,
        toolCallId: callId,
        toolName,
        ...(opts.title ? { title: opts.title } : {}),
      },
      startAt,
      sid,
    ),
    ev(
      startId + 1,
      'tool_completed',
      { itemId, toolCallId: callId, toolName, status: 'completed' },
      endAt,
      sid,
    ),
  ];
}

function invocation(
  functionCallId: string,
  overrides: Partial<Invocation> = {},
): Invocation {
  return {
    invocationId: `inv-${functionCallId}`,
    assistantMessageId: 'msg-1',
    ordinal: 0,
    toolName: 'read_file',
    functionCallId,
    providerCallId: null,
    executionCallId: `exec-${functionCallId}`,
    taskId: null,
    toolKind: 'builtin',
    serverId: null,
    admission: 'allowed',
    execution: 'success',
    delivery: 'complete',
    capture: 'complete',
    file: null,
    skill: null,
    requestSequence: '5',
    requestedAt: T + 200,
    measurements: {
      sourceSequence: '9',
      availability: 'available',
      executionDurationMs: '50',
      file: null,
    },
    ...overrides,
  };
}

function toolsPage(items: Invocation[]) {
  return {
    schemaVersion: 1,
    sessionId: 'sess-parent',
    scope: 'self' as const,
    readRevision: '7',
    coverageStartSequence: '1',
    coveredThroughSequence: '100',
    startedAt: T,
    availability: 'available' as const,
    coverageReasons: [],
    kind: 'tools' as const,
    items,
    hasMore: false,
    nextCursor: null,
  };
}

function agentTrace(items: AgentInvocation[]): AgentTrace {
  return { items, hasMore: false, nextCursor: null, partial: false };
}

function agentInvocation(
  taskId: string,
  childSessionId: string,
  description: string,
): AgentInvocation {
  return {
    taskId,
    parentSessionId: 'sess-parent',
    childSessionId,
    description,
    state: 'settled',
    runtimeState: 'completed',
    createdAt: T + 150,
    startedAt: T + 160,
    settledAt: T + 900,
    predecessorTaskId: null,
  };
}

function stats(
  sessionId: string,
  recent: Array<{
    executionId: string;
    at: number;
    durationMs: number;
    ttftMs?: number | null;
    outcome?: 'success' | 'error';
  }>,
): ManagedDiagnosticStats {
  const bucket = {
    requests: {
      total: recent.length,
      success: recent.length,
      error: 0,
      aborted: 0,
    },
    tokens: { prompt: 100, candidates: 20, cached: 0 },
    usageKnown: { prompt: recent.length, candidates: recent.length, cached: 0 },
    latencyMs: recent.reduce((acc, s) => acc + s.durationMs, 0),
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
      models: [
        { key: 'm1', name: 'qwen3-coder', nameTruncated: false, bucket },
      ],
      recent: recent.map((s) => ({
        executionId: s.executionId,
        at: s.at,
        durationMs: s.durationMs,
        ttftMs: s.ttftMs ?? null,
        generationMs: null,
        outputTokens: 10,
        outcome: s.outcome ?? 'success',
        source: 'main',
        modelKey: 'm1',
        truncated: false,
        promptId: null,
        errorCode: null,
      })),
      samplesTruncated: false,
      overflow: null,
    },
  } as unknown as ManagedDiagnosticStats;
}

function providerOf(mocks: {
  getTranscript: ManagedAgentProvider['getTranscript'];
  listActivity: NonNullable<
    ManagedAgentProvider['diagnostics']
  >['listActivity'];
  getStatistics?: NonNullable<
    ManagedAgentProvider['diagnostics']
  >['getStatistics'];
  listAgentTrace?: NonNullable<
    ManagedAgentProvider['diagnostics']
  >['listAgentTrace'];
  getTask?: NonNullable<ManagedAgentProvider['tasks']>['get'];
}): ManagedAgentProvider {
  return {
    storageKey: 'findings',
    getTranscript: mocks.getTranscript,
    subscribeEvents: vi.fn(),
    diagnostics: {
      listActivity: mocks.listActivity,
      ...(mocks.getStatistics ? { getStatistics: mocks.getStatistics } : {}),
      ...(mocks.listAgentTrace ? { listAgentTrace: mocks.listAgentTrace } : {}),
    },
    ...(mocks.getTask ? { tasks: { get: mocks.getTask } } : {}),
  } as unknown as ManagedAgentProvider;
}

function childTranscriptWithTool(
  childSessionId: string,
  text: string,
  opts: { withTool?: boolean } = {},
): ManagedAgentSessionTranscript {
  const events: ManagedAgentSessionEvent[] = [
    userEv(1, 'cu1', 'child prompt', T + 1400),
  ];
  events[0] = { ...events[0]!, sessionId: childSessionId };
  if (opts.withTool) {
    events.push(
      ...toolPair(2, 'item-child-tool', 'child_call_read', 'read_file', {
        title: 'Read child file',
        startAt: T + 1700,
        endAt: T + 1800,
        sessionId: childSessionId,
      }).map((e) => ({ ...e, sessionId: childSessionId })),
    );
  }
  events.push(
    ev(4, 'assistant_delta', { itemId: 'cm1', text }, T + 2100, childSessionId),
  );
  return pageOf(events);
}

describe('PR review findings: concrete Managed tool invocations', () => {
  it('attributes reused same-page call id to the concrete agent tool only, with its own timing and summary', async () => {
    const parent = pageOf([
      userEv(1, 'item-u1', 'turn one', T + 100),
      ...toolPair(2, 'item-t1-tool', 'call_shared', 'read_file', {
        title: 'Read first turn',
        startAt: T + 300,
        endAt: T + 380,
      }),
      userEv(4, 'item-u2', 'turn two', T + 1000),
      ...toolPair(5, 'item-t2-tool', 'call_shared', 'agent', {
        title: 'Explore reused',
        startAt: T + 1300,
        endAt: T + 2300,
      }),
      ev(7, 'assistant_delta', { itemId: 'a-main', text: 'Done.' }, T + 3000),
    ]);
    const child = childTranscriptWithTool('child-reuse', 'Reused child reply', {
      withTool: true,
    });
    const listAgentTrace = vi.fn(async () =>
      agentTrace([
        agentInvocation('task-reuse', 'child-reuse', 'Reused worker'),
      ]),
    );
    const getTranscript = vi.fn(async (sid: string) =>
      sid === 'sess-parent' ? parent : child,
    );
    const provider = providerOf({
      getTranscript,
      listActivity: vi.fn(async (sid: string) =>
        sid === 'sess-parent'
          ? toolsPage([
              invocation('call_shared', {
                invocationId: 'inv-agent',
                toolName: 'agent',
                taskId: 'task-reuse',
                requestedAt: T + 1300,
                measurements: {
                  sourceSequence: '9',
                  availability: 'available',
                  executionDurationMs: '500',
                  file: null,
                },
              }),
              invocation('call_shared', {
                invocationId: 'inv-read',
                toolName: 'read_file',
                taskId: null,
                requestedAt: T + 300,
                measurements: {
                  sourceSequence: '9',
                  availability: 'available',
                  executionDurationMs: '80',
                  file: null,
                },
              }),
            ])
          : toolsPage([
              invocation('child_call_read', {
                toolName: 'read_file',
                measurements: {
                  sourceSequence: '9',
                  availability: 'available',
                  executionDurationMs: '60',
                  file: null,
                },
              }),
            ]),
      ),
      getStatistics: vi.fn(async (sid: string) =>
        sid === 'sess-parent'
          ? stats('sess-parent', [
              { executionId: 'p1', at: T + 200, durationMs: 100 },
              { executionId: 'p2', at: T + 1200, durationMs: 100 },
            ])
          : stats('child-reuse', [
              { executionId: 'c1', at: T + 1600, durationMs: 300 },
            ]),
      ),
      listAgentTrace,
    });

    const bootstrap = await readManagedTrajectoryBootstrap(
      provider,
      'sess-parent',
      { clientId: 'c1' },
    );
    const trajectory = buildTrajectory(
      projectTrajectoryWindow(bootstrap.page.events),
    );
    const layout = buildTrajectoryLayout(trajectory);

    expect(trajectory.turns).toHaveLength(2);
    const readTool = trajectory.rows.find(
      (r): r is TrajectoryToolRow =>
        r.kind === 'tool' && r.block.title === 'Read first turn',
    );
    const agentTool = trajectory.rows.find(
      (r): r is TrajectoryToolRow =>
        r.kind === 'tool' && r.block.title === 'Explore reused',
    );
    expect(readTool?.block.toolCallId).toBe('call_shared');
    expect(agentTool?.block.toolCallId).toBe('call_shared');
    expect(readTool?.block.subagentType).toBeUndefined();
    expect(readTool?.subagentSummary).toBeUndefined();
    expect(readTool?.timing?.durationMs).toBe(80);
    expect(agentTool?.block.subagentType).toBe('Reused worker');
    expect(agentTool?.subagentSummary).toEqual({
      requests: 1,
      tools: 1,
      requestMs: 300,
    });
    expect(agentTool?.timing?.durationMs).toBe(500);

    const childMsg = trajectory.rows.find(
      (r): r is TrajectoryMessageRow =>
        r.kind === 'message' && r.block.text === 'Reused child reply',
    );
    expect(childMsg?.depth).toBe(1);
    expect(childMsg?.turnIndex).toBe(2);
    expect(childMsg?.block.parentToolCallId).toBe('call_shared');
    expect(
      trajectory.rows.filter(
        (r): r is TrajectoryRequestRow => r.kind === 'request' && r.depth === 1,
      )[0],
    ).toMatchObject({ turnIndex: 2, parentToolCallId: 'call_shared' });
    expect([...layout.unresolvedParents]).toEqual([]);
  });

  it('skips ambiguous association when two turns reuse the same call id and tool name', async () => {
    const parent = pageOf([
      userEv(1, 'item-u1', 'turn one', T + 100),
      ...toolPair(2, 'item-t1-tool', 'call_shared', 'agent', {
        title: 'First agent',
        startAt: T + 300,
        endAt: T + 380,
      }),
      userEv(4, 'item-u2', 'turn two', T + 1000),
      ...toolPair(5, 'item-t2-tool', 'call_shared', 'agent', {
        title: 'Second agent',
        startAt: T + 1300,
        endAt: T + 2300,
      }),
    ]);
    const listAgentTrace = vi.fn(async () => agentTrace([]));
    const getTranscript = vi.fn(async (sid: string) =>
      sid === 'sess-parent' ? parent : pageOf([]),
    );
    const provider = providerOf({
      getTranscript,
      listActivity: vi.fn(async (sid: string) =>
        sid === 'sess-parent'
          ? toolsPage([
              invocation('call_shared', {
                invocationId: 'inv-agent-2',
                toolName: 'agent',
                taskId: 'task-2',
                requestedAt: T + 1300,
              }),
              invocation('call_shared', {
                invocationId: 'inv-agent-1',
                toolName: 'agent',
                taskId: 'task-1',
                requestedAt: T + 300,
              }),
            ])
          : toolsPage([]),
      ),
      listAgentTrace,
    });

    const bootstrap = await readManagedTrajectoryBootstrap(
      provider,
      'sess-parent',
      { clientId: 'c1' },
    );
    const trajectory = buildTrajectory(
      projectTrajectoryWindow(bootstrap.page.events),
    );
    const tools = trajectory.rows.filter(
      (r): r is TrajectoryToolRow => r.kind === 'tool',
    );
    expect(tools).toHaveLength(2);
    expect(tools.every((tool) => tool.block.subagentType === undefined)).toBe(
      true,
    );
    expect(tools.every((tool) => tool.subagentSummary === undefined)).toBe(
      true,
    );
    expect(listAgentTrace).not.toHaveBeenCalled();
  });

  it('keeps cross-page reuse of a call id independent while preserving same-item cross-page dedup', async () => {
    const older = pageOf([
      userEv(1, 'item-u1', 'turn one', T + 100),
      ...toolPair(2, 'item-t1-tool', 'call_shared', 'workflow', {
        title: 'Older workflow',
        startAt: T + 300,
        endAt: T + 430,
      }),
    ]);
    const latest = pageOf(
      [
        userEv(4, 'item-u2', 'turn two', T + 1000),
        ...toolPair(5, 'item-t2-tool', 'call_shared', 'agent', {
          title: 'Latest agent',
          startAt: T + 1300,
          endAt: T + 2300,
        }),
      ],
      'cur-old',
    );
    const childLatest = childTranscriptWithTool(
      'child-latest',
      'Latest child reply',
    );
    const childOlder = childTranscriptWithTool(
      'child-older',
      'Older child reply',
    );
    const listAgentTrace = vi.fn(async () =>
      agentTrace([
        agentInvocation('task-latest', 'child-latest', 'Latest worker'),
      ]),
    );
    const getTask = vi.fn(async (_sid: string, taskId: string) =>
      taskId === 'task-older'
        ? {
            id: 'task-older',
            kind: 'workflow',
            state: 'settled',
            childSessionId: 'child-older',
          }
        : undefined,
    ) as unknown as NonNullable<ManagedAgentProvider['tasks']>['get'];
    const getTranscript = vi.fn(
      async (sid: string, opts?: { before?: string }) => {
        if (sid === 'sess-parent') {
          return opts?.before === 'cur-old' ? older : latest;
        }
        return sid === 'child-latest' ? childLatest : childOlder;
      },
    );
    const listActivity = vi.fn(async (sid: string) =>
      sid === 'sess-parent'
        ? toolsPage([
            invocation('call_shared', {
              invocationId: 'inv-agent',
              toolName: 'agent',
              taskId: 'task-latest',
              requestedAt: T + 1300,
              measurements: {
                sourceSequence: '9',
                availability: 'available',
                executionDurationMs: '500',
                file: null,
              },
            }),
            invocation('call_shared', {
              invocationId: 'inv-workflow',
              toolName: 'workflow',
              taskId: 'task-older',
              requestedAt: T + 300,
              measurements: {
                sourceSequence: '9',
                availability: 'available',
                executionDurationMs: '130',
                file: null,
              },
            }),
          ])
        : toolsPage([]),
    );
    const provider = providerOf({
      getTranscript,
      listActivity,
      getStatistics: vi.fn(async (sid: string) =>
        sid === 'child-latest'
          ? stats('child-latest', [
              { executionId: 'c1', at: T + 1600, durationMs: 300 },
            ])
          : sid === 'child-older'
            ? stats('child-older', [
                { executionId: 'c0', at: T + 700, durationMs: 200 },
              ])
            : stats(sid, []),
      ),
      listAgentTrace,
      getTask,
    });

    const client = createManagedTrajectoryTranscriptClient(provider, {
      clientId: 'c1',
    });
    const pageLatest = await client.getSessionTranscriptPage('sess-parent', {});
    const pageOlder = await client.getSessionTranscriptPage('sess-parent', {
      cursor: pageLatest.nextCursor,
    });

    expect(
      getTranscript.mock.calls.filter(([sid]) => sid === 'child-latest'),
    ).toHaveLength(1);
    expect(
      getTranscript.mock.calls.filter(([sid]) => sid === 'child-older'),
    ).toHaveLength(1);
    expect(listAgentTrace).toHaveBeenCalledTimes(2);
    expect(getTask).toHaveBeenCalledTimes(1);

    const olderTrajectory = buildTrajectory(
      projectTrajectoryWindow(pageOlder.events),
    );
    const olderTools = olderTrajectory.rows.filter(
      (r): r is TrajectoryToolRow => r.kind === 'tool',
    );
    expect(olderTools).toHaveLength(1);
    expect(olderTools[0]?.block.subagentType).toBe('workflow');
    expect(olderTools[0]?.subagentSummary).toEqual({
      requests: 1,
      tools: 0,
      requestMs: 200,
    });
    expect(olderTools[0]?.timing?.durationMs).toBe(130);
    expect(
      olderTrajectory.rows.filter(
        (r): r is TrajectoryMessageRow => r.kind === 'message' && r.depth === 1,
      ),
    ).toMatchObject([{ block: { text: 'Older child reply' }, turnIndex: 1 }]);
    expect([
      ...buildTrajectoryLayout(olderTrajectory).unresolvedParents,
    ]).toEqual([]);

    const combined = buildTrajectory(
      projectTrajectoryWindow([...pageOlder.events, ...pageLatest.events]),
    );
    const olderTool = combined.rows.find(
      (r): r is TrajectoryToolRow =>
        r.kind === 'tool' && r.block.title === 'Older workflow',
    );
    const latestTool = combined.rows.find(
      (r): r is TrajectoryToolRow =>
        r.kind === 'tool' && r.block.title === 'Latest agent',
    );
    expect(olderTool?.block.subagentType).toBe('workflow');
    expect(olderTool?.subagentSummary).toEqual({
      requests: 1,
      tools: 0,
      requestMs: 200,
    });
    expect(olderTool?.timing?.durationMs).toBe(130);
    expect(latestTool?.block.subagentType).toBe('Latest worker');
    expect(latestTool?.subagentSummary).toMatchObject({
      requests: 1,
      tools: 0,
      requestMs: 300,
    });
    expect(latestTool?.timing?.durationMs).toBe(500);
    const childMsgs = combined.rows.filter(
      (r): r is TrajectoryMessageRow => r.kind === 'message' && r.depth === 1,
    );
    expect(
      childMsgs.map((r) => ({ text: r.block.text, turn: r.turnIndex })),
    ).toEqual([
      { text: 'Older child reply', turn: 1 },
      { text: 'Latest child reply', turn: 2 },
    ]);
    expect([...buildTrajectoryLayout(combined).unresolvedParents]).toEqual([]);
  });

  it('counts child tools without measured durations and counts each child call once', async () => {
    const parent = pageOf([
      userEv(1, 'item-u1', 'go', T + 100),
      ...toolPair(2, 'item-agent', 'call_parent', 'agent', {
        title: 'Spawn worker',
        startAt: T + 300,
        endAt: T + 2600,
      }),
    ]);
    const child = pageOf([
      userEv(1, 'cu1', 'child prompt', T + 500),
      ...toolPair(2, 'item-timed', 'call_timed', 'read_file', {
        title: 'Timed read',
        startAt: T + 700,
        endAt: T + 800,
      }),
      ...toolPair(4, 'item-untimed', 'call_untimed', 'read_file', {
        title: 'Untimed read',
        startAt: T + 1000,
        endAt: T + 1100,
      }),
    ]);
    const provider = providerOf({
      getTranscript: vi.fn(async (sid: string) =>
        sid === 'sess-parent' ? parent : child,
      ),
      listActivity: vi.fn(async (sid: string) =>
        sid === 'sess-parent'
          ? toolsPage([
              invocation('call_parent', {
                toolName: 'agent',
                taskId: 'task-1',
                requestedAt: T + 300,
                measurements: {
                  sourceSequence: '9',
                  availability: 'available',
                  executionDurationMs: '2300',
                  file: null,
                },
              }),
            ])
          : toolsPage([
              invocation('call_timed', {
                toolName: 'read_file',
                requestedAt: T + 700,
                measurements: {
                  sourceSequence: '9',
                  availability: 'available',
                  executionDurationMs: '90',
                  file: null,
                },
              }),
              invocation('call_untimed', {
                toolName: 'read_file',
                requestedAt: T + 1000,
                measurements: {
                  sourceSequence: '9',
                  availability: 'available',
                  executionDurationMs: null,
                  file: null,
                },
              }),
            ]),
      ),
      getStatistics: vi.fn(async (sid: string) =>
        sid === 'child-count'
          ? stats('child-count', [
              { executionId: 'c1', at: T + 600, durationMs: 200 },
            ])
          : stats(sid, []),
      ),
      listAgentTrace: vi.fn(async () =>
        agentTrace([agentInvocation('task-1', 'child-count', 'Worker')]),
      ),
    });

    const bootstrap = await readManagedTrajectoryBootstrap(
      provider,
      'sess-parent',
      { clientId: 'c1' },
    );
    const trajectory = buildTrajectory(
      projectTrajectoryWindow(bootstrap.page.events),
    );
    const parentTool = trajectory.rows.find(
      (r): r is TrajectoryToolRow =>
        r.kind === 'tool' && r.block.toolCallId === 'call_parent',
    );
    expect(parentTool?.subagentSummary).toEqual({
      requests: 1,
      tools: 2,
      requestMs: 200,
    });
    const childTools = trajectory.rows.filter(
      (r): r is TrajectoryToolRow => r.kind === 'tool' && r.depth === 1,
    );
    expect(childTools.map((r) => r.block.title)).toEqual([
      'Timed read',
      'Untimed read',
    ]);
    expect(childTools[0]?.timing?.durationMs).toBe(90);
    expect(childTools[1]?.timing).toBeUndefined();
  });

  it('does not report Parent call not located when parent statistics fail but the parent tool exists', async () => {
    const parent = pageOf([
      userEv(1, 'item-u1', 'go', T + 100),
      ...toolPair(2, 'item-agent', 'call_parent', 'agent', {
        title: 'Spawn worker',
        startAt: T + 300,
        endAt: T + 2300,
      }),
    ]);
    const child = childTranscriptWithTool('child-layout', 'Child reply');
    const provider = providerOf({
      getTranscript: vi.fn(async (sid: string) =>
        sid === 'sess-parent' ? parent : child,
      ),
      listActivity: vi.fn(async (sid: string) =>
        sid === 'sess-parent'
          ? toolsPage([
              invocation('call_parent', {
                toolName: 'agent',
                taskId: 'task-1',
                requestedAt: T + 300,
              }),
            ])
          : toolsPage([]),
      ),
      getStatistics: vi.fn(async (sid: string) =>
        sid === 'sess-parent'
          ? Promise.reject(new Error('stats unavailable'))
          : stats('child-layout', [
              { executionId: 'c1', at: T + 1600, durationMs: 200 },
            ]),
      ),
      listAgentTrace: vi.fn(async () =>
        agentTrace([agentInvocation('task-1', 'child-layout', 'Worker')]),
      ),
    });

    const bootstrap = await readManagedTrajectoryBootstrap(
      provider,
      'sess-parent',
      { clientId: 'c1' },
    );
    const trajectory = buildTrajectory(
      projectTrajectoryWindow(bootstrap.page.events),
    );
    const layout = buildTrajectoryLayout(trajectory);
    const parentTool = trajectory.rows.find(
      (r): r is TrajectoryToolRow => r.kind === 'tool' && r.depth === 0,
    );
    expect(parentTool?.subagentSummary).toMatchObject({
      requests: 1,
      tools: 0,
    });
    expect(trajectory.rows.some((r) => r.depth > 0)).toBe(true);
    expect([...layout.unresolvedParents]).toEqual([]);
  });
});

describe('PR review findings: child tool details routing', () => {
  function details(output: string) {
    return {
      input: { file_path: 'src/app.ts' },
      inputStatus: 'available' as const,
      output,
      error: null,
      truncated: false,
      resultStatus: 'available' as const,
      mediaOmitted: false,
      shellResult: null,
    };
  }

  it('decodes child target directly from the persisted scoped row id without an eviction-prone map', async () => {
    const get = vi.fn(async () => details('child output'));
    const load = managedToolDetailsLoader(
      { get },
      'sess-parent',
      'client-1',
      '[cut]',
      { stripTurnPrefix: false },
    );
    const signal = new AbortController().signal;

    const scopedId = childScopedItemId('child47', 'item0');
    await expect(load(scopedId, signal)).resolves.toMatchObject({
      rawOutput: 'child output',
    });
    expect(get).toHaveBeenCalledWith('child47', 'item0', {
      clientId: 'client-1',
      signal,
    });
  });

  it('never sends a malformed synthetic child id to the parent session', async () => {
    const get = vi.fn(async () => details('parent output'));
    const load = managedToolDetailsLoader(
      { get },
      'sess-parent',
      'client-1',
      '[cut]',
      { stripTurnPrefix: false },
    );
    const signal = new AbortController().signal;

    await expect(load('managed-child:item:broken', signal)).resolves.toEqual(
      {},
    );
    await expect(
      load('managed-child:seg:child:item:part', signal),
    ).resolves.toEqual({});
    expect(get).not.toHaveBeenCalled();

    await expect(load('item-parent', signal)).resolves.toMatchObject({
      rawOutput: 'parent output',
    });
    expect(get).toHaveBeenCalledWith('sess-parent', 'item-parent', {
      clientId: 'client-1',
      signal,
    });
  });

  it('uses deterministic unique child call ids when a child reuses a call id across items', async () => {
    const scopedA = childScopedCallId('child', 'call_1', 'item:item-a');
    const scopedB = childScopedCallId('child', 'call_1', 'item:item-b');
    expect(scopedA).not.toBe(scopedB);
    expect(scopedA).not.toBe(childScopedCallId('child', 'call_1'));
  });
});
