// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  flushDeferredSplitViewPrune,
  pruneDeletedSplitViewSessions,
  type DeferredSplitPruneState,
  type PruneDeletedSplitViewParams,
} from './useSplitViewPersistence';
import {
  clearSplitSessions,
  loadSplitSessions,
  saveSplitSessions,
} from '../utils/splitUrl';

function createParams(
  overrides: Partial<PruneDeletedSplitViewParams> = {},
): PruneDeletedSplitViewParams {
  return {
    externalSplitControlled: false,
    pendingSplitOpenRef: { current: null },
    splitClassificationGenerationRef: { current: 1 },
    splitSessionIdsRef: { current: [] },
    splitFoldedByShrinkRef: { current: false },
    splitReturnTargetRef: { current: 'sessions' },
    mainViewRef: { current: 'chat' },
    onSplitSessionIdsChangeRef: { current: vi.fn() },
    setPendingSplitPaneIds: vi.fn(),
    setSplitViewSettled: vi.fn(),
    setSplitSessionIds: vi.fn(),
    openSplitView: vi.fn(),
    handleSplitExit: vi.fn(),
    ...overrides,
  };
}

describe('pruneDeletedSplitViewSessions', () => {
  beforeEach(() => {
    clearSplitSessions();
  });

  it('ignores a superseded pending open after the user navigated away (uncontrolled)', () => {
    saveSplitSessions(['A', 'B']);
    const params = createParams({
      pendingSplitOpenRef: {
        current: { generation: 1, sessionIds: ['A', 'B'] },
      },
      splitClassificationGenerationRef: { current: 2 },
      mainViewRef: { current: 'chat' },
    });

    pruneDeletedSplitViewSessions(['A'], params);

    expect(params.openSplitView).not.toHaveBeenCalled();
    expect(params.handleSplitExit).not.toHaveBeenCalled();
    expect(params.splitClassificationGenerationRef.current).toBe(2);
    expect(params.pendingSplitOpenRef.current).toEqual({
      generation: 1,
      sessionIds: ['A', 'B'],
    });
    expect(loadSplitSessions()).toEqual(['B']);
  });

  it('ignores a superseded pending open after navigation (controlled)', () => {
    const onChange = vi.fn();
    const params = createParams({
      externalSplitControlled: true,
      pendingSplitOpenRef: {
        current: { generation: 1, sessionIds: ['A', 'B'] },
      },
      splitClassificationGenerationRef: { current: 2 },
      mainViewRef: { current: 'chat' },
      onSplitSessionIdsChangeRef: { current: onChange },
    });

    pruneDeletedSplitViewSessions(['A'], params);

    expect(onChange).not.toHaveBeenCalled();
    expect(params.handleSplitExit).not.toHaveBeenCalled();
    expect(params.splitClassificationGenerationRef.current).toBe(2);
  });

  it('keeps an unrelated live pending open alive when the last old pane is deleted (uncontrolled)', () => {
    saveSplitSessions(['A']);
    const onChange = vi.fn();
    const params = createParams({
      externalSplitControlled: false,
      pendingSplitOpenRef: { current: { generation: 3, sessionIds: ['B'] } },
      splitClassificationGenerationRef: { current: 3 },
      splitSessionIdsRef: { current: ['A'] },
      mainViewRef: { current: 'split' },
      onSplitSessionIdsChangeRef: { current: onChange },
    });

    pruneDeletedSplitViewSessions(['A'], params);

    expect(params.handleSplitExit).not.toHaveBeenCalled();
    expect(params.splitClassificationGenerationRef.current).toBe(3);
    expect(params.setSplitSessionIds).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
    expect(loadSplitSessions()).toEqual([]);
  });

  it('keeps an unrelated live pending open alive when the last old pane is deleted (controlled)', () => {
    const onChange = vi.fn();
    const params = createParams({
      externalSplitControlled: true,
      pendingSplitOpenRef: { current: { generation: 3, sessionIds: ['B'] } },
      splitClassificationGenerationRef: { current: 3 },
      splitSessionIdsRef: { current: ['A'] },
      mainViewRef: { current: 'split' },
      onSplitSessionIdsChangeRef: { current: onChange },
    });

    pruneDeletedSplitViewSessions(['A'], params);

    expect(params.handleSplitExit).not.toHaveBeenCalled();
    expect(params.splitClassificationGenerationRef.current).toBe(3);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('notifies the host with remaining pending ids when a controlled live pending open is partially deleted', () => {
    const onChange = vi.fn();
    const params = createParams({
      externalSplitControlled: true,
      pendingSplitOpenRef: {
        current: { generation: 4, sessionIds: ['A', 'B'] },
      },
      splitClassificationGenerationRef: { current: 4 },
      splitSessionIdsRef: { current: ['A'] },
      mainViewRef: { current: 'split' },
      onSplitSessionIdsChangeRef: { current: onChange },
    });

    pruneDeletedSplitViewSessions(['A'], params);

    expect(params.splitClassificationGenerationRef.current).toBe(5);
    expect(params.pendingSplitOpenRef.current).toBeNull();
    expect(params.handleSplitExit).not.toHaveBeenCalled();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(['B']);
  });

  it('exits Split View when a controlled live pending open loses its last session while in split', () => {
    const onChange = vi.fn();
    const params = createParams({
      externalSplitControlled: true,
      pendingSplitOpenRef: { current: { generation: 4, sessionIds: ['A'] } },
      splitClassificationGenerationRef: { current: 4 },
      splitSessionIdsRef: { current: ['A'] },
      mainViewRef: { current: 'split' },
      onSplitSessionIdsChangeRef: { current: onChange },
    });

    pruneDeletedSplitViewSessions(['A'], params);

    expect(params.splitClassificationGenerationRef.current).toBe(5);
    expect(params.handleSplitExit).toHaveBeenCalledTimes(1);
    // handleSplitExit itself notifies the controlled host via notifyControlledSplitClose.
    expect(onChange).not.toHaveBeenCalled();
  });

  it('replays a deferred uncontrolled deletion cleanup if the pending classification yields no targets', () => {
    saveSplitSessions(['A']);
    const onChange = vi.fn();
    const deferredSplitPruneRef: { current: DeferredSplitPruneState | null } = {
      current: null,
    };
    const params = createParams({
      externalSplitControlled: false,
      pendingSplitOpenRef: { current: { generation: 3, sessionIds: ['B'] } },
      splitClassificationGenerationRef: { current: 3 },
      splitSessionIdsRef: { current: ['A'] },
      mainViewRef: { current: 'split' },
      onSplitSessionIdsChangeRef: { current: onChange },
      deferredSplitPruneRef,
    });

    pruneDeletedSplitViewSessions(['A'], params);
    expect(params.setSplitSessionIds).not.toHaveBeenCalled();
    expect(params.handleSplitExit).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
    expect(deferredSplitPruneRef.current).toEqual({
      deletedIds: ['A'],
      pendingNotify: true,
    });

    // Pending classification settles with no eligible targets (e.g. 503 or standalone).
    params.pendingSplitOpenRef.current = null;
    flushDeferredSplitViewPrune(params);

    expect(deferredSplitPruneRef.current).toBeNull();
    expect(params.setSplitSessionIds).toHaveBeenCalledWith([]);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith([]);
    expect(params.handleSplitExit).toHaveBeenCalledTimes(1);
  });
});
