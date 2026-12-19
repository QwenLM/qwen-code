/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { ManagedAgentSessionEvent } from './managed-agent-provider';
import {
  createManagedMessageProjector,
  managedEventsToMessages,
  mergeManagedEvents,
} from './managed-session-messages';
import { result } from './managed-tool-result.test-fixtures';

function event(
  id: number,
  type: ManagedAgentSessionEvent['type'],
  data?: Record<string, unknown>,
  turnId = 'p1',
): ManagedAgentSessionEvent {
  return {
    id,
    at: id * 100,
    type,
    sessionId: 's1',
    turnId,
    data: type.startsWith('tool_') ? { itemId: 'item-1', ...data } : data,
  };
}

describe('managed-session-messages structural sharing', () => {
  it('preserves references for untouched historical messages and tool groups while streaming deltas into the tail', () => {
    const projector = createManagedMessageProjector();
    let events = mergeManagedEvents(
      [],
      [
        event(1, 'accepted', { prompt: [{ type: 'text', text: 'First' }] }),
        event(2, 'assistant_thought', { text: 'Plan' }),
        event(3, 'tool_requested', {
          itemId: 'tool-a',
          toolCallId: 'call-a',
          toolName: 'read_file',
        }),
        event(4, 'tool_completed', {
          itemId: 'tool-a',
          toolCallId: 'call-a',
          output: 'ok',
        }),
        event(5, 'assistant_delta', { text: 'Answer 1' }),
        event(6, 'completed'),
        event(
          7,
          'accepted',
          { prompt: [{ type: 'text', text: 'Second' }] },
          'p2',
        ),
        event(8, 'assistant_delta', { text: 'Hello' }, 'p2'),
      ],
    );
    const snap1 = projector(events, '[truncated]');
    expect(snap1).toHaveLength(6);
    const snap1ToolGroup = snap1[2]!;
    if (snap1ToolGroup.role !== 'tool_group')
      throw new Error('expected tool_group');
    const snap1Tools = snap1ToolGroup.tools;
    const snap1Tool = snap1Tools[0]!;
    const snap1Tail = snap1[5]!;

    events = mergeManagedEvents(events, [
      event(9, 'assistant_delta', { text: ' world' }, 'p2'),
      event(10, 'assistant_delta', { text: '!' }, 'p2'),
    ]);
    const snap2 = projector(events, '[truncated]');

    expect(snap2).not.toBe(snap1);
    expect(snap2).toHaveLength(6);
    for (let index = 0; index < 5; index++) {
      expect(snap2[index]).toBe(snap1[index]);
    }
    const snap2ToolGroup = snap2[2]!;
    if (snap2ToolGroup.role !== 'tool_group')
      throw new Error('expected tool_group');
    expect(snap2ToolGroup.tools).toBe(snap1Tools);
    expect(snap2ToolGroup.tools[0]).toBe(snap1Tool);

    // Tail message gets a fresh immutable object; prior snapshot stays untouched.
    expect(snap2[5]).not.toBe(snap1Tail);
    expect(snap1Tail).toMatchObject({
      role: 'assistant',
      content: 'Hello',
      isStreaming: true,
    });
    expect(snap2[5]).toMatchObject({
      role: 'assistant',
      content: 'Hello world!',
      isStreaming: true,
    });
    expect(snap2).toEqual(managedEventsToMessages(events, '[truncated]'));
  });

  it('clones only the modified tool_group while keeping sibling tool_groups identical', () => {
    const projector = createManagedMessageProjector();
    let events = mergeManagedEvents(
      [],
      [
        event(1, 'accepted', { prompt: [{ type: 'text', text: 'Run tools' }] }),
        event(2, 'tool_requested', {
          itemId: 'tool-1',
          toolCallId: 'call-1',
          toolName: 'read_file',
        }),
        event(3, 'tool_requested', {
          itemId: 'tool-2',
          toolCallId: 'call-2',
          toolName: 'grep_search',
        }),
      ],
    );
    const snap1 = projector(events, '[truncated]');
    if (snap1[1]?.role !== 'tool_group' || snap1[2]?.role !== 'tool_group') {
      throw new Error('expected two tool_group messages');
    }
    const tool1GroupBefore = snap1[1];
    const tool2GroupBefore = snap1[2];
    const tool2Before = tool2GroupBefore.tools[0]!;

    events = mergeManagedEvents(events, [
      event(4, 'tool_started', {
        itemId: 'tool-2',
        toolCallId: 'call-2',
        toolName: 'grep_search',
      }),
    ]);
    const snap2 = projector(events, '[truncated]');
    if (snap2[1]?.role !== 'tool_group' || snap2[2]?.role !== 'tool_group') {
      throw new Error('expected two tool_group messages');
    }

    expect(snap2).not.toBe(snap1);
    expect(snap2[0]).toBe(snap1[0]);
    expect(snap2[1]).toBe(tool1GroupBefore);
    expect(snap2[1].tools).toBe(tool1GroupBefore.tools);
    expect(snap2[1].tools[0]).toBe(tool1GroupBefore.tools[0]);

    expect(snap2[2]).not.toBe(tool2GroupBefore);
    expect(snap2[2].tools).not.toBe(tool2GroupBefore.tools);
    expect(snap2[2].tools[0]).not.toBe(tool2Before);
    expect(tool2Before.status).toBe('pending');
    expect(snap2[2].tools[0]).toMatchObject({
      status: 'in_progress',
      startTime: 400,
    });
  });

  it('returns the exact previous array reference when appended events produce zero visual message changes', () => {
    const projector = createManagedMessageProjector();
    const toolResultV2 = {
      ...result,
      session_id: 's1',
      turn_id: 'p1',
      item_id: 'tool-1',
      projection_revision: 2,
    };
    let events = mergeManagedEvents(
      [],
      [
        event(1, 'accepted', { prompt: [{ type: 'text', text: 'Work' }] }),
        event(2, 'tool_result_updated', {
          itemId: 'tool-1',
          toolCallId: 'call-1',
          result: toolResultV2,
        }),
        event(3, 'assistant_delta', { text: 'Live' }),
      ],
    );
    const snap1 = projector(events, '[truncated]');

    events = mergeManagedEvents(events, [
      event(4, 'action_updated', { actionId: 'a1' }, ''),
      event(5, 'artifact_changed', { artifactId: 'art1' }, ''),
      event(6, 'context_changed', {}, ''),
      event(7, 'runtime_failed', { message: 'stale' }, 'p0'),
      event(8, 'assistant_delta', { text: '' }),
      event(9, 'tool_result_updated', {
        itemId: 'tool-1',
        toolCallId: 'call-1',
        result: { ...toolResultV2, projection_revision: 1 },
      }),
    ]);
    const snap2 = projector(events, '[truncated]');

    expect(snap2).toBe(snap1);
    expect(snap2).toEqual(managedEventsToMessages(events, '[truncated]'));
  });

  it('keeps references intact across a late spliced tool_result_updated and updates subsequent tail deltas accurately', () => {
    const projector = createManagedMessageProjector();
    let events = mergeManagedEvents(
      [],
      [
        event(1, 'accepted', { prompt: [{ type: 'text', text: 'Turn 1' }] }),
        event(2, 'completed'),
        event(
          3,
          'accepted',
          { prompt: [{ type: 'text', text: 'Turn 2' }] },
          'p2',
        ),
        event(4, 'assistant_delta', { text: 'Streaming' }, 'p2'),
      ],
    );
    const snap1 = projector(events, '[truncated]');
    expect(snap1).toHaveLength(3);

    const lateResult = {
      ...result,
      session_id: 's1',
      turn_id: 'p1',
      item_id: 'late-tool',
    };
    events = mergeManagedEvents(events, [
      event(
        5,
        'tool_result_updated',
        { itemId: 'late-tool', result: lateResult },
        'p1',
      ),
    ]);
    const snap2 = projector(events, '[truncated]');
    expect(snap2).toHaveLength(4);
    expect(snap2[0]).toBe(snap1[0]);
    expect(snap2[1]).toMatchObject({ role: 'tool_group' });
    // Messages shifted after the splice point keep their exact references.
    expect(snap2[2]).toBe(snap1[1]);
    expect(snap2[3]).toBe(snap1[2]);

    // A later delta still updates the shifted tail message cleanly without mutating snap2[3].
    events = mergeManagedEvents(events, [
      event(6, 'assistant_delta', { text: ' more' }, 'p2'),
    ]);
    const snap3 = projector(events, '[truncated]');
    expect(snap3[0]).toBe(snap2[0]);
    expect(snap3[1]).toBe(snap2[1]);
    expect(snap3[2]).toBe(snap2[2]);
    expect(snap3[3]).not.toBe(snap2[3]);
    expect(snap2[3]).toMatchObject({ content: 'Streaming', isStreaming: true });
    expect(snap3[3]).toMatchObject({
      content: 'Streaming more',
      isStreaming: true,
    });
    expect(snap3).toEqual(managedEventsToMessages(events, '[truncated]'));
  });

  it('matches fresh managedEventsToMessages across runtime_failed recovery, tool completion, and turn cancellation', () => {
    const projector = createManagedMessageProjector();
    const sequence: ManagedAgentSessionEvent[] = [
      event(1, 'accepted', { prompt: [{ type: 'text', text: 'Turn 1' }] }),
      event(2, 'assistant_thought', { text: 'Think ' }),
      event(3, 'assistant_thought', { text: 'more' }),
      event(4, 'tool_requested', {
        itemId: 't1',
        toolCallId: 'c1',
        toolName: 'run_shell_command',
      }),
      event(5, 'tool_requested', {
        itemId: 't2',
        toolCallId: 'c2',
        toolName: 'read_file',
      }),
      event(6, 'tool_started', {
        itemId: 't1',
        toolCallId: 'c1',
        toolName: 'run_shell_command',
      }),
      event(7, 'assistant_delta', { text: 'Working' }),
      event(8, 'runtime_failed', { message: 'blip' }),
      event(9, 'assistant_delta', { text: ' again' }),
      event(10, 'tool_started', {
        itemId: 't1',
        toolCallId: 'c1',
        toolName: 'run_shell_command',
      }),
      event(11, 'tool_completed', {
        itemId: 't1',
        toolCallId: 'c1',
        output: 'done',
      }),
      event(12, 'cancelled'),
    ];

    let events: ManagedAgentSessionEvent[] = [];
    const snapshots: Array<ReturnType<typeof projector>> = [];
    for (const next of sequence) {
      events = mergeManagedEvents(events, [next]);
      const snap = projector(events, '[truncated]');
      expect(snap).toEqual(managedEventsToMessages(events, '[truncated]'));
      snapshots.push(snap);
    }

    // Earlier snapshots remain unmutated after later transitions.
    expect(snapshots[6]![4]).toMatchObject({
      role: 'assistant',
      content: 'Working',
      isStreaming: true,
    });
    expect(snapshots[7]![4]).toMatchObject({
      role: 'assistant',
      content: 'Working',
      isStreaming: false,
    });
    expect(snapshots[8]![4]).toMatchObject({
      role: 'assistant',
      content: 'Working again',
      isStreaming: true,
    });
    // Completed t1 keeps its reference across the final turn cancellation.
    expect(snapshots[11]![2]).toBe(snapshots[10]![2]);
    // Untouched user and thinking messages keep their references through the entire turn.
    expect(snapshots[11]![0]).toBe(snapshots[0]![0]);
    expect(snapshots[11]![1]).toBe(snapshots[3]![1]);
  });

  it('preserves sourceRecordIds immutability and identity across COW appends and tracks segmentId/textMessagePartMixed transitions', () => {
    const projector = createManagedMessageProjector();
    let events = mergeManagedEvents(
      [],
      [
        event(1, 'accepted', {
          itemId: 'user-item-1',
          prompt: [{ type: 'text', text: 'Question' }],
        }),
        event(2, 'tool_requested', {
          itemId: 'tool-item-1',
          toolCallId: '  call-trimmed  ',
          toolName: 'read_file',
        }),
        event(3, 'tool_completed', {
          itemId: 'tool-item-1',
          toolCallId: 'call-trimmed',
          output: 'done',
        }),
        event(4, 'assistant_delta', {
          itemId: 'asst-item-1',
          contentPartId: 'part-1',
          text: 'Hello',
        }),
      ],
    );
    const snap1 = projector(events, '[truncated]');
    expect(snap1[0]?.sourceRecordIds).toEqual(['user-item-1']);
    expect(snap1[1]?.role).toBe('tool_group');
    if (snap1[1]?.role !== 'tool_group') throw new Error('expected tool_group');
    expect(snap1[1].sourceRecordIds).toEqual(['tool-item-1']);
    expect(snap1[1].tools[0]?.sourceRecordIds).toEqual(['tool-item-1']);
    expect(snap1[1].tools[0]?.toolCallId).toBe('call-trimmed');
    const snap1Asst = snap1[2]!;
    expect(snap1Asst.sourceRecordIds).toEqual(['asst-item-1']);
    expect(snap1Asst.segmentId).toBe('part-1');
    const snap1AsstRecords = snap1Asst.sourceRecordIds;

    // Same itemId + same contentPartId keeps sourceRecordIds array identity (===)
    // and preserves untouched user/tool_group sourceRecordIds references.
    events = mergeManagedEvents(events, [
      event(5, 'assistant_delta', {
        itemId: 'asst-item-1',
        contentPartId: 'part-1',
        text: ' world',
      }),
    ]);
    const snap2 = projector(events, '[truncated]');
    expect(snap2[0]).toBe(snap1[0]);
    expect(snap2[0]?.sourceRecordIds).toBe(snap1[0]?.sourceRecordIds);
    expect(snap2[1]).toBe(snap1[1]);
    expect(snap2[2]).not.toBe(snap1Asst);
    expect(snap2[2]?.sourceRecordIds).toBe(snap1AsstRecords);
    expect(snap2[2]?.segmentId).toBe('part-1');

    // Empty-text delta with a NEW itemId updates sourceRecordIds via copy-on-write
    // without mutating earlier snapshots' sourceRecordIds arrays.
    events = mergeManagedEvents(events, [
      event(6, 'assistant_delta', {
        itemId: 'asst-item-2',
        contentPartId: 'part-1',
        text: '',
      }),
    ]);
    const snap3 = projector(events, '[truncated]');
    expect(snap3[2]).not.toBe(snap2[2]);
    expect(snap1Asst.sourceRecordIds).toEqual(['asst-item-1']);
    expect(snap2[2]?.sourceRecordIds).toEqual(['asst-item-1']);
    expect(snap3[2]?.sourceRecordIds).toEqual(['asst-item-1', 'asst-item-2']);
    expect(snap3[2]?.segmentId).toBe('part-1');

    // Empty-text delta with a DIFFERENT contentPartId clears segmentId and marks
    // textMessagePartMixed without mutating snap3's segmentId.
    events = mergeManagedEvents(events, [
      event(7, 'assistant_delta', {
        itemId: 'asst-item-2',
        contentPartId: 'part-2',
        text: '',
      }),
    ]);
    const snap4 = projector(events, '[truncated]');
    expect(snap4[2]).not.toBe(snap3[2]);
    expect(snap3[2]?.segmentId).toBe('part-1');
    expect(snap4[2]?.segmentId).toBeUndefined();
    expect(snap4[2]?.sourceRecordIds).toBe(snap3[2]?.sourceRecordIds);

    // Once mixed, a later empty-text delta with a third contentPartId must NOT
    // re-populate segmentId and must bail out with exact array identity (===).
    events = mergeManagedEvents(events, [
      event(8, 'assistant_delta', {
        itemId: 'asst-item-2',
        contentPartId: 'part-3',
        text: '',
      }),
    ]);
    const snap5 = projector(events, '[truncated]');
    expect(snap5).toBe(snap4);
    expect(snap5[2]?.segmentId).toBeUndefined();

    // Switching role resets textMessagePartMixed so a subsequent delta with a
    // contentPartId on the new message (whose first delta had none) populates segmentId.
    events = mergeManagedEvents(events, [
      event(9, 'assistant_thought', {
        itemId: 'thought-item-1',
        text: 'Reason',
      }),
    ]);
    const snap6 = projector(events, '[truncated]');
    expect(snap6[3]?.segmentId).toBeUndefined();
    events = mergeManagedEvents(events, [
      event(10, 'assistant_thought', {
        itemId: 'thought-item-1',
        contentPartId: 'thought-part-1',
        text: 'ing',
      }),
    ]);
    const snap7 = projector(events, '[truncated]');
    expect(snap7[3]).toMatchObject({
      role: 'thinking',
      content: 'Reasoning',
      segmentId: 'thought-part-1',
      sourceRecordIds: ['thought-item-1'],
    });
    expect(snap7).toEqual(managedEventsToMessages(events, '[truncated]'));
  });
});
