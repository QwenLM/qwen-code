// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it } from 'vitest';
import {
  buildOverviewDisplayRows,
  getSessionIdentity,
  type SessionCard,
} from './overview-model';
import {
  canOpenCardInSidePane,
  clampOverviewSplitRatio,
  OVERVIEW_DEFAULT_SPLIT_RATIO,
  OVERVIEW_MAX_SPLIT_RATIO,
  OVERVIEW_MIN_SPLIT_RATIO,
  OVERVIEW_SIDE_PANEL_STORAGE_KEY,
  OVERVIEW_SPLIT_RATIO_STORAGE_KEY,
  readOverviewSidePanelPreference,
  readOverviewSplitRatio,
  resolveSideSessionNavigation,
  writeOverviewSidePanelPreference,
  writeOverviewSplitRatio,
} from './overview-side-session-model';

function makeCard(
  sessionId: string,
  extra: Partial<SessionCard> = {},
): SessionCard {
  return {
    sessionId,
    workspaceCwd: '/ws',
    label: `Session ${sessionId}`,
    status: 'idle',
    updatedAt: '2026-12-14T10:00:00.000Z',
    updatedAtMs: Date.parse('2026-12-14T10:00:00.000Z'),
    isCurrent: false,
    hasActivePrompt: false,
    hasPendingPermission: false,
    hasPendingQuestion: false,
    hasLiveChannel: false,
    clientCount: 0,
    ...extra,
  };
}

describe('overview-side-session-model', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('defaults side panel preference to enabled and persists toggles', () => {
    expect(readOverviewSidePanelPreference()).toBe(true);

    writeOverviewSidePanelPreference(false);
    expect(window.localStorage.getItem(OVERVIEW_SIDE_PANEL_STORAGE_KEY)).toBe(
      '0',
    );
    expect(readOverviewSidePanelPreference()).toBe(false);

    writeOverviewSidePanelPreference(true);
    expect(window.localStorage.getItem(OVERVIEW_SIDE_PANEL_STORAGE_KEY)).toBe(
      '1',
    );
    expect(readOverviewSidePanelPreference()).toBe(true);

    window.localStorage.setItem(OVERVIEW_SIDE_PANEL_STORAGE_KEY, 'corrupt');
    expect(readOverviewSidePanelPreference()).toBe(true);
  });

  it('clamps split ratio against static bounds and container pixel minimums', () => {
    expect(readOverviewSplitRatio()).toBe(OVERVIEW_DEFAULT_SPLIT_RATIO);

    expect(clampOverviewSplitRatio(0.05)).toBe(OVERVIEW_MIN_SPLIT_RATIO);
    expect(clampOverviewSplitRatio(0.95)).toBe(OVERVIEW_MAX_SPLIT_RATIO);
    expect(clampOverviewSplitRatio(Number.NaN)).toBe(
      OVERVIEW_DEFAULT_SPLIT_RATIO,
    );

    // For a 1000px container, left >= 320px (0.32) and right >= 420px (max left 0.58).
    expect(clampOverviewSplitRatio(0.25, 1000)).toBeCloseTo(0.32, 4);
    expect(clampOverviewSplitRatio(0.64, 1000)).toBeCloseTo(0.58, 4);
    expect(clampOverviewSplitRatio(0.45, 1000)).toBeCloseTo(0.45, 4);

    // Impossible container width falls back cleanly to default ratio.
    expect(clampOverviewSplitRatio(0.5, 500)).toBe(
      OVERVIEW_DEFAULT_SPLIT_RATIO,
    );

    writeOverviewSplitRatio(0.51234);
    expect(window.localStorage.getItem(OVERVIEW_SPLIT_RATIO_STORAGE_KEY)).toBe(
      '0.5123',
    );
    expect(readOverviewSplitRatio()).toBeCloseTo(0.5123, 4);
  });

  it('excludes live voice and removed-worktree cards from side pane eligibility', () => {
    expect(canOpenCardInSidePane(makeCard('ws-1'))).toBe(true);
    expect(
      canOpenCardInSidePane(
        makeCard('standalone-1', { sourceType: 'standalone' }),
      ),
    ).toBe(true);
    expect(
      canOpenCardInSidePane(makeCard('voice-1', { sourceType: 'qwen-live' })),
    ).toBe(false);
    expect(
      canOpenCardInSidePane(
        makeCard('voice-2', { sourceId: 'realtime_voice:conv-123' }),
      ),
    ).toBe(false);
    expect(
      canOpenCardInSidePane(
        makeCard('removed-wt', {
          worktree: {
            kind: 'worktree',
            worktreeRemoved: true,
            canRestore: true,
          },
        }),
      ),
    ).toBe(false);
  });

  it('resolves queue navigation across navigable display rows and advances when active leaves filter', () => {
    const first = makeCard('s1');
    const voice = makeCard('s-voice', { sourceType: 'qwen-live' });
    const second = makeCard('s2');
    const removedWt = makeCard('s-wt', {
      worktree: { kind: 'worktree', worktreeRemoved: true, canRestore: true },
    });
    const third = makeCard('s3');
    const rows = buildOverviewDisplayRows(
      [first, voice, second, removedWt, third],
      false,
      new Set(),
      'desc',
    );

    const navFirst = resolveSideSessionNavigation(
      rows,
      getSessionIdentity(first),
    );
    expect(navFirst.position).toBe(1);
    expect(navFirst.total).toBe(3);
    expect(navFirst.previous).toBeNull();
    expect(navFirst.next?.sessionId).toBe('s2');

    const navSecond = resolveSideSessionNavigation(
      rows,
      getSessionIdentity(second),
    );
    expect(navSecond.position).toBe(2);
    expect(navSecond.total).toBe(3);
    expect(navSecond.previous?.sessionId).toBe('s1');
    expect(navSecond.next?.sessionId).toBe('s3');

    const navThird = resolveSideSessionNavigation(
      rows,
      getSessionIdentity(third),
    );
    expect(navThird.position).toBe(3);
    expect(navThird.total).toBe(3);
    expect(navThird.previous?.sessionId).toBe('s2');
    expect(navThird.next).toBeNull();

    // Active session left the current filter (e.g. approved under "Needs attention").
    const navFilteredOut = resolveSideSessionNavigation(
      rows,
      getSessionIdentity(makeCard('approved-now-idle')),
    );
    expect(navFilteredOut.position).toBeNull();
    expect(navFilteredOut.total).toBe(3);
    expect(navFilteredOut.previous).toBeNull();
    expect(navFilteredOut.next?.sessionId).toBe('s1');
  });
});
