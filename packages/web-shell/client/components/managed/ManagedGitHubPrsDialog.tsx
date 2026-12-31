import { useCallback, useMemo, useState } from 'react';
import { useI18n } from '../../i18n';
import { canonicalSessionPrBindingUrl } from '../../utils/pr-command';
import { DialogShell } from '../dialogs/DialogShell';
import {
  GitHubPrsContent,
  type GitHubPrsAdapter,
} from '../dialogs/GitHubPrsDialogContent';
import {
  appendUniqueSession,
  indexPrActivitiesFromSessions,
  type LinkedPrSession,
} from '../dialogs/github-prs-session-links';
import { ManagedGitCredentialControls } from './ManagedGitCredentialsDialog';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';

export function ManagedGitHubPrsDialog({
  githubPrs,
  githubPrListCache,
  workspaceId,
  workspaceLabel,
  cwdRelative = '.',
  clientId,
  sessions,
  onOpenSession,
  onClose,
  modalRestoreFocusRef,
}: {
  modalRestoreFocusRef?: React.RefObject<HTMLElement | null>;
  githubPrs: NonNullable<ManagedAgentProvider['githubPrs']>;
  githubPrListCache?: boolean;
  workspaceId: string;
  workspaceLabel: string;
  cwdRelative?: string;
  clientId: string;
  sessions: readonly ManagedAgentSessionSummary[];
  onOpenSession?: (sessionId: string, workspaceId?: string) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [subtitle, setSubtitle] = useState<string | undefined>();
  const [reloadNonce, setReloadNonce] = useState(0);
  const credentials = useMemo(
    () => ({
      getWorkspaceGitHubCredentialStatus: (id: string, signal?: AbortSignal) =>
        githubPrs.getCredentialStatus(id, { clientId, signal }),
      setWorkspaceGitHubCredential: (
        request: Parameters<typeof githubPrs.setCredential>[0],
        signal?: AbortSignal,
      ) => githubPrs.setCredential(request, { clientId, signal }),
    }),
    [clientId, githubPrs],
  );

  const linkedSessionsByPrUrl = useMemo(() => {
    const map = new Map<string, LinkedPrSession[]>();
    for (const session of sessions) {
      if (
        session.workspace?.workspaceId !== workspaceId ||
        !Array.isArray(session.prs) ||
        !session.prs.length
      )
        continue;
      for (const pr of session.prs) {
        if (!pr || typeof pr !== 'object' || typeof pr.url !== 'string') {
          continue;
        }
        const key = canonicalSessionPrBindingUrl(pr.url);
        if (!key) continue;
        appendUniqueSession(map, key, {
          sessionId: session.sessionId,
          label: session.title || session.sessionId,
        });
      }
    }
    return map;
  }, [sessions, workspaceId]);

  const activityByPrUrl = useMemo(
    () =>
      indexPrActivitiesFromSessions(
        sessions.filter(
          (session) => session.workspace?.workspaceId === workspaceId,
        ),
      ),
    [sessions, workspaceId],
  );

  const listPullRequests = useCallback<GitHubPrsAdapter['listPullRequests']>(
    (query) => githubPrs.listWorkspacePrs(workspaceId, query, cwdRelative),
    [cwdRelative, githubPrs, workspaceId],
  );
  const listPullRequestFiles = useCallback<
    GitHubPrsAdapter['listPullRequestFiles']
  >(
    (prNumber, _repo, signal) =>
      githubPrs.listWorkspacePrFiles(
        workspaceId,
        prNumber,
        { clientId, ...(signal ? { signal } : {}) },
        cwdRelative,
      ),
    [clientId, cwdRelative, githubPrs, workspaceId],
  );
  const adapter = useMemo<GitHubPrsAdapter>(
    () => ({
      listPullRequests,
      listPullRequestFiles,
      githubPrListCache,
      supportsRefresh: true,
      readOnly: true,
      linkedSessionsByPrUrl,
      activityByPrUrl,
    }),
    [
      activityByPrUrl,
      githubPrListCache,
      linkedSessionsByPrUrl,
      listPullRequestFiles,
      listPullRequests,
    ],
  );

  return (
    <DialogShell
      title={`${t('githubPrs.title')} · ${workspaceLabel}`}
      subtitle={subtitle}
      size="xl"
      allowFullscreen
      modalRestoreFocusRef={modalRestoreFocusRef}
      onClose={onClose}
    >
      <div className="flex flex-col gap-3">
        <ManagedGitCredentialControls
          key={workspaceId}
          client={credentials}
          workspaceId={workspaceId}
          onChanged={() => setReloadNonce((n) => n + 1)}
        />
        <GitHubPrsContent
          key={
            githubPrListCache
              ? JSON.stringify([
                  clientId,
                  workspaceId,
                  cwdRelative,
                  reloadNonce,
                ])
              : undefined
          }
          workspaceCwd={workspaceId}
          adapter={adapter}
          reloadNonce={reloadNonce}
          onSubtitleChange={setSubtitle}
          onOpenSession={
            onOpenSession
              ? (targetSessionId) => {
                  onOpenSession(targetSessionId, workspaceId);
                  onClose();
                }
              : undefined
          }
        />
      </div>
    </DialogShell>
  );
}
