/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import {
  useConnection,
  useDaemonSessionOwnerGuard,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type { ArtifactPanelTab } from './components/artifacts/ArtifactPanel';
import {
  createSubSessionsOverviewTab,
  isSubSessionsOverviewTabValid,
  type SubSessionsOverviewPanelTabData,
} from './components/overview/sub-sessions-overview-tab';

export {
  parsePersistedSubSessionsOverviewTab as parseTab,
  restoreSubSessionsOverviewTab as restoreTab,
  serializePersistedSubSessionsOverviewTab as serializeTab,
  type SubSessionsOverviewPanelTabData as TabData,
} from './components/overview/sub-sessions-overview-tab';

export function upsertTab(
  tabs: ArtifactPanelTab[],
  tab: SubSessionsOverviewPanelTabData,
): ArtifactPanelTab[] {
  return tabs.some((item) => item.id === tab.id)
    ? tabs.map((item) => (item.id === tab.id ? tab : item))
    : [...tabs, tab];
}

export function restoreClosedArtifactPanelFocus(
  triggerRef: MutableRefObject<HTMLElement | null>,
  returnToEditor?: () => void,
): boolean {
  const trigger = triggerRef.current;
  triggerRef.current = null;
  if (!trigger) return false;
  if (trigger.isConnected && !trigger.closest('[hidden]')) {
    trigger.focus({ preventScroll: true });
    const root = trigger.getRootNode() as Document | ShadowRoot;
    if (root.activeElement === trigger) return true;
  }
  returnToEditor?.();
  return true;
}

export function handleDrawerCloseAutoFocus(
  event: Event,
  composerFocusRef: MutableRefObject<(() => void) | null>,
  triggerRef: MutableRefObject<HTMLElement | null>,
  returnToEditor: () => void,
): void {
  const focusComposer = composerFocusRef.current;
  if (focusComposer) {
    composerFocusRef.current = null;
    triggerRef.current = null;
    event.preventDefault();
    focusComposer();
    return;
  }
  if (restoreClosedArtifactPanelFocus(triggerRef, returnToEditor)) {
    event.preventDefault();
  }
}

export interface ParentSubSessionOverviewPanelHost {
  tabs: readonly ArtifactPanelTab[];
  open: boolean;
  dockedOpen?: boolean;
  openTab: (tab: SubSessionsOverviewPanelTabData) => void;
  closeTab: (tabId: string) => void;
  triggerRef?: MutableRefObject<HTMLElement | null>;
  onReturnFocus?: () => void;
  /**
   * False during the single render where `App.tsx` switches between sessions
   * before its per-session tab swap effect commits, preventing stale cleanup
   * from deleting the previous session's saved overview tab.
   */
  panelKeyMatchesSession?: boolean;
}

export function useParentSubSessionOverview(
  managedMode: boolean,
  lockedWorkspaceCwd: string | undefined,
  panel: ParentSubSessionOverviewPanelHost,
  title: string,
) {
  const { sessionId, workspaceCwd, status } = useConnection();
  const guard = useDaemonSessionOwnerGuard();
  const [opened, setOpened] = useState<{
    owner: ReturnType<typeof guard.capture>;
    tabId: string;
  }>();
  const [focusRequest, setFocusRequest] = useState<{
    tabId: string;
    seq: number;
  }>();
  const {
    tabs,
    open: panelOpen,
    dockedOpen = false,
    openTab,
    closeTab,
    triggerRef,
    onReturnFocus,
    panelKeyMatchesSession = true,
  } = panel;
  const wasDockedOpenRef = useRef(dockedOpen);

  const enabled =
    !managedMode &&
    status === 'connected' &&
    (!lockedWorkspaceCwd || lockedWorkspaceCwd === workspaceCwd);

  useEffect(() => {
    const wasDockedOpen = wasDockedOpenRef.current;
    wasDockedOpenRef.current = dockedOpen;
    if (!wasDockedOpen || dockedOpen || panelOpen || !triggerRef) return;
    if (
      !document.activeElement ||
      document.activeElement === document.body ||
      document.activeElement === document.documentElement
    ) {
      restoreClosedArtifactPanelFocus(triggerRef, onReturnFocus);
    } else {
      triggerRef.current = null;
    }
  }, [dockedOpen, onReturnFocus, panelOpen, triggerRef]);

  useEffect(() => {
    if (!panelKeyMatchesSession) return;
    const overviewTabs = tabs.filter(
      (tab): tab is SubSessionsOverviewPanelTabData =>
        tab.kind === 'sub_sessions',
    );
    if (opened && !overviewTabs.some((tab) => tab.id === opened.tabId)) {
      setOpened(undefined);
    }
    const staleOwner = Boolean(opened && !opened.owner.isCurrent());
    let closedOpened = false;
    for (const tab of overviewTabs) {
      const valid = isSubSessionsOverviewTabValid(tab, {
        managedMode,
        sessionId,
        workspaceCwd,
        lockedWorkspaceCwd,
      });
      if (!valid || (staleOwner && opened?.tabId === tab.id)) {
        closeTab(tab.id);
        if (opened?.tabId === tab.id) closedOpened = true;
      }
    }
    if (staleOwner || closedOpened) {
      setOpened(undefined);
    }
  }, [
    closeTab,
    lockedWorkspaceCwd,
    managedMode,
    opened,
    panelKeyMatchesSession,
    sessionId,
    tabs,
    workspaceCwd,
  ]);

  return {
    focusRequest,
    open:
      enabled && sessionId && workspaceCwd
        ? (trigger: HTMLButtonElement) => {
            const tab = createSubSessionsOverviewTab(
              sessionId,
              workspaceCwd,
              title,
            );
            if (triggerRef && !panelOpen) {
              triggerRef.current = trigger;
            }
            setOpened({
              owner: guard.capture(),
              tabId: tab.id,
            });
            setFocusRequest((previous) => ({
              tabId: tab.id,
              seq: (previous?.seq ?? 0) + 1,
            }));
            openTab(tab);
          }
        : undefined,
  };
}
