/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import { ListChecksIcon, RefreshCwIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '../ui/dialog';
import { Input } from '../ui/input';
import type { AskUserQuestionDraft } from '../messages/AskUserQuestion';
import type {
  ManagedAgentActionResponse,
  ManagedAgentPendingAction,
  ManagedAgentProvider,
} from './managed-agent-provider';
import {
  inboxResponseState,
  subscribeEndedResponses,
} from './managed-response-guard';
import {
  fetchManagedFleetSnapshot,
  MAX_MANAGED_FLEET_SESSIONS,
  type ManagedFleetPendingItem,
  type ManagedFleetSnapshot,
} from './managed-fleet-adapter';
import { ManagedInboxResponse } from './ManagedInboxResponse';
import { ManagedFleetPendingQueue } from './ManagedFleetSection';

export function ManagedPendingInbox({
  provider,
  clientId,
  onOpenSession,
}: {
  provider: ManagedAgentProvider;
  clientId: string;
  onOpenSession: (item: ManagedFleetPendingItem) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<{
    provider: ManagedAgentProvider;
    clientId: string;
    snapshot: ManagedFleetSnapshot | 'failed';
  }>();
  const snapshot =
    result?.provider === provider && result.clientId === clientId
      ? result.snapshot
      : undefined;
  const [revision, setRevision] = useState(0);
  const [selected, setSelected] = useState<ManagedFleetPendingItem>();
  const [retryAnswers, setRetryAnswers] = useState<
    Record<
      string,
      {
        response: ManagedAgentActionResponse;
        action: ManagedAgentPendingAction;
        expiresAt: number;
      }
    >
  >({});
  const [drafts, setDrafts] = useState<
    Record<
      string,
      {
        draft: AskUserQuestionDraft;
        action: ManagedAgentPendingAction;
        expiresAt: number;
      }
    >
  >({});
  const searchRef = useRef<HTMLInputElement>(null);
  const lastDetail = useRef<ManagedFleetPendingItem | undefined>(undefined);
  const detail =
    open &&
    snapshot &&
    snapshot !== 'failed' &&
    selected &&
    snapshot.pendingQueue.includes(selected)
      ? selected
      : undefined;
  useEffect(() => {
    setRetryAnswers({});
    setDrafts({});
    lastDetail.current = undefined;
  }, [provider, clientId]);
  useEffect(
    () =>
      subscribeEndedResponses(provider, () => {
        setRetryAnswers((current) => {
          let changed = false;
          const next = { ...current };
          for (const [locator, entry] of Object.entries(current)) {
            const state = inboxResponseState(
              provider,
              clientId,
              entry.action,
              locator,
            );
            if (
              entry.expiresAt <= Date.now() ||
              (state !== 'retry' && state !== 'busy')
            ) {
              delete next[locator];
              changed = true;
            }
          }
          return changed ? next : current;
        });
        setDrafts((current) => {
          let changed = false;
          const next = { ...current };
          for (const [locator, entry] of Object.entries(current)) {
            const state = inboxResponseState(
              provider,
              clientId,
              entry.action,
              locator,
            );
            if (
              entry.expiresAt <= Date.now() ||
              (state !== 'ready' && state !== 'busy')
            ) {
              delete next[locator];
              changed = true;
            }
          }
          return changed ? next : current;
        });
      }),
    [provider, clientId],
  );
  useEffect(() => {
    const entries = Object.values(retryAnswers);
    if (entries.length === 0) return;
    const delay =
      Math.min(...entries.map((entry) => entry.expiresAt)) - Date.now();
    if (!Number.isFinite(delay)) return;
    const timer = setTimeout(
      () => {
        setRetryAnswers((current) => {
          let changed = false;
          const next: typeof current = {};
          for (const [locator, entry] of Object.entries(current)) {
            if (entry.expiresAt > Date.now()) next[locator] = entry;
            else changed = true;
          }
          // A fresh object reschedules after a clock rollback or a capped timeout.
          return changed ? next : { ...current };
        });
      },
      Math.min(2147483647, Math.max(0, delay) + 1),
    );
    return () => clearTimeout(timer);
  }, [retryAnswers]);
  useEffect(() => {
    const entries = Object.values(drafts);
    if (entries.length === 0) return;
    const delay =
      Math.min(...entries.map((entry) => entry.expiresAt)) - Date.now();
    if (!Number.isFinite(delay)) return;
    const timer = setTimeout(
      () => {
        setDrafts((current) => {
          let changed = false;
          const next: typeof current = {};
          for (const [locator, entry] of Object.entries(current)) {
            if (entry.expiresAt > Date.now()) next[locator] = entry;
            else changed = true;
          }
          return changed ? next : { ...current };
        });
      },
      Math.min(2147483647, Math.max(0, delay) + 1),
    );
    return () => clearTimeout(timer);
  }, [drafts]);
  useEffect(() => {
    if (!open) {
      lastDetail.current = undefined;
      return;
    }
    if (detail) {
      lastDetail.current = detail;
      return;
    }
    const previous = lastDetail.current;
    if (!previous) return;
    lastDetail.current = undefined;
    const row = Array.from(
      document.querySelectorAll<HTMLElement>(
        '[data-web-shell-managed-pending-item]',
      ),
    ).find(
      (element) =>
        element.dataset.webShellManagedPendingItem === previous.actionId,
    );
    const target =
      row?.querySelector<HTMLButtonElement>(
        '[data-web-shell-managed-pending-open]',
      ) ?? searchRef.current;
    target?.focus();
  }, [detail, open]);
  function setRetryAnswer(
    locator: string,
    response: ManagedAgentActionResponse | undefined,
    action?: ManagedAgentPendingAction,
  ) {
    setRetryAnswers((current) => {
      if (response === undefined || !action) {
        if (!(locator in current)) return current;
        const next = { ...current };
        delete next[locator];
        return next;
      }
      if (action.expiresAt <= Date.now()) return current;
      return {
        ...current,
        [locator]: { response, action, expiresAt: action.expiresAt },
      };
    });
  }
  function setDraft(
    locator: string,
    draft: AskUserQuestionDraft | undefined,
    action?: ManagedAgentPendingAction,
  ) {
    setDrafts((current) => {
      if (draft === undefined || !action) {
        if (!(locator in current)) return current;
        const next = { ...current };
        delete next[locator];
        return next;
      }
      if (action.expiresAt <= Date.now()) return current;
      return {
        ...current,
        [locator]: { draft, action, expiresAt: action.expiresAt },
      };
    });
  }
  function jump(item: ManagedFleetPendingItem) {
    changeOpen(false);
    onOpenSession(item);
  }
  function refresh() {
    setSelected(undefined);
    setResult(undefined);
    setRevision((value) => value + 1);
  }

  useEffect(() => {
    if (!open) return;
    setResult(undefined);
    const controller = new AbortController();
    const { signal } = controller;
    void fetchManagedFleetSnapshot(provider, {
      clientId,
      pendingOnly: true,
      signal,
    }).then(
      (result) => {
        if (!signal.aborted)
          setResult({ provider, clientId, snapshot: result });
      },
      () => {
        if (!signal.aborted)
          setResult({ provider, clientId, snapshot: 'failed' });
      },
    );
    return () => controller.abort();
  }, [open, provider, clientId, revision]);

  function changeOpen(next: boolean) {
    setSelected(undefined);
    setOpen(next);
    setResult(undefined);
    setQuery('');
  }

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger asChild>
        <Button
          variant="ghost"
          className="justify-start"
          data-web-shell-pending-inbox
        >
          <ListChecksIcon />
          <span className="truncate">{t('sessionsOverview.fleet.inbox')}</span>
        </Button>
      </DialogTrigger>
      <DialogContent
        className="grid-cols-1 sm:max-w-[min(42rem,calc(100%-2rem))]"
        onEscapeKeyDown={(event) => {
          if (event.isComposing || event.keyCode === 229) {
            event.preventDefault();
            return;
          }
          if (detail) {
            event.preventDefault();
            setSelected(undefined);
          }
        }}
      >
        <DialogHeader className="pe-6">
          <DialogTitle>{t('sessionsOverview.fleet.inbox')}</DialogTitle>
          <DialogDescription>
            {t('sessionsOverview.fleet.inboxScope', {
              count: MAX_MANAGED_FLEET_SESSIONS,
            })}
          </DialogDescription>
        </DialogHeader>
        {detail ? (
          <ManagedInboxResponse
            item={detail}
            provider={provider}
            clientId={clientId}
            retryAnswer={
              detail.inboxTarget
                ? retryAnswers[detail.inboxTarget]?.response
                : undefined
            }
            onRetryAnswer={(response, action) =>
              setRetryAnswer(detail.inboxTarget ?? '', response, action)
            }
            draft={
              detail.inboxTarget ? drafts[detail.inboxTarget]?.draft : undefined
            }
            onDraftChange={(draft, action) =>
              setDraft(detail.inboxTarget ?? '', draft, action)
            }
            onBack={() => setSelected(undefined)}
            onOpen={() => jump(detail)}
            onComplete={() => {
              if (detail.inboxTarget) {
                setRetryAnswer(detail.inboxTarget, undefined);
                setDraft(detail.inboxTarget, undefined);
              }
              refresh();
            }}
          />
        ) : (
          <>
            <div className="flex items-center gap-2">
              <Input
                ref={searchRef}
                type="search"
                aria-label={t('common.search')}
                placeholder={t('common.search')}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
              <Button
                variant="outline"
                size="icon"
                aria-label={t('common.refresh')}
                disabled={!snapshot}
                onClick={refresh}
              >
                <RefreshCwIcon />
              </Button>
            </div>
            {!snapshot ? (
              <p role="status">{t('sessionsOverview.fleet.loading')}</p>
            ) : snapshot === 'failed' ? (
              <p role="alert">{t('sessionsOverview.fleet.loadFailed')}</p>
            ) : (
              <>
                {snapshot.truncated && (
                  <p role="status">{t('sessionsOverview.fleet.inboxMore')}</p>
                )}
                {snapshot.partialWarnings.length > 0 && (
                  <p role="alert">{t('sessionsOverview.fleet.inboxPartial')}</p>
                )}
                {snapshot.pendingQueue.length === 0 &&
                  !snapshot.partialWarnings.includes('actions') && (
                    <p role="status">
                      {t('sessionsOverview.fleet.inboxEmpty')}
                    </p>
                  )}
                <ManagedFleetPendingQueue
                  items={snapshot.pendingQueue}
                  searchQuery={query}
                  statusFilter="all"
                  noMatches={<p role="status">{t('common.noResults')}</p>}
                  onOpenAction={(item) =>
                    item.inboxTarget && item.expiresAt > Date.now()
                      ? setSelected(item)
                      : jump(item)
                  }
                />
              </>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
