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
 * have answered — but past the cap it is deferred to the next turn, never
 * silently dropped. `live-turn.test.ts` holds the rest of the driver
 * coverage and is at the CI test-file-size ceiling, so this topic lives
 * beside it.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { Config } from '@qwen-code/qwen-code-core';
import type { OpenTuiSteeringSubmission } from './live-session.js';
import { useOpenTuiLiveTurn } from './live-turn.js';

// Stream-layer stub: records each turn's prompt and options and holds the
// first turn open until the test releases it, so the steering queue stays
// live and a released turn replays the queue as the next turn.
const live = vi.hoisted(() => ({
  turns: [] as Array<{ prompt: unknown; options: unknown }>,
  waiters: [] as Array<() => void>,
}));

vi.mock('./live-session.js', () => ({
  nextLivePromptId: () => `session-1########${live.turns.length}`,
  async *livePromptEvents(
    _config: unknown,
    prompt: unknown,
    _signal: AbortSignal,
    options: unknown,
  ) {
    live.turns.push({ prompt, options });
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
  // Drives the real production cycle: the drained object is what comes
  // back and what gets re-drained, so the counter keys on the queue-entry
  // identity the real chain preserves (drainQueue →
  // resolveSteeredPromptParts → restoreSteering) — a layer that handed
  // back copies would break the `toBe` checks below, not pass silently.
  const cycle = (
    drainSteering: () => OpenTuiSteeringSubmission[],
  ): OpenTuiSteeringSubmission[] => {
    let drained: OpenTuiSteeringSubmission[] = [];
    act(() => {
      drained = drainSteering();
    });
    return drained;
  };

  it('defers a steered prompt to the next turn after three settle-driven restores', async () => {
    const { result } = renderHook(() =>
      useOpenTuiLiveTurn({ config: {} as Config }),
    );
    act(() => result.current.submit('first prompt'));
    act(() => result.current.submit('steer me'));
    const { drainSteering, restoreSteering } = steeringOptions(1);
    let drained = cycle(drainSteering);
    for (let restore = 0; restore < 3; restore++) {
      const fed = drained;
      act(() => restoreSteering(fed, true));
      expect(result.current.messageQueue).toEqual(['steer me']);
      drained = cycle(drainSteering);
      expect(drained).toHaveLength(1);
      expect(drained[0]).toBe(fed[0]);
    }
    // The fourth settle-driven restore exceeds the cap: the entry is kept
    // but deferred out of steering — the drain → restore → drain loop can
    // never pick it up again.
    act(() => restoreSteering(drained, true));
    expect(result.current.messageQueue).toEqual(['steer me']);
    expect(cycle(drainSteering)).toEqual([]);
    // Lossless: the turn ending still delivers it, as the next turn.
    await act(async () => {
      for (const wake of live.waiters.splice(0)) wake();
      await vi.waitFor(() => expect(live.turns).toHaveLength(2));
    });
    expect(live.turns[1]?.prompt).toBe('steer me');
  });

  it('never counts restores the CLI itself decides on (R1-1)', () => {
    // The abort / empty-response-batch / failed-memory-refresh / round
    // finally paths hand the batch back without a settle marker. Four
    // ordinary failures must not spend the loop's budget.
    const { result } = renderHook(() =>
      useOpenTuiLiveTurn({ config: {} as Config }),
    );
    act(() => result.current.submit('first prompt'));
    act(() => result.current.submit('steer me'));
    const { drainSteering, restoreSteering } = steeringOptions(1);
    let drained = cycle(drainSteering);
    for (let restore = 0; restore < 4; restore++) {
      const fed = drained;
      act(() => restoreSteering(fed));
      expect(result.current.messageQueue).toEqual(['steer me']);
      drained = cycle(drainSteering);
      expect(drained).toHaveLength(1);
      expect(drained[0]).toBe(fed[0]);
    }
  });

  it('defers only the over-cap entry when a batch mixes them', () => {
    // 'stale' cycles to the cap; 'fresh' rides back uncounted, the way a
    // blocked sibling leaves the settled batch (resolveSteeredPromptParts
    // filters per-entry). Only the over-cap entry loses steering.
    const { result } = renderHook(() =>
      useOpenTuiLiveTurn({ config: {} as Config }),
    );
    act(() => result.current.submit('first prompt'));
    act(() => result.current.submit('stale'));
    act(() => result.current.submit('fresh'));
    const { drainSteering, restoreSteering } = steeringOptions(1);
    let drained = cycle(drainSteering);
    const [staleEntry, freshEntry] = drained;
    for (let restore = 0; restore < 3; restore++) {
      act(() => restoreSteering([staleEntry], true));
      act(() => restoreSteering([freshEntry]));
      drained = cycle(drainSteering);
      expect(drained).toEqual([freshEntry, staleEntry]);
    }
    // The fourth settle-driven restore defers only the over-cap entry; the
    // fresh sibling is still steering material, and the deferred entry
    // stays a visible queue row until the next turn delivers it.
    act(() => restoreSteering([staleEntry], true));
    act(() => restoreSteering([freshEntry]));
    drained = cycle(drainSteering);
    expect(drained).toEqual([freshEntry]);
    expect(result.current.messageQueue).toEqual(['stale']);
  });
});
