/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Message } from '../../adapters/types';
import type { ManagedAgentSessionEvent } from './managed-agent-provider';
import {
  createManagedMessageProjector,
  managedEventsToMessages,
  mergeManagedEvents,
} from './managed-session-messages';
import {
  appendOptimisticManagedMessage,
  createOptimisticManagedMessage,
} from './optimistic-managed-messages';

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
    data,
  };
}

function userRows(messages: readonly Message[]): string[] {
  return messages
    .filter((message) => message.role === 'user')
    .map((message) => (message as Extract<Message, { role: 'user' }>).content);
}

/**
 * The optimistic row is appended to the projector's copy-on-write array. The
 * append must never write into that published array, and the server echo must
 * retire the optimistic row instead of stacking a second copy of the prompt.
 */
describe('optimistic managed message against copy-on-write projections', () => {
  it('retires the optimistic row on the server echo without duplicating the prompt or mutating published arrays', () => {
    const projector = createManagedMessageProjector();
    let events = mergeManagedEvents(
      [],
      [
        event(1, 'accepted', { prompt: [{ type: 'text', text: 'First' }] }),
        event(2, 'assistant_delta', { text: 'Answer' }),
        event(3, 'completed'),
      ],
    );
    const published = projector(events, LABEL);
    const publishedRows = [...published];
    const optimistic = createOptimisticManagedMessage({
      id: 'optimistic-1',
      sessionId: 's1',
      afterEventId: events.at(-1)!.id,
      text: 'Second',
    });

    const withOptimistic = appendOptimisticManagedMessage(
      published,
      optimistic,
      's1',
      events,
    );
    expect(withOptimistic).not.toBe(published);
    expect(userRows(withOptimistic)).toEqual(['First', 'Second']);
    // The append is a fresh array sharing every projected row by reference.
    for (let index = 0; index < published.length; index++) {
      expect(withOptimistic[index]).toBe(published[index]);
    }
    expect(published).toEqual(publishedRows);
    expect(published).toHaveLength(2);

    // The server echo of the same prompt arrives above afterEventId.
    events = mergeManagedEvents(events, [
      event(
        4,
        'accepted',
        { prompt: [{ type: 'text', text: 'Second' }] },
        'p2',
      ),
      event(5, 'assistant_delta', { text: 'Reply' }, 'p2'),
    ]);
    const nextPublished = projector(events, LABEL);
    const reconciled = appendOptimisticManagedMessage(
      nextPublished,
      optimistic,
      's1',
      events,
    );
    expect(reconciled).toBe(nextPublished);
    expect(userRows(reconciled)).toEqual(['First', 'Second']);
    expect(reconciled).toHaveLength(4);
    // Untouched historical rows keep their identity across the echo.
    expect(reconciled[0]).toBe(published[0]);
    expect(reconciled[1]).toBe(published[1]);
    expect(published).toEqual(publishedRows);
    expect(reconciled).toEqual(managedEventsToMessages(events, LABEL));
  });

  it('keeps the optimistic row while the echo is still below afterEventId and drops it once the bound Turn is accepted', () => {
    const projector = createManagedMessageProjector();
    let events = mergeManagedEvents(
      [],
      [
        event(1, 'accepted', { prompt: [{ type: 'text', text: 'First' }] }),
        event(2, 'completed'),
      ],
    );
    const published = projector(events, LABEL);
    const bound = createOptimisticManagedMessage({
      id: 'optimistic-2',
      sessionId: 's1',
      afterEventId: events.at(-1)!.id,
      text: 'Bound prompt',
    });
    const boundWithTurn = { ...bound, turnId: 'p2' };

    // An unrelated Turn's accepted event must not retire a Turn-bound row.
    events = mergeManagedEvents(events, [
      event(3, 'accepted', { prompt: [{ type: 'text', text: 'Other' }] }, 'p3'),
    ]);
    const otherPublished = projector(events, LABEL);
    const stillPending = appendOptimisticManagedMessage(
      otherPublished,
      boundWithTurn,
      's1',
      events,
    );
    expect(userRows(stillPending)).toEqual(['First', 'Other', 'Bound prompt']);
    expect(stillPending[0]).toBe(published[0]);

    // The bound Turn's own echo retires it.
    events = mergeManagedEvents(events, [
      event(
        4,
        'accepted',
        { prompt: [{ type: 'text', text: 'Bound prompt' }] },
        'p2',
      ),
    ]);
    const boundPublished = projector(events, LABEL);
    const reconciled = appendOptimisticManagedMessage(
      boundPublished,
      boundWithTurn,
      's1',
      events,
    );
    expect(reconciled).toBe(boundPublished);
    expect(userRows(reconciled)).toEqual(['First', 'Other', 'Bound prompt']);
    expect(reconciled).toHaveLength(3);
  });

  it('never shows another session optimistic row and keeps the projected array identity when it does not apply', () => {
    const projector = createManagedMessageProjector();
    const events = mergeManagedEvents(
      [],
      [event(1, 'accepted', { prompt: [{ type: 'text', text: 'Here' }] })],
    );
    const published = projector(events, LABEL);
    const foreign = createOptimisticManagedMessage({
      id: 'optimistic-3',
      sessionId: 's2',
      afterEventId: 0,
      text: 'Elsewhere',
    });
    expect(
      appendOptimisticManagedMessage(published, foreign, 's1', events),
    ).toBe(published);
    expect(
      appendOptimisticManagedMessage(published, undefined, 's1', events),
    ).toBe(published);
    expect(published).toHaveLength(1);
  });

  it('does not mutate the optimistic row when the same projection is appended twice', () => {
    const projector = createManagedMessageProjector();
    const events = mergeManagedEvents(
      [],
      [event(1, 'assistant_delta', { text: 'Streaming' })],
    );
    const published = projector(events, LABEL);
    const optimistic = createOptimisticManagedMessage({
      id: 'optimistic-4',
      sessionId: 's1',
      afterEventId: 1,
      text: 'Pending',
    });
    const first = appendOptimisticManagedMessage(
      published,
      optimistic,
      's1',
      events,
    );
    const second = appendOptimisticManagedMessage(
      published,
      optimistic,
      's1',
      events,
    );
    expect(first).toEqual(second);
    expect(first).not.toBe(second);
    expect(published).toHaveLength(1);
    expect(first[1]).toBe(optimistic.message);
    expect(second[1]).toBe(optimistic.message);
    expect(optimistic.message.content).toBe('Pending');
  });
});
