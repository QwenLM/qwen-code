/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, type RefObject } from 'react';
import {
  loadSplitReturnTarget,
  loadSplitSessions,
  parseSplitSessionIds,
  saveSplitReturnTarget,
  saveSplitSessions,
  type SplitReturnTarget,
} from '../utils/splitUrl';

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
}

/**
 * Bootstraps Split View from a `?split=` deep link or per-tab sessionStorage
 * snapshot once daemon capabilities arrive, and mirrors the active split set
 * and return target back into per-tab storage while Split View is active.
 */
export function useSplitViewPersistence({
  capabilitiesReady,
  externalSplitControlled,
  mainView,
  splitSessionIds,
  splitReturnTargetRef,
  openSplitView,
  setSplitViewSettled,
}: UseSplitViewPersistenceOptions): void {
  const splitBootstrapHandledRef = useRef(false);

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
}
