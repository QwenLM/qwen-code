/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ComponentProps } from 'react';
import { useOptionalConnection } from '@qwen-code/web-shell/daemon-react-sdk';
import type { ArtifactPanelTab } from './ArtifactPanel';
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
  navigation,
}: {
  tab: SessionAnalyticsTab;
  controls: ContextUsagePanelProps['controls'] | undefined;
  onOpenMemoryFile: ContextUsagePanelProps['onOpenMemoryFile'];
  navigation: TrajectoryNavigation | undefined;
}) {
  const daemonConnection = useOptionalConnection();
  const canInspectContextPreview = daemonConnection
    ? Boolean(
        daemonConnection.capabilities?.features?.includes(
          'session_context_preview',
        ),
      )
    : undefined;

  if (tab.kind === 'token_usage')
    return (
      <TokenUsagePanel
        key={tab.id}
        sessionActions={tab.sessionActions}
        sessionId={tab.sessionId}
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
  return (
    <ContextUsagePanel
      key={tab.id}
      controls={controls}
      sessionActions={tab.sessionActions}
      sessionId={tab.sessionId}
      onOpenMemoryFile={onOpenMemoryFile}
      canInspectContextPreview={canInspectContextPreview}
    />
  );
}
