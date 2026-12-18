/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  DaemonSessionPrInfo,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  useSession,
  useWorkspace,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import {
  findWatchForPr,
  normalizePrUrlKey,
  parseAutofixPrInput,
} from '../../utils/autofixPrWatches';
import {
  isAutofixWatchStateReady,
  useAutofixPrOptional,
} from '../autofixPr/AutofixPrContext';
import { SessionPrHeaderStatusView } from '../SessionPrHeaderStatus';
import {
  openableSessionPrs,
  orderSessionPrsForDisplay,
} from '../SessionPrBadge';
import type { SessionCard } from '../overview/overview-model';
import { createSessionPrWorkspaceBindings } from '../sidebar/session-pr-actions';
import { statusLifetime } from '../status-actions/actions';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '../ui/alert-dialog';
import { Button } from '../ui/button';
import { formatPrSignalLabel } from './event-inbox-presentation';
import type { EventInboxItem } from './event-inbox-types';

const noop = () => {};

export interface InboxPrProps {
  prOwner?: DaemonSessionSummary;
  onPrChange: (cwd: string) => void;
}

export function inboxPrTarget(card: SessionCard, owner?: DaemonSessionSummary) {
  const summary = card.prSummary;
  const prs = openableSessionPrs(card.prs ?? []);
  const pr = summary
    ? prs.find((p) => p.url === summary.prUrl && p.number === summary.prNumber)
    : orderSessionPrsForDisplay(prs)[0];
  if (!pr) return;
  const parsed = parseAutofixPrInput(pr.url);
  const matches = owner?.prs?.filter((p) => p.number === pr.number);
  // Daemon routes take only a number within a session, not a repository.
  const owned = Boolean(
    owner &&
      owner.sessionId === card.sessionId &&
      owner.workspaceCwd === card.workspaceCwd &&
      card.workspaceCwd &&
      card.sourceType !== 'standalone' &&
      !owner.isArchived &&
      !owner.prsUnreadable &&
      !owner.worktree?.worktreeRemoved &&
      matches?.length === 1 &&
      matches[0]?.url === pr.url &&
      matches[0].state === pr.state &&
      matches[0].role === pr.role &&
      matches[0].source === pr.source &&
      matches[0].activity?.observedAt === pr.activity?.observedAt &&
      matches[0].activity?.headSha === pr.activity?.headSha &&
      parsed?.kind === 'url' &&
      parsed.number === pr.number &&
      parsed.url === pr.url,
  );
  return { pr, owned };
}

export function inboxPrFresh(
  pr: DaemonSessionPrInfo,
  now: number,
  threads: boolean,
) {
  const observed = Date.parse(pr.activity?.observedAt ?? '');
  const comments = Date.parse(pr.activity?.commentsObservedAt ?? '');
  return (
    pr.state === 'open' &&
    !!pr.activity?.headSha?.trim() &&
    observed <= now &&
    now < observed + statusLifetime &&
    (!threads || (comments >= observed && comments <= now))
  );
}

export function EventInboxPrActions({
  card,
  item,
  narrow,
  prOwner,
  onPrChange,
}: InboxPrProps & {
  card: SessionCard;
  item: EventInboxItem;
  narrow: boolean;
}) {
  const { t } = useI18n();
  const { connection, actions, promptStatus } = useSession();
  const workspace = useWorkspace();
  const watch = useAutofixPrOptional();
  const target = inboxPrTarget(card, prOwner);
  const pr = target?.pr;
  const [pending, setPending] = useState(false);
  const sending = useRef(false);
  const [error, setError] = useState<string>();
  const [, setNow] = useState(0);
  const observedAt = pr?.activity?.observedAt;
  useEffect(() => {
    const delay = Date.parse(observedAt ?? '') + statusLifetime - Date.now();
    if (!(delay > 0 && delay <= statusLifetime)) return;
    const timer = window.setTimeout(() => setNow(Date.now()), delay + 1);
    return () => window.clearTimeout(timer);
  }, [observedAt]);
  const caps = connection.capabilities ?? workspace.capabilities;
  const workspaces = caps?.workspaces ?? workspace.capabilities?.workspaces;
  const primaryWorkspaceCwd =
    workspaces?.find((w) => w.primary)?.cwd ??
    workspace.capabilities?.workspaceCwd ??
    caps?.workspaceCwd;
  const canBind = Boolean(
    target?.owned &&
      connection.status === 'connected' &&
      connection.sessionId === card.sessionId &&
      connection.sessionContext?.kind !== 'standalone' &&
      !connection.sessionArchived,
  );
  const bindings = useMemo(
    () =>
      canBind && target?.owned
        ? createSessionPrWorkspaceBindings({
            sessionId: card.sessionId,
            sessionWorkspaceCwd: card.workspaceCwd,
            workspaces,
            primaryWorkspaceCwd,
            features: caps?.features,
            client: workspace.client,
            refreshWorkspace: onPrChange,
          })
        : undefined,
    [
      canBind,
      target?.owned,
      card.sessionId,
      card.workspaceCwd,
      workspaces,
      primaryWorkspaceCwd,
      caps?.features,
      workspace.client,
      onPrChange,
    ],
  );
  const session = useMemo(
    () =>
      pr
        ? {
            ...prOwner,
            sessionId: card.sessionId,
            workspaceCwd: card.workspaceCwd,
            prs: [pr],
          }
        : undefined,
    [prOwner, card.sessionId, card.workspaceCwd, pr],
  );
  const summary = card.prSummary;
  const available = Boolean(
    target?.owned &&
      bindings &&
      bindings.scope.kind !== 'unknown' &&
      bindings.scope.kind !== 'untrusted' &&
      connection.status === 'connected' &&
      connection.sessionId === card.sessionId &&
      (connection.workspaceCwd ??
        (bindings.scope.kind === 'primary'
          ? bindings.scope.cwd
          : undefined)) === card.workspaceCwd &&
      connection.sessionContext?.kind !== 'standalone' &&
      !connection.sessionArchived,
  );
  const refresh = bindings?.onRefreshPr;
  const refreshPr = useMemo(
    () =>
      available && refresh && pr
        ? async () => {
            const updated = await refresh(pr);
            if (updated.url !== pr.url || updated.number !== pr.number)
              throw new Error(t('sidebar.sessionPrRefreshFailed'));
            return updated;
          }
        : undefined,
    [available, refresh, pr, t],
  );
  if (!target || !pr || !session) return null;
  const fresh = () =>
    inboxPrFresh(pr, Date.now(), summary?.kind === 'unresolvedThreads');
  const writable =
    available &&
    fresh() &&
    !pending &&
    promptStatus === 'idle' &&
    !connection.backgroundTurn &&
    card.status === 'idle' &&
    !card.hasActivePrompt &&
    !card.hasRunningBackgroundTasks &&
    !card.pendingPromptCount &&
    pr.role !== 'review' &&
    pr.role !== 'verify' &&
    pr.source !== 'review';
  const key = normalizePrUrlKey(pr.url);
  const unwatched =
    !watch ||
    (key &&
      isAutofixWatchStateReady(watch, card.workspaceCwd) &&
      !findWatchForPr(watch.watchIndex, pr.url) &&
      !watch.fleet?.pendingPrKeys.has(key) &&
      !watch.fleet?.admittedPrKeys.has(key) &&
      !watch.fleet?.queuedPrKeys.has(key));
  const prompt =
    writable &&
    unwatched &&
    item.kind === 'pr_attention' &&
    summary?.needsAction
      ? t('eventInbox.fixPrompt', {
          pr: pr.url,
          name: formatPrSignalLabel(summary.kind, t, summary.count),
        })
      : undefined;
  const send = async () => {
    if (!prompt || sending.current || !fresh()) return;
    sending.current = true;
    setPending(true);
    setError(undefined);
    try {
      await actions.sendPrompt(prompt);
    } catch (e) {
      setError(
        t('eventInbox.side.actionFailed', {
          error: e instanceof Error ? e.message : String(e),
        }),
      );
    } finally {
      sending.current = false;
      setPending(false);
    }
  };
  return (
    <>
      <SessionPrHeaderStatusView
        key={`${pr.url}:${pr.activity?.headSha}`}
        session={session}
        label={card.label}
        compact={narrow}
        readOnly={!writable}
        onOpen={noop}
        onRefreshPr={refreshPr}
        prActions={writable && bindings ? bindings.prActions : undefined}
      />
      {prompt && (
        <AlertDialog key={`fix:${pr.url}:${pr.activity?.headSha}`}>
          <AlertDialogTrigger asChild>
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="event-inbox-pr-fix"
            >
              {t('eventInbox.fix')}
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogTitle>
              {card.label} · #{pr.number}
            </AlertDialogTitle>
            <AlertDialogDescription className="[overflow-wrap:anywhere]">
              {prompt}
            </AlertDialogDescription>
            <AlertDialogFooter>
              <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
              <AlertDialogAction
                data-testid="event-inbox-pr-send"
                onClick={() => void send()}
              >
                {t('editor.send')}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
      {error && <span role="alert">{error}</span>}
    </>
  );
}
