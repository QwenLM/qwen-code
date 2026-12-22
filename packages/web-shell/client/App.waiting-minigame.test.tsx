// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, useEffect } from 'react';
import { renderApp, flush, testState } from './test/app-fixture';
import { describe, expect, it, vi } from 'vitest';

const minigame = vi.hoisted(() => ({
  mounts: 0,
  unmounts: 0,
  openHistory: [] as boolean[],
}));

vi.mock('./components/WaitingMinigame', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./components/WaitingMinigame')>();
  return {
    ...actual,
    WaitingMinigame: (props: { open: boolean }) => {
      minigame.openHistory.push(props.open);
      useEffect(() => {
        minigame.mounts += 1;
        return () => {
          minigame.unmounts += 1;
        };
      }, []);
      return null;
    },
  };
});

describe('App waiting minigame mounting', () => {
  it('defers the second transcript pipeline until opened and preserves the instance across close/reopen', async () => {
    minigame.mounts = 0;
    minigame.unmounts = 0;
    minigame.openHistory = [];
    testState.streamingState = 'responding';
    testState.renderStreamingTrailing = true;
    const { container, rerender } = renderApp();
    await flush();
    await flush();

    // The turn is active (composer status row rendered) but the card is closed,
    // so neither WaitingMinigame nor its structural transcript pipeline mounts.
    expect(
      container.querySelector('[data-web-shell-composer-status-row]'),
    ).not.toBeNull();
    expect(minigame.mounts).toBe(0);
    expect(
      testState.snapshotCallOptions.some((o) => o?.structuralOnly === true),
    ).toBe(false);

    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-component="waiting-minigame-trigger"]',
    );
    expect(trigger).not.toBeNull();

    // Opening mounts once; closing and reopening during the same wait keeps the
    // instance mounted so WaitingMinigame's pause-on-close effect preserves boards.
    act(() => trigger!.click());
    await flush();
    expect(minigame.mounts).toBe(1);
    expect(minigame.unmounts).toBe(0);
    expect(minigame.openHistory.at(-1)).toBe(true);
    expect(
      testState.snapshotCallOptions.some((o) => o?.structuralOnly === true),
    ).toBe(true);

    act(() => trigger!.click());
    await flush();
    expect(minigame.mounts).toBe(1);
    expect(minigame.unmounts).toBe(0);
    expect(minigame.openHistory.at(-1)).toBe(false);

    act(() => trigger!.click());
    await flush();
    expect(minigame.mounts).toBe(1);
    expect(minigame.unmounts).toBe(0);
    expect(minigame.openHistory.at(-1)).toBe(true);

    // Retained state belongs to the active wait, never the whole session.
    testState.streamingState = 'idle';
    act(() => rerender());
    await flush();
    expect(minigame.mounts).toBe(1);
    expect(minigame.unmounts).toBe(1);
  });
});
