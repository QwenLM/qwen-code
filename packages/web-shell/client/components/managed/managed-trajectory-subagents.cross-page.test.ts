import { describe, expect, it, vi } from 'vitest';
import type { components } from './generated/managed-agent-api';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionEvent,
  ManagedAgentSessionTranscript,
} from './managed-agent-provider';
import { createManagedTrajectoryTranscriptClient } from './managed-trajectory';
import { buildTrajectory } from '../../trajectory/buildTrajectory';
import { projectTrajectoryWindow } from '../../trajectory/projectTrajectoryWindow';
import type { TrajectoryToolRow } from '../../trajectory/types';

type Schemas = components['schemas'];
type Invocation = Schemas['ManagedActivityInvocation'];
type AgentInvocation = Schemas['ManagedDiagnosticAgentInvocation'];

const T = 1_700_000_000_000;
const PARENT = 'sess-parent';
const TURNS = 101;

function ev(
  id: number,
  type: ManagedAgentSessionEvent['type'],
  data: Record<string, unknown>,
  at: number,
  sessionId = PARENT,
): ManagedAgentSessionEvent {
  return { id, sessionId, type, at, data };
}

const events: ManagedAgentSessionEvent[] = [];
for (let i = 1; i <= TURNS; i += 1) {
  const base = T + i * 1000;
  const itemId = `item_t${i}`;
  const callId = i === 1 || i === TURNS ? 'call_shared' : `call_${i}`;
  const toolName =
    i === 1 || i === TURNS || (i >= 73 && i <= 84) ? 'agent' : 'read_file';
  events.push(
    ev(
      i * 3 - 2,
      'accepted',
      { itemId: `item_u${i}`, prompt: [{ type: 'text', text: `turn ${i}` }] },
      base,
    ),
    ev(
      i * 3 - 1,
      'tool_requested',
      { itemId, toolCallId: callId, toolName, title: `Agent ${i}` },
      base + 100,
    ),
    ev(
      i * 3,
      'tool_completed',
      { itemId, toolCallId: callId, toolName, status: 'completed' },
      base + 200,
    ),
  );
}

const transcriptPages: ManagedAgentSessionEvent[][] = [];
for (let end = events.length; end > 0; end -= 100) {
  transcriptPages.unshift(events.slice(Math.max(0, end - 100), end));
}

const activityEntries: Invocation[] = [];
for (let i = TURNS; i >= 1; i -= 1) {
  const callId = i === 1 || i === TURNS ? 'call_shared' : `call_${i}`;
  const toolName =
    i === 1 || i === TURNS || (i >= 73 && i <= 84) ? 'agent' : 'read_file';
  const duration =
    i === 1 ? '11' : i === TURNS ? '777' : i >= 73 && i <= 84 ? '5' : '3';
  const taskId =
    i === TURNS ? 'task_101' : i >= 73 && i <= 84 ? `task_${i}` : null;
  activityEntries.push({
    invocationId: `inv-${i}`,
    assistantMessageId: `msg-${i}`,
    ordinal: 0,
    toolName,
    functionCallId: callId,
    providerCallId: null,
    executionCallId: `exec-${i}`,
    taskId,
    toolKind: 'builtin',
    serverId: null,
    admission: 'allowed',
    execution: 'success',
    delivery: 'complete',
    capture: 'complete',
    file: null,
    skill: null,
    requestSequence: String(i),
    requestedAt: T + i * 1000 + 100,
    measurements: {
      sourceSequence: String(i),
      availability: 'available',
      executionDurationMs: duration,
      file: null,
    },
  });
}

function toolsPage(
  items: Invocation[],
  hasMore: boolean,
  nextCursor: string | null,
) {
  return {
    schemaVersion: 1,
    sessionId: PARENT,
    scope: 'self' as const,
    readRevision: '9',
    coverageStartSequence: '1',
    coveredThroughSequence: '400',
    startedAt: T,
    availability: 'available' as const,
    coverageReasons: [],
    kind: 'tools' as const,
    items,
    hasMore,
    nextCursor,
  };
}

function agentTrace(items: AgentInvocation[]) {
  return { items, hasMore: false, nextCursor: null, partial: false };
}

function childTranscript(
  childSessionId: string,
): ManagedAgentSessionTranscript {
  const text =
    childSessionId === 'child_101'
      ? 'TURN101_CHILD_LEAK'
      : `Child ${childSessionId} reply`;
  return {
    events: [
      ev(
        1,
        'accepted',
        { itemId: 'cu1', prompt: [{ type: 'text', text: 'go' }] },
        T + 500,
        childSessionId,
      ),
      ev(
        2,
        'assistant_delta',
        { itemId: 'ca1', text },
        T + 600,
        childSessionId,
      ),
    ],
    olderCursor: null,
    lastEventId: 2,
  };
}

function toolRowByTitle(
  rows: readonly unknown[],
  title: string,
): TrajectoryToolRow | undefined {
  return (rows as TrajectoryToolRow[]).find(
    (row) => row.kind === 'tool' && row.block.title === title,
  );
}

describe('managed trajectory cross-page activity binding', () => {
  it('keeps same-name reused call ids bound to their own transcript pages and respects the child cap', async () => {
    const childFetchCalls: string[] = [];
    const getTranscript = vi.fn(
      async (sid: string, opts?: { before?: string }) => {
        if (sid === PARENT) {
          const pageIndex =
            opts?.before === undefined
              ? transcriptPages.length - 1
              : Number(opts.before.replace('page-', ''));
          const page = transcriptPages[pageIndex]!;
          const olderCursor = pageIndex > 0 ? `page-${pageIndex - 1}` : null;
          return {
            events: page,
            olderCursor,
            lastEventId: page.at(-1)?.id ?? 0,
          };
        }
        childFetchCalls.push(sid);
        return childTranscript(sid);
      },
    );
    const listActivity = vi.fn(
      async (sid: string, opts?: { cursor?: string }) => {
        if (sid !== PARENT) return toolsPage([], false, null);
        if (opts?.cursor === undefined) {
          return toolsPage(activityEntries.slice(0, 100), true, 'act-2');
        }
        if (opts.cursor === 'act-2') {
          return toolsPage(activityEntries.slice(100), false, null);
        }
        return toolsPage([], false, null);
      },
    );
    const listAgentTrace = vi.fn(async () =>
      agentTrace([
        ...Array.from({ length: 12 }, (_, index) => {
          const i = 73 + index;
          return {
            taskId: `task_${i}`,
            parentSessionId: PARENT,
            childSessionId: `child_${i}`,
            description: `Worker ${i}`,
            state: 'settled',
            runtimeState: 'completed',
            createdAt: T + i * 1000,
            startedAt: T + i * 1000 + 10,
            settledAt: T + i * 1000 + 50,
            predecessorTaskId: null,
          };
        }),
        {
          taskId: 'task_101',
          parentSessionId: PARENT,
          childSessionId: 'child_101',
          description: 'Should be capped',
          state: 'settled',
          runtimeState: 'completed',
          createdAt: T + TURNS * 1000,
          startedAt: T + TURNS * 1000 + 10,
          settledAt: T + TURNS * 1000 + 50,
          predecessorTaskId: null,
        },
      ]),
    );
    const provider = {
      storageKey: 'cross-page-binding',
      getTranscript,
      subscribeEvents: vi.fn(),
      diagnostics: {
        listActivity,
        listAgentTrace,
      },
    } as unknown as ManagedAgentProvider;

    const client = createManagedTrajectoryTranscriptClient(provider, {
      clientId: 'c1',
    });
    const pages: Array<{
      events: ManagedAgentSessionEvent[];
      nextCursor?: string;
    }> = [];
    let cursor: string | undefined;
    do {
      const page = await client.getSessionTranscriptPage(
        PARENT,
        cursor !== undefined ? { cursor } : {},
      );
      pages.push(page);
      cursor = page.nextCursor;
    } while (cursor !== undefined);

    expect(pages).toHaveLength(4);
    // Latest page fills the 12-child projection cap; the newest task is capped
    // and its child session must not be fetched yet.
    expect(childFetchCalls).toHaveLength(12);
    expect(childFetchCalls).not.toContain('child_101');

    const latest = buildTrajectory(projectTrajectoryWindow(pages[0]!.events));
    const latestTool101 = toolRowByTitle(latest.rows, `Agent ${TURNS}`);
    expect(latestTool101?.timing?.durationMs).toBe(777);

    const oldest = buildTrajectory(
      projectTrajectoryWindow(pages[pages.length - 1]!.events),
    );
    const oldestTool1 = toolRowByTitle(oldest.rows, 'Agent 1');
    expect(oldestTool1?.timing?.durationMs).toBe(11);
    expect(oldestTool1?.block.subagentType).toBeUndefined();
    expect(oldestTool1?.subagentSummary).toBeUndefined();
    expect(oldest.rows.some((row) => row.depth > 0)).toBe(false);

    for (const page of pages) {
      const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
      expect(
        trajectory.rows.some(
          (row) =>
            row.kind === 'message' &&
            row.block.text.includes('TURN101_CHILD_LEAK'),
        ),
      ).toBe(false);
      expect(
        trajectory.rows.filter(
          (row): row is TrajectoryToolRow =>
            row.kind === 'tool' && row.block.title === 'Agent 1',
        )[0]?.timing?.durationMs,
      ).not.toBe(777);
    }
  });
});
