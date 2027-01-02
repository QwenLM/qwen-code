/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useI18n } from '../../i18n';
import type { StackWatchConflictAdvice } from './watch-stack-conflict';

function upstreamPrLabel(pr: { url: string; number: number }): string {
  try {
    const parsed = new URL(pr.url);
    const match = /^\/([^/]+)\/([^/]+)\/pull\/(\d+)\/?$/i.exec(parsed.pathname);
    if (match) {
      return `${parsed.host}/${match[1]}/${match[2]}#${match[3]}`;
    }
  } catch {
    // Fall back to the numeric identity only when the URL is unusable.
  }
  return `#${pr.number}`;
}

export function WatchStackConflictNotice({
  advice,
}: {
  advice?: StackWatchConflictAdvice;
}) {
  const { t } = useI18n();
  if (!advice) return null;
  const upstreamStatus =
    advice.upstreamConflicts.length > 0
      ? advice.upstreamUnknown
        ? 'mixed'
        : 'conflicts'
      : advice.upstreamUnknown
        ? 'unknown'
        : 'clear';
  const upstreamPrs = advice.upstreamConflicts.map(upstreamPrLabel).join(', ');
  const upstreamText =
    upstreamStatus === 'mixed'
      ? t('watchFleet.stackAdvice.upstreamMixed', { prs: upstreamPrs })
      : upstreamStatus === 'conflicts'
        ? t('watchFleet.stackAdvice.upstreamConflicts', { prs: upstreamPrs })
        : upstreamStatus === 'unknown'
          ? t('watchFleet.stackAdvice.upstreamUnknown')
          : t('watchFleet.stackAdvice.upstreamClear');
  const currentText =
    advice.currentConflict === 'conflicting'
      ? t('watchFleet.stackAdvice.currentConflict')
      : advice.currentConflict === 'clear'
        ? t('watchFleet.stackAdvice.currentClear')
        : t('watchFleet.stackAdvice.currentUnknown');
  const adviceText =
    advice.advice === 'check-upstream'
      ? t('watchFleet.stackAdvice.checkUpstream')
      : t('watchFleet.stackAdvice.inspectIndependently');
  const chipClass =
    'inline-flex max-w-full min-w-0 items-center rounded-md border px-1.5 py-0.5 text-[11px] leading-4 font-medium whitespace-normal [overflow-wrap:anywhere]';
  return (
    <section
      aria-label={t('watchFleet.stackAdvice.regionLabel')}
      className="flex min-w-0 flex-col gap-1 rounded-md border border-border/70 bg-muted/20 px-2.5 py-2 text-xs leading-5"
      data-testid="stack-watch-advice"
      data-stack-advice={advice.advice}
      data-stack-advice-current={advice.currentConflict}
      data-stack-advice-upstream={upstreamStatus}
    >
      <div className="flex min-w-0 flex-wrap gap-1.5">
        <span
          className={`${chipClass} ${
            upstreamStatus === 'conflicts' || upstreamStatus === 'mixed'
              ? 'border-destructive/40 bg-destructive/10 text-destructive'
              : 'border-border bg-background text-muted-foreground'
          }`}
          data-testid="stack-watch-advice-upstream"
        >
          {upstreamText}
        </span>
        <span
          className={`${chipClass} ${
            advice.currentConflict === 'conflicting'
              ? 'border-destructive/40 bg-destructive/10 text-destructive'
              : 'border-border bg-background text-muted-foreground'
          }`}
          data-testid="stack-watch-advice-current"
        >
          {currentText}
        </span>
      </div>
      <p
        className="m-0 min-w-0 text-muted-foreground [overflow-wrap:anywhere]"
        data-testid="stack-watch-advice-text"
        role="status"
        aria-live="polite"
      >
        <span className="sr-only">{`${upstreamText}. ${currentText}. `}</span>
        {adviceText}
      </p>
      <p
        className="m-0 min-w-0 text-muted-foreground [overflow-wrap:anywhere]"
        data-testid="stack-watch-advice-readonly"
      >
        {t('watchFleet.stackAdvice.readOnly')}
      </p>
    </section>
  );
}
