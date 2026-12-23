/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DaemonClient,
  DaemonInboxAgentSettings,
  DaemonInboxAgentSettingsView,
  DaemonInboxAgentStatus,
  DaemonInboxCase,
  DaemonInboxCasePage,
  DaemonInboxCaseDetail,
  DaemonInboxCaseChoice,
  DaemonInboxAgentPreview,
  DaemonInboxEvent,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { InboxSchedulerSettings } from './InboxSchedulerSettings';

const states = [
  'awaiting_user',
  'running',
  'completed',
  'pending',
  'analyzing',
  'ready',
  'dispatching',
  'verifying',
  'deferred',
  'cancelled',
] as const;
type Filter = DaemonInboxCase['state'] | '';
const row = 'flex flex-wrap items-center gap-1';

function dispatchUnconfirmed(history: DaemonInboxCaseDetail['history']) {
  for (let i = history.length - 1; i >= 0; i--) {
    const reason = history[i]?.reason;
    if (
      reason === 'not_delivered' ||
      reason === 'receipt' ||
      reason === 'bound' ||
      reason === 'late_receipt'
    )
      return false;
    if (reason === 'intent' || reason === 'receipt_unknown') return true;
  }
  return false;
}

export function InboxScheduler({
  client,
  open,
  onOpen,
  onEvents,
  events,
}: {
  client: DaemonClient;
  open: boolean;
  onOpen: (open: boolean) => void;
  onEvents: () => void;
  events?: DaemonInboxEvent[];
}) {
  const { t } = useI18n();
  const label = (key: string) => t(`eventInbox.scheduler.${key}`);
  const [view, setView] = useState<DaemonInboxAgentSettingsView>();
  const [status, setStatus] = useState<DaemonInboxAgentStatus>();
  const [page, setPage] = useState<DaemonInboxCasePage>();
  const [filter, setFilter] = useState<Filter>('awaiting_user');
  const [detail, setDetail] = useState<DaemonInboxCaseDetail>();
  const [session, setSession] = useState('');
  const [editing, setEditing] = useState(false);
  const [preview, setPreview] = useState<{
    key: string;
    value: DaemonInboxAgentPreview;
  }>();
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const item = detail?.case;
  const proposal = item?.decision;
  const refs = item
    ? item.eventRefs.map((ref) => ({ ...ref, workspaceId: item.workspaceId }))
    : (events?.map(({ id, version, workspaceId }) => ({
        id,
        version,
        workspaceId,
      })) ?? []);
  const refKey = refs
    .map(
      ({ id, version, workspaceId }) => `${workspaceId ?? ''}/${id}@${version}`,
    )
    .join('\n');
  const refKeyRef = useRef(refKey);
  refKeyRef.current = refKey;
  const lastRefKey = useRef(refKey);
  const visiblePreview = preview?.key === refKey ? preview.value : undefined;
  const proposed =
    !!item &&
    !!proposal &&
    item.state === 'awaiting_user' &&
    proposal.caseRevision === item.revision;
  const canAccept =
    proposed &&
    proposal?.action !== 'escalate_human' &&
    proposal?.settingsRevision === view?.revision;
  const canRedirect =
    !!proposal &&
    (item?.state === 'awaiting_user' || item?.state === 'deferred');
  const lastReason = detail?.history.at(-1)?.reason;
  const manualNotice =
    !proposal &&
    (lastReason === 'human_review' ||
      lastReason === 'pr_ready_to_merge' ||
      lastReason === 'pr_merged_cleanup');
  const canRetry =
    !!item &&
    !manualNotice &&
    (item.state === 'awaiting_user' ||
      item.state === 'deferred' ||
      item.state === 'ready');
  const canCancel =
    !!item && item.state !== 'completed' && item.state !== 'cancelled';
  const unconfirmed = detail ? dispatchUnconfirmed(detail.history) : false;
  const showDecisions = item?.state === 'awaiting_user' && !!proposal;
  const canAct = showDecisions || canRedirect || canRetry || canCancel;

  useEffect(() => {
    if (panel.current) panel.current.scrollTop = 0;
  }, [editing, item?.id, notice]);

  useEffect(() => {
    if (lastRefKey.current === refKey) return;
    lastRefKey.current = refKey;
    setPreview(undefined);
    setNotice((current) =>
      current === 'staleManual' || current === 'staleEvents' ? '' : current,
    );
  }, [refKey]);

  const load = useCallback(
    async (
      signal: AbortSignal,
      state: Filter,
      selected?: Pick<DaemonInboxCase, 'id' | 'workspaceId'>,
      discover = false,
      initial?: DaemonInboxAgentSettingsView,
    ) => {
      setDetail(undefined);
      setSession('');
      setPreview(undefined);
      setPage(undefined);
      setStatus(undefined);
      const snapshot = initial ?? (await client.getInboxAgentSettings(signal));
      if (signal.aborted) return;
      setView(snapshot);
      if (discover) onOpen(true);
      const [stats, cases] = await Promise.all([
        client.getInboxAgentStatus(signal),
        client.listInboxCases({ state: state || undefined }, signal),
      ]);
      if (signal.aborted) return;
      setStatus(stats);
      setPage(cases);
      if (
        selected &&
        snapshot.settings.workspaceIds.includes(selected.workspaceId)
      ) {
        const next = await client.getInboxCase(selected.id, signal);
        if (!signal.aborted) setDetail(next);
      }
    },
    [client, onOpen],
  );

  useEffect(() => {
    setView(undefined);
    setNotice('');
    setFilter('awaiting_user');
    setEditing(false);
    onOpen(false);
    if (!client.getInboxAgentSettings) return;
    controller.current = new AbortController();
    const { signal } = controller.current;
    setBusy(true);
    void load(signal, 'awaiting_user', undefined, true)
      .catch((error) => {
        if (!signal.aborted && error?.status !== 404) setNotice('failed');
      })
      .finally(() => {
        if (!signal.aborted) setBusy(false);
      });
    return () => controller.current?.abort();
  }, [client, load, onOpen]);

  async function run(
    operation: (signal: AbortSignal) => Promise<void>,
    {
      reloadOnError = false,
      reloadOnConflict = true,
      conflictNotice = 'conflict',
      isCurrent,
    }: {
      reloadOnError?: boolean;
      reloadOnConflict?: boolean;
      conflictNotice?: string;
      isCurrent?: () => boolean;
    } = {},
  ) {
    if (busy) return;
    const request = new AbortController();
    controller.current = request;
    const { signal } = request;
    setBusy(true);
    setNotice('');
    setPreview(undefined);
    try {
      await operation(signal);
    } catch (error) {
      if (signal.aborted || (isCurrent && !isCurrent())) return;
      const conflict =
        typeof error === 'object' &&
        error !== null &&
        'status' in error &&
        error.status === 409;
      setNotice(
        conflict ? (reloadOnConflict ? 'conflict' : conflictNotice) : 'failed',
      );
      if (reloadOnError || (conflict && reloadOnConflict)) {
        setView(undefined);
        try {
          await load(signal, filter, item);
        } catch {
          if (!signal.aborted) setNotice('failed');
        }
      }
      return;
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }

  function save(settings: DaemonInboxAgentSettings) {
    if (!view) return;
    void run(async (signal) => {
      const saved = await client.updateInboxAgentSettings(
        { revision: view.revision, settings },
        signal,
      );
      if (signal.aborted) return;
      setEditing(false);
      setNotice('saved');
      await load(signal, filter, item, false, saved);
    });
  }
  function decide(choice: DaemonInboxCaseChoice['choice']) {
    if (!item) return;
    const selected = item;
    const { id, revision } = selected;
    const submit = (request: DaemonInboxCaseChoice) => {
      void run(
        async (signal) => {
          await client.decideInboxCase(id, request, signal);
          if (!signal.aborted) await load(signal, filter, selected);
        },
        { reloadOnError: true },
      );
    };
    if (choice === 'redirect') {
      if (!proposal) return;
      submit({
        revision,
        decisionId: proposal.id,
        choice,
        sessionId: session.trim(),
      });
      return;
    }
    if (choice === 'cancel' || choice === 'retry') {
      submit(
        proposal
          ? { revision, choice, decisionId: proposal.id }
          : { revision, choice },
      );
      return;
    }
    if (proposal) submit({ revision, choice, decisionId: proposal.id });
  }
  if (!open && !view && !notice) return null;
  return (
    <>
      <div className={row}>
        <Button
          size="sm"
          variant={open && !editing ? 'secondary' : 'ghost'}
          disabled={busy}
          onClick={() => {
            onOpen(true);
            setPreview(undefined);
            setEditing(false);
          }}
        >
          {label('cases')}
        </Button>
        <Button
          size="sm"
          variant={open && editing ? 'secondary' : 'ghost'}
          disabled={!view || busy}
          onClick={() => {
            onOpen(true);
            setEditing(true);
          }}
        >
          {label('settings')}
        </Button>
        <Button
          size="sm"
          variant={open ? 'ghost' : 'secondary'}
          disabled={busy}
          onClick={() => {
            setPreview(undefined);
            onOpen(false);
          }}
        >
          {label('manual')}
        </Button>
        <Button size="sm" variant="ghost" onClick={onEvents}>
          {label('events')}
        </Button>
      </div>
      {(open || view) && (
        <div
          ref={panel}
          hidden={!open}
          className="min-h-0 flex-1 space-y-2 overflow-y-auto [overflow-wrap:anywhere]"
        >
          <div className={`${row} text-xs text-muted-foreground`}>
            {status && (
              <span>
                {t(`eventInbox.schedulerSettings.${status.mode}`)} ·{' '}
                {label('queued')} {status.queued} · {label('running')}{' '}
                {status.running} · {label('calls')} {status.callsLastHour} ·{' '}
                {label('created')} {status.createdLastDay}
              </span>
            )}
            {view && view.settings.mode !== 'off' && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy || editing}
                onClick={() => save({ ...view.settings, mode: 'off' })}
              >
                {label('pause')}
              </Button>
            )}
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => void run((signal) => load(signal, filter, item))}
            >
              {t('eventInbox.refresh')}
            </Button>
          </div>
          {status?.lastError && <p role="alert">{status.lastError}</p>}
          {notice && <p role="status">{label(notice)}</p>}
          {busy && <p role="status">{t('common.loading')}</p>}
          {editing && view ? (
            <>
              <InboxSchedulerSettings
                view={view}
                busy={busy}
                refs={refs}
                onSave={save}
                onEdit={() => setPreview(undefined)}
                onPreview={(settings, eventRefs) => {
                  const key = refKey;
                  const isCurrent = () => key === refKeyRef.current;
                  void run(
                    async (signal) => {
                      const result = await client.previewInboxAgent(
                        { settings, eventRefs },
                        signal,
                      );
                      if (!signal.aborted && isCurrent())
                        setPreview({ key, value: result });
                    },
                    {
                      reloadOnConflict: false,
                      conflictNotice: item ? 'staleEvents' : 'staleManual',
                      isCurrent,
                    },
                  );
                }}
              />
              {visiblePreview && (
                <div role="status">
                  {visiblePreview.matches.length
                    ? visiblePreview.matches.map((match, i) => (
                        <p key={i}>
                          {match.eventId} ·{' '}
                          {t(`eventInbox.schedulerSettings.${match.mode}`)} ·{' '}
                          {match.policyIds.join(', ')}
                        </p>
                      ))
                    : label('empty')}
                </div>
              )}
            </>
          ) : (
            <>
              <select
                aria-label={label('cases')}
                className="h-8 max-w-full rounded-md border bg-background px-2"
                value={filter}
                disabled={busy}
                onChange={(e) => {
                  const state = e.target.value as Filter;
                  setFilter(state);
                  void run((signal) => load(signal, state));
                }}
              >
                {states.map((state) => (
                  <option key={state} value={state}>
                    {label(state)}
                  </option>
                ))}
                <option value="">{t('eventInbox.filter.all')}</option>
              </select>
              {item && detail && (
                <article className="space-y-2 rounded-md border p-2">
                  <strong>
                    {item.title} · {label(item.state)}
                  </strong>
                  <p>
                    {item.workspaceId} · {item.sessionId} ·{' '}
                    {item.policyIds.join(', ')}
                  </p>
                  <p>{item.summary}</p>
                  <p className="text-xs text-muted-foreground">
                    {label('evidence')}:{' '}
                    {refs.map((r) => `${r.id} @ ${r.version}`).join(', ')}
                  </p>
                  {proposal && (
                    <>
                      <p>
                        <strong>{proposal.action}</strong> {proposal.playbookId}{' '}
                        {proposal.targetSessionId}
                      </p>
                      <p>
                        {proposal.reason} → {proposal.expectedOutcome}
                      </p>
                    </>
                  )}
                  {canAct && (
                    <div className={row}>
                      {showDecisions && (
                        <>
                          <Button
                            size="sm"
                            disabled={busy || !canAccept}
                            onClick={() => decide('accept')}
                          >
                            {label('accept')}
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={busy || !proposed}
                            onClick={() => decide('reject')}
                          >
                            {label('reject')}
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={busy || !proposed}
                            onClick={() => decide('defer')}
                          >
                            {label('defer')}
                          </Button>
                        </>
                      )}
                      {canRedirect && (
                        <>
                          <Input
                            className="h-8 min-w-0 flex-1 basis-36"
                            value={session}
                            disabled={busy || unconfirmed}
                            aria-label={label('session')}
                            placeholder={label('session')}
                            onChange={(e) => setSession(e.target.value)}
                          />
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={busy || unconfirmed || !session.trim()}
                            onClick={() => decide('redirect')}
                          >
                            {label('redirect')}
                          </Button>
                        </>
                      )}
                      {canRetry && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy || unconfirmed}
                          onClick={() => decide('retry')}
                        >
                          {label('retry')}
                        </Button>
                      )}
                      {canCancel && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() => decide('cancel')}
                        >
                          {label('cancel')}
                        </Button>
                      )}
                    </div>
                  )}
                  {unconfirmed && canAct && (
                    <p role="status" className="text-xs text-destructive">
                      {label('unconfirmed')}
                    </p>
                  )}
                  <details open>
                    <summary>{label('history')}</summary>
                    {detail.history.map((entry, i) => (
                      <p className="text-xs" key={i}>
                        {new Date(entry.at).toLocaleString()} ·{' '}
                        {label(entry.state)} · {entry.reason} {entry.decisionId}
                      </p>
                    ))}
                  </details>
                </article>
              )}
              {page?.items.length === 0 && <p>{label('empty')}</p>}
              {page?.items.map((entry) => (
                <button
                  type="button"
                  className="block w-full rounded-md border p-2 text-start hover:bg-muted"
                  key={entry.id}
                  disabled={busy}
                  onClick={() =>
                    void run(async (signal) => {
                      setSession('');
                      setDetail(undefined);
                      const selected = await client.getInboxCase(
                        entry.id,
                        signal,
                      );
                      if (!signal.aborted) setDetail(selected);
                    })
                  }
                >
                  <strong>{entry.title}</strong> · {label(entry.state)} ·{' '}
                  {entry.workspaceId}
                  <p className="line-clamp-2 text-xs text-muted-foreground">
                    {entry.summary}
                  </p>
                </button>
              ))}
              {page?.nextCursor && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() =>
                    void run(async (signal) => {
                      const next = await client.listInboxCases(
                        { state: filter || undefined, cursor: page.nextCursor },
                        signal,
                      );
                      if (!signal.aborted)
                        setPage({
                          ...next,
                          items: [...page.items, ...next.items],
                        });
                    })
                  }
                >
                  {label('more')}
                </Button>
              )}
            </>
          )}
        </div>
      )}
    </>
  );
}
