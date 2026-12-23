/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonEvent } from '@qwen-code/sdk/daemon';
import type { TrajectorySummarySupplement } from '../../trajectory/summarizeTrajectory';
import type {
  ManagedAgentProvider,
  ManagedAgentRequestOptions,
  ManagedAgentSessionEvent,
  ManagedDiagnosticStats,
  ManagedModelTelemetryAttempt,
  ManagedSessionModelTelemetry,
} from './managed-agent-provider';

export type { TrajectorySummarySupplement };

export interface ManagedTrajectoryStatsSummary {
  readonly requestRecordsAvailable: boolean;
  readonly supplement?: TrajectorySummarySupplement;
}

type ManagedStatisticsSnapshot = NonNullable<
  ManagedDiagnosticStats['statistics']
>;
type ManagedRecentSample = ManagedStatisticsSnapshot['recent'][number];

function isUsableStats(
  stats: ManagedDiagnosticStats | undefined,
): stats is ManagedDiagnosticStats & { statistics: ManagedStatisticsSnapshot } {
  return Boolean(
    stats &&
      stats.schemaVersion === 1 &&
      (stats.availability === 'available' ||
        stats.availability === 'partial') &&
      Boolean(stats.statistics),
  );
}

/**
 * Reads the Managed session's diagnostic model statistics without letting
 * transient or unauthorized failures break transcript rendering.
 */
export async function readManagedTrajectoryModelTelemetry(
  provider: ManagedAgentProvider,
  sessionId: string,
  request: ManagedAgentRequestOptions,
): Promise<ManagedSessionModelTelemetry | undefined> {
  if (typeof provider.diagnostics?.getModelTelemetry !== 'function') {
    return undefined;
  }
  try {
    const telemetry = await provider.diagnostics.getModelTelemetry(
      sessionId,
      request,
    );
    if (
      !telemetry ||
      telemetry.schemaVersion !== 1 ||
      telemetry.sessionId !== sessionId ||
      !Array.isArray(telemetry.attempts)
    ) {
      return undefined;
    }
    return telemetry;
  } catch {
    return undefined;
  }
}

const INTERNAL_TELEMETRY_PROMPT_IDS: ReadonlySet<string> = new Set([
  'prompt_suggestion',
  'forked_query',
  'speculation',
]);

function isInternalTelemetryPromptId(promptId: string | undefined): boolean {
  if (!promptId) return false;
  return (
    INTERNAL_TELEMETRY_PROMPT_IDS.has(promptId) ||
    promptId.startsWith('side-query:')
  );
}

function nonNegativeSafeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function attemptUsageFrame(
  sessionId: string,
  attempt: ManagedModelTelemetryAttempt,
): DaemonEvent | undefined {
  const inputTokens = nonNegativeSafeInt(attempt.inputTokens);
  const outputTokens = nonNegativeSafeInt(attempt.outputTokens);
  if (inputTokens === undefined && outputTokens === undefined) {
    return undefined;
  }
  const cachedReadTokens = nonNegativeSafeInt(attempt.cachedTokens);
  const reasoningTokens = nonNegativeSafeInt(attempt.thoughtsTokens);
  return {
    v: 1,
    type: 'session_update',
    data: {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: {
          'qwen.session.recordId': attempt.executionId,
          usage: {
            ...(inputTokens !== undefined ? { inputTokens } : {}),
            ...(outputTokens !== undefined ? { outputTokens } : {}),
            ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
            ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
          },
        },
      },
    },
  };
}

function attemptTimingFrame(
  sessionId: string,
  attempt: ManagedModelTelemetryAttempt,
): DaemonEvent {
  const durationMs = nonNegativeSafeInt(attempt.durationMs) ?? 0;
  const startedAt =
    nonNegativeSafeInt(attempt.startedAt) ??
    Math.max(0, attempt.at - durationMs);
  const ttftMs = nonNegativeSafeInt(attempt.ttftMs);
  const firstVisibleOffsetMs = nonNegativeSafeInt(attempt.firstVisibleOffsetMs);
  const status: 'ok' | 'error' = attempt.outcome === 'success' ? 'ok' : 'error';
  return {
    v: 1,
    type: 'session_update',
    data: {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: {
          'qwen.session.recordId': attempt.executionId,
          timing: {
            kind: 'request',
            executionId: attempt.executionId,
            model: attempt.model,
            durationMs,
            startedAt,
            ...(ttftMs !== undefined ? { ttftMs } : {}),
            ...(firstVisibleOffsetMs !== undefined &&
            firstVisibleOffsetMs <= durationMs
              ? { firstVisibleOffsetMs }
              : {}),
            status,
          },
        },
      },
    },
  };
}

export async function readManagedTrajectoryStats(
  provider: ManagedAgentProvider,
  sessionId: string,
  request: ManagedAgentRequestOptions,
): Promise<ManagedDiagnosticStats | undefined> {
  const getStatistics = provider.diagnostics?.getStatistics;
  if (!getStatistics) return undefined;
  try {
    const stats = await getStatistics(sessionId, request);
    if (stats.sessionId !== sessionId) return undefined;
    return stats;
  } catch {
    return undefined;
  }
}

/**
 * Extracts session-level summary metrics recorded by `session-stats/query` so
 * the shared trajectory summary bar displays measured model latency, request
 * count, and input/output tokens whenever the loaded window covers the whole
 * session.
 */
export function managedStatsSummarySupplement(
  stats: ManagedDiagnosticStats | undefined,
): ManagedTrajectoryStatsSummary {
  if (!isUsableStats(stats)) {
    return { requestRecordsAvailable: false };
  }
  const { statistics } = stats;
  const bucket =
    statistics.sources.main.requests.total > 0
      ? statistics.sources.main
      : statistics.totals;
  if (bucket.requests.total <= 0) {
    return { requestRecordsAvailable: true };
  }
  const inputReports = bucket.usageKnown.prompt;
  const outputReports = bucket.usageKnown.candidates;
  const hasKnownTokens = inputReports > 0 || outputReports > 0;
  const tokens: TrajectorySummarySupplement['tokens'] = hasKnownTokens
    ? {
        input: bucket.tokens.prompt,
        output: bucket.tokens.candidates,
        ...(bucket.usageKnown.cached > 0
          ? { cached: bucket.tokens.cached }
          : {}),
        reports: Math.max(bucket.usageKnown.total, inputReports, outputReports),
        inputReports,
        outputReports,
        complete: Math.min(inputReports, outputReports),
      }
    : undefined;
  return {
    requestRecordsAvailable: true,
    supplement: {
      mainRequestMs: bucket.latencyMs,
      requestCount: bucket.requests.total,
      requestFailures: Math.max(
        0,
        bucket.requests.total - bucket.requests.success,
      ),
      ...(tokens ? { tokens } : {}),
    },
  };
}

function resolveModelLabel(
  statistics: ManagedStatisticsSnapshot,
  modelKey: string,
): string {
  const match = statistics.models.find((entry) => entry.key === modelKey);
  if (match?.name) {
    return match.nameTruncated ? `${match.name}…` : match.name;
  }
  return modelKey.slice(0, 12);
}

function requestTimingFrame(
  sessionId: string,
  statistics: ManagedStatisticsSnapshot,
  sample: ManagedRecentSample,
  override?: {
    readonly recordId?: string;
    readonly subagentId?: string;
  },
): DaemonEvent {
  const startedAt = Math.max(0, sample.at - sample.durationMs);
  const model = resolveModelLabel(statistics, sample.modelKey);
  const status: 'ok' | 'error' = sample.outcome === 'success' ? 'ok' : 'error';
  return {
    v: 1,
    type: 'session_update',
    data: {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: {
          'qwen.session.recordId': override?.recordId ?? sample.executionId,
          timing: {
            kind: 'request',
            executionId: sample.executionId,
            ...(override?.subagentId !== undefined
              ? { subagentId: override.subagentId }
              : {}),
            model,
            durationMs: sample.durationMs,
            startedAt,
            ...(sample.ttftMs !== null && sample.ttftMs >= 0
              ? { ttftMs: sample.ttftMs }
              : {}),
            status,
          },
        },
      },
    },
  };
}

function singleRequestUsageFrame(
  sessionId: string,
  statistics: ManagedStatisticsSnapshot,
  sample: ManagedRecentSample,
): DaemonEvent | undefined {
  if (statistics.samplesTruncated || sample.source !== 'main') return undefined;
  const main = statistics.sources.main;
  if (main.requests.total !== 1) return undefined;
  if (main.usageKnown.prompt !== 1 || main.usageKnown.candidates !== 1) {
    return undefined;
  }
  return {
    v: 1,
    type: 'session_update',
    data: {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: {
          usage: {
            inputTokens: main.tokens.prompt,
            outputTokens: main.tokens.candidates,
            ...(main.usageKnown.cached > 0
              ? { cachedReadTokens: main.tokens.cached }
              : {}),
          },
        },
      },
    },
  };
}

export interface PositionedRequestFrame {
  /** Index in the emitted `events` array after which to insert these frames. */
  readonly afterEventIndex: number;
  readonly startedAt: number;
  readonly frames: readonly DaemonEvent[];
}

/**
 * Projects `statistics.recent[]` into positioned request timing frames aligned
 * with the transcript page's recorded event timestamps.
 *
 * Requests are partitioned across pages by start time: an older page owns
 * [pageMin, newerPageMinAt) when the next newer page's lower bound is known,
 * the newest page owns [pageMin, +inf), and a cold history page without a
 * cached newer bound falls back to its own [pageMin, pageMax] window. All
 * retained samples are emitted when the session fits in one page.
 */
export function planManagedRequestTimingInsertions(
  sessionId: string,
  stats: ManagedDiagnosticStats | undefined,
  transcriptEvents: readonly ManagedAgentSessionEvent[],
  emittedIndexByTranscriptIndex: ReadonlyMap<number, number>,
  options: {
    isLatestPage: boolean;
    hasMore: boolean;
    newerPageMinAt?: number;
    modelTelemetry?: ManagedSessionModelTelemetry | null;
  },
): PositionedRequestFrame[] {
  if (transcriptEvents.length === 0) return [];

  const timedEvents: Array<{
    at: number;
    emittedIndex: number;
    isTurnStart: boolean;
  }> = [];
  for (let i = 0; i < transcriptEvents.length; i += 1) {
    const emittedIndex = emittedIndexByTranscriptIndex.get(i);
    if (emittedIndex === undefined) continue;
    const ev = transcriptEvents[i]!;
    if (typeof ev.at !== 'number' || !Number.isFinite(ev.at) || ev.at <= 0) {
      continue;
    }
    timedEvents.push({
      at: ev.at,
      emittedIndex,
      isTurnStart: ev.type === 'accepted',
    });
  }
  if (timedEvents.length === 0) return [];

  const pageMinAt = timedEvents.reduce(
    (min, entry) => Math.min(min, entry.at),
    timedEvents[0]!.at,
  );
  const pageMaxAt = timedEvents.reduce(
    (max, entry) => Math.max(max, entry.at),
    timedEvents[0]!.at,
  );
  const firstTurnStart = timedEvents.find((entry) => entry.isTurnStart);
  const singlePageSession = options.isLatestPage && !options.hasMore;

  const isOwnedByPage = (startedAt: number): boolean => {
    if (singlePageSession) return true;
    return (
      startedAt >= pageMinAt &&
      (options.newerPageMinAt !== undefined
        ? startedAt < options.newerPageMinAt
        : options.isLatestPage
          ? true
          : startedAt <= pageMaxAt)
    );
  };

  const resolveAnchor = (startedAt: number): number => {
    let anchor: number | undefined;
    for (const entry of timedEvents) {
      if (entry.at <= startedAt) {
        anchor = entry.emittedIndex;
      }
    }
    if (anchor === undefined) {
      return firstTurnStart
        ? firstTurnStart.emittedIndex
        : timedEvents[0]!.emittedIndex;
    }
    if (
      firstTurnStart &&
      anchor < firstTurnStart.emittedIndex &&
      singlePageSession
    ) {
      return firstTurnStart.emittedIndex;
    }
    return anchor;
  };

  const telemetry = options.modelTelemetry;
  const usableTelemetryAttempts =
    telemetry &&
    telemetry.schemaVersion === 1 &&
    telemetry.sessionId === sessionId &&
    Array.isArray(telemetry.attempts)
      ? telemetry.attempts
      : [];
  const suppressedExecutionIds = new Set<string>();
  const telemetryMainAttempts: ManagedModelTelemetryAttempt[] = [];
  for (const attempt of usableTelemetryAttempts) {
    if (isInternalTelemetryPromptId(attempt.promptId)) {
      suppressedExecutionIds.add(attempt.executionId);
      continue;
    }
    if (attempt.source === 'main') {
      telemetryMainAttempts.push(attempt);
    }
  }

  if (telemetryMainAttempts.length > 0) {
    const insertions: PositionedRequestFrame[] = [];
    const emittedExecutionIds = new Set<string>();
    for (const attempt of telemetryMainAttempts) {
      emittedExecutionIds.add(attempt.executionId);
      const startedAt =
        nonNegativeSafeInt(attempt.startedAt) ??
        Math.max(0, attempt.at - (nonNegativeSafeInt(attempt.durationMs) ?? 0));
      if (!isOwnedByPage(startedAt)) continue;
      const frames: DaemonEvent[] = [attemptTimingFrame(sessionId, attempt)];
      const usage = attemptUsageFrame(sessionId, attempt);
      if (usage) frames.push(usage);
      insertions.push({
        afterEventIndex: resolveAnchor(startedAt),
        startedAt,
        frames,
      });
    }
    if (isUsableStats(stats)) {
      const { statistics } = stats;
      for (const sample of statistics.recent) {
        if (
          sample.source !== 'main' ||
          emittedExecutionIds.has(sample.executionId) ||
          suppressedExecutionIds.has(sample.executionId)
        ) {
          continue;
        }
        const startedAt = Math.max(0, sample.at - sample.durationMs);
        if (!isOwnedByPage(startedAt)) continue;
        insertions.push({
          afterEventIndex: resolveAnchor(startedAt),
          startedAt,
          frames: [requestTimingFrame(sessionId, statistics, sample)],
        });
      }
    }
    insertions.sort((a, b) => a.startedAt - b.startedAt);
    return insertions;
  }

  if (!isUsableStats(stats)) return [];
  const { statistics } = stats;
  const mainSamples = statistics.recent.filter(
    (sample) =>
      sample.source === 'main' &&
      !suppressedExecutionIds.has(sample.executionId),
  );
  if (mainSamples.length === 0) return [];

  const sorted = [...mainSamples].sort((a, b) => {
    const startA = Math.max(0, a.at - a.durationMs);
    const startB = Math.max(0, b.at - b.durationMs);
    return startA - startB || a.at - b.at;
  });

  const insertions: PositionedRequestFrame[] = [];

  for (const sample of sorted) {
    const startedAt = Math.max(0, sample.at - sample.durationMs);
    if (!isOwnedByPage(startedAt)) continue;
    const frames: DaemonEvent[] = [
      requestTimingFrame(sessionId, statistics, sample),
    ];
    const usage = singleRequestUsageFrame(sessionId, statistics, sample);
    if (usage) frames.push(usage);
    insertions.push({
      afterEventIndex: resolveAnchor(startedAt),
      startedAt,
      frames,
    });
  }

  return insertions;
}

/**
 * Projects a child session's main-source `statistics.recent[]` into depth-1
 * subagent request timing frames anchored against the child's emitted frames.
 * Requests that precede the first emitted child event (or belong to a child
 * with no emitted blocks, such as an immediate failure) anchor at `-1` so they
 * sit immediately after the spawning parent tool call. Never emits usage
 * frames, keeping child token counts off main-session rows.
 */
export function planManagedSubagentRequestTimingInsertions(
  parentSessionId: string,
  subagentId: string,
  recordIdPrefix: string,
  stats: ManagedDiagnosticStats | undefined,
  childTranscriptEvents: readonly ManagedAgentSessionEvent[],
  emittedIndexByTranscriptIndex: ReadonlyMap<number, number>,
): PositionedRequestFrame[] {
  if (!isUsableStats(stats)) return [];
  const { statistics } = stats;
  const mainSamples = statistics.recent.filter(
    (sample) => sample.source === 'main',
  );
  if (mainSamples.length === 0) return [];

  const timedEvents: Array<{ at: number; emittedIndex: number }> = [];
  for (let i = 0; i < childTranscriptEvents.length; i += 1) {
    const emittedIndex = emittedIndexByTranscriptIndex.get(i);
    if (emittedIndex === undefined) continue;
    const ev = childTranscriptEvents[i]!;
    if (typeof ev.at !== 'number' || !Number.isFinite(ev.at) || ev.at <= 0) {
      continue;
    }
    timedEvents.push({ at: ev.at, emittedIndex });
  }

  const sorted = [...mainSamples].sort((a, b) => {
    const startA = Math.max(0, a.at - a.durationMs);
    const startB = Math.max(0, b.at - b.durationMs);
    return startA - startB || a.at - b.at;
  });

  const insertions: PositionedRequestFrame[] = [];
  for (const sample of sorted) {
    const startedAt = Math.max(0, sample.at - sample.durationMs);
    let anchor = -1;
    for (const entry of timedEvents) {
      if (entry.at <= startedAt) {
        anchor = entry.emittedIndex;
      }
    }
    insertions.push({
      afterEventIndex: anchor,
      startedAt,
      frames: [
        requestTimingFrame(parentSessionId, statistics, sample, {
          recordId: `${recordIdPrefix}:${encodeURIComponent(sample.executionId)}`,
          subagentId,
        }),
      ],
    });
  }
  return insertions;
}
