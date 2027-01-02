/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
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
import {
  bindSecondaryContextUsageActions,
  restoreContextMessagesTab,
} from './context-messages-tabs';
import type { TranscriptContextInspector } from './contextUsageView';

export { bindSecondaryContextUsageActions };

export type OpenContextMessages = (
  ownerId: string,
  readMessages: NonNullable<DaemonSessionActions['getContextUsageMessages']>,
  readItem: NonNullable<DaemonSessionActions['getContextUsageItem']>,
  closeWithPane?: boolean,
) => void;

export function useTranscriptContextInspector(
  sessionId: string | null | undefined,
  read: DaemonSessionActions['getContextUsageItem'],
  open: OpenContextPreview | undefined,
  closeWithPane = false,
  readMessages?: DaemonSessionActions['getContextUsageMessages'],
  openMessages?: OpenContextMessages,
) {
  return useMemo<TranscriptContextInspector | undefined>(() => {
    if (!sessionId || !read || !open) return undefined;
    return {
      sessionId,
      inspect: (request) => open(request, sessionId, read, closeWithPane),
      ...(readMessages && openMessages
        ? {
            openMessages: () =>
              openMessages(sessionId, readMessages, read, closeWithPane),
          }
        : {}),
    };
  }, [sessionId, read, open, closeWithPane, readMessages, openMessages]);
}

export function useContextPreviewTabs({
  sessionId,
  sessionActions,
  client,
  artifactPanelTabsRef,
  setArtifactPanelTabs,
  setActiveArtifactPanelTabId,
  setArtifactPanelOpen,
  closeArtifactPanelTabs,
  t,
}: {
  sessionId: string | null | undefined;
  sessionActions?: DaemonSessionActions;
  client?: Parameters<typeof restoreContextMessagesTab>[3];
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
      setArtifactPanelTabs((tabs) => {
        const existing = tabs.find((item) => item.id === id);
        if (!existing) return [...tabs, tab];
        if (existing.kind !== 'context_messages') return tabs;
        return tabs.map((item) =>
          item === existing
            ? {
                ...existing,
                title: tab.title,
                readMessages,
                readItem,
                closeWithPane: Boolean(existing.closeWithPane && closeWithPane),
              }
            : item,
        );
      });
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
  const contextMessagesTabSignature = artifactPanelTabsRef.current
    .filter((tab) => tab.kind === 'context_messages')
    .map(
      (tab) =>
        `${tab.id}:${tab.sessionId}:${Boolean(tab.readMessages && tab.readItem)}`,
    )
    .join('|');
  useEffect(() => {
    const enabled = Boolean(readContextItem && readContextMessages);
    setArtifactPanelTabs((tabs) => {
      let changed = false;
      const nextTabs = tabs.map((tab) => {
        if (tab.kind !== 'context_messages') return tab;
        if (!enabled) {
          if (tab.readMessages === undefined && tab.readItem === undefined) {
            return tab;
          }
          changed = true;
          return { ...tab, readMessages: undefined, readItem: undefined };
        }
        if (sessionId && tab.sessionId === sessionId) {
          if (
            tab.readMessages === readContextMessages &&
            tab.readItem === readContextItem
          ) {
            return tab;
          }
          changed = true;
          return {
            ...tab,
            readMessages: readContextMessages,
            readItem: readContextItem,
          };
        }
        if (
          tab.readMessages === undefined &&
          tab.readItem === undefined &&
          sessionActions &&
          client
        ) {
          const restored = restoreContextMessagesTab(
            tab,
            sessionId,
            sessionActions,
            client,
          );
          if (restored) {
            changed = true;
            return restored;
          }
        }
        return tab;
      });
      return changed ? nextTabs : tabs;
    });
  }, [
    client,
    contextMessagesTabSignature,
    readContextItem,
    readContextMessages,
    sessionActions,
    sessionId,
    setArtifactPanelTabs,
  ]);
  const contextInspector = useTranscriptContextInspector(
    sessionId,
    readContextItem,
    openContextPreview,
    false,
    readContextMessages,
    openContextMessages,
  );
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
    openContextMessages:
      readContextItem && readContextMessages ? openContextMessages : undefined,
    contextInspector,
    closeUsageTabs,
  };
}
