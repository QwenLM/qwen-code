/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { normalizeTranscriptTraceId } from '@qwen-code/sdk-protocol';
import type { DaemonTranscriptToolPhaseBreakdown } from '@qwen-code/sdk/daemon';
import { formatDuration } from '../messages/StatsMessage';
import type { TrajectoryToolRow } from '../../trajectory/types';
import type {
  PhaseBarClasses,
  PhaseDetailFact,
  PhaseTranslate,
} from './turn-phase-detail';

export type TraceUrlBuilder = (traceId: string) => string | undefined;

export const TOOL_OVERHEAD_NOTE_THRESHOLD_MS = 1000;

export type ToolPhaseSegmentKind =
  | 'approval'
  | 'runtime'
  | 'broker'
  | 'execution'
  | 'delivery';

export interface ToolPhaseSegment {
  kind: ToolPhaseSegmentKind;
  durationMs: number;
  widthPct: number;
}

export interface ToolPhaseBreakdownModel {
  totalMs: number;
  segments: ToolPhaseSegment[];
}

/**
 * Validates `traceId` and invokes the optional host callback, accepting only
 * absolute `http:` or `https:` URLs. Rejects `javascript:`, `data:`,
 * `vbscript:`, relative paths, protocol-relative URLs, and malformed values.
 */
export function resolveSafeTraceUrl(
  traceId: string | undefined,
  buildTraceUrl: TraceUrlBuilder | undefined,
): string | undefined {
  if (!buildTraceUrl) return undefined;
  const canonicalTraceId = normalizeTranscriptTraceId(traceId);
  if (!canonicalTraceId) return undefined;
  let candidate: string | undefined;
  try {
    candidate = buildTraceUrl(canonicalTraceId);
  } catch {
    return undefined;
  }
  if (typeof candidate !== 'string') return undefined;
  const trimmed = candidate.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return undefined;
    }
    return parsed.href;
  } catch {
    return undefined;
  }
}

function recordedNonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

export function toolOverheadMs(
  breakdown: DaemonTranscriptToolPhaseBreakdown | undefined,
): number {
  if (!breakdown) return 0;
  return (
    (recordedNonNegative(breakdown.approvalWaitMs) ?? 0) +
    (recordedNonNegative(breakdown.runtimeWaitMs) ?? 0) +
    (recordedNonNegative(breakdown.brokerDispatchMs) ?? 0) +
    (recordedNonNegative(breakdown.deliveryMs) ?? 0)
  );
}

/**
 * Compact trailing note for `RecordRow` on tool rows. Shown only when recorded
 * non-execution component overhead reaches 1 s, keeping the list compact.
 */
export function formatToolOverheadNote(
  breakdown: DaemonTranscriptToolPhaseBreakdown | undefined,
  t: PhaseTranslate,
): string | undefined {
  const overhead = toolOverheadMs(breakdown);
  if (overhead < TOOL_OVERHEAD_NOTE_THRESHOLD_MS) return undefined;
  return t('trajectory.toolPhase.overhead', {
    duration: formatDuration(overhead),
  });
}

export function buildToolPhaseBreakdown(
  executionDurationMs: number | undefined,
  breakdown: DaemonTranscriptToolPhaseBreakdown | undefined,
): ToolPhaseBreakdownModel | undefined {
  if (!breakdown) return undefined;

  const nonExec: Array<{ kind: ToolPhaseSegmentKind; durationMs: number }> = [];
  const approval = recordedNonNegative(breakdown.approvalWaitMs);
  if (approval !== undefined && approval > 0) {
    nonExec.push({ kind: 'approval', durationMs: approval });
  }
  const runtime = recordedNonNegative(breakdown.runtimeWaitMs);
  if (runtime !== undefined && runtime > 0) {
    nonExec.push({ kind: 'runtime', durationMs: runtime });
  }
  const broker = recordedNonNegative(breakdown.brokerDispatchMs);
  if (broker !== undefined && broker > 0) {
    nonExec.push({ kind: 'broker', durationMs: broker });
  }
  const delivery = recordedNonNegative(breakdown.deliveryMs);
  if (delivery !== undefined && delivery > 0) {
    nonExec.push({ kind: 'delivery', durationMs: delivery });
  }
  if (nonExec.length === 0) return undefined;

  const raw: Array<{ kind: ToolPhaseSegmentKind; durationMs: number }> = [];
  for (const segment of nonExec) {
    if (segment.kind !== 'delivery') raw.push(segment);
  }
  const exec = recordedNonNegative(executionDurationMs);
  if (exec !== undefined && exec > 0) {
    raw.push({ kind: 'execution', durationMs: exec });
  }
  for (const segment of nonExec) {
    if (segment.kind === 'delivery') raw.push(segment);
  }

  const totalMs = raw.reduce((sum, segment) => sum + segment.durationMs, 0);
  if (!(totalMs > 0)) return undefined;

  return {
    totalMs,
    segments: raw.map((segment) => ({
      ...segment,
      widthPct: (segment.durationMs / totalMs) * 100,
    })),
  };
}

function toolSegmentLabel(
  kind: ToolPhaseSegmentKind,
  t: PhaseTranslate,
): string {
  switch (kind) {
    case 'approval':
      return t('trajectory.detail.approvalWait');
    case 'runtime':
      return t('trajectory.detail.runtimeWait');
    case 'broker':
      return t('trajectory.detail.brokerDispatch');
    case 'execution':
      return t('trajectory.detail.toolExecution');
    case 'delivery':
      return t('trajectory.detail.resultDelivery');
  }
}

export function toolPhaseFact(
  row: TrajectoryToolRow,
  t: PhaseTranslate,
  classes: PhaseBarClasses,
): PhaseDetailFact | undefined {
  const breakdown = buildToolPhaseBreakdown(
    row.timing?.durationMs,
    row.phaseBreakdown,
  );
  if (!breakdown) return undefined;

  const legendText = breakdown.segments
    .map(
      (segment) =>
        `${toolSegmentLabel(segment.kind, t)} ${formatDuration(segment.durationMs)}`,
    )
    .join(' · ');

  return {
    label: t('trajectory.detail.phaseBreakdown'),
    wide: true,
    text: legendText,
    value: (
      <>
        <span
          className={classes.phaseBar}
          data-testid="trajectory-tool-phase-bar"
          role="img"
          aria-label={legendText}
        >
          {breakdown.segments.map((segment) => (
            <i
              key={segment.kind}
              className={classes.phaseSegment}
              data-testid={`trajectory-tool-phase-segment-${segment.kind}`}
              data-phase-kind={segment.kind}
              style={{ width: `${segment.widthPct}%` }}
              title={`${toolSegmentLabel(segment.kind, t)}: ${formatDuration(segment.durationMs)}`}
            />
          ))}
        </span>
        <span className={classes.phaseLegend}>
          {breakdown.segments.map((segment) => (
            <span key={segment.kind} className={classes.phaseLegendItem}>
              <i
                className={classes.phaseDot}
                data-phase-kind={segment.kind}
                aria-hidden="true"
              />
              {toolSegmentLabel(segment.kind, t)}{' '}
              {formatDuration(segment.durationMs)}
            </span>
          ))}
        </span>
      </>
    ),
  };
}
