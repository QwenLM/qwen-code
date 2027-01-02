/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  getSessionIdentity,
  openSessionContext,
  type SessionCard,
} from './overview-model';
import {
  canOpenCardInSidePane,
  readOverviewSidePanelPreference,
  writeOverviewSidePanelPreference,
} from './overview-side-session-model';
import type {
  OverviewSideSessionHost,
  OverviewSideSessionTarget,
} from './overview-side-session-types';

export interface OverviewSideSessionController {
  supported: boolean;
  sidePanelEnabled: boolean;
  toggleSidePanelEnabled: () => void;
  activeIdentity: string | null;
  activeCard: SessionCard | null;
  sideOpen: boolean;
  capturedScrollTop: number;
  sideBySideActive: boolean;
  setSideBySideActive: (active: boolean) => void;
  canOpenActiveInNewTab: boolean;
  tryOpenInSidePane: (card: SessionCard, hostScrollTop: number) => boolean;
  navigateToCard: (card: SessionCard) => void;
  closeSideSession: () => void;
  clearIfRemoved: (removedIdentities: ReadonlySet<string>) => void;
}

export function useOverviewSideSession({
  host,
  cards,
  lockedWorkspaceCwd,
}: {
  host?: OverviewSideSessionHost;
  cards: readonly SessionCard[];
  lockedWorkspaceCwd?: string;
}): OverviewSideSessionController {
  const supported = Boolean(host);
  const [sidePanelEnabled, setSidePanelEnabled] = useState<boolean>(() =>
    readOverviewSidePanelPreference(),
  );
  const sidePanelEnabledRef = useRef(sidePanelEnabled);
  sidePanelEnabledRef.current = sidePanelEnabled;

  const [target, setTarget] = useState<OverviewSideSessionTarget | null>(null);
  const targetRef = useRef(target);
  targetRef.current = target;

  const [capturedScrollTop, setCapturedScrollTop] = useState(0);
  const [sideBySideActive, setSideBySideActive] = useState(false);

  const prevLockedWorkspaceRef = useRef(lockedWorkspaceCwd);
  useEffect(() => {
    if (prevLockedWorkspaceRef.current === lockedWorkspaceCwd) return;
    prevLockedWorkspaceRef.current = lockedWorkspaceCwd;
    targetRef.current = null;
    setTarget(null);
    setSideBySideActive(false);
  }, [lockedWorkspaceCwd]);

  const activeIdentity = supported && target ? target.identity : null;
  const activeCard = useMemo(() => {
    if (!supported || !target) return null;
    return (
      cards.find((card) => getSessionIdentity(card) === target.identity) ??
      target.snapshot
    );
  }, [cards, supported, target]);

  const sideOpen = Boolean(supported && activeCard && activeIdentity);

  const canOpenActiveInNewTab = useMemo(() => {
    if (!activeCard) return false;
    if (openSessionContext(activeCard)) return false;
    return cards.every(
      (card) =>
        card.sessionId !== activeCard.sessionId ||
        card.workspaceCwd === activeCard.workspaceCwd,
    );
  }, [activeCard, cards]);

  const toggleSidePanelEnabled = useCallback(() => {
    const next = !sidePanelEnabledRef.current;
    sidePanelEnabledRef.current = next;
    setSidePanelEnabled(next);
    writeOverviewSidePanelPreference(next);
    if (!next) {
      targetRef.current = null;
      setTarget(null);
      setSideBySideActive(false);
    }
  }, []);

  const tryOpenInSidePane = useCallback(
    (card: SessionCard, hostScrollTop: number): boolean => {
      if (
        !supported ||
        !sidePanelEnabledRef.current ||
        !canOpenCardInSidePane(card)
      ) {
        return false;
      }
      const identity = getSessionIdentity(card);
      if (!targetRef.current) {
        setCapturedScrollTop(hostScrollTop);
      }
      const nextTarget: OverviewSideSessionTarget = {
        identity,
        snapshot: card,
      };
      targetRef.current = nextTarget;
      setTarget(nextTarget);
      return true;
    },
    [supported],
  );

  const navigateToCard = useCallback((card: SessionCard) => {
    if (!canOpenCardInSidePane(card)) return;
    const nextTarget: OverviewSideSessionTarget = {
      identity: getSessionIdentity(card),
      snapshot: card,
    };
    targetRef.current = nextTarget;
    setTarget(nextTarget);
  }, []);

  const closeSideSession = useCallback(() => {
    targetRef.current = null;
    setTarget(null);
    setSideBySideActive(false);
  }, []);

  const clearIfRemoved = useCallback(
    (removedIdentities: ReadonlySet<string>) => {
      const current = targetRef.current;
      if (!current || !removedIdentities.has(current.identity)) return;
      targetRef.current = null;
      setTarget(null);
      setSideBySideActive(false);
    },
    [],
  );

  return {
    supported,
    sidePanelEnabled,
    toggleSidePanelEnabled,
    activeIdentity,
    activeCard,
    sideOpen,
    capturedScrollTop,
    sideBySideActive: sideOpen && sideBySideActive,
    setSideBySideActive,
    canOpenActiveInNewTab,
    tryOpenInSidePane,
    navigateToCard,
    closeSideSession,
    clearIfRemoved,
  };
}
