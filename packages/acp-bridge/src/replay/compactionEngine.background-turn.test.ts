/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { BridgeEvent } from '../eventBus.js';
import { TurnBoundaryCompactionEngine } from './compactionEngine.js';

const backgroundTurn = {
  turnId: 'background-a',
  taskId: 'task-a',
  kind: 'shell',
  sourceTurnId: 'source-a',
  startedAt: 1000,
} as const;

function makeTextChunk(id: number, text: string): BridgeEvent {
  return {
    id,
    v: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text },
      },
    },
  };
}

function makeThoughtChunk(id: number, text: string): BridgeEvent {
  return {
    id,
    v: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text },
      },
    },
  };
}

function makeTurnComplete(id: number): BridgeEvent {
  return {
    id,
    v: 1,
    type: 'turn_complete',
    data: { stopReason: 'end_turn' },
  };
}

function withBackgroundTurn(
  event: BridgeEvent,
  descriptor: unknown,
  parentToolCallId?: string,
): BridgeEvent {
  (event.data as { update: Record<string, unknown> }).update['_meta'] = {
    backgroundTurn: descriptor,
    ...(parentToolCallId === undefined ? {} : { parentToolCallId }),
  };
  return event;
}

type ReplayedChunk = { text: string; backgroundTurn: unknown };

// Feeds the chunks, ends the turn and reads the text events the completed
// turn replays, in order.
function replayCompletedTurn(chunks: BridgeEvent[]): ReplayedChunk[] {
  const engine = new TurnBoundaryCompactionEngine();
  for (const chunk of chunks) {
    engine.ingest(chunk);
  }
  engine.ingest(makeTurnComplete(chunks.length + 1));
  return engine
    .snapshot()
    .compactedTurns.filter((event) => event.type === 'session_update')
    .map((event) => {
      const update = (
        event.data as {
          update: {
            content?: { text?: string };
            _meta?: { backgroundTurn?: unknown };
          };
        }
      ).update;
      return {
        text: update.content?.text ?? '',
        backgroundTurn: update._meta?.backgroundTurn,
      };
    });
}

describe('completed-turn replay of background-turn text chunks', () => {
  it.each([
    ['message', makeTextChunk],
    ['thought', makeThoughtChunk],
  ] as const)(
    'coalesces %s chunks that repeat one descriptor',
    (_kind, makeChunk) => {
      const replayed = replayCompletedTurn(
        ['first ', 'second ', 'third'].map((text, index) =>
          withBackgroundTurn(makeChunk(index + 1, text), backgroundTurn),
        ),
      );

      expect(replayed).toEqual([
        { text: 'first second third', backgroundTurn },
      ]);
    },
  );

  it.each([
    {
      name: 'a first-chunk-only toolUseId',
      firstTurn: { ...backgroundTurn, toolUseId: 'tool-1' },
      secondTurn: backgroundTurn,
    },
    {
      name: 'a different taskId',
      firstTurn: backgroundTurn,
      secondTurn: { ...backgroundTurn, taskId: 'task-b' },
    },
    {
      name: 'a different kind',
      firstTurn: backgroundTurn,
      secondTurn: { ...backgroundTurn, kind: 'agent' },
    },
    {
      name: 'a different startedAt',
      firstTurn: backgroundTurn,
      secondTurn: { ...backgroundTurn, startedAt: 1001 },
    },
    {
      name: 'a first-chunk-only sourceTurnId',
      firstTurn: backgroundTurn,
      secondTurn: {
        turnId: 'background-a',
        taskId: 'task-a',
        kind: 'shell',
        startedAt: 1000,
      },
    },
    {
      name: 'a first-chunk-only label',
      firstTurn: { ...backgroundTurn, label: 'Background task' },
      secondTurn: backgroundTurn,
    },
    {
      name: 'a different turnId',
      firstTurn: backgroundTurn,
      secondTurn: { ...backgroundTurn, turnId: 'background-b' },
    },
  ])(
    'keeps each chunk on its own event when a descriptor changes: $name',
    ({ firstTurn, secondTurn }) => {
      const replayed = replayCompletedTurn([
        withBackgroundTurn(makeTextChunk(1, 'first'), firstTurn),
        withBackgroundTurn(makeTextChunk(2, 'second'), secondTurn),
      ]);

      expect(replayed).toEqual([
        { text: 'first', backgroundTurn: firstTurn },
        { text: 'second', backgroundTurn: secondTurn },
      ]);
    },
  );

  it('keeps chunks apart under one parent when their descriptors differ', () => {
    const replayed = replayCompletedTurn([
      withBackgroundTurn(makeTextChunk(1, 'first'), backgroundTurn, 'tool-a'),
      withBackgroundTurn(
        makeTextChunk(2, 'second'),
        { ...backgroundTurn, taskId: 'task-b' },
        'tool-a',
      ),
    ]);

    expect(replayed).toEqual([
      { text: 'first', backgroundTurn },
      {
        text: 'second',
        backgroundTurn: { ...backgroundTurn, taskId: 'task-b' },
      },
    ]);
  });

  it('keeps a chunk whose descriptor does not validate as its own event', () => {
    const invalid = { turnId: 'background-a' };
    const replayed = replayCompletedTurn([
      withBackgroundTurn(makeTextChunk(1, 'first'), invalid),
      withBackgroundTurn(makeTextChunk(2, 'second'), invalid),
    ]);

    expect(replayed).toEqual([
      { text: 'first', backgroundTurn: invalid },
      { text: 'second', backgroundTurn: invalid },
    ]);
  });

  it('keeps a chunk whose descriptor carries an unmodelled field as its own event', () => {
    const unmodelled = { ...backgroundTurn, extension: 'retain-me' };
    const replayed = replayCompletedTurn([
      withBackgroundTurn(makeTextChunk(1, 'first'), unmodelled),
      withBackgroundTurn(makeTextChunk(2, 'second'), backgroundTurn),
    ]);

    expect(replayed).toEqual([
      { text: 'first', backgroundTurn: unmodelled },
      { text: 'second', backgroundTurn },
    ]);
  });
});
