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

const LABEL = '[truncated]';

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
    data: type.startsWith('tool_') ? { itemId: `item-${id}`, ...data } : data,
  };
}

function toolResult(itemId: string, turnId: string, revision = 1) {
  return {
    ...result,
    session_id: 's1',
    turn_id: turnId,
    item_id: itemId,
    projection_revision: revision,
  };
}

/**
 * A late `tool_result_updated` splices a tool_group into the middle of an
 * already published transcript. Every index the projector carries
 * (toolIndexByKey / streamingIndices / textMessageIndex / dirtyMessageIndices)
 * must survive the shift, and the incremental result must equal a fresh
 * full projection of the same event log.
 */
describe('managed-session-messages late-splice index shifting', () => {
  it('splices at index 1 while the streaming tail sits at index 0 and stays equal to a fresh projection', () => {
    const projector = createManagedMessageProjector();
    // No `accepted` row: the streaming assistant IS messages[0], so
    // textMessageIndex === 0 and streamingIndices === {0} at splice time.
    // The splice point is previous + 1, so index 1 is the lowest reachable.
    let events = mergeManagedEvents(
      [],
      [event(1, 'assistant_delta', { text: 'Live' })],
    );
    const snap1 = projector(events, LABEL);
    expect(snap1).toHaveLength(1);
    expect(snap1[0]).toMatchObject({
      role: 'assistant',
      content: 'Live',
      isStreaming: true,
    });
    const publishedTail = snap1[0]!;

    events = mergeManagedEvents(events, [
      event(
        2,
        'tool_result_updated',
        { itemId: 'late-tool', result: toolResult('late-tool', 'p1') },
        'p1',
      ),
    ]);
    const snap2 = projector(events, LABEL);
    expect(snap2).toHaveLength(2);
    expect(snap2[1]).toMatchObject({ role: 'tool_group' });
    // A same-Turn late tool settles the streaming tail: the published row
    // keeps its live spinner, the new snapshot's copy does not.
    expect(publishedTail).toMatchObject({ content: 'Live', isStreaming: true });
    expect(snap2[0]).toMatchObject({ content: 'Live', isStreaming: false });
    expect(snap2).toEqual(managedEventsToMessages(events, LABEL));

    // The continuation starts a fresh row after the spliced tool group, and
    // the tool group keeps its identity.
    events = mergeManagedEvents(events, [
      event(3, 'assistant_delta', { text: ' more' }),
    ]);
    const snap3 = projector(events, LABEL);
    expect(snap3).toHaveLength(3);
    expect(snap3[0]).toBe(snap2[0]);
    expect(snap3[1]).toBe(snap2[1]);
    expect(snap3[2]).toMatchObject({
      role: 'assistant',
      content: ' more',
      isStreaming: true,
    });
    expect(snap3).toEqual(managedEventsToMessages(events, LABEL));

    events = mergeManagedEvents(events, [event(4, 'completed')]);
    const snap4 = projector(events, LABEL);
    expect(snap4[2]).toMatchObject({ isStreaming: false });
    expect(snap4[0]).toBe(snap3[0]);
    expect(snap4[1]).toBe(snap3[1]);
    expect(snap4).toEqual(managedEventsToMessages(events, LABEL));
  });

  it('shifts toolIndexByKey, streamingIndices and textMessageIndex across a splice that lands before a later Turn', () => {
    const projector = createManagedMessageProjector();
    let events = mergeManagedEvents(
      [],
      [
        event(1, 'accepted', { prompt: [{ type: 'text', text: 'Turn 1' }] }),
        event(2, 'tool_requested', {
          itemId: 't-early',
          toolCallId: 'c-early',
          toolName: 'read_file',
        }),
        event(
          3,
          'accepted',
          { prompt: [{ type: 'text', text: 'Turn 2' }] },
          'p2',
        ),
        event(
          4,
          'tool_requested',
          { itemId: 't-later', toolCallId: 'c-later', toolName: 'grep_search' },
          'p2',
        ),
        event(5, 'assistant_delta', { text: 'Streaming' }, 'p2'),
      ],
    );
    const snap1 = projector(events, LABEL);
    expect(snap1).toHaveLength(5);
    const earlyGroup = snap1[1]!;
    const laterGroup = snap1[3]!;
    const tail = snap1[4]!;

    // Splice at index 2 (right after the p1 tool_group): everything from the
    // second Turn onwards shifts by one.
    events = mergeManagedEvents(events, [
      event(
        6,
        'tool_result_updated',
        { itemId: 't-splice', result: toolResult('t-splice', 'p1') },
        'p1',
      ),
    ]);
    const snap2 = projector(events, LABEL);
    expect(snap2).toHaveLength(6);
    expect(snap2[1]).toBe(earlyGroup);
    expect(snap2[2]).toMatchObject({ role: 'tool_group' });
    expect(snap2[3]).toBe(snap1[2]);
    expect(snap2[4]).toBe(laterGroup);
    expect(snap2[5]).toBe(tail);
    expect(snap2).toEqual(managedEventsToMessages(events, LABEL));

    // streamingIndices / textMessageIndex must have shifted: the continuation
    // delta has to land on the shifted tail, not on a stale index.
    events = mergeManagedEvents(events, [
      event(7, 'assistant_delta', { text: ' continues' }, 'p2'),
    ]);
    const snap3 = projector(events, LABEL);
    expect(snap3[5]).not.toBe(tail);
    expect(tail).toMatchObject({ content: 'Streaming', isStreaming: true });
    expect(snap3[5]).toMatchObject({
      content: 'Streaming continues',
      isStreaming: true,
    });
    expect(snap3[4]).toBe(laterGroup);
    expect(snap3).toEqual(managedEventsToMessages(events, LABEL));

    // toolIndexByKey must have shifted too: completing the later Turn's tool
    // has to find its group at the new index.
    events = mergeManagedEvents(events, [
      event(
        8,
        'tool_completed',
        { itemId: 't-later', toolCallId: 'c-later', output: 'done' },
        'p2',
      ),
    ]);
    const snap4 = projector(events, LABEL);
    expect(snap4[4]).not.toBe(laterGroup);
    if (snap4[4]?.role !== 'tool_group') throw new Error('expected tool_group');
    expect(snap4[4].tools[0]).toMatchObject({
      status: 'completed',
      rawOutput: 'done',
    });
    expect(snap4[1]).toBe(earlyGroup);
    expect(snap4).toEqual(managedEventsToMessages(events, LABEL));

    events = mergeManagedEvents(events, [event(9, 'completed', {}, 'p2')]);
    const snap5 = projector(events, LABEL);
    expect(snap5[5]).toMatchObject({ isStreaming: false });
    expect(snap5).toEqual(managedEventsToMessages(events, LABEL));
  });

  it('keeps every index consistent across TWO late splices inside one batch', () => {
    const projector = createManagedMessageProjector();
    let events = mergeManagedEvents(
      [],
      [
        event(1, 'accepted', { prompt: [{ type: 'text', text: 'Turn 1' }] }),
        event(2, 'assistant_delta', { text: 'Answer' }),
        event(
          3,
          'accepted',
          { prompt: [{ type: 'text', text: 'Turn 2' }] },
          'p2',
        ),
        event(
          4,
          'tool_requested',
          { itemId: 't-live', toolCallId: 'c-live', toolName: 'read_file' },
          'p2',
        ),
        event(5, 'assistant_delta', { text: 'Tail' }, 'p2'),
      ],
    );
    const snap1 = projector(events, LABEL);
    expect(snap1).toHaveLength(5);
    const liveGroup = snap1[3]!;
    const tail = snap1[4]!;

    // Both splices land in the p1 region, before the p2 tool group and tail.
    events = mergeManagedEvents(events, [
      event(
        6,
        'tool_result_updated',
        { itemId: 't-a', result: toolResult('t-a', 'p1') },
        'p1',
      ),
      event(
        7,
        'tool_result_updated',
        { itemId: 't-b', result: toolResult('t-b', 'p1') },
        'p1',
      ),
    ]);
    const snap2 = projector(events, LABEL);
    expect(snap2).toHaveLength(7);
    expect(snap2.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'tool_group',
      'tool_group',
      'user',
      'tool_group',
      'assistant',
    ]);
    expect(snap2[5]).toBe(liveGroup);
    expect(snap2[6]).toBe(tail);
    expect(snap2).toEqual(managedEventsToMessages(events, LABEL));

    // dirtyMessageIndices must have shifted with the splices: the second
    // splice's own group is writable, the first one's stays published.
    const firstSpliced = snap2[2]!;
    events = mergeManagedEvents(events, [
      event(
        8,
        'tool_result_updated',
        { itemId: 't-b', result: toolResult('t-b', 'p1', 2) },
        'p1',
      ),
    ]);
    const snap3 = projector(events, LABEL);
    expect(snap3[2]).toBe(firstSpliced);
    expect(snap3[3]).not.toBe(snap2[3]);
    expect(snap3).toEqual(managedEventsToMessages(events, LABEL));

    // The shifted streaming tail and the shifted p2 tool index both still work.
    events = mergeManagedEvents(events, [
      event(9, 'assistant_delta', { text: ' grows' }, 'p2'),
      event(
        10,
        'tool_completed',
        { itemId: 't-live', toolCallId: 'c-live', output: 'ok' },
        'p2',
      ),
    ]);
    const snap4 = projector(events, LABEL);
    expect(snap4[6]).toMatchObject({ content: 'Tail grows' });
    expect(tail).toMatchObject({ content: 'Tail', isStreaming: true });
    if (snap4[5]?.role !== 'tool_group') throw new Error('expected tool_group');
    expect(snap4[5].tools[0]).toMatchObject({
      status: 'completed',
      rawOutput: 'ok',
    });
    expect(snap4[2]).toBe(firstSpliced);
    expect(snap4).toEqual(managedEventsToMessages(events, LABEL));
  });

  it('never writes through a stale dirty index into a row published before the splice', () => {
    const projector = createManagedMessageProjector();
    let events = mergeManagedEvents(
      [],
      [
        event(1, 'accepted', { prompt: [{ type: 'text', text: 'Turn 1' }] }),
        event(2, 'assistant_delta', { text: 'Answer' }),
        event(
          3,
          'accepted',
          { prompt: [{ type: 'text', text: 'Turn 2' }] },
          'p2',
        ),
        event(
          4,
          'tool_requested',
          { itemId: 't-a', toolCallId: 'c-a', toolName: 'read_file' },
          'p2',
        ),
        event(
          5,
          'tool_requested',
          { itemId: 't-b', toolCallId: 'c-b', toolName: 'grep_search' },
          'p2',
        ),
        event(6, 'assistant_delta', { text: 'Tail' }, 'p2'),
      ],
    );
    const snap1 = projector(events, LABEL);
    expect(snap1).toHaveLength(6);
    const publishedA = snap1[3]!;
    const publishedB = snap1[4]!;
    if (publishedA.role !== 'tool_group' || publishedB.role !== 'tool_group') {
      throw new Error('expected two tool_group rows');
    }
    expect(publishedA.tools[0]).toMatchObject({ status: 'pending' });

    events = mergeManagedEvents(events, [
      // Dirties index 4 (t-b) inside this batch.
      event(
        7,
        'tool_started',
        { itemId: 't-b', toolCallId: 'c-b', toolName: 'grep_search' },
        'p2',
      ),
      // Splices at index 2: t-a moves 3 -> 4, t-b moves 4 -> 5. The dirty
      // mark must move with t-b, or the next write to index 4 lands on t-a.
      event(
        8,
        'tool_result_updated',
        { itemId: 't-late', result: toolResult('t-late', 'p1') },
        'p1',
      ),
      // Writes t-a at its shifted index 4.
      event(
        9,
        'tool_started',
        { itemId: 't-a', toolCallId: 'c-a', toolName: 'read_file' },
        'p2',
      ),
    ]);
    const snap2 = projector(events, LABEL);
    expect(snap2).toHaveLength(7);
    if (snap2[4]?.role !== 'tool_group' || snap2[5]?.role !== 'tool_group') {
      throw new Error('expected two tool_group rows after the splice');
    }
    expect(snap2[4].tools[0]).toMatchObject({ status: 'in_progress' });
    expect(snap2[5].tools[0]).toMatchObject({ status: 'in_progress' });
    // The rows published before the batch must be untouched.
    expect(publishedA.tools[0]).toMatchObject({ status: 'pending' });
    expect(publishedB.tools[0]).toMatchObject({ status: 'pending' });
    expect(snap2[4]).not.toBe(publishedA);
    expect(snap2[5]).not.toBe(publishedB);
    expect(snap2[0]).toBe(snap1[0]);
    expect(snap2[1]).toBe(snap1[1]);
    expect(snap2[3]).toBe(snap1[2]);
    expect(snap2).toEqual(managedEventsToMessages(events, LABEL));
  });

  it('matches a fresh projection when a splice, a role switch and a terminal event share one batch', () => {
    const projector = createManagedMessageProjector();
    let events = mergeManagedEvents(
      [],
      [
        event(1, 'accepted', { prompt: [{ type: 'text', text: 'Turn 1' }] }),
        event(2, 'assistant_delta', { text: 'Answer' }),
        event(
          3,
          'accepted',
          { prompt: [{ type: 'text', text: 'Turn 2' }] },
          'p2',
        ),
        event(
          4,
          'tool_requested',
          {
            itemId: 't-open',
            toolCallId: 'c-open',
            toolName: 'run_shell_command',
          },
          'p2',
        ),
        event(5, 'assistant_thought', { text: 'Thinking' }, 'p2'),
      ],
    );
    const snap1 = projector(events, LABEL);
    expect(snap1).toHaveLength(5);
    const openGroup = snap1[3]!;
    const thinkingTail = snap1[4]!;

    events = mergeManagedEvents(events, [
      // Splices at index 2, ahead of the p2 user row, tool group and tail.
      event(
        6,
        'tool_result_updated',
        { itemId: 't-late', result: toolResult('t-late', 'p1') },
        'p1',
      ),
      // Role switch on the shifted thinking tail.
      event(7, 'assistant_delta', { text: 'Answer2' }, 'p2'),
      // Terminal event must fail the open tool through the shifted index.
      event(8, 'cancelled', {}, 'p2'),
    ]);
    const snap2 = projector(events, LABEL);
    expect(snap2).toHaveLength(7);
    expect(snap2[0]).toBe(snap1[0]);
    expect(snap2[1]).toBe(snap1[1]);
    expect(snap2[3]).toBe(snap1[2]);
    expect(snap2[4]).not.toBe(openGroup);
    if (snap2[4]?.role !== 'tool_group') throw new Error('expected tool_group');
    expect(snap2[4].tools[0]).toMatchObject({
      status: 'failed',
      wasCancelled: true,
    });
    expect(openGroup.tools[0]).toMatchObject({ status: 'pending' });
    expect(snap2[5]).not.toBe(thinkingTail);
    expect(thinkingTail).toMatchObject({
      role: 'thinking',
      content: 'Thinking',
      isStreaming: true,
    });
    expect(snap2[5]).toMatchObject({
      role: 'thinking',
      content: 'Thinking',
      isStreaming: false,
    });
    expect(snap2[6]).toMatchObject({
      role: 'assistant',
      content: 'Answer2',
      isStreaming: false,
    });
    expect(snap2).toEqual(managedEventsToMessages(events, LABEL));
  });
});
