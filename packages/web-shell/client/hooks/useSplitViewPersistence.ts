/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useRef,
  type MutableRefObject,
  type RefObject,
} from 'react';
import {
  loadSplitReturnTarget,
  loadSplitSessions,
  parseSplitSessionIds,
  removeSplitSessions,
  saveSplitReturnTarget,
  saveSplitSessions,
  type SplitReturnTarget,
} from '../utils/splitUrl';

export interface DeferredSplitPruneState {
  deletedIds: string[];
  pendingNotify: boolean;
}

export interface UseSplitViewPersistenceOptions {
  capabilitiesReady: boolean;
  externalSplitControlled: boolean;
  mainView: string;
  splitSessionIds: readonly string[];
  splitReturnTargetRef: RefObject<SplitReturnTarget>;
  openSplitView: (
    sessionIds?: readonly string[],
    explicitReturnTarget?: SplitReturnTarget,
  ) => void;
  setSplitViewSettled: (settled: boolean) => void;
  pendingSplitOpenRef: MutableRefObject<{
    generation: number;
    sessionIds: string[];
  } | null>;
  splitClassificationGenerationRef: MutableRefObject<number>;
  splitSessionIdsRef: RefObject<readonly string[]>;
  splitFoldedByShrinkRef: MutableRefObject<boolean>;
  mainViewRef: RefObject<string>;
  onSplitSessionIdsChangeRef: RefObject<
    ((sessionIds: string[]) => void) | undefined
  >;
  setPendingSplitPaneIds: (
    value: { generation: number; sessionIds: string[] } | null,
  ) => void;
  setSplitSessionIds: (sessionIds: string[]) => void;
  handleSplitExit: () => void;
  closeUsageTabs: (sessionIds: readonly string[]) => void;
  flushDeferredSplitPruneRef: MutableRefObject<(discard?: boolean) => void>;
}

/**
 * Bootstraps Split View from a `?split=` deep link or per-tab sessionStorage
 * snapshot once daemon capabilities arrive, mirrors the active split set and
 * return target back into per-tab storage while Split View is active, and
 * coordinates session-deletion cleanup across live and pending split opens.
 */
export function useSplitViewPersistence({
  capabilitiesReady,
  externalSplitControlled,
  mainView,
  splitSessionIds,
  splitReturnTargetRef,
  openSplitView,
  setSplitViewSettled,
  pendingSplitOpenRef,
  splitClassificationGenerationRef,
  splitSessionIdsRef,
  splitFoldedByShrinkRef,
  mainViewRef,
  onSplitSessionIdsChangeRef,
  setPendingSplitPaneIds,
  setSplitSessionIds,
  handleSplitExit,
  closeUsageTabs,
  flushDeferredSplitPruneRef,
}: UseSplitViewPersistenceOptions): {
  handleSessionsDeletedCleanup: (deletedIds: readonly string[]) => void;
} {
  const splitBootstrapHandledRef = useRef(false);
  const deferredSplitPruneRef = useRef<DeferredSplitPruneState | null>(null);

  // A `?split=a,b` URL (opened in a new tab from the overview) enters the split
  // view with those sessions on load. Consume the param once so a later reload
  // or exit doesn't force the split back on.
  useEffect(() => {
    if (!capabilitiesReady || splitBootstrapHandledRef.current) return;
    splitBootstrapHandledRef.current = true;
    const ids = parseSplitSessionIds(window.location.search);
    if (ids.length > 0) {
      const url = new URL(window.location.href);
      url.searchParams.delete('split');
      window.history.replaceState(window.history.state, '', url);
      if (!externalSplitControlled) {
        openSplitView(ids, 'sessions');
      }
      return;
    }
    // No `?split=` deep link: restore the in-window split the user had before a
    // refresh, when one was persisted for this tab. sessionStorage is per-tab,
    // so a fresh tab (or a controlled host, which owns its own lifecycle)
    // restores nothing.
    if (externalSplitControlled) return;
    const saved = loadSplitSessions();
    if (saved.length > 0) {
      openSplitView(saved, loadSplitReturnTarget() ?? 'sessions');
      return;
    }
    setSplitViewSettled(true);
  }, [
    capabilitiesReady,
    externalSplitControlled,
    openSplitView,
    setSplitViewSettled,
  ]);

  // Mirror the live split session set to per-tab storage while the split is the
  // active view, so a refresh restores exactly these panes. Not written when the
  // split is merely folded by a shrink (mainView flips to 'chat' transiently) —
  // the saved set is kept so growing back, or refreshing mid-fold, still restores.
  useEffect(() => {
    if (externalSplitControlled) return;
    if (mainView === 'split' && splitSessionIds.length > 0) {
      saveSplitSessions(splitSessionIds);
      saveSplitReturnTarget(splitReturnTargetRef.current);
    }
  }, [
    externalSplitControlled,
    mainView,
    splitReturnTargetRef,
    splitSessionIds,
  ]);

  const pruneParams: PruneDeletedSplitViewParams = {
    externalSplitControlled,
    pendingSplitOpenRef,
    splitClassificationGenerationRef,
    splitSessionIdsRef,
    splitFoldedByShrinkRef,
    splitReturnTargetRef,
    mainViewRef,
    onSplitSessionIdsChangeRef,
    setPendingSplitPaneIds,
    setSplitViewSettled,
    setSplitSessionIds,
    openSplitView,
    handleSplitExit,
    deferredSplitPruneRef,
  };
  flushDeferredSplitPruneRef.current = (discard?: boolean) => {
    if (discard) {
      deferredSplitPruneRef.current = null;
      return;
    }
    flushDeferredSplitViewPrune(pruneParams);
  };

  const handleSessionsDeletedCleanup = useCallback(
    (deletedIds: readonly string[]) => {
      closeUsageTabs(deletedIds);
      pruneDeletedSplitViewSessions(deletedIds, {
        externalSplitControlled,
        pendingSplitOpenRef,
        splitClassificationGenerationRef,
        splitSessionIdsRef,
        splitFoldedByShrinkRef,
        splitReturnTargetRef,
        mainViewRef,
        onSplitSessionIdsChangeRef,
        setPendingSplitPaneIds,
        setSplitViewSettled,
        setSplitSessionIds,
        openSplitView,
        handleSplitExit,
        deferredSplitPruneRef,
      });
    },
    [
      closeUsageTabs,
      externalSplitControlled,
      handleSplitExit,
      mainViewRef,
      onSplitSessionIdsChangeRef,
      openSplitView,
      pendingSplitOpenRef,
      setPendingSplitPaneIds,
      setSplitSessionIds,
      setSplitViewSettled,
      splitClassificationGenerationRef,
      splitFoldedByShrinkRef,
      splitReturnTargetRef,
      splitSessionIdsRef,
    ],
  );

  return { handleSessionsDeletedCleanup };
}

export interface PruneDeletedSplitViewParams {
  externalSplitControlled: boolean;
  pendingSplitOpenRef: MutableRefObject<{
    generation: number;
    sessionIds: string[];
  } | null>;
  splitClassificationGenerationRef: MutableRefObject<number>;
  splitSessionIdsRef: RefObject<readonly string[]>;
  splitFoldedByShrinkRef: MutableRefObject<boolean>;
  splitReturnTargetRef: RefObject<SplitReturnTarget>;
  mainViewRef: RefObject<string>;
  onSplitSessionIdsChangeRef: RefObject<
    ((sessionIds: string[]) => void) | undefined
  >;
  setPendingSplitPaneIds: (
    value: { generation: number; sessionIds: string[] } | null,
  ) => void;
  setSplitViewSettled: (settled: boolean) => void;
  setSplitSessionIds: (sessionIds: string[]) => void;
  openSplitView: (
    sessionIds?: readonly string[],
    explicitReturnTarget?: SplitReturnTarget,
  ) => void;
  handleSplitExit: () => void;
  deferredSplitPruneRef?: MutableRefObject<DeferredSplitPruneState | null>;
}

/**
 * Prunes deleted session ids from persisted Split View storage, any in-flight
 * split classification, and the live pane list, exiting Split View if no panes
 * remain.
 */
export function pruneDeletedSplitViewSessions(
  deletedIds: readonly string[],
  {
    externalSplitControlled,
    pendingSplitOpenRef,
    splitClassificationGenerationRef,
    splitSessionIdsRef,
    splitFoldedByShrinkRef,
    splitReturnTargetRef,
    mainViewRef,
    onSplitSessionIdsChangeRef,
    setPendingSplitPaneIds,
    setSplitViewSettled,
    setSplitSessionIds,
    openSplitView,
    handleSplitExit,
    deferredSplitPruneRef,
  }: PruneDeletedSplitViewParams,
): void {
  if (deletedIds.length === 0) return;
  const removed = new Set(deletedIds);
  if (!externalSplitControlled) {
    removeSplitSessions(deletedIds);
  }
  const rawPending = pendingSplitOpenRef.current;
  const livePending =
    rawPending !== null &&
    rawPending.generation === splitClassificationGenerationRef.current
      ? rawPending
      : null;
  const pendingAffected =
    livePending !== null &&
    livePending.sessionIds.some((id) => removed.has(id));
  const remainingPending =
    livePending === null
      ? undefined
      : pendingAffected
        ? livePending.sessionIds.filter((id) => !removed.has(id))
        : livePending.sessionIds;
  if (pendingAffected) {
    splitClassificationGenerationRef.current += 1;
    pendingSplitOpenRef.current = null;
    setPendingSplitPaneIds(null);
    setSplitViewSettled(true);
    if (!externalSplitControlled && remainingPending!.length > 0) {
      openSplitView(remainingPending, splitReturnTargetRef.current);
    }
  }
  const hasLivePending =
    remainingPending !== undefined && remainingPending.length > 0;

  if (externalSplitControlled && livePending !== null) {
    if (!pendingAffected) return;
    if (remainingPending!.length === 0) {
      splitFoldedByShrinkRef.current = false;
      if (mainViewRef.current === 'split') {
        handleSplitExit();
        return;
      }
    }
    onSplitSessionIdsChangeRef.current?.(remainingPending!);
    return;
  }

  const currentPanes = splitSessionIdsRef.current;
  const remaining = currentPanes.filter((id) => !removed.has(id));
  if (remaining.length === currentPanes.length) {
    return;
  }
  // Keep the mounted SplitView from seeing an empty pane list while a newer
  // classification is still in flight — otherwise SplitView's auto-exit effect
  // calls handleSplitExit() and cancels the live pending open. Record the
  // deferred cleanup so it still runs if that classification ends with no
  // eligible targets.
  if (hasLivePending && !externalSplitControlled && deferredSplitPruneRef) {
    const previous = deferredSplitPruneRef.current;
    deferredSplitPruneRef.current = {
      deletedIds: Array.from(
        new Set([...(previous?.deletedIds ?? []), ...deletedIds]),
      ),
      pendingNotify: true,
    };
  }
  if (
    !externalSplitControlled &&
    !(
      remaining.length === 0 &&
      hasLivePending &&
      mainViewRef.current === 'split'
    )
  ) {
    setSplitSessionIds(remaining);
  }
  if (remaining.length === 0) {
    splitFoldedByShrinkRef.current = false;
    if (!hasLivePending && mainViewRef.current === 'split') {
      if (!externalSplitControlled) {
        onSplitSessionIdsChangeRef.current?.([]);
      }
      handleSplitExit();
      return;
    }
  }
  if (!hasLivePending) {
    onSplitSessionIdsChangeRef.current?.(remaining);
  }
}

/**
 * Replays any deletion cleanup that was deferred while a newer split
 * classification was in flight, once that classification settles with no
 * eligible panes or is superseded with no active replacement.
 */
export function flushDeferredSplitViewPrune(
  params: PruneDeletedSplitViewParams,
): void {
  const deferred = params.deferredSplitPruneRef?.current;
  if (!deferred) return;
  params.deferredSplitPruneRef!.current = null;
  const removed = new Set(deferred.deletedIds);
  const currentPanes = params.splitSessionIdsRef.current;
  const remaining = currentPanes.filter((id) => !removed.has(id));
  if (remaining.length !== currentPanes.length) {
    pruneDeletedSplitViewSessions(deferred.deletedIds, params);
    return;
  }
  if (deferred.pendingNotify && !params.externalSplitControlled) {
    if (remaining.length === 0) {
      params.splitFoldedByShrinkRef.current = false;
      if (params.mainViewRef.current === 'split') {
        params.onSplitSessionIdsChangeRef.current?.([]);
        params.handleSplitExit();
        return;
      }
    }
    params.onSplitSessionIdsChangeRef.current?.(remaining);
  }
}
