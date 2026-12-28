/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import type { DaemonClient, DaemonInboxEvent } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';

type RecordEvent = DaemonInboxEvent & { eventNumber?: number };
type NumberClient = DaemonClient & {
  getInboxEvent?: (number: number) => Promise<{ event: RecordEvent }>;
};

export function inboxNumber(query: string) {
  const match = /^e([1-9]\d*)$/i.exec(query.trim());
  const number = Number(match?.[1]);
  return Number.isSafeInteger(number) ? number : undefined;
}

export function linkedInboxQuery() {
  const url = new URL(window.location.href);
  if (!/\/event-inbox\/?$/.test(url.pathname)) return '';
  const values = url.searchParams.getAll('inboxEvent');
  return values.length === 1 && inboxNumber(values[0]) ? values[0] : '';
}

function shareLink(label: string) {
  const url = new URL(window.location.href);
  if (
    !/^https?:$/.test(url.protocol) ||
    url.searchParams.has('daemon') ||
    !/\/event-inbox\/?$/.test(url.pathname)
  )
    return;
  return `${url.origin}${url.pathname}?inboxEvent=${label}`;
}

export function InboxNumber({ event }: { event: RecordEvent }) {
  const { t } = useI18n();
  const [feedback, setFeedback] = useState('');
  const label = `E${event.eventNumber}`;
  if (!numbered(event)) return null;
  const link = shareLink(label);
  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setFeedback(t('code.copied'));
    } catch {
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
): value is RecordEvent & { eventNumber: number } {
  if (!value || typeof value !== 'object') return false;
  const event = value as Partial<RecordEvent>;
  return (
    typeof event.eventNumber === 'number' &&
    Number.isSafeInteger(event.eventNumber) &&
    event.eventNumber > 0 &&
    typeof event.summary === 'string' &&
    typeof event.occurredAt === 'number' &&
    Number.isFinite(new Date(event.occurredAt).getTime()) &&
    (event.sessionId === undefined || typeof event.sessionId === 'string') &&
    (event.workspaceId === undefined || typeof event.workspaceId === 'string')
  );
}

async function load(client: NumberClient, number?: number) {
  if (number) {
    const event = (await client.getInboxEvent?.(number))?.event;
    return numbered(event) && event.eventNumber === number ? [event] : [];
  }
  const response = await client.requestRest('/daemon/inbox');
  if (!response.ok) return [];
  const data: { events?: unknown[] } = await response.json();
  return data.events?.filter(numbered) ?? [];
}

export function InboxRecords({
  client,
  number,
}: {
  client: NumberClient;
  number?: number;
}) {
  const { t } = useI18n();
  const [result, setResult] = useState<{
    client: NumberClient;
    events: RecordEvent[];
  }>();
  useEffect(() => {
    let active = true;
    const timer = window.setTimeout(
      () => {
        void load(client, number)
          .catch(() => [])
          .then((events) => {
            if (active) setResult({ client, events });
          });
      },
      number ? 250 : 0,
    );
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [client, number]);
  const events = result?.client === client ? result.events : undefined;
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
          <InboxNumber event={event} />
          <p>{event.summary}</p>
          <p className="text-muted-foreground">
            {[
              new Date(event.occurredAt).toLocaleString(),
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
