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

  it('drops a steered prompt after three restores instead of re-queueing forever', () => {
    const { result } = renderHook(() =>
      useOpenTuiLiveTurn({ config: {} as Config }),
    );
    act(() => result.current.submit('first prompt'));
    const { drainSteering, restoreSteering } = live.turns[0]
      ?.options as unknown as {
      drainSteering: () => OpenTuiSteeringSubmission[];
      restoreSteering: (
        submissions: readonly OpenTuiSteeringSubmission[],
      ) => void;
    };
    // Identity holds across the drain/restore cycle (the driver hands back
    // the original queue-entry objects), so the counter sees one entry.
    const steered: OpenTuiSteeringSubmission = {
      text: 'steer me',
      content: 'steer me',
      submittedPrompt: 'steer me',
    };
    for (let restore = 0; restore < 3; restore++) {
      act(() => restoreSteering([steered]));
      expect(result.current.messageQueue).toEqual(['steer me']);
      act(() => {
        expect(drainSteering()).toEqual([steered]);
      });
      expect(result.current.messageQueue).toEqual([]);
    }
    // The fourth restore exceeds the cap: the entry is dropped, not queued.
    act(() => restoreSteering([steered]));
    expect(result.current.messageQueue).toEqual([]);
  });
});
