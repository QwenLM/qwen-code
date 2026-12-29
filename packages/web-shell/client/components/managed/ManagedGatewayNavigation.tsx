import { useContext, useEffect, useState } from 'react';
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
  provider,
  clientId,
  sessionId,
  workspace,
  workspaceLabels,
  openPullRequests,
  artifactLibrary,
  onHome,
  onSessions,
  onCloseSidebar,
  onOpenSession,
  onFocusInboxItem,
  onOpenArtifactLibrary,
}: {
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
  artifactLibrary?: boolean;
  onHome: () => void;
  onSessions: () => void;
  onCloseSidebar: () => void;
  onOpenSession: (sessionId: string) => void;
  onFocusInboxItem: (item: ManagedFleetPendingItem) => void;
  onOpenArtifactLibrary: (workspace: {
    workspaceId: string;
    label: string;
  }) => void;
}) {
  const { t } = useI18n();
  const renderLocalOps = useContext(ManagedLocalOpsContext);
  const binding = provider.workspaceBinding;
  const [serverArtifactLibrary, setServerArtifactLibrary] = useState(false);
  useEffect(() => {
    setServerArtifactLibrary(false);
    if (!artifactLibrary || !binding) return;
    const abort = new AbortController();
    void binding.list({ clientId, limit: 1, signal: abort.signal }).then(
      (page) => {
        if (!abort.signal.aborted) {
          setServerArtifactLibrary(page.artifactLibrary === true);
        }
      },
      () => undefined,
    );
    return () => abort.abort();
  }, [artifactLibrary, binding, clientId]);
  const currentWorkspaceId = workspace?.workspaceId;
  const currentWorkspaceLabel = currentWorkspaceId
    ? (workspaceLabels.get(currentWorkspaceId) ?? currentWorkspaceId)
    : undefined;
  const openArtifactLibrary =
    artifactLibrary &&
    serverArtifactLibrary &&
    currentWorkspaceId &&
    currentWorkspaceLabel &&
    provider.workspaceArtifacts &&
    provider.toolResults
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
