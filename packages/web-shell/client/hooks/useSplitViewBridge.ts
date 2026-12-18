/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { MAX_SPLIT_PANES } from '../utils/splitUrl';

export interface SplitPaneFocusRequest {
  sessionId: string;
  nonce: number;
}

export type SplitIntentReconcile = (
  classified: readonly string[],
  kept: readonly string[],
) => string[];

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
    current: SplitIntentReconcile | undefined;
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
  const [, setAcceptedPaneRevision] = useState(0);
  const externalIntentListenersRef = useRef(new Set<() => void>());
  const subscribeToExternalIntent = useCallback((listener: () => void) => {
    const listeners = externalIntentListenersRef.current;
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);
  useEffect(
    () => () => {
      externalIntentListenersRef.current.clear();
    },
    [],
  );
  const externalIntentIdsRef = Object.assign(
    useRef<string[] | undefined>(
      externalSplitRequestedIds ? [...externalSplitRequestedIds] : undefined,
    ),
    { subscribe: subscribeToExternalIntent },
  );
  const notifyExternalIntentListeners = useCallback(() => {
    for (const listener of [...externalIntentListenersRef.current]) {
      listener();
    }
  }, []);
  const updateExternalIntentIds = useCallback(
    (next: string[] | undefined) => {
      externalIntentIdsRef.current = next;
      notifyExternalIntentListeners();
    },
    [externalIntentIdsRef, notifyExternalIntentListeners],
  );
  const externalIntentChangesRef = useRef(new Map<string, boolean>());
  const abandonedIntentIdsRef = useRef(new Set<string>());
  const externalIntentSignatureRef = useRef(
    externalSplitRequestedIds?.join('\0'),
  );
  const externalIntentSignature = externalSplitRequestedIds?.join('\0');
  if (externalIntentSignatureRef.current !== externalIntentSignature) {
    externalIntentSignatureRef.current = externalIntentSignature;
    const accepted = new Set(externalSplitRequestedIds ?? []);
    for (const [id, present] of externalIntentChangesRef.current) {
      if (accepted.has(id)) {
        externalIntentChangesRef.current.delete(id);
        abandonedIntentIdsRef.current.delete(id);
      } else if (present) {
        externalIntentChangesRef.current.set(id, false);
      }
    }
    for (const id of splitSessionIdsRef.current) {
      if (!accepted.has(id)) externalIntentChangesRef.current.set(id, false);
    }
    // Actual panes can still contain the previous classification. Keep their
    // removals as tombstones until the classified list catches up.
    externalIntentIdsRef.current = externalSplitRequestedIds
      ? [...externalSplitRequestedIds]
      : undefined;
  }
  useEffect(() => {
    notifyExternalIntentListeners();
  }, [externalIntentSignature, notifyExternalIntentListeners]);
  for (const [id, present] of externalIntentChangesRef.current) {
    if (
      !present &&
      !abandonedIntentIdsRef.current.has(id) &&
      !splitSessionIdsRef.current.includes(id) &&
      !externalIntentIdsRef.current?.includes(id)
    ) {
      externalIntentChangesRef.current.delete(id);
    }
  }
  reconcileExternalSplitIntentRef.current = (classified, kept) => {
    const next = kept.filter(
      (id) => externalIntentChangesRef.current.get(id) !== false,
    );
    for (const id of externalIntentIdsRef.current ?? []) {
      if (
        !classified.includes(id) &&
        externalIntentChangesRef.current.get(id) !== false &&
        !next.includes(id)
      ) {
        next.push(id);
      }
    }
    for (const id of classified) {
      externalIntentChangesRef.current.delete(id);
      if (!next.includes(id)) externalIntentChangesRef.current.set(id, false);
    }
    updateExternalIntentIds(next);
    // A host may ignore the correction. Re-publish the acceptance projection
    // locally so a rejected in-flight creation still terminates and detaches.
    setAcceptedPaneRevision((previous) => previous + 1);
    return next;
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
      if (!externalSplitControlled) {
        // A failed notification must roll back creation before committing
        // pane state; otherwise cleanup detaches a pane that then mounts.
        onSplitSessionIdsChangeRef.current?.(sessionIds);
        closeUsageTabsRef.current(
          splitSessionIdsRef.current.filter((id) => !nextIds.has(id)),
          true,
        );
        setSplitSessionIds(sessionIds);
        return;
      }
      const actual = splitSessionIdsRef.current;
      const intent = externalIntentIdsRef.current ?? actual;
      const reselected = sessionIds.filter(
        (id) => abandonedIntentIdsRef.current.has(id) && !intent.includes(id),
      );
      const proposed = sessionIds.filter(
        (id) =>
          externalIntentChangesRef.current.get(id) !== false ||
          reselected.includes(id),
      );
      const removed = actual.filter(
        (id) => !intent.includes(id) || !proposed.includes(id),
      );
      const added = proposed.filter((id) => !intent.includes(id));
      let next = proposed;
      if (removed.length > 0 || added.length > 0) {
        const removedIds = new Set(removed);
        next = Array.from(
          new Set([
            ...proposed.filter((id) => actual.includes(id)),
            ...intent.filter(
              (id) => !actual.includes(id) && !removedIds.has(id),
            ),
            ...added,
          ]),
        );
      }
      if (
        removed.length === 0 &&
        added.length === 0 &&
        intent.some((id) => !actual.includes(id))
      ) {
        next = Array.from(
          new Set([
            ...proposed,
            ...intent.filter((id) => !actual.includes(id)),
          ]),
        );
      }
      // Reject append-only overflow without silently dropping the newly acted
      // pane or an older pending pane. Admission guards must reject the create.
      if (next.length > MAX_SPLIT_PANES) return;
      // Notify the host before publishing the tentative intent: a synchronous
      // throw must not cancel an in-flight creation through intent listeners.
      onSplitSessionIdsChangeRef.current?.(next);
      for (const id of reselected) {
        externalIntentChangesRef.current.delete(id);
        abandonedIntentIdsRef.current.delete(id);
      }
      for (const id of removed) externalIntentChangesRef.current.set(id, false);
      for (const id of added) externalIntentChangesRef.current.set(id, true);
      updateExternalIntentIds(next);
      if (reselected.length > 0) {
        setAcceptedPaneRevision((previous) => previous + 1);
      }
      closeUsageTabsRef.current(
        splitSessionIdsRef.current.filter((id) => !nextIds.has(id)),
        true,
      );
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the ref wrapper is deliberately not an input; invoke its current function at call time instead of re-publishing the pane list on identity changes
    [
      externalSplitControlled,
      splitSessionIdsRef,
      setSplitSessionIds,
      onSplitSessionIdsChangeRef,
      updateExternalIntentIds,
    ],
  );

  const onPaneCreationAbandoned = useCallback(
    (sessionId: string) => {
      const intent = externalIntentIdsRef.current;
      if (!externalSplitControlled || !intent?.includes(sessionId)) return;
      const next = intent.filter((id) => id !== sessionId);
      externalIntentChangesRef.current.set(sessionId, false);
      abandonedIntentIdsRef.current.add(sessionId);
      updateExternalIntentIds(next);
      setAcceptedPaneRevision((previous) => previous + 1);
      onSplitSessionIdsChangeRef.current?.(next);
    },
    [
      externalSplitControlled,
      externalIntentIdsRef,
      onSplitSessionIdsChangeRef,
      updateExternalIntentIds,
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
      pendingIntentIdsRef:
        mainView === 'split' && externalSplitControlled
          ? externalIntentIdsRef
          : undefined,
    },
    paneProps: {
      focusPaneRequest,
      overloadPaused,
      pendingPaneCount: externalSplitControlled
        ? (externalIntentIdsRef.current ?? splitSessionIdsRef.current).length
        : undefined,
      pendingIntentIdsRef: externalSplitControlled
        ? externalIntentIdsRef
        : undefined,
      externallyAcceptedPaneIds: externalSplitControlled
        ? (externalSplitRequestedIds ?? []).filter((id) =>
            externalIntentIdsRef.current?.includes(id),
          )
        : undefined,
      canAcceptNewPanes:
        !externalSplitControlled ||
        onSplitSessionIdsChangeRef.current !== undefined,
      onPaneCreationAbandoned,
    },
  };
}
