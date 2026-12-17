/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactNode } from 'react';
import { formatDuration } from '../messages/StatsMessage';
import type {
  TrajectoryPhaseRow,
  TrajectoryTurn,
  TrajectoryTurnPhaseTimings,
} from '../../trajectory/types';

export const TURN_PHASE_NOTE_THRESHOLD_MS = 1000;

export type PhaseTranslate = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

export interface PhaseDetailFact {
  label: string;
  value: ReactNode | undefined;
  text?: string;
  mono?: boolean;
  wide?: boolean;
}

export interface PhaseDetailSection {
  key: string;
  label: string;
  collapsed?: boolean;
  fields?: Array<[label: string, value: string]>;
}

export interface TurnPhaseSegment {
  kind: 'dispatch' | 'environment' | 'model';
  durationMs: number;
  widthPct: number;
  failed?: boolean;
}

export interface TurnPhaseBreakdown {
  totalMs: number;
  segments: TurnPhaseSegment[];
}

/**
 * Compact trailing note for `TurnHeaderRow`. Shown only when environment setup
 * or dispatch wait reaches 1 s, keeping normal fast turns completely unchanged.
 */
export function formatTurnPhaseNote(
  phaseTimings: TrajectoryTurnPhaseTimings | undefined,
  t: PhaseTranslate,
): string | undefined {
  if (!phaseTimings) return undefined;
  const parts: string[] = [];
  if (
    phaseTimings.environmentProvisionMs !== undefined &&
    phaseTimings.environmentProvisionMs >= TURN_PHASE_NOTE_THRESHOLD_MS
  ) {
    parts.push(
      t('trajectory.turnPhase.env', {
        duration: formatDuration(phaseTimings.environmentProvisionMs),
      }),
    );
  }
  if (
    phaseTimings.dispatchWaitMs !== undefined &&
    phaseTimings.dispatchWaitMs >= TURN_PHASE_NOTE_THRESHOLD_MS
  ) {
    parts.push(
      t('trajectory.turnPhase.dispatch', {
        duration: formatDuration(phaseTimings.dispatchWaitMs),
      }),
    );
  }
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

export function buildTurnPhaseBreakdown(
  turn: TrajectoryTurn,
  requestRecordsAvailable?: boolean,
): TurnPhaseBreakdown | undefined {
  const phase = turn.phaseTimings;
  if (!phase) return undefined;

  const raw: Array<{
    kind: TurnPhaseSegment['kind'];
    durationMs: number;
    failed?: boolean;
  }> = [];
  if (phase.dispatchWaitMs !== undefined && phase.dispatchWaitMs > 0) {
    raw.push({ kind: 'dispatch', durationMs: phase.dispatchWaitMs });
  }
  if (
    phase.environmentProvisionMs !== undefined &&
    phase.environmentProvisionMs > 0
  ) {
    raw.push({
      kind: 'environment',
      durationMs: phase.environmentProvisionMs,
      ...(phase.environmentStatus === 'failed' ? { failed: true } : {}),
    });
  }
  const hasPhaseSubsegment = raw.length > 0;
  if (
    requestRecordsAvailable !== false &&
    turn.requestMs > 0 &&
    (hasPhaseSubsegment || (phase.wallMs !== undefined && phase.wallMs > 0))
  ) {
    raw.push({ kind: 'model', durationMs: turn.requestMs });
  }

  if (raw.length === 0) return undefined;
  const sum = raw.reduce((total, segment) => total + segment.durationMs, 0);
  const totalMs = Math.max(phase.wallMs ?? 0, sum);
  if (!(totalMs > 0)) return undefined;

  return {
    totalMs,
    segments: raw.map((segment) => ({
      ...segment,
      widthPct: (segment.durationMs / totalMs) * 100,
    })),
  };
}

function segmentLabel(
  kind: TurnPhaseSegment['kind'],
  t: PhaseTranslate,
): string {
  switch (kind) {
    case 'dispatch':
      return t('trajectory.detail.dispatchWait');
    case 'environment':
      return t('trajectory.detail.environmentSetup');
    case 'model':
      return t('trajectory.detail.modelTime');
  }
}

export function turnPhaseFacts(
  turn: TrajectoryTurn,
  t: PhaseTranslate,
  requestRecordsAvailable: boolean | undefined,
  classes: {
    phaseBar: string;
    phaseSegment: string;
    phaseLegend: string;
    phaseLegendItem: string;
    phaseDot: string;
  },
): PhaseDetailFact[] {
  const phase = turn.phaseTimings;
  if (!phase) return [];
  const facts: PhaseDetailFact[] = [];
  if (phase.wallMs !== undefined) {
    facts.push({
      label: t('trajectory.detail.wallTime'),
      value: formatDuration(phase.wallMs),
    });
  }
  if (phase.dispatchWaitMs !== undefined) {
    facts.push({
      label: t('trajectory.detail.dispatchWait'),
      value: formatDuration(phase.dispatchWaitMs),
    });
  }
  if (phase.environmentProvisionMs !== undefined) {
    const duration = formatDuration(phase.environmentProvisionMs);
    facts.push({
      label: t('trajectory.detail.environmentSetup'),
      value:
        phase.environmentStatus === 'failed'
          ? `${duration} · ${t('trajectory.phase.failed')}`
          : duration,
    });
  }
  const breakdown = buildTurnPhaseBreakdown(turn, requestRecordsAvailable);
  if (breakdown) {
    const legendText = breakdown.segments
      .map(
        (segment) =>
          `${segmentLabel(segment.kind, t)} ${formatDuration(segment.durationMs)}`,
      )
      .join(' · ');
    facts.push({
      label: t('trajectory.detail.phaseBreakdown'),
      wide: true,
      text: legendText,
      value: (
        <>
          <span
            className={classes.phaseBar}
            data-testid="trajectory-turn-phase-bar"
            role="img"
            aria-label={legendText}
          >
            {breakdown.segments.map((segment) => (
              <i
                key={segment.kind}
                className={classes.phaseSegment}
                data-testid={`trajectory-phase-segment-${segment.kind}`}
                data-phase-kind={segment.kind}
                data-error={segment.failed ? 'true' : undefined}
                style={{ width: `${segment.widthPct}%` }}
                title={`${segmentLabel(segment.kind, t)}: ${formatDuration(segment.durationMs)}`}
              />
            ))}
          </span>
          <span className={classes.phaseLegend}>
            {breakdown.segments.map((segment) => (
              <span key={segment.kind} className={classes.phaseLegendItem}>
                <i
                  className={classes.phaseDot}
                  data-phase-kind={segment.kind}
                  data-error={segment.failed ? 'true' : undefined}
                  aria-hidden="true"
                />
                {segmentLabel(segment.kind, t)}{' '}
                {formatDuration(segment.durationMs)}
              </span>
            ))}
          </span>
        </>
      ),
    });
  }
  return facts;
}

export function phaseRowContent(
  row: TrajectoryPhaseRow,
  t: PhaseTranslate,
  language: string,
  formatClock: (epochMs: number, language: string) => string,
): {
  status?: 'failed';
  facts: PhaseDetailFact[];
  sections: PhaseDetailSection[];
} {
  const { startedAt, durationMs } = row.timing;
  const endAt = startedAt + durationMs;
  return {
    ...(row.status === 'failed' ? { status: 'failed' as const } : {}),
    facts: [
      {
        label: t('trajectory.inspector.status'),
        value: t(
          row.status === 'failed'
            ? 'trajectory.phase.status.failed'
            : 'trajectory.phase.status.ready',
        ),
      },
      {
        label: t('trajectory.inspector.duration'),
        value: formatDuration(durationMs),
      },
      {
        label: t('trajectory.inspector.start'),
        value: formatClock(startedAt, language),
      },
      {
        label: t('trajectory.inspector.end'),
        value: formatClock(endAt, language),
      },
    ],
    sections: row.turnId
      ? [
          {
            key: 'ids',
            label: t('trajectory.detail.identifiers'),
            collapsed: true,
            fields: [[t('trajectory.inspector.turnId'), row.turnId]],
          },
        ]
      : [],
  };
}
