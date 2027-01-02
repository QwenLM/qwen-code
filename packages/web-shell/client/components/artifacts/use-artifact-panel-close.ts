/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import type { ArtifactPanelTab } from './ArtifactPanel';

export function useArtifactPanelClose({
  tabsRef,
  activeIdRef,
  setTabs,
  setActiveId,
  canCloseTabs,
  releaseTerminal,
  resetEmptyPanel,
  setKeepEmptyOpen,
  cancelJump,
  onCloseTabs,
  hydrateAttachment,
  hydratePending,
  hydrateReview,
}: {
  tabsRef: { current: ArtifactPanelTab[] };
  activeIdRef: { current: string | null };
  setTabs: Dispatch<SetStateAction<ArtifactPanelTab[]>>;
  setActiveId: (id: string | null) => void;
  canCloseTabs: (tabIds: ReadonlySet<string>) => boolean;
  releaseTerminal: (id: string) => void;
  resetEmptyPanel: () => void;
  setKeepEmptyOpen: (open: boolean) => void;
  cancelJump: () => void;
  onCloseTabs?: (tabIds: ReadonlySet<string>) => void;
  hydrateAttachment: (
    tab: ArtifactPanelTab | undefined,
  ) => void | Promise<void>;
  hydratePending: (
    tab: Extract<ArtifactPanelTab, { kind: 'pending' }> | undefined,
  ) => void | Promise<void>;
  hydrateReview: (
    tab: Extract<ArtifactPanelTab, { kind: 'review' }> | undefined,
  ) => void | Promise<void>;
}) {
  const [, requestFlush] = useState(0);
  const pendingCloseRef = useRef<
    Array<{ tabIds: ReadonlySet<string>; keepPanelOpen: boolean }>
  >([]);
  useLayoutEffect(() => {
    const requests = pendingCloseRef.current;
    if (requests.length === 0) return;
    pendingCloseRef.current = [];
    let tabs = tabsRef.current;
    let activeId = activeIdRef.current;
    let changed = false;
    let keepEmptyOpen = false;
    let resetEmpty = false;
    let activation: ArtifactPanelTab | undefined;
    for (const { tabIds, keepPanelOpen } of requests) {
      tabsRef.current = tabs;
      if (!canCloseTabs(tabIds)) continue;
      for (const tab of tabs) {
        if (tabIds.has(tab.id) && tab.kind === 'terminal') {
          releaseTerminal(tab.id);
        }
      }
      onCloseTabs?.(tabIds);
      const nextTabs = tabs.filter((tab) => !tabIds.has(tab.id));
      if (nextTabs.length === tabs.length) continue;
      changed = true;
      if (nextTabs.length === 0) {
        cancelJump();
        activeId = null;
        if (keepPanelOpen) {
          keepEmptyOpen = true;
        } else {
          resetEmpty = true;
        }
        tabs = nextTabs;
        continue;
      }
      if (activeId && tabIds.has(activeId)) {
        const closedIndex = tabs.findIndex((tab) => tabIds.has(tab.id));
        const nextActive =
          nextTabs[Math.min(closedIndex, nextTabs.length - 1)] ?? nextTabs[0];
        activeId = nextActive.id;
        const activatedTabs =
          nextActive.kind === 'terminal'
            ? nextTabs.map((tab) =>
                tab.id === nextActive.id
                  ? { ...tab, initialized: true, selectedAt: Date.now() }
                  : tab,
              )
            : nextTabs;
        tabs = activatedTabs;
        activation =
          activatedTabs.find((tab) => tab.id === nextActive.id) ?? nextActive;
        continue;
      }
      tabs = nextTabs;
    }
    if (!changed) return;
    const previousActiveId = activeIdRef.current;
    tabsRef.current = tabs;
    activeIdRef.current = activeId;
    setTabs(tabs);
    if (activeId !== previousActiveId) setActiveId(activeId);
    if (keepEmptyOpen) setKeepEmptyOpen(true);
    if (resetEmpty) resetEmptyPanel();
    if (activation && tabs.some((tab) => tab.id === activation.id)) {
      void hydrateAttachment(activation);
      void hydratePending(
        activation.kind === 'pending' ? activation : undefined,
      );
      void hydrateReview(activation.kind === 'review' ? activation : undefined);
    }
  });
  const closeArtifactPanelTabs = useCallback(
    (tabIds: ReadonlySet<string>, keepPanelOpen = false) => {
      if (!tabIds.size) return;
      pendingCloseRef.current.push({
        tabIds: new Set(tabIds),
        keepPanelOpen,
      });
      requestFlush((version) => version + 1);
    },
    [],
  );
  const closeArtifactPanelTab = useCallback(
    (tabId: string, keepPanelOpen = false) =>
      closeArtifactPanelTabs(new Set([tabId]), keepPanelOpen),
    [closeArtifactPanelTabs],
  );
  return { closeArtifactPanelTabs, closeArtifactPanelTab };
}
