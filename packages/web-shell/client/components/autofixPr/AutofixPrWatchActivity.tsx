/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonAutofixPrWatch } from '../../daemon/workspace/types';
import { useI18n } from '../../i18n';
import { formatRelativeTime } from '../../utils/formatRelativeTime';
import { watchActivity } from './watch-activity-i18n';

export function AutofixPrWatchActivity({
  activity,
}: Pick<DaemonAutofixPrWatch, 'activity'>) {
  const { t, language } = useI18n();
  if (!Array.isArray(activity?.events)) return null;
  const { title, lastFix, labels } = watchActivity[language];
  const known = (event: {
    kind: string;
    at: string;
  }): event is { kind: keyof typeof labels; at: string } =>
    typeof event?.kind === 'string' &&
    Object.hasOwn(labels, event.kind) &&
    typeof event.at === 'string' &&
    event.at.length === 24 &&
    new Date(event.at).toJSON() === event.at;
  const events = activity.events.slice(-12).filter(known).reverse();
  const fix = activity.lastFix;
  const validFix = fix && known(fix) ? fix : undefined;
  const newest = events[0] ?? validFix;
  if (!newest) return null;
  const summary = (
    <>
      {title} · {formatRelativeTime(newest.at, t)}
      {validFix && (
        <span className="text-muted-foreground">
          {' '}
          · {lastFix}: {labels[validFix.kind]} (
          {formatRelativeTime(validFix.at, t)})
        </span>
      )}
    </>
  );
  if (!events.length) {
    return <div className="text-foreground break-words py-1">{summary}</div>;
  }
  return (
    <details className="text-foreground break-words">
      <summary className="cursor-pointer py-1">{summary}</summary>
      <ol className="space-y-1 border-s border-border ps-3">
        {events.map(({ kind, at }, index) => (
          <li
            key={`${at}:${kind}:${index}`}
            className="flex flex-wrap justify-between gap-x-2"
          >
            <span>{labels[kind]}</span>
            <time dateTime={at} className="text-muted-foreground tabular-nums">
              {new Date(at).toLocaleString(language)}
            </time>
          </li>
        ))}
      </ol>
    </details>
  );
}
