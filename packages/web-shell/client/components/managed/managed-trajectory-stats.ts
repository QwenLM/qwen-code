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
  ManagedDiagnosticModelAttempt,
  ManagedDiagnosticStats,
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

const MODEL_ATTEMPTS_PAGE_LIMIT = 200;
const DEFAULT_MODEL_ATTEMPTS_PAGE_BUDGET = 5;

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

export interface ManagedTrajectoryAttemptsRead {
  readonly attempts: ManagedDiagnosticModelAttempt[] | undefined;
  /** True only when the walk completed normally without mid-walk error or invalid response. */
  readonly complete: boolean;
}

/**
 * Walks the paginated `session-model-attempts/query` read surface (newest-first,
 * bounded page budget) to collect durable per-request main-conversation model
 * attempts with full timing and token usage. Reports `complete: false` when the
 * walk terminates early so callers can render collected items without caching
 * an incomplete prefix.
 */
export async function readManagedTrajectoryAttemptsResult(
  provider: ManagedAgentProvider,
  sessionId: string,
  request: ManagedAgentRequestOptions,
  budget = DEFAULT_MODEL_ATTEMPTS_PAGE_BUDGET,
): Promise<ManagedTrajectoryAttemptsRead> {
  const listModelAttempts = provider.diagnostics?.listModelAttempts;
  if (!listModelAttempts) return { attempts: undefined, complete: false };
  const collected: ManagedDiagnosticModelAttempt[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  let complete = false;
  try {
    for (let page = 0; page < budget; page += 1) {
      const answer = await listModelAttempts(sessionId, {
        ...request,
        source: 'main',
        limit: MODEL_ATTEMPTS_PAGE_LIMIT,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      if (answer.schemaVersion !== 1 || answer.sessionId !== sessionId) {
        return {
          attempts: collected.length > 0 ? collected : undefined,
          complete: false,
        };
      }
      if (
        answer.availability === 'unsupported' ||
        answer.availability === 'not_recorded'
      ) {
        return {
          attempts: collected.length > 0 ? collected : undefined,
          complete: false,
        };
      }
      for (const item of answer.items) {
        if (seen.has(item.executionId)) continue;
        seen.add(item.executionId);
        collected.push(item);
      }
      if (!answer.hasMore || !answer.nextCursor) {
        complete = true;
        break;
      }
      cursor = answer.nextCursor;
    }
  } catch {
    if (request.signal?.aborted) {
      return { attempts: undefined, complete: false };
    }
    return {
      attempts: collected.length > 0 ? collected : undefined,
      complete: false,
    };
  }
  return {
    attempts: collected.length > 0 ? collected : undefined,
    complete,
  };
}

export async function readManagedTrajectoryAttempts(
  provider: ManagedAgentProvider,
  sessionId: string,
  request: ManagedAgentRequestOptions,
  budget = DEFAULT_MODEL_ATTEMPTS_PAGE_BUDGET,
): Promise<ManagedDiagnosticModelAttempt[] | undefined> {
  return (
    await readManagedTrajectoryAttemptsResult(
      provider,
      sessionId,
      request,
      budget,
    )
  ).attempts;
}

/**
 * Extracts session-level summary metrics recorded by `session-stats/query` so
 * the shared trajectory summary bar displays measured model latency, request
 * count, and input/output tokens whenever the loaded window covers the whole
 * session.
 */
export function managedStatsSummarySupplement(
  stats: ManagedDiagnosticStats | undefined,
  options?: { hasPersistedAttempts?: boolean },
): ManagedTrajectoryStatsSummary {
  const hasAttempts = options?.hasPersistedAttempts === true;
  if (!isUsableStats(stats)) {
    return { requestRecordsAvailable: hasAttempts };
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
  statistics: ManagedStatisticsSnapshot | undefined,
  modelKey: string,
  sampleModel?: string | null,
): string {
  if (typeof sampleModel === 'string' && sampleModel.trim().length > 0) {
    return sampleModel;
  }
  const match = statistics?.models.find((entry) => entry.key === modelKey);
  if (match?.name) {
    return match.nameTruncated ? `${match.name}…` : match.name;
  }
  return modelKey.slice(0, 12);
}

type TrajectorySample = ManagedRecentSample | ManagedDiagnosticModelAttempt;

function sampleStartedAt(sample: TrajectorySample): number {
  const explicit = sample.startedAt;
  if (
    typeof explicit === 'number' &&
    Number.isSafeInteger(explicit) &&
    explicit >= 0
  ) {
    return explicit;
  }
  return Math.max(0, sample.at - sample.durationMs);
}

function requestTimingFrame(
  sessionId: string,
  statistics: ManagedStatisticsSnapshot | undefined,
  sample: TrajectorySample,
): DaemonEvent {
  const startedAt = sampleStartedAt(sample);
  const model = resolveModelLabel(statistics, sample.modelKey, sample.model);
  const status: 'ok' | 'error' = sample.outcome === 'success' ? 'ok' : 'error';
  const firstVisibleOffsetMs = sample.firstVisibleOffsetMs;
  const turnId = sample.turnId;
  return {
    v: 1,
    type: 'session_update',
    data: {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: {
          'qwen.session.recordId': sample.executionId,
          timing: {
            kind: 'request',
            executionId: sample.executionId,
            model,
            durationMs: sample.durationMs,
            startedAt,
            ...(sample.ttftMs !== null && sample.ttftMs >= 0
              ? { ttftMs: sample.ttftMs }
              : {}),
            ...(typeof firstVisibleOffsetMs === 'number' &&
            firstVisibleOffsetMs >= 0 &&
            firstVisibleOffsetMs <= sample.durationMs
              ? { firstVisibleOffsetMs }
              : {}),
            ...(typeof turnId === 'string' && turnId.length > 0
              ? { promptId: turnId }
              : {}),
            status,
          },
        },
      },
    },
  };
}

function perRequestUsageFrame(
  sessionId: string,
  sample: TrajectorySample,
  allowOutputOnly: boolean,
): DaemonEvent | undefined {
  const hasInput =
    typeof sample.inputTokens === 'number' &&
    Number.isSafeInteger(sample.inputTokens) &&
    sample.inputTokens >= 0;
  const hasOutput =
    typeof sample.outputTokens === 'number' &&
    Number.isSafeInteger(sample.outputTokens) &&
    sample.outputTokens >= 0;
  const hasCached =
    typeof sample.cachedTokens === 'number' &&
    Number.isSafeInteger(sample.cachedTokens) &&
    sample.cachedTokens >= 0;
  if (!hasInput && !hasOutput) return undefined;
  if (!hasInput && !allowOutputOnly) return undefined;
  const usageMissing: Array<'input' | 'output'> = [];
  if (!hasInput) usageMissing.push('input');
  if (!hasOutput) usageMissing.push('output');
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
            ...(hasInput ? { inputTokens: sample.inputTokens } : {}),
            ...(hasOutput ? { outputTokens: sample.outputTokens } : {}),
            ...(hasCached ? { cachedReadTokens: sample.cachedTokens } : {}),
          },
          ...(usageMissing.length > 0 ? { usageMissing } : {}),
        },
      },
    },
  };
}

function singleRequestUsageFrame(
  sessionId: string,
  statistics: ManagedStatisticsSnapshot | undefined,
  sample: TrajectorySample,
): DaemonEvent | undefined {
  if (!statistics || statistics.samplesTruncated || sample.source !== 'main') {
    return undefined;
  }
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

function resolveRequestSampleSource(
  stats: ManagedDiagnosticStats | undefined,
  attempts: readonly ManagedDiagnosticModelAttempt[] | undefined,
): readonly TrajectorySample[] {
  if (attempts && attempts.length > 0) {
    return attempts;
  }
  if (
    stats &&
    stats.schemaVersion === 1 &&
    Array.isArray(stats.recentSamples) &&
    stats.recentSamples.length > 0
  ) {
    return stats.recentSamples;
  }
  if (isUsableStats(stats)) {
    return stats.statistics.recent;
  }
  return [];
}

/**
 * Projects durable per-request model attempts (falling back to
 * `stats.recentSamples` and `statistics.recent[]`) into positioned request
 * timing and usage frames aligned with the transcript page's recorded event
 * timestamps and turn boundaries.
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
    attempts?: readonly ManagedDiagnosticModelAttempt[];
  },
): PositionedRequestFrame[] {
  if (transcriptEvents.length === 0) return [];
  const statistics = isUsableStats(stats) ? stats.statistics : undefined;
  const sourceSamples = resolveRequestSampleSource(stats, options.attempts);
  const mainSamples = sourceSamples.filter(
    (sample) => sample.source === 'main',
  );
  if (mainSamples.length === 0) return [];

  const timedEvents: Array<{
    at: number;
    emittedIndex: number;
    isTurnStart: boolean;
    turnId?: string;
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
      ...(typeof ev.turnId === 'string' && ev.turnId.length > 0
        ? { turnId: ev.turnId }
        : {}),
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

  const sorted = [...mainSamples].sort((a, b) => {
    const startA = sampleStartedAt(a);
    const startB = sampleStartedAt(b);
    return startA - startB || a.at - b.at;
  });

  const singlePageSession = options.isLatestPage && !options.hasMore;
  const insertions: PositionedRequestFrame[] = [];

  for (const sample of sorted) {
    const startedAt = sampleStartedAt(sample);
    if (!singlePageSession) {
      const owned =
        startedAt >= pageMinAt &&
        (options.newerPageMinAt !== undefined
          ? startedAt < options.newerPageMinAt
          : options.isLatestPage
            ? true
            : startedAt <= pageMaxAt);
      if (!owned) continue;
    }
    // Prefer anchoring inside the same turnId when both sample and transcript
    // carry it, falling back to timestamp ordering across the page.
    const sampleTurnId =
      typeof sample.turnId === 'string' && sample.turnId.length > 0
        ? sample.turnId
        : undefined;
    const turnScoped = sampleTurnId
      ? timedEvents.filter((entry) => entry.turnId === sampleTurnId)
      : [];
    const candidates = turnScoped.length > 0 ? turnScoped : timedEvents;

    let anchor: number | undefined;
    for (const entry of candidates) {
      if (entry.at <= startedAt) {
        anchor = entry.emittedIndex;
      }
    }
    if (anchor === undefined) {
      const turnStart = candidates.find((entry) => entry.isTurnStart);
      anchor = turnStart ? turnStart.emittedIndex : candidates[0]!.emittedIndex;
    } else if (
      turnScoped.length === 0 &&
      firstTurnStart &&
      anchor < firstTurnStart.emittedIndex &&
      singlePageSession
    ) {
      anchor = firstTurnStart.emittedIndex;
    }
    const frames: DaemonEvent[] = [
      requestTimingFrame(sessionId, statistics, sample),
    ];
    // Try input-bearing per-request usage first, then the complete single-request
    // aggregate, and finally preserve output-only usage for v2 samples (never
    // for legacy multi-request v1 snapshots, whose input totals come from the
    // session summary supplement).
    const allowOutputOnly =
      'inputTokens' in sample &&
      (statistics === undefined || (statistics.version ?? 1) >= 2);
    const usage =
      perRequestUsageFrame(sessionId, sample, false) ??
      singleRequestUsageFrame(sessionId, statistics, sample) ??
      (allowOutputOnly
        ? perRequestUsageFrame(sessionId, sample, true)
        : undefined);
    if (usage) frames.push(usage);
    insertions.push({ afterEventIndex: anchor, startedAt, frames });
  }

  return insertions;
}
