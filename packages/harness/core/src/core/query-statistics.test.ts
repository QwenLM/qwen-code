/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { ModelRequestRunnerEvent } from '../model-request/types.js';
import { cloneUsage } from '../protocol/provider/empty-usage.js';
import type { NonNullableUsage } from '../protocol/schemas/common.js';
import type { TurnStepInput, TurnStepResult } from './turn-hooks.js';
import { QueryStatistics } from './query-statistics.js';
import { QueryTurn } from './query-turn.js';

const event: ModelRequestRunnerEvent = {
  type: 'stream_event',
  event: {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'text_delta', text: '正文' },
  },
};
const stepInput = { model: 'model', messageCount: 1 };

function summary(
  input: TurnStepInput,
  usage: Partial<NonNullableUsage> | null = {},
): TurnStepResult {
  return {
    turnId: input.turnId,
    index: input.index,
    answer: 'answer',
    toolUses: [],
    stopReason: 'end_turn',
    usage: usage && { ...cloneUsage(), ...usage, model: input.model },
  };
}

function createTurn() {
  const statistics = new QueryStatistics();
  const turn = new QueryTurn({
    turnId: 'turn',
    sessionId: 'session',
    signal: new AbortController().signal,
    modules: [statistics.turnHookModule],
  });
  return { turn, statistics };
}

describe('QueryStatistics', () => {
  it('sums credits from settled steps', async () => {
    const { turn, statistics } = createTurn();
    for (const usage of [
      { credits: 2, original_credits: 5.5 },
      { credits: 1.25, original_credits: 2 },
      null,
    ]) {
      const stream = turn.step(stepInput, async function* (input) {
        yield event;
        return summary(input, usage);
      });
      await stream.next();
      await stream.next();
    }
    expect(statistics.snapshot()).toEqual({
      totalCredits: 3.25,
      totalOriginalCredits: 7.5,
    });
    expect(new QueryStatistics().snapshot()).toEqual({
      totalCredits: 0,
      totalOriginalCredits: 0,
    });
  });

  it('ignores non-finite credits', async () => {
    const { turn, statistics } = createTurn();
    const stream = turn.step(stepInput, async function* (input) {
      yield event;
      return summary(input, {
        credits: Number.NaN,
        original_credits: Number.POSITIVE_INFINITY,
      });
    });
    await stream.next();
    await stream.next();
    expect(statistics.snapshot()).toEqual({
      totalCredits: 0,
      totalOriginalCredits: 0,
    });
  });

  it('does not settle a step closed by the consumer or failed by the core', async () => {
    const { turn, statistics } = createTurn();
    const closed = turn.step(stepInput, async function* (input) {
      yield event;
      return summary(input, { credits: 4 });
    });
    await closed.next();
    await closed.return(undefined as never);

    const failure = new Error('failed');
    const failed = turn.step(stepInput, async function* () {
      yield event;
      throw failure;
    });
    await failed.next();
    await expect(failed.next()).rejects.toBe(failure);

    expect(statistics.snapshot().totalCredits).toBe(0);
  });
});
