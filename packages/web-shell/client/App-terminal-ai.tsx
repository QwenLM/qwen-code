/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from 'react';
import type { ArtifactPanelTab } from './components/artifacts/ArtifactPanel';
import type { TableComposer } from './components/table-selection/TableSelectionAction';
import {
  TerminalTargets,
  terminalAiComposer,
  useTerminalAi,
  type Targets,
} from './components/terminal/TerminalAi';
import { releaseWebTerminal } from './components/terminal/TerminalPanel';
import { randomUUID } from './utils/random-uuid.js';

export function AppTerminalTargets({
  menu,
  children,
}: {
  menu: Targets | undefined;
  children: ReactNode;
}) {
  return (
    <TerminalTargets.Provider value={menu}>{children}</TerminalTargets.Provider>
  );
}

export function useAppTerminalAi({
  tableComposer,
  webTerminalAvailable,
  dialogOpen,
  restoring,
  restoredSessionKey,
  sessionKey,
  reveal,
  cwd,
  tabs,
  activeTabId,
  createTerminalTab,
  selectTab,
  setPanelOpen,
  sessionId,
}: {
  tableComposer: TableComposer | undefined;
  webTerminalAvailable: boolean;
  dialogOpen: boolean;
  restoring: boolean;
  restoredSessionKey: string | undefined;
  sessionKey: string | undefined;
  reveal: (focus?: () => void) => void;
  cwd: string | undefined;
  tabs: ArtifactPanelTab[];
  activeTabId: string | undefined;
  createTerminalTab: () => string | undefined;
  selectTab: (id: string) => void;
  setPanelOpen: (open: boolean) => void;
  sessionId: string | undefined;
}) {
  const composer = terminalAiComposer(tableComposer, {
    webTerminalAvailable,
    dialogOpen,
    restoring,
    restoredSessionKey,
    sessionKey,
  });
  return useTerminalAi(
    composer && { ...composer, reveal },
    cwd,
    tabs,
    activeTabId,
    createTerminalTab,
    (id) => {
      selectTab(id);
      setPanelOpen(true);
    },
    sessionId,
  );
}

export function useRestartTerminalTab(
  setTabs: Dispatch<SetStateAction<ArtifactPanelTab[]>>,
  setActiveTabId: Dispatch<SetStateAction<string | null>>,
) {
  return useCallback(
    (oldId: string) => {
      const id = `terminal:${randomUUID()}`;
      releaseWebTerminal(oldId);
      setTabs((tabs) =>
        tabs.map((tab) =>
          tab.kind === 'terminal' && tab.id === oldId
            ? { ...tab, id, initialized: true, unavailable: false }
            : tab,
        ),
      );
      setActiveTabId((current) => (current === oldId ? id : current));
    },
    [setTabs, setActiveTabId],
  );
}
