/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { FolderClosedIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { isDesktopShell } from '../../utils/externalOpen';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Spinner } from '../ui/spinner';

interface ConversationsDirState {
  configuredDir: string | null;
  effectiveDir: string | null;
}

type TauriInvoke = (
  command: string,
  args?: Record<string, unknown>,
) => Promise<unknown>;

function desktopInvoke(): TauriInvoke {
  const core = (window as { __TAURI__?: { core?: { invoke?: TauriInvoke } } })
    .__TAURI__?.core;
  if (typeof core?.invoke !== 'function') {
    throw new Error('The desktop bridge is unavailable.');
  }
  return core.invoke;
}

/**
 * Desktop-only Settings section for the Conversations working-directory root
 * (#19428). The shell owns the persisted choice and forwards it to the daemon
 * as --conversations-dir; changing it restarts the runtime because the daemon
 * pins the root for its lifetime (#15298). Existing conversations are never
 * moved or deleted — only new sessions use the new root.
 */
export function DesktopConversationsSection() {
  const { t } = useI18n();
  const [state, setState] = useState<ConversationsDirState | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // One gate for both mutations: a second click while a restart is in flight
  // would race two runtime restarts against each other.
  const mutatingRef = useRef(false);
  // A slow initial read must not overwrite a newer post-mutation snapshot.
  const stateRequestRef = useRef(0);

  useEffect(() => {
    if (!isDesktopShell()) return undefined;
    const request = ++stateRequestRef.current;
    desktopInvoke()('conversations_dir_state')
      .then((result) => {
        if (request !== stateRequestRef.current) return;
        const value = result as ConversationsDirState;
        setState({
          configuredDir: value.configuredDir ?? null,
          effectiveDir: value.effectiveDir ?? null,
        });
      })
      .catch(() => {
        if (request === stateRequestRef.current) setLoadFailed(true);
      });
    return undefined;
  }, []);

  const mutate = useCallback(
    async (command: 'choose_conversations_dir' | 'reset_conversations_dir') => {
      if (mutatingRef.current) return;
      mutatingRef.current = true;
      setBusy(true);
      setNotice(null);
      try {
        const invoke = desktopInvoke();
        const picked = await invoke(command);
        if (command === 'choose_conversations_dir' && picked == null) {
          // The picker was dismissed or the selection is unchanged; nothing
          // changed, so no restart notice.
          return;
        }
        // The choice is persisted and the restart started before the mutation
        // returns, so reflect the saved choice now; the follow-up read is
        // best-effort because the restart can make it fail.
        setState({
          configuredDir:
            command === 'choose_conversations_dir' ? String(picked) : null,
          effectiveDir: null,
        });
        setNotice(t('desktopConversations.restarting'));
        const request = ++stateRequestRef.current;
        try {
          const next = (await invoke(
            'conversations_dir_state',
          )) as ConversationsDirState;
          if (request !== stateRequestRef.current) return;
          setState({
            configuredDir: next.configuredDir ?? null,
            effectiveDir: next.effectiveDir ?? null,
          });
        } catch {
          // The saved choice is already shown; a failed read during the
          // restart must not be reported as a failed change.
        }
      } catch (error) {
        setNotice(
          `${t('desktopConversations.changeFailed')}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      } finally {
        mutatingRef.current = false;
        setBusy(false);
      }
    },
    [t],
  );

  if (!isDesktopShell()) return null;

  const displayedDir = state?.configuredDir ?? state?.effectiveDir;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold">
          {t('desktopConversations.title')}
        </h3>
        <Badge variant="outline">{t('settings.scope.desktop')}</Badge>
      </div>
      <p className="text-xs text-muted-foreground">
        {t('desktopConversations.description')}
      </p>
      <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
        {t('desktopConversations.warning')}
      </p>
      {loadFailed ? (
        <p role="alert" className="px-3 py-2 text-sm text-destructive">
          {t('desktopConversations.loadFailed')}
        </p>
      ) : state === null ? (
        <div className="flex items-center gap-2 px-3 py-2 text-sm text-muted-foreground">
          <Spinner />
          {t('desktopConversations.loading')}
        </div>
      ) : (
        <div className="flex items-center gap-2 rounded-md border border-border px-3 py-2 text-sm">
          <FolderClosedIcon
            className="size-4 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
          <span
            className="min-w-0 flex-1 truncate"
            title={displayedDir ?? undefined}
          >
            {displayedDir ?? t('desktopConversations.daemonDefault')}
          </span>
          {!state.configuredDir && (
            <Badge variant="secondary">
              {t('desktopConversations.default')}
            </Badge>
          )}
        </div>
      )}
      <div className="flex items-center justify-between gap-4">
        {notice ? (
          <p role="status" className="min-w-0 text-xs text-muted-foreground">
            {notice}
          </p>
        ) : (
          <span />
        )}
        <div className="flex shrink-0 items-center gap-2">
          {state?.configuredDir && (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy || loadFailed}
              onClick={() => void mutate('reset_conversations_dir')}
            >
              {t('desktopConversations.reset')}
            </Button>
          )}
          <Button
            size="sm"
            variant="outline"
            disabled={busy || loadFailed || state === null}
            onClick={() => void mutate('choose_conversations_dir')}
          >
            {busy ? <Spinner /> : <FolderClosedIcon />}
            {t('desktopConversations.choose')}
          </Button>
        </div>
      </div>
    </div>
  );
}
