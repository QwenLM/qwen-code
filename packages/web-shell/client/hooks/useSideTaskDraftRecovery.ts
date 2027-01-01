/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react';
import type { ArtifactPanelTab } from '../components/artifacts/ArtifactPanel';
import {
  archiveAbandonedSideTaskChild,
  canRecoverSideTaskDraft,
  recoverSideTaskDraftTabs,
} from '../components/artifacts/side-task-draft-recovery';
import type { SideTaskPendingPayload } from '../components/artifacts/side-task-first-submit';

export function useSideTaskDraftRecovery<
  T extends { items: Array<{ sessionId: string }> },
>(
  activeTabsRef: RefObject<ArtifactPanelTab[]>,
  savedStateRef: RefObject<{
    values(): Iterable<{ tabs: ArtifactPanelTab[] }>;
  }>,
  setTabs: Dispatch<SetStateAction<ArtifactPanelTab[]>>,
  workspace: Parameters<typeof archiveAbandonedSideTaskChild>[0],
  workspaceCwd: string | undefined,
  optimisticIdsRef: RefObject<Set<string>>,
  setCatalog: Dispatch<SetStateAction<T>>,
  refreshSideTaskArchive: () => void,
  sideTaskCatalogRequestGenerationRef: RefObject<number>,
  refreshSideTaskCatalog: () => void,
) {
  const forgetArchivedSideTaskChild = useCallback(
    (sessionId: string) => {
      optimisticIdsRef.current.delete(sessionId);
      sideTaskCatalogRequestGenerationRef.current += 1;
      setCatalog((catalog) => ({
        ...catalog,
        items: catalog.items.filter((item) => item.sessionId !== sessionId),
      }));
      refreshSideTaskCatalog();
      refreshSideTaskArchive();
    },
    [
      optimisticIdsRef,
      refreshSideTaskArchive,
      refreshSideTaskCatalog,
      setCatalog,
      sideTaskCatalogRequestGenerationRef,
    ],
  );
  const recoverSideTaskDraft = useCallback(
    (tabId: string, pending: SideTaskPendingPayload) => {
      const savedTabs = Array.from(
        savedStateRef.current.values(),
        (state) => state.tabs,
      );
      if (!canRecoverSideTaskDraft(activeTabsRef.current, savedTabs, tabId)) {
        return false;
      }
      const target = activeTabsRef.current.find((tab) => tab.id === tabId);
      archiveAbandonedSideTaskChild(
        workspace,
        target?.kind === 'side_task'
          ? (target.workspaceCwd ?? workspaceCwd)
          : workspaceCwd,
        pending.sessionId,
        forgetArchivedSideTaskChild,
      );
      setTabs((tabs) => recoverSideTaskDraftTabs(tabs, tabId, pending));
      return true;
    },
    [
      activeTabsRef,
      savedStateRef,
      setTabs,
      workspace,
      workspaceCwd,
      forgetArchivedSideTaskChild,
    ],
  );
  return { recoverSideTaskDraft, forgetArchivedSideTaskChild };
}
