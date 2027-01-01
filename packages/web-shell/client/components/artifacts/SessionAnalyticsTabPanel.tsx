/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ComponentProps } from 'react';
import type { ArtifactPanelTab } from './ArtifactPanel';
import type { OpenContextPreview } from './ContextItemPreview';
import type { OpenContextMessages } from './useContextPreviewTabs';
import { ContextUsagePanel } from './ContextUsagePanel';
import { TokenUsagePanel } from './TokenUsagePanel';
import { TrajectoryPanel } from './TrajectoryPanel';
import type { TrajectoryNavigation } from '../../trajectory/trajectory-links';

type ContextUsagePanelProps = ComponentProps<typeof ContextUsagePanel>;
type SessionAnalyticsTab = Extract<
  ArtifactPanelTab,
  { kind: 'context_usage' | 'token_usage' | 'trajectory' }
>;

export function SessionAnalyticsTabPanel({
  tab,
  controls,
  onOpenMemoryFile,
  onInspectContextItem,
  onOpenContextMessages,
  navigation,
  currentModel,
}: {
  tab: SessionAnalyticsTab;
  controls: ContextUsagePanelProps['controls'] | undefined;
  onOpenMemoryFile: ContextUsagePanelProps['onOpenMemoryFile'];
  onInspectContextItem?: OpenContextPreview;
  onOpenContextMessages?: OpenContextMessages;
  navigation: TrajectoryNavigation | undefined;
  currentModel?: string;
}) {
  if (tab.kind === 'token_usage')
    return (
      <TokenUsagePanel
        key={tab.id}
        sessionActions={tab.sessionActions}
        sessionId={tab.sessionId}
        currentModel={currentModel}
      />
    );
  if (tab.kind === 'trajectory')
    return (
      <TrajectoryPanel
        key={tab.id}
        loadPage={tab.loadPage}
        historyGapRevision={tab.historyGapRevision}
        navigation={
          navigation?.sessionId === tab.sessionId ? navigation : undefined
        }
      />
    );
  if (tab.sessionId === undefined) return null;
  const read = tab.sessionActions?.getContextUsageItem;
  const readMessages = tab.sessionActions?.getContextUsageMessages;
  const openMessages =
    read && readMessages && onOpenContextMessages
      ? () =>
          onOpenContextMessages(
            tab.sessionId,
            readMessages,
            read,
            tab.closeWithPane,
          )
      : undefined;
  return (
    <ContextUsagePanel
      key={tab.id}
      controls={controls}
      sessionActions={tab.sessionActions}
      sessionId={tab.sessionId}
      onInspectContextItem={
        read && onInspectContextItem
          ? (request) =>
              onInspectContextItem(
                request,
                tab.sessionId,
                read,
                tab.closeWithPane,
              )
          : undefined
      }
      onOpenContextMessages={openMessages}
      onOpenMemoryFile={onOpenMemoryFile}
    />
  );
}
