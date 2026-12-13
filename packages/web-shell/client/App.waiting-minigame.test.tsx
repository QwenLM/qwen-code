// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { renderApp, flush, testState } from './test/app-fixture';
import { describe, expect, it, vi } from 'vitest';

const minigame = vi.hoisted(() => ({ mounts: 0 }));

vi.mock('./components/LiveTranscriptSections', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('./components/LiveTranscriptSections')
    >();
  return {
    ...actual,
    LiveWaitingMinigame: (props: { open: boolean }) => {
      minigame.mounts += 1;
      return actual.LiveWaitingMinigame(props as never);
    },
  };
});

describe('App waiting minigame mounting', () => {
  it('does not mount a second transcript pipeline while the card is closed during an active turn', async () => {
    minigame.mounts = 0;
    testState.streamingState = 'responding';
    const { container } = renderApp();
    await flush();
    await flush();

    // The turn is active (composer status row rendered) but the card is closed,
    // so the wrapper — and its full transcript projection — must not mount.
    expect(
      container.querySelector('[data-web-shell-composer-status-row]'),
    ).not.toBeNull();
    expect(minigame.mounts).toBe(0);
  });
});
