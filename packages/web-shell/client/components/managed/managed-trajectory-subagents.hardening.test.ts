/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { DaemonEvent } from '@qwen-code/sdk/daemon';
import type { components } from './generated/managed-agent-api';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionEvent,
  ManagedAgentSessionTranscript,
} from './managed-agent-provider';
import {
  createManagedTrajectoryTranscriptClient,
  readManagedTrajectoryBootstrap,
} from './managed-trajectory';
import {
  createManagedToolTimingFrame,
  projectManagedSubagents,
  splicePlannedInsertions,
  type PlannedTrajectoryInsertion,
} from './managed-trajectory-subagents';
import { buildTrajectory } from '../../trajectory/buildTrajectory';
import { projectTrajectoryWindow } from '../../trajectory/projectTrajectoryWindow';
import type {
  TrajectoryMessageRow,
  TrajectoryToolRow,
} from '../../trajectory/types';

type Schemas = components['schemas'];
type Invocation = Schemas['ManagedActivityInvocation'];
type AgentInvocation = Schemas['ManagedDiagnosticAgentInvocation'];

const BASE = 1_700_000_000_000;

function ev(
  id: number,
  type: ManagedAgentSessionEvent['type'],
  data: Record<string, unknown>,
  at = BASE + id * 100,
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

function inv(
  functionCallId: string,
  taskId: string,
  requestedAt: number,
  ms = '100',
): Invocation {
  return {
    invocationId: `inv-${functionCallId}-${taskId}`,
    assistantMessageId: 'msg-1',
    ordinal: 0,
    functionCallId,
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

function traceItem(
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
    createdAt: BASE + 100,
    startedAt: BASE + 110,
    settledAt: BASE + 800,
    predecessorTaskId: null,
  };
}

describe('managed subagent hardening follow-ups', () => {
  it('isolates a throwing child projection without failing sibling children or the parent page', async () => {
    const malformedChildEvent: ManagedAgentSessionEvent = {
      id: 1,
      sessionId: 'child-bad',
      type: 'tool_requested',
      at: BASE + 300,
      data: {},
    };
    Object.defineProperty(malformedChildEvent, 'data', {
      enumerable: true,
      get() {
        throw new Error('corrupted child payload');
      },
    });

    const provider = {
      storageKey: 'hardening-throw',
      getTranscript: vi.fn(async (sid: string) => {
        if (sid === 'sess-parent') {
          return pageOf([
            ev(1, 'accepted', {
              itemId: 'u1',
              prompt: [{ type: 'text', text: 'Run two agents' }],
            }),
            ev(2, 'tool_requested', {
              itemId: 'item-bad',
              toolCallId: 'call_bad',
              toolName: 'agent',
            }),
            ev(3, 'tool_requested', {
              itemId: 'item-good',
              toolCallId: 'call_good',
              toolName: 'agent',
            }),
            ev(4, 'assistant_delta', { itemId: 'a1', text: 'Parent finished' }),
          ]);
        }
        if (sid === 'child-bad') return pageOf([malformedChildEvent]);
        return pageOf([
          ev(
            1,
            'assistant_delta',
            { itemId: 'cm1', text: 'Good child succeeded' },
            BASE + 500,
            'child-good',
          ),
        ]);
      }),
      subscribeEvents: vi.fn(),
      diagnostics: {
        listActivity: vi.fn(async (sid: string) =>
          sid === 'sess-parent'
            ? toolsPage([
                inv('call_bad', 'task-bad', BASE + 200, '90'),
                inv('call_good', 'task-good', BASE + 300, '120'),
              ])
            : toolsPage([]),
        ),
        listAgentTrace: vi.fn(async () => ({
          items: [
            traceItem('task-bad', 'child-bad', 'Broken child'),
            traceItem('task-good', 'child-good', 'Healthy child'),
          ],
          hasMore: false,
          nextCursor: null,
          partial: false,
        })),
      },
    } as unknown as ManagedAgentProvider;

    const bootstrap = await readManagedTrajectoryBootstrap(
      provider,
      'sess-parent',
      { clientId: 'c1' },
    );
    const trajectory = buildTrajectory(
      projectTrajectoryWindow(bootstrap.page.events),
    );

    const parentTools = trajectory.rows.filter(
      (r): r is TrajectoryToolRow => r.kind === 'tool' && r.depth === 0,
    );
    expect(parentTools).toHaveLength(2);
    const badParent = parentTools.find(
      (r) => r.block.toolCallId === 'call_bad',
    );
    const goodParent = parentTools.find(
      (r) => r.block.toolCallId === 'call_good',
    );
    expect(badParent?.block.subagentType).toBeUndefined();
    expect(badParent?.timing?.durationMs).toBe(90);
    expect(goodParent?.block.subagentType).toBe('Healthy child');
    expect(goodParent?.timing?.durationMs).toBe(120);

    const childReplies = trajectory.rows.filter(
      (r): r is TrajectoryMessageRow => r.kind === 'message' && r.depth === 1,
    );
    expect(childReplies.map((r) => r.block.text)).toEqual([
      'Good child succeeded',
    ]);
    expect(
      trajectory.rows.some(
        (r) =>
          r.kind === 'message' &&
          r.depth === 0 &&
          r.block.text === 'Parent finished',
      ),
    ).toBe(true);
  });

  it('drops only the failing child when projectChildEvent throws inside projectManagedSubagents', async () => {
    const provider = {
      storageKey: 'hardening-worker',
      getTranscript: vi.fn(async (sid: string) =>
        pageOf([
          ev(
            1,
            'assistant_delta',
            { itemId: `m-${sid}`, text: `Reply ${sid}` },
            BASE + 400,
            sid,
          ),
        ]),
      ),
      subscribeEvents: vi.fn(),
      diagnostics: {
        listAgentTrace: vi.fn(async () => ({
          items: [
            traceItem('t1', 'child-1', 'Worker 1'),
            traceItem('t2', 'child-2', 'Worker 2'),
          ],
          hasMore: false,
          nextCursor: null,
          partial: false,
        })),
      },
    } as unknown as ManagedAgentProvider;

    const result = await projectManagedSubagents(
      provider,
      'sess-parent',
      { clientId: 'c1' },
      [
        {
          parentKey: 'item:p1',
          parentCallId: 'call_1',
          taskId: 't1',
          toolName: 'agent',
        },
        {
          parentKey: 'item:p2',
          parentCallId: 'call_2',
          taskId: 't2',
          toolName: 'agent',
        },
      ],
      {
        toolTiming: false,
        modelStats: false,
        allParentCallIds: new Set(['call_1', 'call_2']),
        callIdOf: () => undefined,
        recordedTimestamp: () => undefined,
        readToolTimings: vi.fn(),
        projectChildEvent: (_event, ctx) => {
          if (ctx.childSessionId === 'child-1') {
            throw new Error('projection boom');
          }
          return [
            {
              v: 1,
              type: 'session_update',
              data: {
                sessionId: ctx.parentSessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'ok' },
                },
              },
            },
          ];
        },
      },
    );

    expect(result.labelByParentKey.has('item:p1')).toBe(false);
    expect(result.framesByParentKey.has('item:p1')).toBe(false);
    expect(result.projectedChildSessionIds.has('child-1')).toBe(false);
    expect(result.labelByParentKey.get('item:p2')).toBe('Worker 2');
    expect(result.framesByParentKey.get('item:p2')).toHaveLength(1);
    expect(result.projectedChildSessionIds.has('child-2')).toBe(true);
  });

  it('builds consistent parent and child tool timing frames and splices planned insertions in order', () => {
    const parentFrame = createManagedToolTimingFrame('sess-p', {
      callId: 'call_1',
      durationMs: 45,
      toolName: 'read_file',
    });
    const parentMeta = (
      parentFrame.data['update'] as { _meta: Record<string, unknown> }
    )._meta;
    expect(parentMeta).toEqual({
      timing: {
        kind: 'tool',
        callId: 'call_1',
        durationMs: 45,
        toolName: 'read_file',
      },
    });
    expect('qwen.session.recordId' in parentMeta).toBe(false);

    const childFrame = createManagedToolTimingFrame('sess-p', {
      callId: 'child-1/call_1',
      durationMs: 80,
      startedAt: BASE + 10,
      toolName: 'edit',
      toolStatus: 'success',
      phaseBreakdown: { approvalWaitMs: 5 },
      traceId: 'a'.repeat(32),
      recordId: 'managed-child:tool-timing:child-1:item%3Ai1',
      subagentId: 'Worker-call_parent',
      promptId: 'child-1#Worker-call_parent#1',
    });
    const childMeta = (
      childFrame.data['update'] as { _meta: Record<string, unknown> }
    )._meta;
    expect(childMeta).toEqual({
      'qwen.session.recordId': 'managed-child:tool-timing:child-1:item%3Ai1',
      timing: {
        kind: 'tool',
        callId: 'child-1/call_1',
        subagentId: 'Worker-call_parent',
        promptId: 'child-1#Worker-call_parent#1',
        durationMs: 80,
        startedAt: BASE + 10,
        toolName: 'edit',
        toolStatus: 'success',
        phaseBreakdown: { approvalWaitMs: 5 },
        traceId: 'a'.repeat(32),
      },
    });

    const mark = (label: string): DaemonEvent => ({
      v: 1,
      type: 'session_update',
      data: { label },
    });
    const target = [mark('base-0'), mark('base-1')];
    const insertions: PlannedTrajectoryInsertion[] = [
      { afterIndex: 1, order: 2, frames: [mark('after-1-req')] },
      { afterIndex: 0, order: 1, frames: [mark('after-0-child')] },
      { afterIndex: -1, order: 0, frames: [mark('head')] },
      { afterIndex: 0, order: 0, frames: [mark('after-0-timing')] },
      { afterIndex: 1, order: -1, frames: [mark('after-1-phase')] },
    ];
    const snapshotOrder = insertions.map((entry) => entry.afterIndex);

    splicePlannedInsertions(target, insertions);

    expect(insertions.map((entry) => entry.afterIndex)).toEqual(snapshotOrder);
    expect(target.map((frame) => frame.data['label'])).toEqual([
      'head',
      'base-0',
      'after-0-timing',
      'after-0-child',
      'base-1',
      'after-1-phase',
      'after-1-req',
    ]);
  });

  it('tracks cross-page subagent deduplication across blank pages, cursor retries, and latest reloads', async () => {
    const pages: Record<string, ManagedAgentSessionTranscript> = {
      latest: pageOf(
        [
          ev(10, 'accepted', {
            itemId: 'u-latest',
            prompt: [{ type: 'text', text: 'Latest turn' }],
          }),
          ev(11, 'tool_completed', {
            itemId: 'item-straddle-a',
            toolCallId: 'call_a',
            toolName: 'agent',
            status: 'completed',
          }),
        ],
        'cur-mid',
      ),
      'cur-mid': pageOf(
        [
          ev(6, 'accepted', {
            itemId: 'u-mid',
            prompt: [{ type: 'text', text: 'Plain middle page' }],
          }),
          ev(7, 'assistant_delta', { itemId: 'a-mid', text: 'No tools here' }),
        ],
        'cur-mid2',
      ),
      'cur-mid2': pageOf(
        [
          ev(4, 'accepted', {
            itemId: 'u-mid2',
            prompt: [{ type: 'text', text: 'Second subagent page' }],
          }),
          ev(5, 'tool_completed', {
            itemId: 'item-straddle-b',
            toolCallId: 'call_b',
            toolName: 'agent',
            status: 'completed',
          }),
        ],
        'cur-oldest',
      ),
      'cur-oldest': pageOf([
        ev(1, 'accepted', {
          itemId: 'u-old',
          prompt: [{ type: 'text', text: 'Oldest page' }],
        }),
        ev(2, 'tool_requested', {
          itemId: 'item-straddle-a',
          toolCallId: 'call_a',
          toolName: 'agent',
        }),
        ev(3, 'tool_requested', {
          itemId: 'item-straddle-b',
          toolCallId: 'call_b',
          toolName: 'agent',
        }),
      ]),
    };

    const childFetches: string[] = [];
    const provider = {
      storageKey: 'hardening-chain',
      getTranscript: vi.fn(async (sid: string, opts?: { before?: string }) => {
        if (sid === 'sess-parent') {
          return pages[opts?.before ?? 'latest']!;
        }
        childFetches.push(sid);
        return pageOf([
          ev(
            1,
            'assistant_delta',
            { itemId: `m-${sid}`, text: `Reply from ${sid}` },
            BASE + 500,
            sid,
          ),
        ]);
      }),
      subscribeEvents: vi.fn(),
      diagnostics: {
        listActivity: vi.fn(async (sid: string) =>
          sid === 'sess-parent'
            ? toolsPage([
                inv('call_a', 'task-a', BASE + 1100, '200'),
                inv('call_b', 'task-b', BASE + 500, '150'),
              ])
            : toolsPage([]),
        ),
        listAgentTrace: vi.fn(async () => ({
          items: [
            traceItem('task-a', 'child-a', 'Worker A'),
            traceItem('task-b', 'child-b', 'Worker B'),
          ],
          hasMore: false,
          nextCursor: null,
          partial: false,
        })),
      },
    } as unknown as ManagedAgentProvider;

    const client = createManagedTrajectoryTranscriptClient(provider, {
      clientId: 'c1',
    });

    const p0 = await client.getSessionTranscriptPage('sess-parent', {});
    const p1 = await client.getSessionTranscriptPage('sess-parent', {
      cursor: p0.nextCursor,
    });
    const p2 = await client.getSessionTranscriptPage('sess-parent', {
      cursor: p1.nextCursor,
    });
    const p3 = await client.getSessionTranscriptPage('sess-parent', {
      cursor: p2.nextCursor,
    });

    // Both straddling children projected on their newest pages, skipped on oldest
    // even across an intervening blank page.
    expect(childFetches).toEqual(['child-a', 'child-b']);
    expect(
      buildTrajectory(projectTrajectoryWindow(p3.events)).rows.filter(
        (r) => r.depth > 0,
      ),
    ).toHaveLength(0);

    // Re-reading an intermediate cursor (`cur-mid2`) stays idempotent: it sees
    // only predecessors (`child-a`), NOT its own delta (`child-b`).
    const p2Retry = await client.getSessionTranscriptPage('sess-parent', {
      cursor: p1.nextCursor,
    });
    expect(childFetches).toEqual(['child-a', 'child-b', 'child-b']);
    expect(
      buildTrajectory(projectTrajectoryWindow(p2Retry.events)).rows.some(
        (r) =>
          r.kind === 'message' &&
          r.depth === 1 &&
          r.block.text === 'Reply from child-b',
      ),
    ).toBe(true);

    // Latest-page reload clears prior predecessor chains.
    await client.getSessionTranscriptPage('sess-parent', {});
    expect(childFetches).toEqual(['child-a', 'child-b', 'child-b', 'child-a']);
  });

  it('degrades the parent page cleanly when subagent resolution itself throws', async () => {
    const provider = {
      storageKey: 'hardening-outer-catch',
      getTranscript: vi.fn(async () =>
        pageOf([
          ev(1, 'accepted', {
            itemId: 'u1',
            prompt: [{ type: 'text', text: 'Run agent' }],
          }),
          ev(2, 'tool_requested', {
            itemId: 'ta1',
            toolCallId: 'call_1',
            toolName: 'agent',
          }),
          ev(3, 'assistant_delta', {
            itemId: 'a1',
            text: 'Parent reply intact',
          }),
        ]),
      ),
      subscribeEvents: vi.fn(),
      diagnostics: {
        listActivity: vi.fn(async () =>
          toolsPage([inv('call_1', 'task-1', BASE + 200, '75')]),
        ),
        listAgentTrace: vi.fn(async () => ({
          items: [],
          hasMore: false,
          nextCursor: null,
          partial: false,
        })),
      },
    } as unknown as ManagedAgentProvider;
    Object.defineProperty(provider, 'tasks', {
      enumerable: true,
      get() {
        throw new Error('unexpected tasks surface failure');
      },
    });

    const bootstrap = await readManagedTrajectoryBootstrap(
      provider,
      'sess-parent',
      { clientId: 'c1' },
    );
    const trajectory = buildTrajectory(
      projectTrajectoryWindow(bootstrap.page.events),
    );
    expect(
      trajectory.rows.some(
        (r) =>
          r.kind === 'message' &&
          r.depth === 0 &&
          r.block.text === 'Parent reply intact',
      ),
    ).toBe(true);
    const parentTool = trajectory.rows.find(
      (r): r is TrajectoryToolRow =>
        r.kind === 'tool' && r.block.toolCallId === 'call_1',
    );
    expect(parentTool?.timing?.durationMs).toBe(75);
    expect(trajectory.rows.filter((r) => r.depth > 0)).toHaveLength(0);
  });

  it('stops paginating listAgentTrace early once all candidate tasks are seen and skips when subagents: false', async () => {
    const listAgentTrace = vi
      .fn()
      .mockResolvedValueOnce({
        items: [traceItem('t-1', 'child-p1', 'Page 1 worker')],
        hasMore: true,
        nextCursor: 'page-2',
        partial: false,
      })
      .mockResolvedValueOnce({
        items: [],
        hasMore: false,
        nextCursor: null,
        partial: false,
      });
    const provider = {
      storageKey: 'hardening-trace-early-stop',
      getTranscript: vi.fn(async (sid: string) =>
        sid === 'sess-parent'
          ? pageOf([
              ev(1, 'accepted', {
                itemId: 'u1',
                prompt: [{ type: 'text', text: 'Go' }],
              }),
              ev(2, 'tool_requested', {
                itemId: 'ta1',
                toolCallId: 'call_p1',
                toolName: 'agent',
              }),
            ])
          : pageOf([
              ev(
                1,
                'assistant_delta',
                { itemId: 'm1', text: 'From page 1' },
                BASE + 500,
                'child-p1',
              ),
            ]),
      ),
      subscribeEvents: vi.fn(),
      diagnostics: {
        listActivity: vi.fn(async (sid: string) =>
          sid === 'sess-parent'
            ? toolsPage([inv('call_p1', 't-1', BASE + 200)])
            : toolsPage([]),
        ),
        listAgentTrace,
      },
    } as unknown as ManagedAgentProvider;

    const disabled = await readManagedTrajectoryBootstrap(
      provider,
      'sess-parent',
      { clientId: 'c1' },
      { subagents: false },
    );
    expect(listAgentTrace).not.toHaveBeenCalled();
    expect(
      buildTrajectory(projectTrajectoryWindow(disabled.page.events)).rows.some(
        (r) => r.depth > 0,
      ),
    ).toBe(false);

    const enabled = await readManagedTrajectoryBootstrap(
      provider,
      'sess-parent',
      { clientId: 'c1' },
    );
    expect(listAgentTrace).toHaveBeenCalledTimes(1);
    expect(
      buildTrajectory(projectTrajectoryWindow(enabled.page.events)).rows.some(
        (r) =>
          r.kind === 'message' &&
          r.depth === 1 &&
          r.block.text === 'From page 1',
      ),
    ).toBe(true);
  });
});
