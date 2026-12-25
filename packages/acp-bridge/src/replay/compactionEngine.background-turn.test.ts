/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { BridgeEvent } from '../eventBus.js';
import { TurnBoundaryCompactionEngine } from './compactionEngine.js';
import {
  backgroundTurn,
  descriptorChangeCases,
  makeTextChunk,
  makeThoughtChunk,
  makeTurnComplete,
} from './compactionEngine.test-helpers.js';

const chunkKinds = [
  ['message', makeTextChunk],
  ['thought', makeThoughtChunk],
] as const;

function withMeta(
  event: BridgeEvent,
  meta: Record<string, unknown>,
): BridgeEvent {
  (event.data as { update: Record<string, unknown> }).update['_meta'] = meta;
  return event;
}

function withBackgroundTurn(
  event: BridgeEvent,
  descriptor: unknown,
  parentToolCallId?: string,
): BridgeEvent {
  return withMeta(event, {
    backgroundTurn: descriptor,
    ...(parentToolCallId === undefined ? {} : { parentToolCallId }),
  });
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

describe('completed-turn replay of background-turn chunks', () => {
  it.each(chunkKinds)(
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

  it.each(chunkKinds)(
    'coalesces %s chunks of one background turn under one parent',
    (_kind, makeChunk) => {
      const replayed = replayCompletedTurn([
        withBackgroundTurn(makeChunk(1, 'first '), backgroundTurn, 'tool-a'),
        withBackgroundTurn(makeChunk(2, 'second'), backgroundTurn, 'tool-a'),
      ]);

      expect(replayed).toEqual([{ text: 'first second', backgroundTurn }]);
    },
  );

  it.each(chunkKinds)(
    'keeps a background-turn %s chunk apart from the plain chunk after it',
    (_kind, makeChunk) => {
      const replayed = replayCompletedTurn([
        withBackgroundTurn(makeChunk(1, 'first'), backgroundTurn),
        makeChunk(2, 'second'),
      ]);

      expect(replayed).toEqual([
        { text: 'first', backgroundTurn },
        { text: 'second', backgroundTurn: undefined },
      ]);
    },
  );

  it.each(chunkKinds)(
    'keeps a background-turn %s chunk apart from the plain chunk before it',
    (_kind, makeChunk) => {
      const replayed = replayCompletedTurn([
        makeChunk(1, 'first'),
        withBackgroundTurn(makeChunk(2, 'second'), backgroundTurn),
      ]);

      expect(replayed).toEqual([
        { text: 'first', backgroundTurn: undefined },
        { text: 'second', backgroundTurn },
      ]);
    },
  );

  it.each(
    chunkKinds.flatMap(([kind, makeChunk]) =>
      descriptorChangeCases.map((changes) => ({ kind, makeChunk, ...changes })),
    ),
  )(
    'keeps each $kind chunk on its own event when a descriptor changes: $name',
    ({ makeChunk, firstTurn, secondTurn }) => {
      const replayed = replayCompletedTurn([
        withBackgroundTurn(makeChunk(1, 'first'), firstTurn),
        withBackgroundTurn(makeChunk(2, 'second'), secondTurn),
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

  it.each(chunkKinds)(
    'keeps a %s chunk whose descriptor does not validate as its own event',
    (_kind, makeChunk) => {
      const invalid = { turnId: 'background-a' };
      const replayed = replayCompletedTurn([
        withBackgroundTurn(makeChunk(1, 'first'), invalid),
        withBackgroundTurn(makeChunk(2, 'second'), invalid),
      ]);

      expect(replayed).toEqual([
        { text: 'first', backgroundTurn: invalid },
        { text: 'second', backgroundTurn: invalid },
      ]);
    },
  );

  it.each(chunkKinds)(
    'keeps a %s chunk whose descriptor carries an unmodeled field as its own event',
    (_kind, makeChunk) => {
      const unmodeled = { ...backgroundTurn, extension: 'retain-me' };
      const replayed = replayCompletedTurn([
        withBackgroundTurn(makeChunk(1, 'first'), unmodeled),
        withBackgroundTurn(makeChunk(2, 'second'), backgroundTurn),
      ]);

      expect(replayed).toEqual([
        { text: 'first', backgroundTurn: unmodeled },
        { text: 'second', backgroundTurn },
      ]);
    },
  );

  it.each(chunkKinds)(
    "keeps arrival order when a raw %s chunk splits one parent's stream",
    (_kind, makeChunk) => {
      const unmodeled = { ...backgroundTurn, extension: 'retain-me' };
      const replayed = replayCompletedTurn([
        withBackgroundTurn(makeChunk(1, 'A'), backgroundTurn, 'tool-a'),
        withBackgroundTurn(makeChunk(2, 'B'), unmodeled, 'tool-a'),
        withBackgroundTurn(makeChunk(3, 'C'), backgroundTurn, 'tool-a'),
      ]);

      expect(replayed.map((chunk) => chunk.text)).toEqual(['A', 'B', 'C']);
    },
  );

  it.each([
    [
      'a hook lifecycle notice',
      { hookLifecycle: { executionId: 'hook', phase: 'started' } },
    ],
    [
      'a discrete message',
      {
        qwenDiscreteMessage: true,
        source: 'todo_stop_guard',
        attempt: 1,
        maxAttempts: 2,
      },
    ],
    [
      'an execution lifecycle notice',
      {
        executionLifecycle: {
          v: 1,
          kind: 'request',
          executionId: 'exec-1',
          sessionId: 'session-1',
          promptId: 'prompt-1',
          model: 'fake',
          startedAt: 1000,
          phase: 'started',
        },
      },
    ],
  ])(
    "keeps arrival order when %s splits one parent's message stream",
    (_raw, meta) => {
      const replayed = replayCompletedTurn([
        withBackgroundTurn(makeTextChunk(1, 'A'), backgroundTurn, 'tool-a'),
        withMeta(makeTextChunk(2, 'B'), {
          parentToolCallId: 'tool-a',
          ...meta,
        }),
        withBackgroundTurn(makeTextChunk(3, 'C'), backgroundTurn, 'tool-a'),
      ]);

      expect(replayed.map((chunk) => chunk.text)).toEqual(['A', 'B', 'C']);
    },
  );

  it.each(chunkKinds)(
    "keeps arrival order when a parent's %s stream returns to an earlier descriptor",
    (_kind, makeChunk) => {
      const replayed = replayCompletedTurn([
        withBackgroundTurn(makeChunk(1, 'A'), backgroundTurn, 'tool-a'),
        withBackgroundTurn(
          makeChunk(2, 'B'),
          { ...backgroundTurn, taskId: 'task-b' },
          'tool-a',
        ),
        withBackgroundTurn(makeChunk(3, 'C'), backgroundTurn, 'tool-a'),
      ]);

      expect(replayed.map((chunk) => chunk.text)).toEqual(['A', 'B', 'C']);
    },
  );

  it.each(chunkKinds)(
    'keeps arrival order when a plain %s chunk of the same parent sits between two of one background turn',
    (_kind, makeChunk) => {
      const replayed = replayCompletedTurn([
        withBackgroundTurn(makeChunk(1, 'A'), backgroundTurn, 'tool-a'),
        withMeta(makeChunk(2, 'B'), { parentToolCallId: 'tool-a' }),
        withBackgroundTurn(makeChunk(3, 'C'), backgroundTurn, 'tool-a'),
      ]);

      expect(replayed.map((chunk) => chunk.text)).toEqual(['A', 'B', 'C']);
    },
  );

  it.each([
    ['thought', makeThoughtChunk, makeTextChunk],
    ['text', makeTextChunk, makeThoughtChunk],
  ] as const)(
    'keeps arrival order when the other kind switches the turn under one parent (%s first)',
    (_kind, makeChunk, makeOther) => {
      const replayed = replayCompletedTurn([
        withBackgroundTurn(makeChunk(1, 'A'), backgroundTurn, 'tool-a'),
        withBackgroundTurn(
          makeOther(2, 'B'),
          { ...backgroundTurn, taskId: 'task-b' },
          'tool-a',
        ),
        withBackgroundTurn(makeChunk(3, 'C'), backgroundTurn, 'tool-a'),
      ]);

      expect(replayed.map((chunk) => chunk.text)).toEqual(['A', 'B', 'C']);
    },
  );

  it('still merges the current turn across the other kind under one parent', () => {
    const replayed = replayCompletedTurn([
      withBackgroundTurn(makeThoughtChunk(1, 'A'), backgroundTurn, 'tool-a'),
      withBackgroundTurn(makeTextChunk(2, 'B'), backgroundTurn, 'tool-a'),
      withBackgroundTurn(makeThoughtChunk(3, 'C'), backgroundTurn, 'tool-a'),
    ]);

    expect(replayed.map((chunk) => chunk.text)).toEqual(['AC', 'B']);
  });
});
