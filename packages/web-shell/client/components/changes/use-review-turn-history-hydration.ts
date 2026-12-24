import { useCallback, type Dispatch, type SetStateAction } from 'react';
import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import type { ArtifactPanelTab } from '../artifacts/ArtifactPanel';
import type { TurnOutputFileChange } from '../artifacts/TurnOutputs';
import {
  loadReviewHistoryChanges,
  type ReviewHistoryClient,
} from './review-history';

type ReviewTab = Extract<ArtifactPanelTab, { kind: 'review' }>;

export interface UseReviewTurnHistoryHydrationOptions {
  client: ReviewHistoryClient;
  currentSessionId?: string;
  currentArtifactsRef: { readonly current: readonly DaemonSessionArtifact[] };
  filterReviewChanges: (
    changes: readonly TurnOutputFileChange[],
    sourceSessionId: string,
    workspaceCwd?: string,
  ) => Promise<readonly TurnOutputFileChange[]>;
  ownerGuard: { capture: () => { isCurrent: () => boolean } };
  setTabs: Dispatch<SetStateAction<ArtifactPanelTab[]>>;
  unavailableMessage: string;
  maxPages: number;
}

export function useReviewTurnHistoryHydration({
  client,
  currentSessionId,
  currentArtifactsRef,
  filterReviewChanges,
  ownerGuard,
  setTabs,
  unavailableMessage,
  maxPages,
}: UseReviewTurnHistoryHydrationOptions) {
  return useCallback(
    async (tab: ReviewTab | undefined) => {
      if (!tab?.needsTurnHistory || !tab.sourceSessionId) return;
      const owner = ownerGuard.capture();
      const finish = (
        loaded?: Awaited<ReturnType<typeof loadReviewHistoryChanges>>,
      ) => {
        if (!owner.isCurrent()) return;
        setTabs((tabs) =>
          tabs.map((item) => {
            if (
              item.id !== tab.id ||
              item.kind !== 'review' ||
              !item.needsTurnHistory
            )
              return item;
            const { needsTurnHistory: _needsTurnHistory, ...rest } = item;
            return loaded
              ? {
                  ...rest,
                  changes: loaded.changes,
                  unfilteredChanges: loaded.unfilteredChanges,
                }
              : {
                  ...rest,
                  changes: item.changes ?? [],
                  unfilteredChanges: item.unfilteredChanges ?? [],
                };
          }),
        );
      };
      try {
        const loaded = await loadReviewHistoryChanges({
          client,
          sourceSessionId: tab.sourceSessionId,
          sourceTurnId: tab.sourceTurnId,
          sourceToolCallIds: tab.sourceToolCallIds,
          workspaceCwd: tab.workspaceCwd,
          currentSessionId,
          currentArtifacts: currentArtifactsRef.current,
          filterChanges: filterReviewChanges,
          unavailableMessage,
          isCurrent: () => owner.isCurrent(),
          maxPages,
        });
        finish(loaded);
      } catch {
        finish();
      }
    },
    [
      client,
      currentSessionId,
      currentArtifactsRef,
      filterReviewChanges,
      ownerGuard,
      setTabs,
      unavailableMessage,
      maxPages,
    ],
  );
}
