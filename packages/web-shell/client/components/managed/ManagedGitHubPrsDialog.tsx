import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { KeyRoundIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { canonicalSessionPrUrl } from '../../utils/pr-command';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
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
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';

interface CredentialStatus {
  workspaceId: string;
  configured: boolean;
  source: 'workspace' | 'channel' | 'local_gh' | 'none';
  host?: string | null;
  localGhFallbackEnabled: boolean;
}

function sourceLabel(
  status: CredentialStatus | null,
  t: (key: string) => string,
): string {
  if (!status) return t('managed.githubPrs.credential.checking');
  switch (status.source) {
    case 'workspace': {
      const base = t('managed.githubPrs.credential.sourceWorkspace');
      return status.host ? `${base} (${status.host})` : base;
    }
    case 'channel': {
      const base = t('managed.githubPrs.credential.sourceChannel');
      return status.host ? `${base} (${status.host})` : base;
    }
    case 'local_gh':
      return t('managed.githubPrs.credential.sourceLocalGh');
    default:
      return t('managed.githubPrs.credential.sourceNone');
  }
}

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
  const tRef = useRef(t);
  tRef.current = t;
  const [subtitle, setSubtitle] = useState<string | undefined>();
  const [status, setStatus] = useState<CredentialStatus | null>(null);
  const [showTokenForm, setShowTokenForm] = useState(false);
  const [tokenInput, setTokenInput] = useState('');
  const [hostInput, setHostInput] = useState('');
  const [savingCred, setSavingCred] = useState(false);
  const [credError, setCredError] = useState<string | undefined>();
  const [statusError, setStatusError] = useState<string | undefined>();
  const [reloadNonce, setReloadNonce] = useState(0);

  const loadStatus = useCallback(async () => {
    setStatusError(undefined);
    try {
      const next = await githubPrs.getCredentialStatus(workspaceId, {
        clientId,
      });
      setStatus(next);
      setStatusError(undefined);
      setHostInput(next.host ?? '');
      if (!next.configured) {
        setShowTokenForm(true);
      }
    } catch (err) {
      setStatus(null);
      setStatusError(
        err instanceof Error
          ? err.message
          : tRef.current('managed.githubPrs.credential.loadFailed'),
      );
    }
  }, [clientId, githubPrs, workspaceId]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const linkedSessionsByPrUrl = useMemo(() => {
    const map = new Map<string, LinkedPrSession[]>();
    for (const session of sessions) {
      if (
        session.workspace?.workspaceId !== workspaceId ||
        !session.prs?.length
      )
        continue;
      for (const pr of session.prs) {
        if (!pr.url) continue;
        appendUniqueSession(map, canonicalSessionPrUrl(pr.url), {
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

  const handleSaveToken = async () => {
    const trimmed = tokenInput.trim();
    if (!trimmed) return;
    setSavingCred(true);
    setCredError(undefined);
    try {
      const updated = await githubPrs.setCredential(
        {
          workspaceId,
          token: trimmed,
          ...(hostInput.trim() ? { host: hostInput.trim() } : {}),
        },
        { clientId },
      );
      setStatus(updated);
      setHostInput(updated.host ?? '');
      setTokenInput('');
      setShowTokenForm(false);
      setReloadNonce((n) => n + 1);
    } catch (err) {
      setCredError(
        err instanceof Error
          ? err.message
          : t('managed.githubPrs.credential.saveFailed'),
      );
    } finally {
      setSavingCred(false);
    }
  };

  const handleClearToken = async () => {
    setSavingCred(true);
    setCredError(undefined);
    try {
      const updated = await githubPrs.setCredential(
        { workspaceId, clear: true },
        { clientId },
      );
      setStatus(updated);
      setHostInput(updated.host ?? '');
      setReloadNonce((n) => n + 1);
    } catch (err) {
      setCredError(
        err instanceof Error
          ? err.message
          : t('managed.githubPrs.credential.clearFailed'),
      );
    } finally {
      setSavingCred(false);
    }
  };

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
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs">
          <div className="flex items-center gap-2 text-muted-foreground">
            <KeyRoundIcon className="size-3.5 shrink-0" aria-hidden="true" />
            {statusError ? (
              <span className="text-destructive" role="alert">
                {statusError}
              </span>
            ) : (
              <span>{sourceLabel(status, t)}</span>
            )}
          </div>
          <div className="flex items-center gap-2">
            {statusError && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void loadStatus()}
              >
                {t('managed.githubPrs.credential.retry')}
              </Button>
            )}
            {status?.source === 'workspace' && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={savingCred}
                onClick={() => void handleClearToken()}
              >
                {t('managed.githubPrs.credential.clear')}
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setShowTokenForm((prev) => !prev)}
            >
              {showTokenForm
                ? t('managed.githubPrs.credential.hide')
                : status?.source === 'workspace'
                  ? t('managed.githubPrs.credential.update')
                  : t('managed.githubPrs.credential.configure')}
            </Button>
          </div>
        </div>

        {credError && (
          <p className="text-destructive" role="alert">
            {credError}
          </p>
        )}

        {showTokenForm && (
          <div className="flex flex-col gap-2 rounded-md border border-border bg-background p-3 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <Input
                type="password"
                value={tokenInput}
                onChange={(event) => setTokenInput(event.target.value)}
                placeholder={t('managed.githubPrs.credential.tokenPlaceholder')}
                aria-label={t('managed.githubPrs.credential.tokenAria')}
                className="min-w-[220px] flex-1"
              />
              <Input
                type="text"
                value={hostInput}
                onChange={(event) => setHostInput(event.target.value)}
                placeholder={t('managed.githubPrs.credential.hostPlaceholder')}
                aria-label={t('managed.githubPrs.credential.hostAria')}
                className="w-48"
              />
              <Button
                type="button"
                size="sm"
                disabled={savingCred || !tokenInput.trim() || status === null}
                onClick={() => void handleSaveToken()}
              >
                {savingCred
                  ? t('managed.githubPrs.credential.saving')
                  : t('managed.githubPrs.credential.save')}
              </Button>
            </div>
          </div>
        )}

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
