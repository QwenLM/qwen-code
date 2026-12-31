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
    if (deferredTabs.length > 0) {
      const previous = this.sessions.get(sessionKey);
      const ids = new Set<string>();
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
        if (ended) ids.add(tab.id);
      }
      if (ids.size > 0) this.set(sessionKey, ids);
      else this.sessions.delete(sessionKey);
      return;
    }
    const remembered = this.sessions.get(sessionKey);
    if (!remembered) return;
    const persistedIds = new Set(
      (persistedTabs ?? []).flatMap((tab) =>
        tab.kind === 'terminal' ? [tab.id] : [],
      ),
    );
    for (const id of remembered) {
      if (!persistedIds.has(id)) remembered.delete(id);
    }
    if (remembered.size === 0) this.sessions.delete(sessionKey);
  }

  restore(
    sessionKey: string,
    tab: Extract<ArtifactPanelTab, { kind: 'terminal' }>,
    savedTabs?: readonly ArtifactPanelTab[],
  ) {
    const restored = restoreTerminalTab(tab, savedTabs);
    return this.sessions.get(sessionKey)?.has(tab.id)
      ? { ...restored, unavailable: true }
      : restored;
  }

  forgetRestored(sessionKey: string, tabs: readonly ArtifactPanelTab[]) {
    const remembered = this.sessions.get(sessionKey);
    if (!remembered) return;
    for (const tab of tabs) {
      if (tab.kind === 'terminal') remembered.delete(tab.id);
    }
    if (remembered.size === 0) this.sessions.delete(sessionKey);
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
  if (!splitPane?.workspaceCwd) return null;
  const target = {
    sessionId: splitPane.sessionId,
    workspaceCwd: splitPane.workspaceCwd,
  };
  return () => openTerminalTab(target);
}
