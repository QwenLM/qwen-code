/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useMemo,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react';
import type { DaemonSessionActions } from '@qwen-code/web-shell/daemon-react-sdk';
import type { ArtifactPanelTab } from './ArtifactPanel';
import {
  createContextPreview,
  type OpenContextPreview,
} from './ContextItemPreview';
import type { TranscriptContextInspector } from './contextUsageView';

type ReadUsage = NonNullable<DaemonSessionActions['getContextUsage']>;
type ReadItem = NonNullable<DaemonSessionActions['getContextUsageItem']>;

export function bindSecondaryContextUsageActions(
  sessionActions: DaemonSessionActions,
  sessionId: string,
  client: {
    sessionContextUsage(
      sessionId: string,
      opts?: Parameters<ReadUsage>[0],
    ): ReturnType<ReadUsage>;
    sessionContextUsageItem(
      sessionId: string,
      opts: Parameters<ReadItem>[0],
    ): ReturnType<ReadItem>;
  },
): DaemonSessionActions {
  return {
    ...sessionActions,
    get getContextUsageItem() {
      return sessionActions.getContextUsageItem
        ? (opts: Parameters<ReadItem>[0]) =>
            client.sessionContextUsageItem(sessionId, opts)
        : undefined;
    },
    getContextUsage: (opts) => client.sessionContextUsage(sessionId, opts),
  };
}

export function useTranscriptContextInspector(
  sessionId: string | null | undefined,
  read: DaemonSessionActions['getContextUsageItem'],
  open: OpenContextPreview | undefined,
  closeWithPane = false,
) {
  return useMemo<TranscriptContextInspector | undefined>(() => {
    if (!sessionId || !read || !open) return undefined;
    return {
      sessionId,
      inspect: (request) => open(request, sessionId, read, closeWithPane),
    };
  }, [sessionId, read, open, closeWithPane]);
}

export function useContextPreviewTabs({
  sessionId,
  readContextItem,
  artifactPanelTabsRef,
  setArtifactPanelTabs,
  setActiveArtifactPanelTabId,
  setArtifactPanelOpen,
  closeArtifactPanelTabs,
}: {
  sessionId: string | null | undefined;
  readContextItem: DaemonSessionActions['getContextUsageItem'];
  artifactPanelTabsRef: RefObject<ArtifactPanelTab[]>;
  setArtifactPanelTabs: Dispatch<SetStateAction<ArtifactPanelTab[]>>;
  setActiveArtifactPanelTabId: (id: string) => void;
  setArtifactPanelOpen: (open: boolean) => void;
  closeArtifactPanelTabs: (ids: ReadonlySet<string>) => void;
}) {
  const openContextPreview = useCallback<OpenContextPreview>(
    (request, ownerId, read, closeWithPane) => {
      const { category, itemKey, part, label } = request;
      const id = `context-item:${ownerId}:${category}:${itemKey}:${part ?? 'all'}`;
      const tab: ArtifactPanelTab = {
        id,
        kind: 'file',
        title: label,
        workspacePath: 'context.txt',
        previewOnly: true,
        sourceSessionId: ownerId,
        contextPreview: createContextPreview(
          request,
          ownerId,
          read,
          closeWithPane,
        ),
      };
      setArtifactPanelTabs((tabs) => {
        const existing = tabs.find((item) => item.id === id);
        if (!existing) return [...tabs, tab];
        if (existing.kind !== 'file' || !existing.contextPreview?.failed)
          return tabs;
        return tabs.map((item) => (item === existing ? tab : item));
      });
      setActiveArtifactPanelTabId(id);
      setArtifactPanelOpen(true);
    },
    [setArtifactPanelTabs, setActiveArtifactPanelTabId, setArtifactPanelOpen],
  );
  const contextInspector = useTranscriptContextInspector(
    sessionId,
    readContextItem,
    openContextPreview,
  );
  const closeUsageTabs = useCallback(
    (sessionIds?: readonly string[], paneOnly = false) => {
      const sessions = sessionIds ? new Set(sessionIds) : undefined;
      const ids = new Set<string>();
      for (const tab of artifactPanelTabsRef.current) {
        const usage =
          tab.kind === 'file'
            ? tab.contextPreview
            : tab.kind === 'token_usage' || tab.kind === 'context_usage'
              ? tab
              : undefined;
        if (!usage || (paneOnly && !usage.closeWithPane)) continue;
        if (
          sessions &&
          (usage.sessionId === undefined || !sessions.has(usage.sessionId))
        )
          continue;
        ids.add(tab.id);
      }
      closeArtifactPanelTabs(ids);
    },
    [artifactPanelTabsRef, closeArtifactPanelTabs],
  );
  return { openContextPreview, contextInspector, closeUsageTabs };
}
