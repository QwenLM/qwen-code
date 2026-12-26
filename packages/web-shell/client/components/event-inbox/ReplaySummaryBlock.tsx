/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonInboxReplayReport,
  DaemonInboxReplaySummary,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { Badge } from '../ui/badge';

const row = 'flex min-w-0 flex-wrap items-center gap-1.5';

export function ReplaySummaryBlock({
  summary,
  detailedReport,
}: {
  summary: DaemonInboxReplaySummary;
  detailedReport?: DaemonInboxReplayReport;
}) {
  const { t } = useI18n();
  const label = (key: string) => t(`eventInbox.learning.${key}`);
  const active = detailedReport ?? summary;
  const pct = Math.round(active.agreementRate * 100);
  const shifts = active.modeShiftCounts;
  return (
    <div
      className="min-w-0 max-w-full space-y-1.5 rounded-md bg-muted/60 p-2 text-xs"
      data-testid="inbox-learning-replay-summary"
    >
      <div className={row}>
        <strong className="font-medium">{label('replaySummary')}</strong>
        {active.falsePositiveCount > 0 && (
          <Badge variant="destructive" data-testid="inbox-learning-fp-badge">
            {label('falsePositiveWarning')}: {active.falsePositiveCount}
          </Badge>
        )}
      </div>
      <div className={`${row} text-muted-foreground`}>
        <span>
          {label('samplesLabel')}: {active.sampleCount}
        </span>
        <span>·</span>
        <span>
          {label('matchedLabel')}: {active.matchedCount}
        </span>
        <span>·</span>
        <span>
          {label('agreement')}: {pct}%
        </span>
        <span>·</span>
        <span>
          {label('humanDelta')}: {active.estimatedHumanDelta}
        </span>
        <span>·</span>
        <span>
          {label('callsSaved')}: {active.estimatedCallsSaved}
        </span>
      </div>
      <p className="text-[11px] text-muted-foreground">
        {label('modeShifts')}: {t('eventInbox.schedulerSettings.off')}{' '}
        {shifts.toOff} / {t('eventInbox.schedulerSettings.observe')}{' '}
        {shifts.toObserve} / {t('eventInbox.schedulerSettings.assist')}{' '}
        {shifts.toAssist} / {t('eventInbox.schedulerSettings.automatic')}{' '}
        {shifts.toAutomatic} / = {shifts.unchanged}
      </p>
      <p className="break-all font-mono text-[11px] text-muted-foreground">
        {label('corpusDigest')}: {active.corpusDigest.slice(0, 16)}…
      </p>
      {detailedReport && detailedReport.samples.length > 0 && (
        <div
          className="max-w-full space-y-1 overflow-x-auto border-t pt-1.5"
          data-testid="inbox-learning-replay-samples"
        >
          {detailedReport.samples.map((sample) => (
            <div
              key={sample.episodeId}
              className="flex min-w-0 flex-wrap items-center gap-1.5 rounded border bg-background px-1.5 py-1 text-[11px]"
            >
              <Badge
                variant={
                  sample.verdict === 'false_positive'
                    ? 'destructive'
                    : sample.verdict === 'agree'
                      ? 'secondary'
                      : 'outline'
                }
              >
                {label(`verdict_${sample.verdict}`)}
              </Badge>
              <span className="font-mono break-all">{sample.episodeId}</span>
              <span>{sample.eventKind}</span>
              <span className="text-muted-foreground">
                {sample.baselineMode} → {sample.candidateMode} (
                {sample.humanAction})
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
