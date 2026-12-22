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
  const [preview, setPreview] = useState<DaemonInboxAgentPreview>();
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const item = detail?.case;
  const proposal = item?.decision;
  const refs =
    item?.eventRefs ??
    events?.map(({ id, version }) => ({ id, version })) ??
    [];

  useEffect(() => {
    if (panel.current) panel.current.scrollTop = 0;
  }, [editing, item?.id, notice]);

  const load = useCallback(
    async (
      signal: AbortSignal,
      state: Filter,
      id?: string,
      discover = false,
    ) => {
      setDetail(undefined);
      setSession('');
      setPreview(undefined);
      setPage(undefined);
      setStatus(undefined);
      const snapshot = await client.getInboxAgentSettings(signal);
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
      if (id) {
        const next = await client.getInboxCase(id, signal);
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
    reloadOnError = false,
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
      if (signal.aborted) return;
      const conflict =
        typeof error === 'object' &&
        error !== null &&
        'status' in error &&
        error.status === 409;
      setNotice(conflict ? 'conflict' : 'failed');
      if (reloadOnError || conflict) {
        setView(undefined);
        try {
          await load(signal, filter, item?.id);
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
      setView(saved);
      setEditing(false);
      setNotice('saved');
      await load(signal, filter);
    });
  }
  function decide(choice: DaemonInboxCaseChoice['choice']) {
    if (!item || !proposal) return;
    const base = { revision: item.revision, decisionId: proposal.id };
    void run(async (signal) => {
      await client.decideInboxCase(
        item.id,
        choice === 'redirect'
          ? { ...base, choice, sessionId: session.trim() }
          : { ...base, choice },
        signal,
      );
      if (!signal.aborted) await load(signal, filter, item.id);
    }, true);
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
      {open && (
        <div
          ref={panel}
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
                disabled={busy}
                onClick={() => save({ ...view.settings, mode: 'off' })}
              >
                {label('pause')}
              </Button>
            )}
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() =>
                void run((signal) => load(signal, filter, item?.id))
              }
            >
              {t('eventInbox.refresh')}
            </Button>
          </div>
          {status?.lastError && <p role="alert">{status.lastError}</p>}
          {notice && <p role="status">{label(notice)}</p>}
          {busy && <p role="status">{t('common.loading')}</p>}
          {editing && view ? (
            <>
              <p className="text-xs text-muted-foreground">
                {label('evidence')}:{' '}
                {refs.length
                  ? refs.map((r) => `${r.id} @ ${r.version}`).join(', ')
                  : label('select')}
              </p>
              <InboxSchedulerSettings
                view={view}
                busy={busy}
                onSave={save}
                canPreview={refs.length > 0}
                onEdit={() => setPreview(undefined)}
                onPreview={(settings) =>
                  void run(async (signal) => {
                    const result = await client.previewInboxAgent(
                      { settings, eventRefs: refs },
                      signal,
                    );
                    if (!signal.aborted) setPreview(result);
                  })
                }
              />
              {preview && (
                <div role="status">
                  {preview.matches.length
                    ? preview.matches.map((match, i) => (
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
                      {item.state === 'awaiting_user' && (
                        <div className={row}>
                          {(
                            ['accept', 'reject', 'defer', 'cancel'] as const
                          ).map((choice) => (
                            <Button
                              key={choice}
                              size="sm"
                              variant={
                                choice === 'accept' ? 'default' : 'outline'
                              }
                              disabled={busy}
                              onClick={() => decide(choice)}
                            >
                              {label(choice)}
                            </Button>
                          ))}
                          <Input
                            className="h-8 min-w-0 flex-1 basis-36"
                            value={session}
                            disabled={busy}
                            aria-label={label('session')}
                            placeholder={label('session')}
                            onChange={(e) => setSession(e.target.value)}
                          />
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={busy || !session.trim()}
                            onClick={() => decide('redirect')}
                          >
                            {label('redirect')}
                          </Button>
                        </div>
                      )}
                    </>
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
