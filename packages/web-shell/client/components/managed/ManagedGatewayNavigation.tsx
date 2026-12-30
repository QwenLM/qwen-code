/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useContext, type ReactNode } from 'react';
import { useI18n } from '../../i18n';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';
import type { ManagedFleetPendingItem } from './managed-fleet-adapter';
import { ManagedPendingInbox } from './ManagedPendingInbox';
import { ManagedLocalOpsContext } from './ManagedStandaloneSidebar';
import { ManagedStandalonePrimaryNav } from './ManagedStandalonePrimaryNav';

export function ManagedGatewayNavigation({
  workersEntry,
  provider,
  clientId,
  sessionId,
  workspace,
  workspaceLabels,
  openPullRequests,
  onHome,
  onSessions,
  onCloseSidebar,
  onOpenSession,
  onFocusInboxItem,
  onOpenArtifactLibrary,
}: {
  workersEntry?: ReactNode;
  provider: ManagedAgentProvider;
  clientId: string;
  sessionId?: string;
  workspace?: ManagedAgentSessionSummary['workspace'];
  workspaceLabels: ReadonlyMap<string, string>;
  openPullRequests?: (
    workspaceId: string,
    label: string,
    cwdRelative?: string,
  ) => void;
  onHome: () => void;
  onSessions: () => void;
  onCloseSidebar: () => void;
  onOpenSession: (sessionId: string) => void;
  onFocusInboxItem: (item: ManagedFleetPendingItem) => void;
  onOpenArtifactLibrary?: (workspace: {
    workspaceId: string;
    label: string;
  }) => void;
}) {
  const { t } = useI18n();
  const renderLocalOps = useContext(ManagedLocalOpsContext);
  const currentWorkspaceId = workspace?.workspaceId;
  const currentWorkspaceLabel = currentWorkspaceId
    ? (workspaceLabels.get(currentWorkspaceId) ?? currentWorkspaceId)
    : undefined;
  const openArtifactLibrary =
    onOpenArtifactLibrary && currentWorkspaceId && currentWorkspaceLabel
      ? () => {
          onCloseSidebar();
          onOpenArtifactLibrary({
            workspaceId: currentWorkspaceId,
            label: currentWorkspaceLabel,
          });
        }
      : undefined;

  return (
    <ManagedStandalonePrimaryNav
      workersEntry={workersEntry}
      pendingInbox={
        provider.actions ? (
          <ManagedPendingInbox
            provider={provider}
            clientId={clientId}
            onOpenSession={(item) => {
              if (item.ownerSessionId !== sessionId) {
                onOpenSession(item.ownerSessionId);
              } else {
                onCloseSidebar();
              }
              onFocusInboxItem(item);
            }}
          />
        ) : undefined
      }
      localOpsEntry={
        renderLocalOps ? t('managedLocalOps.openDialogButton') : undefined
      }
      onHome={onHome}
      onSessions={onSessions}
      onOpenArtifactLibrary={openArtifactLibrary}
      onOpenGitHubPrs={
        currentWorkspaceId && currentWorkspaceLabel && openPullRequests
          ? () => {
              onCloseSidebar();
              openPullRequests(
                currentWorkspaceId,
                currentWorkspaceLabel,
                workspace?.cwdRelative,
              );
            }
          : undefined
      }
    />
  );
}
