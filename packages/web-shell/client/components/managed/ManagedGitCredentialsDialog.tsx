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
  const zh = language === 'zh-CN' || language === 'zh-TW';
  return (
    <DialogShell
      title={zh ? 'Git HTTPS 凭据' : 'Git HTTPS credentials'}
      onClose={onClose}
    >
      <div className="flex flex-col gap-3">
        <p className="text-sm text-muted-foreground">
          {zh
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

function sourceLabel(status: CredentialStatus | null, zh: boolean): string {
  if (!status) return zh ? '检查凭据状态…' : 'Checking credentials…';
  const host = status.host ? ` (${status.host})` : '';
  switch (status.source) {
    case 'workspace':
      return zh
        ? `工作区 GitHub Token${host}`
        : `Workspace GitHub token${host}`;
    case 'channel':
      return zh
        ? `回退：GitHub Channel Token${host}`
        : `Fallback: GitHub Channel token${host}`;
    case 'local_gh':
      return zh ? '回退：本机 gh 登录态' : 'Fallback: Host gh CLI login';
    default:
      return zh ? '未配置 GitHub Token' : 'No GitHub token configured';
  }
}

export function ManagedGitCredentialControls({
  client,
  workspaceId,
  onChanged,
}: CredentialProps & { onChanged?: () => void }) {
  const { language } = useI18n();
  const zh = language === 'zh-CN' || language === 'zh-TW';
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
                : 'Failed to load GitHub credentials',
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
        setError(
          zh ? '清除 GitHub Token 失败' : 'Failed to clear GitHub token',
        );
      } else {
        setError(zh ? '保存 GitHub Token 失败' : 'Failed to save GitHub token');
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
              {sourceLabel(status, zh)}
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
              {zh ? '重试' : 'Retry'}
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
              {zh ? '清除 Token' : 'Clear token'}
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={saving || (!status && !error)}
            aria-expanded={showForm}
            onClick={() => {
              setHasToken(false);
              setShowForm(!showForm);
            }}
          >
            {showForm
              ? zh
                ? '收起'
                : 'Hide'
              : saved
                ? zh
                  ? '更新 Token'
                  : 'Update token'
                : zh
                  ? '配置 Token'
                  : 'Configure token'}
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
            placeholder="GitHub token"
            aria-label="GitHub token"
            className="flex-auto basis-80"
          />
          <Input
            type="text"
            value={host}
            disabled={saving}
            onChange={(event) => setHost(event.target.value)}
            placeholder={
              zh ? '可选主机 (默认 github.com)' : 'Optional host (github.com)'
            }
            aria-label="GitHub host"
            className="flex-auto basis-64"
          />
          <Button
            type="submit"
            size="sm"
            disabled={saving || !hasToken || !status}
          >
            {saving ? (zh ? '保存中…' : 'Saving…') : zh ? '保存' : 'Save'}
          </Button>
        </form>
      )}
    </>
  );
}
