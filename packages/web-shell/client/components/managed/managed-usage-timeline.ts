/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  SessionUsageExecutionSpan,
  SessionUsagePanelSnapshot,
} from '../artifacts/tokenUsageTotals';
import type {
  ManagedPlatformWaitSummary,
  ManagedTurnTimelineSnapshot,
  ManagedTurnTimelineSpanKind,
  ManagedTurnTimelineTurnSummary,
  ManagedUsageTimelineLabels,
  ManagedUsageTimelineProjection,
} from './managed-usage-timeline-types';

const MAX_SAFE_TIMESTAMP_MS = 8.64e15;
const MAX_LABEL_LENGTH = 128;
const MAX_IDENTIFIER_LENGTH = 256;
const VALID_KINDS = new Set<ManagedTurnTimelineSpanKind>([
  'model',
  'tool',
  'agent',
  'wait',
]);

function hasControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function sanitizeOptionalText(
  value: unknown,
  maxLength: number = MAX_LABEL_LENGTH,
): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || hasControlCharacters(trimmed)) {
    return undefined;
  }
  return trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed;
}

function sanitizeIdentifier(
  value: unknown,
  maxLength: number = MAX_IDENTIFIER_LENGTH,
): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > maxLength ||
    hasControlCharacters(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

function isValidTimestamp(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= MAX_SAFE_TIMESTAMP_MS
  );
}

function isValidNonNegativeDuration(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= MAX_SAFE_TIMESTAMP_MS
  );
}

function resolveSpanLabel(
  category: string | undefined,
  rawLabel: string | undefined,
  labels?: ManagedUsageTimelineLabels,
): string | undefined {
  if (category === 'approval_wait') {
    const prefix = sanitizeOptionalText(labels?.approvalWait);
    if (prefix && rawLabel) {
      return sanitizeOptionalText(`${prefix} · ${rawLabel}`);
    }
    return rawLabel ?? prefix;
  }
  if (rawLabel) {
    return rawLabel;
  }
  switch (category) {
    case 'setup_or_queue':
      return sanitizeOptionalText(labels?.setupOrQueue);
    case 'model_hook':
      return sanitizeOptionalText(labels?.modelHook);
    case 'model_compression':
      return sanitizeOptionalText(labels?.modelCompression);
    case 'child_agent':
      return sanitizeOptionalText(labels?.childAgent);
    case 'workflow':
      return sanitizeOptionalText(labels?.workflow);
    default:
      return undefined;
  }
}

function projectSpans(
  snapshot: ManagedTurnTimelineSnapshot,
  labels?: ManagedUsageTimelineLabels,
): readonly SessionUsageExecutionSpan[] {
  if (!Array.isArray(snapshot.spans)) {
    return [];
  }
  const seenIds = new Set<string>();
  const projected: SessionUsageExecutionSpan[] = [];

  for (const raw of snapshot.spans) {
    if (!raw || typeof raw !== 'object') {
      continue;
    }
    const id = sanitizeIdentifier(raw.id);
    if (!id || seenIds.has(id)) {
      continue;
    }
    if (
      typeof raw.kind !== 'string' ||
      !VALID_KINDS.has(raw.kind as ManagedTurnTimelineSpanKind)
    ) {
      continue;
    }
    if (!isValidTimestamp(raw.startMs) || !isValidTimestamp(raw.endMs)) {
      continue;
    }
    if (raw.endMs <= raw.startMs) {
      continue;
    }

    const category = sanitizeOptionalText(raw.category);
    const label = resolveSpanLabel(
      category,
      sanitizeOptionalText(raw.label),
      labels,
    );
    const agentId = sanitizeIdentifier(raw.agentId);
    const turnId = sanitizeIdentifier(raw.turnId);

    seenIds.add(id);
    projected.push({
      id,
      kind: raw.kind as ManagedTurnTimelineSpanKind,
      startMs: raw.startMs,
      endMs: raw.endMs,
      ...(label !== undefined ? { label } : {}),
      ...(agentId !== undefined ? { agentId } : {}),
      ...(turnId !== undefined ? { turnId } : {}),
    });
  }

  projected.sort(
    (left, right) =>
      left.startMs - right.startMs ||
      left.endMs - right.endMs ||
      left.id.localeCompare(right.id),
  );
  return projected;
}

function sumNullableDurations(
  values: readonly (number | null)[],
): number | null {
  let hasKnown = false;
  let total = 0;
  for (const value of values) {
    if (value !== null) {
      hasKnown = true;
      total += value;
    }
  }
  return hasKnown ? total : null;
}

function projectTurns(
  snapshot: ManagedTurnTimelineSnapshot,
): readonly ManagedTurnTimelineTurnSummary[] {
  if (!Array.isArray(snapshot.turns)) {
    return [];
  }
  const seenTurnIds = new Set<string>();
  const normalized: ManagedTurnTimelineTurnSummary[] = [];

  for (const raw of snapshot.turns) {
    if (!raw || typeof raw !== 'object') {
      continue;
    }
    const turnId = sanitizeIdentifier(raw.turnId);
    if (!turnId || seenTurnIds.has(turnId)) {
      continue;
    }
    if (!isValidTimestamp(raw.createdAt)) {
      continue;
    }
    const completedAt =
      isValidTimestamp(raw.completedAt) && raw.completedAt >= raw.createdAt
        ? raw.completedAt
        : null;
    const status = sanitizeOptionalText(raw.status) ?? 'UNKNOWN';
    const wallMs = isValidNonNegativeDuration(raw.wallMs) ? raw.wallMs : null;
    const setupWaitMs = isValidNonNegativeDuration(raw.setupWaitMs)
      ? raw.setupWaitMs
      : null;
    const approvalWaitMs = isValidNonNegativeDuration(raw.approvalWaitMs)
      ? raw.approvalWaitMs
      : null;
    const workMs = isValidNonNegativeDuration(raw.workMs) ? raw.workMs : null;

    seenTurnIds.add(turnId);
    normalized.push({
      turnId,
      status,
      createdAt: raw.createdAt,
      completedAt,
      wallMs,
      setupWaitMs,
      approvalWaitMs,
      workMs,
    });
  }

  normalized.sort(
    (left, right) =>
      left.createdAt - right.createdAt ||
      left.turnId.localeCompare(right.turnId),
  );
  return normalized;
}

function emptyPlatformWaitSummary(): ManagedPlatformWaitSummary {
  return {
    availability: 'not_recorded',
    coverageReasons: [],
    truncated: false,
    turnCount: 0,
    completedTurnCount: 0,
    totalWallMs: null,
    totalSetupWaitMs: null,
    totalApprovalWaitMs: null,
    totalWorkMs: null,
    latestTurn: null,
    turns: [],
  };
}

export function projectManagedTurnTimeline(
  snapshot: ManagedTurnTimelineSnapshot | null | undefined,
  labels?: ManagedUsageTimelineLabels,
): ManagedUsageTimelineProjection {
  if (!snapshot || snapshot.schemaVersion !== 1) {
    return {
      executionSpans: [],
      executionSpansTruncated: false,
      platformWaitSummary: emptyPlatformWaitSummary(),
    };
  }

  const executionSpans = projectSpans(snapshot, labels);
  const turns = projectTurns(snapshot);
  const completedTurnCount = turns.filter(
    (turn) => turn.completedAt !== null,
  ).length;
  const coverageReasons = Array.isArray(snapshot.coverageReasons)
    ? Array.from(
        new Set(
          snapshot.coverageReasons
            .map((reason) => sanitizeOptionalText(reason))
            .filter((reason): reason is string => reason !== undefined),
        ),
      )
    : [];

  return {
    executionSpans,
    executionSpansTruncated: Boolean(snapshot.truncated),
    platformWaitSummary: {
      availability: snapshot.availability,
      coverageReasons,
      truncated: Boolean(snapshot.truncated),
      turnCount: turns.length,
      completedTurnCount,
      totalWallMs: sumNullableDurations(turns.map((turn) => turn.wallMs)),
      totalSetupWaitMs: sumNullableDurations(
        turns.map((turn) => turn.setupWaitMs),
      ),
      totalApprovalWaitMs: sumNullableDurations(
        turns.map((turn) => turn.approvalWaitMs),
      ),
      totalWorkMs: sumNullableDurations(turns.map((turn) => turn.workMs)),
      latestTurn: turns.length > 0 ? turns[turns.length - 1] : null,
      turns,
    },
  };
}

export function mergeManagedTimelineIntoPanelSnapshot(
  base: SessionUsagePanelSnapshot,
  timeline: ManagedTurnTimelineSnapshot | null | undefined,
  labels?: ManagedUsageTimelineLabels,
): SessionUsagePanelSnapshot {
  if (
    !timeline ||
    timeline.schemaVersion !== 1 ||
    timeline.sessionId !== base.sessionId
  ) {
    return base;
  }
  const { executionSpans, executionSpansTruncated } =
    projectManagedTurnTimeline(timeline, labels);
  if (executionSpans.length === 0) {
    return base;
  }
  return {
    ...base,
    executionSpans,
    executionSpansTruncated,
  };
}
