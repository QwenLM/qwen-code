/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { buildTrajectory } from '../../trajectory/buildTrajectory';
import { projectTrajectoryWindow } from '../../trajectory/projectTrajectoryWindow';
import { summarizeTrajectory } from '../../trajectory/summarizeTrajectory';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';
import { createManagedTrajectoryTranscriptClient } from './managed-trajectory';
import { planManagedRequestTimingInsertions } from './managed-trajectory-stats';
import { managedDiagnosticStatsToPanelSnapshot } from './managed-usage-stats';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionEvent,
  ManagedDiagnosticStats,
  ManagedSessionModelTelemetry,
} from './managed-agent-provider';

function makeBucket(overrides?: {
  total?: number;
  success?: number;
  failed?: number;
  prompt?: number;
  candidates?: number;
  cached?: number;
}) {
  const total = overrides?.total ?? 25;
  const success = overrides?.success ?? 24;
  const failed = overrides?.failed ?? total - success;
  const prompt = overrides?.prompt ?? 40_000;
  const candidates = overrides?.candidates ?? 5_000;
  const cached = overrides?.cached ?? 20_000;
  return {
    requests: {
      total,
      success,
      failed,
      cancelled: 0,
      interrupted: 0,
    },
    tokens: {
      prompt,
      candidates,
      cached,
      thoughts: 0,
      total: prompt + candidates,
    },
    usageKnown: {
      prompt: success,
      candidates: success,
      cached: success,
      thoughts: 0,
      total: success,
    },
    latencyMs: total * 300,
    timing: {
      ttftCount: success,
      totalTtftMs: success * 100,
      generationCount: success,
      totalGenerationMs: success * 200,
      throughputOutputTokens: candidates,
      totalTimedGenerationMs: success * 200,
      totalOutputSpeedTokens: candidates,
      totalOutputSpeedDurationMs: success * 300,
    },
    failures: {},
    retries: { backoffCalls: failed, totalDelayMs: failed * 500 },
  };
}

function makeStats(
  sessionId: string,
  overrides: Partial<ManagedDiagnosticStats> = {},
): ManagedDiagnosticStats {
  const bucket = makeBucket();
  return {
    schemaVersion: 1,
    sessionId,
    availability: 'available',
    sourceSequence: 42,
    observedAt: 1_700_000_050_000,
    promptCount: 2,
    statistics: {
      version: 2,
      totals: bucket,
      sources: {
        main: bucket,
        hook: makeBucket({
          total: 0,
          success: 0,
          prompt: 0,
          candidates: 0,
          cached: 0,
        }),
        compression: makeBucket({
          total: 0,
          success: 0,
          prompt: 0,
          candidates: 0,
          cached: 0,
        }),
      },
      models: [
        {
          key: 'qwen3-coder-plus',
          name: 'qwen3-coder-plus',
          nameTruncated: false,
          metrics: bucket,
        },
      ],
      overflow: makeBucket({
        total: 0,
        success: 0,
        prompt: 0,
        candidates: 0,
        cached: 0,
      }),
      recent: [],
      samplesTruncated: true,
    },
    ...overrides,
  };
}

function makeTelemetry(
  sessionId: string,
  count = 25,
): ManagedSessionModelTelemetry {
  const base = 1_700_000_040_000;
  const attempts = Array.from({ length: count }, (_, i) => ({
    v: 1 as const,
    executionId: `exec-${i + 1}`,
    sessionId,
    promptId: i < 12 ? 'prompt-1' : 'prompt-2',
    source: 'main' as const,
    model: 'qwen3-coder-plus',
    startedAt: base + 1_000 + i * 500,
    at: base + 1_300 + i * 500,
    durationMs: 300,
    ttftMs: 100,
    generationMs: 200,
    outcome: i === 2 ? ('error' as const) : ('success' as const),
    attempt: i === 3 ? 2 : 1,
    ...(i === 2
      ? { errorStatusCode: 429, errorType: 'RateLimitError' }
      : {
          inputTokens: i === count - 1 ? 6_000 : 1_500,
          outputTokens: 200,
          cachedTokens: i === 0 ? undefined : 800,
        }),
  }));

  const timingSamples = attempts
    .filter((a) => a.outcome === 'success')
    .map((a) => ({
      at: a.at,
      ttftMs: a.ttftMs!,
      generationMs: a.generationMs!,
      outputTokens: a.outputTokens!,
    }));

  return {
    schemaVersion: 1,
    sessionId,
    recordCount: attempts.length,
    truncated: false,
    attempts,
    timingSamplesByModel: { 'qwen3-coder-plus': timingSamples },
    timingSamplesTruncated: false,
    failuresByModel: attempts[2]
      ? {
          'qwen3-coder-plus': {
            byKind: { '429': 1 },
            recent: [{ at: attempts[2].at, kind: '429' }],
          },
        }
      : {},
    usageHistory: {
      truncated: false,
      minutes: [
        {
          startMs: base,
          requests: count,
          errors: 1,
          durationMs: count * 300,
          cacheInput: 35_000,
          cached: 18_400,
          contextTokens: 6_000,
          retry: 1,
          compression: 1,
          modelChange: 0,
        },
      ],
      turns: [
        {
          turnId: 'prompt-1',
          daemonPromptId: 'prompt-1',
          startMs: base + 1_000,
          requests: 12,
          errors: 1,
          tools: 0,
          slowestMs: 300,
        },
      ],
    },
  };
}

describe('managed local OTel per-request telemetry integration', () => {
  it('mounts diagnostics.getModelTelemetry only when enableLocalTelemetry is true and fails closed on foreign sessionId', async () => {
    const cloudProvider = createJavaManagedAgentProvider({
      baseUrl: 'https://cloud.example',
    });
    expect(cloudProvider.diagnostics?.getModelTelemetry).toBeUndefined();

    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => makeTelemetry('sess-1', 2),
    }));
    const localProvider = createJavaManagedAgentProvider({
      baseUrl: 'http://127.0.0.1:41999/',
      enableLocalTelemetry: true,
      getHeaders: () => ({ Authorization: 'Bearer secret-token' }),
      fetch: fetchMock as unknown as typeof fetch,
    });
    expect(typeof localProvider.diagnostics?.getModelTelemetry).toBe(
      'function',
    );

    const ok = await localProvider.diagnostics!.getModelTelemetry!('sess-1', {
      clientId: 'c1',
    });
    expect(ok?.recordCount).toBe(2);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:41999/managed/local/telemetry/sessions/sess-1',
      expect.objectContaining({ method: 'GET' }),
    );

    const foreign = await localProvider.diagnostics!.getModelTelemetry!(
      'sess-other',
      { clientId: 'c1' },
    );
    expect(foreign).toBeUndefined();
  });

  it('enriches Managed Usage & Time panel snapshot with 200-window timing, failures, and usageHistory for single sessions (including zero-child rollup)', () => {
    const telemetry = makeTelemetry('sess-1', 25);
    const baseStats = makeStats('sess-1', {
      rollup: {
        scope: 'subtree',
        availability: 'available',
        childSessionsIncluded: 0,
        childSessionsOmitted: 0,
        truncated: false,
        statistics: makeStats('sess-1').statistics!,
        sources: [],
      },
    });

    const snapshot = managedDiagnosticStatsToPanelSnapshot(
      baseStats,
      undefined,
      {
        includeChildren: true,
        modelTelemetry: telemetry,
      },
    );

    expect(snapshot.models['qwen3-coder-plus']?.timingSamples).toHaveLength(24);
    expect(snapshot.models['qwen3-coder-plus']?.failures).toEqual({
      byKind: { '429': 1 },
      recent: [{ at: telemetry.attempts[2]!.at, kind: '429' }],
    });
    expect(snapshot.timingSamplesTruncated).toBeUndefined();
    expect(snapshot.usageHistory?.minutes).toHaveLength(1);
    expect(snapshot.usageHistory?.turns).toHaveLength(1);

    // Multi-child subtree must NOT mix self-only local OTel telemetry
    const subtreeStats = makeStats('sess-1', {
      rollup: {
        scope: 'subtree',
        availability: 'available',
        childSessionsIncluded: 2,
        childSessionsOmitted: 0,
        truncated: false,
        statistics: makeStats('sess-1').statistics!,
        sources: [],
      },
    });
    const subtreeSnapshot = managedDiagnosticStatsToPanelSnapshot(
      subtreeStats,
      undefined,
      {
        includeChildren: true,
        modelTelemetry: telemetry,
      },
    );
    expect(subtreeSnapshot.usageHistory).toBeUndefined();
    expect(subtreeSnapshot.timingSamplesTruncated).toBe(true);

    // Foreign session telemetry must fail closed
    const foreignSnapshot = managedDiagnosticStatsToPanelSnapshot(
      makeStats('sess-1'),
      undefined,
      { modelTelemetry: makeTelemetry('sess-foreign', 5) },
    );
    expect(foreignSnapshot.usageHistory).toBeUndefined();
  });

  it('projects all per-request OTel attempts into Trajectory P4 timing + usage frames beyond the 20-sample recent window', () => {
    const base = 1_700_000_040_000;
    const telemetry = makeTelemetry('sess-1', 25);
    const transcriptEvents: ManagedAgentSessionEvent[] = [
      {
        sequence: 1,
        eventId: 'e1',
        type: 'accepted',
        turnId: 'turn_1',
        at: base + 500,
        text: 'hello',
      },
      {
        sequence: 2,
        eventId: 'e2',
        type: 'completed',
        turnId: 'turn_1',
        at: base + 20_000,
      },
    ];
    const emittedIndexByTranscriptIndex = new Map<number, number>([
      [0, 0],
      [1, 1],
    ]);

    const insertions = planManagedRequestTimingInsertions(
      'sess-1',
      makeStats('sess-1'),
      transcriptEvents,
      emittedIndexByTranscriptIndex,
      {
        isLatestPage: true,
        hasMore: false,
        modelTelemetry: telemetry,
      },
    );

    expect(insertions).toHaveLength(25);
    const allFrames = insertions.flatMap((ins) => [...ins.frames]);
    const trajectory = buildTrajectory(projectTrajectoryWindow(allFrames));
    const summary = summarizeTrajectory(trajectory);

    expect(summary.requestCount).toBe(25);
    expect(summary.requestFailures).toBe(1);
    expect(summary.tokens?.complete).toBe(24);
    expect(summary.mostTokens[0]?.value).toBe(6_200);
  });

  it('caches getModelTelemetry across older transcript page loads and refreshes on latest page', async () => {
    const base = 1_700_000_040_000;
    const getModelTelemetry = vi.fn(async () => makeTelemetry('sess-1', 2));
    const provider = {
      getTranscript: vi.fn(async (_sid: string, opts: { before?: string }) => ({
        events: [
          {
            sequence: opts.before ? 1 : 2,
            eventId: opts.before ? 'e1' : 'e2',
            type: 'accepted',
            turnId: opts.before ? 'turn_1' : 'turn_2',
            at: opts.before ? base + 500 : base + 1_600,
            text: 'hi',
          },
        ],
        hasOlder: !opts.before,
        olderCursor: opts.before ? undefined : 'c-older',
        lastEventId: 'e2',
      })),
      diagnostics: {
        getStatistics: vi.fn(async () => makeStats('sess-1')),
        getModelTelemetry,
      },
    } as unknown as ManagedAgentProvider;

    const client = createManagedTrajectoryTranscriptClient(provider, {
      clientId: 'c1',
    });
    await client.getSessionTranscriptPage('sess-1', { limit: 50 });
    await client.getSessionTranscriptPage('sess-1', {
      limit: 50,
      cursor: 'c-older',
    });
    expect(getModelTelemetry).toHaveBeenCalledTimes(1);

    await client.getSessionTranscriptPage('sess-1', { limit: 50 });
    expect(getModelTelemetry).toHaveBeenCalledTimes(2);
  });

  it('does not downgrade retained recent samples or hide pre-upgrade requests when OTel started mid-session', () => {
    const base = 1_700_000_040_000;
    const recentSamples = Array.from({ length: 5 }, (_, i) => ({
      executionId: `legacy-${i + 1}`,
      source: 'main' as const,
      modelKey: 'qwen3-coder-plus',
      at: base + 1_000 + i * 500,
      durationMs: 250,
      ttftMs: 80,
      generationMs: 170,
      outputTokens: 50,
      outcome: 'success' as const,
      failureKind: null,
    }));
    const stats = makeStats('sess-upgrade');
    stats.statistics!.recent = recentSamples;

    const partialTelemetry = makeTelemetry('sess-upgrade', 2);

    const panel = managedDiagnosticStatsToPanelSnapshot(stats, undefined, {
      modelTelemetry: partialTelemetry,
    });
    expect(panel.models['qwen3-coder-plus']?.timingSamples).toHaveLength(5);
    expect(panel.timingSamplesTruncated).toBe(true);

    const protoStats = makeStats('sess-upgrade');
    protoStats.statistics!.models[0]!.key = 'constructor';
    protoStats.statistics!.models[0]!.name = 'constructor';
    const protoPanel = managedDiagnosticStatsToPanelSnapshot(
      protoStats,
      undefined,
      { modelTelemetry: partialTelemetry },
    );
    expect(protoPanel.models['constructor']?.timingSamples).toBeUndefined();

    const transcriptEvents: ManagedAgentSessionEvent[] = [
      {
        sequence: 1,
        eventId: 'e1',
        type: 'accepted',
        turnId: 'turn_1',
        at: base + 500,
        text: 'upgrade test',
      },
    ];
    const insertions = planManagedRequestTimingInsertions(
      'sess-upgrade',
      stats,
      transcriptEvents,
      new Map([[0, 0]]),
      {
        isLatestPage: true,
        hasMore: false,
        modelTelemetry: partialTelemetry,
      },
    );
    expect(insertions).toHaveLength(7);
  });
});
