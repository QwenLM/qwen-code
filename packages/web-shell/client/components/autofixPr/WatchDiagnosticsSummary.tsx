/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useId, useMemo, useState } from 'react';
import { AlertTriangleIcon, ChevronDownIcon } from 'lucide-react';
import type {
  DaemonPrWatchDiagnosticEntry,
  DaemonPrWatchDiagnosticsSnapshot,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { formatRelativeTime } from '../../utils/formatRelativeTime';
import { prKeyToPrUrl } from '../../utils/autofixPrWatches';
import { watchDiagnostics } from './watch-diagnostics-i18n';
import {
  hasUnconfirmedWatchChecks,
  hasWatchDiagnosticIssue,
  summarizeWatchDiagnostics,
} from './watch-diagnostics-model';
import { fillWatchTemplate } from './watch-template';
import styles from './WatchDiagnosticsSummary.module.css';

type WatchDiagnosticsLabels = (typeof watchDiagnostics)['en'];
type Translate = ReturnType<typeof useI18n>['t'];

function diagnosticFacts(
  entry: DaemonPrWatchDiagnosticEntry,
  labels: WatchDiagnosticsLabels,
  t: Translate,
): string[] {
  const facts: string[] = [];
  if (entry.observedAt) {
    facts.push(
      fillWatchTemplate(labels.observedAt, {
        time: formatRelativeTime(entry.observedAt, t),
      }),
    );
  }
  if (entry.detailObservedAt && entry.detailObservedAt !== entry.observedAt) {
    facts.push(
      fillWatchTemplate(labels.detailObservedAt, {
        time: formatRelativeTime(entry.detailObservedAt, t),
      }),
    );
  }
  if (hasUnconfirmedWatchChecks(entry)) {
    facts.push(labels.checksUnconfirmed);
    const since = entry.eval?.checksAwaitedSince;
    if (typeof since === 'string' && since.length > 0) {
      facts.push(
        fillWatchTemplate(labels.checksAwaitedSince, {
          time: formatRelativeTime(since, t),
        }),
      );
    }
  }
  if (entry.pendingCount > 0) {
    const kinds = entry.pendingKinds.filter(Boolean).join(', ');
    facts.push(
      kinds
        ? fillWatchTemplate(labels.pendingSummary, {
            count: entry.pendingCount,
            kinds,
          })
        : fillWatchTemplate(labels.pendingSummaryNoKinds, {
            count: entry.pendingCount,
          }),
    );
  }
  if (entry.ended) facts.push(labels.ended);
  return facts;
}

function DiagnosticEntryLink({
  entry,
}: {
  entry: DaemonPrWatchDiagnosticEntry;
}) {
  const href = prKeyToPrUrl(entry.key);
  if (!href) {
    return <span className={styles.entryKey}>{entry.key}</span>;
  }
  return (
    <a
      className={styles.entryKey}
      href={href}
      target="_blank"
      rel="noreferrer noopener"
      title={href}
    >
      {entry.key}
    </a>
  );
}

export function WatchDiagnosticsSummary({
  snapshot,
}: {
  snapshot?: DaemonPrWatchDiagnosticsSnapshot | null;
}) {
  const { t, language } = useI18n();
  const labels = watchDiagnostics[language];
  const view = useMemo(() => summarizeWatchDiagnostics(snapshot), [snapshot]);
  const [open, setOpen] = useState(false);
  const reactId = useId();
  const detailsId = `watch-diagnostics-${reactId.replace(/[^a-zA-Z0-9_-]/g, '')}`;

  if (!snapshot || !view.hasIssues) return null;

  const parts: string[] = [];
  if (view.unavailable) parts.push(labels.unavailable);
  if (view.pendingEvents > 0) {
    parts.push(
      fillWatchTemplate(labels.pending, { count: view.pendingEvents }),
    );
  }
  if (view.checksUnconfirmed > 0) {
    parts.push(
      fillWatchTemplate(labels.checksPending, {
        count: view.checksUnconfirmed,
      }),
    );
  }
  if (view.fileProblems > 0) {
    parts.push(fillWatchTemplate(labels.files, { count: view.fileProblems }));
  }
  if (view.truncated) parts.push(labels.truncated);

  return (
    <div className={styles.summary} data-testid="pr-watch-diagnostics">
      <button
        type="button"
        className={styles.trigger}
        aria-expanded={open}
        aria-controls={open ? detailsId : undefined}
        data-testid="pr-watch-diagnostics-toggle"
        onClick={() => setOpen((value) => !value)}
      >
        <AlertTriangleIcon size={14} aria-hidden="true" />
        <span className={styles.triggerText}>
          {labels.summaryPrefix} {parts.join(' · ')}
        </span>
        <ChevronDownIcon
          size={14}
          aria-hidden="true"
          className={open ? styles.chevronOpen : styles.chevron}
        />
      </button>
      {open && (
        <div
          id={detailsId}
          className={styles.details}
          role="region"
          aria-label={labels.detailsLabel}
          data-testid="pr-watch-diagnostics-details"
        >
          {view.unavailable && (
            <p className={styles.note}>{labels.unavailableDetail}</p>
          )}
          {view.fileProblems > 0 && (
            <p className={styles.note}>
              {fillWatchTemplate(labels.filesDetail, {
                count: view.fileProblems,
              })}
            </p>
          )}
          {view.truncated && (
            <p className={styles.note}>{labels.truncatedDetail}</p>
          )}
          {view.entries.length > 0 && (
            <ul className={styles.list}>
              {view.entries.map((entry) => {
                const facts = diagnosticFacts(entry, labels, t);
                return (
                  <li
                    key={entry.key}
                    className={styles.item}
                    data-testid="pr-watch-diagnostic-entry"
                    data-pr-key={entry.key}
                  >
                    <DiagnosticEntryLink entry={entry} />
                    {facts.length > 0 && (
                      <span className={styles.facts}>{facts.join(' · ')}</span>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

export function WatchDiagnosticBadge({
  entry,
}: {
  entry?: DaemonPrWatchDiagnosticEntry | null;
}) {
  const { language } = useI18n();
  if (!entry || !hasWatchDiagnosticIssue(entry)) return null;
  const labels = watchDiagnostics[language];
  const parts: string[] = [];
  if (entry.pendingCount > 0) {
    parts.push(
      fillWatchTemplate(labels.badgePending, { count: entry.pendingCount }),
    );
  }
  if (hasUnconfirmedWatchChecks(entry)) {
    parts.push(labels.badgeChecks);
  }
  const label = parts.join(' · ');
  return (
    <span
      className={styles.badge}
      role="img"
      aria-label={label}
      title={label}
      data-testid="watch-diagnostic-badge"
    >
      <AlertTriangleIcon size={12} aria-hidden="true" />
    </span>
  );
}

export function WatchDiagnosticDetails({
  entry,
}: {
  entry?: DaemonPrWatchDiagnosticEntry | null;
}) {
  const { t, language } = useI18n();
  if (!entry || !hasWatchDiagnosticIssue(entry)) return null;
  const labels = watchDiagnostics[language];
  const facts = diagnosticFacts(entry, labels, t);
  if (facts.length === 0) return null;
  return (
    <div className={styles.rowDetails} data-testid="watch-diagnostic-details">
      <span className={styles.entryKey}>{entry.key}</span>
      <span className={styles.facts}>{facts.join(' · ')}</span>
    </div>
  );
}
