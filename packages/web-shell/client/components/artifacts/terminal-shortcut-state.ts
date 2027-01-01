/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useRef } from 'react';
import type { ArtifactPanelTab } from './ArtifactPanel';
import { restoreTerminalTab, type TerminalTabTarget } from './terminal-tabs';

export interface ActiveSplitPane {
  sessionId: string;
  workspaceCwd?: string;
}

type DeferredTab = { id: string; kind: string };

export class DeferredTerminalExitStore {
  private readonly sessions = new Map<string, Set<string>>();
  private readonly maxEntries: number;

  constructor(maxEntries = 40) {
    this.maxEntries = maxEntries;
  }

  sync(
    sessionKey: string,
    deferredTabs: readonly DeferredTab[],
    runtimeTabs: readonly ArtifactPanelTab[] | undefined,
    persistedTabs: readonly DeferredTab[] | undefined,
  ): void {
    const previous = this.sessions.get(sessionKey);
    const persistedIds = new Set(
      (persistedTabs ?? []).flatMap((tab) =>
        tab.kind === 'terminal' ? [tab.id] : [],
      ),
    );
    const remembered = new Set(previous ?? []);
    for (const id of remembered) {
      if (!persistedIds.has(id)) remembered.delete(id);
    }
    for (const tab of deferredTabs) {
      if (tab.kind !== 'terminal') continue;
      const ended =
        previous?.has(tab.id) ||
        runtimeTabs?.some(
          (saved) =>
            saved.kind === 'terminal' &&
            saved.id === tab.id &&
            saved.unavailable,
        );
      if (ended) remembered.add(tab.id);
    }
    if (remembered.size > 0) this.set(sessionKey, remembered);
    else this.sessions.delete(sessionKey);
  }

  restore(
    sessionKey: string,
    tab: Extract<ArtifactPanelTab, { kind: 'terminal' }>,
    savedTabs?: readonly ArtifactPanelTab[],
    fallbackSessionId?: string,
  ) {
    const restored = restoreTerminalTab(tab, savedTabs);
    const owned = restored.sessionId
      ? restored
      : { ...restored, sessionId: fallbackSessionId };
    return this.sessions.get(sessionKey)?.has(tab.id)
      ? { ...owned, unavailable: true }
      : owned;
  }

  forgetRestored(sessionKey: string, tabs: readonly ArtifactPanelTab[]) {
    const remembered = this.sessions.get(sessionKey);
    if (!remembered) return;
    for (const tab of tabs) {
      if (tab.kind === 'terminal') remembered.delete(tab.id);
    }
    if (remembered.size === 0) this.sessions.delete(sessionKey);
  }

  move(from: string, to: string) {
    const ids = this.sessions.get(from);
    if (!ids) return;
    this.sessions.delete(from);
    this.set(to, ids);
  }

  delete(sessionKey: string) {
    this.sessions.delete(sessionKey);
  }

  private set(sessionKey: string, ids: Set<string>) {
    this.sessions.delete(sessionKey);
    this.sessions.set(sessionKey, ids);
    if (this.sessions.size <= this.maxEntries) return;
    const oldest = this.sessions.keys().next().value;
    if (oldest !== undefined) this.sessions.delete(oldest);
  }
}

export function useTerminalShortcutState() {
  const activeSplitPaneRef = useRef<ActiveSplitPane | undefined>(undefined);
  const reportActiveSplitPane = useCallback(
    (pane: ActiveSplitPane | undefined) => {
      activeSplitPaneRef.current = pane;
    },
    [],
  );
  const deferredTerminalExitRef = useRef(new DeferredTerminalExitStore());
  return { activeSplitPaneRef, reportActiveSplitPane, deferredTerminalExitRef };
}

export function resolvePanelTerminalTarget(
  mainView: string,
  splitPane: ActiveSplitPane | undefined,
): TerminalTabTarget | null | undefined {
  if (mainView !== 'split') return undefined;
  if (!splitPane?.workspaceCwd) return null;
  return {
    sessionId: splitPane.sessionId,
    workspaceCwd: splitPane.workspaceCwd,
  };
}

export function applyPanelTerminalTarget(
  mainView: string,
  splitPane: ActiveSplitPane | undefined,
  action: (target?: TerminalTabTarget) => void,
): void {
  const target = resolvePanelTerminalTarget(mainView, splitPane);
  if (target !== null) action(target);
}

export function isActiveSplitPanePending(
  mainView: string,
  splitPane: ActiveSplitPane | undefined,
  pendingIds: readonly string[],
): boolean {
  return (
    mainView === 'split' &&
    splitPane !== undefined &&
    pendingIds.includes(splitPane.sessionId)
  );
}

export function resolveTerminalShortcutOpen(
  panelOpen: boolean,
  tabs: readonly ArtifactPanelTab[],
  activeTabId: string | null,
  splitPane: ActiveSplitPane | undefined,
  inSplit: boolean,
  closeArtifactPanel: () => void,
  openTerminalTab: (target?: TerminalTabTarget) => void,
): (() => void) | null {
  const active = tabs.find((tab) => tab.id === activeTabId);
  if (panelOpen && active?.kind === 'terminal') return closeArtifactPanel;
  if (!inSplit) return () => openTerminalTab();
  const target = resolvePanelTerminalTarget('split', splitPane);
  if (!target) return null;
  return () => openTerminalTab(target);
}
