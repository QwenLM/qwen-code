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
  buildSafeSubagentId,
  childScopedCallId,
  decodeChildScopedItemId,
  MAX_SUBAGENT_CHILDREN_PER_PAGE,
  normalizeSubagentLabel,
} from './managed-trajectory-subagents';
import { buildTrajectory } from '../../trajectory/buildTrajectory';
import { projectTrajectoryWindow } from '../../trajectory/projectTrajectoryWindow';
import { buildTimeline } from '../../trajectory/buildTimeline';
import { analyzeTrajectory } from '../../trajectory/trajectory-analysis';
import type {
  TrajectoryMessageRow,
  TrajectoryRequestRow,
  TrajectoryToolRow,
} from '../../trajectory/types';

type Schemas = components['schemas'];
type ToolsPage = Schemas['ManagedActivityToolsPage'];
type Invocation = Schemas['ManagedActivityInvocation'];
type AgentTrace = Schemas['ManagedDiagnosticAgentTrace'];
type AgentInvocation = Schemas['ManagedDiagnosticAgentInvocation'];

const BASE_TIME = 1_700_000_000_000;

function event(
  id: number,
  type: ManagedAgentSessionEvent['type'],
  data: Record<string, unknown>,
  at = BASE_TIME + id * 100,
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
  text: string,
  at = BASE_TIME + id * 100,
  sessionId = 'sess-parent',
): ManagedAgentSessionEvent {
  return event(
    id,
    'accepted',
    { itemId, prompt: [{ type: 'text', text }] },
    at,
    sessionId,
  );
}

function toolPair(
  startId: number,
  itemId: string,
  toolCallId: string,
  toolName: string,
  opts: {
    title?: string;
    startAt?: number;
    endAt?: number;
    sessionId?: string;
  } = {},
): ManagedAgentSessionEvent[] {
  const sid = opts.sessionId ?? 'sess-parent';
  const startAt = opts.startAt ?? BASE_TIME + startId * 100;
  const endAt = opts.endAt ?? startAt + 100;
  return [
    event(
      startId,
      'tool_requested',
      {
        itemId,
        toolCallId,
        toolName,
        ...(opts.title ? { title: opts.title } : {}),
      },
      startAt,
      sid,
    ),
    event(
      startId + 1,
      'tool_completed',
      { itemId, toolCallId, toolName, status: 'completed' },
      endAt,
      sid,
    ),
  ];
}

function invocation(
  functionCallId: string,
  toolName: string,
  overrides: Partial<Invocation> = {},
): Invocation {
  return {
    invocationId: `inv-${functionCallId}`,
    assistantMessageId: 'msg-1',
    callIndex: 0,
    functionCallId,
    toolName,
    requestedAt: BASE_TIME + 200,
    execution: 'success',
    measurements: { executionDurationMs: '50' },
    ...overrides,
  };
}

function toolsPage(items: Invocation[]): ToolsPage {
  return {
    kind: 'tools',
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

function agentTrace(
  items: AgentInvocation[],
  overrides: Partial<AgentTrace> = {},
): AgentTrace {
  return {
    items,
    hasMore: false,
    nextCursor: null,
    partial: false,
    ...overrides,
  };
}

function agentInvocation(
  taskId: string,
  childSessionId: string,
  description: string | null = 'Explore auth',
  parentSessionId = 'sess-parent',
): AgentInvocation {
  return {
    taskId,
    parentSessionId,
    childSessionId,
    description,
    state: 'settled',
    runtimeState: 'completed',
    createdAt: BASE_TIME + 150,
    startedAt: BASE_TIME + 160,
    settledAt: BASE_TIME + 900,
    predecessorTaskId: null,
  };
}

function statsSnapshot(
  sessionId: string,
  recent: Array<{
    executionId: string;
    at: number;
    durationMs: number;
    ttftMs?: number | null;
    outcome?: 'success' | 'error';
    source?: string;
  }>,
  overrides: Partial<{
    totalRequests: number;
    promptTokens: number;
    candidateTokens: number;
    samplesTruncated: boolean;
  }> = {},
): ManagedDiagnosticStats {
  const totalRequests = overrides.totalRequests ?? recent.length;
  const bucket = {
    requests: {
      total: totalRequests,
      success: totalRequests,
      error: 0,
      aborted: 0,
    },
    tokens: {
      prompt: overrides.promptTokens ?? 100,
      candidates: overrides.candidateTokens ?? 20,
      cached: 0,
    },
    usageKnown: {
      prompt: totalRequests,
      candidates: totalRequests,
      cached: 0,
    },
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
      updatedAt: BASE_TIME + 2000,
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
        source: s.source ?? 'main',
        modelKey: 'm1',
        truncated: false,
        promptId: null,
        errorCode: null,
      })),
      samplesTruncated: overrides.samplesTruncated ?? false,
      overflow: null,
    },
  } as unknown as ManagedDiagnosticStats;
}

function makeProvider(mocks: {
  getTranscript: ManagedAgentProvider['getTranscript'];
  listActivity?: NonNullable<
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
    storageKey: 'test-managed',
    getTranscript: mocks.getTranscript,
    subscribeEvents: vi.fn(),
    diagnostics: {
      ...(mocks.listActivity ? { listActivity: mocks.listActivity } : {}),
      ...(mocks.getStatistics ? { getStatistics: mocks.getStatistics } : {}),
      ...(mocks.listAgentTrace ? { listAgentTrace: mocks.listAgentTrace } : {}),
    },
    ...(mocks.getTask ? { tasks: { get: mocks.getTask } } : {}),
  } as unknown as ManagedAgentProvider;
}

describe('managed trajectory subagent helpers', () => {
  it('normalizes labels by stripping hashes, collapsing whitespace, and capping length', () => {
    expect(
      normalizeSubagentLabel('  Explore #auth\n  module  ', 'subagent'),
    ).toBe('Explore auth module');
    expect(normalizeSubagentLabel('   ', 'workflow')).toBe('workflow');
    const normalized = normalizeSubagentLabel('a'.repeat(60), 'subagent');
    expect(normalized).toHaveLength(48);
    expect(normalized.endsWith('…')).toBe(true);
  });

  it('disambiguates hyphenated labels when a suffix matches another parent call id', () => {
    expect(buildSafeSubagentId('a-b', 'c', new Set(['c', 'b-c']))).toEqual({
      label: 'a b',
      subagentId: 'a b-c',
    });
    expect(
      buildSafeSubagentId(
        'code-reviewer',
        'call_agent_1',
        new Set(['call_agent_1']),
      ),
    ).toEqual({
      label: 'code-reviewer',
      subagentId: 'code-reviewer-call_agent_1',
    });
  });
});

describe('managed trajectory subagent hierarchy projection', () => {
  it('makes zero subagent lookup calls when a page has no candidate taskIds', async () => {
    const listAgentTrace = vi.fn();
    const getTask = vi.fn();
    const getTranscript = vi.fn(async () =>
      pageOf([
        userEv(1, 'u1', 'Run shell'),
        ...toolPair(2, 't1', 'call_sh', 'run_shell_command', {
          title: 'npm test',
        }),
      ]),
    );
    const provider = makeProvider({
      getTranscript,
      listActivity: vi.fn(async () =>
        toolsPage([
          invocation('call_sh', 'run_shell_command', {
            taskId: 'task_shell_1',
          }),
        ]),
      ),
      listAgentTrace,
      getTask,
    });

    await readManagedTrajectoryBootstrap(provider, 'sess-parent', {
      clientId: 'c1',
    });

    expect(listAgentTrace).not.toHaveBeenCalled();
    expect(getTask).not.toHaveBeenCalled();
    expect(getTranscript).toHaveBeenCalledTimes(1);
  });

  it('projects a child_agent run at depth 1 chronologically before the parent follow-up request', async () => {
    const parentTranscript = pageOf([
      userEv(1, 'u1', 'Audit auth', BASE_TIME + 1000),
      ...toolPair(2, 'item-agent', 'call_agent_1', 'agent', {
        title: 'Explore auth',
        startAt: BASE_TIME + 1500,
        endAt: BASE_TIME + 5000,
      }),
      event(
        4,
        'assistant_delta',
        { itemId: 'a-final', text: 'Auth audit complete.' },
        BASE_TIME + 5600,
      ),
    ]);

    const childTranscript = pageOf([
      userEv(1, 'cu1', 'Check auth.ts', BASE_TIME + 1600, 'sess-child-1'),
      ...toolPair(2, 'item-child-read', 'call_read', 'read_file', {
        title: 'Read src/auth.ts',
        startAt: BASE_TIME + 2000,
        endAt: BASE_TIME + 2100,
        sessionId: 'sess-child-1',
      }),
      event(
        4,
        'assistant_delta',
        { itemId: 'ca1', text: 'Found 3 callers of verifyToken.' },
        BASE_TIME + 3000,
        'sess-child-1',
      ),
    ]);

    const provider = makeProvider({
      getTranscript: vi.fn(async (sid) =>
        sid === 'sess-parent' ? parentTranscript : childTranscript,
      ),
      listActivity: vi.fn(async (sid) =>
        sid === 'sess-parent'
          ? toolsPage([
              invocation('call_agent_1', 'agent', {
                taskId: 'task_agent_1',
                requestedAt: BASE_TIME + 1500,
                measurements: { executionDurationMs: '3500' },
              }),
            ])
          : toolsPage([
              invocation('call_read', 'read_file', {
                requestedAt: BASE_TIME + 2000,
                measurements: { executionDurationMs: '80' },
              }),
            ]),
      ),
      getStatistics: vi.fn(async (sid) =>
        sid === 'sess-parent'
          ? statsSnapshot('sess-parent', [
              {
                executionId: 'p-req-1',
                at: BASE_TIME + 1450,
                durationMs: 400,
                ttftMs: 120,
              },
              {
                executionId: 'p-req-2',
                at: BASE_TIME + 5500,
                durationMs: 450,
                ttftMs: 100,
              },
            ])
          : statsSnapshot(
              'sess-child-1',
              [
                {
                  executionId: 'c-req-1',
                  at: BASE_TIME + 1950,
                  durationMs: 250,
                  ttftMs: 80,
                },
                {
                  executionId: 'c-req-2',
                  at: BASE_TIME + 2950,
                  durationMs: 170,
                  ttftMs: 60,
                },
                {
                  executionId: 'c-hook-1',
                  at: BASE_TIME + 2500,
                  durationMs: 999,
                  source: 'hook',
                },
                {
                  executionId: 'c-comp-1',
                  at: BASE_TIME + 2600,
                  durationMs: 888,
                  source: 'compression',
                },
              ],
              { totalRequests: 1, promptTokens: 9999, candidateTokens: 888 },
            ),
      ),
      listAgentTrace: vi.fn(async () =>
        agentTrace([
          agentInvocation('task_agent_1', 'sess-child-1', 'Explore auth'),
        ]),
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

    // Child's `accepted` prompt must NOT open a second top-level turn.
    expect(trajectory.turns).toHaveLength(1);
    expect(trajectory.turns[0]?.toolCount).toBe(1);

    expect(trajectory.rows.map((r) => `${r.kind}:d${r.depth}`)).toEqual([
      'user:d0',
      'request:d0',
      'tool:d0',
      'request:d1',
      'tool:d1',
      'request:d1',
      'message:d1',
      'request:d0',
      'message:d0',
    ]);

    const parentTool = trajectory.rows[2] as TrajectoryToolRow;
    expect(parentTool.block.subagentType).toBe('Explore auth');
    expect(parentTool.subagentSummary).toEqual({
      requests: 2,
      tools: 1,
      requestMs: 420,
    });

    const childReq1 = trajectory.rows[3] as TrajectoryRequestRow;
    expect(childReq1.subagentId).toBe('Explore auth-call_agent_1');
    expect(childReq1.parentToolCallId).toBe('call_agent_1');
    expect(childReq1.usage).toBeUndefined();

    // Parent main request must not be contaminated by child tokens.
    expect((trajectory.rows[1] as TrajectoryRequestRow).usage).toBeUndefined();

    const childTool = trajectory.rows[4] as TrajectoryToolRow;
    expect(childTool.block.toolName).toBe('read_file');
    expect(childTool.block.parentToolCallId).toBe('call_agent_1');
    expect(childTool.block.subagentType).toBeUndefined();
    expect(childTool.block.toolCallId).toBe(
      childScopedCallId('sess-child-1', 'call_read'),
    );
    expect(childTool.timing?.durationMs).toBe(80);

    const childReply = trajectory.rows[6] as TrajectoryMessageRow;
    expect(childReply.block.text).toBe('Found 3 callers of verifyToken.');
    expect(childReply.block.parentToolCallId).toBe('call_agent_1');

    // Timeline places subagent requests on Lane 2.
    const timeline = buildTimeline(trajectory, { mode: 'clock' });
    expect(timeline?.spans.filter((s) => s.lane === 2)).toHaveLength(2);

    expect(
      decodeChildScopedItemId(childTool.block.sourceRecordIds?.[0] ?? ''),
    ).toEqual({
      sessionId: 'sess-child-1',
      itemId: 'item-child-read',
    });
  });

  it('falls back to tasks.get for workflow runs and rejects non-child or self-referencing tasks', async () => {
    const provider = makeProvider({
      getTranscript: vi.fn(async (sid) =>
        sid === 'sess-parent'
          ? pageOf([
              userEv(1, 'u1', 'Run workflow'),
              ...toolPair(2, 'tw', 'call_wf', 'workflow', {
                title: 'Deploy workflow',
              }),
              ...toolPair(4, 'tself', 'call_self', 'agent'),
            ])
          : pageOf([
              event(
                1,
                'assistant_delta',
                { itemId: 'wf-msg', text: 'Workflow finished.' },
                BASE_TIME + 400,
                'sess-wf-1',
              ),
            ]),
      ),
      listActivity: vi.fn(async (sid) =>
        sid === 'sess-parent'
          ? toolsPage([
              invocation('call_wf', 'workflow', { taskId: 'task_wf_1' }),
              invocation('call_self', 'agent', { taskId: 'task_self' }),
            ])
          : toolsPage([]),
      ),
      listAgentTrace: vi.fn(async () =>
        agentTrace([agentInvocation('task_self', 'sess-parent', 'Loop')]),
      ),
      getTask: vi.fn(async (_sid, taskId) =>
        taskId === 'task_wf_1'
          ? {
              id: 'task_wf_1',
              kind: 'workflow',
              state: 'settled',
              childSessionId: 'sess-wf-1',
            }
          : {
              id: 'task_self',
              kind: 'child_agent',
              state: 'settled',
              childSessionId: 'sess-parent',
            },
      ) as NonNullable<ManagedAgentProvider['tasks']>['get'],
    });

    const bootstrap = await readManagedTrajectoryBootstrap(
      provider,
      'sess-parent',
      { clientId: 'c1' },
    );
    const trajectory = buildTrajectory(
      projectTrajectoryWindow(bootstrap.page.events),
    );

    const wfTool = trajectory.rows.find(
      (r): r is TrajectoryToolRow =>
        r.kind === 'tool' && r.block.toolCallId === 'call_wf',
    );
    expect(wfTool?.block.subagentType).toBe('workflow');

    const childMsg = trajectory.rows.find(
      (r): r is TrajectoryMessageRow => r.kind === 'message' && r.depth === 1,
    );
    expect(childMsg?.block.text).toBe('Workflow finished.');
    expect(childMsg?.block.parentToolCallId).toBe('call_wf');

    const selfTool = trajectory.rows.find(
      (r): r is TrajectoryToolRow =>
        r.kind === 'tool' && r.block.toolCallId === 'call_self',
    );
    expect(selfTool?.block.subagentType).toBeUndefined();
  });

  it('isolates colliding raw toolCallIds across parent, sibling children, and prepended older pages', async () => {
    const olderParent = pageOf([
      userEv(1, 'u0', 'Turn 0'),
      ...toolPair(2, 'item-old-1', 'call_1', 'read_file', {
        title: 'Old parent read',
      }),
    ]);
    const latestParent = pageOf(
      [
        userEv(4, 'u1', 'Turn 1'),
        ...toolPair(5, 'item-a1', 'call_agent_1', 'agent'),
        ...toolPair(7, 'item-a2', 'call_agent_2', 'agent'),
      ],
      'cur-older',
    );
    const makeChild = (childId: string, title: string) =>
      pageOf(
        toolPair(1, 'item_1', 'call_1', 'read_file', {
          title,
          startAt: BASE_TIME + 600,
          endAt: BASE_TIME + 700,
          sessionId: childId,
        }),
      );

    const provider = makeProvider({
      getTranscript: vi.fn(async (sid, opts) => {
        if (sid === 'sess-parent') {
          return opts?.before === 'cur-older' ? olderParent : latestParent;
        }
        return sid === 'child-a'
          ? makeChild('child-a', 'Child A read')
          : makeChild('child-b', 'Child B read');
      }),
      listActivity: vi.fn(async (sid) => {
        if (sid === 'sess-parent') {
          return toolsPage([
            invocation('call_1', 'read_file', {
              measurements: { executionDurationMs: '11' },
            }),
            invocation('call_agent_1', 'agent', { taskId: 't-a' }),
            invocation('call_agent_2', 'agent', { taskId: 't-b' }),
          ]);
        }
        return toolsPage([
          invocation('call_1', 'read_file', {
            measurements: {
              executionDurationMs: sid === 'child-a' ? '22' : '33',
            },
          }),
        ]);
      }),
      listAgentTrace: vi.fn(async () =>
        agentTrace([
          agentInvocation('t-a', 'child-a', 'Alpha'),
          agentInvocation('t-b', 'child-b', 'Beta'),
        ]),
      ),
    });

    const client = createManagedTrajectoryTranscriptClient(provider, {
      clientId: 'c1',
    });
    const pageLatest = await client.getSessionTranscriptPage('sess-parent', {});
    const pageOlder = await client.getSessionTranscriptPage('sess-parent', {
      cursor: pageLatest.nextCursor,
    });

    const trajectory = buildTrajectory(
      projectTrajectoryWindow([...pageOlder.events, ...pageLatest.events]),
    );

    const readTools = trajectory.rows.filter(
      (r): r is TrajectoryToolRow =>
        r.kind === 'tool' && r.block.toolName === 'read_file',
    );
    expect(
      readTools.map((r) => ({
        depth: r.depth,
        title: r.block.title,
        parent: r.block.parentToolCallId,
        ms: r.timing?.durationMs,
      })),
    ).toEqual([
      { depth: 0, title: 'Old parent read', parent: undefined, ms: 11 },
      { depth: 1, title: 'Child A read', parent: 'call_agent_1', ms: 22 },
      { depth: 1, title: 'Child B read', parent: 'call_agent_2', ms: 33 },
    ]);
  });

  it('handles hash-containing parentCallIds, immediate child failures, child compactions, and unmeasured spawning calls', async () => {
    const provider = makeProvider({
      getTranscript: vi.fn(async (sid) => {
        if (sid === 'sess-parent') {
          return pageOf([
            userEv(1, 'u1', 'Go'),
            event(2, 'tool_requested', {
              itemId: 'ta',
              toolCallId: 'call#hash',
              toolName: 'agent',
            }),
            event(3, 'tool_requested', {
              itemId: 'tb',
              toolCallId: 'call_compact_child',
              toolName: 'agent',
            }),
          ]);
        }
        if (sid === 'child-fail') {
          return pageOf([
            userEv(1, 'cu', 'Fail fast', BASE_TIME + 500, 'child-fail'),
          ]);
        }
        return pageOf([
          event(
            1,
            'context_compacted',
            {
              itemId: 'child-cmp-1',
              contextCompression: {
                phase: 'done',
                result: {
                  originalTokenCount: 500,
                  newTokenCount: 120,
                  originalTokenCountIsEstimated: false,
                  newTokenCountIsEstimated: true,
                },
              },
            },
            BASE_TIME + 600,
            'child-compact',
          ),
          event(
            2,
            'tool_requested',
            { itemId: 'ct1', toolCallId: 'call_c', toolName: 'glob' },
            BASE_TIME + 700,
            'child-compact',
          ),
        ]);
      }),
      listActivity: vi.fn(async (sid) => {
        if (sid === 'sess-parent') {
          return toolsPage([
            invocation('call#hash', 'agent', {
              taskId: 't-fail',
              measurements: null,
              execution: 'pending',
            }),
            invocation('call_compact_child', 'agent', {
              taskId: 't-compact',
              measurements: null,
              execution: 'pending',
            }),
          ]);
        }
        return sid === 'child-compact'
          ? toolsPage([
              invocation('call_c', 'glob', {
                measurements: { executionDurationMs: '40' },
              }),
            ])
          : toolsPage([]);
      }),
      getStatistics: vi.fn(async (sid) =>
        sid === 'child-fail'
          ? statsSnapshot('child-fail', [
              {
                executionId: 'fail-1',
                at: BASE_TIME + 550,
                durationMs: 90,
                outcome: 'error',
              },
            ])
          : statsSnapshot(sid, []),
      ),
      listAgentTrace: vi.fn(async () =>
        agentTrace([
          agentInvocation('t-fail', 'child-fail', 'Fail #fast'),
          agentInvocation('t-compact', 'child-compact', 'Compact child'),
        ]),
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

    const hashTool = trajectory.rows.find(
      (r): r is TrajectoryToolRow =>
        r.kind === 'tool' && r.block.toolCallId === 'call#hash',
    );
    expect(hashTool?.subagentSummary).toEqual({
      requests: 1,
      tools: 0,
      requestMs: 90,
    });

    const failedChildReq = trajectory.rows.find(
      (r): r is TrajectoryRequestRow => r.kind === 'request' && r.depth === 1,
    );
    expect(failedChildReq?.status).toBe('error');
    expect(failedChildReq?.parentToolCallId).toBe('call#hash');

    const compactParent = trajectory.rows.find(
      (r): r is TrajectoryToolRow =>
        r.kind === 'tool' && r.block.toolCallId === 'call_compact_child',
    );
    expect(compactParent?.subagentSummary).toEqual({
      requests: 0,
      tools: 1,
      requestMs: 0,
    });

    // Child compaction row stays depth 1 and MUST NOT pollute main Context trend.
    expect(analyzeTrajectory(trajectory.rows).context).toEqual([]);
  });

  it('caps child fetches per page, deduplicates shared childSessionIds, and degrades cleanly on child errors', async () => {
    const total = MAX_SUBAGENT_CHILDREN_PER_PAGE + 3;
    const parentEvents: ManagedAgentSessionEvent[] = [
      userEv(1, 'u1', 'Fan out'),
    ];
    const parentInvocations: Invocation[] = [];
    const traceItems: AgentInvocation[] = [];

    for (let i = 0; i < total; i += 1) {
      const callId = `call_a_${i}`;
      const taskId = `task_${i}`;
      parentEvents.push(
        event(i + 2, 'tool_requested', {
          itemId: `item-${i}`,
          toolCallId: callId,
          toolName: 'agent',
        }),
      );
      parentInvocations.push(invocation(callId, 'agent', { taskId }));
      traceItems.push(
        agentInvocation(taskId, i === 1 ? 'child-0' : `child-${i}`, `W${i}`),
      );
    }

    const fetchedChildren: string[] = [];
    const provider = makeProvider({
      getTranscript: vi.fn(async (sid) => {
        if (sid === 'sess-parent') return pageOf(parentEvents);
        fetchedChildren.push(sid);
        if (sid === 'child-2') throw new Error('child forbidden');
        return pageOf([
          event(
            1,
            'assistant_delta',
            { itemId: `m-${sid}`, text: `Done ${sid}` },
            BASE_TIME + 500,
            sid,
          ),
        ]);
      }),
      listActivity: vi.fn(async (sid) =>
        sid === 'sess-parent' ? toolsPage(parentInvocations) : toolsPage([]),
      ),
      listAgentTrace: vi.fn(async () => agentTrace(traceItems)),
    });

    const bootstrap = await readManagedTrajectoryBootstrap(
      provider,
      'sess-parent',
      { clientId: 'c1' },
    );
    const trajectory = buildTrajectory(
      projectTrajectoryWindow(bootstrap.page.events),
    );

    expect(fetchedChildren).toHaveLength(MAX_SUBAGENT_CHILDREN_PER_PAGE);
    expect(new Set(fetchedChildren).size).toBe(MAX_SUBAGENT_CHILDREN_PER_PAGE);
    expect(
      trajectory.rows.filter((r) => r.kind === 'message' && r.depth === 1),
    ).toHaveLength(MAX_SUBAGENT_CHILDREN_PER_PAGE - 1);
  });

  it('caps listAgentTrace pagination at AGENT_TRACE_PAGE_BUDGET across advancing cursors', async () => {
    const listAgentTrace = vi
      .fn()
      .mockResolvedValueOnce(
        agentTrace([], { hasMore: true, nextCursor: 'page-2' }),
      )
      .mockResolvedValueOnce(
        agentTrace([agentInvocation('t-2', 'child-p2', 'Page 2 worker')], {
          hasMore: true,
          nextCursor: 'page-3',
        }),
      )
      .mockResolvedValueOnce(
        agentTrace([agentInvocation('t-3', 'child-p3', 'Page 3 worker')], {
          hasMore: true,
          nextCursor: 'page-4',
        }),
      );
    const provider = makeProvider({
      getTranscript: vi.fn(async (sid) =>
        sid === 'sess-parent'
          ? pageOf([
              userEv(1, 'u1', 'Go'),
              event(2, 'tool_requested', {
                itemId: 'ta2',
                toolCallId: 'call_p2',
                toolName: 'agent',
              }),
              event(3, 'tool_requested', {
                itemId: 'ta3',
                toolCallId: 'call_p3',
                toolName: 'agent',
              }),
            ])
          : pageOf([
              event(
                1,
                'assistant_delta',
                { itemId: `m-${sid}`, text: `From ${sid}` },
                BASE_TIME + 500,
                sid,
              ),
            ]),
      ),
      listActivity: vi.fn(async (sid) =>
        sid === 'sess-parent'
          ? toolsPage([
              invocation('call_p2', 'agent', { taskId: 't-2' }),
              invocation('call_p3', 'agent', { taskId: 't-3' }),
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
    expect(listAgentTrace).toHaveBeenCalledTimes(2);
    expect(listAgentTrace.mock.calls[0]?.[1]?.cursor).toBeUndefined();
    expect(listAgentTrace.mock.calls[1]?.[1]?.cursor).toBe('page-2');

    const rows = buildTrajectory(
      projectTrajectoryWindow(bootstrap.page.events),
    ).rows;
    expect(
      rows.some(
        (r) =>
          r.kind === 'message' &&
          r.depth === 1 &&
          r.block.text === 'From child-p2',
      ),
    ).toBe(true);
    expect(
      rows.some(
        (r) =>
          r.kind === 'message' &&
          r.depth === 1 &&
          r.block.text === 'From child-p3',
      ),
    ).toBe(false);
  });
});
