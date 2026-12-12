/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SessionUsageStatsSnapshot } from '../artifacts/tokenUsageTotals';
import type { useI18n } from '../../i18n';
import type {
  SessionUsageModelMetrics,
  SessionUsageStatsDetailSnapshot,
  SessionUsageToolStats,
} from '../artifacts/tokenUsageTypes';
import type { components } from './generated/managed-agent-api';
import type { ManagedDiagnosticStats } from './managed-agent-provider';

type Schemas = components['schemas'];
type Activity = Schemas['ManagedDiagnosticActivityStats'];
type Bucket = Schemas['ManagedModelStatisticsBucket'];
type Translate = ReturnType<typeof useI18n>['t'];

/**
 * Projects a Managed session's diagnostic statistics envelope onto the
 * backend-neutral snapshot consumed by {@link ComposerUsageStats}.
 *
 * Fails closed when statistics are unsupported, unrecorded, or carry no known
 * token counts. Uses `statistics.totals` so truncated or omitted per-model
 * breakdowns still report complete session totals, leaves `promptCount` at `0`
 * (Managed tracks LLM requests rather than user turns), and marks
 * `cacheHitUnknown` when cached and input counts lack matching coverage.
 */
export function managedDiagnosticStatsToUsageSnapshot(
  stats: ManagedDiagnosticStats,
): SessionUsageStatsSnapshot {
  const empty: SessionUsageStatsSnapshot = {
    sessionId: stats.sessionId,
    promptCount: 0,
    models: {},
  };
  if (
    stats.availability === 'unsupported' ||
    stats.availability === 'not_recorded' ||
    !stats.statistics
  ) {
    return empty;
  }
  const totals = stats.statistics.totals;
  if (totals.requests.total <= 0 || !knownTokens(totals)) {
    return empty;
  }
  return {
    sessionId: stats.sessionId,
    promptCount: 0,
    cacheHitUnknown: cacheUnknown(totals),
    models: { totals: modelMetrics(totals) },
  };
}

function knownTokens({ usageKnown }: Pick<Bucket, 'usageKnown'>) {
  return (
    usageKnown.total > 0 || usageKnown.prompt > 0 || usageKnown.candidates > 0
  );
}

type Usage = Bucket | Schemas['ManagedDiagnosticAgentSource'];

// Failed calls can report tokens too. For sources this is only a lower
// bound, so their breakdowns also require full subtree coverage.
function coverage(data: Usage) {
  return 'requests' in data
    ? data.requests.total
    : Math.max(...Object.values(data.usageKnown));
}

function cacheUnknown(data: Usage) {
  const { prompt, cached } = data.usageKnown;
  return (
    !prompt ||
    data.tokens.prompt <= 0 ||
    prompt !== coverage(data) ||
    cached !== prompt
  );
}

function tokensFor(
  data: Usage,
  subtree?: Pick<
    SessionUsageModelMetrics['tokens'],
    'splitUnknown' | 'thoughtsUnknown'
  >,
) {
  const { tokens, usageKnown } = data;
  const count = coverage(data);
  return {
    ...tokens,
    // Managed candidates already include reasoning, unlike the daemon fallback.
    total: tokens.total || tokens.prompt + tokens.candidates,
    cached: usageKnown.cached ? tokens.cached : 0,
    thoughtsUnknown:
      subtree?.thoughtsUnknown || !count || usageKnown.thoughts !== count,
    // With no totals the shared calculator sums input and candidates instead.
    splitUnknown:
      subtree?.splitUnknown ||
      !count ||
      usageKnown.prompt !== count ||
      (usageKnown.total || usageKnown.candidates) !== count,
  };
}

function modelMetrics(bucket: Bucket): SessionUsageModelMetrics {
  const { requests, timing, latencyMs } = bucket;
  return {
    api: {
      totalRequests: requests.total,
      totalErrors: requests.error + requests.interrupted + requests.cancelled,
      totalLatencyMs: latencyMs,
    },
    tokens: tokensFor(bucket),
    tokensUnknown: !knownTokens(bucket),
    cacheHitUnknown: cacheUnknown(bucket),
    // Managed measures throughput over generation windows, not whole requests.
    generation: {
      timedRequests: timing.ttftCount,
      totalTtftMs: timing.totalTtftMs,
      generationCount: timing.generationCount,
      totalGenerationDurationMs: timing.totalGenerationMs,
      totalThroughputOutputTokens: timing.throughputOutputTokens,
    },
  };
}

function uniqueLabel(entries: Map<string, unknown>, label: string) {
  let candidate = label;
  for (let i = 2; entries.has(candidate); i++) candidate = `${label} (${i})`;
  return candidate;
}

function modelBreakdown(
  snapshot: Schemas['ManagedModelStatisticsSnapshot'],
  t: Translate,
) {
  const models = new Map<string, SessionUsageModelMetrics>();
  const byKey = new Map<string, SessionUsageModelMetrics>();
  function add(name: string, bucket: Bucket) {
    const metrics = {
      ...modelMetrics(bucket),
      failures: {
        byKind: Object.fromEntries(
          Object.entries(bucket.failures).filter(([, count]) => count > 0),
        ),
        recent: [],
      },
    };
    models.set(uniqueLabel(models, name), metrics);
    return metrics;
  }
  for (const { name, key, metrics } of snapshot.models) {
    byKey.set(key, add(name || key, metrics));
  }
  const overflow = !models.size ? snapshot.totals : snapshot.overflow;
  const other = overflow.requests.total
    ? add(t('tokenUsage.otherModels'), overflow)
    : undefined;
  for (const sample of snapshot.recent) {
    const metrics = byKey.get(sample.modelKey) ?? other;
    if (!metrics) continue;
    const {
      at,
      ttftMs,
      generationMs,
      outputTokens,
      outcome,
      failureKind,
      statusCode,
    } = sample;
    if (outcome !== 'success') {
      metrics.failures!.recent.push({
        at,
        kind: String(statusCode ?? failureKind ?? outcome),
      });
    } else if (
      ttftMs !== null &&
      generationMs !== null &&
      outputTokens !== null
    ) {
      (metrics.timingSamples ??= []).push({
        at,
        ttftMs,
        generationMs,
        outputTokens,
      });
    }
  }
  return Object.fromEntries(models);
}

function toolBreakdown(
  activity: Activity | undefined,
  t: Translate,
): SessionUsageStatsDetailSnapshot['tools'] {
  const data = activity?.rollup ?? activity;
  const tools = new Map<string, SessionUsageToolStats>();
  const result: SessionUsageStatsDetailSnapshot['tools'] = {
    totalCalls: 0,
    totalSuccess: 0,
    totalFail: 0,
    totalDurationMs: 0,
  };
  if (
    !data ||
    data.availability === 'not_recorded' ||
    data.availability === 'unsupported'
  ) {
    return { ...result, timingIncomplete: true };
  }
  function add(name: string, tool: SessionUsageToolStats, complete: boolean) {
    if (!tool.count) return;
    tools.set(uniqueLabel(tools, name), tool);
    result.totalCalls += tool.count;
    result.totalSuccess += tool.success;
    result.totalFail += tool.fail;
    result.totalDurationMs += tool.durationMs;
    if (!complete) result.timingIncomplete = true;
  }
  const other = t('tokenUsage.otherTools');
  if ('tools' in data) {
    const entries = [...data.tools];
    if (data.otherTools) entries.push({ ...data.otherTools, name: other });
    for (const tool of entries) {
      add(
        tool.name,
        {
          count: Number(tool.count),
          success: Number(tool.success),
          fail: Number(tool.fail),
          durationMs: Number(tool.durationMs),
          measuredCount: Number(tool.measuredCount),
          timing: {
            attributedMs: Number(tool.attributedMs),
            overlapMs: Number(tool.overlapMs),
          },
        },
        tool.timingComplete,
      );
    }
  } else if (data.statistics) {
    for (const { name, metrics } of [
      ...data.statistics.toolBuckets,
      { name: other, metrics: data.statistics.otherTools },
    ]) {
      const { requested, admission, execution, timing } = metrics;
      const failures = execution.error + execution.cancelled;
      const measuredCount = Number(timing?.executionDurationSamples ?? 0);
      add(
        name,
        {
          count: requested,
          success: execution.success,
          fail: failures + admission.denied + admission.invalid,
          durationMs: Number(timing?.executionDurationMs ?? 0),
          measuredCount,
          timing: timing && {
            attributedMs: Number(timing.attributedMs),
            overlapMs: Number(timing.overlapMs),
          },
        },
        measuredCount >=
          execution.success + failures + execution.unknown + execution.running,
      );
    }
  } else return { ...result, timingIncomplete: true };
  if (!tools.size && activity?.rollup?.availability === 'partial')
    return { ...result, timingIncomplete: true };
  result.byName = Object.fromEntries(tools);
  return result;
}

export function managedDiagnosticsToUsagePanelSnapshot(
  stats: ManagedDiagnosticStats,
  activity: Activity | undefined,
  t: Translate,
): SessionUsageStatsDetailSnapshot {
  const matchingActivity =
    activity?.sessionId === stats.sessionId ? activity : undefined;
  const modelData = stats.rollup ?? stats;
  const activityData = matchingActivity?.rollup ?? matchingActivity;
  const snapshot =
    modelData.availability === 'available' ||
    modelData.availability === 'partial'
      ? modelData.statistics
      : null;
  const tools = toolBreakdown(matchingActivity, t);
  const notices: string[] = [];
  const rollups = [stats.rollup, matchingActivity?.rollup];
  const models = snapshot ? modelBreakdown(snapshot, t) : {};
  const sources = stats.rollup?.sources.filter(
    (s) =>
      knownTokens(s) &&
      (s.availability === 'available' || s.availability === 'partial'),
  );
  if (
    !snapshot ||
    [modelData, activityData].some(
      (data) =>
        data?.availability !== 'available' || data.coverageReasons.length,
    ) ||
    snapshot.coverage.gaps.length ||
    snapshot.modelBreakdownOmitted ||
    !knownTokens(snapshot.totals) ||
    Object.values(models).some((m) => m.tokens.splitUnknown) ||
    sources?.length !== stats.rollup?.sources.length
  )
    notices.push(t('tokenUsage.partial'));
  if (!stats.rollup || (matchingActivity && !matchingActivity.rollup))
    notices.push(t('tokenUsage.selfOnly'));
  if (rollups.some((r) => r?.truncated || r?.childSessionsOmitted))
    notices.push(t('tokenUsage.omittedChildren'));
  if (snapshot?.samplesTruncated) notices.push(t('tokenUsage.recentOnly'));
  if (tools.timingIncomplete) notices.push(t('tokenUsage.incompleteTiming'));
  const main = stats.statistics?.totals;
  // Equal child counters can describe a single sample out of many requests.
  // Only the subtree provides the request count needed to prove coverage.
  const subtreeTokens = snapshot
    ? tokensFor(snapshot.totals)
    : { splitUnknown: true, thoughtsUnknown: true };
  const subtreeCacheUnknown = !snapshot || cacheUnknown(snapshot.totals);
  return {
    sessionId: stats.sessionId,
    promptCount: 0,
    models,
    mainTokens: main && knownTokens(main) ? tokensFor(main) : null,
    sources: sources?.map((s) => ({
      id: s.id,
      name: s.name,
      type: s.type,
      tokens: tokensFor(s, subtreeTokens),
      cacheHitUnknown: subtreeCacheUnknown || cacheUnknown(s),
    })),
    cacheHitUnknown: subtreeCacheUnknown || !main || cacheUnknown(main),
    tools,
    toolTimeNote: 'executionOnly',
    notices,
  };
}
