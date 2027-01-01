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

export type OpenContextMessages = (
  ownerId: string,
  readMessages: NonNullable<DaemonSessionActions['getContextUsageMessages']>,
  readItem: NonNullable<DaemonSessionActions['getContextUsageItem']>,
  closeWithPane?: boolean,
) => void;

export function useContextPreviewTabs({
  sessionId,
  sessionActions,
  artifactPanelTabsRef,
  setArtifactPanelTabs,
  setActiveArtifactPanelTabId,
  setArtifactPanelOpen,
  closeArtifactPanelTabs,
  t,
}: {
  sessionId: string | null | undefined;
  sessionActions?: DaemonSessionActions;
  artifactPanelTabsRef: RefObject<ArtifactPanelTab[]>;
  setArtifactPanelTabs: Dispatch<SetStateAction<ArtifactPanelTab[]>>;
  setActiveArtifactPanelTabId: (id: string) => void;
  setArtifactPanelOpen: (open: boolean) => void;
  closeArtifactPanelTabs: (ids: ReadonlySet<string>) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}) {
  const readContextItem = sessionActions?.getContextUsageItem;
  const readContextMessages = sessionActions?.getContextUsageMessages;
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
      setArtifactPanelTabs((tabs) =>
        tabs.some((item) => item.id === id) ? tabs : [...tabs, tab],
      );
      setActiveArtifactPanelTabId(id);
      setArtifactPanelOpen(true);
    },
    [setArtifactPanelTabs, setActiveArtifactPanelTabId, setArtifactPanelOpen],
  );
  const openContextMessages = useCallback<OpenContextMessages>(
    (ownerId, readMessages, readItem, closeWithPane) => {
      const id = `context-messages:${ownerId}`;
      const tab: ArtifactPanelTab = {
        id,
        kind: 'context_messages',
        title: t('contextUsage.messages'),
        sessionId: ownerId,
        closeWithPane,
        readMessages,
        readItem,
      };
      setArtifactPanelTabs((tabs) =>
        tabs.some((item) => item.id === id) ? tabs : [...tabs, tab],
      );
      setActiveArtifactPanelTabId(id);
      setArtifactPanelOpen(true);
    },
    [
      setArtifactPanelTabs,
      setActiveArtifactPanelTabId,
      setArtifactPanelOpen,
      t,
    ],
  );
  const contextInspector = useMemo<
    TranscriptContextInspector | undefined
  >(() => {
    if (!sessionId || !readContextItem) return undefined;
    return {
      sessionId,
      inspect: (request) =>
        openContextPreview(request, sessionId, readContextItem),
      ...(readContextMessages
        ? {
            openMessages: () =>
              openContextMessages(
                sessionId,
                readContextMessages,
                readContextItem,
              ),
          }
        : {}),
    };
  }, [
    sessionId,
    readContextItem,
    readContextMessages,
    openContextPreview,
    openContextMessages,
  ]);
  const closeUsageTabs = useCallback(
    (sessionIds?: readonly string[], paneOnly = false) => {
      const sessions = sessionIds ? new Set(sessionIds) : undefined;
      const ids = new Set<string>();
      for (const tab of artifactPanelTabsRef.current) {
        const usage =
          tab.kind === 'file'
            ? tab.contextPreview
            : tab.kind === 'token_usage' ||
                tab.kind === 'context_usage' ||
                tab.kind === 'context_messages'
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
  return {
    openContextPreview,
    openContextMessages,
    contextInspector,
    closeUsageTabs,
  };
}
