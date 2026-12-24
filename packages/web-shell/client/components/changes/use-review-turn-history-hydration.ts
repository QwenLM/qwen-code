import { useCallback, useRef, type Dispatch, type SetStateAction } from 'react';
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
  const inFlightRef = useRef(
    new Map<
      string,
      {
        owner: { isCurrent: () => boolean };
        request: Promise<Awaited<ReturnType<typeof loadReviewHistoryChanges>>>;
      }
    >(),
  );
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
      const requestKey = JSON.stringify([
        tab.id,
        tab.sourceSessionId,
        tab.sourceTurnId ?? null,
        tab.sourceToolCallIds ?? [],
        tab.workspaceCwd ?? null,
      ]);
      const inFlight = inFlightRef.current.get(requestKey);
      let request: Promise<
        Awaited<ReturnType<typeof loadReviewHistoryChanges>>
      >;
      if (inFlight?.owner.isCurrent()) {
        request = inFlight.request;
      } else {
        if (inFlight) inFlightRef.current.delete(requestKey);
        request = loadReviewHistoryChanges({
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
        const entry = { owner, request };
        inFlightRef.current.set(requestKey, entry);
        const clearInFlight = () => {
          if (inFlightRef.current.get(requestKey) === entry) {
            inFlightRef.current.delete(requestKey);
          }
        };
        request.then(clearInFlight, clearInFlight);
      }
      try {
        const loaded = await request;
        finish(loaded);
      } catch {
        // Keep `needsTurnHistory` so re-selecting the tab retries the read.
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
