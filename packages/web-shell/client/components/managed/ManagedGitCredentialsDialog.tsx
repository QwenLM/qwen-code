import { useCallback, useEffect, useRef, useState } from 'react';
import { KeyRoundIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { DialogShell } from '../dialogs/DialogShell';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import type {
  JavaManagedAgentClient,
  ManagedWorkspaceGitHubCredentialStatus as CredentialStatus,
} from './java-managed-agent-client';

interface CredentialProps {
  client: Pick<
    JavaManagedAgentClient,
    'getWorkspaceGitHubCredentialStatus' | 'setWorkspaceGitHubCredential'
  >;
  workspaceId: string;
}

export function ManagedGitCredentialsDialog({
  client,
  workspaceId,
  onClose,
}: CredentialProps & { onClose: () => void }) {
  const { language } = useI18n();
  const tw = language === 'zh-TW';
  const zh = language === 'zh-CN' || tw;
  return (
    <DialogShell
      title={
        zh
          ? tw
            ? 'Git HTTPS 憑證'
            : 'Git HTTPS 凭据'
          : 'Git HTTPS credentials'
      }
      onClose={onClose}
    >
      <div className="flex flex-col gap-3">
        <p className="text-sm text-muted-foreground">
          {tw
            ? '此工作區的 GitHub HTTPS Token 也用於 GitHub PR。清除僅移除工作區 Token，不影響回退憑證。'
            : zh
              ? '此工作区的 GitHub HTTPS Token 也用于 GitHub PR。清除仅移除工作区 Token，不影响回退凭据。'
              : 'Changing this workspace’s GitHub HTTPS token also affects GitHub PRs. Clearing it removes only the workspace token, not fallback credentials.'}
        </p>
        <ManagedGitCredentialControls
          key={workspaceId}
          client={client}
          workspaceId={workspaceId}
        />
      </div>
    </DialogShell>
  );
}

function sourceLabel(
  status: CredentialStatus | null,
  t: (key: string) => string,
  zh: boolean,
): string {
  if (!status) return t('managed.githubPrs.credential.checking');
  const host = status.host ? ` (${status.host})` : '';
  const fallback = zh ? '回退：' : 'Fallback: ';
  switch (status.source) {
    case 'workspace':
      return `${t('managed.githubPrs.credential.sourceWorkspace')}${host}`;
    case 'channel':
      return `${fallback}${t('managed.githubPrs.credential.sourceChannel')}${host}`;
    case 'local_gh':
      return `${fallback}${t('managed.githubPrs.credential.sourceLocalGh')}`;
    default:
      return t('managed.githubPrs.credential.sourceNone');
  }
}

export function ManagedGitCredentialControls({
  client,
  workspaceId,
  onChanged,
}: CredentialProps & { onChanged?: () => void }) {
  const { t, language } = useI18n();
  const zh = language === 'zh-CN' || language === 'zh-TW';
  const tRef = useRef(t);
  tRef.current = t;
  const [status, setStatus] = useState<CredentialStatus | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [host, setHost] = useState('');
  const [hasToken, setHasToken] = useState(false);
  const token = useRef<HTMLInputElement | null>(null);
  const tokenRef = useCallback((input: HTMLInputElement | null) => {
    if (token.current) token.current.value = '';
    token.current = input;
  }, []);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [retry, setRetry] = useState(0);
  const controller = useRef<AbortController | null>(null);

  useEffect(() => {
    const request = new AbortController();
    controller.current = request;
    setStatus(null);
    setError(undefined);
    setSaving(false);
    setShowForm(false);
    setHasToken(false);
    void client
      .getWorkspaceGitHubCredentialStatus(workspaceId, request.signal)
      .then(
        (next) => {
          if (request.signal.aborted) return;
          setStatus(next);
          setHost(next.host ?? '');
          setShowForm(!next.configured);
        },
        (err: unknown) => {
          if (!request.signal.aborted) {
            setError(
              err instanceof Error
                ? err.message
                : tRef.current('managed.githubPrs.credential.loadFailed'),
            );
          }
        },
      );
    return () => request.abort();
  }, [client, workspaceId, retry]);

  async function update(clear: boolean) {
    const signal = controller.current?.signal;
    const value = clear ? '' : token.current?.value.trim();
    if (!status || saving || (!clear && !value)) return;
    if (token.current) token.current.value = '';
    setHasToken(false);
    setSaving(true);
    setError(undefined);
    try {
      const next = await client.setWorkspaceGitHubCredential(
        clear
          ? { workspaceId, clear: true }
          : {
              workspaceId,
              token: value,
              ...(host.trim() ? { host: host.trim() } : {}),
            },
        signal,
      );
      if (signal?.aborted) return;
      setStatus(next);
      setHost(next.host ?? '');
      setShowForm(!next.configured);
      onChanged?.();
    } catch (err) {
      if (signal?.aborted) return;
      if (err instanceof Error && (!value || !err.message.includes(value))) {
        setError(err.message);
      } else if (clear) {
        setError(tRef.current('managed.githubPrs.credential.clearFailed'));
      } else {
        setError(tRef.current('managed.githubPrs.credential.saveFailed'));
      }
    } finally {
      if (!signal?.aborted) setSaving(false);
    }
  }

  const saved = status?.source === 'workspace';
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs">
        <div className="flex min-w-0 items-center gap-2 text-muted-foreground">
          <KeyRoundIcon className="size-3.5 shrink-0" aria-hidden="true" />
          {(!error || status) && (
            <span role="status" className="break-all">
              {sourceLabel(status, t, zh)}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {error && !status && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setRetry((n) => n + 1)}
            >
              {t('managed.githubPrs.credential.retry')}
            </Button>
          )}
          {saved && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={saving}
              onClick={() => void update(true)}
            >
              {t('managed.githubPrs.credential.clear')}
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={saving || !status}
            aria-expanded={showForm}
            onClick={() => {
              setHasToken(false);
              setShowForm(!showForm);
            }}
          >
            {showForm
              ? t('managed.githubPrs.credential.hide')
              : saved
                ? t('managed.githubPrs.credential.update')
                : t('managed.githubPrs.credential.configure')}
          </Button>
        </div>
      </div>
      {error && (
        <p className="break-words text-destructive" role="alert">
          {error}
        </p>
      )}
      {showForm && (
        <form
          className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-background p-3 text-xs"
          onSubmit={(event) => {
            event.preventDefault();
            void update(false);
          }}
        >
          <Input
            ref={tokenRef}
            type="password"
            autoComplete="new-password"
            disabled={saving}
            onChange={(event) =>
              setHasToken(Boolean(event.target.value.trim()))
            }
            placeholder={t('managed.githubPrs.credential.tokenPlaceholder')}
            aria-label={t('managed.githubPrs.credential.tokenAria')}
            className="flex-auto basis-80"
          />
          <Input
            type="text"
            value={host}
            disabled={saving}
            onChange={(event) => setHost(event.target.value)}
            placeholder={t('managed.githubPrs.credential.hostPlaceholder')}
            aria-label={t('managed.githubPrs.credential.hostAria')}
            className="flex-auto basis-64"
          />
          <Button
            type="submit"
            size="sm"
            disabled={saving || !hasToken || !status}
          >
            {saving
              ? t('managed.githubPrs.credential.saving')
              : t('managed.githubPrs.credential.save')}
          </Button>
        </form>
      )}
    </>
  );
}
