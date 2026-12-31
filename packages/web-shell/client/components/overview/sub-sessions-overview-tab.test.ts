/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { ArtifactPanelTab } from '../artifacts/ArtifactPanel';
import { lockedWorkspaceTabs } from '../../utils/composerTasks';
import {
  createSubSessionsOverviewTab,
  isSubSessionsOverviewTabValid,
  parsePersistedSubSessionsOverviewTab,
  restoreSubSessionsOverviewTab,
  serializePersistedSubSessionsOverviewTab,
  subSessionsOverviewTabId,
} from './sub-sessions-overview-tab';

describe('sub-sessions-overview-tab', () => {
  it('creates, serializes, and parses persisted tabs', () => {
    const tab = createSubSessionsOverviewTab(
      'parent-1',
      '/ws/a',
      'Sub-sessions',
    );
    expect(tab).toEqual({
      id: subSessionsOverviewTabId('parent-1'),
      kind: 'sub_sessions',
      title: 'Sub-sessions',
      sessionId: 'parent-1',
      workspaceCwd: '/ws/a',
    });

    const serialized = serializePersistedSubSessionsOverviewTab(tab);
    expect(serialized).toEqual(tab);

    const parsed = parsePersistedSubSessionsOverviewTab(
      serialized as unknown as Record<string, unknown>,
      { id: 'legacy-id', title: 'Sub-sessions' },
    );
    expect(parsed).toEqual(tab);
  });

  it('rejects persisted tabs with missing or blank sessionId/workspaceCwd', () => {
    expect(
      parsePersistedSubSessionsOverviewTab(
        { sessionId: '  ', workspaceCwd: '/ws/a' },
        { id: 'x', title: 'Sub-sessions' },
      ),
    ).toBeUndefined();
    expect(
      parsePersistedSubSessionsOverviewTab(
        { sessionId: 'parent-1', workspaceCwd: '' },
        { id: 'x', title: 'Sub-sessions' },
      ),
    ).toBeUndefined();
  });

  it('validates and restores tabs against managed mode, session identity, and workspace lock', () => {
    const tab = createSubSessionsOverviewTab(
      'parent-1',
      '/ws/a',
      'Sub-sessions',
    );
    const matching = {
      managedMode: false,
      sessionId: 'parent-1',
      workspaceCwd: '/ws/a',
    };
    expect(isSubSessionsOverviewTabValid(tab, matching)).toBe(true);
    expect(restoreSubSessionsOverviewTab(tab, matching)).toEqual(tab);
    expect(
      restoreSubSessionsOverviewTab(tab, {
        ...matching,
        lockedWorkspaceCwd: '/ws/a',
      }),
    ).toEqual(tab);

    expect(
      restoreSubSessionsOverviewTab(tab, { ...matching, managedMode: true }),
    ).toBeUndefined();
    expect(
      restoreSubSessionsOverviewTab(tab, {
        ...matching,
        sessionId: 'parent-2',
      }),
    ).toBeUndefined();
    expect(
      restoreSubSessionsOverviewTab(tab, {
        ...matching,
        workspaceCwd: '/ws/b',
      }),
    ).toBeUndefined();
    expect(
      restoreSubSessionsOverviewTab(tab, {
        ...matching,
        lockedWorkspaceCwd: '/ws/b',
      }),
    ).toBeUndefined();
  });

  it('filters mismatched sub_sessions tabs under lockedWorkspaceTabs', () => {
    const matching = createSubSessionsOverviewTab(
      'parent-1',
      '/ws/a',
      'Sub-sessions',
    );
    const foreign = createSubSessionsOverviewTab(
      'parent-2',
      '/ws/b',
      'Sub-sessions',
    );
    const tabs: ArtifactPanelTab[] = [matching, foreign];
    expect(lockedWorkspaceTabs(tabs, '/ws/a')).toEqual([matching]);
    expect(lockedWorkspaceTabs(tabs, undefined)).toEqual(tabs);
  });
});
