/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonInboxCase,
  DaemonInboxCaseDetail,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { isInboxDeliveryBoundary } from './inbox-case-outcome';
import styles from './InboxCaseProgress.module.css';

const dateTimeFormatters = new Map<string, Intl.DateTimeFormat>();

function formatTimestamp(at: number, language: string) {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return null;
  let formatter = dateTimeFormatters.get(language);
  if (!formatter && typeof Intl !== 'undefined' && Intl.DateTimeFormat) {
    formatter = new Intl.DateTimeFormat(language, {
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    dateTimeFormatters.set(language, formatter);
  }
  return (
    <time dateTime={date.toISOString()}>
      {formatter ? formatter.format(date) : date.toLocaleString(language)}
    </time>
  );
}

export function InboxCaseProgress({
  item,
  history,
}: {
  item: DaemonInboxCase;
  history?: DaemonInboxCaseDetail['history'];
}) {
  const { language, t } = useI18n();
  const { state, decision, sessionId } = item;
  const stage = (value: DaemonInboxCase['state']) =>
    t(`eventInbox.scheduler.${value}`);
  const label = (key: string) => t(`eventInbox.progress.${key}`);
  const time = (at: number) => formatTimestamp(at, language);
  const updated = time(item.updatedAt);
  const created = history && history.length > 0 ? time(item.createdAt) : null;
  function reasonLabel(reason: string) {
    if (reason === 'receipt_unknown') return label('unknown');
    if (reason === 'receipt') return label('receipt');
    if (reason === 'not_delivered') return label('notDelivered');
    if (reason === 'dispatch_failed') return label('dispatchFailed');
    return reason;
  }
  let delivery: DaemonInboxCaseDetail['history'][number] | undefined;
  for (const entry of history ?? []) {
    if (
      isInboxDeliveryBoundary(entry.reason) &&
      (!decision || entry.decisionId === decision.id)
    ) {
      if (entry.reason === 'retry' || delivery?.reason !== 'receipt_unknown') {
        delivery = undefined;
      }
      continue;
    }
    if (
      entry.decisionId === decision?.id &&
      [
        'intent',
        'receipt_unknown',
        'receipt',
        'not_delivered',
        'dispatch_failed',
        'bound',
        'late_receipt',
      ].includes(entry.reason)
    )
      delivery = entry;
  }
  const uncertain =
    (state === 'awaiting_user' && delivery?.reason === 'receipt_unknown') ||
    (state === 'cancelled' &&
      (delivery?.reason === 'receipt_unknown' ||
        delivery?.reason === 'intent'));
  const proposed =
    state === 'awaiting_user' && decision?.caseRevision === item.revision;
  // Only an acknowledged turn replaces the source session with its recipient.
  const accepted =
    (state === 'running' ||
      state === 'verifying' ||
      (delivery?.state === 'running' && delivery.reason === 'receipt')) &&
    (decision?.action === 'resume_session' ||
      decision?.action === 'dispatch_playbook') &&
    sessionId &&
    sessionId === decision.targetSessionId;

  return (
    <div
      className={`${styles.progress} space-y-1 text-xs text-muted-foreground`}
    >
      <div>
        <strong className="text-foreground">
          {proposed && !uncertain ? label('proposed') : stage(state)}
          {uncertain && ` · ${label('unknown')}`}
        </strong>
        {updated && (
          <>
            {' '}
            · {label('updated')} {updated}
          </>
        )}
      </div>
      {accepted && (
        <div>
          {label('handler')}: <bdi>{sessionId}</bdi>
        </div>
      )}
      {history && history.length > 0 && (
        <details key={JSON.stringify([item.workspaceId, item.id])}>
          <summary>{t('eventInbox.scheduler.history')}</summary>
          {created && (
            <div>
              {label('created')} {created}
            </div>
          )}
          <ol>
            {history.map(({ at, state, reason, decisionId }, index) => (
              <li key={index}>
                {time(at)} · {stage(state)} · <bdi>{reasonLabel(reason)}</bdi>{' '}
                {decisionId && <bdi>{decisionId}</bdi>}
              </li>
            ))}
          </ol>
        </details>
      )}
    </div>
  );
}
