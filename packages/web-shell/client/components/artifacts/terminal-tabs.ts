/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useRef, type Dispatch, type SetStateAction } from 'react';
import { randomUUID } from '../../utils/random-uuid.js';
import type { ArtifactPanelTab } from './ArtifactPanel';

export interface TerminalTabTarget {
  workspaceCwd?: string;
  sessionId?: string;
}

export type TerminalUnavailableHandler = (
  id: string,
  unavailable: boolean,
  replayedExit?: boolean,
) => void;

export function stampTerminalSessionId<
  T extends { kind: string; sessionId?: string },
>(tabs: readonly T[], sessionId: string): T[] {
  return tabs.map((tab) =>
    tab.kind === 'terminal' && !tab.sessionId
      ? ({ ...tab, sessionId } as T)
      : tab,
  );
}

export function useTerminalTabs({
  t,
  tabsRef,
  activeIdRef,
  workspaceCwd,
  sessionId,
  setTabs,
  setActiveId,
  selectTab,
  setOpen,
}: {
  t: (
    key:
      | 'terminal.title'
      | 'terminal.tabs.confirm'
      | 'terminal.tabs.duplicateTitle',
  ) => string;
  tabsRef: { current: ArtifactPanelTab[] };
  activeIdRef: { current: string | null };
  workspaceCwd?: string;
  sessionId?: string;
  setTabs: Dispatch<SetStateAction<ArtifactPanelTab[]>>;
  setActiveId: (id: string) => void;
  selectTab: (id: string) => void;
  setOpen: (open: boolean) => void;
}) {
  const pendingReuseRef = useRef<{
    id: string;
    workspaceCwd?: string;
    sessionId?: string;
  } | null>(null);
  const createTerminalTab = useCallback(
    (target?: TerminalTabTarget) => {
      const tabWorkspaceCwd = target?.workspaceCwd ?? workspaceCwd;
      const tabSessionId = target?.sessionId ?? sessionId;
      const id = `terminal:${randomUUID()}`;
      const selectedAt = Date.now();
      setTabs((tabs) => [
        ...tabs,
        {
          id,
          kind: 'terminal',
          title: nextTerminalTitle(tabs, t('terminal.title')),
          workspaceCwd: tabWorkspaceCwd,
          sessionId: tabSessionId,
          initialized: true,
          selectedAt,
        },
      ]);
      setActiveId(id);
      setOpen(true);
      pendingReuseRef.current = null;
    },
    [workspaceCwd, sessionId, t, setTabs, setActiveId, setOpen],
  );
  const setTerminalUnavailable = useCallback(
    (id: string, unavailable: boolean, replayedExit?: boolean) => {
      setTabs((tabs) => {
        const target = tabs.find((tab) => tab.id === id);
        if (target?.kind !== 'terminal' || !!target.unavailable === unavailable)
          return tabs;
        return tabs.map((tab) =>
          tab === target ? { ...target, unavailable } : tab,
        );
      });
      const pending = pendingReuseRef.current;
      if (!unavailable) return;
      if (pending?.id === id) {
        pendingReuseRef.current = null;
        if (!replayedExit || activeIdRef.current !== id) return;
      }
      if (!pending || !replayedExit || pending.id !== id) return;
      const tabs = tabsRef.current.map((tab) =>
        tab.kind === 'terminal' && tab.id === id
          ? { ...tab, unavailable: true }
          : tab,
      );
      const next = recentTerminal(
        tabs,
        activeIdRef.current,
        pending.workspaceCwd,
        pending.sessionId,
      );
      if (next) {
        selectTab(next.id);
        pendingReuseRef.current = { ...pending, id: next.id };
        setOpen(true);
        return;
      }
      createTerminalTab({
        workspaceCwd: pending.workspaceCwd,
        sessionId: pending.sessionId,
      });
    },
    [activeIdRef, createTerminalTab, selectTab, setOpen, setTabs, tabsRef],
  );
  const confirmTerminalLive = useCallback((id: string) => {
    if (pendingReuseRef.current?.id === id) pendingReuseRef.current = null;
  }, []);
  const renameTerminalTab = useCallback(
    (id: string, title: string) => {
      const result = renameTerminalTitle(tabsRef.current, id, title);
      if (result.refused) return false;
      setTabs((tabs) => renameTerminalTitle(tabs, id, title).tabs);
      return true;
    },
    [setTabs, tabsRef],
  );
  const openTerminalTab = useCallback(
    (target?: TerminalTabTarget) => {
      const tabWorkspaceCwd = target?.workspaceCwd ?? workspaceCwd;
      const tabSessionId = target?.sessionId ?? sessionId;
      const tab = recentTerminal(
        tabsRef.current,
        activeIdRef.current,
        tabWorkspaceCwd,
        tabSessionId,
      );
      if (!tab) return createTerminalTab(target);
      pendingReuseRef.current = {
        id: tab.id,
        workspaceCwd: tabWorkspaceCwd,
        sessionId: tabSessionId,
      };
      selectTab(tab.id);
      setOpen(true);
    },
    [
      createTerminalTab,
      workspaceCwd,
      sessionId,
      selectTab,
      tabsRef,
      activeIdRef,
      setOpen,
    ],
  );
  const canCloseTabs = useCallback(
    (ids: ReadonlySet<string>) =>
      confirmTerminalClose(tabsRef.current, ids, t('terminal.tabs.confirm')),
    [tabsRef, t],
  );
  return {
    createTerminalTab,
    renameTerminalTab,
    setTerminalUnavailable,
    confirmTerminalLive,
    openTerminalTab,
    canCloseTabs,
    restoreTerminalTab,
  };
}

type TerminalTab = Extract<ArtifactPanelTab, { kind: 'terminal' }>;

export function restoreTerminalTab(
  tab: TerminalTab,
  savedTabs?: readonly ArtifactPanelTab[],
) {
  const unavailable = savedTabs?.some(
    (saved) =>
      saved.kind === 'terminal' && saved.id === tab.id && saved.unavailable,
  );
  return {
    ...tab,
    initialized: false,
    unavailable: tab.unavailable || unavailable || undefined,
  };
}

export function recentTerminal(
  tabs: readonly ArtifactPanelTab[],
  activeId: string | null,
  cwd: string | undefined,
  sessionId?: string,
): TerminalTab | undefined {
  let recent: TerminalTab | undefined;
  for (const tab of tabs) {
    if (tab.kind !== 'terminal' || tab.workspaceCwd !== cwd || tab.unavailable)
      continue;
    if (sessionId !== undefined && tab.sessionId !== sessionId) continue;
    if (tab.id === activeId) return tab;
    if ((tab.selectedAt ?? 0) >= (recent?.selectedAt ?? 0)) recent = tab;
  }
  return recent;
}

export function nextTerminalTitle(
  tabs: readonly ArtifactPanelTab[],
  base: string,
) {
  const titles = new Set(
    tabs.filter((tab) => tab.kind === 'terminal').map((tab) => tab.title),
  );
  let title = base;
  for (let n = 2; titles.has(title); n++) title = `${base} (${n})`;
  return title;
}

export function renameTerminalTitle(
  tabs: readonly ArtifactPanelTab[],
  id: string,
  title: string,
): { tabs: ArtifactPanelTab[]; refused: boolean } {
  const target = tabs.find(
    (tab): tab is TerminalTab => tab.kind === 'terminal' && tab.id === id,
  );
  if (!target) return { tabs: [...tabs], refused: true };
  if (
    tabs.some(
      (tab) => tab.kind === 'terminal' && tab.id !== id && tab.title === title,
    )
  ) {
    return { tabs: [...tabs], refused: true };
  }
  return {
    tabs: tabs.map((tab) => (tab === target ? { ...target, title } : tab)),
    refused: false,
  };
}

export function confirmTerminalClose(
  tabs: readonly ArtifactPanelTab[],
  ids: ReadonlySet<string>,
  warning: string,
) {
  const titles = tabs
    .filter(
      (tab) => tab.kind === 'terminal' && ids.has(tab.id) && !tab.unavailable,
    )
    .map((tab) => tab.title);
  return !titles.length || window.confirm(`${warning}\n\n${titles.join('\n')}`);
}
