/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { ChangeOverviewUnit } from '../artifacts/change-overview';
import {
  buildChangesScopes,
  buildUnifiedChangesTab,
  dedupeRestoredChangesTabs,
  getInitialChangesScope,
  parseLegacyChangeOverviewTab,
  prepareRestoredReviewTab,
  resolveSelectedChangesScope,
  restoreUncommittedChangesTab,
} from './unified-changes-scopes';

const sampleUnits: ChangeOverviewUnit[] = [
  {
    kind: 'uncommitted',
    id: 'uncommitted',
    files: [{ path: 'a.ts', additions: 2, deletions: 0 }],
    additions: 2,
    deletions: 0,
    filesCount: 1,
    hiddenCount: 0,
  },
  {
    kind: 'pr',
    id: 'pr:20',
    number: 20,
    title: '#20',
    url: 'https://github.com/o/r/pull/20',
    state: 'ready',
    files: [{ path: 'b.ts', additions: 5, deletions: 1 }],
    additions: 5,
    deletions: 1,
    filesCount: 1,
    hiddenCount: 0,
  },
  {
    kind: 'pr',
    id: 'pr:10',
    number: 10,
    title: '#10',
    url: 'https://github.com/o/r/pull/10',
    state: 'ready',
    files: [{ path: 'c.ts', additions: 3, deletions: 0 }],
    additions: 3,
    deletions: 0,
    filesCount: 1,
    hiddenCount: 0,
  },
  {
    kind: 'commit',
    id: 'commit:abc',
    sha: 'abc1234',
    shortSha: 'abc1234',
    subject: 'feat: loose',
    files: [{ path: 'd.ts', additions: 1, deletions: 0 }],
    additions: 1,
    deletions: 0,
    filesCount: 1,
    hiddenCount: 0,
  },
];

describe('buildChangesScopes', () => {
  it('places Uncommitted first, Turn second, bound PRs in order, and commits last', () => {
    const scopes = buildChangesScopes({
      gitOverviewEnabled: true,
      gitAvailable: true,
      units: sampleUnits,
      turnChangesCount: 2,
    });
    expect(scopes.map((s) => s.id)).toEqual([
      'uncommitted',
      'turn',
      'pr:20',
      'pr:10',
      'commit:abc',
    ]);
  });

  it('omits Turn when there are no turn changes', () => {
    const scopes = buildChangesScopes({
      gitOverviewEnabled: true,
      gitAvailable: true,
      units: sampleUnits,
      turnChangesCount: 0,
    });
    expect(scopes.map((s) => s.id)).toEqual([
      'uncommitted',
      'pr:20',
      'pr:10',
      'commit:abc',
    ]);
  });

  it('returns only Turn when git is disabled or unavailable', () => {
    expect(
      buildChangesScopes({
        gitOverviewEnabled: false,
        gitAvailable: true,
        units: sampleUnits,
        turnChangesCount: 3,
      }).map((s) => s.id),
    ).toEqual(['turn']);

    expect(
      buildChangesScopes({
        gitOverviewEnabled: true,
        gitAvailable: false,
        units: [],
        turnChangesCount: 3,
      }).map((s) => s.id),
    ).toEqual(['turn']);
  });
});

describe('resolveSelectedChangesScope', () => {
  it('falls back from uncommitted to turn when workspace is confirmed non-git', () => {
    const scopes = buildChangesScopes({
      gitOverviewEnabled: true,
      gitAvailable: false,
      units: [],
      turnChangesCount: 2,
    });
    expect(
      resolveSelectedChangesScope({
        scopes,
        selectedId: 'uncommitted',
        gitOverviewEnabled: true,
        gitAvailable: false,
        loading: false,
        loadFailed: false,
        hasTurnChanges: true,
      }),
    ).toBe('turn');
  });

  it('keeps uncommitted while loading and falls back to turn on transient failure when turn edits exist', () => {
    const scopes = buildChangesScopes({
      gitOverviewEnabled: true,
      gitAvailable: true,
      units: [],
      turnChangesCount: 2,
    });
    expect(
      resolveSelectedChangesScope({
        scopes,
        selectedId: 'uncommitted',
        gitOverviewEnabled: true,
        gitAvailable: true,
        loading: true,
        loadFailed: false,
        hasTurnChanges: true,
      }),
    ).toBe('uncommitted');
    expect(
      resolveSelectedChangesScope({
        scopes,
        selectedId: 'uncommitted',
        gitOverviewEnabled: true,
        gitAvailable: true,
        loading: false,
        loadFailed: true,
        hasTurnChanges: true,
      }),
    ).toBe('turn');
    expect(
      resolveSelectedChangesScope({
        scopes,
        selectedId: 'uncommitted',
        gitOverviewEnabled: true,
        gitAvailable: true,
        loading: false,
        loadFailed: true,
        hasTurnChanges: false,
      }),
    ).toBe('uncommitted');
  });

  it('keeps turn selected immediately even while git scopes are still loading', () => {
    expect(
      resolveSelectedChangesScope({
        scopes: [],
        selectedId: 'turn',
        gitOverviewEnabled: true,
        gitAvailable: true,
        loading: true,
        loadFailed: false,
        hasTurnChanges: true,
      }),
    ).toBe('turn');
  });

  it('falls back to the first available scope when a PR disappears after refresh', () => {
    const scopes = buildChangesScopes({
      gitOverviewEnabled: true,
      gitAvailable: true,
      units: sampleUnits.slice(0, 1),
      turnChangesCount: 1,
    });
    expect(
      resolveSelectedChangesScope({
        scopes,
        selectedId: 'pr:20',
        gitOverviewEnabled: true,
        gitAvailable: true,
        loading: false,
        loadFailed: false,
        hasTurnChanges: true,
      }),
    ).toBe('uncommitted');
  });
});

describe('getInitialChangesScope', () => {
  it('honors turn when turn edits exist, defaults unspecified review tabs with edits to turn, and preserves an explicit uncommitted intent', () => {
    expect(getInitialChangesScope('turn', true, true)).toBe('turn');
    expect(getInitialChangesScope('turn', true, false)).toBe('uncommitted');
    expect(getInitialChangesScope('uncommitted', true, true)).toBe(
      'uncommitted',
    );
    // Keep the explicit uncommitted intent even while git overview is not
    // active yet; resolveSelectedChangesScope maps it to turn transiently and
    // back to uncommitted once git overview becomes available.
    expect(getInitialChangesScope('uncommitted', false, true)).toBe(
      'uncommitted',
    );
    expect(getInitialChangesScope(undefined, true, true)).toBe('turn');
    expect(getInitialChangesScope(undefined, true, false)).toBe('uncommitted');
  });
});

describe('persisted Changes tab migration and deduplication', () => {
  it('parses legacy change_overview tabs into review tabs on uncommitted scope', () => {
    expect(
      parseLegacyChangeOverviewTab({
        id: 'change_overview',
        kind: 'change_overview',
        workspaceCwd: '/repo',
        workspaceId: 'ws-1',
        sessionId: 's1',
      }),
    ).toEqual({
      id: 'review',
      kind: 'review',
      title: '',
      workspaceCwd: '/repo',
      workspaceId: 'ws-1',
      sourceSessionId: 's1',
      initialScope: 'uncommitted',
    });
    expect(
      parseLegacyChangeOverviewTab({
        id: 'change_overview',
        kind: 'change_overview',
      }),
    ).toBeUndefined();
  });

  it('deduplicates legacy review + migrated change_overview tabs and remaps activeTabId', () => {
    const legacyReview = {
      id: 'review',
      kind: 'review',
      changes: [{ toolCallId: 'tc1' }],
      sourceTurnId: 'turn-1',
      sourceToolCallIds: ['tc1'],
    };
    const migratedOverview = {
      id: 'review',
      kind: 'review',
      initialScope: 'uncommitted' as const,
    };
    const other = { id: 'files', kind: 'files' };

    const activeOverview = dedupeRestoredChangesTabs(
      [legacyReview, other, migratedOverview],
      'change_overview',
    );
    expect(activeOverview.activeTabId).toBe('review');
    expect(activeOverview.tabs).toHaveLength(2);
    expect(activeOverview.tabs[0]).toEqual({
      ...legacyReview,
      initialScope: 'uncommitted',
    });

    const activeReview = dedupeRestoredChangesTabs(
      [migratedOverview, legacyReview],
      'review',
    );
    expect(activeReview.activeTabId).toBe('review');
    expect(activeReview.tabs).toHaveLength(1);
    expect(activeReview.tabs[0]).toMatchObject({
      sourceTurnId: 'turn-1',
      initialScope: 'turn',
    });

    const activeReviewReverse = dedupeRestoredChangesTabs(
      [legacyReview, migratedOverview],
      'review',
    );
    expect(activeReviewReverse.tabs).toHaveLength(1);
    expect(activeReviewReverse.tabs[0]).toMatchObject({
      sourceTurnId: 'turn-1',
      initialScope: 'turn',
    });
  });

  it('defaults a legacy Turn review tab to Turn even when another tab is active', () => {
    const legacyReview = {
      id: 'review',
      kind: 'review',
      sourceTurnId: 'turn-1',
      sourceToolCallIds: ['tc1'],
    };
    const files = { id: 'files', kind: 'files' };
    for (const tabs of [
      [legacyReview, files],
      [files, legacyReview],
    ]) {
      for (const activeTabId of ['files', null]) {
        const result = dedupeRestoredChangesTabs(tabs, activeTabId);
        expect(result.tabs.find((tab) => tab.id === 'review')).toMatchObject({
          sourceTurnId: 'turn-1',
          initialScope: 'turn',
        });
      }
    }
  });

  it('defaults a legacy nested review tab to Turn without merging its ID', () => {
    const nestedReview = {
      id: 'review:side:turn-1',
      kind: 'review',
      sourceTurnId: 'turn-1',
      sourceToolCallIds: ['tc-nested'],
      selectedPath: 'src/app.ts',
    };
    const explicitNested = {
      id: 'review:side:turn-2',
      kind: 'review',
      sourceTurnId: 'turn-2',
      initialScope: 'uncommitted',
    };
    const result = dedupeRestoredChangesTabs(
      [nestedReview, explicitNested],
      'review:side:turn-1',
    );
    expect(result.activeTabId).toBe('review:side:turn-1');
    expect(result.tabs).toHaveLength(2);
    expect(result.tabs[0]).toEqual({
      ...nestedReview,
      initialScope: 'turn',
    });
    expect(result.tabs[1]).toEqual(explicitNested);
  });

  it('preserves legacy unspecified scope and selectedPath while loading history', () => {
    const prepared = prepareRestoredReviewTab({
      tab: {
        id: 'review',
        kind: 'review',
        title: 'Old review',
        workspaceCwd: '/repo',
        workspaceId: 'ws-1',
        sourceSessionId: 's1',
        sourceTurnId: 'turn-1',
        sourceToolCallIds: ['tc-old'],
        selectedPath: 'src/app.ts',
      },
      changeOverviewEnabled: true,
      reviewEnabled: true,
      fallbackWorkspaceCwd: '/repo',
      resolveWorkspaceId: () => 'ws-1',
      sessionId: 's1',
      latestReviewChanges: [{ toolCallId: 'tc-new', path: 'src/edited.ts' }],
    });
    expect(prepared.handled).toBe(false);
    expect(prepared.uncommittedFallback).toMatchObject({
      kind: 'review',
      sourceTurnId: 'turn-1',
      sourceToolCallIds: ['tc-old'],
      selectedPath: 'src/app.ts',
      changes: [],
      unfilteredChanges: [],
      needsTurnHistory: true,
    });
    expect(prepared.uncommittedFallback?.initialScope).toBeUndefined();

    const legacyFallback = {
      id: 'review',
      kind: 'review',
      title: 'Old review',
      sourceTurnId: 'turn-1',
      sourceToolCallIds: ['tc-old'],
      selectedPath: 'src/app.ts',
      changes: [],
      unfilteredChanges: [],
      needsTurnHistory: true,
    };
    const overview = {
      id: 'review',
      kind: 'review',
      title: '',
      initialScope: 'uncommitted' as const,
      workspaceCwd: '/repo',
    };
    for (const tabs of [
      [legacyFallback, overview],
      [overview, legacyFallback],
    ]) {
      const result = dedupeRestoredChangesTabs(tabs, 'change_overview');
      expect(result.tabs[0]).toMatchObject({
        kind: 'review',
        initialScope: 'uncommitted',
        sourceTurnId: 'turn-1',
        sourceToolCallIds: ['tc-old'],
        selectedPath: 'src/app.ts',
        changes: [],
        unfilteredChanges: [],
        needsTurnHistory: true,
      });
    }
  });

  it('keeps a usable Git review tab when a stale pending turn merges under active change_overview', () => {
    const pendingTurn = {
      id: 'review',
      kind: 'pending',
      targetKind: 'review',
      title: 'Old review',
      sourceTurnId: 'turn-1',
      sourceToolCallIds: ['tc-1'],
      sourceSessionId: 's1',
    };
    const overviewReview = {
      id: 'review',
      kind: 'review',
      title: '',
      initialScope: 'uncommitted' as const,
      workspaceCwd: '/repo',
      changes: [{ toolCallId: 'latest', path: 'src/edited.ts' }],
      unfilteredChanges: [{ toolCallId: 'latest', path: 'src/edited.ts' }],
    };

    for (const tabs of [
      [overviewReview, pendingTurn],
      [pendingTurn, overviewReview],
    ]) {
      const result = dedupeRestoredChangesTabs(tabs, 'change_overview');
      expect(result.tabs).toHaveLength(1);
      expect(result.tabs[0]).toMatchObject({
        kind: 'review',
        initialScope: 'uncommitted',
        sourceTurnId: 'turn-1',
        sourceToolCallIds: ['tc-1'],
        sourceSessionId: 's1',
        changes: [],
        unfilteredChanges: [],
        needsTurnHistory: true,
      });
    }
  });

  it('keeps turn identity and defers history loading for an uncommitted fallback', () => {
    const prepared = prepareRestoredReviewTab({
      tab: {
        id: 'review',
        kind: 'review',
        title: 'Changes',
        workspaceCwd: '/repo',
        workspaceId: 'ws-1',
        sourceSessionId: 's1',
        sourceTurnId: 'turn-1',
        sourceToolCallIds: ['tc-old'],
        initialScope: 'uncommitted',
      },
      changeOverviewEnabled: true,
      reviewEnabled: true,
      fallbackWorkspaceCwd: '/repo',
      resolveWorkspaceId: () => 'ws-1',
      sessionId: 's1',
      latestReviewChanges: [{ toolCallId: 'tc-new', path: 'src/edited.ts' }],
    });
    expect(prepared.handled).toBe(false);
    expect(prepared.normalizedScope).toBe('uncommitted');
    expect(prepared.uncommittedFallback).toMatchObject({
      kind: 'review',
      initialScope: 'uncommitted',
      sourceTurnId: 'turn-1',
      sourceToolCallIds: ['tc-old'],
      sourceSessionId: 's1',
      changes: [],
      unfilteredChanges: [],
      needsTurnHistory: true,
    });
  });

  it('keeps an explicit Turn scope when a legacy change_overview tab folds into it', () => {
    const migratedOverview = {
      id: 'review',
      kind: 'review',
      initialScope: 'uncommitted' as const,
    };
    const turnReview = {
      id: 'review',
      kind: 'review',
      initialScope: 'turn' as const,
      sourceTurnId: 'turn-1',
      sourceToolCallIds: ['tc-1'],
      changes: [{ toolCallId: 'tc-1', path: 'src/one.ts' }],
    };

    const existingTurn = dedupeRestoredChangesTabs(
      [turnReview, migratedOverview],
      'change_overview',
    );
    expect(existingTurn.activeTabId).toBe('review');
    expect(existingTurn.tabs[0]).toMatchObject({
      sourceTurnId: 'turn-1',
      initialScope: 'turn',
    });

    const incomingTurn = dedupeRestoredChangesTabs(
      [migratedOverview, turnReview],
      'change_overview',
    );
    expect(incomingTurn.tabs[0]).toMatchObject({
      sourceTurnId: 'turn-1',
      initialScope: 'turn',
    });
  });

  it('keeps a persisted review turn when a migrated overview was hydrated with latest changes', () => {
    const persistedReview = {
      id: 'review',
      kind: 'review',
      initialScope: 'turn' as const,
      sourceTurnId: 'turn-1',
      sourceToolCallIds: ['tc-1'],
      changes: [{ toolCallId: 'tc-1', path: 'src/one.ts' }],
    };
    const hydratedOverview = {
      id: 'review',
      kind: 'review',
      initialScope: 'uncommitted' as const,
      changes: [{ toolCallId: 'tc-2', path: 'src/two.ts' }],
      unfilteredChanges: [{ toolCallId: 'tc-2', path: 'src/two.ts' }],
    };

    const activeReview = dedupeRestoredChangesTabs(
      [hydratedOverview, persistedReview],
      'review',
    );
    expect(activeReview.tabs).toHaveLength(1);
    expect(activeReview.tabs[0]).toMatchObject({
      sourceTurnId: 'turn-1',
      sourceToolCallIds: ['tc-1'],
      initialScope: 'turn',
      changes: [{ toolCallId: 'tc-1', path: 'src/one.ts' }],
    });

    const activeOverview = dedupeRestoredChangesTabs(
      [persistedReview, hydratedOverview],
      'change_overview',
    );
    expect(activeOverview.tabs[0]).toMatchObject({
      sourceTurnId: 'turn-1',
      sourceToolCallIds: ['tc-1'],
      initialScope: 'turn',
      changes: [{ toolCallId: 'tc-1', path: 'src/one.ts' }],
    });
  });

  it('keeps the existing review tab when an incoming changes-only tab has no turn identity', () => {
    const existingHydrated = {
      id: 'review',
      kind: 'review',
      initialScope: 'uncommitted' as const,
      changes: [{ toolCallId: 'tc-new', path: 'src/new.ts' }],
    };
    const incomingChangesOnly = {
      id: 'review',
      kind: 'review',
      initialScope: 'turn' as const,
      changes: [{ toolCallId: 'tc-old', path: 'src/old.ts' }],
    };

    const result = dedupeRestoredChangesTabs(
      [existingHydrated, incomingChangesOnly],
      'review',
    );
    expect(result.tabs).toHaveLength(1);
    expect(result.tabs[0]).toMatchObject({
      initialScope: 'uncommitted',
      changes: [{ toolCallId: 'tc-new', path: 'src/new.ts' }],
    });
  });

  it('builds and restores unified Changes tabs with optional turn changes', () => {
    const built = buildUnifiedChangesTab({
      title: 'Changes',
      workspaceCwd: '/repo',
      workspaceId: 'ws-1',
      sessionId: 's1',
      latestReviewChanges: [{ toolCallId: 'tc1' }],
      latestReviewTurnId: 'turn-1',
      scopeRequestId: 4,
    });
    expect(built).toMatchObject({
      id: 'review',
      kind: 'review',
      workspaceCwd: '/repo',
      workspaceId: 'ws-1',
      sourceSessionId: 's1',
      sourceTurnId: 'turn-1',
      sourceToolCallIds: ['tc1'],
      initialScope: 'uncommitted',
      scopeRequestId: 4,
    });

    expect(
      restoreUncommittedChangesTab({
        title: 'Changes',
        workspaceCwd: undefined,
        latestReviewChanges: [],
      }),
    ).toBeUndefined();
    expect(
      restoreUncommittedChangesTab({
        title: 'Changes',
        workspaceCwd: '/repo',
        sessionId: 's1',
        latestReviewChanges: [{ toolCallId: 'tc2' }],
      }),
    ).toMatchObject({
      id: 'review',
      kind: 'review',
      workspaceCwd: '/repo',
      sourceSessionId: 's1',
      initialScope: 'uncommitted',
      changes: [{ toolCallId: 'tc2' }],
      unfilteredChanges: [{ toolCallId: 'tc2' }],
    });
  });
});
