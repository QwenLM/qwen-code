/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useRef, useState } from 'react';
import { MAX_SPLIT_PANES } from '../utils/splitUrl';

export interface SplitPaneFocusRequest {
  sessionId: string;
  nonce: number;
}

export interface SplitViewBridgeParams {
  /** Only a mounted split can honour a focus request. */
  mainView: string;
  overloadPaused: boolean;
  sessionId: string | undefined;
  closeUsageTabsRef: {
    current: (sessionIds?: readonly string[], paneOnly?: boolean) => void;
  };
  splitSessionIdsRef: { current: string[] };
  externalSplitControlled: boolean;
  /** Latest externally supplied ids, including ids awaiting classification. */
  externalSplitRequestedIds?: readonly string[];
  setSplitSessionIds: (sessionIds: string[]) => void;
  setOuterSplitPanePending: (pending: boolean) => void;
  reconcileExternalSplitIntentRef: {
    current:
      | ((classified: readonly string[], kept: readonly string[]) => void)
      | undefined;
  };
  onSplitSessionIdsChangeRef: {
    current: ((sessionIds: string[]) => void) | undefined;
  };
}

/**
 * The App↔SplitView control bridge: pane-list reporting back up to the host,
 * plus the imperative focus request a sidebar split badge raises. Kept out of
 * `App.tsx` so the file stays under its line ratchet.
 *
 * `onPanesChange` must stay referentially stable — SplitView reports its pane
 * list from an effect, so a new callback identity every render would loop it.
 * Function identities owned by App (including a language-dependent callback)
 * are read through refs so refreshing them cannot republish the pane list.
 */
export function useSplitViewBridge({
  mainView,
  overloadPaused,
  sessionId,
  closeUsageTabsRef,
  splitSessionIdsRef,
  externalSplitControlled,
  externalSplitRequestedIds,
  setSplitSessionIds,
  setOuterSplitPanePending,
  reconcileExternalSplitIntentRef,
  onSplitSessionIdsChangeRef,
}: SplitViewBridgeParams) {
  const [focusPaneRequest, setFocusPaneRequest] =
    useState<SplitPaneFocusRequest | null>(null);
  const externalIntentIdsRef = useRef(externalSplitRequestedIds);
  const externalIntentSignatureRef = useRef(
    externalSplitRequestedIds?.join('\0'),
  );
  const externalIntentSignature = externalSplitRequestedIds?.join('\0');
  if (externalIntentSignatureRef.current !== externalIntentSignature) {
    externalIntentSignatureRef.current = externalIntentSignature;
    externalIntentIdsRef.current = externalSplitRequestedIds;
  }
  reconcileExternalSplitIntentRef.current = (classified, kept) => {
    // Preserve proposals newer than the classified request, not ids that its
    // successful classification already proved unavailable for this split.
    const newer = (externalIntentIdsRef.current ?? []).filter(
      (id) => !classified.includes(id),
    );
    externalIntentIdsRef.current = Array.from(
      new Set([...kept, ...newer]),
    ).slice(0, MAX_SPLIT_PANES);
  };

  const focusSplitPane = useCallback((targetSessionId: string) => {
    setFocusPaneRequest((previous) => ({
      sessionId: targetSessionId,
      nonce: (previous?.nonce ?? 0) + 1,
    }));
  }, []);

  const onPanesChange = useCallback(
    (sessionIds: string[]) => {
      const nextIds = new Set(sessionIds);
      closeUsageTabsRef.current(
        splitSessionIdsRef.current.filter((id) => !nextIds.has(id)),
        true,
      );
      if (!externalSplitControlled) {
        setSplitSessionIds(sessionIds);
        onSplitSessionIdsChangeRef.current?.(sessionIds);
        return;
      }
      const actual = splitSessionIdsRef.current;
      let next = sessionIds;
      if (sessionIds.some((id) => !actual.includes(id))) {
        const removed = new Set(
          actual.filter((id) => !sessionIds.includes(id)),
        );
        const intent = externalIntentIdsRef.current ?? actual;
        next = Array.from(
          new Set([...intent.filter((id) => !removed.has(id)), ...sessionIds]),
        ).slice(0, MAX_SPLIT_PANES);
      }
      // A changed external signature supersedes a proposed list; an unrelated
      // render must not discard it while classification is still in flight.
      externalIntentIdsRef.current = next;
      onSplitSessionIdsChangeRef.current?.(next);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the ref wrapper is deliberately not an input; invoke its current function at call time instead of re-publishing the pane list on identity changes
    [
      externalSplitControlled,
      splitSessionIdsRef,
      setSplitSessionIds,
      onSplitSessionIdsChangeRef,
    ],
  );

  const onPendingPanesChange = useCallback(
    (ids: string[]) => setOuterSplitPanePending(ids.includes(sessionId ?? '')),
    [sessionId, setOuterSplitPanePending],
  );

  return {
    onPanesChange,
    onPendingPanesChange,
    sidebarProps: {
      onFocusSplitPane: mainView === 'split' ? focusSplitPane : undefined,
    },
    paneProps: {
      focusPaneRequest,
      overloadPaused,
      canAcceptNewPanes:
        !externalSplitControlled ||
        onSplitSessionIdsChangeRef.current !== undefined,
    },
  };
}
