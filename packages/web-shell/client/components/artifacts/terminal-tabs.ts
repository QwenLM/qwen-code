/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, type Dispatch, type SetStateAction } from 'react';
import { randomUUID } from '../../utils/random-uuid.js';
import type { ArtifactPanelTab } from './ArtifactPanel';

export function useTerminalTabs({
  t,
  tabsRef,
  activeIdRef,
  workspaceCwd,
  setTabs,
  setActiveId,
  selectTab,
  setOpen,
}: {
  t: (key: 'terminal.title' | 'terminal.tabs.confirm') => string;
  tabsRef: { current: ArtifactPanelTab[] };
  activeIdRef: { current: string | null };
  workspaceCwd?: string;
  setTabs: Dispatch<SetStateAction<ArtifactPanelTab[]>>;
  setActiveId: (id: string) => void;
  selectTab: (id: string) => void;
  setOpen: (open: boolean) => void;
}) {
  const createTerminalTab = useCallback(() => {
    const id = `terminal:${randomUUID()}`;
    const selectedAt = Date.now();
    setTabs((tabs) => [
      ...tabs,
      {
        id,
        kind: 'terminal',
        title: nextTerminalTitle(tabs, t('terminal.title')),
        workspaceCwd,
        initialized: true,
        selectedAt,
      },
    ]);
    setActiveId(id);
    setOpen(true);
    return id;
  }, [workspaceCwd, t, setTabs, setActiveId, setOpen]);
  const setTerminalUnavailable = useCallback(
    (id: string, unavailable: boolean) => {
      setTabs((tabs) => {
        const target = tabs.find((tab) => tab.id === id);
        if (target?.kind !== 'terminal' || !!target.unavailable === unavailable)
          return tabs;
        return tabs.map((tab) =>
          tab === target ? { ...target, unavailable } : tab,
        );
      });
    },
    [setTabs],
  );
  const renameTerminalTab = useCallback(
    (id: string, title: string) => {
      setTabs((tabs) =>
        tabs.map((tab) =>
          tab.kind === 'terminal' && tab.id === id ? { ...tab, title } : tab,
        ),
      );
    },
    [setTabs],
  );
  const openTerminalTab = useCallback(() => {
    const tab = recentTerminal(
      tabsRef.current,
      activeIdRef.current,
      workspaceCwd,
    );
    if (!tab) return createTerminalTab();
    selectTab(tab.id);
    setOpen(true);
  }, [
    createTerminalTab,
    workspaceCwd,
    selectTab,
    tabsRef,
    activeIdRef,
    setOpen,
  ]);
  const canCloseTabs = useCallback(
    (ids: ReadonlySet<string>) =>
      confirmTerminalClose(tabsRef.current, ids, t('terminal.tabs.confirm')),
    [tabsRef, t],
  );
  return {
    createTerminalTab,
    renameTerminalTab,
    setTerminalUnavailable,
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
): TerminalTab | undefined {
  let recent: TerminalTab | undefined;
  for (const tab of tabs) {
    if (tab.kind !== 'terminal' || tab.workspaceCwd !== cwd || tab.unavailable)
      continue;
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

export function confirmTerminalClose(
  tabs: readonly ArtifactPanelTab[],
  ids: ReadonlySet<string>,
  warning: string,
) {
  const titles = tabs
    .filter((tab) => tab.kind === 'terminal' && ids.has(tab.id))
    .map((tab) => tab.title);
  return !titles.length || window.confirm(`${warning}\n\n${titles.join('\n')}`);
}
