/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

/**
 * The mid-turn steering queue's restore cap (#23098): a steered prompt the
 * settle keeps reporting as undelivered must not loop forever through
 * drain → restore → drain, redelivering a message the model may already
 * have answered. `live-turn.test.ts` holds the rest of the driver coverage
 * and is at the CI test-file-size ceiling, so this topic lives beside it.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { Config } from '@qwen-code/qwen-code-core';
import type { OpenTuiSteeringSubmission } from './live-session.js';
import { useOpenTuiLiveTurn } from './live-turn.js';

// Stream-layer stub: records each turn's options and holds the first turn
// open until the test releases it, so the steering queue stays live.
const live = vi.hoisted(() => ({
  turns: [] as Array<{ options: unknown }>,
  waiters: [] as Array<() => void>,
}));

vi.mock('./live-session.js', () => ({
  nextLivePromptId: () => `session-1########${live.turns.length}`,
  async *livePromptEvents(
    _config: unknown,
    _prompt: unknown,
    _signal: AbortSignal,
    options: unknown,
  ) {
    live.turns.push({ options });
    await new Promise<void>((resolve) => live.waiters.push(resolve));
    yield { type: 'done' };
  },
}));

describe('useOpenTuiLiveTurn steering restore cap', () => {
  beforeEach(() => {
    live.turns.length = 0;
    live.waiters.length = 0;
    vi.restoreAllMocks();
  });

  const steeringOptions = (turn: number) =>
    live.turns[turn - 1]?.options as unknown as {
      drainSteering: () => OpenTuiSteeringSubmission[];
      restoreSteering: (
        submissions: readonly OpenTuiSteeringSubmission[],
        settleDriven?: boolean,
      ) => void;
    };
  const steeredEntry: OpenTuiSteeringSubmission = {
    text: 'steer me',
    content: 'steer me',
    submittedPrompt: 'steer me',
  };

  it('drops a steered prompt after three settle-driven restores', () => {
    const { result } = renderHook(() =>
      useOpenTuiLiveTurn({ config: {} as Config }),
    );
    act(() => result.current.submit('first prompt'));
    const { drainSteering, restoreSteering } = steeringOptions(1);
    // Identity holds across the drain/restore cycle (the driver hands back
    // the original queue-entry objects), so the counter sees one entry.
    for (let restore = 0; restore < 3; restore++) {
      act(() => restoreSteering([steeredEntry], true));
      expect(result.current.messageQueue).toEqual(['steer me']);
      act(() => {
        expect(drainSteering()).toEqual([steeredEntry]);
      });
      expect(result.current.messageQueue).toEqual([]);
    }
    // The fourth settle-driven restore exceeds the cap: the entry is
    // dropped, not queued.
    act(() => restoreSteering([steeredEntry], true));
    expect(result.current.messageQueue).toEqual([]);
  });

  it('never counts restores the CLI itself decides on (R1-1)', () => {
    // The abort / empty-response-batch / failed-memory-refresh paths hand
    // the batch back without a settle marker. Four ordinary failures must
    // not spend the loop's budget and drop the entry.
    const { result } = renderHook(() =>
      useOpenTuiLiveTurn({ config: {} as Config }),
    );
    act(() => result.current.submit('first prompt'));
    const { drainSteering, restoreSteering } = steeringOptions(1);
    for (let restore = 0; restore < 4; restore++) {
      act(() => restoreSteering([steeredEntry]));
      expect(result.current.messageQueue).toEqual(['steer me']);
      act(() => {
        expect(drainSteering()).toEqual([steeredEntry]);
      });
      expect(result.current.messageQueue).toEqual([]);
    }
  });
});
