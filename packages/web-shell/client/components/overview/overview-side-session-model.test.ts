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
  buildSideSessionQueueAnchor,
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
    isCurrent: false,
    hasActivePrompt: false,
    hasRunningBackgroundTasks: false,
    pendingPromptCount: 0,
    isLive: false,
    hasPrNeedsAction: false,
    hasPrMergedPendingCleanup: false,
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
      canOpenCardInSidePane(
        makeCard('active-wt', {
          worktree: {
            slug: 'wt-active',
            path: '/ws-wt-active',
            branch: 'feat/active',
            canRestore: true,
          },
        }),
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
      {
        groupByParent: false,
        expandedParentIds: new Set(),
        sortByTime: 'desc',
      },
    );

    const navFirst = resolveSideSessionNavigation(
      rows,
      getSessionIdentity(first),
    );
    expect(navFirst.position).toBe(1);
    expect(navFirst.total).toBe(3);
    expect(navFirst.previous).toBeNull();
    expect(navFirst.next?.sessionId).toBe('s2');
    expect(navFirst.departed).toBe(false);

    const navSecond = resolveSideSessionNavigation(
      rows,
      getSessionIdentity(second),
    );
    expect(navSecond.position).toBe(2);
    expect(navSecond.total).toBe(3);
    expect(navSecond.previous?.sessionId).toBe('s1');
    expect(navSecond.next?.sessionId).toBe('s3');
    expect(navSecond.departed).toBe(false);

    const navThird = resolveSideSessionNavigation(
      rows,
      getSessionIdentity(third),
    );
    expect(navThird.position).toBe(3);
    expect(navThird.total).toBe(3);
    expect(navThird.previous?.sessionId).toBe('s2');
    expect(navThird.next).toBeNull();
    expect(navThird.departed).toBe(false);

    // Active session left the current filter without a stored anchor -> backward-compatible fallback to navigable[0].
    const navFilteredOut = resolveSideSessionNavigation(
      rows,
      getSessionIdentity(makeCard('approved-now-idle')),
    );
    expect(navFilteredOut.position).toBeNull();
    expect(navFilteredOut.total).toBe(3);
    expect(navFilteredOut.previous).toBeNull();
    expect(navFilteredOut.next?.sessionId).toBe('s1');
    expect(navFilteredOut.departed).toBe(true);
  });

  it('uses queue anchor to continue to adjacent neighbors when the active session departs', () => {
    const a = makeCard('a');
    const b = makeCard('b');
    const c = makeCard('c');
    const d = makeCard('d');
    const e = makeCard('e');
    const voice = makeCard('voice', { sourceType: 'qwen-live' });
    const fullRows = buildOverviewDisplayRows([a, b, voice, c, d, e], {
      groupByParent: false,
      expandedParentIds: new Set(),
    });

    const anchorC = buildSideSessionQueueAnchor(
      fullRows,
      getSessionIdentity(c),
    );
    expect(anchorC).toEqual({
      identity: getSessionIdentity(c),
      precedingIds: [getSessionIdentity(b), getSessionIdentity(a)],
      followingIds: [getSessionIdentity(d), getSessionIdentity(e)],
    });

    // When a new item X inserts at head while C is still present, keep C in place with updated position.
    const x = makeCard('x');
    const prependedRows = buildOverviewDisplayRows([x, a, b, c, d, e], {
      groupByParent: false,
      expandedParentIds: new Set(),
    });
    const navStillPresent = resolveSideSessionNavigation(
      prependedRows,
      getSessionIdentity(c),
      anchorC,
    );
    expect(navStillPresent).toEqual({
      position: 4,
      total: 6,
      previous: b,
      next: d,
      departed: false,
    });

    // When C leaves, next continues to D (not A) and previous points to B.
    const withoutC = buildOverviewDisplayRows([a, b, d, e], {
      groupByParent: false,
      expandedParentIds: new Set(),
    });
    expect(
      resolveSideSessionNavigation(withoutC, getSessionIdentity(c), anchorC),
    ).toEqual({
      position: null,
      total: 4,
      previous: b,
      next: d,
      departed: true,
    });

    // When both C and D leave, next skips straight to E; when B also leaves, previous skips back to A.
    const withoutBCD = buildOverviewDisplayRows([a, e], {
      groupByParent: false,
      expandedParentIds: new Set(),
    });
    expect(
      resolveSideSessionNavigation(withoutBCD, getSessionIdentity(c), anchorC),
    ).toEqual({
      position: null,
      total: 2,
      previous: a,
      next: e,
      departed: true,
    });

    // Head departure leaves previous null and advances to B.
    const anchorA = buildSideSessionQueueAnchor(
      fullRows,
      getSessionIdentity(a),
    );
    const withoutA = buildOverviewDisplayRows([b, c, d, e], {
      groupByParent: false,
      expandedParentIds: new Set(),
    });
    expect(
      resolveSideSessionNavigation(withoutA, getSessionIdentity(a), anchorA),
    ).toEqual({
      position: null,
      total: 4,
      previous: null,
      next: b,
      departed: true,
    });
  });

  it('handles tail departure, single remaining item, newly appended tail, empty queue, and stale anchors cleanly', () => {
    const a = makeCard('a');
    const b = makeCard('b');
    const c = makeCard('c');
    const x = makeCard('x');

    const rowsABC = buildOverviewDisplayRows([a, b, c], {
      groupByParent: false,
      expandedParentIds: new Set(),
    });
    const anchorC = buildSideSessionQueueAnchor(rowsABC, getSessionIdentity(c));

    // Tail C departs with [A, B] remaining -> previous is B, next wraps to A (first unhandled item).
    const rowsAB = buildOverviewDisplayRows([a, b], {
      groupByParent: false,
      expandedParentIds: new Set(),
    });
    expect(
      resolveSideSessionNavigation(rowsAB, getSessionIdentity(c), anchorC),
    ).toEqual({
      position: null,
      total: 2,
      previous: b,
      next: a,
      departed: true,
    });

    // Tail C departs with only [A] remaining -> both previous and next reach A so Next still works.
    const rowsA = buildOverviewDisplayRows([a], {
      groupByParent: false,
      expandedParentIds: new Set(),
    });
    expect(
      resolveSideSessionNavigation(rowsA, getSessionIdentity(c), anchorC),
    ).toEqual({
      position: null,
      total: 1,
      previous: a,
      next: a,
      departed: true,
    });

    // Tail B departs while new item X arrives after A -> previous is A, next picks X instead of duplicating A.
    const anchorB = buildSideSessionQueueAnchor(rowsAB, getSessionIdentity(b));
    const rowsAX = buildOverviewDisplayRows([a, x], {
      groupByParent: false,
      expandedParentIds: new Set(),
    });
    expect(
      resolveSideSessionNavigation(rowsAX, getSessionIdentity(b), anchorB),
    ).toEqual({
      position: null,
      total: 2,
      previous: a,
      next: x,
      departed: true,
    });

    // Empty navigable queue (including voice-only rows) marks active session as departed without neighbors.
    const voiceOnly = buildOverviewDisplayRows(
      [makeCard('v', { sourceType: 'qwen-live' })],
      {
        groupByParent: false,
        expandedParentIds: new Set(),
      },
    );
    expect(
      resolveSideSessionNavigation(voiceOnly, getSessionIdentity(c), anchorC),
    ).toEqual({
      position: null,
      total: 0,
      previous: null,
      next: null,
      departed: true,
    });

    // No open session is never considered departed, even when queue is empty.
    expect(resolveSideSessionNavigation(voiceOnly, null, anchorC)).toEqual({
      position: null,
      total: 0,
      previous: null,
      next: null,
      departed: false,
    });
    expect(buildSideSessionQueueAnchor(rowsABC, null)).toBeNull();
    expect(
      buildSideSessionQueueAnchor(rowsAB, getSessionIdentity(c)),
    ).toBeNull();

    // Anchor from a different session identity is never cross-applied to another active session.
    const rowsDE = buildOverviewDisplayRows([makeCard('d'), makeCard('e')], {
      groupByParent: false,
      expandedParentIds: new Set(),
    });
    const staleAnchor = {
      identity: getSessionIdentity(c),
      precedingIds: [getSessionIdentity(makeCard('e'))],
      followingIds: [getSessionIdentity(makeCard('e'))],
    };
    expect(
      resolveSideSessionNavigation(rowsDE, getSessionIdentity(x), staleAnchor),
    ).toEqual({
      position: null,
      total: 2,
      previous: null,
      next: rowsDE[0]!.card,
      departed: true,
    });
  });

  it('disambiguates identical sessionIds across different workspaces in queue anchors', () => {
    const wsA1 = makeCard('shared', { workspaceCwd: '/ws-a' });
    const wsB1 = makeCard('shared', { workspaceCwd: '/ws-b' });
    const wsA2 = makeCard('next-a', { workspaceCwd: '/ws-a' });
    const rows = buildOverviewDisplayRows([wsA1, wsB1, wsA2], {
      groupByParent: false,
      expandedParentIds: new Set(),
    });
    const anchorB = buildSideSessionQueueAnchor(rows, getSessionIdentity(wsB1));
    const afterBDeparts = buildOverviewDisplayRows([wsA1, wsA2], {
      groupByParent: false,
      expandedParentIds: new Set(),
    });
    expect(
      resolveSideSessionNavigation(
        afterBDeparts,
        getSessionIdentity(wsB1),
        anchorB,
      ),
    ).toEqual({
      position: null,
      total: 2,
      previous: wsA1,
      next: wsA2,
      departed: true,
    });
  });
});
