/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
import type { Dispatch, RefObject, SetStateAction } from 'react';
import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { ArtifactPanelTab } from '../components/artifacts/ArtifactPanel';
import { useSideTaskDraftRecovery } from './useSideTaskDraftRecovery';

type Catalog = {
  parentSessionId?: string;
  items: Array<{ sessionId: string }>;
  loaded: boolean;
};

it('forgets an archived child and invalidates both catalogs', () => {
  const activeTabsRef: RefObject<ArtifactPanelTab[]> = { current: [] };
  const savedStateRef: RefObject<{
    values(): Iterable<{ tabs: ArtifactPanelTab[] }>;
  }> = { current: { values: () => [] } };
  const setTabs = vi.fn() as unknown as Dispatch<
    SetStateAction<ArtifactPanelTab[]>
  >;
  const optimisticIdsRef: RefObject<Set<string>> = {
    current: new Set(['s1']),
  };
  const setCatalog = vi.fn((update: SetStateAction<Catalog>) => {
    if (typeof update === 'function') {
      update({
        parentSessionId: 'parent',
        items: [{ sessionId: 's1' }, { sessionId: 's2' }],
        loaded: true,
      });
    }
  });
  const refreshSideTaskArchive = vi.fn();
  const refreshSideTaskCatalog = vi.fn();
  const generationRef: RefObject<number> = { current: 0 };
  const { result } = renderHook(() =>
    useSideTaskDraftRecovery(
      activeTabsRef,
      savedStateRef,
      setTabs,
      undefined,
      '/tmp/project',
      optimisticIdsRef,
      setCatalog,
      refreshSideTaskArchive,
      generationRef,
      refreshSideTaskCatalog,
    ),
  );
  act(() => result.current.forgetArchivedSideTaskChild('s1'));
  expect(optimisticIdsRef.current.has('s1')).toBe(false);
  expect(generationRef.current).toBe(1);
  expect(refreshSideTaskCatalog).toHaveBeenCalledOnce();
  expect(refreshSideTaskArchive).toHaveBeenCalledOnce();
  const update = setCatalog.mock.calls[0]?.[0];
  expect(update).toEqual(expect.any(Function));
  expect(
    typeof update === 'function'
      ? update({
          parentSessionId: 'parent',
          items: [{ sessionId: 's1' }, { sessionId: 's2' }],
          loaded: true,
        })
      : undefined,
  ).toEqual({
    parentSessionId: 'parent',
    items: [{ sessionId: 's2' }],
    loaded: true,
  });
});
