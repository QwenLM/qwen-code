/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import { useI18n } from '../../i18n';
import { useWebShellNavigation } from '../../navigation';
import { buildNavigationUrl } from '../../utils/navigationUrl';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { formatManagedBytes } from './managed-local-ops-diagnostics';

type Resource = {
  id: string;
  workspaceId: string;
  workspaceName: string;
  sessions: Array<{ id: string; title: string }>;
  state: 'idle' | 'busy' | 'unknown' | 'retired';
  lastActiveAt?: string;
  rssBytes?: number;
  pid?: number;
  external?: boolean;
  canReleaseExternal?: boolean;
};

type Props = {
  request: (path: string, init?: RequestInit) => Promise<Response>;
};

const path = '/managed/local/resources';
const pageSize = 20;
const row = 'flex flex-wrap items-center gap-2';
const action =
  'h-auto min-h-9 max-w-full whitespace-normal py-1 [@media(pointer:coarse)]:min-h-11';

function sessionHref(id: string, basePath?: string) {
  const url = buildNavigationUrl(
    new URL(window.location.href),
    { page: 'chat' },
    basePath ?? window.location.pathname,
  );
  url.hash = '';
  url.searchParams.delete('token');
  url.searchParams.set('managed', '1');
  url.searchParams.set('managedSession', id);
  return url.href;
}

function isResource(item: Resource): boolean {
  return (
    typeof item?.id === 'string' &&
    !!item.id.trim() &&
    typeof item.workspaceId === 'string' &&
    !!item.workspaceId.trim() &&
    typeof item.workspaceName === 'string' &&
    ['idle', 'busy', 'unknown', 'retired'].includes(item.state) &&
    (item.external === undefined || typeof item.external === 'boolean') &&
    (item.canReleaseExternal === undefined ||
      (item.canReleaseExternal === true &&
        item.external === true &&
        item.state === 'unknown' &&
        item.pid == null)) &&
    (!item.external || item.state !== 'idle') &&
    (item.pid == null || (Number.isSafeInteger(item.pid) && item.pid > 0)) &&
    (item.rssBytes == null ||
      (Number.isSafeInteger(item.rssBytes) && item.rssBytes >= 0)) &&
    (item.lastActiveAt == null ||
      (typeof item.lastActiveAt === 'string' &&
        Number.isFinite(Date.parse(item.lastActiveAt)))) &&
    Array.isArray(item.sessions) &&
    item.sessions.every(
      (s) =>
        typeof s?.id === 'string' &&
        !!s.id.trim() &&
        typeof s.title === 'string',
    )
  );
}

function uniqueResources(items: Resource[]) {
  if (!Array.isArray(items) || !items.every(isResource)) throw new Error();
  const resources = new Map<string, Resource>();
  for (const item of items) {
    const previous = resources.get(item.id);
    if (!previous) {
      resources.set(item.id, item);
      continue;
    }
    if (
      previous.workspaceId !== item.workspaceId ||
      previous.external !== item.external ||
      previous.canReleaseExternal !== item.canReleaseExternal ||
      previous.pid !== item.pid
    ) {
      throw new Error();
    }
    const sessions = new Map(
      [...previous.sessions, ...item.sessions].map((s) => [s.id, s]),
    );
    resources.set(item.id, {
      ...previous,
      sessions: [...sessions.values()],
      state: previous.state === item.state ? item.state : 'unknown',
    });
  }
  return [...resources.values()];
}

export function LocalRuntimeResources({
  request,
  open,
  onOpenChange,
}: Props & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useI18n();
  const [pending, setPending] = useState(false);
  return (
    <section
      data-resources-open={open || undefined}
      className="min-w-0 text-sm text-foreground [overflow-wrap:anywhere]"
    >
      <Button
        type="button"
        variant="outline"
        className={action}
        disabled={pending}
        aria-expanded={open}
        onClick={() => onOpenChange(!open)}
      >
        {open && <span aria-hidden="true">←</span>}
        {t('resources.title')}
      </Button>
      {open && (
        <Inventory
          request={request}
          pending={pending}
          setPending={setPending}
        />
      )}
    </section>
  );
}

function Inventory({
  request,
  pending,
  setPending,
}: Props & {
  pending: boolean;
  setPending: (pending: boolean) => void;
}) {
  const { t } = useI18n();
  const navigation = useWebShellNavigation();
  const [items, setItems] = useState<Resource[]>();
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState(false);
  const [query, setQuery] = useState('');
  const [recent, setRecent] = useState(false);
  const [retired, setRetired] = useState(false);
  const [page, setPage] = useState(0);
  const [preview, setPreview] = useState<Resource[]>();
  const [outcome, setOutcome] = useState<string[]>([]);

  const active = useRef<AbortController | null>(null);
  useEffect(() => setOutcome([]), [request]);

  useEffect(() => {
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    const timer = setTimeout(() => {
      controller.abort();
      setError(true);
    }, 30_000);
    setPending(false);
    setItems(undefined);
    setPreview(undefined);
    setError(false);
    async function load() {
      try {
        const response = await request(path, {
          signal,
          cache: 'no-store',
          redirect: 'error',
        });
        if (!response.ok) throw new Error();
        const body = (await response.json()) as { items: Resource[] };
        if (!signal.aborted) setItems(uniqueResources(body.items));
      } catch {
        if (!signal.aborted) setError(true);
      } finally {
        clearTimeout(timer);
      }
    }
    void load();
    return () => {
      clearTimeout(timer);
      active.current = null;
      controller.abort();
    };
  }, [request, revision, setPending]);

  async function release(targets: Resource[]) {
    const controller = active.current;
    if (!controller || controller.signal.aborted) return;
    setPending(true);
    const timer = setTimeout(() => controller.abort(), 60_000);
    const requests = targets.map((item) => ({
      requestId: item.canReleaseExternal ? `external/${item.id}` : item.id,
      displayId: item.id,
    }));
    const ids = requests.map(({ requestId }) => requestId);
    const results = new Map<string, boolean | undefined>();
    try {
      const response = await request(`${path}/release`, {
        method: 'POST',
        signal: controller.signal,
        redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids }),
      });
      if (response.ok) {
        const body = (await response.json()) as {
          results: Array<{ id: string; released: boolean }>;
        };
        for (const result of body.results) {
          if (typeof result?.id !== 'string') continue;
          results.set(
            result.id,
            results.has(result.id) ? undefined : result.released,
          );
        }
      }
    } catch {
      // A lost response does not establish whether a runtime stopped.
    } finally {
      clearTimeout(timer);
    }
    if (active.current !== controller) return;
    setOutcome(
      requests.map(({ requestId, displayId }) => {
        const released = results.get(requestId);
        const label =
          released === true
            ? 'released'
            : released === false
              ? 'skipped'
              : 'unknown';
        return `${displayId} · ${t(`resources.${label}`)}`;
      }),
    );
    setPending(false);
    setPreview(undefined);
    setRevision((n) => n + 1);
  }

  const live = items?.filter((item) => item.state !== 'retired') ?? [];
  const owners = new Map<number, number>();
  for (const { pid } of live) {
    if (pid) owners.set(pid, (owners.get(pid) ?? 0) + 1);
  }

  function estimate(selection: Resource[]) {
    const selected = new Set(selection.map((item) => item.id));
    const retained = new Set(
      live.filter((item) => !selected.has(item.id)).map((item) => item.pid),
    );
    const memory = new Map<number | string, number>();
    for (const item of selection) {
      if (item.pid && retained.has(item.pid)) continue;
      if (item.rssBytes == null) return t('resources.unknown');
      memory.set(item.pid ?? item.id, item.rssBytes);
    }
    return formatManagedBytes([...memory.values()].reduce((a, b) => a + b, 0));
  }

  if (preview) {
    const total = estimate(preview);
    const remote = preview[0]?.canReleaseExternal;
    return (
      <div className="mt-2 space-y-2 rounded-md border border-border p-3">
        <strong>
          {remote
            ? t('resources.remoteRelease')
            : t('resources.preview', { count: preview.length, total })}
        </strong>
        <p>{t('resources.notice')}</p>
        <ul className="max-h-[35vh] overflow-auto tabular-nums" tabIndex={0}>
          {preview.map((item) => (
            <li key={item.id} className="border-b border-border py-1">
              {item.workspaceName} · {item.id} · RSS{' '}
              {formatManagedBytes(item.rssBytes)}
              <div>{item.sessions.map((s) => s.title || s.id).join(' · ')}</div>
            </li>
          ))}
        </ul>
        <div className={row}>
          <Button
            type="button"
            autoFocus
            variant="outline"
            className={action}
            disabled={pending}
            onClick={() => setPreview(undefined)}
          >
            {t('common.cancel')}
          </Button>
          <Button
            type="button"
            className={action}
            disabled={pending}
            onClick={() => void release(preview)}
          >
            {pending ? t('resources.pending') : t('resources.confirm')}
          </Button>
        </div>
      </div>
    );
  }

  const needle = query.trim().toLowerCase();
  const score = (item: Resource) =>
    recent ? Date.parse(item.lastActiveAt ?? '') || -1 : (item.rssBytes ?? -1);
  const matches = (items ?? [])
    .filter(
      (item) =>
        (retired || item.state !== 'retired') &&
        [
          item.workspaceName,
          item.workspaceId,
          item.id,
          item.pid,
          ...item.sessions.flatMap((s) => [s.title, s.id]),
        ].some((label) =>
          String(label ?? '')
            .toLowerCase()
            .includes(needle),
        ),
    )
    .sort((a, b) => score(b) - score(a));
  const groups = new Map<string, Resource[]>();
  for (const item of matches) {
    const group = groups.get(item.workspaceId);
    if (group) group.push(item);
    else groups.set(item.workspaceId, [item]);
  }
  const idle = matches.filter((item) => item.state === 'idle');
  const pages = Math.ceil(matches.length / pageSize);
  const current = Math.max(0, Math.min(page, pages - 1));
  const start = current * pageSize;
  const visible = [...groups.values()].flat().slice(start, start + pageSize);

  return (
    <div className="mt-2 space-y-2 tabular-nums [overflow-wrap:anywhere]">
      {live.length > 0 && (
        <div
          className={`${row} justify-between rounded-md bg-muted p-3 text-xs`}
        >
          <span>
            {t('resources.processes')}: <b>{owners.size}</b>
          </span>
          <span>
            RSS: <b>{estimate(live)}</b>
          </span>
          <span>
            {t('resources.reclaimable')}:{' '}
            <b>{estimate(live.filter((item) => item.state === 'idle'))}</b>
          </span>
        </div>
      )}
      {pages > 1 && (
        <p className="text-muted-foreground">{t('resources.description')}</p>
      )}
      {outcome.length > 0 && (
        <ul role="status" className="max-h-32 overflow-auto" tabIndex={0}>
          {outcome.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      )}
      {error && <p role="alert">{t('resources.unavailable')}</p>}
      <div className={row}>
        <Button
          type="button"
          variant="outline"
          className={action}
          disabled={!items && !error}
          onClick={() => setRevision((n) => n + 1)}
        >
          {t(
            !items && !error
              ? 'managedLocalOps.refreshing'
              : 'managedLocalOps.refresh',
          )}
        </Button>
        {idle.length > 1 && (
          <Button
            type="button"
            variant="outline"
            className={action}
            onClick={() => setPreview(idle)}
          >
            {t('resources.all')} ({idle.length})
          </Button>
        )}
      </div>
      {items?.length === 0 && <p>{t('resources.none')}</p>}
      {items && items.length > 0 && (
        <>
          <Input
            type="search"
            aria-label={t('resources.search')}
            placeholder={t('resources.search')}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setPage(0);
            }}
          />
          <div className={row}>
            <select
              className="min-h-9 max-w-full rounded-md border border-border bg-background px-2"
              aria-label={t('resources.sort')}
              value={recent ? 'recent' : 'rss'}
              onChange={(e) => {
                setRecent(e.target.value === 'recent');
                setPage(0);
              }}
            >
              <option value="rss">{t('resources.memory')}</option>
              <option value="recent">{t('resources.recent')}</option>
            </select>
            <label className="flex min-h-9 items-center gap-2">
              <input
                type="checkbox"
                checked={retired}
                onChange={(e) => {
                  setRetired(e.target.checked);
                  setPage(0);
                }}
              />
              {t('resources.showRetired')}
            </label>
          </div>
          {!matches.length && <p>{t('resources.empty')}</p>}
          {visible.map((item, index) => {
            const first = visible[index - 1]?.workspaceId !== item.workspaceId;
            const groupIdle = first
              ? groups.get(item.workspaceId)!.filter((r) => r.state === 'idle')
              : [];
            return (
              <div key={item.id} className="border-t border-border pt-2">
                {first && (
                  <div
                    className={`${row} justify-between rounded-md bg-muted p-2`}
                  >
                    <strong>{item.workspaceName || item.workspaceId}</strong>
                    {groupIdle.length > 1 && groupIdle.length < idle.length && (
                      <Button
                        type="button"
                        variant="outline"
                        className={action}
                        onClick={() => setPreview(groupIdle)}
                      >
                        {t('resources.workspace')} ({groupIdle.length})
                      </Button>
                    )}
                  </div>
                )}
                <div className={`${row} justify-between py-1`}>
                  <div className="min-w-0">
                    {item.sessions.length === 0 && <b>{item.id}</b>}
                    {item.sessions.map((s) => (
                      <a
                        key={s.id}
                        className="flex min-h-8 items-center font-semibold text-foreground hover:underline [@media(pointer:coarse)]:min-h-11"
                        href={sessionHref(s.id, navigation?.basePath)}
                      >
                        {s.title || s.id}
                      </a>
                    ))}
                    <div className="text-xs text-muted-foreground">
                      {t(
                        `resources.${item.canReleaseExternal ? 'remoteIdle' : item.state}`,
                      )}{' '}
                      ·{' '}
                      {item.pid && (owners.get(item.pid) ?? 0) > 1
                        ? `${t('resources.shared')} ${item.pid}`
                        : 'RSS'}{' '}
                      · {formatManagedBytes(item.rssBytes)}
                    </div>
                  </div>
                  {(item.state === 'idle' || item.canReleaseExternal) && (
                    <Button
                      type="button"
                      variant="outline"
                      className={action}
                      onClick={() => setPreview([item])}
                    >
                      {t(
                        item.canReleaseExternal
                          ? 'resources.remoteRelease'
                          : 'resources.release',
                      )}
                    </Button>
                  )}
                </div>
                <details className="text-xs text-muted-foreground">
                  <summary className="cursor-pointer py-1">
                    {t('resources.active')}{' '}
                    {item.lastActiveAt
                      ? new Date(item.lastActiveAt).toLocaleString()
                      : '—'}{' '}
                    · {t('resources.details')}
                  </summary>
                  PID {item.pid ?? '—'} · {item.id}
                </details>
              </div>
            );
          })}
          {pages > 1 && (
            <div className={row}>
              <Button
                type="button"
                variant="outline"
                disabled={!current}
                onClick={() => setPage(current - 1)}
              >
                {t('common.previous')}
              </Button>
              {current + 1} / {pages} · {matches.length}
              <Button
                type="button"
                variant="outline"
                disabled={current + 1 === pages}
                onClick={() => setPage(current + 1)}
              >
                {t('common.next')}
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
