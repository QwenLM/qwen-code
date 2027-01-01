/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo } from 'react';
import { useI18n } from './i18n';
import type {
  ManagedAgentProvider,
  ManagedAgentWorkspace,
} from './components/managed/managed-agent-provider';
import type { ManagedSidebarSnapshot } from './components/managed/managed-sidebar-bridge';
import { getManagedClientId } from './components/managed/managed-session-storage';
import { ManagedArtifactLibraryPage } from './components/managed/ManagedArtifactLibraryPage';
import { WorkspaceArtifactLibraryPage } from './components/artifacts/WorkspaceArtifactLibraryPage';
import type { ActiveManagedToolContext } from './components/WorkspaceToolScopeBanner';

export interface AppManagedToolsState {
  readonly activeManagedToolContext: ActiveManagedToolContext | undefined;
  readonly activeManagedWorkspaceId: string | undefined;
  readonly activeManagedWorkspaceLabel: string | undefined;
  readonly activeManagedWorkspacePath: string | undefined;
  readonly activeManagedExecutionLabel: string | undefined;
  readonly managedArtifactLibraryReady: boolean;
  readonly managedArtifactLibraryResolving: boolean;
  readonly artifactsPageAvailable: boolean;
  readonly managedArtifactClientId: string | undefined;
  readonly managedArtifactSessions: ReadonlyArray<{
    readonly sessionId: string;
    readonly title: string;
  }>;
}

export function useAppManagedToolsState({
  managedMode,
  managedAgentProvider,
  managedProviderKey,
  managedSessionId,
  managedWorkspaceId,
  managedSidebarSnapshot,
  managedWorkspaceCatalog,
  projectFeaturesAvailable,
  workspaceArtifactLibraryAvailable,
}: {
  managedMode: boolean;
  managedAgentProvider: ManagedAgentProvider | undefined;
  managedProviderKey: string | undefined;
  managedSessionId: string | undefined;
  managedWorkspaceId: string | null | undefined;
  managedSidebarSnapshot: ManagedSidebarSnapshot | undefined;
  managedWorkspaceCatalog:
    | { providerKey: string; workspaces: ManagedAgentWorkspace[] }
    | undefined;
  projectFeaturesAvailable: boolean;
  workspaceArtifactLibraryAvailable: boolean;
}): AppManagedToolsState {
  const activeManagedWorkspaceId = managedMode
    ? (managedSidebarSnapshot?.activeWorkspaceId ??
      managedWorkspaceId ??
      undefined)
    : undefined;
  const activeManagedWorkspaceOption = activeManagedWorkspaceId
    ? managedSidebarSnapshot?.workspaces.find(
        (entry) => entry.workspaceId === activeManagedWorkspaceId,
      )
    : undefined;
  const activeManagedWorkspaceCatalogEntry =
    activeManagedWorkspaceId &&
    managedWorkspaceCatalog &&
    managedWorkspaceCatalog.providerKey === managedProviderKey
      ? managedWorkspaceCatalog.workspaces.find(
          (entry) => entry.workspaceId === activeManagedWorkspaceId,
        )
      : undefined;
  const activeManagedWorkspaceLabel = activeManagedWorkspaceId
    ? (activeManagedWorkspaceOption?.label ??
      activeManagedWorkspaceCatalogEntry?.displayName ??
      activeManagedWorkspaceId)
    : undefined;
  const activeManagedWorkspacePath =
    managedSidebarSnapshot?.activeWorkspaceCwdRelative ||
    activeManagedWorkspaceCatalogEntry?.defaultCwdRelative ||
    undefined;
  const activeManagedExecutionLabel =
    activeManagedWorkspaceOption?.executionLabel;

  const activeManagedToolContext = useMemo<
    ActiveManagedToolContext | undefined
  >(() => {
    if (!managedMode) return undefined;
    const sessionTitle =
      managedSidebarSnapshot?.activeSessionTitle ??
      (managedSessionId
        ? managedSidebarSnapshot?.searchCandidates.find(
            (candidate) => candidate.sessionId === managedSessionId,
          )?.title
        : undefined);
    return {
      ...(activeManagedWorkspaceId
        ? { workspaceId: activeManagedWorkspaceId }
        : {}),
      ...(activeManagedWorkspaceLabel
        ? { workspaceLabel: activeManagedWorkspaceLabel }
        : {}),
      ...(activeManagedWorkspacePath
        ? { workspacePath: activeManagedWorkspacePath }
        : {}),
      ...(activeManagedExecutionLabel
        ? { executionLabel: activeManagedExecutionLabel }
        : {}),
      ...(managedSessionId ? { sessionId: managedSessionId } : {}),
      ...(sessionTitle ? { sessionTitle } : {}),
    };
  }, [
    activeManagedExecutionLabel,
    activeManagedWorkspaceId,
    activeManagedWorkspaceLabel,
    activeManagedWorkspacePath,
    managedMode,
    managedSessionId,
    managedSidebarSnapshot?.activeSessionTitle,
    managedSidebarSnapshot?.searchCandidates,
  ]);

  const managedArtifactLibraryCapable = Boolean(
    managedMode &&
      managedAgentProvider?.workspaceArtifacts &&
      managedAgentProvider?.toolResults,
  );
  const libraryAvailable = managedSidebarSnapshot?.artifactLibraryAvailable;
  const managedArtifactLibraryReady = Boolean(
    managedArtifactLibraryCapable &&
      activeManagedWorkspaceId &&
      libraryAvailable,
  );
  const managedArtifactLibraryResolving = Boolean(
    managedArtifactLibraryCapable &&
      (libraryAvailable === undefined ||
        (libraryAvailable &&
          managedSessionId &&
          activeManagedWorkspaceId === undefined &&
          managedWorkspaceId !== null)),
  );
  const artifactsPageAvailable = Boolean(
    (projectFeaturesAvailable && workspaceArtifactLibraryAvailable) ||
      managedArtifactLibraryReady ||
      managedArtifactLibraryResolving,
  );
  const managedArtifactClientId = useMemo(
    () =>
      managedAgentProvider
        ? getManagedClientId(managedAgentProvider.storageKey)
        : undefined,
    [managedAgentProvider],
  );
  const managedArtifactSessions = useMemo(
    () =>
      managedSidebarSnapshot?.sessionTitles ??
      managedSidebarSnapshot?.searchCandidates ??
      [],
    [
      managedSidebarSnapshot?.searchCandidates,
      managedSidebarSnapshot?.sessionTitles,
    ],
  );

  return {
    activeManagedToolContext,
    activeManagedWorkspaceId,
    activeManagedWorkspaceLabel,
    activeManagedWorkspacePath,
    activeManagedExecutionLabel,
    managedArtifactLibraryReady,
    managedArtifactLibraryResolving,
    artifactsPageAvailable,
    managedArtifactClientId,
    managedArtifactSessions,
  };
}

export function AppArtifactsLibraryBody({
  managedTools,
  managedAgentProvider,
  daemonWorkspaceCwd,
  onOpenSession,
  onJumpToSessionArtifact,
}: {
  managedTools: AppManagedToolsState;
  managedAgentProvider: ManagedAgentProvider | undefined;
  daemonWorkspaceCwd: string | undefined;
  onOpenSession: (
    sessionId: string,
    archiveState: 'active' | 'archived',
  ) => void;
  onJumpToSessionArtifact: (
    sessionId: string,
    artifactId: string,
    archiveState: 'active' | 'archived',
  ) => void;
}) {
  const { t } = useI18n();
  if (
    managedTools.managedArtifactLibraryReady &&
    managedAgentProvider?.workspaceArtifacts &&
    managedAgentProvider?.toolResults &&
    managedTools.activeManagedWorkspaceId &&
    managedTools.managedArtifactClientId
  ) {
    return (
      <ManagedArtifactLibraryPage
        key={`${managedAgentProvider.storageKey}:${managedTools.activeManagedWorkspaceId}`}
        presentation="page"
        library={managedAgentProvider.workspaceArtifacts}
        reader={managedAgentProvider.toolResults}
        workspaceId={managedTools.activeManagedWorkspaceId}
        workspaceLabel={
          managedTools.activeManagedWorkspaceLabel ??
          managedTools.activeManagedWorkspaceId
        }
        workspacePath={managedTools.activeManagedWorkspacePath}
        executionLabel={managedTools.activeManagedExecutionLabel}
        clientId={managedTools.managedArtifactClientId}
        sessions={managedTools.managedArtifactSessions}
      />
    );
  }
  if (managedTools.managedArtifactLibraryResolving) {
    return (
      <div
        className="p-4 text-sm text-muted-foreground"
        role="status"
        data-testid="managed-artifact-library-loading"
      >
        {t('managed.loading')}
      </div>
    );
  }
  return (
    <WorkspaceArtifactLibraryPage
      workspaceCwd={daemonWorkspaceCwd}
      activeManagedContext={managedTools.activeManagedToolContext}
      onOpenSession={onOpenSession}
      onJumpToSessionArtifact={onJumpToSessionArtifact}
    />
  );
}
