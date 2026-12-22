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

export interface PhaseBarClasses {
  phaseBar: string;
  phaseSegment: string;
  phaseLegend: string;
  phaseLegendItem: string;
  phaseDot: string;
}

export interface TurnPhaseSegment {
  kind: 'dispatch' | 'claim' | 'queue' | 'environment' | 'harness' | 'model';
  durationMs: number;
  widthPct: number;
  failed?: boolean;
  /**
   * Segments fully contained inside this one (currently environment setup
   * inside dispatch wait). They share the parent's wall-clock span and must
   * not add width on top of it.
   */
  nested?: TurnPhaseSegment[];
}

export interface TurnPhaseBreakdown {
  totalMs: number;
  segments: TurnPhaseSegment[];
}

/**
 * Compact trailing note for `TurnHeaderRow`. Shown only when environment setup
 * or dispatch/claim/queue wait reaches 1 s, keeping normal fast turns
 * completely unchanged.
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
  const waitMs =
    phaseTimings.dispatchWaitMs !== undefined
      ? phaseTimings.dispatchWaitMs
      : phaseTimings.claimWaitMs !== undefined ||
          phaseTimings.harnessQueueWaitMs !== undefined
        ? (phaseTimings.claimWaitMs ?? 0) +
          (phaseTimings.harnessQueueWaitMs ?? 0)
        : undefined;
  if (waitMs !== undefined && waitMs >= TURN_PHASE_NOTE_THRESHOLD_MS) {
    parts.push(
      t('trajectory.turnPhase.dispatch', {
        duration: formatDuration(waitMs),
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

  const wallMs =
    phase.wallMs !== undefined && phase.wallMs > 0 ? phase.wallMs : undefined;
  type PendingSegment = Omit<TurnPhaseSegment, 'widthPct' | 'nested'> & {
    nested?: PendingSegment[];
  };
  let raw: PendingSegment[] = [];

  const hasP1Schedule =
    (phase.claimWaitMs !== undefined && phase.claimWaitMs > 0) ||
    (phase.harnessQueueWaitMs !== undefined && phase.harnessQueueWaitMs > 0) ||
    (phase.harnessExecutionMs !== undefined && phase.harnessExecutionMs > 0);

  if (hasP1Schedule) {
    if (phase.claimWaitMs !== undefined && phase.claimWaitMs > 0) {
      raw.push({ kind: 'claim', durationMs: phase.claimWaitMs });
    }
    if (
      phase.harnessQueueWaitMs !== undefined &&
      phase.harnessQueueWaitMs > 0
    ) {
      raw.push({ kind: 'queue', durationMs: phase.harnessQueueWaitMs });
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
    if (requestRecordsAvailable !== false && turn.requestMs > 0) {
      raw.push({ kind: 'model', durationMs: turn.requestMs });
    } else if (
      phase.harnessExecutionMs !== undefined &&
      phase.harnessExecutionMs > 0
    ) {
      raw.push({ kind: 'harness', durationMs: phase.harnessExecutionMs });
    }
  } else {
    let dispatchMs =
      phase.dispatchWaitMs !== undefined && phase.dispatchWaitMs > 0
        ? phase.dispatchWaitMs
        : undefined;
    let environmentMs =
      phase.environmentProvisionMs !== undefined &&
      phase.environmentProvisionMs > 0
        ? phase.environmentProvisionMs
        : undefined;
    if (
      wallMs !== undefined &&
      dispatchMs !== undefined &&
      dispatchMs > wallMs
    ) {
      dispatchMs = undefined;
    }
    if (
      wallMs !== undefined &&
      environmentMs !== undefined &&
      environmentMs > wallMs
    ) {
      environmentMs = undefined;
    }
    if (
      dispatchMs !== undefined &&
      environmentMs !== undefined &&
      environmentMs > dispatchMs
    ) {
      // Environment provisioning cannot extend outside dispatch wait; omit the
      // inconsistent interval instead of stacking it and exceeding wall time.
      environmentMs = undefined;
    }
    const environment: PendingSegment | undefined =
      environmentMs !== undefined
        ? {
            kind: 'environment',
            durationMs: environmentMs,
            ...(phase.environmentStatus === 'failed' ? { failed: true } : {}),
          }
        : undefined;
    if (dispatchMs !== undefined) {
      // Environment provisioning happens while the turn waits for its harness
      // (accepted -> agent started), so it is a subset of that wait rather than
      // an extra wall-clock span.
      raw.push({
        kind: 'dispatch',
        durationMs: dispatchMs,
        ...(environment ? { nested: [environment] } : {}),
      });
    } else if (environment) {
      raw.push(environment);
    }
    const hasPhaseSubsegment = raw.length > 0;
    if (
      requestRecordsAvailable !== false &&
      turn.requestMs > 0 &&
      (hasPhaseSubsegment || wallMs !== undefined)
    ) {
      raw.push({ kind: 'model', durationMs: turn.requestMs });
    }
  }

  if (raw.length === 0) return undefined;
  if (wallMs !== undefined) {
    raw = raw.filter((segment) => segment.durationMs <= wallMs);
    // Inconsistent overlapping phases are dropped from the end (unattributed
    // model time first) so the bar never claims more than the displayed wall.
    while (
      raw.length > 0 &&
      raw.reduce((total, segment) => total + segment.durationMs, 0) > wallMs
    ) {
      raw.pop();
    }
    if (raw.length === 0) return undefined;
  }
  const sum = raw.reduce((total, segment) => total + segment.durationMs, 0);
  const totalMs = wallMs ?? sum;
  if (!(totalMs > 0)) return undefined;

  const withWidth = (segment: PendingSegment): TurnPhaseSegment => {
    const { nested, ...rest } = segment;
    return {
      ...rest,
      widthPct: (segment.durationMs / totalMs) * 100,
      ...(nested ? { nested: nested.map((child) => withWidth(child)) } : {}),
    };
  };
  return {
    totalMs,
    segments: raw.map((segment) => withWidth(segment)),
  };
}

function flattenSegments(
  segments: readonly TurnPhaseSegment[],
): TurnPhaseSegment[] {
  return segments.flatMap((segment) => [
    segment,
    ...flattenSegments(segment.nested ?? []),
  ]);
}

function segmentLabel(
  kind: TurnPhaseSegment['kind'],
  t: PhaseTranslate,
): string {
  switch (kind) {
    case 'dispatch':
      return t('trajectory.detail.dispatchWait');
    case 'claim':
      return t('trajectory.detail.claimWait');
    case 'queue':
      return t('trajectory.detail.harnessQueueWait');
    case 'environment':
      return t('trajectory.detail.environmentSetup');
    case 'harness':
      return t('trajectory.detail.harnessExecution');
    case 'model':
      return t('trajectory.detail.modelTime');
  }
}

export function turnPhaseFacts(
  turn: TrajectoryTurn,
  t: PhaseTranslate,
  requestRecordsAvailable: boolean | undefined,
  classes: PhaseBarClasses,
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
  if (phase.claimWaitMs !== undefined) {
    facts.push({
      label: t('trajectory.detail.claimWait'),
      value: formatDuration(phase.claimWaitMs),
    });
  }
  if (phase.harnessQueueWaitMs !== undefined) {
    facts.push({
      label: t('trajectory.detail.harnessQueueWait'),
      value: formatDuration(phase.harnessQueueWaitMs),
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
  if (phase.harnessExecutionMs !== undefined) {
    facts.push({
      label: t('trajectory.detail.harnessExecution'),
      value: formatDuration(phase.harnessExecutionMs),
    });
  }
  if (phase.dispatchAttempts !== undefined) {
    facts.push({
      label: t('trajectory.detail.dispatchAttempts'),
      value: String(phase.dispatchAttempts),
    });
  }
  const breakdown = buildTurnPhaseBreakdown(turn, requestRecordsAvailable);
  if (breakdown) {
    const legendSegments = flattenSegments(breakdown.segments);
    const legendText = legendSegments
      .map(
        (segment) =>
          `${segmentLabel(segment.kind, t)} ${formatDuration(segment.durationMs)}`,
      )
      .join(' · ');
    const renderSegment = (
      segment: TurnPhaseSegment,
      parentWidthPct: number | undefined,
      nested: boolean,
    ) => (
      <i
        key={`${nested ? 'nested-' : ''}${segment.kind}`}
        className={classes.phaseSegment}
        data-testid={`trajectory-phase-segment-${segment.kind}`}
        data-phase-kind={segment.kind}
        data-nested={nested ? 'true' : undefined}
        data-error={segment.failed ? 'true' : undefined}
        style={{
          width: `${
            parentWidthPct && parentWidthPct > 0
              ? (segment.widthPct / parentWidthPct) * 100
              : segment.widthPct
          }%`,
        }}
        title={`${segmentLabel(segment.kind, t)}: ${formatDuration(segment.durationMs)}`}
      >
        {segment.nested?.map((child) =>
          renderSegment(child, segment.widthPct, true),
        )}
      </i>
    );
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
            {breakdown.segments.map((segment) =>
              renderSegment(segment, undefined, false),
            )}
          </span>
          <span className={classes.phaseLegend}>
            {legendSegments.map((segment) => (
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
