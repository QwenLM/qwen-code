/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import type { DaemonClient, DaemonInboxEvent } from '@qwen-code/sdk/daemon';
import { useCopiedFlash } from '../../hooks/useCopiedFlash';
import { useI18n } from '../../i18n';
import { writeClipboardText } from '../../utils/clipboard';
import { Button } from '../ui/button';
import { formatInboxTimestamp } from './inbox-timestamp';

export function inboxNumber(query: string) {
  const match = /^e([1-9]\d*)$/i.exec(query.trim());
  const number = Number(match?.[1]);
  return Number.isSafeInteger(number) ? number : undefined;
}

export function isInboxPath(pathname: string) {
  return /\/event-inbox\/?$/.test(pathname);
}

export function linkedInboxQuery() {
  const url = new URL(window.location.href);
  if (!isInboxPath(url.pathname)) return '';
  const values = url.searchParams.getAll('inboxEvent');
  return values.length === 1 && inboxNumber(values[0]) ? values[0] : '';
}

function shareLink(label: string) {
  const url = new URL(window.location.href);
  if (
    !/^https?:$/.test(url.protocol) ||
    url.searchParams.has('daemon') ||
    !isInboxPath(url.pathname)
  )
    return;
  return `${url.origin}${url.pathname}?inboxEvent=${label}`;
}

export function InboxNumber({
  event,
  allowLink = false,
}: {
  event: DaemonInboxEvent;
  allowLink?: boolean;
}) {
  const { t } = useI18n();
  const [copied, flashCopied] = useCopiedFlash();
  const [failed, setFailed] = useState(false);
  const [feedback, setFeedback] = useState('');
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    if (!copied && !failed) setFeedback('');
  }, [copied, failed]);
  if (!numbered(event)) return null;
  const label = `E${event.eventNumber}`;
  const link = allowLink ? shareLink(label) : undefined;
  async function copy(text: string) {
    setFeedback('');
    try {
      await writeClipboardText(text);
      if (!mountedRef.current) return;
      setFailed(false);
      flashCopied();
      setFeedback(t('code.copied'));
    } catch {
      if (!mountedRef.current) return;
      setFailed(true);
      setFeedback(t('trajectory.inspector.copyFailed'));
    }
  }
  return (
    <span className="flex flex-wrap items-center gap-1 text-xs">
      <Button
        type="button"
        size="xs"
        variant="outline"
        className="tabular-nums"
        aria-label={`${t('eventInbox.number.copy')} ${label}`}
        onClick={() => void copy(label)}
      >
        <bdi>{label}</bdi>
      </Button>
      {link && (
        <Button
          type="button"
          size="xs"
          variant="ghost"
          aria-label={`${t('eventInbox.number.link')} ${label}`}
          onClick={() => void copy(link)}
        >
          {t('eventInbox.number.link')}
        </Button>
      )}
      <span role="status">{feedback}</span>
    </span>
  );
}

function numbered(
  value: unknown,
): value is DaemonInboxEvent & { eventNumber: number } {
  if (!value || typeof value !== 'object') return false;
  const event = value as Partial<DaemonInboxEvent>;
  return (
    typeof event.eventNumber === 'number' &&
    Number.isSafeInteger(event.eventNumber) &&
    event.eventNumber > 0 &&
    typeof event.id === 'string' &&
    typeof event.version === 'string' &&
    typeof event.kind === 'string' &&
    typeof event.summary === 'string' &&
    typeof event.occurredAt === 'number' &&
    Number.isFinite(new Date(event.occurredAt).getTime()) &&
    (event.sessionId === undefined || typeof event.sessionId === 'string') &&
    (event.workspaceId === undefined || typeof event.workspaceId === 'string')
  );
}

type LoadResult = { events: DaemonInboxEvent[]; failed: boolean };

function isUnsupportedLookup(error: unknown): boolean {
  if (typeof error === 'object' && error !== null && 'status' in error) {
    if (error.status === 404 || error.status === 403) return true;
  }
  return error instanceof Error && error.message === 'Invalid inbox event';
}

function inWorkspaceScope(
  event: DaemonInboxEvent,
  workspaceIds: ReadonlySet<string> | undefined,
) {
  return (
    workspaceIds === undefined ||
    (typeof event.workspaceId === 'string' &&
      workspaceIds.has(event.workspaceId))
  );
}

async function load(
  client: DaemonClient,
  number: number | undefined,
  signal: AbortSignal,
  workspaceIds: ReadonlySet<string> | undefined,
): Promise<LoadResult> {
  if (number) {
    if (typeof client.getInboxEvent !== 'function') {
      return { events: [], failed: false };
    }
    try {
      const { event } = await client.getInboxEvent(number, signal);
      return {
        events:
          numbered(event) &&
          event.eventNumber === number &&
          inWorkspaceScope(event, workspaceIds)
            ? [event]
            : [],
        failed: false,
      };
    } catch (error) {
      return { events: [], failed: !isUnsupportedLookup(error) };
    }
  }
  if (typeof client.requestRest !== 'function') {
    return { events: [], failed: false };
  }
  try {
    const response = await client.requestRest('/daemon/inbox', {
      method: 'GET',
      signal,
    });
    if (!response.ok) {
      return { events: [], failed: !isUnsupportedLookup(response) };
    }
    const data: { events?: unknown[] } = await response.json();
    return {
      events:
        data.events
          ?.filter(numbered)
          .filter((event) => inWorkspaceScope(event, workspaceIds)) ?? [],
      failed: false,
    };
  } catch {
    return { events: [], failed: true };
  }
}

export function InboxRecords({
  client,
  number,
  workspaceIds,
  allowLink = false,
}: {
  client: DaemonClient;
  number?: number;
  workspaceIds?: readonly string[];
  allowLink?: boolean;
}) {
  const { t, language } = useI18n();
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{
    client: DaemonClient;
    number?: number;
    workspaceKey?: string;
    events: DaemonInboxEvent[];
    failed: boolean;
  }>();
  const workspaceKey = workspaceIds
    ? JSON.stringify([...new Set(workspaceIds)].sort())
    : undefined;
  const workspaceIdsRef = useRef(workspaceIds);
  workspaceIdsRef.current = workspaceIds;
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const timer = window.setTimeout(
      () => {
        const allowed = workspaceIdsRef.current;
        const allowedSet = allowed ? new Set(allowed) : undefined;
        void load(client, number, controller.signal, allowedSet)
          .catch((): LoadResult => ({ events: [], failed: true }))
          .then((loaded) => {
            if (active) setResult({ client, number, workspaceKey, ...loaded });
          });
      },
      number ? 250 : 0,
    );
    return () => {
      active = false;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [attempt, client, number, workspaceKey]);
  const current =
    result?.client === client &&
    result.number === number &&
    result.workspaceKey === workspaceKey
      ? result
      : undefined;
  const events = current?.events;
  if (current?.failed)
    return (
      <div role="status" className="flex flex-wrap items-center gap-2 text-xs">
        <span>{t('eventInbox.number.loadFailed')}</span>
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={() => {
            setResult(undefined);
            setAttempt((value) => value + 1);
          }}
        >
          {t('eventInbox.scheduler.retry')}
        </Button>
      </div>
    );
  if (!events?.length)
    return (
      <p role="status" className="text-xs text-muted-foreground">
        {events ? t('eventInbox.number.unavailable') : t('managed.loading')}
      </p>
    );
  return (
    <div
      className="max-h-[40vh] shrink-0 overflow-auto text-xs"
      aria-live="polite"
    >
      {events.map((event) => (
        <article
          key={event.eventNumber}
          className="space-y-1 border-b py-2 [overflow-wrap:anywhere]"
        >
          <InboxNumber event={event} allowLink={allowLink} />
          <p>{event.summary}</p>
          <p className="text-muted-foreground">
            {[
              formatInboxTimestamp(event.occurredAt, language),
              event.workspaceId,
              event.sessionId,
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
        </article>
      ))}
    </div>
  );
}
